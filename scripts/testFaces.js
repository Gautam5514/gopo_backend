#!/usr/bin/env node
"use strict";

/**
 * Tries the face engine on a folder of photos and prints how alike the people in
 * them are, how long it took and the most memory it used.
 *
 *   npm run test-faces                  # the samples in test/faces
 *   npm run test-faces -- ~/my-photos   # your own
 *
 * Every photo is compared by the main (largest) face of the one and all faces of
 * the other, like a selfie with an event photo. Name the photos of one person
 * asha-1.jpg, asha-2.jpg … to have the result checked.
 */

const fs = require("fs");
const path = require("path");
const engine = require("../services/faceEngine");

const dir = path.resolve(process.argv[2] || path.join(__dirname, "../test/faces"));
const threshold = Number(process.env.FACE_MATCH_THRESHOLD) || 0.465; // a small event, see faceMatcher.js
const megabytes = () => Math.round(process.resourceUsage().maxRSS / 1024);
const personOf = (file) => path.parse(file).name.replace(/[-_ ]?\d+$/, "").toLowerCase();
const similarity = (a, b) => a.reduce((sum, v, i) => sum + v * b[i], 0);

(async () => {
    const files = fs.readdirSync(dir).filter((f) => /\.(jpe?g|png|webp)$/i.test(f)).sort();
    if (files.length < 2) throw new Error(`Need at least two photos in ${dir}`);

    await engine.ensureModels();
    console.log(`Memory with the models loaded: ${megabytes()} MB\n`);

    const photos = [];
    for (const file of files) {
        const start = Date.now();
        const faces = await engine.detectAllFaces(path.join(dir, file));
        console.log(`${file}: ${faces.length} face(s), ${Date.now() - start} ms`);
        if (!faces.length) continue;
        const area = ({ box }) => box.width * box.height;
        photos.push({ file, faces, main: faces.reduce((a, b) => (area(b) > area(a) ? b : a)) });
    }

    console.log(`\nSimilarity (a match from ${threshold}):`);
    let wrong = 0;
    for (const [i, a] of photos.entries()) {
        for (const b of photos.slice(i + 1)) {
            const best = (one, other) => Math.max(...other.faces.map((f) => similarity(one.main.descriptor, f.descriptor)));
            const score = Math.max(best(a, b), best(b, a));
            const match = score >= threshold;
            const ok = match === (personOf(a.file) === personOf(b.file));
            if (!ok) wrong++;
            console.log(`  ${score.toFixed(3).padStart(6)}  ${match ? "match   " : "no match"}  ${a.file} / ${b.file}${ok ? "" : "   ← not what the names say"}`);
        }
    }
    console.log(`\n${wrong ? `${wrong} pair(s) differ from the file names` : "All pairs agree with the file names"}`);
    console.log(`Peak memory: ${megabytes()} MB (this process only; the API server needs its own)`);
})().catch((err) => {
    console.error(err.message);
    process.exit(1);
});
