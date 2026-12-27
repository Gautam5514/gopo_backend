"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const crypto = require("crypto");
const { startServer, googleToken, personImage, sign, until } = require("./helpers");

let server, api, db;
let counter = 0;
const unique = (prefix) => `${prefix}${++counter}`;

before(async () => {
  server = await startServer();
  ({ api, db } = server);
});
after(() => server?.stop());

const latestCode = (email, subject) =>
  until(() => server.events("email").findLast((m) => m.to === email && subject.test(m.subject)), "code email")
    .then((m) => m.subject.match(/\b\d{6}\b/)[0]);

const signupCode = async (email) => {
  assert.equal((await api("POST", "/api/auth/signup/code", { json: { email } })).status, 200);
  return latestCode(email, /sign-up code/);
};
const signup = (json) => api("POST", "/api/auth/signup", { json: { name: "Admin", password: "password123", ...json } });

const newAdmin = async (email = `${unique("admin")}@example.test`) => {
  const { status, body } = await signup({ email, code: await signupCode(email) });
  assert.equal(status, 201, JSON.stringify(body));
  return { token: body.token, id: body.user.id, email };
};

const newEvent = async (admin) => {
  const code = unique("EVT");
  const { status, body } = await api("POST", "/api/admin/events", { token: admin.token, json: { name: "Party", code } });
  assert.equal(status, 201);
  return { code, id: body.event._id };
};

const order = async (admin, planCode = "basic") => {
  const { body } = await api("POST", "/api/billing/create-order", { token: admin.token, json: { planCode } });
  return body.order.id;
};
const verify = (admin, orderId, paymentId = "pay_1") =>
  api("POST", "/api/billing/verify-payment", {
    token: admin.token,
    json: {
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: sign("key-secret", `${orderId}|${paymentId}`),
    },
  });
const webhook = (orderId, paymentId = "pay_1") => {
  const json = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: { id: paymentId, order_id: orderId } } } });
  return api("POST", "/api/billing/webhook", { json, headers: { "x-razorpay-signature": sign("hook-secret", json) } });
};
const paidAdmin = async () => {
  const admin = await newAdmin();
  assert.equal((await verify(admin, await order(admin))).status, 200);
  return admin;
};
const usage = async (admin) => (await api("GET", "/api/billing/status", { token: admin.token })).body.usage.usedUploads;

const upload = async (admin, eventId, people, field = "eventId") => {
  const form = new FormData();
  form.append(field, eventId);
  for (const person of people) {
    form.append("photos", new Blob([await personImage(person)], { type: "image/jpeg" }), "p.jpg");
  }
  return api("POST", "/api/admin/upload-photos", { token: admin.token, form });
};

const register = async (event, email, person, image) => {
  const form = new FormData();
  form.append("name", "Guest");
  form.append("email", email);
  form.append("eventId", event.code);
  form.append("consentGiven", "true");
  form.append("selfie", new Blob([image || (await personImage(person))]), "s.jpg");
  return api("POST", "/api/guests/register", { form });
};
const selfieStatus = (id) =>
  until(async () => {
    const { body } = await api("GET", `/api/guests/registrations/${id}`);
    return body.status !== "processing" && body.status;
  }, "selfie");

const guestLogin = async (email) => {
  await api("POST", "/api/auth/guest-login/code", { json: { email } });
  const message = await until(() => server.events("email").findLast((m) => m.to === email && /\b\d{6}\b/.test(m.subject + m.text)), "code");
  const code = (message.subject + message.text).match(/\b\d{6}\b/)[0];
  const { body } = await api("POST", "/api/auth/guest-login", { json: { email, code } });
  assert.ok(body.token, JSON.stringify(body));
  return body.token;
};

const filesLeft = () =>
  fs.readdirSync(server.dir, { recursive: true }).filter((f) => /gopo-/.test(String(f)));

