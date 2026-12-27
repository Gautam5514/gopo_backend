const mongoose = require("mongoose");

// One active code per key: an email address for signing in, or `reset:<address>`
// for a forgotten password. Only an HMAC of the code is stored.
const loginCodeSchema = new mongoose.Schema({
  email:    { type: String, required: true, unique: true },
  codeHash: { type: String, required: true },
  attempts: { type: Number, default: 0 },
  sentAt:   { type: Date, required: true },
  expireAt: { type: Date, required: true },
});

loginCodeSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("LoginCode", loginCodeSchema);
