"use strict";

/**
 * Face recognition on ONNX Runtime, using models licensed for commercial use:
 *   • YuNet (OpenCV Zoo, MIT)          — face detection + 5 landmarks
 *   • SFace (OpenCV Zoo, Apache-2.0)   — 128-dim embeddings
 *
 * The InsightFace weights (buffalo_l, buffalo_s) are licensed for non-commercial
 * research only, so they must not be reintroduced. The server has 512 MB of
 * memory: check a new model with `npm run test-faces` first.
 *
 * Run `npm run download-models` once to fetch the weights.
 *
 * Inference blocks the thread it runs on, so this module is loaded only by
 * faceWorker.js. Everything else goes through faceService.js.
 */

const path  = require("path");
const fs    = require("fs");
const os    = require("os");
process.env.ORT_DISABLE_TELEMETRY ??= "1"; // on Linux it reports to Microsoft otherwise
const ort   = require("onnxruntime-node");
const sharp = require("sharp");

// Memory matters more than speed on a 512 MB server: no copies of past images are
// kept, and an image is worked on by one thread.
sharp.cache(false);
if (process.env.RENDER) sharp.concurrency(1);

const MODELS_DIR = path.join(__dirname, "../models/face");
const DET_PATH   = path.join(MODELS_DIR, "yunet_2023mar.onnx");
const REC_PATH   = path.join(MODELS_DIR, "sface_2021dec.onnx");

const DET_SIZE            = 640;  // YuNet's fixed input size
const FACE_SIZE           = 112;
const DET_THRESH          = 0.6;
const NMS_THRESH          = 0.4;
const FPN_STRIDES         = [8, 16, 32];
const MIN_FACE_PX         = 30;   // smaller faces give unreliable embeddings
const MAX_FACES_PER_PHOTO = 200;
const SELFIE_MAX_PX       = 1280;
const SURE_SELFIE         = 0.92;
const PHOTO_MAX_PX        = 3840; // faces are found and read at this size, not at the stored 1920 px
const TILE_MIN_PX         = 960;  // larger images also get a tiled pass…
const TILE_FINE_MIN_PX    = 2400; // …and still larger ones a second, finer pass
const TILE_OVERLAP        = 0.2;  // of a tile, so a face cut by one is whole in the next

// ArcFace 5-point reference in 112×112 space, ordered left-to-right as seen in
// the image — the same order YuNet returns.
const REF_LANDMARKS = [
    [38.2946, 51.6963],
    [73.5318, 51.5014],
    [56.0252, 71.7366],
    [41.5493, 92.3655],
    [70.7299, 92.2041],
];

// ── Sessions ──────────────────────────────────────────────────────────────────

let _modelsPromise = null;

const loadModels = async () => {
    if (!fs.existsSync(DET_PATH) || !fs.existsSync(REC_PATH)) {
        throw new Error(`Face models not found in ${MODELS_DIR}. Run: npm run download-models`);
    }
    // Render reports all cores of the host machine, but grants a small share of one.
    const threads = process.env.RENDER ? 1 : Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2)));
    const options = {
        executionProviders: ["cpu"],
        graphOptimizationLevel: "all",
        intraOpNumThreads: Number(process.env.ONNX_INTRA_OP_THREADS || threads),
        interOpNumThreads: Number(process.env.ONNX_INTER_OP_THREADS || 1),
        // Without these, ONNX Runtime holds on to the most memory it ever needed.
        enableCpuMemArena: false,
        enableMemPattern: false,
        logSeverityLevel: 3, // errors only: SFace triggers hundreds of harmless warnings
    };
    const [det, rec] = await Promise.all([
        ort.InferenceSession.create(DET_PATH, options),
        ort.InferenceSession.create(REC_PATH, options),
    ]);
    console.log("Face models loaded (YuNet + SFace)");
    return { det, rec };
};

const ensureModels = () => {
    if (!_modelsPromise) {
        _modelsPromise = loadModels().catch((err) => {
            _modelsPromise = null;
            throw err;
        });
    }
    return _modelsPromise;
};

// ── Inference queue ───────────────────────────────────────────────────────────
// One inference at a time, so the CPU is never oversubscribed. Selfies ("high")
// overtake event photos ("low"). Input tensors are built only when a task's turn
// comes, which keeps queued work from holding megabytes each.

