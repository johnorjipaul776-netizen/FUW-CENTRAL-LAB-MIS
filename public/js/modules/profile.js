import { auth } from "../config/firebase.js";
import { EmailAuthProvider, reauthenticateWithCredential, updatePassword } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { requireSession, friendlyAuthError } from "../auth/session.js";
import { mountShell } from "../layouts/shell.js";
import { esc } from "../utils/dom.js";
import { alertBox, toast } from "../components/ui.js";

const s = await requireSession("profile");
const page = mountShell(s, { pageId: "profile", title: "Profile" });
page.innerHTML = `
  <div class="page-head"><div><h1>Profile</h1><p>Your account details and password.</p></div></div>
  <div class="grid grid--3" style="align-items:start">
    <section class="card"><div class="card__head"><h4>Account</h4></div>
      <dl class="kv"><dt>Name</dt><dd>${esc(s.name)}</dd><dt>Email</dt><dd>${esc(s.email)}</dd><dt>Role</dt><dd>${esc(s.roleLabel)}</dd><dt>Status</dt><dd>${esc(s.status)}</dd></dl>
      <p class="field__hint" style="margin-top:16px">Name, email and role are managed by the administrator.</p></section>
    <section class="card" style="grid-column:span 2;max-width:520px"><div class="card__head"><h4>Change password</h4></div>
      <div id="msg"></div>
      <form id="pw" class="stack" novalidate>
        <div class="field"><label for="cur">Current password</label><input class="input" id="cur" type="password" autocomplete="current-password" required></div>
        <div class="field"><label for="new">New password</label><input class="input" id="new" type="password" autocomplete="new-password" minlength="8" required><span class="field__hint">At least 8 characters.</span></div>
        <div class="field"><label for="cfm">Confirm new password</label><input class="input" id="cfm" type="password" autocomplete="new-password" required></div>
        <div><button class="btn btn--primary" id="save" type="submit">Change password</button></div>
      </form></section>
  </div>`;
const $ = id => document.getElementById(id);
$("pw").addEventListener("submit", async e => {
  e.preventDefault(); $("msg").innerHTML = "";
  const fail = t => { $("msg").innerHTML = alertBox("danger", "Password not changed", t); };
  if (!$("cur").value) return fail("Enter your current password.");
  if ($("new").value.length < 8) return fail("The new password must be at least 8 characters.");
  if ($("new").value !== $("cfm").value) return fail("The new password and confirmation do not match.");
  if ($("new").value === $("cur").value) return fail("Choose a password different from the current one.");
  $("save").disabled = true;
  try {
    await reauthenticateWithCredential(auth.currentUser, EmailAuthProvider.credential(auth.currentUser.email, $("cur").value));
    await updatePassword(auth.currentUser, $("new").value);
    $("pw").reset(); toast("Password changed.", "success");
  } catch (err) { fail(friendlyAuthError(err)); }
  $("save").disabled = false;
});
