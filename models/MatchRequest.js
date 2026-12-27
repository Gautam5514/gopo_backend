const mongoose = require("mongoose");

// "This event needs matching." One document per event, so a thousand guests
// registering together collapse into a few matching runs instead of a thousand.
const matchRequestSchema = new mongoose.Schema({
  eventId:          { type: String, required: true, unique: true },
  version:          { type: Number, default: 0 }, // bumped per request; detects requests made mid-run
  firstRequestedAt: { type: Date, required: true },
  lastRequestedAt:  { type: Date, required: true },
  nextAttemptAt:    { type: Date, required: true },
});

module.exports = mongoose.model("MatchRequest", matchRequestSchema);
