// One-time creation of the FIRST administrator. Run on your own machine with Admin credentials.
// Usage:  node scripts/bootstrap-admin.js admin@example.com "Full Name"
// Needs:  GOOGLE_APPLICATION_CREDENTIALS pointing to a service-account JSON (keep it out of the project folder / git).
// The Admin SDK is installed with the Functions dependencies. Resolve it from there
// because Node does not search functions/node_modules for a script under scripts/.
const path = require("node:path");
const { createRequire } = require("node:module");
const requireFunctions = createRequire(path.join(__dirname, "..", "functions", "package.json"));
const admin = requireFunctions("firebase-admin");
admin.initializeApp({ projectId: "fuw-central-lab-mis" });
const [email, name] = process.argv.slice(2);
if (!email) { console.error('Usage: node scripts/bootstrap-admin.js <email> ["<Full Name>"]'); process.exit(1); }

(async () => {
  const db = admin.firestore(), auth = admin.auth();
  const administrators = await db.collection("users").where("role", "==", "administrator").get();
  const existingAdmin = administrators.docs.find(doc =>
    String(doc.get("email") || "").toLowerCase() === email.toLowerCase()
  );
  if (existingAdmin) {
    const resetLink = await auth.generatePasswordResetLink(existingAdmin.get("email") || email);
    console.log("Fresh password-reset link for the existing administrator:\n" + resetLink);
    return;
  }
  if (!administrators.empty) {
    throw new Error("An administrator already exists with a different email. No records were changed.");
  }
  if (!name) throw new Error('A full name is required when creating the first administrator. Usage: node scripts/bootstrap-admin.js <email> "<Full Name>"');

  let user;
  try { user = await auth.getUserByEmail(email); }
  catch (error) {
    if (error.code !== "auth/user-not-found") throw error;
    user = await auth.createUser({ email, displayName: name, password: require("crypto").randomBytes(24).toString("base64url") });
  }
  await auth.setCustomUserClaims(user.uid, { role: "administrator", status: "active" });
  const userRef = db.doc(`users/${user.uid}`);
  const userSnapshot = await userRef.get();
  const userData = {
    uid: user.uid, email: user.email || email, displayName: name,
    role: "administrator", status: "active", updatedAt: admin.firestore.FieldValue.serverTimestamp()
  };
  if (!userSnapshot.exists) {
    Object.assign(userData, {
      createdBy: "bootstrap-script",
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });
  }
  await userRef.set(userData, { merge: true });
  await db.collection("auditLogs").add({ action: "user.bootstrap_admin", recordType: "users", recordId: user.uid,
    actorUid: "bootstrap-script", actorRole: null, metadata: { email }, createdAt: admin.firestore.FieldValue.serverTimestamp() });
  console.log("Administrator created. Set a password with this one-time link:\n" + await auth.generatePasswordResetLink(email));
})().catch(e => { console.error(e.message); process.exit(1); });
