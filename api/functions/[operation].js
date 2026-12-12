const { handlers, getAuth } = require("../_lib/backend.js");

const HTTP_STATUS = Object.freeze({
  "unknown": 500,
  "invalid-argument": 400,
  "unauthenticated": 401,
  "permission-denied": 403,
  "not-found": 404,
  "already-exists": 409,
  "aborted": 409,
  "failed-precondition": 412,
  "out-of-range": 400,
  "resource-exhausted": 429,
  "cancelled": 499,
  "internal": 500,
  "data-loss": 500,
  "unimplemented": 501,
  "unavailable": 503,
  "deadline-exceeded": 504
});
const CALLABLE_CODES = new Set(Object.keys(HTTP_STATUS));
const INVALID_TOKEN_CODES = new Set([
  "auth/argument-error",
  "auth/id-token-expired",
  "auth/id-token-revoked",
  "auth/invalid-id-token",
  "auth/user-disabled",
  "auth/user-not-found"
]);

function sendError(res, status, code, message, details) {
  const error = { status: code, message };
  if (details !== undefined) error.details = details;
  res.status(status).json({ error });
}

module.exports = async function callableApi(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return sendError(res, 405, "invalid-argument", "Only POST requests are supported.");
  }

  const operation = req.query && req.query.operation;
  const callable = typeof operation === "string" ? handlers[operation] : null;
  if (!callable || typeof callable.run !== "function" || !callable.__endpoint?.callableTrigger) {
    return sendError(res, 404, "not-found", "The requested operation is not available.");
  }

  const match = /^Bearer\s+([^\s]+)$/i.exec(req.headers.authorization || "");
  if (!match) return sendError(res, 401, "unauthenticated", "A valid Firebase ID token is required.");

  let decodedToken;
  try {
    decodedToken = await getAuth().verifyIdToken(match[1], true);
  } catch (error) {
    if (error && INVALID_TOKEN_CODES.has(error.code)) {
      return sendError(res, 401, "unauthenticated", "The Firebase ID token is invalid or expired.");
    }
    console.error("[FUW-CLMIS API] Firebase ID token verification failed", {
      code: error && error.code || "unknown"
    });
    return sendError(res, 503, "unavailable", "Authentication is temporarily unavailable.");
  }

  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    return sendError(res, 400, "invalid-argument", "The request body must be a JSON object.");
  }

  try {
    const data = await callable.run({
      data: req.body.data,
      auth: { uid: decodedToken.uid, token: decodedToken },
      rawRequest: req
    });
    return res.status(200).json({ data });
  } catch (error) {
    const code = error && CALLABLE_CODES.has(error.code) ? error.code : "internal";
    const message = error && CALLABLE_CODES.has(error.code) && error.message
      ? error.message
      : "The server could not complete the request.";
    if (code === "internal") {
      console.error("[FUW-CLMIS API] Callable failed", {
        operation,
        code,
        message: error && error.message ? error.message : String(error)
      });
    }
    return sendError(res, HTTP_STATUS[code], code, message, code === "internal" ? undefined : error.details);
  }
};
