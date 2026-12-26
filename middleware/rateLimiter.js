const { rateLimit, ipKeyGenerator } = require("express-rate-limit");

// Matches the { error: "..." } shape used by every controller in this codebase.
const msg = (text) => ({ error: text });

// ─── Tier 1 — Global baseline ─────────────────────────────────────────────────
// Applied to all /api/* routes in index.js.
// 300 req / 15 min per IP is generous enough for normal admin + guest usage
// (page loads, gallery scrolling, file metadata fetches) while blocking crawlers
// and scripted enumeration attacks.
// The Razorpay webhook path is explicitly skipped — Razorpay does not retry on
// 429 responses, so rate-limiting it would silently drop payment confirmations.
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  skip: (req) => req.originalUrl.startsWith("/api/billing/webhook"),
  message: msg("Too many requests. Please slow down and try again later."),
});

// ─── Tier 2 — Authentication ──────────────────────────────────────────────────
// Applied to every endpoint where a credential or invite code is submitted:
// admin login, admin signup, guest login, and superadmin login.
// The website reaches this API through one IP address, so attempts are counted per
// account; the per-IP limit is only a ceiling on one address trying many accounts.
const emailKey = (req) => String(req.body?.email || "").trim().toLowerCase().slice(0, 254);
const perKey = (limit, keyGenerator, message) =>
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    keyGenerator,
    message: msg(message),
  });

const AUTH_MESSAGE = "Too many authentication attempts. Please wait 15 minutes before trying again.";
const authLimiter = [
  perKey(10, (req) => `${ipKeyGenerator(req.ip)}:${emailKey(req)}`, AUTH_MESSAGE),
  perKey(300, (req) => ipKeyGenerator(req.ip), AUTH_MESSAGE),
];

// Emailed codes, counted per address because a venue, and the whole website,
// share one IP. Each code also allows only five guesses.
const codeRequestLimiter = perKey(6, emailKey, "Too many codes requested. Please wait 15 minutes and try again.");
const codeVerifyLimiter = perKey(20, emailKey, "Too many attempts. Please wait 15 minutes and try again.");

// Guesses at the current password from a signed-in device.
const passwordLimiter = perKey(10, (req) => req.user.userId, "Too many attempts. Please wait 15 minutes and try again.");

// Google sign-in, counted per verified address because a venue shares one IP.
// Also bounds guesses at the invite code.
const googleLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: (req) => req.google.email,
  message: msg("Too many sign-in attempts. Please wait 15 minutes and try again."),
});

// ─── Tier 3 — Photo upload / heavy compute ────────────────────────────────────
// Applied to POST /api/admin/upload-photos.
// The frontend splits large uploads into 30-photo batches, so a single 300-photo
// session makes ~10 requests. Limit raised to 30/min so fast connections never
// hit the ceiling mid-session while still blocking scripted floods.
const uploadLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: msg(
    "Upload rate limit exceeded. Please wait a moment before uploading more photos."
  ),
});

// ─── Tier 4 — Payment order creation ─────────────────────────────────────────
// Applied to POST /api/billing/create-order.
// Each call hits the Razorpay API and creates a live order record in MongoDB.
// Flooding this endpoint would exhaust the Razorpay API quota and could trigger
// Razorpay's merchant fraud detection. 5 order attempts per minute per IP
// covers every realistic billing flow while blocking automated abuse.
const paymentLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 5,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: msg(
    "Too many payment requests. Please wait before creating another order."
  ),
});

// ─── Tier 5 — Guest registration ─────────────────────────────────────────────
// Applied to POST /api/guests/register.
// Each registration: runs ONNX face extraction, uploads a selfie to Cloudinary,
// writes a DB record, and sends a Resend onboarding email — all billable operations.
//
// Limit is 300 / 15 min to accommodate event venues where all guests share the
// same public IP (NAT / venue Wi-Fi).  A 1000-guest wedding with guests scanning
// QR codes over 30–45 minutes = ~30 registrations/min sustained from one IP;
// 300 gives comfortable headroom without allowing automated bulk scripts.
//
// The face detection pipeline itself is a natural throttle: a single CPU core
// can process ~2 selfies/min, so 300 registrations in 15 min from one server
// is already physically impossible — this limit only blocks truly automated abuse.
const guestRegistrationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: msg(
    "Too many registration attempts from this network. Please try again in 15 minutes."
  ),
});

module.exports = {
  globalLimiter,
  authLimiter,
  codeRequestLimiter,
  codeVerifyLimiter,
  passwordLimiter,
  googleLoginLimiter,
  uploadLimiter,
  paymentLimiter,
  guestRegistrationLimiter,
};
