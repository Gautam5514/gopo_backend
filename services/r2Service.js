const crypto = require("crypto");

// Cloudflare R2 keeps the guests' selfies and event photos once all R2_*
// settings are there. The bucket is private: the database holds the plain
// address of a picture, which opens nothing, and viewUrl turns it into a link
// that works for a few days. Ids of pictures in R2 start with "r2:", which
// tells them from those on Cloudinary.
const SETTINGS = ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET"];
const PREFIX = "r2:";
const DAY_S = 24 * 60 * 60;
const LINK_SECONDS = 3 * DAY_S;
const REQUEST_SECONDS = 15 * 60;
const UPLOAD_TIMEOUT_MS = 120_000;
const DELETE_TIMEOUT_MS = 30_000;

const setting = (name) => (process.env[name] || "").trim();

exports.missingSettings = () => SETTINGS.filter((name) => !setting(name));
exports.isReady = () => exports.missingSettings().length === 0;
exports.isOurs = (id) => typeof id === "string" && id.startsWith(PREFIX);

const base = () => `https://${setting("R2_ACCOUNT_ID")}.r2.cloudflarestorage.com/${setting("R2_BUCKET")}/`;
const hmac = (key, text) => crypto.createHmac("sha256", key).update(text).digest();

/** AWS Signature Version 4 in the query string, which is what R2 accepts. */
const presign = (method, address, seconds, date) => {
  const url = new URL(address);
  const time = date.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const scope = `${time.slice(0, 8)}/auto/s3/aws4_request`;
  // Already in the alphabetical order the signature needs.
  const query = Object.entries({
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${setting("R2_ACCESS_KEY_ID")}/${scope}`,
    "X-Amz-Date": time,
    "X-Amz-Expires": String(seconds),
    "X-Amz-SignedHeaders": "host",
  }).map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("&");
  const canonical = [method, url.pathname, query, `host:${url.host}`, "", "host", "UNSIGNED-PAYLOAD"].join("\n");
  const hash = crypto.createHash("sha256").update(canonical).digest("hex");
  const key = scope.split("/").reduce(hmac, `AWS4${setting("R2_SECRET_ACCESS_KEY")}`);
  const signature = hmac(key, ["AWS4-HMAC-SHA256", time, scope, hash].join("\n")).toString("hex");
  return `${url.origin}${url.pathname}?${query}&X-Amz-Signature=${signature}`;
};

const request = async (method, key, { body, headers, timeout }) => {
  const url = presign(method, base() + key, REQUEST_SECONDS, new Date());
  const response = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeout) });
  const text = await response.text();
  if (!response.ok) {
    const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1];
    throw new Error(`Cloudflare R2 ${method} failed: HTTP ${response.status}${code ? ` ${code}` : ""}`);
  }
};

/** Store a JPEG under a random name. */
exports.uploadImage = async (buffer, folder) => {
  const key = `${folder}/${crypto.randomUUID()}.jpg`;
  await request("PUT", key, {
    body: buffer,
    headers: { "content-type": "image/jpeg", "cache-control": "private, max-age=86400" },
    timeout: UPLOAD_TIMEOUT_MS,
  });
  return { public_id: PREFIX + key, secure_url: base() + key };
};

/** Deleting a picture that is not there is not an error. */
exports.deleteImage = (id) => request("DELETE", id.slice(PREFIX.length), { timeout: DELETE_TIMEOUT_MS });

/**
 * A link that opens the picture for two to three days. It stays the same for a
 * whole day (UTC), so browsers and the app can keep using their copy. Addresses
 * that are not in the bucket are returned as they are.
 */
exports.viewUrl = (address) => {
  if (!address || !exports.isReady() || !address.startsWith(base())) return address;
  const today = Math.floor(Date.now() / 1000 / DAY_S) * DAY_S * 1000;
  return presign("GET", address, LINK_SECONDS, new Date(today));
};
