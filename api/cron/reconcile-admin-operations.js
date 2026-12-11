const { handlers } = require("../_lib/backend.js");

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
  } catch {
    console.error("[FUW-CLMIS API] Admin operation reconciliation failed.");
    return res.status(500).json({ error: "Admin operation reconciliation failed." });
  }
};