let _busy = false;
const _waiting = { high: [], low: [] };

const drain = async () => {
    if (_busy) return;
    const task = _waiting.high.shift() || _waiting.low.shift();
    if (!task) return;
    _busy = true;
    try {
        task.resolve(await task.fn());
    } catch (err) {
        task.reject(err);
    } finally {
        _busy = false;
        // A photo with 200 faces takes minutes. Every step tells faceService.js
        // that this process is working and not stuck.
        if (process.connected) process.send({ progress: true }, () => {});
        drain();
    }
};

const runQueued = (fn, priority) =>
    new Promise((resolve, reject) => {
        _waiting[priority].push({ fn, resolve, reject });
        drain();
    });

// One buffer per model, filled again for every run. Safe because of the queue, and
// it spares about 100 MB of discarded buffers per photo.
const detInput = new Float32Array(3 * DET_SIZE * DET_SIZE);
const recInput = new Float32Array(3 * FACE_SIZE * FACE_SIZE);

/** Pixel buffers are large but look tiny to Node, so it would let them pile up. */
const freeMemory = () => global.gc?.(); // --expose-gc, see faceService.js

// ── Maths ─────────────────────────────────────────────────────────────────────

const normalized = (values) => {
    const out = Float32Array.from(values);
    let sum = 0;
    for (let i = 0; i < out.length; i++) sum += out[i] * out[i];
    const norm = Math.sqrt(sum);
    if (norm > 1e-10) for (let i = 0; i < out.length; i++) out[i] /= norm;
    return out;
};

const iou = (a, b) => {
    const w = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
    const h = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
    const inter = w * h;
    const area = (r) => (r[2] - r[0]) * (r[3] - r[1]);
    return inter / (area(a) + area(b) - inter + 1e-6);
};

/** Non-maximum suppression; returns kept detections, best score first. */
const nms = (detections) => {
    const kept = [];
    for (const det of detections.sort((a, b) => b.score - a.score)) {
        if (kept.every((k) => iou(k.box, det.box) <= NMS_THRESH)) kept.push(det);
    }
    return kept;
};

/**
 * Least-squares similarity transform (rotation, uniform scale, shift) mapping
 * the 112×112 reference onto image landmarks: x' = aX − bY + tx, y' = bX + aY + ty.
 * A full affine fit would also shear the face, which the model never saw.
 */
const estimateSimilarity = (landmarks) => {
    const mean = (pts, k) => pts.reduce((s, p) => s + p[k], 0) / pts.length;
    const rx = mean(REF_LANDMARKS, 0), ry = mean(REF_LANDMARKS, 1);
    const lx = mean(landmarks, 0),     ly = mean(landmarks, 1);
    let dot = 0, cross = 0, norm = 0;
    REF_LANDMARKS.forEach(([X, Y], i) => {
        const dx = X - rx, dy = Y - ry;
        const ux = landmarks[i][0] - lx, uy = landmarks[i][1] - ly;
        dot   += dx * ux + dy * uy;
        cross += dx * uy - dy * ux;
        norm  += dx * dx + dy * dy;
    });
    const a = dot / norm, b = cross / norm;
    return { a, b, tx: lx - a * rx + b * ry, ty: ly - b * rx - a * ry };
};

// ── Images ────────────────────────────────────────────────────────────────────

/** Decode once to upright 3-channel sRGB, no larger than maxPx. */
const decodeImage = async (input, maxPx) => {
    let pipeline = sharp(input, { failOn: "none" }).rotate(); // a slightly cut-off file is still a photo
    if (maxPx) pipeline = pipeline.resize(maxPx, maxPx, { fit: "inside", withoutEnlargement: true });
    const { data, info } = await pipeline
        .flatten({ background: "#000" })
        .toColorspace("srgb")
        .raw()
        .toBuffer({ resolveWithObject: true });
    if (info.channels !== 3) throw new Error(`Expected a 3-channel image, got ${info.channels}`);
    return { data, width: info.width, height: info.height };
};

const fromRaw = ({ data, width, height }) => sharp(data, { raw: { width, height, channels: 3 } });

// ── Detection ─────────────────────────────────────────────────────────────────