test("whole journey: upload, register, match, email, download, delete", async () => {
  const admin = await paidAdmin();
  const event = await newEvent(admin);
  assert.equal((await upload(admin, event.code, [3, 3, 4])).status, 202);
  const email = `${unique("guest")}@example.test`;
  const { body } = await register(event, email, 3);
  assert.equal(await selfieStatus(body.registrationId), "ready");

  await until(() => server.events("email").some((m) => m.to === email && /photo/i.test(m.subject) && /login/.test(m.text)), "photo email", 45_000);
  const token = await guestLogin(email);
  const gallery = (await until(async () => {
    const r = await api("GET", "/api/guests/matches/me", { token });
    return r.body.totalPhotos === 2 && r;
  }, "matches", 45_000)).body;
  const one = await api("POST", `/api/guests/photos/${gallery.events[0].photos[0].id}/download`, { token });
  assert.equal(one.status, 200);

  const zip = await api("GET", "/api/guests/photos/download-all", { token });
  assert.equal(zip.status, 200);
  assert.equal(zip.headers.get("content-type"), "application/zip");
  assert.equal(zip.bytes.subarray(0, 4).toString("latin1"), "PK\x03\x04");
  const AdmZip = require("adm-zip");
  assert.equal(new AdmZip(zip.bytes).getEntries().length, 2);

  const events = await api("GET", "/api/admin/events", { token: admin.token });
  assert.equal(events.body.events[0].guestCount, 1);
  assert.equal(events.body.events[0].photoCount, 3);

  assert.equal((await api("DELETE", "/api/guests/me", { token })).status, 200);
  assert.equal(await db.collection("guests").countDocuments({ email }), 0);
});

test("a selfie without a face is reported", async () => {
  const event = await newEvent(await newAdmin());
  const { body } = await register(event, `${unique("guest")}@example.test`, 0);
  assert.equal(await selfieStatus(body.registrationId), "no_face");
});

test("password sign-up cannot open another person's photos", async () => {
  const email = `${unique("victim")}@example.test`;
  await register(await newEvent(await newAdmin()), email, 5);
  const code = await signupCode(email);
  const wrong = code === "000000" ? "000001" : "000000";
  assert.equal((await signup({ email })).status, 400);
  assert.equal((await signup({ email, inviteCode: "invite" })).status, 400);
  assert.equal((await signup({ email, code: { $ne: "" } })).status, 400);
  assert.equal((await signup({ email, code: wrong })).status, 400);
  assert.equal((await signup({ email: `${unique("other")}@example.test`, code })).status, 400, "a code is for one address");
  assert.equal(await db.collection("users").countDocuments({ email }), 0);
  // Five guesses, then even the right code is refused.
  for (let i = 0; i < 4; i++) await signup({ email, code: wrong });
  assert.equal((await signup({ email, code })).status, 400);
});

test("sign-up works once per address and does not use up the code on a weak password", async () => {
  const email = `${unique("student")}@example.test`;
  const code = await signupCode(email);
  assert.equal((await signup({ email, code, password: "short" })).status, 400);
  const results = await Promise.all([signup({ email, code }), signup({ email, code })]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 400]);

  const before = server.events("email").length;
  await api("POST", "/api/auth/signup/code", { json: { email } });
  await until(() => server.events("email").length > before, "second code");
  assert.equal((await signup({ email, code: await latestCode(email, /sign-up code/) })).status, 409);
});

test("one person can be a guest and a host with the same email", async () => {
  const friend = await newEvent(await newAdmin());
  const email = `${unique("both")}@example.test`;
  await register(friend, email, 4);
  const guestToken = await guestLogin(email);

  const host = await newAdmin(email);
  assert.equal(await db.collection("users").countDocuments({ email }), 1);
  await newEvent(host);
  const role = async (token) => (await api("GET", "/api/auth/me", { token })).body.user.role;
  assert.equal(await role(host.token), "admin");
  assert.equal(await role(guestToken), "user");
  assert.equal((await api("GET", "/api/guests/matches/me", { token: guestToken })).status, 200);
  assert.equal((await api("GET", "/api/guests/matches/me", { token: host.token })).status, 403);

  // Signing in as a guest again still opens the gallery, and only that.
  const again = await google({ idToken: googleToken(email), role: "user" });
  assert.equal(again.body.user.role, "user");
  assert.equal((await api("GET", "/api/guests/matches/me", { token: again.body.token })).status, 200);
  assert.equal((await api("GET", "/api/admin/events", { token: again.body.token })).status, 403);

  assert.equal((await api("DELETE", "/api/guests/me", { token: guestToken })).status, 200);
  assert.equal((await api("GET", "/api/admin/events", { token: host.token })).body.events.length, 1);
});

