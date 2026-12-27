const Guest = require("../models/Guest");
const Photo = require("../models/Photo");
const Match = require("../models/Match");
const Event = require("../models/Event");
const Lock = require("../models/Lock");
const MatchRequest = require("../models/MatchRequest");
const faceService = require("./faceService");
const { createMatcher } = require("./faceMatcher");
const emailService = require("./emailService");
const { photoPicture } = require("./emailPicture");

const MATCHING_LOCK_MS = 10 * 60_000;

// Wait for a quiet moment before matching, but never longer than MAX_DELAY_MS.
const QUIET_MS     = 5_000;
const MAX_DELAY_MS = 30_000;
const RETRY_MS     = 15_000;

// Each run compares every photo with every guest. When guests keep arriving at a
// very large event, rest between runs in proportion to how long one takes, so
// matching never uses more than about a fifth of this process's time.
const REST_FACTOR = 4;
const restingUntil = new Map(); // eventId → timestamp

// Comparisons run on the main thread; hand control back this often so HTTP
// requests are still answered during a large event.
const YIELD_EVERY_MS = 15;

// Photos arrive in batches and matching runs after each one. A guest is emailed
// when the event's uploads are done, or after this long, and not again sooner.
const EMAIL_WAIT_MS      = 30 * 60_000;
const EMAIL_GIVE_UP_MS   = 24 * 60 * 60_000; // an address that still fails after a day is left alone

const acquireMatchingLock = async (eventId) => {
    const key = `matching:${eventId}`;
    const owner = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    const now = new Date();

    await Lock.deleteOne({ key, expireAt: { $lte: now } });
    try {
        await Lock.create({
            key,
            owner,
            expireAt: new Date(now.getTime() + MATCHING_LOCK_MS),
        });
        return { key, owner };
    } catch (err) {
        if (err.code === 11000) return null;
        throw err;
    }
};

const releaseMatchingLock = ({ key, owner }) =>
    Lock.deleteOne({ key, owner }).catch(() => {});

/**
 * Email guests who have photos they were not told about. Whether they were told
 * is stored on the match, so a failed email or a restart does not lose it.
 * `retryAt` is set when someone still has to be emailed later.
 */
const notifyGuests = async (guests, eventId) => {
    const now = Date.now();
    const guestIds = guests.map((g) => g._id);
    const [event, uploading, stats] = await Promise.all([
        Event.findOne({ code: eventId }).select("name").lean(),
        Photo.exists({ eventId, cloudinaryUrl: null }),
        Match.aggregate([
            { $match: { guestId: { $in: guestIds } } },
            { $group: {
                _id: "$guestId",
                total: { $sum: 1 },
                // Matches from before this field existed lack it and count as told.
                waitingSince: { $min: { $cond: [{ $and: [
                    { $eq: [{ $type: "$notifiedAt" }, "null"] },
                    { $gt: ["$createdAt", new Date(now - EMAIL_GIVE_UP_MS)] },
                ] }, "$createdAt", null] } },
            } },
            { $match: { waitingSince: { $ne: null } } },
        ]),
    ]);
    const guestById = new Map(guests.map((g) => [g._id.toString(), g]));
    const emailFailures = [];
    let notifiedGuests = 0, retryAt = null;
    const later = (time) => { retryAt = Math.min(retryAt ?? Infinity, time); };

    // sendPhotoReadyEmail goes through the email queue, which batches and paces.
    await Promise.all(stats.map(async ({ _id, total, waitingSince }) => {
        const guest = guestById.get(_id.toString());
        const dueAt = Math.max(
            uploading ? waitingSince.getTime() + EMAIL_WAIT_MS : 0,
            guest.photosEmailedAt ? guest.photosEmailedAt.getTime() + EMAIL_WAIT_MS : 0
        );
        if (dueAt > now) return later(dueAt);
        try {
            await emailService.sendPhotoReadyEmail(
                guest.email,
                guest.name,
                emailService.buildGuestLoginUrl(guest.email),
                { eventName: event?.name || eventId, matchCount: total, picture: await photoPicture(guest) }
            );
        } catch (err) {
            later(now + EMAIL_WAIT_MS);
            emailFailures.push({ email: guest.email, reason: err.message });
            console.error(`Photo ready email failed for guest ${guest._id}:`, err.message);
            return;
        }
        notifiedGuests++;
        const notifiedAt = new Date();
        await Promise.all([
            Guest.updateOne({ _id }, { $set: { photosEmailedAt: notifiedAt } }),
            Match.updateMany(
                { guestId: _id, notifiedAt: { $type: "null" }, createdAt: { $lte: new Date(now) } },
                { $set: { notifiedAt } }
            ),
        ]).catch((err) => console.error(`Could not record the email to guest ${guest._id}:`, err.message));
    }));
    return { notifiedGuests, emailFailures, retryAt };
};

