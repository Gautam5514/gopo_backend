const { Resend } = require("resend");
const { createEmailQueue } = require("./emailQueue");
const { imageUrl } = require("./emailImages");
const { selfieAdvice } = require("../utils/selfieAdvice");

const resend   = new Resend(process.env.RESEND_API_KEY);
const enqueueEmail = createEmailQueue(resend);
const APP_NAME = "FaceDeliver";
const COMPANY_URL      = "https://facedeliver.shop";
// The same setting cleanupService deletes by.
const RETENTION_DAYS   = Number(process.env.IMAGE_RETENTION_DAYS || 30);

const blockedSenderDomains = new Set([
  "gmail.com", "yahoo.com", "outlook.com", "hotmail.com", "icloud.com",
]);

const getEnvValue = (key) => String(process.env[key] || "").trim();

const formatFromEmail = (emailAddress) => {
  const fromName = getEnvValue("RESEND_FROM_NAME");
  return fromName ? `${fromName} <${emailAddress}>` : emailAddress;
};

const buildAppUrl = (path = "") => {
  const base = getEnvValue("FRONTEND_URL") || "http://localhost:3000";
  return `${base}${path}`;
};

const buildGuestLoginUrl = (email) => {
  const params = new URLSearchParams({ email: String(email || "").trim() });
  return buildAppUrl(`/login?${params.toString()}`);
};

const getConfiguredFromEmail = () => {
  const from = getEnvValue("RESEND_FROM_EMAIL");
  if (!from) throw new Error("Missing RESEND_FROM_EMAIL in backend .env");

  const match = from.match(/<([^>]+)>$/);
  const emailAddress = (match ? match[1] : from).trim().toLowerCase();
  const domain = emailAddress.split("@")[1];
  if (!domain) throw new Error("RESEND_FROM_EMAIL must be a valid email address");

  if (blockedSenderDomains.has(domain)) {
    throw new Error(
      `RESEND_FROM_EMAIL uses ${domain}, which Resend will reject unless you verify that domain.`
    );
  }
  return formatFromEmail(emailAddress);
};

const validateEmailConfiguration = () => {
  if (!getEnvValue("RESEND_API_KEY")) {
    return { ok: false, message: "Missing RESEND_API_KEY in backend .env" };
  }
  try {
    const from = getConfiguredFromEmail();
    return { ok: true, from, frontendUrl: getEnvValue("FRONTEND_URL") || "http://localhost:3000" };
  } catch (error) {
    return { ok: false, message: error.message };
  }
};

const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

async function sendEmail({ to, subject, html, text, replyTo, priority }) {
  const config = validateEmailConfiguration();
  if (!config.ok) throw new Error(config.message);

  const payload = {
    from: getConfiguredFromEmail(),
    to,
    subject,
    html,
    text,
  };
  if (replyTo) payload.replyTo = replyTo;

  return enqueueEmail(payload, priority);
}

// ─── Layout ───────────────────────────────────────────────────────────────────
// Every email is one coloured block (logo, headline, smiley) with a few words and
// at most one button under it. Email apps need tables and inline styles, and run
// no scripts. The smileys blink where GIFs play and simply smile where they do not.

const NAVY  = "#12295c";
const AMBER = "#ffb900";
const SKY   = "#93d3ff";
const PINK  = "#ffb8ab";
const FONT  = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

const table = (attributes, rows) =>
  `<table role="presentation" cellpadding="0" cellspacing="0" border="0" ${attributes}>${rows}</table>`;

// The text an inbox shows after the subject, padded so that nothing else follows it.
const preheader = (text) =>
  `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;">${esc(text)}${"&#847;&zwnj;&nbsp;".repeat(60)}</div>`;

const picture = (src, height, alt = "", width = 390) =>
  `<img src="${esc(src)}" width="${width}" height="${height}" alt="${esc(alt)}" style="display:block;width:100%;max-width:${width}px;height:auto;margin:0 auto;border:0;color:${NAVY};font-size:15px;">`;

const smiley = (file, height) => picture(imageUrl(file), height);

const text = (html) =>
  `<p style="margin:0 0 20px;font-size:17px;line-height:1.5;color:#33333b;">${html}</p>`;

const note = (html) =>
  `<p style="margin:0 0 20px;font-size:14px;line-height:1.5;color:#5b5b64;">${html}</p>`;

const strong = (value) => `<strong style="color:${NAVY};">${esc(value)}</strong>`;

