const fs = require("fs");
const Job = require("../models/Job");
const Photo = require("../models/Photo");
const Guest = require("../models/Guest");
const Event = require("../models/Event");
const Lock = require("../models/Lock");
const sharp = require("sharp");
const faceService = require("../services/faceService");
const storageService = require("../services/storageService");
const emailService = require("../services/emailService");
const { removeFiles } = require("../utils/uploads");
const { selfieAdvice } = require("../utils/selfieAdvice");
const { requestMatching, runDueMatching } = require("../services/matchService");

// Guest selfies and event photos have separate slots, so a 500-photo upload
// never makes guests wait. Inference itself still runs one at a time, selfies
// first; extra slots let uploads overlap with it.
const envCount = (name, fallback) => Math.max(1, Number(process.env[name] || fallback));
const POOLS = [
    { type: "guest_selfie",   concurrency: envCount("SELFIE_WORKER_CONCURRENCY", 6), idleMs: 1_000, active: 0 },
    { type: "face_detection", concurrency: envCount("PHOTO_WORKER_CONCURRENCY", 3),  idleMs: 5_000, active: 0 },
];
const BUSY_POLL_MS      = 250;           // poll quickly while there are jobs
const MATCH_POLL_MS     = 2_000;
const DB_ERROR_POLL_MS  = 15_000;        // back off longer after a MongoDB error
// A job may wait long behind a rush of selfies, and giving up on it would only
// do the work twice. Real hangs end sooner: faceService watches the face worker
// and image storage uploads have their own limit.
const JOB_TIMEOUT_MS    = 2 * 60 * 60_000;
const STALE_AFTER_MS    = JOB_TIMEOUT_MS + 5 * 60_000; // must be longer, or a job could run twice at once
// Retries are for trouble that passes: network, image storage, database, face worker.
// 15 s, 30 s, 1 min … then every 10 min, which lasts through an outage of about
// three hours. An image that cannot be read fails at once instead.
const MAX_ATTEMPTS      = 24;
const BACKOFF_BASE_MS   = 15_000;
const BACKOFF_MAX_MS    = 10 * 60_000;
const MAX_CRASHES       = 3;             // an image that ends the face worker this often is given up

let running          = false;
const STALE_CHECK_INTERVAL_MS  = 60_000;
const ORPHAN_CHECK_INTERVAL_MS = 5 * 60_000;
const ORPHAN_AFTER_MS          = 10 * 60_000;

// Boxes are found by the face engine on the photo at up to this size (PHOTO_MAX_PX
// in faceEngine.js) and stored for the smaller image that is kept.
const DETECTION_MAX_PX = 3840;

sharp.cache(false); // see faceEngine.js
if (process.env.RENDER) sharp.concurrency(1);

// ── Helpers ────────────────────────────────────────────────────────────────────

const unlinkSilent = (p) => removeFiles([p]);

const backoffMs = (attempts) => Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (attempts - 1));

/** An error that no retry will change. `reason` is set when the image is to blame. */
const permanentError = (message, reason) => Object.assign(new Error(message), { permanent: true, reason });

// Only a photo still waiting: a late failure must not undo a finished upload.
const markPhotoFailed = (photoId) =>
    Photo.updateOne(
        { _id: photoId, cloudinaryUrl: null },
        { $set: { cloudinaryUrl: "upload_failed", detectedFaces: [] } }
    );

/** Upright JPEG of an uploaded file, to be stored, plus its size and that of the original. */
const prepareImage = async (file, maxPx, quality) => {
    await fs.promises.access(file).catch((err) => {
        throw err.code === "ENOENT" ? permanentError("Uploaded file is missing") : err;
    });
    try {
        // failOn "none": a file cut short in transfer still shows most of the picture.
        const source = sharp(file, { failOn: "none" });
        const { autoOrient: original } = await source.metadata();
        const { data, info } = await source
            .rotate()                                             // apply EXIF orientation once
            .resize(maxPx, maxPx, { fit: "inside", withoutEnlargement: true })
            .jpeg({ quality, mozjpeg: false })
            .toBuffer({ resolveWithObject: true });
        return { image: data, width: info.width, original };
    } catch (err) {
        if (/memory|too many open files/i.test(err.message)) throw err; // the server's problem
        throw permanentError(`Image cannot be read: ${err.message}`, "unreadable");
    }
};

