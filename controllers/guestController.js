const crypto = require("crypto");
const mongoose = require("mongoose");
const User = require("../models/User");
const Guest = require("../models/Guest");
const Event = require("../models/Event");
const Job = require("../models/Job");
const storageService = require("../services/storageService");
const { removePictures } = require("../services/emailPicture");
const Match = require("../models/Match");
const DownloadLog = require("../models/DownloadLog");
const { removeFiles } = require("../utils/uploads");
const { selfieAdvice } = require("../utils/selfieAdvice");
const { streamPhotoZip } = require("../services/zipService");
const { verifyGoogleToken } = require("../services/googleIdentityService");
const { openGuestSession } = require("./authController");

// The version of the privacy/consent notice currently in use.
// Increment this string (e.g. "v2") whenever the privacy policy text changes
// so that historical consent records can be matched to the exact disclosure
// the guest accepted.
const CONSENT_VERSION = "v1";

// Beyond this many waiting selfies, new ones are refused rather than filling the disk.
const MAX_PENDING_SELFIES = Number(process.env.MAX_PENDING_SELFIES || 5_000);

/** What the registration page shows before asking for anything. */
exports.getPublicEvent = async (req, res) => {
  try {
    const event = await Event.findOne({ code: String(req.params.code).trim() }).select("name code").lean();
    if (!event) {
      return res.status(404).json({ error: "Event not found. Please scan the correct QR code." });
    }
    return res.json({ success: true, event: { name: event.name || event.code, code: event.code } });
  } catch (error) {
    console.error("Public event error:", error);
    return res.status(500).json({ error: "Could not load the event." });
  }
};

/**
 * Optional Google sign-in while registering. The verified name and address
 * replace whatever the form says, before the rate limiter counts by address.
 * Refusals are not 401: clients take that to mean their own session has ended.
 */
exports.applyGoogleIdentity = async (req, res, next) => {
  const { idToken } = req.body;
  if (!idToken) return next();
  const refuse = (status, error) => {
    if (req.file) removeFiles([req.file.path]);
    return res.status(status).json({ error });
  };
  try {
    req.google = await verifyGoogleToken(idToken);
  } catch (error) {
    console.error("Google token check failed:", error.message);
    return refuse(503, "Google sign-in is unavailable right now. Please try again.");
  }
  if (!req.google) return refuse(403, "Your Google sign-in has expired. Please continue with Google again.");
  req.body.email = req.google.email;
  req.body.name = req.google.name || req.google.email.split("@")[0];
  return next();
};

/**
 * Validate, store and answer at once. The slow part (face extraction and
 * upload) runs as a background job, so a crowd scanning the QR code together
 * waits in a queue on disk instead of in open requests and memory.
 */