const button = (url, label) =>
  table(`width="100%" style="margin:0 0 20px;"`, `<tr><td align="center" bgcolor="${NAVY}" style="border-radius:28px;">
    <a href="${esc(url)}" target="_blank" style="display:block;padding:17px 20px;font-size:17px;line-height:22px;font-weight:700;color:#ffffff;text-decoration:none;">${esc(label)}</a>
  </td></tr>`);

/** `art` and `body` are HTML; everything else is plain text. */
const layout = ({ color, preview, headline, art, body }) => `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light only">
  <meta name="supported-color-schemes" content="light only">
  <title>${APP_NAME}</title>
</head>
<body style="margin:0;padding:0;background-color:#ffffff;-webkit-text-size-adjust:100%;">
${preheader(preview)}
${table(`width="100%" style="font-family:${FONT};"`, `<tr><td align="center">
${table(`width="100%" style="max-width:600px;"`, `
<tr><td align="center" bgcolor="${color}" style="background-color:${color};background-image:linear-gradient(${color},${color});padding-top:24px;">
  ${table(`style="margin:0 auto;"`, `<tr>
    <td bgcolor="#ffffff" style="border-radius:18px 0 0 18px;padding:6px 7px 6px 11px;"><img src="${esc(imageUrl("logo.png"))}" width="22" height="24" alt="" style="display:block;border:0;"></td>
    <td bgcolor="#ffffff" style="border-radius:0 18px 18px 0;padding:6px 15px 6px 0;font-size:15px;line-height:24px;font-weight:700;color:${NAVY};">${APP_NAME}</td>
  </tr>`)}
  <h1 style="margin:0;padding:20px 14px 18px;font-size:38px;line-height:1.08;font-weight:800;letter-spacing:-1px;color:${NAVY};">${headline.map(esc).join("<br>")}</h1>
  ${art}
</td></tr>
<tr><td align="center" style="padding:28px 24px 8px;">
  ${table(`width="100%" style="max-width:430px;"`, `<tr><td align="center" style="text-align:center;">
    ${body}
  </td></tr>`)}
</td></tr>
<tr><td align="center" style="padding:4px 24px 28px;font-size:13px;line-height:20px;color:#5b5b64;">
  ${APP_NAME} by Hellobj Technologies<br>
  <a href="${COMPANY_URL}" style="color:#5b5b64;">facedeliver.shop</a> &nbsp; <a href="${COMPANY_URL}/privacy" style="color:#5b5b64;">Privacy</a>
</td></tr>`)}
</td></tr>`)}
</body>
</html>`;

const plain = (...paragraphs) => [...paragraphs, `${APP_NAME}\n${COMPANY_URL}`].join("\n\n");

/** "Kevin, your …" or, without a usable name, "Your …". Names are typed by anyone, so no links. */
const firstName = (name) => {
  const first = String(name || "").trim().split(/\s+/)[0];
  return first.length <= 20 && !/[.:/@\\]/.test(first) ? first : "";
};
const greet = (name, sentence) => {
  const first = firstName(name);
  return first ? `${first}, ${sentence}` : sentence[0].toUpperCase() + sentence.slice(1);
};

// ─── Guests ───────────────────────────────────────────────────────────────────

async function sendGuestOnboardingEmail(to, guestName, eventCode, eventName) {
  const event = eventName || eventCode || "your event";
  const url = buildGuestLoginUrl(to);
  const preview = "Go have fun. We'll find your photos.";
  const privacy = `Your selfie is only used to find your photos. It is deleted after ${RETENTION_DAYS} days.`;

  return sendEmail({
    to,
    subject: `You're in! ${event}`,
    html: layout({
      color: SKY, preview,
      headline: ["You're in.", "Go have fun!"],
      art: smiley("registered.png", 238),
      body: [
        text(`${esc(greet(guestName, "forget the camera at"))} ${strong(event)}. Laugh, dance, eat. We'll find you in the photos and email them here.`),
        button(url, "Open my gallery"),
        note(privacy),
      ].join(""),
    }),
    text: plain(
      `${greet(guestName, "you're in!")} Forget the camera at ${event}. Laugh, dance, eat. We'll find you in the photos and email them here.`,
      `Open my gallery: ${url}`,
      privacy
    ),
  });
}