/**
 * Run the face engine on the original file, or on the prepared JPEG when the
 * engine cannot read the original or it has already crashed the worker twice.
 */
const readFaces = async (method, job, image) => {
    const options = { alone: job.crashes > 0 };
    if (job.crashes < MAX_CRASHES - 1) {
        try {
            return { result: await faceService[method](job.payload.tempPath, options), fromOriginal: true };
        } catch (err) {
            if (err.workerDied) throw err;
            console.warn(`[Worker] Job ${job._id}: original not usable (${err.message}), trying the resized image`);
        }
    }
    return { result: await faceService[method](image, options), fromOriginal: false };
};

// ── Event photos ──────────────────────────────────────────────────────────────

const discardImage = (publicId) => storageService.deleteImage(publicId)
    .catch((err) => console.error("Image cleanup failed:", err.message));

const processPhoto = async (job) => {
    const { photoId, tempPath, eventId } = job.payload;
    console.log(`[Worker] ▶ Starting photo ${photoId} for event ${eventId} (attempt ${job.attempts})`);

    // Idempotency: if a previous attempt already uploaded successfully, skip.
    const existing = await Photo.findById(photoId).select("cloudinaryUrl").lean();
    if (!existing) return unlinkSilent(tempPath); // deleted, or its upload was rolled back
    if (existing.cloudinaryUrl && existing.cloudinaryUrl !== "upload_failed") {
        unlinkSilent(tempPath);
        await requestMatching(eventId);
        return;
    }

    // Resized to at most 1920 px: ~300–600 KB instead of 5–10 MB
    // for a camera JPEG, so the upload is 5–10× faster.
    const t0 = Date.now();
    const { image, width, original } = await prepareImage(tempPath, 1920, 85);
    console.log(`[Worker] Resize done in ${Date.now() - t0}ms (${(image.length / 1024).toFixed(0)} KB) — photo ${photoId}`);

    // Face detection first — it is the slow, CPU-bound step and the most likely
    // to hit the job timeout. Running it before the upload means a
    // timeout leaves no orphaned image in storage.
    // It is kept in case the upload fails, so that an outage does not cost a
    // detection per retry. Matching ignores it until faceModel is set as well.
    const unfinished = { _id: photoId, cloudinaryUrl: { $in: [null, "upload_failed"] } };
    if (job.payload.facesFoundBy !== faceService.FACE_MODEL) {
        const { result: faces, fromOriginal } = await readFaces("detectAllFaces", job, image);
        const longest = Math.max(original.width, original.height);
        const scale = fromOriginal
            ? (width / original.width) * Math.max(1, longest / DETECTION_MAX_PX)
            : 1;
        const detectedFaces = faces.map(({ descriptor, box }) => ({
            descriptor,
            box: { x: box.x * scale, y: box.y * scale, width: box.width * scale, height: box.height * scale },
        }));
        console.log(`[Worker] Face detection done in ${Date.now() - t0}ms — ${faces.length} face(s) — photo ${photoId}`);
        await Photo.updateOne(unfinished, { $set: { detectedFaces } });
        await Job.updateOne({ _id: job._id }, { $set: { "payload.facesFoundBy": faceService.FACE_MODEL } });
    }

    const uploadResult = await storageService.uploadImage(image, "event_photos");
    console.log(`[Worker] Upload done in ${Date.now() - t0}ms — photo ${photoId}`);

    const { matchedCount } = await Photo.updateOne(unfinished, {
        $set: {
            cloudinaryUrl: uploadResult.secure_url,
            publicId:      uploadResult.public_id,
            faceModel:     faceService.FACE_MODEL,
        },
    });
    if (!matchedCount) discardImage(uploadResult.public_id); // deleted, or finished by another attempt

    unlinkSilent(tempPath);
    await requestMatching(eventId);
};

// ── Guest selfies ─────────────────────────────────────────────────────────────

/**
 * Tell the guest their selfie did not work, unless they have already sent another
 * or it turned out fine after all.
 */