exports.registerGuest = async (req, res) => {
  const selfieFile = req.file;
  let queued = false;
  try {
    const { name, email, eventId, consentGiven } = req.body || {};

    // FormData serialises values as strings, so accept "true" as well as true.
    if (String(consentGiven).trim().toLowerCase() !== "true") {
      return res.status(400).json({
        error: "Your consent is required before we can process your face data.",
      });
    }

    const cleanName    = typeof name    === "string" ? name.trim()                : "";
    const cleanEmail   = typeof email   === "string" ? email.trim().toLowerCase() : "";
    const cleanEventId = typeof eventId === "string" ? eventId.trim()             : "";

    if (!cleanName) {
      return res.status(400).json({ error: "Name is required." });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: "A valid email address is required." });
    }
    if (!cleanEventId) {
      return res.status(400).json({ error: "Event ID is required." });
    }
    if (!selfieFile) {
      return res.status(400).json({ error: "A selfie photo is required." });
    }
    if (!(await Event.exists({ code: cleanEventId }))) {
      return res.status(404).json({
        error: "Event not found. Please scan the correct QR code.",
      });
    }

    const pending = await Job.countDocuments({
      type: "guest_selfie",
      status: { $in: ["pending", "processing"] },
    });
    if (pending >= MAX_PENDING_SELFIES) {
      res.set("Retry-After", "60");
      return res.status(503).json({
        error: "We are very busy right now. Please try again in a minute.",
      });
    }

    // A returning guest keeps their current selfie, name and matches until the
    // new selfie has been processed successfully.
    const registrationId = crypto.randomBytes(16).toString("hex");
    const saveGuest = () =>
      Guest.findOneAndUpdate(
        { email: cleanEmail, eventId: cleanEventId },
        {
          $set: {
            registrationId,
            selfieStatus:   "processing",
            selfieReason:   null,
            consentGivenAt: new Date(), // server-side timestamp — tamper-resistant
            consentVersion: CONSENT_VERSION,
          },
          $setOnInsert: { name: cleanName },
        },
        { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
      ).select("_id").lean();
    const guest = await saveGuest().catch((error) => {
      if (error.code === 11000) return saveGuest(); // parallel first registration
      throw error;
    });

    await Job.create({
      type: "guest_selfie",
      payload: { guestId: guest._id.toString(), registrationId, name: cleanName, tempPath: selfieFile.path },
    });
    queued = true;

    // Google proved the address, so the gallery can open without a code. A
    // typed address proves nothing and never gets a session. The guest is
    // registered by now, so a failure here only means signing in later.
    const session = req.google && await openGuestSession(req.google).catch((error) => {
      console.error("Guest session after registration failed:", error.message);
      return null;
    });

    return res.status(201).json({
      success: true,
      message: "You are registered. We will email you when your photos are ready.",
      registrationId,
      guest: { id: guest._id, name: cleanName, email: cleanEmail },
      ...session,
    });
  } catch (error) {
    console.error("Guest registration error:", error);
    return res.status(500).json({
      error: "Registration failed. Please try again.",
    });
  } finally {
    if (selfieFile && !queued) removeFiles([selfieFile.path]);
  }
};

/** Lets the guest's device learn whether the selfie worked while they still hold the phone. */
exports.getRegistrationStatus = async (req, res) => {
  try {
    const guest = await Guest.findOne({ registrationId: String(req.params.registrationId) })
      .select("selfieStatus selfieReason")
      .lean();
    if (!guest) return res.status(404).json({ error: "Registration not found." });
    const { selfieStatus: status, selfieReason } = guest;
    if (status !== "no_face" && status !== "failed") return res.json({ success: true, status });
    const reason = selfieReason || (status === "failed" ? "technical" : "no_face");
    return res.json({ success: true, status, reason, message: selfieAdvice(reason) });
  } catch (error) {
    console.error("Registration status error:", error);
    return res.status(500).json({ error: "Could not check your registration." });
  }
};

exports.getMatches = async (req, res) => {
  try {
    const email = String(req.query.email || "").trim().toLowerCase();
    if (!email) return res.status(400).json({ error: "Email is required" });

    // Only this admin's own events: another organiser's guests are not theirs to see.
    const codes = await Event.find({ ownerId: req.user.userId }).distinct("code");
    const guests = await Guest.find({ email, eventId: { $in: codes } }).select("_id name").lean();
    if (!guests.length) return res.status(404).json({ error: "Guest not found" });

    const guestIds = guests.map((g) => g._id);
    const matches  = await Match.find({ guestId: { $in: guestIds } })
      .populate({ path: "photoId", select: "cloudinaryUrl" })
      .sort("-createdAt")
      .lean();

    res.json({
      success: true,
      guestName: guests[0].name,
      photos: matches
        .filter((m) => m.photoId?.cloudinaryUrl)
        .map((m) => ({
          id:         m.photoId._id,
          url:        storageService.viewUrl(m.photoId.cloudinaryUrl),
          confidence: m.confidence,
        })),
    });
  } catch (error) {
    console.error("Get matches error:", error);
    res.status(500).json({ error: "Failed to fetch matches." });
  }
};

