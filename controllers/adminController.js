const mongoose = require("mongoose");
const Photo = require("../models/Photo");
const Guest = require("../models/Guest");
const Match = require("../models/Match");
const DownloadLog = require("../models/DownloadLog");
const Event = require("../models/Event");
const Job = require("../models/Job");
const { reserveUploads, releaseUploads } = require("../services/billingService");
const { removeFiles } = require("../utils/uploads");
const { triggerMatchingForEvent, requestMatching } = require("../services/matchService");
const { enqueuePhotos } = require("../queues/photoQueue");
const { viewUrl } = require("../services/storageService");

const getOwnedEvents = (adminId) => Event.find({ ownerId: adminId });

const getOwnedEventByCode = (adminId, eventCode) =>
    Event.findOne({ code: eventCode, ownerId: adminId });

const getOwnedEventById = (adminId, eventId) =>
    Event.findOne({ _id: eventId, ownerId: adminId });

exports.uploadPhotos = async (req, res) => {
    const files = req.files || [];
    let queued = false;
    let reserved = null;
    let photoIds = [];
    try {
        const eventId = String(req.body.eventId || "").trim();

        const event = await getOwnedEventByCode(req.user.userId, eventId);
        if (!event) {
            return res.status(404).json({ error: "Event not found" });
        }
        if (files.length === 0) {
            return res.status(400).json({ error: "No photos uploaded" });
        }

        reserved = await reserveUploads(req.user.userId, files.length);

        // Photos that failed every attempt have no image and no faces; drop them
        // now that the admin is uploading again.
        await Photo.deleteMany({ eventId, cloudinaryUrl: "upload_failed" });

        // The job runner detects faces, uploads them to storage and then asks for
        // matching. cloudinaryUrl stays null until it has done so.
        const photos = files.map(() => new Photo({
            cloudinaryUrl: null,
            publicId: null,
            eventId,
            detectedFaces: [],
            processed: false,
        }));
        photoIds = photos.map((photo) => photo._id);
        await Photo.insertMany(photos);
        await enqueuePhotos(files.map((file, i) => ({
            photoId: photoIds[i].toString(),
            tempPath: file.path,
            eventId,
        })));
        queued = true;

        return res.status(202).json({
            success: true,
            message: `${files.length} photo${files.length === 1 ? "" : "s"} uploaded. Face detection and matching are running in the background — guests will be emailed automatically when ready.`,
            uploadedCount: files.length,
            usage: {
                usedUploads: reserved.usedUploads,
                remainingUploads: reserved.remainingUploads,
            },
        });
    } catch (error) {
        if (error.statusCode) {
            return res.status(error.statusCode).json({ error: error.message });
        }
        console.error("Upload error:", error);
        return res.status(500).json({ error: "Photo upload failed. Please try again." });
    } finally {
        if (!queued) {
            removeFiles(files.map((file) => file.path));
            const undo = [
                photoIds.length && Photo.deleteMany({ _id: { $in: photoIds } }),
                reserved && releaseUploads(reserved.subscriptionId, files.length),
            ].filter(Boolean);
            await Promise.all(undo).catch((err) => console.error("[Upload] Undo failed:", err.message));
        }
    }
};

exports.startMatching = async (req, res) => {
    try {
        const eventId = String(req.body.eventId || "").trim();
        if (!eventId) {
            return res.status(400).json({ error: "eventId is required" });
        }

        const event = await getOwnedEventByCode(req.user.userId, eventId);
        if (!event) {
            return res.status(404).json({ error: "Event not found" });
        }

        const result = await triggerMatchingForEvent(eventId, {
            requireGuests: true,
        });

        // Emails that failed or have to wait are sent by the background run.
        if (result.retryAt) await requestMatching(eventId);
        if (result.skipped) {
            return res.status(409).json({
                error: "Matching is already running for this event.",
                ...result,
            });
        }

        res.json({
            success: true,
            message: result.matchCount
                ? `Matching complete. New matches: ${result.matchCount}.`
                : "Matching complete. Every match was already found.",
            ...result,
        });
    } catch (error) {
        console.error("Matching error:", error);
        if (error.statusCode) {
            return res.status(error.statusCode).json({ error: error.message });
        }
        return res.status(500).json({ error: "Matching failed. Please try again." });
    }
};

