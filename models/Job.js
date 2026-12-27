const mongoose = require("mongoose");

const jobSchema = new mongoose.Schema(
    {
        type: {
            type: String,
            enum: ["face_detection", "guest_selfie"],
            required: true,
        },
        status: {
            type: String,
            enum: ["pending", "processing", "done", "failed"],
            default: "pending",
        },
        payload: {
            type: mongoose.Schema.Types.Mixed,
            required: true,
        },
        error: String,
        attempts: { type: Number, default: 0 },
        crashes: { type: Number, default: 0 }, // times the face worker died while on this job
        processingStartedAt: Date, // set when claimed; used to detect stale jobs after a crash
        nextRetryAt: Date,         // set on failure; null/absent means "ready now"
    },
    { timestamps: true }
);

// Poll queries: retries that are due, then the oldest new job. Jobs still backing
// off are never read, so polling stays cheap during a long outage.
jobSchema.index({ type: 1, status: 1, nextRetryAt: 1, createdAt: 1 });
// Finding stale jobs after a crash
jobSchema.index({ status: 1, processingStartedAt: 1 });
// Count remaining jobs per event after each job completes
jobSchema.index({ "payload.eventId": 1, status: 1 });

module.exports = mongoose.model("Job", jobSchema);
