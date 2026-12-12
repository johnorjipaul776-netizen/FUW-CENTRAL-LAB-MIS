const { handlers } = require("../_lib/backend.js");

function diagnosticCode(error) {
  const code = error && error.code;
  if (typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 16) return String(code);
  if (typeof code === "string"
    && (/^(auth|app|firestore|functions)\/[a-z0-9-]{1,60}$/i.test(code)
      || ["worker_lease_lost", "aborted", "failed-precondition", "permission-denied",
        "resource-exhausted", "deadline-exceeded", "unavailable"].includes(code))) return code;
  return "unknown";
}

module.exports = async function reconcileAdminOperations(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const secret = process.env.CRON_SECRET;
  const authorization = req.headers.authorization || "";
  if (!secret) return res.status(503).json({ error: "CRON_SECRET is not configured." });
  if (authorization !== `Bearer ${secret}`) return res.status(401).json({ error: "Unauthorized." });
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Only POST requests are supported." });
  }

  try {
    const result = await handlers.reconcileAdminOperations.run();
    return res.status(200).json({ data: result });
  } catch (error) {
    const rawStage = error && error.adminOperationStage;
    const stage = typeof rawStage === "string" && /^[a-z][a-z0-9_]{0,59}$/.test(rawStage)
      ? rawStage : "worker_invocation";
    console.error("[FUW-CLMIS API] Admin operation reconciliation failed.", {
      event: "admin_operation_recovery_failed",
      stage,
      errorCode: diagnosticCode(error)
    });
    return res.status(500).json({ error: "Admin operation reconciliation failed." });
  }
};