exports.getDownloadStats = async (req, res) => {
    try {
        const eventId = String(req.query.eventId || "").trim();
        if (!eventId) {
            return res.status(400).json({ error: "eventId is required" });
        }

        const event = await getOwnedEventByCode(req.user.userId, eventId);
        if (!event) {
            return res.status(404).json({ error: "Event not found" });
        }

        const now = new Date();
        // Use UTC throughout so the date boundaries and the ISO string in the
        // response are consistent regardless of the server's local timezone.
        const startOfDay = new Date(now);
        startOfDay.setUTCHours(0, 0, 0, 0);
        const endOfDay = new Date(startOfDay);
        endOfDay.setUTCDate(endOfDay.getUTCDate() + 1);
        const start7Days = new Date(startOfDay);
        start7Days.setUTCDate(startOfDay.getUTCDate() - 6);

        const todayDownloads = await DownloadLog.countDocuments({
            eventId,
            downloadedAt: { $gte: startOfDay, $lt: endOfDay },
        });

        const allTimeDownloads = await DownloadLog.countDocuments({ eventId });
        const totalPhotos = await Photo.countDocuments({ eventId });
        const downloadedPhotos = (
            await DownloadLog.distinct("photoId", { eventId })
        ).length;
        const uniqueGuestsDownloaded = (
            await DownloadLog.distinct("guestId", { eventId })
        ).length;

        const trendRows = await DownloadLog.aggregate([
            {
                $match: {
                    eventId,
                    downloadedAt: { $gte: start7Days, $lt: endOfDay },
                },
            },
            {
                $group: {
                    _id: {
                        $dateToString: { format: "%Y-%m-%d", date: "$downloadedAt", timezone: "UTC" },
                    },
                    count: { $sum: 1 },
                },
            },
            { $sort: { _id: 1 } },
        ]);

        const trendMap = new Map(trendRows.map((row) => [row._id, row.count]));
        const last7Days = [];
        for (let i = 0; i < 7; i++) {
            const d = new Date(start7Days);
            d.setUTCDate(start7Days.getUTCDate() + i);
            const key = d.toISOString().slice(0, 10);
            last7Days.push({ date: key, count: trendMap.get(key) || 0 });
        }

        return res.json({
            success: true,
            eventId,
            todayDownloads,
            allTimeDownloads,
            totalPhotos,
            downloadedPhotos,
            notDownloadedPhotos: Math.max(0, totalPhotos - downloadedPhotos),
            uniqueGuestsDownloaded,
            downloadCoveragePercent: totalPhotos
                ? Math.round((downloadedPhotos / totalPhotos) * 100)
                : 0,
            last7Days,
            date: startOfDay.toISOString().slice(0, 10),
        });
    } catch (error) {
        console.error("Download stats error:", error);
        return res.status(500).json({ error: "Failed to load download statistics." });
    }
};

exports.getDashboardStats = async (req, res) => {
    try {
        const events = await getOwnedEvents(req.user.userId).sort({ createdAt: -1 }).lean();
        const eventCodes = events.map((event) => event.code);
        const totalEvents = events.length;
        const totalGuests = eventCodes.length
            ? await Guest.countDocuments({ eventId: { $in: eventCodes } })
            : 0;
        const totalPhotos = eventCodes.length
            ? await Photo.countDocuments({ eventId: { $in: eventCodes } })
            : 0;

        let totalMatches = 0;
        if (eventCodes.length) {
            const photoIds = await Photo.distinct("_id", { eventId: { $in: eventCodes } });
            if (photoIds.length) {
                totalMatches = await Match.countDocuments({ photoId: { $in: photoIds } });
            }
        }

        const recentEvents = events.slice(0, 5);

        res.json({
            success: true,
            totalEvents,
            totalGuests,
            totalPhotos,
            totalMatches,
            recentEvents,
        });
    } catch (error) {
        console.error("Dashboard stats error:", error);
        res.status(500).json({ error: "Failed to load dashboard statistics." });
    }
};

