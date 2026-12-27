// Checks the Firebase ID token a client receives after signing in with Google.
// Only Google's public keys and our project ID are needed, no service account.
const PROJECT_ID = process.env.FIREBASE_PROJECT_ID?.trim() || "qrscan-b8a44";
const KEYS_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

// jose is an ES module, so it is loaded on first use and then reused.
let loading;
const load = () => {
  loading ??= import("jose").then((jose) => ({
    jose,
    keys: jose.createRemoteJWKSet(new URL(KEYS_URL)),
  }));
  return loading;
};

/** A sharp square version of the account's picture, or "" if there is none. Only from Google's own picture servers. */
const pictureOf = (picture) => {
  const url = String(picture || "");
  if (!/^https:\/\/lh\d+\.googleusercontent\.com\/[^\s"'<>]+$/.test(url) || url.length > 1000) return "";
  return url.replace(/=s\d+(-c)?$/, "=s256-c");
};

/** The verified Google identity, or null if the token must not be trusted. */
const verifyGoogleToken = async (idToken) => {
  const { jose, keys } = await load();
  let payload;
  try {
    ({ payload } = await jose.jwtVerify(idToken, keys, {
      algorithms: ["RS256"],
      issuer: `https://securetoken.google.com/${PROJECT_ID}`,
      audience: PROJECT_ID,
      requiredClaims: ["sub", "exp", "iat"],
    }));
  } catch (error) {
    // Being unable to reach Google is our problem, not a bad token.
    const badToken = /^ERR_(JWT|JWS|JOSE_ALG)/.test(error.code || "") || error.code === "ERR_JWKS_NO_MATCHING_KEY";
    if (badToken) return null;
    throw error;
  }

  // Other Firebase sign-in methods do not prove who owns the address.
  if (payload.firebase?.sign_in_provider !== "google.com") return null;
  if (payload.email_verified !== true || !payload.sub || !payload.email) return null;

  return {
    email: String(payload.email).trim().toLowerCase(),
    name: String(payload.name || "").trim(),
    picture: pictureOf(payload.picture),
  };
};

module.exports = { verifyGoogleToken };
