const mongoose = require("mongoose");

const matchSchema = new mongoose.Schema({
    photoId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Photo",
    },
    guestId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Guest",
    },
    confidence: Number,
    // null until the guest has been emailed about it. Matches older than this field lack it.
    notifiedAt: Date,
    createdAt: {
        type: Date,
        default: Date.now,
    },
});

// Gallery page loads: "all matches for this guest, newest first". Most-used read
// path in the whole app. Also serves lookups by guestId alone.
matchSchema.index({ guestId: 1, createdAt: -1 });

// Compound unique index prevents the matching pipeline from creating duplicate
// (photo, guest) pairs if runMatchingForEvent is called more than once.
matchSchema.index({ photoId: 1, guestId: 1 }, { unique: true });

module.exports = mongoose.model("Match", matchSchema);
