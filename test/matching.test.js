"use strict";

// Matching on made-up face vectors: the decisions (faceMatcher) and their effect
// on the database and on emails (matchService). Needs MongoDB, like api.test.js.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const mongoose = require("mongoose");

process.env.RESEND_API_KEY ||= "test"; // never used: sending is replaced below
const emails = [];
let emailError = null;
const emailService = require("../services/emailService");
emailService.sendPhotoReadyEmail = async (to, name, url, { matchCount }) => {
  if (emailError) throw emailError;
  emails.push({ to, matchCount });
};
emailService.buildGuestLoginUrl = () => "http://x.test";

const { FACE_MODEL } = require("../services/faceService");
const { createMatcher } = require("../services/faceMatcher");
const { triggerMatchingForEvent, requestMatching } = require("../services/matchService");
const Guest = require("../models/Guest");
const Photo = require("../models/Photo");
const Match = require("../models/Match");
const MatchRequest = require("../models/MatchRequest");

/** A unit vector from weights on independent directions, e.g. { 1: 0.5, 9: 1 }. */
const vec = (weights) => {
  const v = new Array(128).fill(0);
  for (const [i, w] of Object.entries(weights)) v[i] = w;
  const norm = Math.hypot(...v);
  return v.map((x) => x / norm);
};
/** A face whose similarity to direction `person` is `sim`; the rest is its own. */
const like = (person, sim, other) => vec({ [person]: sim, [other]: Math.sqrt(1 - sim * sim) });

const match = (guests, photos) => {
  const matcher = createMatcher(Object.entries(guests).map(([_id, faceDescriptor]) => ({ _id, faceDescriptor })));
  Object.entries(photos).forEach(([name, faces]) => faces.forEach((f) => matcher.addFace(name, f)));
  return matcher.results().map((r) => `${r.photo}→${r.guestId}`).sort();
};

test("a clear face is matched and a stranger is not", () => {
  assert.deepEqual(match({ A: vec({ 1: 1 }), B: vec({ 2: 1 }) }, { p: [like(1, 0.7, 50), like(2, 0.15, 60)] }), ["p→A"]);
});

test("clear matches make a doubtful one certain", () => {
  const A = { A: vec({ 1: 1 }) };
  const doubtful = like(1, 0.35, 50); // too weak for the selfie alone
  assert.deepEqual(match(A, { p: [doubtful] }), []);
  assert.deepEqual(match(A, { p: [doubtful], q: [like(1, 0.6, 50)], r: [like(1, 0.65, 50)] }), ["p→A", "q→A", "r→A"]);
});

test("a face that never resembled the selfie is not pulled in by a profile", () => {
  assert.deepEqual(match({ A: vec({ 1: 1 }) }, { p: [vec({ 50: 1 })], q: [like(1, 0.6, 50)], r: [like(1, 0.6, 50)] }), ["q→A", "r→A"]);
});

test("a face between two guests is shown to neither", () => {
  assert.deepEqual(match({ A: vec({ 1: 1 }), B: vec({ 2: 1 }) }, { p: [vec({ 1: 0.5, 2: 0.5, 50: 0.707 })] }), []);
});

test("someone registered twice gets their photos both times", () => {
  assert.deepEqual(match({ A: vec({ 1: 1 }), A2: vec({ 1: 1, 3: 0.4 }) }, { p: [like(1, 0.8, 50)] }), ["p→A", "p→A2"]);
});

before(async () => {
  const server = process.env.TEST_MONGO_SERVER || "mongodb://127.0.0.1:27017";
  await mongoose.connect(`${server}/facedeliver_test_${crypto.randomBytes(4).toString("hex")}`);
  await Promise.all([Guest, Photo, Match, MatchRequest].map((M) => M.init()));
});
after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
let eventId;
beforeEach(() => { eventId = `EVT-${crypto.randomUUID()}`; emails.length = 0; emailError = null; });

const guest = (email, faceDescriptor) =>
  Guest.create({ eventId, email, name: email, faceDescriptor, faceModel: FACE_MODEL, selfieStatus: "ready", selfiePublicId: email });
const photo = (...faces) =>
  Photo.create({ eventId, cloudinaryUrl: "http://x.test/p.jpg", faceModel: FACE_MODEL, detectedFaces: faces.map((descriptor) => ({ descriptor })) });
const photosOf = async (g) => (await Match.find({ guestId: g._id }).lean()).map((m) => String(m.photoId)).sort();

