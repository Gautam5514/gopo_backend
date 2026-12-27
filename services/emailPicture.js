const crypto = require("crypto");
const path = require("path");
const sharp = require("sharp");
const Guest = require("../models/Guest");
const Match = require("../models/Match");
const r2 = require("./r2Service");
const storageService = require("./storageService");

// The picture in the "Found you!" email: the guest's own photos as two tilted
// prints, held up by the smiley. Drawn here and stored in R2, one per guest, until
// removePictures. The link in the email lasts a week; mail apps such as Gmail keep
// their own copy once the email has been opened.
const SMILEY = path.join(__dirname, "../assets/email-peek.png");
const PRINT_RATIO = 308 / 380;
const FETCH_TIMEOUT_MS = 20_000;

/** The guest's own face in a photo, found by likeness because matches do not record it. */
const faceOf = (guest, photo) => {
  const likeness = ({ descriptor }) => descriptor.reduce((sum, v, i) => sum + v * guest.faceDescriptor[i], 0);
  const faces = (photo.detectedFaces || []).filter((f) => f.box && f.descriptor?.length);
  return faces.length ? faces.reduce((a, b) => (likeness(b) > likeness(a) ? b : a)) : null;
};

/** The part of a photo to show: the face with some of the scene around it. */
const cropAround = ({ box: { x, y, width, height } }) => {
  const h = Math.round(Math.max(420, height * 4));
  return { x: Math.max(0, Math.round(x + width / 2)), y: Math.max(0, Math.round(y + height * 0.9)), w: Math.round(h * PRINT_RATIO), h };
};

/** Tilt and position of each print, for one photo or two. */
const layout = (count) => (count > 1 ? [[-6, 12, 207], [5, 380, 197]] : [[-4, 202, 212]]);

/** One print: cropped, white border, tilted. */
const printOf = async ({ url, face }, [tilt, left, top]) => {
  const response = await fetch(storageService.viewUrl(url), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status} for a photo`);
  const source = sharp(Buffer.from(await response.arrayBuffer()), { failOn: "none" });
  if (face) {
    const photo = await source.metadata();
    const crop = cropAround(face);
    const width = Math.min(crop.w, photo.width), height = Math.min(crop.h, photo.height);
    const inside = (middle, size, max) => Math.min(Math.max(0, Math.round(middle - size / 2)), max - size);
    source.extract({ left: inside(crop.x, width, photo.width), top: inside(crop.y, height, photo.height), width, height });
  }
  const framed = await source.resize(308, 380, { fit: "cover" })
    .extend({ top: 18, left: 18, right: 18, bottom: 60, background: "#fff" })
    .png().toBuffer();
  const input = await sharp(framed).rotate(tilt, { background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
  return { input, left, top };
};

const draw = async (photos) => {
  const places = layout(photos.length);
  const prints = [];
  for (const [i, photo] of photos.entries()) prints.push(await printOf(photo, places[i]));
  return sharp({ create: { width: 780, height: 732, channels: 3, background: "#ffb900" } })
    .composite([{ input: SMILEY, left: 0, top: 0 }, ...prints])
    .jpeg({ quality: 82 }).toBuffer();
};

// Always the same name for a guest, so it can be found again to delete it, but
// one that nobody else can work out.
const nameFor = (guestId) =>
  crypto.createHmac("sha256", process.env.AUTH_SECRET).update(`email-picture:${guestId}`).digest("hex");

const keyFor = (guestId) => `email/${nameFor(guestId)}.jpg`;

// One at a time: a match run may write to hundreds of guests at once.
let queue = Promise.resolve();
const drawAndStore = (guest, photos) => {
  const result = queue.then(async () => {
    const { public_id: id } = await r2.uploadImage(await draw(photos), "email", nameFor(guest._id));
    if (await Guest.exists({ _id: guest._id })) return r2.emailUrl(keyFor(guest._id));
    await r2.deleteImage(id); // they deleted their data meanwhile
    return null;
  });
  queue = result.catch(() => {});
  return result;
};

/** Delete the stored pictures of these guests. Never throws. */
exports.removePictures = async (guestIds) => {
  for (let i = 0; i < guestIds.length; i += 10) {
    await Promise.all(guestIds.slice(i, i + 10).map((id) => r2.deleteImage(`r2:${keyFor(id)}`)
      .catch((err) => console.error(`Email picture of guest ${id} not deleted:`, err.message))));
  }
};

/** URL of the picture for this guest, or null. Never throws: the email matters more. */
exports.photoPicture = async (guest) => {
  try {
    // Photos they have not been told about first, then the surest matches.
    const matches = await Match.find({ guestId: guest._id })
      .sort({ notifiedAt: 1, confidence: -1 })
      .limit(2)
      .populate("photoId", "cloudinaryUrl detectedFaces")
      .lean();
    const photos = matches.map((m) => m.photoId).filter(Boolean).map((photo) => ({
      url: photo.cloudinaryUrl,
      face: faceOf(guest, photo),
    })).filter((photo) => /^http/.test(photo.url || ""));
    return photos.length ? await drawAndStore(guest, photos) : null;
  } catch (err) {
    console.error(`No picture for guest ${guest._id}:`, err.message);
    return null;
  }
};
