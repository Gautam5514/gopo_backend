#!/usr/bin/env node
"use strict";

/**
 * Recomputes face descriptors made by an older model, from the images already
 * stored. Until this runs, those guests and photos are left out
 * of matching. Running it again continues with whatever is left.
 *
 *   npm run reembed-faces              # only count what would change
 *   npm run reembed-faces -- --apply   # write to the database in MONGO_URI
 */

const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env") });
const mongoose = require("mongoose");
const Guest = require("../models/Guest");
const Photo = require("../models/Photo");
const { FACE_MODEL, analyzeSelfie, detectAllFaces, stop } = require("../services/faceService");
const { requestMatching } = require("../services/matchService");
const { viewUrl } = require("../services/storageService");

const download = async (url) => {
    const response = await fetch(viewUrl(url), { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
};

(async () => {
    const apply = process.argv.includes("--apply");
    await mongoose.connect(process.env.MONGO_URI);

    const oldGuests = { faceModel: { $ne: FACE_MODEL }, selfieUrl: /^https?:/, "faceDescriptor.0": { $exists: true } };
    const oldPhotos = { faceModel: { $ne: FACE_MODEL }, cloudinaryUrl: /^https?:/ };
    console.log(`To convert: ${await Guest.countDocuments(oldGuests)} guest(s), ${await Photo.countDocuments(oldPhotos)} photo(s)`);

    if (apply) {
        const events = new Set();
        let done = 0, failed = 0;
        const convert = async (doc, label, work) => {
            try {
                await work();
                done++;
                events.add(doc.eventId);
                // Asked for every time: the script may be stopped halfway.
                await requestMatching(doc.eventId);
            } catch (err) {
                failed++;
                console.error(`${label} ${doc._id}: ${err.message}`);
            }
        };
        for await (const guest of Guest.find(oldGuests).select("selfieUrl eventId").lean().cursor()) {
            await convert(guest, "Guest", async () => {
                const { descriptor: faceDescriptor, reason } = await analyzeSelfie(await download(guest.selfieUrl));
                if (!faceDescriptor) throw new Error(`selfie not usable (${reason})`);
                await Guest.updateOne({ _id: guest._id, selfieUrl: guest.selfieUrl }, { $set: { faceDescriptor, faceModel: FACE_MODEL } });
            });
        }
        for await (const photo of Photo.find(oldPhotos).select("cloudinaryUrl eventId").lean().cursor()) {
            await convert(photo, "Photo", async () => {
                const detectedFaces = await detectAllFaces(await download(photo.cloudinaryUrl));
                await Photo.updateOne({ _id: photo._id }, { $set: { detectedFaces, faceModel: FACE_MODEL } });
            });
        }
        console.log(`Converted ${done}, failed ${failed}. The server rematches ${events.size} event(s).`);
    } else {
        console.log("Nothing changed. Add --apply to convert.");
    }
    stop();
    await mongoose.disconnect();
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