test("emails show the guest's own photos and link to a page that copies the code", async () => {
  const admin = await paidAdmin();
  const event = await newEvent(admin);
  assert.equal((await upload(admin, event.code, [11, 11])).status, 202);
  const email = `${unique("guest")}@example.test`;
  await register(event, email, 11);

  const found = await until(() => server.events("email").find((m) => m.to === email && /^Found you!/.test(m.subject)), "photo email", 45_000);
  assert.match(found.html, /\/bucket\/email\/[0-9a-f]{64}\.jpg\?X-Amz-/);
  assert.match(found.html, /\/bucket\/email\/art\/logo\.png\?X-Amz-[^"]*X-Amz-Expires=604800/);

  await guestLogin(email);
  const message = server.events("email").findLast((m) => m.to === email && /sign-in code/.test(m.subject));
  const [code] = message.subject.match(/\d{6}/);
  assert.ok(message.html.includes(`http://allowed.test/copy-code#${code}`));
});

test("event names cannot carry links into guest emails", async () => {
  const { token } = await newAdmin();
  const create = (name, code = unique("EVT")) => api("POST", "/api/admin/events", { token, json: { name, code } });
  assert.equal((await create("Win a prize https://evil.test")).status, 400);
  assert.equal((await create("x".repeat(101))).status, 400);
  assert.equal((await create("Goa trip", "x".repeat(65))).status, 400);
  assert.equal((await create("Priya & Aman's Sangeet 2026")).status, 201);
});

test("an admin sees guests of their own events only", async () => {
  const email = `${unique("guest")}@example.test`;
  const owner = await newAdmin();
  await register(await newEvent(owner), email, 6);
  const other = await newAdmin();
  assert.equal((await api("GET", `/api/guests/matches?email=${email}`, { token: owner.token })).status, 200);
  assert.equal((await api("GET", `/api/guests/matches?email=${email}`, { token: other.token })).status, 404);
});

test("replaying a payment does not reset the upload quota", async () => {
  const admin = await newAdmin();
  const orderId = await order(admin);
  await verify(admin, orderId);
  const event = await newEvent(admin);
  await upload(admin, event.code, [1, 2]);
  assert.equal(await usage(admin), 2);
  assert.equal((await verify(admin, orderId)).status, 200);
  assert.equal(await usage(admin), 2);
});

test("webhook and browser confirming together activate one plan", async () => {
  const admin = await newAdmin();
  const orderId = await order(admin);
  await Promise.all([verify(admin, orderId), webhook(orderId), verify(admin, orderId), webhook(orderId)]);
  const subs = await db.collection("adminsubscriptions").find({ razorpayOrderId: orderId }).toArray();
  assert.equal(subs.length, 1);
  assert.equal(subs[0].status, "active");
});

test("a bad signature cannot spoil someone's payment", async () => {
  const admin = await newAdmin();
  const orderId = await order(admin);
  await verify(admin, orderId);
  const attacker = await newAdmin();
  const bad = await api("POST", "/api/billing/verify-payment", {
    token: attacker.token,
    json: { razorpay_order_id: orderId, razorpay_payment_id: "x", razorpay_signature: "x" },
  });
  assert.equal(bad.status, 400);
  assert.equal((await db.collection("payments").findOne({ orderId })).status, "paid");
});

test("query operators in the body do not reach the database", async () => {
  const victim = await paidAdmin();
  const event = await newEvent(victim);
  await db.collection("photos").insertOne({ eventId: event.code, cloudinaryUrl: "upload_failed" });
  const attacker = await paidAdmin();
  await newEvent(attacker);
  await upload(attacker, "", [1], "eventId[$ne]");
  assert.equal(await db.collection("photos").countDocuments({ eventId: event.code }), 1);
  const matching = await api("POST", "/api/admin/start-matching", { token: attacker.token, json: { eventId: { $ne: null } } });
  assert.equal(matching.status, 400);
});

test("parallel uploads cannot exceed the plan", async () => {
  const admin = await paidAdmin();
  const event = await newEvent(admin);
  await db.collection("adminuploadusages").updateMany({}, { $set: { usedUploads: 1498 } });
  const results = await Promise.all([1, 2, 3, 4, 5].map((p) => upload(admin, event.code, [p, p])));
  assert.deepEqual(results.map((r) => r.status).sort(), [202, 402, 402, 402, 402]);
  assert.equal(await usage(admin), 1500);
});

test("rejected uploads leave no files behind", async () => {
  await until(() => filesLeft().length === 0, "queue to drain");
  const admin = await newAdmin(); // no plan
  const event = await newEvent(admin);
  assert.equal((await upload(admin, event.code, [1, 2])).status, 402);
  assert.equal((await upload(admin, "missing", [1])).status, 404);
  await until(() => filesLeft().length === 0, "file cleanup", 3_000);
});

test("event list works for a very large event", async () => {
  const admin = await newAdmin();
  const event = await newEvent(admin);
  const descriptor = Array.from({ length: 512 }, (_, i) => Math.sin(i));
  const photo = () => ({ eventId: event.code, cloudinaryUrl: "https://x.test/a.jpg", processed: true, detectedFaces: Array(5).fill({ descriptor }) });
  for (let i = 0; i < 15; i++) await db.collection("photos").insertMany(Array.from({ length: 100 }, photo));
  const started = Date.now();
  const { status, body } = await api("GET", "/api/admin/events", { token: admin.token });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.events[0].photoCount, 1500);
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
});

test("bad requests get 4xx, not 500", async () => {
  const admin = await newAdmin();
  const event = await newEvent(admin);
  assert.equal((await api("POST", "/api/auth/login", { json: "{bad" })).status, 400);
  assert.equal((await api("POST", "/api/auth/login")).status, 400);
  assert.equal((await api("GET", "/api/admin/events/not-an-id", { token: admin.token })).status, 404);
  assert.equal((await register(event, "big@example.test", 1, Buffer.alloc(11 * 1024 * 1024))).status, 413);
  assert.equal((await api("GET", "/api/admin/events", { headers: { origin: "http://evil.test" } })).status, 403);
  const same = await Promise.all([1, 2, 3].map(() => api("POST", "/api/admin/events", { token: admin.token, json: { name: "x", code: "SAME" } })));
  assert.ok(same.every((r) => r.status < 500), same.map((r) => r.status).join());
});

test("health check reports the database", async () => {
  const { status, body } = await api("GET", "/health");
  assert.equal(status, 200);
  assert.equal(body.database, "connected");
});

test("a selfie already processed is not reported as failed when its job repeats", async () => {
  const email = `${unique("guest")}@example.test`;
  const { body } = await register(await newEvent(await newAdmin()), email, 7);
  await selfieStatus(body.registrationId);
  const jobs = db.collection("jobs");
  const job = await until(() => jobs.findOne({ "payload.registrationId": body.registrationId, status: "done" }), "job");
  await jobs.updateOne({ _id: job._id }, { $set: { status: "pending", attempts: 0 } });
  await until(() => jobs.findOne({ _id: job._id, status: "done" }), "repeat");
  assert.equal(await selfieStatus(body.registrationId), "ready");
});

test("queued photos survive a restart", async () => {
  const admin = await paidAdmin();
  const event = await newEvent(admin);
  await upload(admin, event.code, Array(20).fill(8));
  await server.restart();
  await until(() => db.collection("photos").countDocuments({ eventId: event.code, cloudinaryUrl: /^http/ }).then((n) => n === 20), "photos");
});

test("photos stored without a job do not block their event after a crash", async () => {
  const admin = await paidAdmin();
  const event = await newEvent(admin);
  await server.crash();
  await db.collection("photos").insertOne({ eventId: event.code, cloudinaryUrl: null, createdAt: new Date(Date.now() - 1000) });
  await server.boot();
  await until(() => db.collection("photos").findOne({ eventId: event.code, cloudinaryUrl: "upload_failed" }), "orphan");
});

test("a photo missing from storage is left out of the ZIP", async () => {
  const email = `${unique("guest")}@example.test`;
  const event = await newEvent(await paidAdmin());
  await register(event, email, 9);
  const guest = await db.collection("guests").findOne({ email });
  const image = await until(() => db.collection("guests").findOne({ email, selfieStatus: "ready" }), "selfie").then((g) => g.selfieUrl);
  const urls = [image, `${image}-missing.jpg`, image];
  const { insertedIds } = await db.collection("photos").insertMany(urls.map((cloudinaryUrl) => ({ eventId: event.code, cloudinaryUrl })));
  await db.collection("matches").insertMany(Object.values(insertedIds).map((photoId) => ({ photoId, guestId: guest._id })));
  const zip = await api("GET", "/api/guests/photos/download-all", { token: await guestLogin(email) });
  const AdmZip = require("adm-zip");
  const entries = new AdmZip(zip.bytes).getEntries();
  assert.equal(entries.length, 2);
  assert.ok(entries.every((entry) => entry.getData().subarray(0, 2).toString("hex") === "ffd8")); // real JPEGs
  // Logged just after the last byte is sent.
  await until(() => db.collection("downloadlogs").countDocuments({ guestId: guest._id }).then((n) => n === 2), "download log", 3_000);
});

const google = (json) => api("POST", "/api/auth/google", { json });

test("a registered guest can sign in with Google", async () => {
  const email = `${unique("google")}@example.test`;
  assert.equal((await google({ idToken: googleToken(email), role: "user" })).status, 404);

  await register(await newEvent(await newAdmin()), email, 6);
  const { status, body } = await google({ idToken: googleToken(email.toUpperCase()), role: "user" });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.user.role, "user");
  assert.equal((await api("GET", "/api/guests/matches/me", { token: body.token })).status, 200);
  // The same person can start hosting. A password somebody once put on the guest
  // account, without proving the address, must not open the host account.
  const { passwordHash } = await db.collection("users").findOne({ email: (await newAdmin()).email });
  await db.collection("users").updateOne({ email }, { $set: { passwordHash } });
  const host = await google({ idToken: googleToken(email), role: "admin" });
  assert.equal(host.body.user.role, "admin");
  assert.equal(host.body.user.hasPassword, false);
  assert.equal((await api("POST", "/api/auth/login", { json: { email, password: "password123" } })).status, 401);
});