test("a photo moves to the right person when they register later", async () => {
  const face = vec({ 1: 0.5, 2: 0.8, 50: 0.33 });
  const a = await guest("a@x.test", vec({ 1: 1 }));
  const p = await photo(face);
  await triggerMatchingForEvent(eventId);
  assert.deepEqual(await photosOf(a), [String(p._id)]);
  const b = await guest("b@x.test", vec({ 2: 1 }));
  await triggerMatchingForEvent(eventId);
  assert.deepEqual(await photosOf(a), []);
  assert.deepEqual(await photosOf(b), [String(p._id)]);
});

test("an unfinished photo does not hold back matches, only the email", async () => {
  const a = await guest("a@x.test", vec({ 1: 1 }));
  await photo(like(1, 0.8, 50));
  const pending = await Photo.create({ eventId, cloudinaryUrl: null });
  const first = await triggerMatchingForEvent(eventId);
  assert.equal((await photosOf(a)).length, 1);
  assert.equal(emails.length, 0);
  assert.ok(first.retryAt > Date.now());
  await Photo.deleteOne({ _id: pending._id });
  await photo(like(1, 0.8, 51));
  await triggerMatchingForEvent(eventId);
  assert.deepEqual(emails, [{ to: "a@x.test", matchCount: 2 }]);
  assert.equal((await triggerMatchingForEvent(eventId)).retryAt, null);
  assert.equal(emails.length, 1);
});

test("a failed email is sent later, and old matches are not announced again", async () => {
  const a = await guest("a@x.test", vec({ 1: 1 }));
  await photo(like(1, 0.8, 50));
  emailError = new Error("quota");
  assert.ok((await triggerMatchingForEvent(eventId)).retryAt);
  emailError = null;
  await triggerMatchingForEvent(eventId);
  assert.equal(emails.length, 1);

  const old = await guest("old@x.test", vec({ 2: 1 }));
  const p = await photo(like(2, 0.8, 50));
  await Match.collection.insertOne({ guestId: old._id, photoId: p._id, createdAt: new Date() }); // no notifiedAt field
  await triggerMatchingForEvent(eventId);
  assert.equal(emails.filter((e) => e.to === "old@x.test").length, 0);
  assert.equal((await photosOf(a)).length, 1);
});

test("a request waiting to email is woken by something new", async () => {
  await requestMatching(eventId);
  const parked = new Date(Date.now() + 30 * 60_000);
  await MatchRequest.updateOne({ eventId }, { $set: { nextAttemptAt: parked } });
  await requestMatching(eventId);
  const request = await MatchRequest.findOne({ eventId }).lean();
  assert.equal(request.version, 2);
  assert.ok(request.nextAttemptAt <= new Date());
});

test("a near tie goes to neither, even when only one passes the threshold", () => {
  const face = vec({ 1: 0.47, 2: 0.46, 50: 0.753 });
  assert.deepEqual(match({ A: vec({ 1: 1 }), B: vec({ 2: 1 }) }, { p: [face] }), []);
});

test("an email that failed for a day does not silence later photos", async () => {
  const a = await guest("a@x.test", vec({ 1: 1 }));
  await photo(like(1, 0.8, 50));
  emailError = new Error("quota");
  await triggerMatchingForEvent(eventId);
  await Match.collection.updateMany({ guestId: a._id }, { $set: { createdAt: new Date(Date.now() - 25 * 3600_000) } });
  emailError = null;
  await photo(like(1, 0.8, 51));
  await triggerMatchingForEvent(eventId);
  assert.deepEqual(emails, [{ to: "a@x.test", matchCount: 2 }]);
});

test("a selfie retaken during a run keeps the gallery; deleted data stays deleted", async () => {
  const [a, b] = [await guest("a@x.test", vec({ 1: 1 })), await guest("b@x.test", vec({ 2: 1 }))];
  await photo(like(1, 0.8, 50));
  await triggerMatchingForEvent(eventId);
  await photo(like(1, 0.8, 51), like(2, 0.8, 52));
  const { bulkWrite } = Match;
  Match.bulkWrite = async function (...args) {
    const result = await bulkWrite.apply(this, args);
    await Guest.updateOne({ _id: a._id }, { $set: { selfiePublicId: "new" } });
    await Guest.deleteOne({ _id: b._id });
    return result;
  };
  try { await triggerMatchingForEvent(eventId); } finally { Match.bulkWrite = bulkWrite; }
  assert.equal((await photosOf(a)).length, 1);
  assert.equal((await photosOf(b)).length, 0);
  assert.equal(emails.some((e) => e.to === "b@x.test"), false);
});