/** `picture` shows the guest's own photos (see emailPicture.js); without it the smiley stands in. */
async function sendPhotoReadyEmail(to, guestName, loginUrl, { eventName, matchCount, picture: photos } = {}) {
  const event = eventName || "your event";
  const count = Number(matchCount) || 1;
  const howMany = count === 1 ? "1 photo" : `${count} photos`;
  const label = count === 1 ? "See my photo" : `See all ${count} photos`;
  const keep = `Sign in with this email address. Photos are deleted after ${RETENTION_DAYS} days, so save your favourites.`;

  return sendEmail({
    to,
    subject: `Found you! ${howMany} from ${event}`,
    html: layout({
      color: AMBER,
      preview: greet(guestName, "you looked great. Take a peek."),
      headline: count === 1 ? ["Found you!"] : ["Found you!", `${count} times.`],
      art: photos
        ? picture(photos, 366, `You at ${event}`)
        : smiley("found.gif", 236),
      body: [
        text(`${esc(greet(guestName, "you looked great at"))} ${strong(event)}. ${photos ? "Here's a little peek." : "Come and see."}`),
        button(loginUrl, label),
        note(keep),
      ].join(""),
    }),
    text: plain(`${greet(guestName, "you looked great!")} We found ${howMany} of you from ${event}.`, `${label}: ${loginUrl}`, keep),
  });
}

const OUR_FAULT = [selfieAdvice("technical"), selfieAdvice("unreadable")];

/** `advice` is the sentence the registration page shows too (see utils/selfieAdvice.js). */
async function sendSelfieProblemEmail(to, guestName, eventCode, eventName, advice) {
  const event = eventName || eventCode;
  const url = buildAppUrl(`/register?${new URLSearchParams({ eventId: eventCode })}`);
  const tip = (file, label, color = "#5b5b64") =>
    `<td width="33%" align="center" valign="top" style="font-size:14px;line-height:19px;color:${color};">
      <img src="${esc(imageUrl(file))}" width="80" height="80" alt="" style="display:block;margin:0 auto 8px;border:0;">${label}</td>`;

  return sendEmail({
    to,
    subject: `Please retake your selfie for ${event}`,
    html: layout({
      color: PINK,
      preview: advice,
      headline: OUR_FAULT.includes(advice) ? ["Oops, one more", "selfie please!"] : ["Oops, we missed", "your face!"],
      art: smiley("selfie.gif", 212),
      body: [
        text(`${esc(advice)} Then we'll look for your ${strong(event)} photos.`),
        table(`width="100%" style="margin:0 0 24px;"`, `<tr>${[
          tip("tip-good.png", "<strong>Just like this</strong>", NAVY),
          tip("tip-sunglasses.png", "No sunglasses"),
          tip("tip-dark.png", "Not in the dark"),
        ].join("")}</tr>`),
        button(url, "Take a new selfie"),
      ].join(""),
    }),
    text: plain(`${greet(guestName, "we could not use the selfie you sent for")} ${event}. ${advice}`, `Take a new selfie: ${url}`),
  });
}

// ─── Codes ────────────────────────────────────────────────────────────────────

// Email apps cannot copy text from a button, so it opens a page of ours that can.
// The code sits after the #, which browsers do not send to any server.
const copyUrl = (code) => buildAppUrl(`/copy-code#${code}`);

// The top edge of the board, with the smiley's hands on it, belongs to the image.
// The margins are the image's own, in percent, so the two stay aligned at any width.
const codeBoard = (file, code) => `${smiley(file, 182)}
  ${table(`width="100%" style="max-width:390px;margin:0 auto;"`, `<tr>
    <td width="6.154%" style="font-size:0;">&nbsp;</td>
    <td align="center" bgcolor="${NAVY}" style="background-color:${NAVY};border-radius:0 0 20px 20px;padding:12px 0 26px 8px;font-size:48px;line-height:58px;font-weight:800;letter-spacing:8px;color:#ffffff;white-space:nowrap;">${code}</td>
    <td width="6.154%" style="font-size:0;">&nbsp;</td>
  </tr><tr><td colspan="3" height="30" style="font-size:0;line-height:30px;">&nbsp;</td></tr>`)}`;

const sendCode = (to, code, { name, color, headline, file, line, otherwise }) => {
  const once = "It works once, for 10 minutes.";
  const ignore = `Didn't ask for it? Ignore this email. ${otherwise}`;
  return sendEmail({
    to,
    subject: `${code} is your ${APP_NAME} ${name} code`,
    html: layout({
      color,
      preview: once,
      headline: [headline],
      art: codeBoard(file, code),
      body: [text(line), button(copyUrl(code), "Copy code"), note(`${once} ${ignore}`)].join(""),
    }),
    text: plain(`Your ${APP_NAME} ${name} code is ${code}. ${once}`, ignore),
    priority: "high",
  });
};

