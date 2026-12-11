import { requireSession } from "../auth/session.js";
import { mountShell } from "../layouts/shell.js";
import { esc } from "../utils/dom.js";
import { collection, getDocs, query, where } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { httpsCallable } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-functions.js";
import { db, functions } from "../config/firebase.js";

const session = await requireSession("samples");
const uid = session.user.uid;
const staffRoles = ["administrator", "director", "coordinator", "senior_scientist", "scientist", "technician"];
const isStaff = session.status === "active" && staffRoles.includes(session.role);
const canSubmit = session.status === "active"
  && [...staffRoles, "researcher", "student"].includes(session.role);

const page = mountShell(session, { pageId: "samples", title: "Sample Management" });

page.innerHTML = `
  <div class="page-head">
    <div>
      <h1>Sample Management</h1>
      <p>Register, review, receive and track laboratory samples.</p>
    </div>
    <button class="btn btn--outline" id="samples-refresh" type="button">Refresh</button>
  </div>
  <div id="samples-feedback" aria-live="polite"></div>

  ${canSubmit ? `
  <section class="card stack">
    <div class="card__head">
      <div>
        <h2>Register a Sample</h2>
        <p class="text-sm text-muted">New submissions receive a unique reference and must be reviewed before laboratory receipt.</p>
      </div>
    </div>
    <form id="sample-register-form" class="stack">
      <div class="grid grid--2">
        <div class="field">
          <label for="sample-type">Sample type</label>
          <input class="input" id="sample-type" name="sampleType" maxlength="100" required>
        </div>
        <div class="field">
          <label for="sample-name">Sample name (optional)</label>
          <input class="input" id="sample-name" name="sampleName" maxlength="120">
        </div>
        <div class="field">
          <label for="sample-source">Sample source</label>
          <input class="input" id="sample-source" name="source" maxlength="160" required>
        </div>
        <div class="field">
          <label for="sample-date">Collection date</label>
          <input class="input" id="sample-date" name="collectionDate" type="date">
        </div>
      </div>
      <div class="field">
        <label for="sample-description">Description</label>
        <textarea class="textarea" id="sample-description" name="description" maxlength="1000"></textarea>
      </div>
      <div class="field">
        <label for="sample-notes">Additional notes</label>
        <textarea class="textarea" id="sample-notes" name="notes" maxlength="1000"></textarea>
      </div>
      <div>
        <button class="btn btn--primary" id="sample-submit" type="submit">Submit sample</button>
      </div>
    </form>
  </section>` : ""}

  <section class="card stack">
    <div class="card__head">
      <div>
        <h2>${isStaff ? "Laboratory Sample Directory" : "My Sample Submissions"}</h2>
        <p class="text-sm text-muted">${isStaff ? "Review pending submissions and record accepted sample receipts." : "Only your own submissions are shown here."}</p>
      </div>
      <span id="samples-count" class="text-sm text-muted" aria-live="polite"></span>
    </div>
    <div class="field">
      <label for="samples-search">Search samples</label>
      <input class="input" id="samples-search" type="search" placeholder="Reference, type, name or source">
    </div>
    <div id="samples-list" aria-live="polite">Loading samples…</div>
  </section>

  <section class="card stack" id="sample-history-section" hidden>
    <div class="card__head">
      <div>
        <h2 id="sample-history-heading">Sample Status History</h2>
        <p class="text-sm text-muted">Recorded status changes for the selected sample.</p>
      </div>
      <button class="btn btn--outline" id="sample-history-close" type="button">Close</button>
    </div>
    <div id="sample-history"></div>
  </section>
`;

const registerSample = httpsCallable(functions, "registerSample");
const reviewSample = httpsCallable(functions, "reviewSample");
const receiveSample = httpsCallable(functions, "receiveSample");

const feedback = document.getElementById("samples-feedback");
const list = document.getElementById("samples-list");
const count = document.getElementById("samples-count");
const search = document.getElementById("samples-search");
const registerForm = document.getElementById("sample-register-form");
const historySection = document.getElementById("sample-history-section");
const historyContent = document.getElementById("sample-history");
let records = [];
let busy = false;

function message(text, kind = "info") {
  feedback.innerHTML = `<div class="alert alert--${kind}">${esc(text)}</div>`;
}

