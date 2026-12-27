const mongoose = require("mongoose");
const SubscriptionPlan = require("../models/SubscriptionPlan");
const AdminSubscription = require("../models/AdminSubscription");
const AdminUploadUsage = require("../models/AdminUploadUsage");
const Payment = require("../models/Payment");

const DEFAULT_PLANS = [
  {
    code: "basic",
    name: "Starter",
    amount: 99900,        // ₹999/month — minimum viable margin
    currency: "INR",
    billingCycle: "monthly",
    uploadLimit: 1500,
  },
  {
    code: "pro",
    name: "Pro",
    amount: 299900,       // ₹2,999/month
    currency: "INR",
    billingCycle: "monthly",
    uploadLimit: 6000,
  },
  {
    code: "premium",
    name: "Studio",
    amount: 799900,       // ₹7,999/month
    currency: "INR",
    billingCycle: "monthly",
    uploadLimit: 20000,
  },
];

const addBillingPeriod = (startDate, billingCycle) => {
  const endDate = new Date(startDate);
  if (billingCycle === "yearly") {
    endDate.setFullYear(endDate.getFullYear() + 1);
    return endDate;
  }

  endDate.setMonth(endDate.getMonth() + 1);
  return endDate;
};

const syncDefaultPlans = async () => {
  await Promise.all(
    DEFAULT_PLANS.map((plan) =>
      SubscriptionPlan.findOneAndUpdate(
        { code: plan.code },
        { $set: plan, $setOnInsert: { isActive: true } },
        { upsert: true, returnDocument: "after" }
      )
    )
  );
};

const getActivePlans = async () => {
  await syncDefaultPlans();
  return SubscriptionPlan.find({ isActive: true }).sort({ amount: 1 }).lean();
};

const getPlanByCode = async (code) => {
  await syncDefaultPlans();
  return SubscriptionPlan.findOne({ code: String(code || "").trim().toLowerCase(), isActive: true });
};

const expireSubscriptionIfNeeded = async (subscription) => {
  if (!subscription) return null;
  if (subscription.status !== "active") return subscription;

  if (subscription.currentPeriodEnd && subscription.currentPeriodEnd <= new Date()) {
    subscription.status = "expired";
    await subscription.save();
  }

  return subscription;
};

const getCurrentSubscription = async (adminId) => {
  let subscription = await AdminSubscription.findOne({
    adminId,
    status: { $in: ["active", "pending"] },
  })
    .populate("planId")
    .sort({ createdAt: -1 });

  subscription = await expireSubscriptionIfNeeded(subscription);
  if (!subscription || subscription.status !== "active") return null;

  const usage = await upsert(() =>
    AdminUploadUsage.findOneAndUpdate(
      { subscriptionId: subscription._id },
      { $setOnInsert: { adminId, usedUploads: 0, resetDate: subscription.currentPeriodEnd || null } },
      { upsert: true, returnDocument: "after" }
    )
  );

  return { subscription, usage };
};

const paymentRequired = (message) => Object.assign(new Error(message), { statusCode: 402 });

/**
 * Take `count` uploads from the current plan, or throw 402. The check and the
 * increment are one database operation, so parallel batches cannot exceed it.
 */
const reserveUploads = async (adminId, count) => {
  const current = await getCurrentSubscription(adminId);
  if (!current) throw paymentRequired("Active plan required before uploading photos.");

  const { subscription } = current;
  const usage = await AdminUploadUsage.findOneAndUpdate(
    { subscriptionId: subscription._id, usedUploads: { $lte: subscription.uploadLimit - count } },
    { $inc: { usedUploads: count } },
    { returnDocument: "after" }
  );
  if (!usage) {
    const { usedUploads } = await AdminUploadUsage.findOne({ subscriptionId: subscription._id });
    throw paymentRequired(
      `Upload limit exceeded. Remaining uploads: ${Math.max(0, subscription.uploadLimit - usedUploads)}.`
    );
  }
  return {
    subscriptionId: subscription._id,
    usedUploads: usage.usedUploads,
    remainingUploads: subscription.uploadLimit - usage.usedUploads,
  };
};

/** Give back a reservation whose photos could not be stored. */
const releaseUploads = (subscriptionId, count) =>
  AdminUploadUsage.updateOne({ subscriptionId }, { $inc: { usedUploads: -count } });

// Two parallel upserts of the same document: one loses with E11000, and then
// finds the document in place.
const upsert = (operation) =>
  operation().catch((error) => {
    if (error.code === 11000) return operation();
    throw error;
  });

/**
 * Activate the plan bought with an order. The browser and Razorpay's webhook
 * both report the same payment, possibly together or more than once, so this
 * must have its effect exactly once: the order is tied to one subscription id
 * first, and every later step can be repeated safely.
 */
const activatePlanForPayment = async ({ adminId, plan, orderId, paymentId, signature, rawWebhookData = null }) => {
  await Payment.updateOne(
    { orderId, subscriptionId: null },
    { $set: { subscriptionId: new mongoose.Types.ObjectId() } }
  );
  const payment = await Payment.findOne({ orderId }).lean();
  const _id = payment.subscriptionId;

  if (payment.status === "paid") {
    const existing = await AdminSubscription.findById(_id).populate("planId");
    if (existing) return existing;
  }

  const now = new Date();
  const currentPeriodEnd = addBillingPeriod(now, plan.billingCycle);

  const subscription = await upsert(() =>
    AdminSubscription.findOneAndUpdate(
      { _id },
      {
        $setOnInsert: {
          adminId,
          planId: plan._id,
          razorpayOrderId: orderId,
          razorpayPaymentId: paymentId,
          status: "active",
          currentPeriodStart: now,
          currentPeriodEnd,
          uploadLimit: plan.uploadLimit,
        },
      },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
    )
  );

  await upsert(() =>
    AdminUploadUsage.updateOne(
      { subscriptionId: _id },
      { $setOnInsert: { adminId, usedUploads: 0, resetDate: subscription.currentPeriodEnd } },
      { upsert: true }
    )
  );

  await AdminSubscription.updateMany(
    { adminId, _id: { $ne: _id }, status: { $in: ["active", "pending"] }, createdAt: { $lte: subscription.createdAt } },
    { $set: { status: "replaced", currentPeriodEnd: now } }
  );

  await Payment.updateOne(
    { orderId },
    {
      $set: {
        paymentId,
        status: "paid",
        ...(signature ? { signature } : {}),
        ...(rawWebhookData ? { rawWebhookData } : {}),
      },
    }
  );

  return subscription.populate("planId");
};

module.exports = {
  DEFAULT_PLANS,
  syncDefaultPlans,
  getActivePlans,
  getPlanByCode,
  getCurrentSubscription,
  reserveUploads,
  releaseUploads,
  activatePlanForPayment,
};
