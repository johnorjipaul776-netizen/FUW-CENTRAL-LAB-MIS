import { requireSession } from "../auth/session.js";
import { mountShell } from "../layouts/shell.js";
import { navFor } from "../config/roles.js";
import { esc } from "../utils/dom.js";
import { alertBox, emptyState } from "../components/ui.js";
import { httpsCallable } from "../config/callable-api.js";
import { functions } from "../config/firebase.js";

const s = await requireSession("dashboard");
const page = mountShell(s, { pageId: "dashboard", title: `${s.roleLabel} Dashboard` });
const modules = navFor(s.role).flatMap(group => group.items);
page.innerHTML = `
  <div class="page-head"><div><h1>${esc(s.roleLabel)} Dashboard</h1>
    <p>Signed in as ${esc(s.name)}.</p></div></div>
  <div class="stack">
    <section class="card stack dashboard-equipment"><div class="card__head"><h2>Equipment overview</h2><p class="text-sm text-muted">Current counts from registered equipment records.</p></div>
      <div data-dashboard-equipment>${alertBox("info", "Loading equipment", "Retrieving current operational records.")}</div></section>
    <div class="grid grid--3">
      <section class="card"><div class="card__head"><h4>Your account</h4></div>
        <dl class="kv"><dt>Name</dt><dd>${esc(s.name)}</dd><dt>Email</dt><dd>${esc(s.email)}</dd><dt>Role</dt><dd>${esc(s.roleLabel)}</dd><dt>Status</dt><dd>${esc(s.status)}</dd></dl></section>
      <section class="card dashboard-modules"><div class="card__head"><h4>Modules available to your role</h4></div>
        ${modules.length ? `<ul class="row">${modules.map(module => `<li><a class="badge" href="${esc(module.href)}">${esc(module.label)}</a></li>`).join("")}</ul>` : emptyState("No modules available", "No operational modules are assigned to this role.")}</section>
    </div>
  </div>`;

const equipmentTarget = page.querySelector("[data-dashboard-equipment]");
try {
  const { data } = await httpsCallable(functions, "getDashboardSummary")({});
  const equipment = data.equipment;
  equipmentTarget.innerHTML = equipment.total
    ? `<div class="grid grid--3">
        <article class="card"><span class="text-sm text-muted">Registered</span><strong>${equipment.total}</strong></article>
        <article class="card"><span class="text-sm text-muted">Operational</span><strong>${equipment.operational}</strong></article>
        <article class="card"><span class="text-sm text-muted">Attention required</span><strong>${equipment.attention}</strong></article>
      </div>`
    : emptyState("No equipment records", "No equipment has been registered yet.");
} catch {
  equipmentTarget.innerHTML = alertBox("danger", "Dashboard data unavailable", "Current equipment records could not be loaded. Refresh the page to try again.");
}
