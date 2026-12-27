const { validateEmailConfiguration } = require("../services/emailService");
const r2 = require("../services/r2Service");

/** Stop on settings that make the server unsafe; warn about those that break a feature. */
const checkConfig = () => {
  const missing = [...["MONGO_URI", "AUTH_SECRET"].filter((key) => !process.env[key]?.trim()), ...r2.missingSettings()];
  if (missing.length) {
    console.error(`❌ Missing required setting(s): ${missing.join(", ")}`);
    process.exit(1);
  }

  const warnings = [];
  if (process.env.AUTH_SECRET.length < 32) warnings.push("AUTH_SECRET is short; use at least 32 random characters.");
  if (!process.env.RAZORPAY_WEBHOOK_SECRET?.trim()) {
    warnings.push("RAZORPAY_WEBHOOK_SECRET is empty: if a customer closes the page after paying, their plan is not activated.");
  }
  if (process.env.NODE_ENV === "production") {
    if (/localhost|127\.0\.0\.1/.test(process.env.FRONTEND_URL || "localhost")) {
      warnings.push("FRONTEND_URL points to localhost: links in emails will not work for guests.");
    }
    if ((process.env.RAZORPAY_KEY_ID || "").startsWith("rzp_test")) warnings.push("Razorpay is using TEST keys.");
  }
  const email = validateEmailConfiguration();
  if (email.ok) console.log(`📧 Email sender configured: ${email.from}`);
  else warnings.push(`Email: ${email.message}`);

  for (const warning of warnings) console.warn(`⚠️  ${warning}`);
};

module.exports = { checkConfig };
