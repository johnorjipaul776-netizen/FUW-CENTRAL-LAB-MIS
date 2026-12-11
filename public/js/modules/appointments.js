import { requireSession } from "../auth/session.js";
import { mountShell } from "../layouts/shell.js";
import { esc } from "../utils/dom.js";
import { collection, getDocs, query, where, orderBy } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { httpsCallable } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-functions.js";
import { db, functions } from "../config/firebase.js";

const session = await requireSession("appointments");
const uid = session.uid || session.user?.uid;
const role = session.role || session.user?.role || "";
const managers = ["administrator", "director", "coordinator", "finance_officer"].includes(role);
const canRequest = ["researcher", "student"].includes(role);
const page = mountShell(session, { pageId: "appointments", title: "Appointments" });

page.innerHTML = `
  ${canRequest || managers ? `
  <section class="page-section">
    <h2>${managers ? "Create an appointment" : "Request an appointment"}</h2>
    <form id="appointment-form" class="form-card">
      ${managers ? `<p>Staff-created appointments are for external clients. Researchers and students submit their own internal requests.</p>` : ""}
      <label>Client / requester name<input name="clientName" maxlength="160" required></label>
      <label>Contact details<input name="clientContact" maxlength="120"></label>
      <label>Laboratory service<input name="serviceType" maxlength="120" required></label>
      <label>Requested date and time<input name="requestedDate" type="datetime-local" required></label>
      <label>Notes<textarea name="notes" maxlength="1000"></textarea></label>
      <button type="submit">${managers ? "Create appointment" : "Submit request"}</button>
    </form>
  </section>` : ""}
  <section class="page-section">
    <h2>Appointment register</h2>
    <div id="appointment-list" aria-live="polite">Loading appointmentsâ€¦</div>
  </section>
  <div id="appointment-feedback" aria-live="polite"></div>
`;

const list = page.querySelector("#appointment-list");
const feedback = page.querySelector("#appointment-feedback");
const call = (action, data) => httpsCallable(functions, "manageAppointment")({ action, ...data });

function message(text, error = false) {
  feedback.textContent = text;
  feedback.className = error ? "alert alert--danger" : "alert alert--success";
}

let appointments = [];

async function refresh() {
  list.textContent = "Loading appointmentsâ€¦";
  const base = collection(db, "appointments");
  const q = managers
    ? query(base, orderBy("createdAt", "desc"))
    : query(base, where("requesterUid", "==", uid));

  const snapshot = await getDocs(q);
  appointments = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));

  if (!appointments.length) {
    list.textContent = "No appointments found.";
    return;
  }

  list.innerHTML = `<div class="table-responsive"><table>
    <thead><tr><th>Reference</th><th>Client</th><th>Service</th><th>Requested</th><th>Scheduled</th><th>Status</th><th>Actions</th></tr></thead>
    <tbody>${appointments.map(item => `<tr>
      <td>${esc(item.appointmentRef || item.id)}</td>
      <td>${esc(item.clientName || "")}</td>
      <td>${esc(item.serviceType || "")}</td>
      <td>${item.requestedDate?.toDate ? esc(item.requestedDate.toDate().toLocaleString()) : "â€”"}</td>
      <td>${item.scheduledAt?.toDate ? esc(item.scheduledAt.toDate().toLocaleString()) : "â€”"}</td>
      <td>${esc(item.status || "")}</td>
      <td>${managers && item.status === "pending" ? `
        <button type="button" data-approve="${esc(item.id)}">Approve</button>
        <button type="button" data-reject="${esc(item.id)}">Reject</button>` : ""}
        ${managers && ["pending","approved"].includes(item.status) ? `
        <button type="button" data-schedule="${esc(item.id)}">Schedule</button>` : ""}
        ${managers && item.status === "scheduled" ? `
        <button type="button" data-reschedule="${esc(item.id)}">Reschedule</button>
        <button type="button" data-complete="${esc(item.id)}">Complete</button>` : ""}
        ${!managers && ["pending","approved","scheduled"].includes(item.status) ? `
        <button type="button" data-cancel="${esc(item.id)}">Cancel request</button>` : ""}
      </td>
    </tr>`).join("")}</tbody></table></div>`;

  for (const action of ["approve", "reject", "schedule", "reschedule", "complete", "cancel"]) {
    list.querySelectorAll(`[data-${action}]`).forEach(button => {
      button.addEventListener("click", () => updateAppointment(button.dataset[action], action));
    });
  }
}

async function updateAppointment(id, action) {
  const item = appointments.find(entry => entry.id === id);
  if (!item) return;

  const payload = { appointmentId: id, expectedVersion: item.version };

  if (["schedule", "reschedule"].includes(action)) {
    const value = prompt("Enter scheduled date and time (YYYY-MM-DDTHH:mm):");
    if (!value) return;
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) {
      message("Invalid date and time.", true);
      return;
    }
    payload.scheduledAt = date.toISOString();
  }

  if (["reject", "cancel"].includes(action)) {
    payload.reason = prompt("Reason (optional):", "") ?? "";
  }

  try {
    await call(action, payload);
    message(`Appointment ${action} action completed.`);
    await refresh();
  } catch (error) {
    message(error.message || "Unable to update appointment.", true);
  }
}

const form = page.querySelector("#appointment-form");
if (form) {
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const data = new FormData(form);
    const type = managers ? "external" : "internal";
    const requestedDate = new Date(data.get("requestedDate"));
    if (!Number.isFinite(requestedDate.getTime())) {
      message("Enter a valid requested date.", true);
      return;
    }

    try {
      await call(type === "external" ? "createExternal" : "request", {
        clientName: data.get("clientName"),
        clientContact: data.get("clientContact"),
        serviceType: data.get("serviceType"),
        requestedDate: requestedDate.toISOString(),
        notes: data.get("notes")
      });
      form.reset();
      message("Appointment submitted successfully.");
      await refresh();
    } catch (error) {
      message(error.message || "Unable to submit appointment.", true);
    }
  });
}

try {
  await refresh();
} catch (error) {
  list.textContent = error.message || "Unable to load appointments.";
}

