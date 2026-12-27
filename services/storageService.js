const cloudinaryService = require("./cloudinaryService");
const r2 = require("./r2Service");

// Every picture is stored in Cloudflare R2. Those stored on Cloudinary before
// that are still shown and deleted from there until they expire.
exports.uploadImage = r2.uploadImage;

exports.deleteImage = async (publicId) =>
  (r2.isOurs(publicId) ? r2 : cloudinaryService).deleteImage(publicId);

/** The id of a picture; old records have only its Cloudinary URL. */
exports.idOf = (publicId, url) => publicId || cloudinaryService.extractPublicIdFromUrl(url);

/**
 * The address to give to a browser or the app. Links to R2 are signed and last
 * `days`; pictures there are always JPEG. Older ones on Cloudinary may be WebP or
 * HEIC, which many phones cannot open once saved: asked for as .jpg, Cloudinary
 * converts them.
 */
exports.viewUrl = (address, days) => {
  if (!/^https:\/\/res\.cloudinary\.com\//.test(address || "")) return r2.viewUrl(address, days);
  return address.replace(/\.(?!jpe?g$|png$)[a-z0-9]{2,5}$/i, ".jpg");
};
