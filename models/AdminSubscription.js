const mongoose = require("mongoose");

const adminSubscriptionSchema = new mongoose.Schema(
  {
    adminId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    planId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SubscriptionPlan",
      required: true,
    },
    paymentGateway: {
      type: String,
      enum: ["razorpay"],
      default: "razorpay",
    },
    razorpayOrderId: {
      type: String,
      default: null,
      trim: true,
    },
    razorpayPaymentId: {
      type: String,
      default: null,
      trim: true,
    },
    razorpaySubscriptionId: {
      type: String,
      default: null,
      trim: true,
    },
    status: {
      type: String,
      enum: ["pending", "active", "expired", "cancelled", "failed", "replaced"],
      default: "pending",
      index: true,
    },
    currentPeriodStart: {
      type: Date,
      default: null,
    },
    currentPeriodEnd: {
      type: Date,
      default: null,
    },
    cancelAtPeriodEnd: {
      type: Boolean,
      default: false,
    },
    uploadLimit: {
      type: Number,
      required: true,
      min: 0,
    },
  },
  { timestamps: true }
);

// Current plan lookup: an admin's latest active or pending subscription. Also
// serves lookups by adminId alone.
adminSubscriptionSchema.index({ adminId: 1, status: 1, createdAt: -1 });

module.exports = mongoose.model("AdminSubscription", adminSubscriptionSchema);
