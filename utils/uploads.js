const fs = require("fs");
const path = require("path");

// Photos and selfies wait here until the job runner has processed them, so the
// folder must survive a restart. The system temp folder does not: on many
// servers it is memory-backed or emptied at boot. On hosts whose disk is reset
// on deploy (Render, Railway), point UPLOAD_DIR at a persistent disk.
const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, "../uploads"));
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const removeFiles = (paths) => {
  for (const file of paths) if (file) fs.unlink(file, () => {});
};

/** Files older than a day, by which time every job has long finished. */
const listOldUploads = async (maxAgeMs = 24 * 60 * 60 * 1000) => {
  const old = [];
  for (const name of await fs.promises.readdir(UPLOAD_DIR)) {
    if (!name.startsWith("gopo-")) continue;
    const file = path.join(UPLOAD_DIR, name);
    const stats = await fs.promises.stat(file).catch(() => null);
    if (stats && Date.now() - stats.mtimeMs > maxAgeMs) old.push(file);
  }
  return old;
};

module.exports = { UPLOAD_DIR, removeFiles, listOldUploads };