const rejectSelfie = async ({ guestId, registrationId, name, tempPath }, selfieStatus, selfieReason) => {
    const guest = await Guest.findOneAndUpdate(
        { _id: guestId, registrationId, selfieStatus: "processing" },
        { $set: { selfieStatus, selfieReason } }
    ).select("email eventId").lean();
    unlinkSilent(tempPath);
    if (!guest) return;
    const event = await Event.findOne({ code: guest.eventId }).select("name").lean().catch(() => null);
    emailService.sendSelfieProblemEmail(guest.email, name, guest.eventId, event?.name, selfieAdvice(selfieReason))
        .catch((err) => console.error("Selfie problem email failed:", err.message));
};

const processSelfie = async (job) => {
    const { guestId, registrationId, name, tempPath } = job.payload;
    const current = { _id: guestId, registrationId };

    // Deleted their data, or already sent a newer selfie.
    const guest = await Guest.findOne(current).select("selfieStatus eventId").lean();
    if (!guest) return unlinkSilent(tempPath);

    // Finished by an earlier attempt that was interrupted before the job was
    // marked done. The file is gone, so going on would report a failure.
    if (guest.selfieStatus !== "processing") {
        unlinkSilent(tempPath);
        if (guest.selfieStatus === "ready") await requestMatching(guest.eventId);
        return;
    }

    const { image } = await prepareImage(tempPath, 1280, 88);
    const { result } = await readFaces("analyzeSelfie", job, image);
    if (!result.descriptor) return rejectSelfie(job.payload, "no_face", result.reason);

    const uploaded = await storageService.uploadImage(image, "event_selfies");

    const before = await Guest.findOneAndUpdate(
        current,
        {
            $set: {
                name,
                selfieUrl:      uploaded.secure_url,
                selfiePublicId: uploaded.public_id,
                faceDescriptor: result.descriptor,
                faceModel:      faceService.FACE_MODEL,
                selfieStatus:   "ready",
                selfieReason:   null,
            },
        },
        { returnDocument: "before" }
    ).select("email eventId selfiePublicId").lean().catch(async (err) => {
        // The retry uploads again, so this copy must not stay behind, unless the
        // update did go through and only its answer was lost.
        const saved = await Guest.exists({ _id: guestId, selfiePublicId: uploaded.public_id });
        if (!saved) discardImage(uploaded.public_id);
        throw err;
    });
    unlinkSilent(tempPath);

    if (!before) return discardImage(uploaded.public_id); // replaced or deleted meanwhile

    // Matches found with the old selfie stay until matching has run again and
    // replaced them, so the gallery is never empty in between.
    if (before.selfiePublicId) discardImage(before.selfiePublicId);
    await requestMatching(before.eventId);

    const event = await Event.findOne({ code: before.eventId }).select("name").lean();
    emailService.sendGuestOnboardingEmail(before.email, name, before.eventId, event?.name || null)
        .catch((err) => console.error("Guest onboarding email failed:", err.message));
};

const PROCESSORS = { face_detection: processPhoto, guest_selfie: processSelfie };

// ── Job state transitions ──────────────────────────────────────────────────────

const completeJob = (id) =>
    Job.updateOne({ _id: id }, { $set: { status: "done", processingStartedAt: null } }).catch(() => {});

/** Give up on a job for good and record it on the photo or guest. */
const giveUp = async (job, err) => {
    // The job is marked last. If the database goes away in between, the job goes
    // stale and this runs again, instead of a photo or guest waiting forever.
    if (job.type === "guest_selfie") {
        // Without a reason it was our trouble, and the guest is not told otherwise.
        await rejectSelfie(job.payload, err.reason ? "no_face" : "failed", err.reason || "technical");
    } else {
        const { photoId, eventId, tempPath } = job.payload;
        await markPhotoFailed(photoId);
        unlinkSilent(tempPath);
        await requestMatching(eventId);
    }
    await Job.updateOne({ _id: job._id }, {
        $set: { status: "failed", error: err.message, crashes: job.crashes, processingStartedAt: null, nextRetryAt: null },
    });
};

const recordFailure = async (job, err) => {
    const final = err.permanent || job.crashes >= MAX_CRASHES || job.attempts >= MAX_ATTEMPTS;
    console.error(
        `[Worker] Job ${job._id} failed (attempt ${job.attempts}, ${final ? "giving up" : "will retry"}):`,
        err.message
    );
    if (final) return giveUp(job, err);
    await Job.updateOne({ _id: job._id }, {
        $set: {
            status:              "pending",
            error:               err.message,
            crashes:             job.crashes || 0,
            processingStartedAt: null,
            nextRetryAt:         new Date(Date.now() + backoffMs(job.attempts)),
        },
    });
};

