import { waitForUser, logout } from "../auth/session.js";
import { isDevelopment, useEmulators } from "../config/firebase-app.js";

const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const reason = params.get("reason");
const messages = {
  claims: "Your account is signed in, but its active role is not available yet. Ask the administrator to verify access was granted.",
  "profile-missing": "Your account is signed in, but its user profile is missing. Ask the administrator to check the account setup.",
  "profile-error": "Your account is still signed in, but the profile could not be checked. Check the emulator connection and try again."
};
if (messages[reason]) $("pending-message").textContent = messages[reason];

$("out").onclick = () => logout().catch(error => {
  if (isDevelopment) console.error("[FUW-CLMIS pending] Sign-out failed", { code: error?.code || null, message: error?.message || String(error), stack: error?.stack || null });
  $("pending-message").textContent = "Sign-out could not complete. Check the Firebase connection and try again.";
});

const user = await waitForUser();
if (!user) location.replace(useEmulators ? "/login.html?emulator=1" : "/login.html");

$("again").onclick = () => {
  $("again").disabled = true;
  $("again").textContent = "Checking…";
  location.replace(useEmulators ? "/index.html?emulator=1" : "/index.html");
};
