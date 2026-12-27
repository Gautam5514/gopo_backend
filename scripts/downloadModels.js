#!/usr/bin/env node
"use strict";

/**
 * Downloads the face models (YuNet, MIT and SFace, Apache-2.0).
 * URLs are pinned to a commit and every file is checked against its SHA-256,
 * so a changed or truncated download can never be loaded.
 *
 *   npm run download-models
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");

const OUT_DIR = path.join(__dirname, "../models/face");

const MODELS = [
    {
        file: "yunet_2023mar.onnx",
        url: "https://huggingface.co/opencv/face_detection_yunet/resolve/3cc26e7f1014a5ee5d74a42acee58bafc9d0a310/face_detection_yunet_2023mar.onnx",
        sha256: "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
    },
    {
        file: "sface_2021dec.onnx",
        url: "https://huggingface.co/opencv/face_recognition_sface/resolve/3d7082438a6e4551e840c9b2bb60b71e8da4b524/face_recognition_sface_2021dec.onnx",
        sha256: "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79",
    },
];

const sha256 = async (file) => {
    const hash = crypto.createHash("sha256");
    await pipeline(fs.createReadStream(file), hash);
    return hash.digest("hex");
};

const fetchModel = async ({ file, url, sha256: expected }) => {
    const target = path.join(OUT_DIR, file);
    if (fs.existsSync(target) && (await sha256(target)) === expected) {
        console.log(`✓ ${file} already present`);
        return;
    }

    console.log(`⬇️  ${file}…`);
    const temp = `${target}.part`;
    try {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
        await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(temp));
        const actual = await sha256(temp);
        if (actual !== expected) throw new Error(`Checksum mismatch for ${file}: got ${actual}`);
        fs.renameSync(temp, target);
        console.log(`✓ ${file} (${(fs.statSync(target).size / 1_048_576).toFixed(1)} MB)`);
    } finally {
        fs.rmSync(temp, { force: true });
    }
};

(async () => {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    for (const model of MODELS) await fetchModel(model);
    console.log("✅ Face models ready");
})().catch((err) => {
    console.error("❌ Download failed:", err.message);
    process.exit(1);
});
