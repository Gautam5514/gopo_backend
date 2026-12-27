"use strict";

const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const mongoose = require("mongoose");
const sharp = require("sharp");

const ROOT = path.join(__dirname, "..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const freePort = () =>
  new Promise((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

const until = async (check, what, timeoutMs = 30_000) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(100);
  }
};

// Stands in for the key Google signs Firebase tokens with.
const googleKey = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const googleKeys = JSON.stringify({
  keys: [{ ...googleKey.publicKey.export({ format: "jwk" }), kid: "test", alg: "RS256", use: "sig" }],
});

/** A Firebase ID token as Google sign-in issues it; `claims` override the defaults. */
const googleToken = (email, claims = {}, key = googleKey.privateKey) => {
  const now = Math.floor(Date.now() / 1000);
  const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${part({ alg: "RS256", kid: "test", typ: "JWT" })}.${part({
    iss: "https://securetoken.google.com/qrscan-b8a44",
    aud: "qrscan-b8a44",
    sub: `uid-${email}`,
    iat: now, auth_time: now, exp: now + 3600,
    email, email_verified: true, name: "Google Person",
    firebase: { sign_in_provider: "google.com" },
    ...claims,
  })}`;
  return `${body}.${crypto.sign("sha256", Buffer.from(body), key).toString("base64url")}`;
};

/** Start the real server on a throwaway database, with outside services faked. */
const startServer = async (extraEnv = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "facedeliver-test-"));
  const log = path.join(dir, "log.jsonl");
  fs.writeFileSync(log, "");
  const port = await freePort();
  const mongoServer = process.env.TEST_MONGO_SERVER || "mongodb://127.0.0.1:27017";
  const dbName = `facedeliver_test_${crypto.randomBytes(4).toString("hex")}`;
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: dir,
    UPLOAD_DIR: path.join(dir, "uploads"),
    TEST_RUN: "1",
    TEST_LOG: log,
    TEST_GOOGLE_KEYS: googleKeys,
    PORT: String(port),
    MONGO_URI: `${mongoServer}/${dbName}`,
    AUTH_SECRET: "test-secret-that-is-long-enough-to-be-accepted",
    CORS_ORIGINS: "http://allowed.test",
    FRONTEND_URL: "http://allowed.test",
    API_NAME: "x", API_KEY: "x", API_SECRET: "x",
    R2_ACCOUNT_ID: "account", R2_ACCESS_KEY_ID: "key-id", R2_SECRET_ACCESS_KEY: "secret", R2_BUCKET: "bucket",
    RESEND_API_KEY: "x", RESEND_FROM_EMAIL: "test@example.test",
    RAZORPAY_KEY_ID: "rzp_test_x", RAZORPAY_KEY_SECRET: "key-secret", RAZORPAY_WEBHOOK_SECRET: "hook-secret",
    ...extraEnv,
  };

  let output = "";
  let child;
  const boot = () => {
    child = spawn(process.execPath, ["-r", path.join(__dirname, "preload.js"), "index.js"], { cwd: ROOT, env });
    child.stdout.on("data", (d) => { output += d; });
    child.stderr.on("data", (d) => { output += d; });
  };
  const base = `http://127.0.0.1:${port}`;
  const ready = () => until(async () => {
    if (child.exitCode !== null) throw new Error(`Server exited (${child.exitCode}):\n${output}`);
    return fetch(`${base}/health`).then((r) => r.ok, () => false);
  }, "server start");
  const halt = () => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode) return resolve();
    child.once("exit", resolve);
    child.kill("SIGTERM");
  });

  boot();
  await ready();
  const db = await mongoose.createConnection(env.MONGO_URI).asPromise();

  const api = async (method, url, { token, json, form, headers } = {}) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(json !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      body: form ?? (json === undefined ? undefined : typeof json === "string" ? json : JSON.stringify(json)),
    });
    const bytes = Buffer.from(await res.arrayBuffer());
    let body = null;
    try { body = JSON.parse(bytes.toString("utf8")); } catch { /* not JSON */ }
    return { status: res.status, body, bytes, headers: res.headers };
  };

  return {
    api, base, db, dir, env,
    pid: () => child.pid,
    output: () => output,
    events: (type) => fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === type),
    crash: async () => {
      const gone = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await gone;
    },
    boot: async () => { boot(); await ready(); },
    restart: async () => { await halt(); boot(); await ready(); },
    stop: async () => {
      await halt();
      await db.dropDatabase();
      await db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
};

/** A plain image whose red channel says which "person" is in it (see preload.js). */
const personImage = (person) =>
  sharp({ create: { width: 64, height: 64, channels: 3, background: { r: person * 10, g: 90, b: 90 } } }).jpeg().toBuffer();

const sign = (secret, text) => crypto.createHmac("sha256", secret).update(text).digest("hex");

module.exports = { startServer, googleToken, personImage, sign, sleep, until };
