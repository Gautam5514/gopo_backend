const { removeFiles } = require("../utils/uploads");

// No endpoint takes nested input. Refusing it here keeps MongoDB operators such
// as { "$ne": null } out of every query. Also used after multer, whose form
// fields can be nested too ("eventId[$ne]").
const plainBody = (req, res, next) => {
  req.body ??= {};
  const nested = typeof req.body !== "object" || Array.isArray(req.body) ||
    Object.values(req.body).some((value) => value !== null && typeof value === "object");
  if (!nested) return next();
  removeFiles([req.file, ...(req.files || [])].filter(Boolean).map((file) => file.path));
  return res.status(400).json({ error: "Invalid request." });
};

module.exports = { plainBody };
