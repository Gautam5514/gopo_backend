const fs = require("fs");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const { verifyToken } = require("./auth");

// An IP address does not identify a person here. Everyone at a venue shares one
// public IP, and every website visitor reaches this API through the Next.js
// proxy's single IP. Limits that protect a person or an account are therefore
// keyed by account or email; per-IP limits are only high ceilings against floods.

const MINUTE = 60 * 1000;
const WINDOW = 15 * MINUTE;
const IP_CEILING = Number(process.env.RATE_LIMIT_PER_IP || 10_000);

const ipKey    = (req) => ipKeyGenerator(req.ip);
const emailKey = (req) => String(req.body?.email || "").trim().toLowerCase().slice(0, 254);

const userKey = (req) => {
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) return null;
  try {
    const { userId, email } = verifyToken(header.slice(7).trim());
    return userId || email || null;
  } catch {
    return null;
  }
};

const limiter = (message, options) =>
  rateLimit({
    windowMs: WINDOW,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: message },
    ...options,
  });

const isStatusPoll = (req) => req.originalUrl.startsWith("/api/guests/registrations/");

// Baseline for /api/*: 300 requests per signed-in user, or the IP ceiling.
// Razorpay does not retry on 429, so its webhook is never limited.
const globalLimiter = limiter("Too many requests. Please slow down and try again later.", {
  limit: (req) => (userKey(req) ? 300 : IP_CEILING),
  keyGenerator: (req) => {
    const user = userKey(req);
    return user ? `user:${user}` : `ip:${ipKey(req)}`;
  },
  skip: (req) => req.originalUrl.startsWith("/api/billing/webhook") || isStatusPoll(req),
});

// Password sign-in: 10 tries per account from one address, plus a cap on one
// address trying many accounts.
const authLimiter = [
  limiter("Too many authentication attempts. Please wait 15 minutes before trying again.", {
    limit: 10,
    keyGenerator: (req) => `${ipKey(req)}:${emailKey(req)}`,
  }),
  limiter("Too many authentication attempts. Please wait 15 minutes before trying again.", {
    limit: 300,
    keyGenerator: ipKey,
  }),
];

// Guest sign-in codes. Each code also allows only five guesses.
const codeRequestLimiter = limiter("Too many codes requested. Please wait 15 minutes and try again.", {
  limit: 6,
  keyGenerator: emailKey,
});
// Sign-up codes go to any address typed in, so one visitor must not be able to
// email a long list of strangers. Website visitors share one address: see above.
const signupCodeLimiter = [
  codeRequestLimiter,
  limiter("Too many codes requested. Please wait 15 minutes and try again.", {
    limit: 300,
    keyGenerator: ipKey,
  }),
];
const codeVerifyLimiter = limiter("Too many attempts. Please wait 15 minutes and try again.", {
  limit: 20,
  keyGenerator: emailKey,
});

// Google sign-in, per verified address.
const googleLoginLimiter = limiter("Too many sign-in attempts. Please wait 15 minutes and try again.", {
  limit: 20,
  keyGenerator: (req) => req.google.email,
});

// Guesses at the current password from a signed-in device.
const passwordLimiter = limiter("Too many attempts. Please wait 15 minutes and try again.", {
  limit: 10,
  keyGenerator: (req) => req.user.userId,
});

// The web client splits large uploads into 12-photo batches (25 requests for 300 photos).
const uploadLimiter = limiter("Upload rate limit exceeded. Please wait a moment before uploading more photos.", {
  windowMs: MINUTE,
  limit: 60,
  keyGenerator: (req) => userKey(req) || ipKey(req),
});

// Each call creates a live Razorpay order.
const paymentLimiter = limiter("Too many payment requests. Please wait before creating another order.", {
  windowMs: MINUTE,
  limit: 5,
  keyGenerator: (req) => userKey(req) || ipKey(req),
});

// Runs after multer, because the email is only known once the form is parsed.
const guestRegistrationLimiter = limiter(
  "Too many registration attempts for this email. Please try again in 15 minutes.",
  {
    limit: 10,
    keyGenerator: (req) => `${String(req.body?.eventId || "").trim()}:${emailKey(req)}`,
    handler: (req, res, _next, options) => {
      if (req.file) fs.unlink(req.file.path, () => {});
      res.status(options.statusCode).json(options.message);
    },
  }
);

// Contact form. The website sends every visitor's enquiry from one address.
const contactLimiter = [
  limiter("Too many enquiries submitted. Please wait 15 minutes before trying again.", {
    limit: 5,
    keyGenerator: emailKey,
  }),
  limiter("Too many enquiries submitted. Please wait 15 minutes before trying again.", {
    limit: 100,
    keyGenerator: ipKey,
  }),
];

const registrationStatusLimiter = limiter("Too many status checks. Please wait a moment.", {
  limit: 200,
  keyGenerator: (req) => req.params.registrationId,
});

module.exports = {
  globalLimiter,
  authLimiter,
  codeRequestLimiter,
  signupCodeLimiter,
  codeVerifyLimiter,
  googleLoginLimiter,
  passwordLimiter,
  uploadLimiter,
  paymentLimiter,
  guestRegistrationLimiter,
  registrationStatusLimiter,
  contactLimiter,
};