exports.getEvents = async (req, res) => {
    try {
        const events = await getOwnedEvents(req.user.userId).sort({ createdAt: -1 }).lean();
        const codes = events.map((event) => event.code);

        // Counted inside the index. Joining whole documents instead would read
        // every face descriptor of every photo.
        const countByEvent = async (Model) => {
            const rows = await Model.aggregate([
                { $match: { eventId: { $in: codes } } },
                { $group: { _id: "$eventId", count: { $sum: 1 } } },
            ]);
            return new Map(rows.map((row) => [row._id, row.count]));
        };
        const [guestCounts, photoCounts] = await Promise.all([countByEvent(Guest), countByEvent(Photo)]);
        for (const event of events) {
            event.guestCount = guestCounts.get(event.code) || 0;
            event.photoCount = photoCounts.get(event.code) || 0;
        }

        res.json({ success: true, events });
    } catch (error) {
        console.error("Get events error:", error);
        res.status(500).json({ error: "Failed to load events." });
    }
};

exports.createEvent = async (req, res) => {
    try {
        const name = String(req.body.name || "").trim();
        const code = String(req.body.code || "").trim();
        if (!name || !code) {
            return res.status(400).json({ error: "Name and code are required" });
        }
        if (name.length > 100 || code.length > 64) {
            return res.status(400).json({ error: "Use at most 100 characters for the name and 64 for the code" });
        }
        // The name is emailed to guests, and anyone can create an event.
        if (/:\/\/|www\./i.test(name)) {
            return res.status(400).json({ error: "The event name cannot contain a link" });
        }

        const existingEvent = await Event.findOne({ code });
        if (existingEvent) {
            return res.status(400).json({ error: "Event code already exists" });
        }

        const event = await Event.create({ name, code, ownerId: req.user.userId });
        res.status(201).json({ success: true, event });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(400).json({ error: "Event code already exists" });
        }
        console.error("Create event error:", error);
        res.status(500).json({ error: "Failed to create event." });
    }
};

exports.getEventById = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) {
            return res.status(404).json({ error: "Event not found" });
        }
        const event = await getOwnedEventById(req.user.userId, id).lean();
        if (!event) {
            return res.status(404).json({ error: "Event not found" });
        }

        const guests = await Guest.find({ eventId: event.code })
            .select("-faceDescriptor -selfiePublicId -registrationId")
            .lean();
        const photoCount = await Photo.countDocuments({ eventId: event.code });
        const guestIds = guests.map((g) => g._id);
        const matchCount = await Match.countDocuments({ guestId: { $in: guestIds } });

        // Photos still waiting to be picked up by the worker (cloudinaryUrl: null).
        const pendingProcessing = await Photo.countDocuments({
            eventId: event.code,
            cloudinaryUrl: null,
        });

        // Jobs actively being processed right now (status = "processing").
        // Helps distinguish "queued but not started" from "worker is on it".
        const activeJobs = await Job.countDocuments({
            "payload.eventId": event.code,
            status: "processing",
        });

        // Photos that exhausted all 3 job attempts without succeeding.
        // These have no face data and will never produce matches — the admin
        // should re-upload them.
        const failedPhotos = await Photo.countDocuments({
            eventId: event.code,
            cloudinaryUrl: "upload_failed",
        });

        res.json({
            success: true,
            event: {
                ...event,
                guests: guests.map((g) => ({ ...g, selfieUrl: viewUrl(g.selfieUrl) })),
                photoCount,
                matchCount,
                pendingProcessing,
                activeJobs,
                failedPhotos,
            },
        });
    } catch (error) {
        console.error("Get event by id error:", error);
        res.status(500).json({ error: "Failed to load event details." });
    }
};
