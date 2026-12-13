import { requireSession } from "../auth/session.js";
import { mountShell } from "../layouts/shell.js";
import { esc } from "../utils/dom.js";
import { collection, getDocs, query, where } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { httpsCallable } from "../config/callable-api.js";
import { db, functions } from "../config/firebase.js";

const session = await requireSession("results");
const uid = session.uid || session.user?.uid;
const staffRoles = [
  "administrator", "director", "coordinator",
  "senior_scientist", "scientist", "technician"
];
const reviewerRoles = [
  "administrator", "director", "coordinator",
  "senior_scientist", "scientist"
];
const isStaff = staffRoles.includes(session.role);
const canEnterResults = isStaff;
const canReview = reviewerRoles.includes(session.role);
const page = mountShell(session, { pageId: "results", title: "Results & Approvals" });
page.classList.add("lab-page", "lab-page--results");

page.innerHTML = `
  <section class="page-section">
    <div class="section-heading">
      <h2>Assigned tests</h2>
      <p>View test assignments and enter results for completed laboratory work.</p>
    </div>
    <div id="assignment-list" class="records-panel records-panel--empty" aria-live="polite">Loading assignments…</div>
  </section>
  ${canEnterResults ? `
  <section class="page-section">
    <div class="section-heading">
      <h2>Record a test result</h2>
      <p>Enter a result for an assigned test and submit it for review.</p>
    </div>
    <form id="result-entry-form" class="form-card lab-form lab-form--result">
      <div class="lab-form-grid lab-form-grid--result">
        <label class="lab-field lab-field--span-2">Assigned test<select class="select" name="assignmentId" id="assignment-select" required>
          <option value="">Loading assignments…</option>
        </select></label>
        <label class="lab-field">Result value<input class="input" name="value" maxlength="500" required></label>
        <label class="lab-field">Unit<input class="input" name="unit" maxlength="40"></label>
        <label class="lab-field">Interpretation<input class="input" name="interpretation" maxlength="100"></label>
        <label class="lab-field lab-field--wide">Notes<textarea class="textarea" name="notes" maxlength="1000"></textarea></label>
      </div>
      <div class="lab-form__actions">
        <button class="btn btn--primary" type="submit">Record result</button>
      </div>
    </form>
  </section>` : ""}
  <section class="page-section">
    <div class="section-heading">
      <h2>Recorded results</h2>
      <p>Results awaiting review and completed review decisions.</p>
    </div>
    <div id="result-list" class="records-panel records-panel--empty" aria-live="polite">Loading results…</div>
  </section>
  <div id="result-feedback" class="lab-feedback" aria-live="polite"></div>
`;

const assignmentRoot = document.getElementById("assignment-list");
const resultRoot = document.getElementById("result-list");
const feedback = document.getElementById("result-feedback");
const assignmentSelect = document.getElementById("assignment-select");

let assignments = [];
let results = [];

const invoke = (name, data) => httpsCallable(functions, name)(data);

function showMessage(message, isError = false) {
  feedback.textContent = message;
  feedback.className = isError ? "alert alert--danger lab-feedback-message" : "alert alert--success lab-feedback-message";
}

function renderAssignments() {
  const available = assignments.filter(item => item.status === "assigned");

  if (!assignments.length) {
    assignmentRoot.classList.add("records-panel--empty");
    assignmentRoot.innerHTML = '<div class="empty-state" role="status">No test assignments are available.</div>';
  } else {
    assignmentRoot.classList.remove("records-panel--empty");
    assignmentRoot.innerHTML = `
      <div class="table-responsive table-wrap"><table class="table lab-table lab-table--assignments">
        <thead><tr><th>Sample</th><th>Test</th><th>Status</th><th>Assigned</th></tr></thead>
        <tbody>${assignments.map(item => `
          <tr>
            <td>${esc(item.sampleRef || item.sampleId || "")}</td>
            <td>${esc(item.testCode || "")} — ${esc(item.testName || "")}</td>
            <td>${statusBadge(item.status)}</td>
            <td>${item.assignedAt?.toDate ? esc(item.assignedAt.toDate().toLocaleString()) : "—"}</td>
          </tr>`).join("")}</tbody>
      </table></div>`;
  }

  if (canEnterResults) {
    assignmentSelect.innerHTML = '<option value="">Select an assigned test</option>' +
      available.map(item => `
        <option value="${esc(item.id)}" data-version="${Number(item.version) || 0}">
          ${esc(item.sampleRef || item.sampleId)} — ${esc(item.testName || item.testCode)}
        </option>`).join("");
  }
}

