const mongoose = require("mongoose");

const eventSchema = new mongoose.Schema({
  name: String,
  code: {
    type: String,
    unique: true,   // prevents duplicate event codes; query O(1) instead of O(n)
    index: true,
  },
  ownerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

// An admin's events, newest first. Also serves lookups by ownerId alone.
eventSchema.index({ ownerId: 1, createdAt: -1 });

module.exports = mongoose.model("Event", eventSchema);