const failJob = async (job, err) => {
    if (err.suspect) job.crashes = (job.crashes || 0) + 1;
    for (let tries = 1; ; tries++) {
        try {
            return await recordFailure(job, err);
        } catch (dbErr) {
            // The database is away. Wait for it for a few minutes; after that the
            // job is taken back once it goes stale.
            if (!running || tries >= 20) throw dbErr;
            await new Promise((resolve) => setTimeout(resolve, DB_ERROR_POLL_MS));
        }
    }
};

// ── Polling helpers ────────────────────────────────────────────────────────────

// Atomically claim a job: a retry that is due, or else the oldest new one. Two
// queries, because each of them can go straight to its job in the index.
const claimNextJob = async (type) => {
    const claim = (nextRetryAt, sort) => Job.findOneAndUpdate(
        { type, status: "pending", nextRetryAt },
        {
            $set: { status: "processing", processingStartedAt: new Date() },
            $inc: { attempts: 1 },
        },
        { sort, returnDocument: "after" }
    );
    return (await claim({ $lte: new Date() }, { nextRetryAt: 1 })) || claim(null, { createdAt: 1 });
};

/**
 * Take back jobs that were claimed but never finished (e.g. the server crashed).
 * Those out of attempts are given up here. One that keeps being interrupted is
 * slowed down like any other retry, in case it is what brings the server down.
 */
const recoverJobs = async (filter) => {
    const jobs = await Job.find({ ...filter, status: "processing" }).lean();
    for (const job of jobs) {
        if (job.attempts >= MAX_ATTEMPTS) {
            await giveUp(job, new Error("Job never finished"));
            continue;
        }
        const nextRetryAt = job.attempts > 1 ? new Date(Date.now() + backoffMs(job.attempts)) : null;
        await Job.updateOne(
            { _id: job._id, status: "processing" },
            { $set: { status: "pending", processingStartedAt: null, nextRetryAt } }
        );
    }
    if (jobs.length) console.warn(`[Worker] Took back ${jobs.length} unfinished job(s)`);
};

const reclaimStaleJobs = () =>
    recoverJobs({ processingStartedAt: { $lt: new Date(Date.now() - STALE_AFTER_MS) } });

// A crash between storing photos and queueing their jobs leaves photos nobody
// will process, shown as "processing" forever.
const failOrphanPhotos = async (olderThan) => {
    const codes = await Event.distinct("code");
    const waiting = await Photo.find({
        eventId: { $in: codes }, cloudinaryUrl: null, createdAt: { $lt: olderThan },
    }).select("eventId").lean();
    if (!waiting.length) return;
    const queued = new Set(await Job.distinct("payload.photoId", {
        type: "face_detection", status: { $in: ["pending", "processing"] },
    }));
    const orphans = waiting.filter((photo) => !queued.has(photo._id.toString()));
    for (const photo of orphans) await markPhotoFailed(photo._id);
    for (const eventId of new Set(orphans.map((photo) => photo.eventId))) await requestMatching(eventId);
    if (orphans.length) console.warn(`[Worker] Marked ${orphans.length} photo(s) without a job as failed`);
};

