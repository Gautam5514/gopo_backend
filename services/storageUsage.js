const r2 = require("./r2Service");

// How full the photo storage is, for the superadmin. Cloudflare gives 10 GB a month
// free and charges for what goes above it; it does not stop or warn by itself.
const GB = 1e9;
const FREE_BYTES = 10 * GB;
const WARN_BYTES = 9 * GB;
const KEEP_MS = 5 * 60_000; // counting lists every picture, 1,000 per request

let last = null;
let running = null;

exports.getStorageUsage = async () => {
  if (last && Date.now() - last.at < KEEP_MS) return last.usage;
  running ??= r2.usedBytes()
    .then((usedBytes) => {
      last = { at: Date.now(), usage: { usedBytes, freeBytes: FREE_BYTES, warn: usedBytes >= WARN_BYTES } };
      return last.usage;
    })
    .finally(() => { running = null; });
  return running;
};
