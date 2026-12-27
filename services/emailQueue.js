const crypto = require("crypto");

// Resend allows only a few API calls per second, but one batch call carries up
// to 100 emails. Emails queued close together are therefore sent as one batch,
// with sign-in codes ahead of everything else.
const BATCH_SIZE   = 100;
const GATHER_MS    = 100;
const MAX_ATTEMPTS = 4;
const INTERVAL_MS  = 1000 / Math.max(0.1, Number(process.env.EMAIL_REQUESTS_PER_SECOND || 2));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const toError = (error) =>
  Object.assign(new Error(error.message || error.name || "Email provider rejected the request"), {
    code: error.name,
    status: error.statusCode,
  });

const isTransient = (error) => {
  if (/quota/i.test(error.code || "")) return false; // waiting a second will not help
  return !error.status || error.status === 429 || error.status >= 500;
};

const createEmailQueue = (resend) => {
  const waiting = { high: [], low: [] };
  let running = false;

  const request = async (call) => {
    // Retries reuse the key, so an email whose response was lost is not sent twice.
    const idempotencyKey = crypto.randomUUID();
    for (let attempt = 1; ; attempt++) {
      let error;
      try {
        const response = await call(idempotencyKey);
        if (!response?.error) return response?.data;
        error = toError(response.error);
      } catch (thrown) {
        error = thrown;
      }
      if (attempt >= MAX_ATTEMPTS || !isTransient(error)) throw error;
      await sleep(1000 * 2 ** (attempt - 1));
    }
  };

  const deliver = async (items) => {
    try {
      if (items.length === 1) {
        const data = await request((idempotencyKey) =>
          resend.emails.send(items[0].payload, { idempotencyKey }));
        items[0].resolve(data);
        return;
      }
      const data = await request((idempotencyKey) =>
        resend.batch.send(items.map((item) => item.payload), {
          idempotencyKey,
          batchValidation: "permissive", // one bad address must not block the other 99
        }));
      const failed = new Map((data?.errors || []).map((e) => [e.index, e.message]));
      items.forEach((item, i) => {
        if (failed.has(i)) item.reject(new Error(failed.get(i)));
        else item.resolve(data);
      });
    } catch (error) {
      items.forEach((item) => item.reject(error));
    }
  };

  const run = async () => {
    if (running) return;
    running = true;
    await sleep(GATHER_MS);
    while (waiting.high.length || waiting.low.length) {
      const items = waiting.high.splice(0, BATCH_SIZE);
      items.push(...waiting.low.splice(0, BATCH_SIZE - items.length));
      await Promise.all([deliver(items), sleep(INTERVAL_MS)]);
    }
    running = false;
  };

  return (payload, priority = "low") =>
    new Promise((resolve, reject) => {
      waiting[priority].push({ payload, resolve, reject });
      run();
    });
};

module.exports = { createEmailQueue };
