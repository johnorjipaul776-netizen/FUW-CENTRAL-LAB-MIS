import { requireSession } from "../auth/session.js";
import { mountShell } from "../layouts/shell.js";
import { esc } from "../utils/dom.js";
import { collection, getDocs } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { httpsCallable } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-functions.js";
import { db, functions } from "../config/firebase.js";

const session = await requireSession("tests");
const staffRoles = [
  "administrator", "director", "coordinator",
  "senior_scientist", "scientist", "technician"
];
const managerRoles = [
  "administrator", "director", "coordinator",
  "senior_scientist", "scientist"
];
const canManage = managerRoles.includes(session.role);
const page = mountShell(session, { pageId: "tests", title: "Test Management" });

page.content.innerHTML = `
  <section class="page-section">
    <div class="section-heading">
      <h2>Laboratory test catalogue</h2>
      <p>Maintain available laboratory tests and their specifications.</p>
    </div>
    ${canManage ? `
    <form id="create-test-form" class="form-card">
      <h3>Create a test</h3>
      <div class="form-grid">
        <label>Test code<input name="testCode" maxlength="30" required></label>
        <label>Test name<input name="name" maxlength="120" required></label>
        <label>Category<input name="category" maxlength="80" required></label>
        <label>Method<input name="method" maxlength="300"></label>
        <label>Unit<input name="unit" maxlength="40"></label>
        <label>Reference range<input name="referenceRange" maxlength="120"></label>
      </div>
      <label>Description<textarea name="description" maxlength="1000"></textarea></label>
      <button type="submit">Create test</button>
    </form>` : ""}
    <div id="test-catalogue" aria-live="polite">Loading test catalogue…</div>
  </section>

  <section class="page-section">
    <div class="section-heading">
      <h2>Assign a test to a sample</h2>
      <p>Only samples that have been received can be assigned.</p>
    </div>
    <form id="assign-test-form" class="form-card">
      <label>Received sample<select name="sampleId" id="sample-select" required>
        <option value="">Loading samples…</option>
      </select></label>
      <label>Laboratory test<select name="testId" id="test-select" required>
        <option value="">Select a test</option>
      </select></label>
      <button type="submit">Assign test</button>
    </form>
    <div id="test-feedback" aria-live="polite"></div>
  </section>
`;

const catalogueRoot = document.getElementById("test-catalogue");
const sampleSelect = document.getElementById("sample-select");
const testSelect = document.getElementById("test-select");
const feedback = document.getElementById("test-feedback");

let tests = [];
let samples = [];

const invoke = (name, data) => httpsCallable(functions, name)(data);

function showMessage(message, isError = false) {
  feedback.textContent = message;
  feedback.className = isError ? "alert alert-error" : "alert alert-success";
}

function renderCatalogue() {
  if (!tests.length) {
    catalogueRoot.textContent = "No laboratory tests are currently available.";
    return;
  }

  catalogueRoot.innerHTML = `
    <div class="table-responsive">
      <table>
        <thead><tr>
          <th>Code</th><th>Name</th><th>Category</th><th>Method</th>
          <th>Unit</th><th>Reference range</th><th>Status</th>
          ${canManage ? "<th>Action</th>" : ""}
        </tr></thead>
        <tbody>
          ${tests.map(test => `
            <tr>
              <td>${esc(test.testCode || "")}</td>
              <td>${esc(test.name || "")}</td>
              <td>${esc(test.category || "")}</td>
              <td>${esc(test.method || "—")}</td>
              <td>${esc(test.unit || "—")}</td>
              <td>${esc(test.referenceRange || "—")}</td>
              <td>${esc(test.status || "")}</td>
              ${canManage ? `<td>
                <button type="button" data-toggle-test="${esc(test.id)}"
                  data-next-status="${test.status === "active" ? "inactive" : "active"}">
                  ${test.status === "active" ? "Deactivate" : "Activate"}
                </button>
              </td>` : ""}
            </tr>`).join("")}
        </tbody>
      </table>
    </div>`;

  testSelect.innerHTML = '<option value="">Select a test</option>' +
    tests.filter(test => test.status === "active").map(test =>
      `<option value="${esc(test.id)}">${esc(test.testCode)} — ${esc(test.name)}</option>`
    ).join("");
}

function renderSamples() {
  const received = samples.filter(sample => sample.status === "received");
  sampleSelect.innerHTML = '<option value="">Select a received sample</option>' +
    received.map(sample =>
      `<option value="${esc(sample.id)}" data-version="${Number(sample.version) || 0}">
        ${esc(sample.sampleRef || sample.id)} — ${esc(sample.sampleName || sample.sampleType || "Sample")}
      </option>`
    ).join("");
}

async function refresh() {
  catalogueRoot.textContent = "Loading test catalogue…";
  const [testSnapshot, sampleSnapshot] = await Promise.all([
    getDocs(collection(db, "labTests")),
    getDocs(collection(db, "samples"))
  ]);

  tests = testSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }))
    .sort((a, b) => String(a.testCode || "").localeCompare(String(b.testCode || "")));
  samples = sampleSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
  renderCatalogue();
  renderSamples();
}

if (canManage) {
  document.getElementById("create-test-form").addEventListener("submit", async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form));
    try {
      await invoke("createLabTest", data);
      form.reset();
      showMessage("Laboratory test created.");
      await refresh();
    } catch (error) {
      showMessage(error.message || "Unable to create the test.", true);
    }
  });
}

catalogueRoot.addEventListener("click", async event => {
  const button = event.target.closest("[data-toggle-test]");
  if (!button) return;
  button.disabled = true;
  try {
    const test = tests.find(item => item.id === button.dataset.toggleTest);
    if (!test) throw new Error("Test record not found. Refresh the page.");
    await invoke("setLabTestStatus", {
      testId: test.id,
      status: button.dataset.nextStatus,
      expectedVersion: test.version
    });
    showMessage("Test status updated.");
    await refresh();
  } catch (error) {
    showMessage(error.message || "Unable to update test status.", true);
  } finally {
    button.disabled = false;
  }
});

document.getElementById("assign-test-form").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const selectedSample = sampleSelect.selectedOptions[0];
  const expectedSampleVersion = Number(selectedSample?.dataset.version);
  if (!Number.isSafeInteger(expectedSampleVersion) || expectedSampleVersion < 1) {
    showMessage("The selected sample has an invalid version. Refresh and try again.", true);
    return;
  }

  const submit = form.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    await invoke("assignSampleTest", {
      sampleId: sampleSelect.value,
      testId: testSelect.value,
      expectedSampleVersion
    });
    form.reset();
    showMessage("Test assigned to the sample.");
    await refresh();
  } catch (error) {
    showMessage(error.message || "Unable to assign test.", true);
  } finally {
    submit.disabled = false;
  }
});

try {
  await refresh();
} catch (error) {
  catalogueRoot.textContent = error.message || "Unable to load test management records.";
  showMessage("Check your access and connection, then refresh the page.", true);
}