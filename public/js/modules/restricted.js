import { alertBox } from "../components/ui.js";
import { logout } from "../auth/session.js";
import { isDevelopment } from "../config/firebase-app.js";
const r = new URLSearchParams(location.search).get("reason");
const messages = {
  suspended: ["danger", "Account suspended", "This account has been suspended. Contact the laboratory administrator."],
  role: ["warning", "Not permitted", "Your role does not include access to that page."],
  "profile-mismatch": ["danger", "Account verification failed", "The account role or status does not match its protected profile. Ask the administrator to review the account."],
  "auth-check": ["danger", "Sign-in could not be verified", "The account could not be verified with Firebase. Check the connection and try again."]
};
const [kind, title, message] = messages[r] || messages.role;
document.getElementById("why").innerHTML = alertBox(kind, title, message);
document.getElementById("sign-out").onclick = () => logout().catch(error => {
  if (isDevelopment) console.error("[FUW-CLMIS restricted] Sign-out failed", { code: error?.code || null, message: error?.message || String(error), stack: error?.stack || null });
});
