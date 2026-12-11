import { requireSession } from "../auth/session.js";
import { mountShell } from "../layouts/shell.js";
import { esc } from "../utils/dom.js";
import {
  collection, getDocs, query, where, orderBy
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { httpsCallable } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-functions.js";
import { db, functions } from "../config/firebase.js";

const session = await requireSession("safety");
const uid = session.uid || session.user?.uid;
const role = session.role || "";
const managerRoles = [
  "administrator", "director", "coordinator", "safety_officer"
];
const canManage = managerRoles.includes(role);
const page = mountShell(session, {
  pageId: "safety",
  title: "Safety Incidents"
});

page.content.innerHTML = `
<section class="page-section">
  <div class="section-heading">
    <div>
      <h2>Report a safety incident</h2>
      <p>Record incidents, hazards and safety concerns for follow-up.</p>
    </div>
  </div>
  <form id="incident-form" class="form-grid">
    <label>Incident type
      <input name="incidentType" maxlength="80" required placeholder="e.g. Chemical spill">
    </label>
    <label>Severity
      <select name="severity" required>
        <option value="low">Low</option>
        <option value="moderate">Moderate</option>
        <option value="high">High</option>
        <option value="critical">Critical</option>
      </select>
    </label>
    <label>Location
      <input name="location" maxlength="200" required>
    </label>
    <label>Date and time
      <input name="occurredAt" type="datetime-local" required>
    </label>
    <label class="form-full">Description
      <textarea name="description" maxlength="3000" rows="4" required></textarea>
    </label>
    <div class="form-full">
      <button type="submit" class="btn btn-primary">Submit incident report</button>
    </div>
  </form>
  <p id="incident-feedback" role="status"></p>
</section>

<section class="page-section">
  <div class="section-heading">
    <div>
      <h2>Incident register</h2>
      <p>Review reported incidents and their current status.</p>
    </div>
    <button type="button" id="refresh-incidents" class="btn btn-secondary">Refresh</button>
  </div>
  <div id="incident-list" class="table-responsive"></div>
</section>
`;

const form = page.content.querySelector("#incident-form");
const feedback = page.content.querySelector("#incident-feedback");
const list = page.content.querySelector("#incident-list");
const callable = httpsCallable(functions, "manageSafetyIncident");

function showMessage(message, isError = false) {
  feedback.textContent = message;
  feedback.dataset.state = isError ? "error" : "success";
}

function dateText(value) {
  if (!value) return "—";
  const date = value.toDate ? value.toDate() : new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString();
}

async function loadIncidents() {
  list.textContent = "Loading incidents...";
  try {
    const base = collection(db, "safetyIncidents");
    const request = canManage
      ? query(base, orderBy("createdAt", "desc"))
      : query(base, where("reportedByUid", "==", uid), orderBy("createdAt", "desc"));
    const snapshot = await getDocs(request);
    const incidents = snapshot.docs.map(item => ({
      id: item.id,
      ...item.data()
    }));

    if (!incidents.length) {
      list.textContent = "No safety incidents have been recorded.";
      return;
    }

    list.innerHTML = `
      <table>
        <thead><tr>
          <th>Reference</th><th>Type</th><th>Severity</th>
          <th>Location</th><th>Status</th><th>Reported</th>
          ${canManage ? "<th>Action</th>" : ""}
        </tr></thead>
        <tbody>
          ${incidents.map(item => `
            <tr>
              <td>${esc(item.incidentRef || item.id)}</td>
              <td>${esc(item.incidentType)}</td>
              <td>${esc(item.severity)}</td>
              <td>${esc(item.location)}</td>
              <td>${esc(item.status)}</td>
              <td>${esc(dateText(item.createdAt))}</td>
              ${canManage ? `<td>
                ${item.status === "reported" ? `
                  <button class="btn btn-secondary" data-action="investigate"
                    data-id="${esc(item.id)}" data-version="${Number(item.version)}">
                    Investigate
                  </button>` : ""}
                ${item.status === "under_investigation" ? `
                  <button class="btn btn-primary" data-action="resolve"
                    data-id="${esc(item.id)}" data-version="${Number(item.version)}">
                    Resolve
                  </button>` : ""}
              </td>` : ""}
            </tr>
          `).join("")}
        </tbody>
      </table>
    `;
  } catch (error) {
    list.textContent = error.message || "Unable to load incidents.";
  }
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  const values = new FormData(form);
  const occurredAt = new Date(values.get("occurredAt")).toISOString();

  try {
    const result = await callable({
      action: "report",
      incidentType: values.get("incidentType"),
      severity: values.get("severity"),
      location: values.get("location"),
      description: values.get("description"),
      occurredAt
    });
    showMessage(`Incident submitted. Reference ID: ${result.data.incidentId}`);
    form.reset();
    await loadIncidents();
  } catch (error) {
    showMessage(error.message || "Incident submission failed.", true);
  }
});

list.addEventListener("click", async event => {
  const button = event.target.closest("button[data-action]");
  if (!button || !canManage) return;

  const incidentId = button.dataset.id;
  const expectedVersion = Number(button.dataset.version);

  try {
    if (button.dataset.action === "investigate") {
      const investigatorUid = window.prompt("Enter the investigator's user UID:");
      if (!investigatorUid) return;
      const investigationNotes = window.prompt("Investigation notes (optional):") || "";
      await callable({
        action: "investigate",
        incidentId,
        expectedVersion,
        investigatorUid: investigatorUid.trim(),
        investigationNotes
      });
      showMessage("Incident assigned for investigation.");
    } else if (button.dataset.action === "resolve") {
      const resolution = window.prompt("Enter the incident resolution:");
      if (!resolution || !resolution.trim()) return;
      const correctiveAction = window.prompt("Enter the corrective action:");
      if (!correctiveAction || !correctiveAction.trim()) return;
      await callable({
        action: "resolve",
        incidentId,
        expectedVersion,
        resolution: resolution.trim(),
        correctiveAction: correctiveAction.trim()
      });
      showMessage("Incident successfully resolved.");
    }
    await loadIncidents();
  } catch (error) {
    showMessage(error.message || "Incident update failed.", true);
  }
});

page.content.querySelector("#refresh-incidents")
  .addEventListener("click", loadIncidents);

await loadIncidents();