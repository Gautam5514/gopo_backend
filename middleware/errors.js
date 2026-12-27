const multer = require("multer");

/** An error that is the caller's fault and whose message they may read. */
const clientError = (status, message) => Object.assign(new Error(message), { status, clientMessage: message });

const describe = (err) => {
  if (err.clientMessage) return [err.status, err.clientMessage];
  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") return [413, "That file is too large."];
    if (err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE") {
      return [400, "Too many files, or an unexpected file, in one upload."];
    }
    return [400, "The upload could not be read. Please try again."];
  }
  // multer passes on the parser's plain errors for cut-off or malformed forms.
  if (/unexpected end of form|request aborted|multipart|malformed part/i.test(err.message)) {
    return [400, "The upload was interrupted. Please try again."];
  }
  if (err.status === 413) return [413, "That request is too large."];
  if (err.status >= 400 && err.status < 500) return [err.status, "Invalid request."];
  return [500, "Something went wrong on our side. Please try again."];
};

const errorHandler = (err, req, res, next) => {
  const [status, message] = describe(err);
  if (status >= 500) console.error(err.stack); // already captured by Sentry
  if (res.headersSent) return next(err);
  return res.status(status).json({ error: message, message });
};

const isServerError = (err) => describe(err)[0] >= 500;

module.exports = { clientError, errorHandler, isServerError };