exports.getMyMatches = async (req, res) => {
  try {
    const userEmail = req.user?.email;
    if (!userEmail) return res.status(401).json({ error: "Authentication required" });

    // A person may have registered for multiple events — each registration
    // creates a separate Guest document with the same email but a different
    // eventId.  We need ALL of them to return the full photo history.
    const guests = await Guest.find({ email: userEmail })
      .select("_id name selfieUrl")
      .sort("-createdAt")
      .lean();
    if (!guests.length) {
      return res.status(404).json({ error: "Guest profile not found for this account" });
    }

    const guestIds  = guests.map((g) => g._id);
    const guestName = guests[0].name;
    // Use the most recent registration's selfie as the profile photo.
    // selfieUrl is set at registration time.
    const selfieUrl = storageService.viewUrl(guests[0].selfieUrl) || null;

    // Fetch every match across all events this person attended
    const matches = await Match.find({ guestId: { $in: guestIds } })
      .populate({ path: "photoId", select: "cloudinaryUrl eventId createdAt" })
      .sort("-createdAt")
      .lean();

    const validMatches = matches.filter((m) => m.photoId?.cloudinaryUrl);

    if (!validMatches.length) {
      return res.json({
        success: true,
        guestName,
        selfieUrl,
        totalPhotos: 0,
        events: [],
      });
    }

    // Collect the unique event codes referenced by the matched photos
    const eventIds = [...new Set(validMatches.map((m) => m.photoId.eventId).filter(Boolean))];

    // Batch-load event metadata (name + creation date) for all relevant events
    const eventDocs = await Event.find({ code: { $in: eventIds } })
      .select("name code createdAt")
      .lean();
    const eventMap = new Map(eventDocs.map((e) => [e.code, e]));

    // Group photos by event while preserving sort order (newest first)
    const groups = new Map();
    for (const match of validMatches) {
      const eid = match.photoId.eventId;
      if (!eid) continue;
      if (!groups.has(eid)) {
        const evt = eventMap.get(eid);
        groups.set(eid, {
          eventId:   eid,
          eventName: evt?.name || eid,
          eventDate: evt?.createdAt || null,
          photos:    [],
        });
      }
      groups.get(eid).photos.push({
        id:         match.photoId._id,
        url:        storageService.viewUrl(match.photoId.cloudinaryUrl),
        confidence: match.confidence,
      });
    }

    return res.json({
      success: true,
      guestName,
      selfieUrl,
      totalPhotos: validMatches.length,
      events: Array.from(groups.values()),
    });
  } catch (error) {
    console.error("Get my matches error:", error);
    res.status(500).json({ error: "Failed to load your gallery." });
  }
};

exports.downloadPhoto = async (req, res) => {
  try {
    const userEmail = req.user?.email;
    if (!userEmail) return res.status(401).json({ error: "Authentication required" });

    const { photoId } = req.params;
    if (!mongoose.isValidObjectId(photoId)) return res.status(404).json({ error: "Photo not found" });

    // A guest may be registered across multiple events — check all guest IDs
    const guests = await Guest.find({ email: userEmail }).select("_id").lean();
    if (!guests.length) return res.status(404).json({ error: "Guest profile not found for this account" });

    const guestIds = guests.map((g) => g._id);
    const matched = await Match.findOne({ guestId: { $in: guestIds }, photoId })
      .populate({ path: "photoId", select: "cloudinaryUrl eventId" });
    if (!matched?.photoId) {
      return res.status(403).json({ error: "You do not have access to this photo" });
    }

    await DownloadLog.create({
      eventId:      matched.photoId.eventId,
      photoId:      matched.photoId._id,
      guestId:      matched.guestId,
      downloadedAt: new Date(),
    });

    return res.json({
      success: true,
      url: storageService.viewUrl(matched.photoId.cloudinaryUrl),
    });
  } catch (error) {
    console.error("Download photo error:", error);
    return res.status(500).json({ error: "Failed to prepare photo download." });
  }
};

// Archives are streamed, so each one costs little memory; this mainly protects
// bandwidth.
const MAX_CONCURRENT_ZIPS = Number(process.env.MAX_CONCURRENT_ZIPS || 25);
const ZIP_PHOTO_CAP = 500; // phones hold the finished archive in memory
let activeZips = 0;

