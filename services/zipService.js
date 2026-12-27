const { Readable } = require("stream");
const { once } = require("events");
const { finished } = require("stream/promises");
const { ZipFile } = require("yazl");

const FETCH_AHEAD = 2; // photos opened before their turn, so there is no pause between them
const FETCH_TIMEOUT_MS = 30_000;

/** Open a photo and return its body as a stream, or null if it is unavailable. */
const openPhoto = async (url, clientGone) => {
  for (let attempt = 1; !clientGone.aborted; attempt++) {
    const slow = new AbortController();
    // Covers the wait for an answer only: a slow phone may take long to read the body.
    const timer = setTimeout(() => slow.abort(), FETCH_TIMEOUT_MS);
    try {
      const response = await fetch(url, { signal: AbortSignal.any([slow.signal, clientGone]) });
      if (response.ok) {
        const body = Readable.fromWeb(response.body);
        body.on("error", () => {}); // reported by finished() below
        return body;
      }
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      if (attempt >= 2) {
        if (!clientGone.aborted) console.error(`[Zip] Skipping ${url}: ${error.message}`);
        return null;
      }
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
};

const extensionOf = (url) => /\.([a-z0-9]{1,5})$/i.exec(new URL(url).pathname)?.[1].toLowerCase() || "jpg";

/**
 * Send photos as a ZIP while they are being fetched. Bytes go straight through,
 * so memory use is small and does not depend on the number of photos or on how
 * slow the phone at the other end is. A photo that cannot be opened is left out.
 * Returns the photos that were included.
 */
const streamPhotoZip = async (res, photos, filename) => {
  const closed = new AbortController();
  res.once("close", () => closed.abort());
  const clientGone = closed.signal;

  const zip = new ZipFile();
  zip.on("error", (error) => res.destroy(error));

  const included = [];
  const opening = [];
  let next = 0;
  try {
    while (next < photos.length || opening.length) {
      while (next < photos.length && opening.length < FETCH_AHEAD) {
        const photo = photos[next++];
        opening.push({ photo, body: openPhoto(photo.url, clientGone) });
      }
      const { photo, body: opened } = opening.shift();
      const body = await opened;
      if (clientGone.aborted) return included;
      if (!body) continue;

      if (!included.length) {
        res.setHeader("Content-Type", "application/zip");
        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
        zip.outputStream.pipe(res);
      }
      const name = `event-photo-${included.length + 1}.${extensionOf(photo.url)}`;
      // JPEGs do not compress further, so store them as they are.
      zip.addReadStream(body, name, { compress: false });
      await finished(body, { writable: false });
      included.push(photo);
    }
    if (!included.length) throw new Error("None of the photos could be fetched");

    zip.end();
    if (!res.writableFinished) await once(res, "finish", { signal: clientGone });
    return included;
  } catch (error) {
    if (clientGone.aborted) return included; // the guest gave up: not our failure
    closed.abort(); // stop the photos still being opened
    throw error;
  }
};

module.exports = { streamPhotoZip };
