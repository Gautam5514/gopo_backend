"use strict";

/**
 * Face recognition for the rest of the app.
 *
 * Inference would block the event loop for 100+ ms per face and freeze every
 * other request, so it runs in a child process (faceWorker.js). If that process
 * crashes or hangs, only the calls it was working on fail; waiting ones go to a
 * new process, and the API itself stays up.
 */

const path = require("path");
const { fork } = require("child_process");

// Stored next to every descriptor. Embeddings from different models live
// in unrelated spaces, so comparing them silently yields garbage. Change this whenever the weights, the alignment or the way faces are
// read change, and run `npm run reembed-faces`.
const FACE_MODEL = "sface-2021dec";

// The child is taken to be stuck after this long without any answer. Counted
// from its last answer and not per call, because a call may just be waiting
// behind others.
const REPLY_TIMEOUT_MS   = 3 * 60_000;
const LOADING_TIMEOUT_MS = 5 * 60_000;
const WATCHDOG_MS        = 5_000;

// How many calls of each kind the child gets at once. The rest wait here, where
// a crash does not reach them.
const IN_FLIGHT = { selfie: 2, photo: 1 };

// ── Child process ─────────────────────────────────────────────────────────────

let _worker = null;
let _nextId = 0;
const _waiting = { selfie: [], photo: [] };

/**
 * `workerDied`: the call failed because the process ended, not because of its
 * answer. `suspect`: the call was being worked on, so its image may be the cause.
 */
const diedError = (message, suspect) => Object.assign(new Error(message), { workerDied: true, suspect });

const send = (worker, call) => {
    const id = ++_nextId;
    if (!worker.inFlight.size) worker.lastReplyAt = Date.now();
    worker.inFlight.set(id, call);
    worker.child.send({ id, method: call.method, input: call.input }, (err) => {
        if (!err || !worker.inFlight.delete(id)) return;
        call.reject(diedError(`Face worker unreachable: ${err.message}`, false));
        worker.child.kill("SIGKILL");
    });
};

const startWorker = () => {
    const child = fork(path.join(__dirname, "faceWorker.js"), {
        serialization: "advanced",
        execArgv: [...process.execArgv, "--expose-gc"],
        // Linux: return freed memory at once instead of keeping it for later.
        env: { ...process.env, MALLOC_ARENA_MAX: "2", MALLOC_MMAP_THRESHOLD_: "131072", MALLOC_TRIM_THRESHOLD_: "131072" },
    });
    const worker = { child, inFlight: new Map(), loaded: false, ready: false, lastReplyAt: 0, stuck: null };

    child.on("message", ({ id, result, error, progress }) => {
        worker.lastReplyAt = Date.now();
        if (progress) return;
        const call = worker.inFlight.get(id);
        worker.inFlight.delete(id);
        if (error === undefined) {
            worker.loaded = true;
            call?.resolve(result);
        } else {
            call?.reject(new Error(error));
        }
        dispatch();
    });

    const watchdog = setInterval(() => {
        const limit = worker.loaded ? REPLY_TIMEOUT_MS : LOADING_TIMEOUT_MS;
        if (!worker.inFlight.size || Date.now() - worker.lastReplyAt < limit) return;
        worker.stuck = `no answer for ${limit / 60_000} min`;
        child.kill("SIGKILL"); // SIGTERM is ignored there
    }, WATCHDOG_MS);
    watchdog.unref();

    const onGone = (reason) => {
        clearInterval(watchdog);
        if (_worker !== worker) return;
        _worker = null;
        const lost = [...worker.inFlight.values()];
        worker.inFlight.clear();
        // If it cannot even load the models, starting another at once would only
        // repeat that. Everybody is told, and retries later.
        if (!worker.loaded) for (const lane of Object.values(_waiting)) lost.push(...lane.splice(0));
        for (const { reject } of lost) reject(diedError(reason, worker.loaded));
        dispatch();
    };
    child.on("error", (err) => {
        child.kill("SIGKILL");
        onGone(`Face worker error: ${err.message}`);
    });
    child.on("exit", (code, signal) => onGone(`Face worker stopped (${worker.stuck || signal || code})`));

    // Loaded before the first image is sent, so that a crash during loading is
    // never blamed on an image.
    worker.loading = new Promise((resolve, reject) => {
        send(worker, { method: "ensureModels", resolve, reject });
    });
    const go = () => { worker.ready = true; dispatch(); };
    worker.loading.then(go, go);
    return worker;
};

/** Hand waiting calls to the child, as far as there is room. */
const dispatch = () => {
    if (!_waiting.selfie.length && !_waiting.photo.length) return;
    _worker ??= startWorker();
    const worker = _worker;
    if (!worker.ready) return;

    const running = [...worker.inFlight.values()];
    if (running.some((call) => call.alone)) return;
    for (const lane of Object.values(_waiting)) {
        if (!lane[0]?.alone) continue;
        // Nothing new starts until it has had its turn, or it could wait forever.
        if (!running.length) send(worker, lane.shift());
        return;
    }
    for (const [name, lane] of Object.entries(_waiting)) {
        let room = IN_FLIGHT[name] - running.filter((call) => call.lane === name).length;
        while (room-- > 0 && lane.length && !lane[0].alone) send(worker, lane.shift());
    }
};

const call = (lane, method, input, { alone = false } = {}) =>
    new Promise((resolve, reject) => {
        _waiting[lane].push({ lane, method, input, alone, resolve, reject });
        dispatch();
    });

/** Load the models ahead of the first photo. */
const ensureModels = () => (_worker ??= startWorker()).loading;

// Both take a file path or a Buffer. With `alone`, the image is processed while
// nothing else is: for one that may have crashed the process before, so that it
// cannot fail other people's photos as well.

/** Read a selfie: `{ descriptor }`, or `{ reason }` if it cannot be used. */
const analyzeSelfie = (input, options) => call("selfie", "analyzeSelfie", input, options);

/** Every usable face in an event photo, with descriptor and bounding box. */
const detectAllFaces = (input, options) => call("photo", "detectAllFaces", input, options);

/** End the child process, so that a script can exit. */
const stop = () => {
    if (_worker?.child.connected) _worker.child.disconnect();
};

module.exports = { FACE_MODEL, ensureModels, analyzeSelfie, detectAllFaces, stop };
