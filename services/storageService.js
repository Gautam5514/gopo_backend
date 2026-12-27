const cloudinaryService = require("./cloudinaryService");
const r2 = require("./r2Service");

// New guest pictures go to Cloudflare R2 when it is set up, otherwise to
// Cloudinary. Each picture is deleted from where it was stored, so both can be
// in use at once.
exports.uploadImage = async (buffer, folder) => {
  if (r2.isReady()) {
    try {
      return await r2.uploadImage(buffer, folder);
    } catch (error) {
      console.error(`${error.cause?.code || error.message} — using Cloudinary for this picture`);
    }
  }
  return cloudinaryService.uploadImage(buffer, folder);
};

exports.deleteImage = async (publicId) =>
  (r2.isOurs(publicId) ? r2 : cloudinaryService).deleteImage(publicId);

/** The id of a picture; old records have only its Cloudinary URL. */
exports.idOf = (publicId, url) => publicId || cloudinaryService.extractPublicIdFromUrl(url);

/** Says in the log where pictures go, after trying R2 with a tiny file. */
exports.checkStorage = async () => {
  const missing = r2.missingSettings();
  if (missing.length) {
    const partly = missing.length < 4 ? ` (R2 is missing ${missing.join(", ")})` : "";
    return console.log(`🖼️ Photo storage: Cloudinary${partly}`);
  }
  try {
    const { public_id: id } = await r2.uploadImage(Buffer.from("check"), "check");
    await r2.deleteImage(id);
    console.log("🖼️ Photo storage: Cloudflare R2, upload and delete work");
  } catch (error) {
    console.error("⚠️ Cloudflare R2 does not work, photos go to Cloudinary:", error.cause?.code || error.message);
  }
};

/** The address to give to a browser or the app. */
exports.viewUrl = r2.viewUrl;
