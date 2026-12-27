const { sendContactNotification, sendContactConfirmation } = require("../services/emailService");

const REQUIRED = ["name", "email", "message"];

const isValidEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || "").trim());

async function submitContact(req, res) {
  const { name, email, phone, eventType, expectedGuests, message } = req.body || {};

  // Basic validation
  for (const field of REQUIRED) {
    if (!req.body?.[field] || !String(req.body[field]).trim()) {
      return res.status(400).json({ error: `${field} is required.` });
    }
  }
  if (!isValidEmail(email)) {
    return res.status(400).json({ error: "Please provide a valid email address." });
  }
  if (String(message).length > 5000 || String(name).length > 200) {
    return res.status(400).json({ error: "Your message is too long." });
  }
  if (String(message).trim().length < 10) {
    return res.status(400).json({ error: "Message must be at least 10 characters." });
  }

  const data = {
    name: String(name).trim(),
    email: String(email).trim().toLowerCase(),
    phone: String(phone || "").trim(),
    eventType: String(eventType || "").trim(),
    expectedGuests: String(expectedGuests || "").trim(),
    message: String(message).trim(),
  };

  const [notification, confirmation] = await Promise.allSettled([
    sendContactNotification(data),
    sendContactConfirmation(data),
  ]);
  if (confirmation.status === "rejected") {
    console.error("Contact confirmation email failed:", confirmation.reason?.message);
  }
  if (notification.status === "rejected") {
    // Nobody would ever see this enquiry, so do not claim it was received.
    console.error("Contact notification email failed:", notification.reason?.message);
    return res.status(502).json({ error: "We could not send your enquiry right now. Please try again shortly." });
  }

  return res.status(200).json({ ok: true, message: "Your enquiry has been received. We'll be in touch soon." });
}

module.exports = { submitContact };
