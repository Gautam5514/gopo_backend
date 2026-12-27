const mongoose = require("mongoose");

const downloadLogSchema = new mongoose.Schema({
  eventId: {
    type: String,
  },
  photoId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Photo",
    index: true,
  },
  guestId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Guest",
    index: true,
  },
  downloadedAt: {
    type: Date,
    default: Date.now,
    index: true,
  },
});

// Download stats per event: today's count and the 7-day trend. Also serves
// lookups by eventId alone.
downloadLogSchema.index({ eventId: 1, downloadedAt: 1 });
// Distinct photos downloaded, and distinct guests who downloaded, per event.
downloadLogSchema.index({ eventId: 1, photoId: 1 });
downloadLogSchema.index({ eventId: 1, guestId: 1 });

module.exports = mongoose.model("DownloadLog", downloadLogSchema);