/** Make the stored matches of these guests in these photos equal to `found`. */
const saveMatches = async (guests, photoIds, found) => {
    const keyOf = (photoId, guestId) => `${photoId}:${guestId}`;
    const wanted = new Map(found.map((m) => [keyOf(m.photo, m.guestId), m]));
    const inRun = new Set(photoIds.map(String));

    // Someone may have registered since a face was given to the next best guest,
    // or retaken a poor selfie: what no longer holds is taken back.
    const outdated = [];
    const stored = Match.find({ guestId: { $in: guests.map((g) => g._id) } }).select("photoId guestId").lean().cursor();
    for await (const match of stored) {
        if (!inRun.has(String(match.photoId))) continue;
        if (!wanted.delete(keyOf(match.photoId, match.guestId))) outdated.push(match._id);
    }
    if (outdated.length) await Match.deleteMany({ _id: { $in: outdated } });
    if (!wanted.size) return { added: 0, removed: outdated.length };

    const { upsertedCount, upsertedIds } = await Match.bulkWrite([...wanted.values()].map(({ photo, guestId, confidence }) => ({
        updateOne: {
            filter: { photoId: photo, guestId },
            update: { $setOnInsert: { photoId: photo, guestId, confidence, notifiedAt: null } },
            upsert: true,
        },
    })), { ordered: false });

    // Undo what this run added for guests and photos deleted meanwhile, and for
    // guests who sent a new selfie: the next run matches that one.
    const [guestsNow, photosNow] = await Promise.all([
        Guest.find({ _id: { $in: guests.map((g) => g._id) } }).select("selfiePublicId").lean(),
        Photo.distinct("_id", { _id: { $in: photoIds } }),
    ]);
    const selfieNow = new Map(guestsNow.map((g) => [g._id.toString(), g.selfiePublicId]));
    const changed = guests.filter((g) => selfieNow.get(g._id.toString()) !== g.selfiePublicId || !selfieNow.has(g._id.toString()));
    const kept = new Set(photosNow.map(String));
    const gone = photoIds.filter((id) => !kept.has(String(id)));
    if (changed.length || gone.length) {
        await Match.deleteMany({
            _id: { $in: Object.values(upsertedIds) },
            $or: [{ guestId: { $in: changed.map((g) => g._id) } }, { photoId: { $in: gone } }],
        });
    }
    return { added: upsertedCount, removed: outdated.length, changed };
};

/**
 * Compare every finished photo of an event with every guest. It is always the
 * whole event, because each clear match helps to settle the doubtful ones.
 */
const runMatchingForEvent = async (eventId, { requireGuests = false } = {}) => {
    // Descriptors from another model cannot be compared; `npm run reembed-faces`
    // upgrades old ones. cleanupService empties faceDescriptor after retention.
    const { FACE_MODEL } = faceService;
    const guests = await Guest.find({ eventId, faceModel: FACE_MODEL, "faceDescriptor.0": { $exists: true } })
        .select("name email faceDescriptor selfiePublicId photosEmailedAt")
        .lean();
    if (guests.length === 0) {
        if (requireGuests) {
            const error = new Error("No guests with valid face data found for this event");
            error.statusCode = 400;
            throw error;
        }
        return { matchCount: 0, notifiedGuests: 0, processedPhotos: 0, retryAt: null };
    }

    const startedAt = Date.now();
    const matcher = createMatcher(guests);
    const photoIds = [];
    let faceCount = 0;
    let lastYield = Date.now();

    // A cursor, because the raw documents of a large event would not fit in memory.
    const photos = Photo.find({ eventId, faceModel: FACE_MODEL })
        .select("detectedFaces.descriptor")
        .lean()
        .cursor({ batchSize: 50 });
    for await (const photo of photos) {
        for (const face of photo.detectedFaces || []) {
            faceCount++;
            matcher.addFace(photo._id.toString(), face.descriptor);
            if (Date.now() - lastYield > YIELD_EVERY_MS) {
                await new Promise((resolve) => setImmediate(resolve));
                lastYield = Date.now();
            }
        }
        photoIds.push(photo._id);
    }

    const { added, removed, changed = [] } = await saveMatches(guests, photoIds, matcher.results());
    await Photo.updateMany({ _id: { $in: photoIds }, processed: false }, { $set: { processed: true } });
    console.log(
        `[Match] ${eventId}: ${guests.length} guest(s) × ${faceCount} face(s) in ` +
        `${photoIds.length} photo(s) → ${added} new, ${removed} withdrawn`
    );

    const matchingMs = Date.now() - startedAt;
    const notified = await notifyGuests(guests.filter((g) => !changed.includes(g)), eventId);
    return { matchCount: added, processedPhotos: photoIds.length, matchingMs, ...notified };
};