function renderResults() {
  if (!results.length) {
    resultRoot.classList.add("records-panel--empty");
    resultRoot.innerHTML = '<div class="empty-state" role="status">No recorded results are available.</div>';
    return;
  }

  resultRoot.classList.remove("records-panel--empty");
  resultRoot.innerHTML = `
    <div class="table-responsive table-wrap"><table class="table lab-table lab-table--results">
      <thead><tr>
        <th>Sample</th><th>Test</th><th>Result</th><th>Unit</th>
        <th>Interpretation</th><th>Status</th><th>Review</th>
      </tr></thead>
      <tbody>${results.map(result => `
        <tr>
          <td>${esc(result.sampleId || "")}</td>
          <td>${esc(result.testCode || "")} — ${esc(result.testName || "")}</td>
          <td>${esc(result.value || "")}</td>
          <td>${esc(result.unit || "—")}</td>
          <td>${esc(result.interpretation || "—")}</td>
          <td>${statusBadge(result.status)}</td>
          <td>${canReview && result.status === "pending_review" ? `
            <form class="result-review-form" data-review-result="${esc(result.id)}" data-version="${Number(result.version) || 0}">
              <input class="input" name="reviewNote" maxlength="1000" aria-label="Review note" placeholder="Review note">
              <button class="btn btn--primary lab-table__action" type="submit" name="decision" value="approved">Approve</button>
              <button class="btn btn--outline lab-table__action" type="submit" name="decision" value="rejected">Reject</button>
            </form>` : esc(result.reviewNote || "—")}</td>
        </tr>`).join("")}</tbody>
    </table></div>`;
}

function statusBadge(status) {
    const tones = {
      assigned: "info",
      pending_review: "warning",
      approved: "success",
      rejected: "danger"
    };
    const label = String(status || "unknown").replace(/_/g, " ");
    const tone = Object.prototype.hasOwnProperty.call(tones, status) ? tones[status] : "";
    return `<span class="badge${tone ? ` badge--${tone}` : ""}">${esc(label)}</span>`;
}

async function refresh() {
    assignmentRoot.classList.add("records-panel--empty");
    assignmentRoot.innerHTML = '<div class="empty-state" role="status">Loading assignments…</div>';
    resultRoot.classList.add("records-panel--empty");
    resultRoot.innerHTML = '<div class="empty-state" role="status">Loading results…</div>';

  const assignmentQuery = isStaff
    ? collection(db, "sampleTests")
    : query(collection(db, "sampleTests"), where("submittedByUid", "==", uid));

  const resultQuery = isStaff
    ? collection(db, "testResults")
    : query(collection(db, "testResults"), where("submittedByUid", "==", uid));

  const [assignmentSnapshot, resultSnapshot] = await Promise.all([
    getDocs(assignmentQuery),
    getDocs(resultQuery)
  ]);

  assignments = assignmentSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }))
    .sort((a, b) => String(a.sampleRef || a.sampleId).localeCompare(String(b.sampleRef || b.sampleId)));
  results = resultSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }))
    .sort((a, b) => String(a.testName || "").localeCompare(String(b.testName || "")));

  renderAssignments();
  renderResults();
}

if (canEnterResults) {
  document.getElementById("result-entry-form").addEventListener("submit", async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const selected = assignmentSelect.selectedOptions[0];
    const expectedVersion = Number(selected?.dataset.version);
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      showMessage("The selected assignment has an invalid version. Refresh and try again.", true);
      return;
    }

    const data = Object.fromEntries(new FormData(form));
    data.expectedVersion = expectedVersion;
    const submit = form.querySelector('button[type="submit"]');
    submit.disabled = true;
    try {
      await invoke("recordTestResult", data);
      form.reset();
      showMessage("Test result recorded and submitted for review.");
      await refresh();
    } catch (error) {
      showMessage(error.message || "Unable to record the result.", true);
    } finally {
      submit.disabled = false;
    }
  });
}

resultRoot.addEventListener("submit", async event => {
  const form = event.target.closest("[data-review-result]");
  if (!form || !canReview) return;
  event.preventDefault();

  const submitter = event.submitter;
  const decision = submitter?.value;
  if (!["approved", "rejected"].includes(decision)) return;

  const data = {
    resultId: form.dataset.reviewResult,
    decision,
    reviewNote: new FormData(form).get("reviewNote") || "",
    expectedVersion: Number(form.dataset.version)
  };
  if (!Number.isSafeInteger(data.expectedVersion) || data.expectedVersion < 1) {
    showMessage("Invalid result version. Refresh and try again.", true);
    return;
  }

  form.querySelectorAll("button").forEach(button => button.disabled = true);
  try {
    await invoke("reviewTestResult", data);
    showMessage(`Result ${decision}.`);
    await refresh();
  } catch (error) {
    showMessage(error.message || "Unable to review the result.", true);
    form.querySelectorAll("button").forEach(button => button.disabled = false);
  }
});

try {
  await refresh();
} catch (error) {
  assignmentRoot.classList.add("records-panel--empty");
  resultRoot.classList.add("records-panel--empty");
  assignmentRoot.textContent = "Unable to load assignments.";
  resultRoot.textContent = "Unable to load results.";
  showMessage(error.message || "Check your access and connection, then refresh.", true);
}