// Wrap a job in a hard timeout so a hanging job never blocks the worker forever.
const withTimeout = (promise, ms) => {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Job timed out after ${ms / 1000}s`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

// ── Main poll tick ─────────────────────────────────────────────────────────────

const poll = async (pool) => {
    while (running && pool.active < pool.concurrency) {
        const job = await claimNextJob(pool.type);
        if (!job) break;

        pool.active++;
        withTimeout(PROCESSORS[job.type](job), JOB_TIMEOUT_MS)
            .then(() => completeJob(job._id))
            .catch((err) => failJob(job, err))
            .catch((err) => console.error(`[Worker] Could not record failure of job ${job._id}:`, err.message))
            .finally(() => { pool.active--; });
    }
    return pool.active > 0; // busy: look again soon
};

// ── Lifecycle ──────────────────────────────────────────────────────────────────

// Detect transient MongoDB connection errors so we back off longer before
// retrying — the driver reconnects automatically but needs a few seconds.
const isDbError = (err) =>
    err.name === "MongoNetworkError" ||
    err.name === "MongoServerSelectionError" ||
    /interrupted|timed out|ECONNRESET|ENOTFOUND/i.test(err.message);

let matchingNow = null; // the current matching run; shutdown waits for it

// Repeat `tick` until shutdown, never overlapping itself. It returns true when
// there is more to do, which selects the shorter delay.
const loop = async (name, tick, busyMs, idleMs) => {
    while (running) {
        let delay = idleMs;
        try {
            if (await tick()) delay = busyMs;
        } catch (err) {
            if (isDbError(err)) delay = DB_ERROR_POLL_MS;
            console.error(`[Worker] ${name} error:`, err.message);
        }
        await new Promise((resolve) => setTimeout(resolve, delay));
    }
};

// This is the only API process, so at startup nobody is working on a job marked
// "processing" or holds a matching lock: both were left by a crash.
const recoverFromCrash = async () => {
    await recoverJobs({});
    await Lock.deleteMany({ key: /^matching:/ });
};

const warnAboutOldFaces = async () => {
    const old = { $ne: faceService.FACE_MODEL };
    const guests = await Guest.countDocuments({ faceModel: old, "faceDescriptor.0": { $exists: true } });
    const photos = await Photo.countDocuments({ faceModel: old, cloudinaryUrl: /^https?:/ });
    if (guests || photos) {
        console.warn(
            `⚠️  ${guests} guest(s) and ${photos} photo(s) were read by an older face model and are left out ` +
            "of matching. Run: npm run reembed-faces -- --apply"
        );
    }
};

exports.startJobRunner = async () => {
    running = true;
    const startedAt = new Date();
    while (running) {
        try {
            await recoverFromCrash();
            break;
        } catch (err) {
            console.error("[Worker] Startup recovery failed, will retry:", err.message);
            await new Promise((resolve) => setTimeout(resolve, DB_ERROR_POLL_MS));
        }
    }
    if (!running) return;

    failOrphanPhotos(startedAt).catch((err) => console.error("[Worker] Orphan check failed:", err.message));
    warnAboutOldFaces().catch((err) => console.error("[Worker] Face model check failed:", err.message));
    for (const pool of POOLS) loop(pool.type, () => poll(pool), BUSY_POLL_MS, pool.idleMs);
    loop("matching", () => (matchingNow = runDueMatching()), MATCH_POLL_MS, MATCH_POLL_MS);
    loop("stale jobs", reclaimStaleJobs, STALE_CHECK_INTERVAL_MS, STALE_CHECK_INTERVAL_MS);
    loop("orphan photos", () => failOrphanPhotos(new Date(Date.now() - ORPHAN_AFTER_MS)), ORPHAN_CHECK_INTERVAL_MS, ORPHAN_CHECK_INTERVAL_MS);
    // Load models now, so a missing file shows at startup and not at the first guest.
    faceService.ensureModels().catch((err) => console.error("❌", err.message));
    console.log(`✅ Job runner started (${POOLS.map((p) => `${p.type}: ${p.concurrency}`).join(", ")})`);
};

exports.stopJobRunner = async () => {
    running = false;
    // Let matching record the emails it is sending, or they would be sent again.
    await Promise.race([
        Promise.resolve(matchingNow).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 5_000)),
    ]);

    // Release any jobs currently marked "processing" back to "pending"
    // BEFORE the HTTP server and MongoDB connection close.  This is the
    // critical step: if we don't do it here, the jobs stay in "processing"
    // and the new process has to wait up to STALE_AFTER_MS before
    // reclaiming them.  Doing it here means the very first poll on the new
    // server picks them up immediately.
    try {
        const { modifiedCount } = await Job.updateMany(
            { status: "processing" },
            // Interrupted by us, so it should not count as a failed attempt.
            { $set: { status: "pending", processingStartedAt: null }, $inc: { attempts: -1 } }
        );
        if (modifiedCount > 0) {
            console.log(`[Worker] Released ${modifiedCount} in-progress job(s) back to queue for next startup`);
        }
    } catch (err) {
        // MongoDB may already be closing — stale reclaim on the new server
        // will handle it after STALE_AFTER_MS.
        console.warn("[Worker] Could not release in-progress jobs on shutdown:", err.message);
    }

    const active = POOLS.reduce((sum, pool) => sum + pool.active, 0);
    if (active > 0) {
        console.warn(`[Worker] Shutdown with ${active} job(s) will be retried on next startup`);
    }
};