function statusLabel(status) {
  return String(status || "unknown").replace(/[_-]+/g, " ")
    .replace(/\b\w/g, letter => letter.toUpperCase());
}

function dateLabel(value) {
  if (!value) return "—";
  let date;
  if (typeof value.toDate === "function") date = value.toDate();
  else if (typeof value.seconds === "number") date = new Date(value.seconds * 1000);
  else date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  return new Intl.DateTimeFormat("en-NG", {
    timeZone: "Africa/Lagos", dateStyle: "medium", timeStyle: "short"
  }).format(date);
}

function errorMessage(error) {
  const code = String(error?.code || "").replace(/^functions\//, "");
  const messages = {
    "permission-denied": "You do not have permission to perform this action.",
    "invalid-argument": "Check the information entered and try again.",
    "failed-precondition": "This sample has changed or is not in the required status. Refresh and try again.",
    "not-found": "The sample could not be found. Refresh the directory.",
    "unauthenticated": "Your session has expired. Sign in again.",
    "unavailable": "The service is unavailable. Check your connection.",
    "internal": "The server could not complete the operation. Refresh before retrying."
  };
  return messages[code] || "The operation could not be completed. Refresh and check the sample status.";
}

function renderRecords() {
  const term = search.value.trim().toLowerCase();
  const visible = records.filter(record => [
    record.sampleRef, record.sampleType, record.sampleName, record.source, record.status
  ].some(value => String(value || "").toLowerCase().includes(term)));

  count.textContent = `${visible.length} sample${visible.length === 1 ? "" : "s"}`;

  if (!visible.length) {
    list.innerHTML = `<p class="text-muted">${records.length ? "No samples match your search." : "No sample records are available yet."}</p>`;
    return;
  }

  list.innerHTML = `
    <div class="table-wrap">
      <table class="table">
        <thead><tr>
          <th>Reference</th><th>Sample</th><th>Source</th><th>Status</th><th>Submitted</th><th>Actions</th>
        </tr></thead>
        <tbody>
        ${visible.map(record => `
          <tr>
            <td><strong>${esc(record.sampleRef)}</strong></td>
            <td>${esc(record.sampleName || record.sampleType)}</td>
            <td>${esc(record.source)}</td>
            <td>${esc(statusLabel(record.status))}</td>
            <td>${esc(dateLabel(record.createdAt))}</td>
            <td>
              <button class="btn btn--outline btn--sm" data-history="${esc(record.id)}" type="button">History</button>
              ${isStaff && record.status === "pending_review" ? `
                <div class="field">
                  <input class="input" data-review-note="${esc(record.id)}" maxlength="1000" placeholder="Review note (optional)">
                </div>
                <button class="btn btn--primary btn--sm" data-review="accept" data-id="${esc(record.id)}" data-version="${record.version}" type="button">Accept</button>
                <button class="btn btn--outline btn--sm" data-review="reject" data-id="${esc(record.id)}" data-version="${record.version}" type="button">Reject</button>
              ` : ""}
              ${isStaff && record.status === "awaiting_receipt" ? `
                <div class="field">
                  <label for="condition-${esc(record.id)}">Condition</label>
                  <select class="select" id="condition-${esc(record.id)}" data-condition="${esc(record.id)}">
                    <option value="acceptable">Acceptable</option>
                    <option value="damaged">Damaged</option>
                    <option value="leaking">Leaking</option>
                    <option value="insufficient">Insufficient</option>
                    <option value="other">Other</option>
                  </select>
                  <input class="input" data-receipt-note="${esc(record.id)}" maxlength="1000" placeholder="Receipt note (optional)">
                </div>
                <button class="btn btn--primary btn--sm" data-receive="${esc(record.id)}" data-version="${record.version}" type="button">Record receipt</button>
              ` : ""}
            </td>
          </tr>
        `).join("")}
        </tbody>
      </table>
    </div>`;
}

async function loadSamples() {
  list.textContent = "Loading samples…";
  try {
    const base = collection(db, "samples");
    const result = isStaff
      ? await getDocs(base)
      : await getDocs(query(base, where("submittedByUid", "==", uid)));

    records = result.docs.map(doc => ({ ...doc.data(), id: doc.id }));
    records.sort((a, b) => {
      const left = a.createdAt?.toMillis?.() ?? 0;
      const right = b.createdAt?.toMillis?.() ?? 0;
      return right - left;
    });
    renderRecords();
  } catch (error) {
    list.textContent = errorMessage(error);
    count.textContent = "";
  }
}

async function showHistory(sampleId) {
  const record = records.find(item => item.id === sampleId);
  if (!record) return;

  historySection.hidden = false;
  document.getElementById("sample-history-heading").textContent =
    `Status History — ${record.sampleRef}`;
  historyContent.textContent = "Loading history…";

  try {
    const events = collection(db, "sampleEvents");
    const constraints = [where("sampleId", "==", sampleId)];
    if (!isStaff) constraints.push(where("submittedByUid", "==", uid));
    const result = await getDocs(query(events, ...constraints));
    const entries = result.docs.map(doc => doc.data())
      .sort((a, b) => {
        const left = a.createdAt?.toMillis?.() ?? 0;
        const right = b.createdAt?.toMillis?.() ?? 0;
        return left - right;
      });

    historyContent.innerHTML = entries.length ? `
      <ol class="stack">
        ${entries.map(event => `
          <li>
            <strong>${esc(statusLabel(event.toStatus))}</strong>
            <span class="text-sm text-muted"> — ${esc(dateLabel(event.createdAt))}</span>
            <p>${esc(event.action || "Status update")}</p>
            ${event.note ? `<p>${esc(event.note)}</p>` : ""}
          </li>
        `).join("")}
      </ol>` : `<p class="text-muted">No status events are available.</p>`;
  } catch (error) {
    historyContent.textContent = errorMessage(error);
  }
}

if (registerForm) {
  registerForm.addEventListener("submit", async event => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    const button = document.getElementById("sample-submit");
    button.disabled = true;

    const form = new FormData(registerForm);
    const data = Object.fromEntries(form.entries());
    try {
      const result = await registerSample(data);
      registerForm.reset();
      message(`Sample submitted successfully. Reference: ${result.data.sampleRef}`, "success");
      await loadSamples();
    } catch (error) {
      message(errorMessage(error), "error");
    } finally {
      busy = false;
      button.disabled = false;
    }
  });
}