const registerWithGoogle = async (event, idToken, fields = {}) => {
  const form = new FormData();
  for (const [key, value] of Object.entries({ eventId: event.code, consentGiven: "true", idToken, ...fields })) form.append(key, value);
  form.append("selfie", new Blob([await personImage(3)]), "s.jpg");
  return api("POST", "/api/guests/register", { form });
};

test("registering with Google needs no typing and opens the gallery", async () => {
  const event = await newEvent(await newAdmin());
  const email = `${unique("google")}@example.test`;
  const typed = `${unique("typed")}@example.test`;
  const { status, body } = await registerWithGoogle(event, googleToken(email), { name: "Typed", email: typed });
  assert.equal(status, 201, JSON.stringify(body));
  assert.equal(body.guest.email, email, "Google's address wins over a typed one");
  assert.equal(body.user.role, "user");
  assert.equal(await selfieStatus(body.registrationId), "ready");
  assert.equal((await db.collection("guests").findOne({ email })).name, "Google Person");
  assert.equal(await db.collection("guests").countDocuments({ email: typed }), 0);
  assert.equal((await api("GET", "/api/guests/matches/me", { token: body.token })).status, 200);
  assert.equal((await google({ idToken: googleToken(email), role: "user" })).status, 200, "the same account signs in later");

  const nameless = await registerWithGoogle(event, googleToken(`${unique("nameless")}@example.test`, { name: undefined }));
  assert.match(nameless.body.guest.name, /^nameless/);
});

