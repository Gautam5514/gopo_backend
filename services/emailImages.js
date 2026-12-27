const fs = require("fs");
const path = require("path");
const r2 = require("./r2Service");

// Logo and smileys in the emails. Their home is the website (public/email in the
// frontend), where an address never expires. Until the website has them, emails
// use copies in R2, whose links last a week. When a picture changes, give it a new
// name in both folders: emails already sent keep using the old address.
const WEBSITE = "https://facedeliver.shop/email";
const FOLDER = path.join(__dirname, "../assets/email");
const CHECK_AGAIN_MS = 60 * 60_000;
const TIMEOUT_MS = 20_000;

const files = fs.readdirSync(FOLDER).filter((file) => /\.(png|gif)$/.test(file));
const keyOf = (file) => `email/art/${file}`;
let onWebsite = true;

const imageUrl = (file) => (onWebsite ? `${WEBSITE}/${file}` : r2.emailUrl(keyOf(file)));

const websiteHas = async (file) => {
  const response = await fetch(`${WEBSITE}/${file}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  await response.body?.cancel();
  return response.ok && /^image\//.test(response.headers.get("content-type") || "");
};

/** Find out where the pictures can be opened. Never throws; looks again every hour until the website has them. */
const ensureEmailImages = async () => {
  try {
    const found = await Promise.all(files.map(websiteHas)).catch(() => [false]);
    if (!found.every(Boolean)) {
      await Promise.all(files.map((file) =>
        r2.put(keyOf(file), fs.readFileSync(path.join(FOLDER, file)), `image/${path.extname(file).slice(1)}`)));
      onWebsite = false;
      setTimeout(ensureEmailImages, CHECK_AGAIN_MS).unref();
    } else {
      onWebsite = true;
    }
    console.log(`📧 Email pictures come from ${onWebsite ? "the website" : "R2, until the website is deployed"}`);
  } catch (error) {
    console.error("Email pictures are not available, emails show gaps:", error.message);
    setTimeout(ensureEmailImages, 60_000).unref();
  }
};

module.exports = { imageUrl, ensureEmailImages };
