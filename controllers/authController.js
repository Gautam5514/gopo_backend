const User = require("../models/User");
const Guest = require("../models/Guest");
const sharp = require("sharp");
const storageService = require("../services/storageService");
const { issueCode, consumeCode } = require("../services/loginCodeService");
const { sendLoginCodeEmail, sendSignupCodeEmail, sendPasswordResetEmail, sendPasswordChangedEmail } = require("../services/emailService");
const { verifyGoogleToken } = require("../services/googleIdentityService");
const { signToken } = require("../middleware/auth");
const { hashPassword, verifyPassword } = require("../utils/passwordUtils");

const normalizeEmail = (email) => String(email || "").trim().toLowerCase();
const isEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

// Not a valid salt:hash pair, so password login can never succeed for it.
const NO_PASSWORD = "no-password";

const ACCOUNT_EXISTS = "You already have an account with this email. Log in instead, or reset your password.";

const hasPassword = (user) => String(user.passwordHash || "").includes(":");

const passwordProblem = (password) => {
  if (password.length < 8) return "Password must be at least 8 characters";
  if (password.length > 200) return "Password must be at most 200 characters";
  return null;
};

// The website and app keep this link for the whole session, which lasts a week.
const profileImageOf = (user) => storageService.viewUrl(user.profileImageUrl, 7) || "";

// One person can be both a host ("admin") and a guest ("user") with the same
// email. The account's role is the most it may do; the session's role is what
// this sign-in opened. Guest sessions are only given to someone who has proven
// that the address is theirs, because they open that address's photos.
const buildAuthResponse = (user, role = user.role) => {
  const token = signToken({
    userId: user._id.toString(),
    email: user.email,
    role,
    name: user.name,
  });
  return {
    token,
    user: {
      id: user._id,
      name: user.name,
      email: user.email,
      role,
      profileImageUrl: profileImageOf(user),
      hasPassword: hasPassword(user),
    },
  };
};

/**
 * Make the owner of a proven email address a host. Someone who has only been a
 * guest keeps their account. Its old password, if any, is always replaced: it
 * may have been set by somebody who never owned the address.
 */
const openHostAccount = async ({ email, name, passwordHash }) => {
  const upgraded = await User.findOneAndUpdate(
    { email, role: "user" },
    { $set: { name, passwordHash, role: "admin" } },
    { returnDocument: "after" }
  );
  return upgraded || User.create({ email, name, passwordHash, role: "admin" });
};

// Anyone may become a host, but only with an address they can read mail at.
// Otherwise a stranger could take someone's address before they sign up.
const signupKey = (email) => `signup:${email}`;

exports.requestSignupCode = async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    if (!isEmail(email)) {
      return res.status(400).json({ error: "Please enter a valid email address" });
    }

    // Sent even if an account exists; only the owner of the inbox learns that.
    const code = await issueCode(signupKey(email));
    if (code) {
      sendSignupCodeEmail(email, code).catch((error) =>
        console.error("Sign-up code email failed:", error.message)
      );
    }
    return res.json({
      success: true,
      message: `We sent a 6-digit code to ${email}. Check spam too.`,
    });
  } catch (error) {
    console.error("Sign-up code request error:", error);
    return res.status(500).json({ error: "Could not send a code. Please try again." });
  }
};

exports.signup = async (req, res) => {
  try {
    const code = String(req.body.code || "").trim();
    const name = String(req.body.name || "").trim();
    const normalizedEmail = normalizeEmail(req.body.email);
    const password = String(req.body.password || "");
    if (!name || !normalizedEmail || !password) {
      return res.status(400).json({ error: "Name, email, and password are required" });
    }
    if (name.length > 100) {
      return res.status(400).json({ error: "Name must be at most 100 characters" });
    }
    if (!isEmail(normalizedEmail)) {
      return res.status(400).json({ error: "Please enter a valid email address" });
    }
    // Checked first, so a weak password does not use up the code.
    const problem = passwordProblem(password);
    if (problem) return res.status(400).json({ error: problem });
    if (!/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: "Enter the 6-digit code we emailed you." });
    }
    if (!(await consumeCode(signupKey(normalizedEmail), code))) {
      return res.status(400).json({ error: "That code is wrong or has expired. Request a new one." });
    }

    if (await User.exists({ email: normalizedEmail, role: "admin" })) {
      return res.status(409).json({ error: ACCOUNT_EXISTS });
    }
    const user = await openHostAccount({
      email: normalizedEmail,
      name,
      passwordHash: await hashPassword(password),
    });

    return res.status(201).json({
      success: true,
      message: "Account created successfully",
      ...buildAuthResponse(user),
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ error: ACCOUNT_EXISTS });
    }
    console.error("Signup error:", error);
    return res.status(500).json({ error: "Failed to create account" });
  }
};