test("a host who registers with Google gets a guest session only", async () => {
  const host = await newAdmin();
  const { body } = await registerWithGoogle(await newEvent(host), googleToken(host.email));
  assert.equal(body.user.role, "user");
  assert.equal((await api("GET", "/api/admin/events", { token: body.token })).status, 403);
  assert.equal((await api("GET", "/api/admin/events", { token: host.token })).status, 200);
});

test("only a genuine Google sign-in opens a session at registration", async () => {
  const event = await newEvent(await newAdmin());
  const email = `${unique("victim")}@example.test`;
  const plain = await register(event, email, 3);
  assert.equal(plain.status, 201);
  assert.equal(plain.body.token, undefined, "a typed address proves nothing");
  await selfieStatus(plain.body.registrationId);

  const files = () => fs.readdirSync(server.env.UPLOAD_DIR).filter((name) => name.startsWith("gopo-selfie-")).length;
  await until(() => files() === 0, "queued selfies");
  const past = Math.floor(Date.now() / 1000) - 7200;
  for (const bad of ["nonsense", googleToken(email, { exp: past }), googleToken(email, { email_verified: false })]) {
    const refused = await registerWithGoogle(event, bad, { name: "X", email });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.token, undefined);
  }
  await until(() => files() === 0, "refused selfies removed");
});