const triggerMatchingForEvent = async (eventId, { requireGuests = false } = {}) => {
    const lock = await acquireMatchingLock(eventId);
    if (!lock) return { skipped: true, reason: "matching_already_running" };
    const renewal = setInterval(() => {
        Lock.updateOne(lock, { $set: { expireAt: new Date(Date.now() + MATCHING_LOCK_MS) } }).catch(() => {});
    }, MATCHING_LOCK_MS / 3);
    try {
        return { skipped: false, ...await runMatchingForEvent(eventId, { requireGuests }) };
    } finally {
        clearInterval(renewal);
        await releaseMatchingLock(lock);
    }
};

/** Ask for matching soon. Cheap, durable, and safe to call for every guest or photo. */
const requestMatching = async (eventId) => {
    const now = new Date();
    // A request only waiting to send emails starts afresh when something new arrives.
    const parked = { $gt: ["$nextAttemptAt", new Date(now.getTime() + RETRY_MS)] };
    const update = [{ $set: {
        version:          { $add: [{ $ifNull: ["$version", 0] }, 1] },
        lastRequestedAt:  now,
        firstRequestedAt: { $cond: [parked, now, { $ifNull: ["$firstRequestedAt", now] }] },
        nextAttemptAt:    { $cond: [parked, now, { $ifNull: ["$nextAttemptAt", now] }] },
    } }];
    const options = { upsert: true, updatePipeline: true };
    try {
        await MatchRequest.updateOne({ eventId }, update, options);
    } catch (err) {
        if (err.code !== 11000) throw err; // lost an insert race: the document exists now
        await MatchRequest.updateOne({ eventId }, update, options);
    }
};

/** Run matching for one due event. Returns false when nothing is due. */
const runDueMatching = async () => {
    const now = Date.now();
    for (const [eventId, until] of restingUntil) if (until <= now) restingUntil.delete(eventId);
    const request = await MatchRequest.findOne({
        eventId: { $nin: [...restingUntil.keys()] },
        nextAttemptAt: { $lte: new Date(now) },
        $or: [
            { lastRequestedAt:  { $lte: new Date(now - QUIET_MS) } },
            { firstRequestedAt: { $lte: new Date(now - MAX_DELAY_MS) } },
        ],
    }).sort({ firstRequestedAt: 1 }).lean();
    if (!request) return false;

    const retryLater = (at = Date.now() + RETRY_MS) => MatchRequest.updateOne(
        { _id: request._id },
        { $set: { nextAttemptAt: new Date(at) } }
    );
    let retryAt;

    try {
        const result = await triggerMatchingForEvent(request.eventId);
        const took = result.matchingMs || 0;
        if (took > 1_000) restingUntil.set(request.eventId, Date.now() + took * REST_FACTOR);
        if (result.skipped) {
            await retryLater();
            return true;
        }
        ({ retryAt } = result);
    } catch (err) {
        console.error(`[Match] ${request.eventId} failed, will retry:`, err.message);
        await retryLater();
        return true;
    }

    // Done, unless emails are still to be sent: then come back for those.
    const unchanged = { _id: request._id, version: request.version };
    const settled = retryAt
        ? (await MatchRequest.updateOne(unchanged, { $set: { nextAttemptAt: new Date(retryAt) } })).matchedCount
        : (await MatchRequest.deleteOne(unchanged)).deletedCount;
    if (!settled) {
        // Someone registered during the run: keep the request, restart its clock.
        await MatchRequest.updateOne({ _id: request._id }, { $set: { firstRequestedAt: new Date() } });
    }
    return true;
};

module.exports = { triggerMatchingForEvent, requestMatching, runDueMatching };