exports.login = async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    const password = String(req.body.password || "");
    if (!email || !password) {
      return res.status(400).json({ error: "Email and password are required" });
    }

    const user = await User.findOne({ email });
    if (!user || !(await verifyPassword(password, user.passwordHash))) {
      return res.status(401).json({ error: "Invalid email or password" });
    }
    // A guest account's password never proved that its owner has the address.
    if (user.role !== "admin") {
      return res.status(403).json({ error: "Guests sign in with the code we email. Use guest login." });
    }

    return res.json({
      success: true,
      message: "Login successful",
      ...buildAuthResponse(user),
    });
  } catch (error) {
    console.error("Login error:", error);
    return res.status(500).json({ error: "Failed to login" });
  }
};

// Guests have no password. They prove the email is theirs by entering a code
// sent to it: without that, knowing someone's address would open their photos.
exports.requestGuestCode = async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    if (!email) {
      return res.status(400).json({ error: "Email is required" });
    }

    if (await Guest.exists({ email })) {
      const code = await issueCode(email);
      if (code) {
        sendLoginCodeEmail(email, code).catch((error) =>
          console.error("Sign-in code email failed:", error.message)
        );
      }
    }

    // The same answer either way, so this cannot reveal who attended an event.
    return res.json({
      success: true,
      message: "If this email is registered, a 6-digit code is on its way. Check spam too.",
    });
  } catch (error) {
    console.error("Guest code request error:", error);
    return res.status(500).json({ error: "Could not send a code. Please try again." });
  }
};

/** The account of a registered guest whose email address has been proven. */
const openGuestAccount = async (email) => {
  const guest = await Guest.findOne({ email }).select("name").lean();
  if (!guest) {
    return { status: 404, error: "Guest not found. Please register first." };
  }

  const findOrCreateUser = () =>
    User.findOneAndUpdate(
      { email },
      { $setOnInsert: { name: guest.name || "Guest", passwordHash: NO_PASSWORD, role: "user" } },
      { upsert: true, returnDocument: "after" }
    );
  const user = await findOrCreateUser().catch((error) => {
    if (error.code === 11000) return findOrCreateUser(); // created by a parallel request
    throw error;
  });
  return { user };
};

/** Show the Google picture on the account, renewed at each sign-in, unless they uploaded one of their own. */
const withGooglePicture = async (user, picture) => {
  if (!picture || user.profileImagePublicId || user.profileImageUrl === picture) return user;
  const updated = await User.findOneAndUpdate(
    { _id: user._id, profileImagePublicId: { $in: ["", null] } },
    { $set: { profileImageUrl: picture } },
    { returnDocument: "after" }
  ).catch((error) => console.error("Google picture not saved:", error.message));
  return updated || user; // signing in matters more than the picture
};

/** A guest session. Only for a Google identity, which proves whose address it is. */
exports.openGuestSession = async ({ email, picture }) => {
  const { user, error } = await openGuestAccount(email);
  if (error) throw new Error(error);
  return buildAuthResponse(await withGooglePicture(user, picture), "user");
};

exports.guestLogin = async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    const code = String(req.body.code || "").trim();
    if (!email) {
      return res.status(400).json({ error: "Email is required" });
    }
    if (!/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: "Enter the 6-digit code we emailed you." });
    }

    if (!(await consumeCode(email, code))) {
      return res.status(400).json({ error: "That code is wrong or has expired. Request a new one." });
    }

    const { user, status, error } = await openGuestAccount(email);
    if (error) return res.status(status).json({ error });

    return res.json({
      success: true,
      message: "Guest login successful",
      ...buildAuthResponse(user, "user"),
    });
  } catch (error) {
    console.error("Guest login error:", error);
    return res.status(500).json({ error: "Failed to login guest" });
  }
};

/** Runs before the rate limiter, which counts attempts per verified address. */
exports.requireGoogleIdentity = async (req, res, next) => {
  const idToken = req.body?.idToken;
  if (typeof idToken !== "string" || !idToken) {
    return res.status(400).json({ error: "Google sign-in is required" });
  }
  try {
    req.google = await verifyGoogleToken(idToken);
  } catch (error) {
    console.error("Google token check failed:", error.message);
    return res.status(503).json({ error: "Google sign-in is unavailable right now. Please try again." });
  }
  if (!req.google) {
    return res.status(401).json({ error: "Google sign-in could not be verified. Please try again." });
  }
  return next();
};

const openGoogleHostAccount = async ({ email, name }) => ({
  user:
    (await User.findOne({ email, role: "admin" })) ||
    (await openHostAccount({ email, name: name || email.split("@")[0], passwordHash: NO_PASSWORD })),
});

// Google proves who owns the address, so no code is needed. Anyone may host;
// guests must be registered for an event, as with the other sign-ins.
exports.googleLogin = async (req, res) => {
  try {
    const { role } = req.body;
    if (role !== "user" && role !== "admin") {
      return res.status(400).json({ error: "Choose guest or host sign-in" });
    }

    const { user, status, error } = role === "admin"
      ? await openGoogleHostAccount(req.google)
      : await openGuestAccount(req.google.email);
    if (role === "user" && status === 404) {
      return res.status(404).json({
        error: `${req.google.email} is not registered for any event. Use the Google account you registered with, or scan the event QR code first.`,
      });
    }
    if (error) return res.status(status).json({ error });

    return res.json({
      success: true,
      message: "Login successful",
      ...buildAuthResponse(await withGooglePicture(user, req.google.picture), role),
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ error: "That account was just created. Please sign in again." });
    }
    console.error("Google login error:", error);
    return res.status(500).json({ error: "Failed to sign in with Google" });
  }
};