test("Google registrations are limited per verified address", async () => {
  const event = await newEvent(await newAdmin());
  const idToken = googleToken(`${unique("busy")}@example.test`);
  const statuses = [];
  for (let i = 0; i < 11; i++) statuses.push((await registerWithGoogle(event, idToken, { email: `${unique("x")}@example.test` })).status);
  assert.deepEqual(statuses, [...Array(10).fill(201), 429]);
});

test("the registration page can look up an event's name", async () => {
  const event = await newEvent(await newAdmin());
  const { status, body } = await api("GET", `/api/guests/events/${event.code}`);
  assert.equal(status, 200);
  assert.deepEqual(body.event, { name: "Party", code: event.code });
  assert.equal((await api("GET", "/api/guests/events/NOPE")).status, 404);
});

test("anyone can host with Google", async () => {
  const existing = await newAdmin();
  const known = await google({ idToken: googleToken(existing.email), role: "admin" });
  assert.equal(known.body.user.id, existing.id);

  const email = `${unique("google")}@example.test`;
  const created = await google({ idToken: googleToken(email), role: "admin" });
  assert.equal(created.body.user.role, "admin");
  assert.equal(created.body.user.name, "Google Person");
  assert.equal((await google({ idToken: googleToken(email), role: "admin" })).status, 200);
  assert.equal((await api("POST", "/api/auth/login", { json: { email, password: "no-password" } })).status, 401);
});

test("untrustworthy Google tokens are refused", async () => {
  const { email } = await newAdmin();
  const past = Math.floor(Date.now() / 1000) - 7200;
  const stranger = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const bad = {
    "not a token": "garbage",
    "signed by someone else": googleToken(email, {}, stranger),
    "other project": googleToken(email, { aud: "other", iss: "https://securetoken.google.com/other" }),
    expired: googleToken(email, { iat: past, exp: past + 3600 }),
    "unverified email": googleToken(email, { email_verified: false }),
    "password provider": googleToken(email, { firebase: { sign_in_provider: "password" } }),
  };
  for (const [name, idToken] of Object.entries(bad)) {
    assert.equal((await google({ idToken, role: "admin" })).status, 401, name);
  }
  assert.equal((await google({ role: "admin" })).status, 400);
  assert.equal((await google({ idToken: { $ne: "" }, role: "admin" })).status, 400);
  assert.equal((await google({ idToken: googleToken(email), role: "superadmin" })).status, 400);
});

test("a forgotten password can be reset once, and other sessions end", async () => {
  const admin = await newAdmin();
  assert.equal((await api("POST", "/api/auth/forgot-password", { json: { email: admin.email } })).status, 200);
  const code = await latestCode(admin.email, /password reset code/);
  const reset = (json) => api("POST", "/api/auth/reset-password", { json: { email: admin.email, code, password: "new-password-1", ...json } });

  assert.equal((await reset({ password: "short" })).status, 400);
  assert.equal((await reset({ code: code === "000000" ? "000001" : "000000" })).status, 400);
  await new Promise((resolve) => setTimeout(resolve, 1100)); // sessions are told apart by the second
  const { status, body } = await reset();
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.user.hasPassword, true);
  assert.equal((await reset()).status, 400, "a code works once");

  assert.equal((await api("GET", "/api/auth/me", { token: admin.token })).status, 401);
  assert.equal((await api("GET", "/api/auth/me", { token: body.token })).status, 200);
  assert.equal((await api("POST", "/api/auth/login", { json: { email: admin.email, password: "password123" } })).status, 401);
  assert.equal((await api("POST", "/api/auth/login", { json: { email: admin.email, password: "new-password-1" } })).status, 200);
  await until(() => server.events("email").some((m) => m.to === admin.email && /was changed/.test(m.subject)), "notice");
});

