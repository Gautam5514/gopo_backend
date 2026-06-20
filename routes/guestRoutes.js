const express = require("express");
const router = express.Router();
const multer = require("multer");
const {
  registerGuest,
  getMatches,
  getMyMatches,
  downloadPhoto,
  downloadAllPhotosZip,
  deleteMyData,
} = require("../controllers/guestController");
const { authenticate, authorize } = require("../middleware/auth");
const { guestRegistrationLimiter } = require("../middleware/rateLimiter");

// 10 MB cap: large enough for a high-quality selfie; rejects files before any
// application code runs so an oversized file never enters RAM or face detection.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

// Limiter runs before multer so excess requests are rejected without parsing
// the multipart body or buffering the selfie image into memory.
router.post("/register", guestRegistrationLimiter, upload.single("selfie"), registerGuest);
router.get("/matches", authenticate, authorize("admin"), getMatches);
router.get("/matches/me", authenticate, getMyMatches);
router.post("/photos/:photoId/download", authenticate, authorize("user"), downloadPhoto);
router.get("/photos/download-all", authenticate, authorize("user"), downloadAllPhotosZip);

// GDPR / DPDP — right to erasure.
// Any authenticated user may delete all personal data FaceDeliver holds about them.
router.delete("/me", authenticate, authorize("user"), deleteMyData);

module.exports = router;