/** Run YuNet over one region, letterboxed so faces keep their proportions. */
const detectRegion = async (det, image, region, priority) => {
    const scale = Math.min(DET_SIZE / region.width, DET_SIZE / region.height);
    const width  = Math.max(1, Math.round(region.width * scale));
    const height = Math.max(1, Math.round(region.height * scale));

    const out = await runQueued(async () => {
        const pixels = await fromRaw(image)
            .extract(region)
            .resize(width, height, { fit: "fill" })
            .raw()
            .toBuffer();
        const plane = DET_SIZE * DET_SIZE;
        const input = detInput.fill(0); // BGR, 0–255, zero-padded
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const src = (y * width + x) * 3;
                const dst = y * DET_SIZE + x;
                input[dst]             = pixels[src + 2];
                input[plane + dst]     = pixels[src + 1];
                input[2 * plane + dst] = pixels[src];
            }
        }
        return det.run({
            [det.inputNames[0]]: new ort.Tensor("float32", input, [1, 3, DET_SIZE, DET_SIZE]),
        });
    }, priority);

    const sx = region.width / width, sy = region.height / height;
    const toX = (v) => v * sx + region.left;
    const toY = (v) => v * sy + region.top;
    const faces = [];
    for (const stride of FPN_STRIDES) {
        const cls  = out[`cls_${stride}`].data;
        const obj  = out[`obj_${stride}`].data;
        const bbox = out[`bbox_${stride}`].data;
        const kps  = out[`kps_${stride}`].data;
        const cols = DET_SIZE / stride;
        for (let i = 0; i < cls.length; i++) {
            const clamp = (v) => Math.min(1, Math.max(0, v));
            const score = Math.sqrt(clamp(cls[i]) * clamp(obj[i]));
            if (score < DET_THRESH) continue;
            const col = i % cols, row = Math.floor(i / cols);
            const cx = (col + bbox[i * 4]) * stride;
            const cy = (row + bbox[i * 4 + 1]) * stride;
            const w  = Math.exp(bbox[i * 4 + 2]) * stride;
            const h  = Math.exp(bbox[i * 4 + 3]) * stride;
            const landmarks = [];
            for (let k = 0; k < 5; k++) {
                landmarks.push([
                    toX((kps[i * 10 + k * 2] + col) * stride),
                    toY((kps[i * 10 + k * 2 + 1] + row) * stride),
                ]);
            }
            faces.push({
                score,
                box: [toX(cx - w / 2), toY(cy - h / 2), toX(cx + w / 2), toY(cy + h / 2)],
                landmarks,
            });
        }
    }
    return faces;
};

/** An n×n grid of overlapping tiles covering the image. */
const tileGrid = ({ width, height }, n) => {
    const share = 1 / (n - (n - 1) * TILE_OVERLAP);
    const w = Math.round(width * share), h = Math.round(height * share);
    const starts = (total, size) => Array.from({ length: n }, (_, i) => Math.round((i * (total - size)) / (n - 1)));
    return starts(height, h).flatMap((top) => starts(width, w).map((left) => ({ left, top, width: w, height: h })));
};

/**
 * Detect faces in the whole image and, for large images, again in overlapping
 * tiles so that people at the back of a group photo are still found.
 */
const detectFaces = async (det, image, { tiled, priority }) => {
    const { width, height } = image;
    const all = await detectRegion(det, image, { left: 0, top: 0, width, height }, priority);

    const longest = Math.max(width, height);
    const grids = tiled ? [longest >= TILE_MIN_PX && 2, longest >= TILE_FINE_MIN_PX && 4].filter(Boolean) : [];
    for (const tile of grids.flatMap((n) => tileGrid(image, n))) {
        const right = tile.left + tile.width, bottom = tile.top + tile.height;
        const found = await detectRegion(det, image, tile, priority);
        // A face cut by an inner tile edge is whole in a neighbour or in a
        // coarser pass; its cropped box here would be wrong.
        all.push(...found.filter(({ box }) =>
            (tile.left === 0   || box[0] > tile.left + 2) &&
            (tile.top === 0    || box[1] > tile.top + 2) &&
            (right >= width    || box[2] < right - 2) &&
            (bottom >= height  || box[3] < bottom - 2)
        ));
    }
    return nms(all);
};

// ── Recognition ───────────────────────────────────────────────────────────────