test("forgot password does not reveal accounts, and its codes open nothing else", async () => {
  const guest = `${unique("guest")}@example.test`;
  await db.collection("guests").insertOne({ email: guest, name: "G", eventId: unique("E") });
  const admin = await newAdmin();
  const ask = (email) => api("POST", "/api/auth/forgot-password", { json: { email } });
  const answers = await Promise.all([ask(admin.email), ask(guest), ask("nobody@example.test")]);
  assert.deepEqual(answers[0].body, answers[1].body);
  assert.deepEqual(answers[0].body, answers[2].body);
  assert.equal((await ask({ $ne: "" })).status, 400);

  const resetCode = await latestCode(admin.email, /password reset code/);
  assert.equal((await api("POST", "/api/auth/guest-login", { json: { email: admin.email, code: resetCode } })).status, 400);
  await api("POST", "/api/auth/guest-login/code", { json: { email: guest } });
  const signInCode = await latestCode(guest, /sign-in code/);
  assert.equal((await api("POST", "/api/auth/reset-password", { json: { email: guest, code: signInCode, password: "password123" } })).status, 400);
  assert.equal(server.events("email").some((m) => m.to === guest && /reset/.test(m.subject)), false);
  assert.equal((await api("POST", "/api/auth/guest-login", { json: { email: guest, code: signInCode } })).status, 200);
});

test("an organiser can change their password", async () => {
  const admin = await newAdmin();
  const change = (token, currentPassword, newPassword) =>
    api("PUT", "/api/auth/me/password", { token, json: { currentPassword, newPassword } });
  assert.equal((await change(admin.token, "wrong-password", "new-password-1")).status, 400);
  assert.equal((await change(admin.token, "password123", "short")).status, 400);
  assert.equal((await change(admin.token, "password123", "password123")).status, 400);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const { status, body } = await change(admin.token, "password123", "new-password-1");
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal((await api("GET", "/api/auth/me", { token: admin.token })).status, 401);
  assert.equal((await api("GET", "/api/auth/me", { token: body.token })).status, 200);

  // An account made with Google has no password until it is set by email.
  const email = `${unique("google")}@example.test`;
  const made = await google({ idToken: googleToken(email), role: "admin" });
  assert.equal(made.body.user.hasPassword, false);
  assert.equal((await change(made.body.token, "no-password", "new-password-1")).status, 400);
  await api("POST", "/api/auth/forgot-password", { json: { email } });
  const code = await latestCode(email, /password reset code/);
  assert.equal((await api("POST", "/api/auth/reset-password", { json: { email, code, password: "new-password-1" } })).status, 200);
});

test("the Google profile picture is shown, but never replaces an uploaded one", async () => {
  const picture = "https://lh3.googleusercontent.com/a/abc=s96-c";
  const large = "https://lh3.googleusercontent.com/a/abc=s256-c";
  const email = `${unique("google")}@example.test`;
  const signIn = (role, claims) => google({ idToken: googleToken(email, claims), role }).then((r) => r.body);

  const { body: registered } = await registerWithGoogle(await newEvent(await newAdmin()), googleToken(email, { picture }));
  assert.equal(registered.user.profileImageUrl, large);
  assert.equal((await signIn("user", { picture: "https://evil.test/a.jpg" })).user.profileImageUrl, large);

  // Deleting their data takes the picture along.
  assert.equal((await api("DELETE", "/api/guests/me", { token: registered.token })).status, 200);
  assert.equal((await db.collection("users").findOne({ email })).profileImageUrl, "");

  const host = await signIn("admin", { picture });
  assert.equal(host.user.profileImageUrl, large);
  const form = new FormData();
  form.append("name", "Host");
  form.append("profileImage", new Blob([await personImage(5)], { type: "image/jpeg" }), "me.jpg");
  const { body: updated } = await api("PUT", "/api/auth/me", { token: host.token, form });
  assert.notEqual(updated.user.profileImageUrl, large);
  assert.equal((await signIn("admin", { picture })).user.profileImageUrl, updated.user.profileImageUrl);
});