exports.downloadAllPhotosZip = async (req, res) => {
  if (activeZips >= MAX_CONCURRENT_ZIPS) {
    res.set("Retry-After", "30");
    return res.status(503).json({
      error: "Many people are downloading right now. Please try again in a minute.",
    });
  }
  activeZips++;
  try {
    // Cover multi-event registrations: find every Guest record for this email
    const guests = await Guest.find({ email: req.user.email }).select("_id name").sort("-createdAt").lean();
    if (!guests.length) return res.status(404).json({ error: "Guest profile not found for this account" });

    const matches = await Match.find({ guestId: { $in: guests.map((g) => g._id) } })
      .populate({ path: "photoId", select: "cloudinaryUrl eventId" })
      .lean();

    // One entry per photo, even if it matched several registrations.
    const byPhoto = new Map();
    for (const { photoId: photo, guestId } of matches) {
      if (photo?.cloudinaryUrl) {
        byPhoto.set(photo._id.toString(), {
          url: storageService.viewUrl(photo.cloudinaryUrl), photoId: photo._id, eventId: photo.eventId, guestId,
        });
      }
    }
    const photos = [...byPhoto.values()];
    if (!photos.length) {
      return res.status(404).json({ error: "No matched photos found for download" });
    }
    if (photos.length > ZIP_PHOTO_CAP) {
      return res.status(400).json({
        error: `You have ${photos.length} matched photos. ZIP download is limited to ${ZIP_PHOTO_CAP} at a time. Please download photos individually or contact support.`,
      });
    }

    const slug = (guests[0].name || "guest").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const included = await streamPhotoZip(res, photos, `${slug}-event-photos.zip`);
    if (included.length) {
      await DownloadLog.insertMany(
        included.map(({ eventId, photoId, guestId }) => ({ eventId, photoId, guestId }))
      );
    }
  } catch (error) {
    console.error("Download ZIP error:", error);
    // Once bytes are out, only cutting the connection tells the client it failed.
    if (res.headersSent) return res.destroy();
    return res.status(500).json({ error: "Failed to prepare your photo archive." });
  } finally {
    activeZips--;
  }
};

// ── GDPR / DPDP: right to erasure  (DELETE /api/guests/me) ──────────────────
// Deletes every piece of personal data FaceDeliver holds for the authenticated guest:
//   • All selfie images from storage (every event they registered for)
//   • All face-match records
//   • All download-log records
//   • All guest documents
//
// Image deletions use Promise.allSettled so that one failed deletion does
// not prevent the rest of the data from being removed. Failures are logged for
// manual follow-up. MongoDB records are always deleted regardless.
exports.deleteMyData = async (req, res) => {
  try {
    const userEmail = req.user?.email;
    if (!userEmail) {
      return res.status(401).json({ error: "Authentication required." });
    }

    // Fetch ALL guest records for this email (they may have registered for
    // multiple events) so every piece of biometric data is erased.
    const guests = await Guest.find({ email: userEmail }).select("_id selfiePublicId");

    if (!guests.length) {
      // Auto-cleanup may have already removed the data — treat as success
      // so the response is idempotent.
      return res.json({
        success: true,
        message: "No data found for your account. Nothing to delete.",
      });
    }

    const guestIds = guests.map((g) => g._id);

    // Step 1 — Remove selfies and email pictures from storage.
    // Each deletion has its own .catch so a single failure never stops the rest.
    await removePictures(guests.map((g) => g._id));
    await Promise.all(
      guests
        .filter((g) => g.selfiePublicId)
        .map((g) =>
          storageService.deleteImage(g.selfiePublicId).catch((err) => {
            console.error(
              `Image deletion failed for selfiePublicId ${g.selfiePublicId}:`,
              err.message
            );
          })
        )
    );

    // Step 2 — Remove the guest documents first: a matching run in progress
    // then sees that they are gone and adds nothing after step 3.
    await Guest.deleteMany({ _id: { $in: guestIds } });

    // Step 3 — Remove all related MongoDB records in parallel.
    await Promise.all([
      // Hosts keep theirs: it belongs to the account they still use.
      User.updateOne({ email: userEmail, role: "user" }, { $set: { profileImageUrl: "" } }),
      Match.deleteMany({ guestId: { $in: guestIds } }),
      DownloadLog.deleteMany({ guestId: { $in: guestIds } }),
      // Finished jobs carry the guest's name. Waiting ones still have to delete the selfie file.
      Job.deleteMany({ type: "guest_selfie", status: { $in: ["done", "failed"] }, "payload.guestId": { $in: guestIds.map(String) } }),
    ]);

    return res.json({
      success: true,
      message: "All your personal data has been permanently deleted.",
    });
  } catch (error) {
    console.error("Delete my data error:", error);
    return res.status(500).json({
      error: "Failed to delete your data. Please try again later.",
    });
  }
};