/** Warp a face to the 112×112 pose the recogniser expects (RGB bytes). */
const alignFace = async (image, landmarks) => {
    let { a, b, tx, ty } = estimateSimilarity(landmarks);
    let source = image;

    // Large faces are shrunk with proper filtering first. Sampling them directly
    // would skip most pixels and alias.
    const scale = Math.hypot(a, b);
    if (scale > 1.5) {
        const corners = [[0, 0], [FACE_SIZE, 0], [0, FACE_SIZE], [FACE_SIZE, FACE_SIZE]]
            .map(([X, Y]) => [a * X - b * Y + tx, b * X + a * Y + ty]);
        const xs = corners.map((c) => c[0]), ys = corners.map((c) => c[1]);
        const left   = Math.max(0, Math.floor(Math.min(...xs)) - 4);
        const top    = Math.max(0, Math.floor(Math.min(...ys)) - 4);
        const right  = Math.min(image.width,  Math.ceil(Math.max(...xs)) + 4);
        const bottom = Math.min(image.height, Math.ceil(Math.max(...ys)) + 4);
        if (right - left > 8 && bottom - top > 8) {
            const { data, info } = await fromRaw(image)
                .extract({ left, top, width: right - left, height: bottom - top })
                .resize(Math.max(8, Math.round((right - left) / scale)))
                .raw()
                .toBuffer({ resolveWithObject: true });
            source = { data, width: info.width, height: info.height };
            const k = info.width / (right - left);
            a *= k; b *= k; tx = (tx - left) * k; ty = (ty - top) * k;
        }
    }

    const { data, width, height } = source;
    const at = (x, y, c) => (x < 0 || y < 0 || x >= width || y >= height)
        ? 0
        : data[(y * width + x) * 3 + c];
    const aligned = new Float32Array(FACE_SIZE * FACE_SIZE * 3);
    for (let Y = 0; Y < FACE_SIZE; Y++) {
        for (let X = 0; X < FACE_SIZE; X++) {
            const x = a * X - b * Y + tx, y = b * X + a * Y + ty;
            const x0 = Math.floor(x), y0 = Math.floor(y);
            const fx = x - x0, fy = y - y0;
            for (let c = 0; c < 3; c++) {
                aligned[(Y * FACE_SIZE + X) * 3 + c] =
                    (1 - fx) * (1 - fy) * at(x0, y0, c) +
                    fx       * (1 - fy) * at(x0 + 1, y0, c) +
                    (1 - fx) * fy       * at(x0, y0 + 1, c) +
                    fx       * fy       * at(x0 + 1, y0 + 1, c);
            }
        }
    }
    return aligned;
};

/** Embedding of an aligned face, with length 1. */
const embedFace = async (rec, aligned, priority) => {
    const out = await runQueued(() => {
        const plane = FACE_SIZE * FACE_SIZE;
        const input = recInput; // RGB, 0–255: SFace scales the values itself
        for (let i = 0; i < plane; i++) {
            for (let c = 0; c < 3; c++) input[c * plane + i] = aligned[i * 3 + c];
        }
        return rec.run({
            [rec.inputNames[0]]: new ort.Tensor("float32", input, [1, 3, FACE_SIZE, FACE_SIZE]),
        });
    }, priority);
    return Array.from(normalized(out[rec.outputNames[0]].data));
};

// ── Selfies ───────────────────────────────────────────────────────────────────

const boxArea = ({ box }) => (box[2] - box[0]) * (box[3] - box[1]);

/** The same image turned by a multiple of 90°, or with a black border around it. */
const altered = async (image, { angle = 0, border = 0 }) => {
    let pipeline = fromRaw(image);
    if (angle) pipeline = pipeline.rotate(angle);
    if (border) pipeline = pipeline.extend({ top: border, bottom: border, left: border, right: border, background: "#000" });
    const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height };
};

/**
 * Find the guest in their selfie: the largest face, which is the person holding
 * the phone and not someone behind them. The detector is sure of an upright face
 * (0.90 and more on test selfies). Below that the selfie may be sideways, which
 * it reads as a doubtful upright face, or so close that the face fills the frame.
 * So the other ways up, and a border for room, are tried and the surest wins.
 */
