const path = require("node:path");
const { createRequire } = require("node:module");
const requireFunctions = createRequire(path.join(__dirname, "..", "functions", "package.json"));
const admin = requireFunctions("firebase-admin");

admin.initializeApp({ projectId: "fuw-central-lab-mis" });

(async () => {
  const email = process.argv[2];
  const user = await admin.auth().getUserByEmail(email);
  const snapshot = await admin.firestore().doc(`users/${user.uid}`).get();

  console.log("AUTH USER FOUND:", Boolean(user.uid));
  console.log("CUSTOM CLAIMS:", JSON.stringify(user.customClaims || {}, null, 2));
  console.log("PROFILE EXISTS:", snapshot.exists);

  if (snapshot.exists) {
    const profile = snapshot.data();
    console.log("PROFILE ROLE:", profile.role ?? null);
    console.log("PROFILE STATUS:", profile.status ?? null);
    console.log("PROFILE UID MATCH:", profile.uid === user.uid);
  }
})().catch(error => {
  console.error("Diagnostic failed:", error.code || "", error.message);
  process.exitCode = 1;
});
