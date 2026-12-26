const crypto = require("crypto");
const LoginCode = require("../models/LoginCode");

const TTL_MS       = 10 * 60_000;
const COOLDOWN_MS  = 60_000;
const MAX_ATTEMPTS = 5;

const hashCode = (email, code) => {
  const secret = process.env.AUTH_SECRET;
  if (!secret) throw new Error("AUTH_SECRET is not set");
  return crypto.createHmac("sha256", secret).update(`${email}:${code}`).digest("hex");
};

/** Create a fresh code, or return null if one was sent within the last minute. */
const issueCode = async (email) => {
  const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, "0");
  const now = Date.now();
  try {
    // Inside the cooldown the filter misses, the upsert tries to insert and
    // the unique index rejects it, so parallel requests still send one email.
    await LoginCode.updateOne(
      { email, sentAt: { $lte: new Date(now - COOLDOWN_MS) } },
      {
        $set: {
          codeHash: hashCode(email, code),
          attempts: 0,
          sentAt:   new Date(now),
          expireAt: new Date(now + TTL_MS),
        },
      },
      { upsert: true }
    );
    return code;
  } catch (error) {
    if (error.code === 11000) return null;
    throw error;
  }
};

/** True once for the right code. Every guess is counted before it is checked. */
const consumeCode = async (email, code) => {
  const entry = await LoginCode.findOneAndUpdate(
    { email, attempts: { $lt: MAX_ATTEMPTS }, expireAt: { $gt: new Date() } },
    { $inc: { attempts: 1 } }
  ).lean();
  if (!entry) return false;

  const expected = Buffer.from(entry.codeHash, "hex");
  const actual   = Buffer.from(hashCode(email, code), "hex");
  if (!crypto.timingSafeEqual(expected, actual)) return false;

  const { deletedCount } = await LoginCode.deleteOne({ _id: entry._id, codeHash: entry.codeHash });
  return deletedCount === 1;
};

module.exports = { issueCode, consumeCode };