// Hosts only: guests have no password to forget.
const resetKey = (email) => `reset:${email}`;

const sendResetCode = async (email) => {
  if (!(await User.exists({ email, role: "admin" }))) return;
  const code = await issueCode(resetKey(email));
  if (code) await sendPasswordResetEmail(email, code);
};

exports.forgotPassword = (req, res) => {
  const email = normalizeEmail(req.body?.email);
  if (!isEmail(email)) {
    return res.status(400).json({ error: "Please enter a valid email address" });
  }

  // Not awaited: neither the answer nor its timing may reveal who has an account.
  sendResetCode(email).catch((error) => console.error("Password reset email failed:", error.message));
  return res.json({
    success: true,
    message: "If a host account uses this email, a 6-digit code is on its way. Check spam too.",
  });
};

/** Saves a new password and signs out every other device (see authenticate). */
const setPassword = async (user, password) => {
  user.passwordHash = await hashPassword(password);
  user.passwordChangedAt = new Date();
  await user.save();
  sendPasswordChangedEmail(user.email, user.name).catch((error) =>
    console.error("Password change notice failed:", error.message)
  );
};

exports.resetPassword = async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    const code = String(req.body.code || "").trim();
    const password = String(req.body.password || "");
    if (!email) return res.status(400).json({ error: "Email is required" });
    if (!/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: "Enter the 6-digit code we emailed you." });
    }
    // Checked first, so a weak password does not use up the code.
    const problem = passwordProblem(password);
    if (problem) return res.status(400).json({ error: problem });

    const user = (await consumeCode(resetKey(email), code)) && (await User.findOne({ email, role: "admin" }));
    if (!user) {
      return res.status(400).json({ error: "That code is wrong or has expired. Request a new one." });
    }
    await setPassword(user, password);

    return res.json({
      success: true,
      message: "Your password has been reset",
      ...buildAuthResponse(user),
    });
  } catch (error) {
    console.error("Password reset error:", error);
    return res.status(500).json({ error: "Could not reset your password. Please try again." });
  }
};

exports.changePassword = async (req, res) => {
  try {
    const currentPassword = String(req.body.currentPassword || "");
    const newPassword = String(req.body.newPassword || "");
    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ error: "User not found" });

    if (!hasPassword(user)) {
      return res.status(400).json({ error: "This account has no password yet. Use “Forgot password” to set one." });
    }
    // Not 401: the session is fine, and clients sign out on 401.
    if (!(await verifyPassword(currentPassword, user.passwordHash))) {
      return res.status(400).json({ error: "Your current password is not correct" });
    }
    const problem = passwordProblem(newPassword);
    if (problem) return res.status(400).json({ error: problem });
    if (newPassword === currentPassword) {
      return res.status(400).json({ error: "Choose a password different from your current one" });
    }
    await setPassword(user, newPassword);

    return res.json({
      success: true,
      message: "Password changed. Other devices have been signed out.",
      ...buildAuthResponse(user),
    });
  } catch (error) {
    console.error("Password change error:", error);
    return res.status(500).json({ error: "Could not change your password. Please try again." });
  }
};

exports.me = async (req, res) => {
  try {
    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ error: "User not found" });
    const { _id, name, email } = user;
    return res.json({
      success: true,
      user: { _id, name, email, role: req.user.role, profileImageUrl: profileImageOf(user), hasPassword: hasPassword(user) },
    });
  } catch (error) {
    return res.status(500).json({ error: "Failed to fetch user profile" });
  }
};

exports.updateMe = async (req, res) => {
  try {
    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ error: "User not found" });

    const nextName = String(req.body.name || "").trim();
    if (!nextName) {
      return res.status(400).json({ error: "Name is required" });
    }

    user.name = nextName;

    if (req.file) {
      if (!req.file.mimetype?.startsWith("image/")) {
        return res.status(400).json({ error: "Profile image must be an image file" });
      }

      const image = await sharp(req.file.buffer)
        .rotate()
        .resize(800, 800, { fit: "inside", withoutEnlargement: true })
        .flatten({ background: "#fff" })
        .jpeg({ quality: 88 })
        .toBuffer()
        .catch(() => null);
      if (!image) return res.status(400).json({ error: "This image cannot be read. Please try another one." });

      const previousPublicId = user.profileImagePublicId;
      const uploadResult = await storageService.uploadImage(image, "admin_profiles");
      user.profileImageUrl = uploadResult.secure_url;
      user.profileImagePublicId = uploadResult.public_id;

      if (previousPublicId) {
        storageService.deleteImage(previousPublicId).catch((error) => {
          console.error("Profile image cleanup failed:", error.message);
        });
      }
    }

    await user.save();

    return res.json({
      success: true,
      message: "Profile updated successfully",
      ...buildAuthResponse(user, req.user.role),
    });
  } catch (error) {
    console.error("Profile update error:", error);
    return res.status(500).json({ error: "Failed to update profile" });
  }
};
