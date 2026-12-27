#!/usr/bin/env node
"use strict";

/**
 * Tries the Cloudflare R2 settings in .env with one small picture: upload, open
 * through a signed link, download from the website (CORS), delete.
 *
 *   npm run check-r2
 */

const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env") });
const sharp = require("sharp");
const r2 = require("../services/r2Service");

const origins = (process.env.CORS_ORIGINS || "").split(",").map((o) => o.trim()).filter(Boolean);
let failed = false;
const step = async (name, hint, work) => {
  try {
    await work();
    console.log(`✅ ${name}`);
    return true;
  } catch (err) {
    failed = true;
    console.log(`❌ ${name}: ${err.cause?.code || err.message}\n   → ${hint}`);
    return false;
  }
};

(async () => {
  const missing = r2.missingSettings();
  if (missing.length) {
    console.log(`❌ Missing in .env: ${missing.join(", ")}`);
    process.exit(1);
  }
  const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#ffb900" } }).jpeg().toBuffer();
  let stored;
  const uploaded = await step("Upload", "Check the account id, the bucket name and the two keys. The token needs Object Read & Write.",
    async () => { stored = await r2.uploadImage(image, "check"); });
  if (!uploaded) process.exit(1);

  const open = (headers) => fetch(r2.viewUrl(stored.secure_url), { headers, signal: AbortSignal.timeout(20_000) });
  await step("Open through a signed link", "The token needs Object Read & Write.", async () => {
    const response = await open();
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    if (!Buffer.from(await response.arrayBuffer()).equals(image)) throw new Error("another file came back");
  });
  await step("Closed without a signature", "Turn off public access to the bucket.", async () => {
    if ((await fetch(stored.secure_url, { signal: AbortSignal.timeout(20_000) })).ok) throw new Error("anyone can open it");
  });
  if (!origins.length) console.log("⚠️  CORS not checked: CORS_ORIGINS is empty");
  for (const origin of origins) {
    await step(`Download button on ${origin}`, "Add this address to the bucket's CORS policy.", async () => {
      const allowed = (await open({ origin })).headers.get("access-control-allow-origin");
      if (allowed !== "*" && allowed !== origin) throw new Error("not allowed by CORS");
    });
  }
  await step("Count the storage used", "The token needs Object Read & Write.", async () => {
    console.log(`   ${((await r2.usedBytes()) / 1e9).toFixed(3)} GB of 10 GB free`);
  });
  await step("Delete", "The token needs Object Read & Write.", () => r2.deleteImage(stored.public_id));
  process.exit(failed ? 1 : 0);
})();
