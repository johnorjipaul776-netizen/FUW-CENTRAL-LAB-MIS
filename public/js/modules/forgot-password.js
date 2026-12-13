import { auth } from "../config/firebase-app.js";
import { sendPasswordResetEmail } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { alertBox } from "../components/ui.js";
const $ = id => document.getElementById(id);
$("form").addEventListener("submit", async e => {
  e.preventDefault();
  const email = $("email").value.trim();
  if (!email) { $("msg").innerHTML = alertBox("danger", "Email required", "Enter the email address of your account."); return; }
  $("submit").disabled = true;
  try { await sendPasswordResetEmail(auth, email); } catch (err) {
    if (err?.code === "auth/network-request-failed") { $("msg").innerHTML = alertBox("danger", "No connection", "Check your internet connection and try again."); $("submit").disabled = false; return; }
  }
  // Same message whether or not the account exists, so the form cannot be used to discover registered emails.
  $("msg").innerHTML = alertBox("success", "Request received", "If that email is registered, a reset link has been sent. Check your inbox and spam folder.");
  $("submit").disabled = false;
});
