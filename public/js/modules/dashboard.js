import { requireSession } from "../auth/session.js";
import { mountShell } from "../layouts/shell.js";
import { plannedModulesFor, navFor } from "../config/roles.js";
import { esc } from "../utils/dom.js";
import { alertBox, emptyState } from "../components/ui.js";

const s = await requireSession("dashboard");
const page = mountShell(s, { pageId: "dashboard", title: `${s.roleLabel} Dashboard` });
const planned = plannedModulesFor(s.role);
page.innerHTML = `
  <div class="page-head"><div><h1>${esc(s.roleLabel)} Dashboard</h1>
    <p>Signed in as ${esc(s.name)}.</p></div></div>
  <div class="stack">
    ${alertBox("info", "Foundation build", "Authentication and role-based navigation are in place. Operational widgets for this role appear as each module is built and connected to Firestore. No figures are shown until real records exist.")}
    <div class="grid grid--3">
      <section class="card"><div class="card__head"><h4>Your account</h4></div>
        <dl class="kv"><dt>Name</dt><dd>${esc(s.name)}</dd><dt>Email</dt><dd>${esc(s.email)}</dd><dt>Role</dt><dd>${esc(s.roleLabel)}</dd><dt>Status</dt><dd>${esc(s.status)}</dd></dl></section>
      <section class="card" style="grid-column:span 2"><div class="card__head"><h4>Modules planned for your role</h4></div>
        ${planned.length ? `<ul class="row">${planned.map(m => `<li class="badge">${esc(m)}</li>`).join("")}</ul>` : emptyState("No further modules", "Everything assigned to your role is available.")}</section>
    </div>
  </div>`;
