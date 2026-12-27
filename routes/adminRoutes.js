const express = require("express");
const router = express.Router();
const crypto = require("crypto");
const path = require("path");
const multer = require("multer");
const { uploadPhotos, startMatching, getDownloadStats, getDashboardStats, getEvents, createEvent, getEventById } = require("../controllers/adminController");
const { authenticate, authorize } = require("../middleware/auth");
const { uploadLimiter } = require("../middleware/rateLimiter");
const { plainBody } = require("../middleware/plainBody");
const { UPLOAD_DIR } = require("../utils/uploads");

// Write incoming files directly to disk so Node never holds hundreds of MB of
// photo buffers in memory at the same time. The job runner reads each temp
// file from disk, processes it, and deletes it when done.
const upload = multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => cb(null, UPLOAD_DIR),
        filename: (req, file, cb) => {
            const ext = path.extname(file.originalname) || ".jpg";
            cb(null, `gopo-${crypto.randomUUID()}${ext}`);
        },
    }),
    limits: {
        // 20 MB covers the largest JPEG/HEIC from modern phone cameras.
        // The worker resizes every photo to ≤1920 px before storing it
        // so storage cost is independent of the raw upload size.
        fileSize: 20 * 1024 * 1024,
        files: 300,
    },
});

router.post("/upload-photos", uploadLimiter, authenticate, authorize("admin"), upload.array("photos", 300), plainBody, uploadPhotos);
router.post("/start-matching", authenticate, authorize("admin"), startMatching);
router.get("/download-stats", authenticate, authorize("admin"), getDownloadStats);

router.get("/dashboard-stats", authenticate, authorize("admin"), getDashboardStats);
router.get("/events", authenticate, authorize("admin"), getEvents);
router.post("/events", authenticate, authorize("admin"), createEvent);
router.get("/events/:id", authenticate, authorize("admin"), getEventById);

module.exports = router;