async function sendLoginCodeEmail(to, code) {
  return sendCode(to, code, {
    name: "sign-in", color: AMBER, file: "code-sign-in.gif",
    headline: "Hey, it's you!",
    line: "Here's your code to open your photos.",
    otherwise: "Nobody can sign in without the code.",
  });
}

async function sendSignupCodeEmail(to, code) {
  return sendCode(to, code, {
    name: "sign-up", color: SKY, file: "code-sign-up.gif",
    headline: "Nice to meet you!",
    line: "Enter this code and your account is ready.",
    otherwise: "No account is created without the code.",
  });
}

async function sendPasswordResetEmail(to, code) {
  return sendCode(to, code, {
    name: "password reset", color: PINK, file: "code-reset.gif",
    headline: "Forgot it? Happens.",
    line: "Enter this code and pick a new password.",
    otherwise: "Your password stays the same.",
  });
}

async function sendPasswordChangedEmail(to, name) {
  const url = buildAppUrl("/forgot-password");
  const changed = greet(name, "your password was just changed and your other devices were signed out.");

  return sendEmail({
    to,
    subject: `Your ${APP_NAME} password was changed`,
    html: layout({
      color: AMBER,
      preview: "If this wasn't you, reset it now.",
      headline: ["New password.", "All set."],
      art: smiley("password.png", 206),
      body: [
        text(esc(changed)),
        text(`${strong("Wasn't you?")} Reset it now.`),
        button(url, "Reset my password"),
      ].join(""),
    }),
    text: plain(changed, `Wasn't you? Reset it now: ${url}`),
    priority: "high",
  });
}

// ─── Contact form ─────────────────────────────────────────────────────────────

/** To us, about a new enquiry. */
async function sendContactNotification({ name, email, phone, eventType, expectedGuests, message }) {
  const to = process.env.CONTACT_NOTIFICATION_EMAIL || process.env.RESEND_FROM_EMAIL;
  if (!to) return;

  const details = [
    ["Name", name], ["Event", eventType], ["Guests", expectedGuests],
    ["Email", email], ["Phone", phone], ["Message", message],
  ].filter(([, value]) => value);
  const cell = "padding:12px 0;border-bottom:1px solid #e4e4e7;font-size:16px;line-height:1.5;text-align:left;vertical-align:top;";

  return sendEmail({
    to,
    replyTo: email,
    subject: `New enquiry from ${name}`,
    html: layout({
      color: AMBER,
      preview: [eventType, expectedGuests && `${expectedGuests} guests`].filter(Boolean).join(", ") || String(message).slice(0, 90),
      headline: [`${firstName(name) || "Someone"} wants`, "to talk to you!"],
      art: smiley("enquiry.png", 190),
      body: [
        table(`width="100%" style="margin:0 0 20px;table-layout:fixed;"`, details.map(([label, value]) => `<tr>
          <td width="86" style="${cell}color:#5b5b64;">${label}</td>
          <td style="${cell}color:#09090b;word-wrap:break-word;">${esc(value).replace(/\n/g, "<br>")}</td>
        </tr>`).join("")),
        note("Reply to this email to answer them directly."),
      ].join(""),
    }),
    text: plain(...details.map(([label, value]) => `${label}: ${value}`), "Reply to this email to answer them directly."),
  });
}

/** To the person who wrote. */
async function sendContactConfirmation({ name, email }) {
  const first = firstName(name);
  const url = buildAppUrl("/how-it-works");
  const line = "A real person will read your message. We usually reply within 24 hours.";
  const urgent = "Is it urgent? Just reply to this email.";

  return sendEmail({
    to: email,
    subject: `We got your message${first ? `, ${first}` : ""}`,
    html: layout({
      color: SKY,
      preview: "We usually reply within 24 hours.",
      headline: [first ? `Got it, ${first}.` : "Got it.", "Talk soon!"],
      art: smiley("message.gif", 216),
      body: [text(line), button(url, "See how it works"), note(urgent)].join(""),
    }),
    text: plain(line, urgent, `See how it works: ${url}`),
  });
}

module.exports = {
  buildAppUrl,
  buildGuestLoginUrl,
  sendEmail,
  sendLoginCodeEmail,
  sendSignupCodeEmail,
  sendPasswordResetEmail,
  sendPasswordChangedEmail,
  sendSelfieProblemEmail,
  sendGuestOnboardingEmail,
  sendPhotoReadyEmail,
  sendContactNotification,
  sendContactConfirmation,
  validateEmailConfiguration,
};
