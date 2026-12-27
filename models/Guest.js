const mongoose = require("mongoose");

const guestSchema = new mongoose.Schema({
  name: String,
  email: String,
  selfieUrl: String,
  selfiePublicId: String,
  faceDescriptor: [Number],
  faceModel: String, // which model produced faceDescriptor (see faceService.FACE_MODEL)

  // Selfies are processed in the background. registrationId identifies the
  // latest submission: the guest's device polls it, and a job for an older
  // submission sees that it no longer matches and stops.
  selfieStatus: {
    type: String,
    enum: ["processing", "ready", "no_face", "failed"],
  },
  selfieReason: String, // why the selfie was refused (see utils/selfieAdvice.js)
  registrationId: String,
  photosEmailedAt: Date, // last "your photos are ready" email
  eventId: String,

  // GDPR / DPDP compliance — biometric consent audit trail.
  // consentGivenAt: exact server-side timestamp when the guest accepted the
  //   privacy disclosure. Server time is used (not client-supplied) so it is
  //   tamper-resistant and valid as an audit record.
  // consentVersion: version string of the privacy notice the guest accepted.
  //   Increment (v2, v3…) whenever the privacy policy text changes so you can
  //   tell exactly which disclosure each guest agreed to.
  consentGivenAt: {
    type: Date,
    default: null,
  },
  consentVersion: {
    type: String,
    default: null,
  },

  createdAt: {
    type: Date,
    default: Date.now,
  },
});

// Unique compound index: one registration per (email, event) pair.
// Prevents duplicate face descriptors that would corrupt matching results.
// The controller uses findOneAndUpdate + upsert so re-registrations update
// the existing record instead of hitting E11000.
guestSchema.index({ email: 1, eventId: 1 }, { unique: true });
guestSchema.index({ eventId: 1 });
guestSchema.index({ registrationId: 1 }, { sparse: true });

module.exports = mongoose.model("Guest", guestSchema);