list.addEventListener("click", async event => {
  const historyButton = event.target.closest("[data-history]");
  const reviewButton = event.target.closest("[data-review]");
  const receiveButton = event.target.closest("[data-receive]");

  if (historyButton) {
    await showHistory(historyButton.dataset.history);
    return;
  }

  if (busy) return;

  if (reviewButton) {
    const id = reviewButton.dataset.id;
    const decision = reviewButton.dataset.review;
    const note = list.querySelector(`[data-review-note="${CSS.escape(id)}"]`)?.value || "";
    if (decision === "reject" && !confirm("Reject this sample submission?")) return;

    busy = true;
    reviewButton.disabled = true;
    try {
      await reviewSample({
        sampleId: id, decision, reviewNote: note,
        expectedVersion: Number(reviewButton.dataset.version)
      });
      message(`Sample ${decision === "accept" ? "accepted for receipt" : "rejected"}.`, "success");
      await loadSamples();
    } catch (error) {
      message(errorMessage(error), "error");
    } finally {
      busy = false;
    }
    return;
  }

  if (receiveButton) {
    const id = receiveButton.dataset.receive;
    const condition = list.querySelector(`[data-condition="${CSS.escape(id)}"]`).value;
    const note = list.querySelector(`[data-receipt-note="${CSS.escape(id)}"]`)?.value || "";

    busy = true;
    receiveButton.disabled = true;
    try {
      await receiveSample({
        sampleId: id, sampleCondition: condition, receiptNote: note,
        expectedVersion: Number(receiveButton.dataset.version)
      });
      message("Sample receipt recorded successfully.", "success");
      await loadSamples();
    } catch (error) {
      message(errorMessage(error), "error");
    } finally {
      busy = false;
    }
  }
});

search.addEventListener("input", renderRecords);
document.getElementById("samples-refresh").addEventListener("click", loadSamples);
document.getElementById("sample-history-close").addEventListener("click", () => {
  historySection.hidden = true;
});

await loadSamples();