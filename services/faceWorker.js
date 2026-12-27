"use strict";

// Child process that runs the face engine for faceService.js.
const os = require("os");
const engine = require("./faceEngine");

// Give way to the API process when the CPU is busy.
try { os.setPriority(10); } catch { /* not permitted — run at normal priority */ }

// Ctrl+C and pm2 signal the whole process group. The parent decides when to
// stop; closing the channel ends this process, even if the parent crashed.
process.on("SIGINT", () => {});
process.on("SIGTERM", () => {});
process.on("disconnect", () => process.exit(0));

process.on("message", async ({ id, method, input }) => {
    let reply;
    try {
        const result = await engine[method](input);
        reply = { id, result: method === "ensureModels" ? null : result };
    } catch (err) {
        reply = { id, error: err.message };
    }
    if (process.connected) process.send(reply, () => {});
});
