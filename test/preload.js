"use strict";

// Loaded with `node -r` before index.js. Cuts the server off from everything
// real: .env is not read, and Cloudinary, Resend and Razorpay are stand-ins.
const fs = require("fs");

if (!process.env.TEST_RUN) throw new Error("test/preload.js needs the environment set by test/helpers.js");

const replaceModule = (name, exports) => {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

require("dotenv").config = () => ({ parsed: {} });

const record = (entry) => fs.appendFileSync(process.env.TEST_LOG, `${JSON.stringify(entry)}\n`);

// ── Cloudinary ────────────────────────────────────────────────────────────────
// Only deletes pictures from before R2; an upload would fail here.
const { uploader } = require("cloudinary").v2;
uploader.upload_stream = uploader.upload = () => { throw new Error("nothing may be uploaded to Cloudinary"); };
uploader.destroy = async (publicId) => {
  record({ type: "delete", publicId });
  return { result: "ok" };
};

// ── Resend ────────────────────────────────────────────────────────────────────
const mail = ({ to, subject, text, html }) => record({ type: "email", to, subject, text, html });
replaceModule("resend", {
  Resend: class {
    emails = { send: async (payload) => { mail(payload); return { data: { id: "test" } }; } };
    batch  = { send: async (payloads) => { payloads.forEach(mail); return { data: { data: [] } }; } };
  },
});

// ── Razorpay ──────────────────────────────────────────────────────────────────
const realFetch = globalThis.fetch;
let orders = 0;

// Cloudflare R2: a private bucket. Another library checks the signed links.
const { AwsClient } = require("aws4fetch");
const bucket = new Map();
const signer = new AwsClient({ accessKeyId: "key-id", secretAccessKey: "secret", service: "s3", region: "auto" });
const isSigned = async (url, method) => {
  const { origin, pathname, searchParams } = new URL(url);
  const expected = new URL(origin + pathname);
  expected.searchParams.set("X-Amz-Expires", searchParams.get("X-Amz-Expires") || "0");
  for (const [name, value] of searchParams) if (!name.startsWith("X-Amz-")) expected.searchParams.set(name, value);
  const signed = await signer.sign(expected, { method, aws: { signQuery: true, datetime: searchParams.get("X-Amz-Date") || undefined } });
  return new URL(signed.url).searchParams.get("X-Amz-Signature") === searchParams.get("X-Amz-Signature");
};

globalThis.fetch = async (url, options) => {
  if (String(url).includes("securetoken@system.gserviceaccount.com")) {
    return new Response(process.env.TEST_GOOGLE_KEYS, { status: 200, headers: { "content-type": "application/json" } });
  }
  const { hostname, pathname } = new URL(url);
  if (hostname === "account.r2.cloudflarestorage.com") {
    const key = pathname.replace("/bucket/", "");
    const method = options.method || "GET";
    if (!(await isSigned(url, method))) return new Response("<Code>AccessDenied</Code>", { status: 403 });
    if (method === "GET" && !key) {
      // Two pages: a pretend 9 GB file, then the real ones.
      const second = new URL(url).searchParams.get("continuation-token") === "next+/=";
      const sizes = second ? [...bucket.values()].map((image) => image.length) : [9e9];
      return new Response(sizes.map((size) => `<Contents><Size>${size}</Size></Contents>`).join("")
        + (second ? "" : "<NextContinuationToken>next+/=</NextContinuationToken>"));
    }
    if (method === "GET") {
      const image = bucket.get(key);
      return new Response(image ?? "", { status: image ? 200 : 404 });
    }
    if (method === "PUT") bucket.set(key, options.body);
    else bucket.delete(key);
    record({ type: method === "PUT" ? "r2-put" : "r2-delete", key, cache: options.headers?.["cache-control"] });
    return new Response(method === "PUT" ? "" : null, { status: method === "PUT" ? 200 : 204 });
  }
  if (hostname === "facedeliver.shop") return new Response("", { status: 404 }); // website not deployed
  if (!String(url).startsWith("https://api.razorpay.com/")) return realFetch(url, options);
  const order = { ...JSON.parse(options.body), id: `order_${Date.now()}_${++orders}` };
  return new Response(JSON.stringify(order), { status: 200 });
};

// ── Face engine ───────────────────────────────────────────────────────────────
// The "person" in a test image is its red channel. Set TEST_REAL_FACES=1 to run
// the real models instead.
if (!process.env.TEST_REAL_FACES) {
  const sharp = require("sharp");
  const faces = require("../services/faceService");
  const describe = async (input) => {
    const { channels } = await sharp(input).stats();
    const red = Math.round(channels[0].mean / 10);
    if (red === 0) return { reason: "no_face" }; // black image
    const descriptor = new Array(128).fill(0);
    descriptor[red] = 1;
    return { descriptor };
  };
  faces.ensureModels = async () => null;
  faces.analyzeSelfie = describe;
  faces.detectAllFaces = async (input) => {
    const face = await describe(input);
    return face.reason ? [] : [{ ...face, box: { x: 0, y: 0, width: 50, height: 50 } }];
  };
}