const findSelfieFace = async (det, image) => {
    const changes = [
        null,
        { border: Math.round(Math.max(image.width, image.height) * 0.4) },
        { angle: 90 }, { angle: 270 }, { angle: 180 },
    ];
    let best = null;
    for (const change of changes) {
        const view = change ? await altered(image, change) : image;
        const faces = await detectFaces(det, view, { tiled: false, priority: "high" });
        if (!faces.length) continue;
        const face = faces.reduce((a, b) => (boxArea(b) > boxArea(a) ? b : a));
        if (!best || face.score > best.face.score) best = { view, face };
        if (!change && face.score >= SURE_SELFIE) break;
    }
    return best;
};

/**
 * Why a selfie should be taken again, or null. The model copes well with blur,
 * dim light and a turned head, so only extremes beyond the measured range are
 * refused: sending a guest back for no reason is worse than a weaker match.
 */
const selfieProblem = ({ width, brightness, sharpness, turn }) => {
    if (width < 50) return "too_small";
    if (brightness < 16) return "too_dark";
    if (sharpness < 0.006) return "blurry";
    if (turn > 1.1) return "turned_away";
    return null;
};

/** Mean brightness, and how much fine detail there is relative to contrast. */
const measureFace = (aligned) => {
    const grey = new Float32Array(FACE_SIZE * FACE_SIZE);
    for (let i = 0; i < grey.length; i++) grey[i] = 0.299 * aligned[i * 3] + 0.587 * aligned[i * 3 + 1] + 0.114 * aligned[i * 3 + 2];
    let sum = 0, square = 0, detail = 0, n = 0;
    for (let y = 24; y < 100; y++) {
        for (let x = 24; x < 88; x++) {
            const i = y * FACE_SIZE + x;
            const edge = 4 * grey[i] - grey[i - 1] - grey[i + 1] - grey[i - FACE_SIZE] - grey[i + FACE_SIZE];
            sum += grey[i]; square += grey[i] * grey[i]; detail += edge * edge; n++;
        }
    }
    const mean = sum / n;
    return { brightness: mean, sharpness: detail / n / Math.max(1, square / n - mean * mean) };
};

/** 0 when facing the camera, about 1 when the nose is level with one eye. */
const turnOf = ([eyeA, eyeB, nose]) => {
    const dx = eyeB[0] - eyeA[0], dy = eyeB[1] - eyeA[1];
    const along = ((nose[0] - eyeA[0]) * dx + (nose[1] - eyeA[1]) * dy) / (dx * dx + dy * dy || 1);
    return Math.abs(along - 0.5) * 2;
};

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Read a guest selfie (file path or Buffer): `{ descriptor }`, or
 * `{ reason }` when it cannot be used. `checks` holds what was measured.
 */
const analyzeSelfie = async (input) => {
    const { det, rec } = await ensureModels();
    freeMemory();
    const found = await findSelfieFace(det, await decodeImage(input, SELFIE_MAX_PX));
    if (!found) return { reason: "no_face" };
    const { view, face: main } = found;
    const aligned = await alignFace(view, main.landmarks);
    const checks = { ...measureFace(aligned), turn: turnOf(main.landmarks), width: main.box[2] - main.box[0] };
    const reason = selfieProblem(checks);
    return reason ? { reason, checks } : { descriptor: await embedFace(rec, aligned, "high"), checks };
};

/** Every usable face in an event photo, with descriptor and bounding box. */
const detectAllFaces = async (input) => {
    const { det, rec } = await ensureModels();
    freeMemory();
    const image = await decodeImage(input, PHOTO_MAX_PX);
    const faces = (await detectFaces(det, image, { tiled: true, priority: "low" }))
        .filter(({ box: [x1, y1, x2, y2] }) => x2 - x1 >= MIN_FACE_PX && y2 - y1 >= MIN_FACE_PX);
    if (faces.length > MAX_FACES_PER_PHOTO) {
        console.warn(`[FaceService] ${faces.length} faces found — using the best ${MAX_FACES_PER_PHOTO}`);
    }

    const results = [];
    for (const { box: [x1, y1, x2, y2], landmarks } of faces.slice(0, MAX_FACES_PER_PHOTO)) {
        results.push({
            descriptor: await embedFace(rec, await alignFace(image, landmarks), "low"),
            box: { x: x1, y: y1, width: x2 - x1, height: y2 - y1 },
        });
    }
    return results;
};

module.exports = { ensureModels, analyzeSelfie, detectAllFaces };
