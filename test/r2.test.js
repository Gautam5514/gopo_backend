"use strict";

// Where pictures are stored (R2 is faked in preload.js).
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, personImage, sign, until } = require("./helpers");

const BUCKET = "https://account.r2.cloudflarestorage.com/bucket";
let server, api, db;
before(async () => {
  server = await startServer();
  ({ api, db } = server);
});
after(() => server?.stop());

const codeFor = (email) =>
  until(() => server.events("email").findLast((m) => m.to === email && /\b\d{6}\b/.test(m.subject)), "code")
    .then((m) => m.subject.match(/\b\d{6}\b/)[0]);
const keys = (type) => server.events(type).map((e) => e.key);
const keyOf = (id) => id.replace(/^r2:/, "");
const file = async (person) => new Blob([await personImage(person)], { type: "image/jpeg" });
const formOf = (fields) => {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  return form;
};

test("photos and selfies live in a private R2 bucket and are deleted from it", async () => {
  const email = "guest@example.test", host = "host@example.test";
  await api("POST", "/api/auth/signup/code", { json: { email: host } });
  const { body: { token } } = await api("POST", "/api/auth/signup", {
    json: { name: "Host", email: host, password: "password123", code: await codeFor(host) },
  });
  const { body: { order } } = await api("POST", "/api/billing/create-order", { token, json: { planCode: "basic" } });
  const paid = await api("POST", "/api/billing/verify-payment", { token, json: {
    razorpay_order_id: order.id, razorpay_payment_id: "pay_1", razorpay_signature: sign("key-secret", `${order.id}|pay_1`),
  } });
  assert.equal(paid.status, 200);
  assert.equal((await api("POST", "/api/admin/events", { token, json: { name: "Party", code: "R2EVT" } })).status, 201);

  const me = await api("PUT", "/api/auth/me", { token, form: formOf({ name: "Host", profileImage: await file(5) }) });
  assert.equal(me.status, 200, JSON.stringify(me.body));
  assert.match(me.body.user.profileImageUrl, /\/admin_profiles\/.*X-Amz-Expires=604800/);
  const junk = await api("PUT", "/api/auth/me", { token, form: formOf({ name: "Host", profileImage: new Blob(["x"], { type: "image/png" }) }) });
  assert.equal(junk.status, 400);

  assert.equal((await api("POST", "/api/guests/register", {
    form: formOf({ eventId: "R2EVT", name: "Asha", email, consentGiven: "true", selfie: await file(7) }),
  })).status, 201);
  assert.equal((await api("POST", "/api/admin/upload-photos", { token, form: formOf({ eventId: "R2EVT", photos: await file(7) }) })).status, 202);

  const mail = await until(() => server.events("email").find((m) => m.to === email && /^Found you!/.test(m.subject)), "photo email", 45_000);
  const photo = await db.collection("photos").findOne({ eventId: "R2EVT" });
  assert.match(photo.publicId, /^r2:event_photos\//);
  assert.equal(photo.cloudinaryUrl, `${BUCKET}/${keyOf(photo.publicId)}`);
  assert.ok(server.events("r2-put").every((e) => /^private/.test(e.cache)));
  const picture = keys("r2-put").find((key) => /^email\/[0-9a-f]{64}\.jpg$/.test(key));
  assert.ok(mail.html.includes(`${BUCKET}/${picture}?`));

  // Guests and the organiser get links that are signed; the bare address opens nothing.
  const guest = () => api("POST", "/api/auth/guest-login/code", { json: { email } })
    .then(() => until(() => server.events("email").findLast((m) => m.to === email && /sign-in code/.test(m.subject)), "code"))
    .then((m) => api("POST", "/api/auth/guest-login", { json: { email, code: m.subject.match(/\d{6}/)[0] } }));
  const { body: session } = await guest();
  const { body: gallery } = await api("GET", "/api/guests/matches/me", { token: session.token });
  const signed = new RegExp(`^${BUCKET}/[^?]+\\?X-Amz-.*X-Amz-Signature=[0-9a-f]{64}$`);
  assert.match(gallery.events[0].photos[0].url, signed);
  assert.match(gallery.selfieUrl, signed);
  assert.match((await api("POST", `/api/guests/photos/${photo._id}/download`, { token: session.token })).body.url, signed);
  const event = await db.collection("events").findOne({ code: "R2EVT" });
  assert.match((await api("GET", `/api/admin/events/${event._id}`, { token })).body.event.guests[0].selfieUrl, signed);
  const zip = await fetch(`${server.base}/api/guests/photos/download-all`, { headers: { authorization: `Bearer ${session.token}` } });
  assert.equal(zip.status, 200);
  assert.ok((await zip.arrayBuffer()).byteLength > 200);

  // Both photos have expired; one was stored on Cloudinary before R2 was set up.
  const { selfiePublicId } = await db.collection("guests").findOne({ email });
  await db.collection("photos").insertOne({ eventId: "R2EVT", publicId: "event_photos/old", createdAt: new Date(0) });
  await db.collection("photos").updateOne({ _id: photo._id }, { $set: { createdAt: new Date(0) } });
  await server.restart(); // the cleanup runs at start
  await until(() => db.collection("photos").countDocuments({ eventId: "R2EVT" }).then((n) => n === 0), "cleanup");
  assert.deepEqual(server.events("delete").map((e) => e.publicId), ["event_photos/old"]);
  assert.deepEqual(keys("r2-delete").sort(), [picture, keyOf(photo.publicId)].sort());

  assert.equal((await api("DELETE", "/api/guests/me", { token: session.token })).status, 200);
  assert.ok(keys("r2-delete").includes(keyOf(selfiePublicId)));
  assert.equal(keys("r2-delete").filter((key) => key === picture).length, 2, "deleted again with the guest");
});

test("the superadmin is warned from 9 GB of storage", async () => {
  const { signToken } = require("../middleware/auth");
  process.env.AUTH_SECRET = "test-secret-that-is-long-enough-to-be-accepted";
  const storage = (role) => api("GET", "/api/superadmin/storage", { token: signToken({ userId: "superadmin", role }) });
  const { status, body } = await storage("superadmin");
  assert.equal(status, 200, JSON.stringify(body));
  assert.ok(body.usedBytes > 9e9, "both pages are counted");
  assert.equal(body.warn, true);
  assert.equal((await storage("user")).status, 403);
});

test("no picture is handed out in a format phones cannot open", () => {
  const { viewUrl } = require("../services/storageService");
  const old = "https://res.cloudinary.com/x/image/upload/v1/event_photos/a";
  for (const type of ["webp", "HEIC", "avif"]) assert.equal(viewUrl(`${old}.${type}`), `${old}.jpg`);
  for (const type of ["jpg", "jpeg", "png"]) assert.equal(viewUrl(`${old}.${type}`), `${old}.${type}`);
  assert.equal(viewUrl(null), null);
});
