const express = require("express");
const multer = require("multer");
const {
  signup, login, requestGuestCode, guestLogin, requireGoogleIdentity, googleLogin,
  forgotPassword, resetPassword, changePassword, me, updateMe,
} = require("../controllers/authController");
const { authenticate, authorize } = require("../middleware/auth");
const { authLimiter, codeRequestLimiter, codeVerifyLimiter, googleLoginLimiter, passwordLimiter } = require("../middleware/rateLimiter");

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } });

router.post("/signup", authLimiter, signup);
router.post("/login", authLimiter, login);
router.post("/guest-login/code", codeRequestLimiter, requestGuestCode);
router.post("/guest-login", codeVerifyLimiter, guestLogin);
router.post("/google", requireGoogleIdentity, googleLoginLimiter, googleLogin);
router.post("/forgot-password", codeRequestLimiter, forgotPassword);
router.post("/reset-password", codeVerifyLimiter, resetPassword);
router.get("/me", authenticate, me);
router.put("/me", authenticate, upload.single("profileImage"), updateMe);
router.put("/me/password", authenticate, authorize("admin"), passwordLimiter, changePassword);

module.exports = router;
