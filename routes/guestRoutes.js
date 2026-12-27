const crypto = require("crypto");
const express = require("express");
const router = express.Router();
const multer = require("multer");
const {
  registerGuest,
  applyGoogleIdentity,
  getPublicEvent,
  getRegistrationStatus,
  getMatches,
  getMyMatches,
  downloadPhoto,
  downloadAllPhotosZip,
  deleteMyData,
} = require("../controllers/guestController");
const { authenticate, authorize } = require("../middleware/auth");
const { plainBody } = require("../middleware/plainBody");
const { UPLOAD_DIR } = require("../utils/uploads");
const { guestRegistrationLimiter, registrationStatusLimiter } = require("../middleware/rateLimiter");

// Selfies go straight to disk: a thousand arriving together must not sit in RAM.
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => cb(null, `gopo-selfie-${crypto.randomUUID()}`),
  }),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
});

router.post("/register", upload.single("selfie"), plainBody, applyGoogleIdentity, guestRegistrationLimiter, registerGuest);
router.get("/events/:code", getPublicEvent);
router.get("/registrations/:registrationId", registrationStatusLimiter, getRegistrationStatus);
router.get("/matches", authenticate, authorize("admin"), getMatches);
router.get("/matches/me", authenticate, authorize("user"), getMyMatches);
router.post("/photos/:photoId/download", authenticate, authorize("user"), downloadPhoto);
router.get("/photos/download-all", authenticate, authorize("user"), downloadAllPhotosZip);

// GDPR / DPDP — right to erasure.
// Any authenticated user may delete all personal data FaceDeliver holds about them.
router.delete("/me", authenticate, authorize("user"), deleteMyData);

module.exports = router;
