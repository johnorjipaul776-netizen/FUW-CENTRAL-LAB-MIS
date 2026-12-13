import { auth, isDevelopment, useEmulators } from "../config/firebase-app.js";
import { signInWithEmailAndPassword } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { friendlyAuthError, waitForUser } from "../auth/session.js";
import { alertBox } from "../components/ui.js";
import { icon } from "../components/icons.js";

const $ = id => document.getElementById(id);
const form = $("form");
const toggle = $("toggle");
let submitting = false;

toggle.innerHTML = icon("eye");
toggle.onclick = () => {
  const show = $("password").type === "password";
  $("password").type = show ? "text" : "password";
  toggle.innerHTML = icon(show ? "eye-off" : "eye");
  toggle.setAttribute("aria-label", show ? "Hide password" : "Show password");
};

function nextUrl() {
  const value = new URLSearchParams(location.search).get("next");
  if (!value) return useEmulators ? "/index.html?emulator=1" : "/index.html";
  try {
    const url = new URL(value, location.origin);
    if (url.origin !== location.origin) return useEmulators ? "/index.html?emulator=1" : "/index.html";
    if (useEmulators) url.searchParams.set("emulator", "1");
    return `${url.pathname}${url.search}${url.hash}`;
  } catch { return useEmulators ? "/index.html?emulator=1" : "/index.html"; }
}

const initialUser = await waitForUser();
if (initialUser) {
  if (isDevelopment) console.debug("[FUW-CLMIS login] Existing session; redirecting to protected route", { uid: initialUser.uid });
  location.replace(nextUrl());
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  if (submitting) return;
  $("msg").innerHTML = "";

  if (!form.reportValidity()) return;
  const email = $("email").value.trim();
  const password = $("password").value;
  if (!email || !password) {
    $("msg").innerHTML = alertBox("danger", "Missing details", "Enter your email address and password.");
    return;
  }

  submitting = true;
  $("submit").disabled = true;
  $("submit").textContent = "Signing in…";
  try {
    const credential = await signInWithEmailAndPassword(auth, email, password);
    if (isDevelopment) console.debug("[FUW-CLMIS login] Authentication succeeded", { uid: credential.user.uid });
    location.replace(nextUrl());
  } catch (error) {
    if (isDevelopment) console.error("[FUW-CLMIS login] Authentication failed", {
      code: error?.code || null, message: error?.message || String(error), stack: error?.stack || null
    });
    $("msg").innerHTML = alertBox("danger", "Sign-in failed", friendlyAuthError(error));
    submitting = false;
    $("submit").disabled = false;
    $("submit").textContent = "Sign in";
  }
});
