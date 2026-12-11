import { requireSession } from "../auth/session.js";
import { mountShell } from "../layouts/shell.js";
import { esc } from "../utils/dom.js";
import {
  collection, getDocs, query, where
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { httpsCallable } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-functions.js";
import { db, functions } from "../config/firebase.js";

const session = await requireSession("inventory");
const uid = session.uid || session.user?.uid;
const role = session.role || session.user?.role || "";
const allowedRoles = new Set([
  "administrator", "director", "coordinator", "store_officer"
]);

if (!uid || !allowedRoles.has(role)) {
  document.getElementById("app").textContent =
    "Your account is not authorized to access reagent inventory.";
  throw new Error("Inventory access denied.");
}

const page = mountShell(session, {
  pageId: "inventory",
  title: "Reagent Inventory"
});

const content = page;
content.innerHTML = `
<section class="section-card">
  <div class="section-heading">
    <div><h2>Stock overview</h2><p>Reagents, available quantities and reorder alerts.</p></div>
    <button type="button" class="btn btn-secondary" id="inventory-refresh">Refresh</button>
  </div>
  <div id="inventory-feedback" aria-live="polite"></div>
  <div id="inventory-summary" class="stats-grid"></div>
  <div class="table-wrap">
    <table>
      <thead><tr><th>Code</th><th>Reagent</th><th>On hand</th><th>Unit</th><th>Reorder level</th><th>Status</th><th>Action</th></tr></thead>
      <tbody id="inventory-rows"><tr><td colspan="7">Loading inventory…</td></tr></tbody>
    </table>
  </div>
</section>

<section class="section-card">
  <h2>Register reagent</h2>
  <form id="inventory-create" class="form-grid">
    <label>Reagent code<input name="code" maxlength="40" required></label>
    <label>Reagent name<input name="name" maxlength="160" required></label>
    <label>Unit<input name="unit" maxlength="30" placeholder="e.g. mL, g, bottles" required></label>
    <label>Reorder level<input name="reorderLevel" type="number" min="0" step="0.001" value="0" required></label>
    <button type="submit">Register reagent</button>
  </form>
</section>

<section class="section-card">
  <h2>Receive stock</h2>
  <form id="inventory-receive" class="form-grid">
    <label>Reagent<select name="reagentId" required><option value="">Select reagent</option></select></label>
    <label>Batch number<input name="batchNumber" maxlength="100" required></label>
    <label>Quantity<input name="quantity" type="number" min="0.001" step="0.001" required></label>
    <label>Expiry date<input name="expiryDate" type="date" required></label>
    <label>Notes<input name="notes" maxlength="1000"></label>
    <button type="submit">Receive stock</button>
  </form>
</section>

<section class="section-card">
  <h2>Issue stock</h2>
  <form id="inventory-issue" class="form-grid">
    <label>Reagent<select name="reagentId" required><option value="">Select reagent</option></select></label>
    <label>Quantity<input name="quantity" type="number" min="0.001" step="0.001" required></label>
    <label>Notes<input name="notes" maxlength="1000"></label>
    <button type="submit">Issue using FEFO</button>
  </form>
  <p>Stock is issued from the earliest-expiring eligible batches first.</p>
</section>

<section class="section-card">
  <h2>Stock batches</h2>
  <div class="table-wrap"><table>
    <thead><tr><th>Reagent</th><th>Batch</th><th>Received</th><th>Remaining</th><th>Expiry</th><th>Status</th></tr></thead>
    <tbody id="inventory-batches"><tr><td colspan="6">Loading batches…</td></tr></tbody>
  </table></div>
</section>

<section class="section-card">
  <h2>Stock movements</h2>
  <div class="table-wrap"><table>
    <thead><tr><th>Date</th><th>Reagent</th><th>Type</th><th>Quantity</th><th>Notes</th></tr></thead>
    <tbody id="inventory-movements"><tr><td colspan="5">Loading movements…</td></tr></tbody>
  </table></div>
</section>
`;

const invoke = httpsCallable(functions, "manageReagentInventory");
const $ = selector => content.querySelector(selector);
let reagents = [];

function feedback(message, danger = false) {
  $("#inventory-feedback").innerHTML =
    `<p class="${danger ? "text-danger" : "text-success"}">${esc(message)}</p>`;
}

function dateText(value) {
  if (!value) return "—";
  const date = value.toDate ? value.toDate() : new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleDateString();
}

function selectedReagent(id) {
  return reagents.find(item => item.id === id);
}

function populateReagentSelects() {
  const options = `<option value="">Select reagent</option>` +
    reagents.filter(item => item.status === "active").map(item =>
      `<option value="${esc(item.id)}">${esc(item.code)} — ${esc(item.name)} (v${item.version})</option>`
    ).join("");
  content.querySelectorAll('select[name="reagentId"]').forEach(select => {
    const previous = select.value;
    select.innerHTML = options;
    if (selectedReagent(previous)?.status === "active") select.value = previous;
  });
}

async function refresh() {
  $("#inventory-rows").innerHTML = `<tr><td colspan="7">Loading…</td></tr>`;
  const [reagentSnap, batchSnap, movementSnap] = await Promise.all([
    getDocs(collection(db, "reagents")),
    getDocs(collection(db, "reagentStockBatches")),
    getDocs(collection(db, "reagentStockMovements"))
  ]);

  reagents = reagentSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
  const batches = batchSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
  const movements = movementSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));

  populateReagentSelects();

  const low = reagents.filter(item =>
    item.status === "active" && Number(item.onHand || 0) <= Number(item.reorderLevel || 0)
  ).length;

  $("#inventory-summary").innerHTML = `
    <div class="stat-card"><span>Total reagents</span><strong>${reagents.length}</strong></div>
    <div class="stat-card"><span>Active reagents</span><strong>${reagents.filter(x => x.status === "active").length}</strong></div>
    <div class="stat-card"><span>Low stock</span><strong>${low}</strong></div>
    <div class="stat-card"><span>Stock batches</span><strong>${batches.length}</strong></div>`;

  $("#inventory-rows").innerHTML = reagents.length ? reagents.map(item => `
    <tr>
      <td>${esc(item.code)}</td><td>${esc(item.name)}</td>
      <td>${Number(item.onHand || 0)}</td><td>${esc(item.unit)}</td>
      <td>${Number(item.reorderLevel || 0)}</td><td>${esc(item.status)}</td>
      <td>${item.status === "active" && Number(item.onHand || 0) === 0
        ? `<button type="button" data-deactivate="${esc(item.id)}">Deactivate</button>` : "—"}</td>
    </tr>`).join("") : `<tr><td colspan="7">No reagents registered.</td></tr>`;

  const reagentName = id => selectedReagent(id)?.name || id || "—";
  $("#inventory-batches").innerHTML = batches.length ? batches
    .sort((a, b) => (a.expiryAt?.toMillis?.() || 0) - (b.expiryAt?.toMillis?.() || 0))
    .map(batch => `<tr>
      <td>${esc(reagentName(batch.reagentId))}</td>
      <td>${esc(batch.batchNumber)}</td>
      <td>${dateText(batch.receivedAt)}</td>
      <td>${Number(batch.quantityRemaining || 0)}</td>
      <td>${dateText(batch.expiryAt)}</td>
      <td>${esc(batch.status)}</td>
    </tr>`).join("") : `<tr><td colspan="6">No stock batches recorded.</td></tr>`;

  $("#inventory-movements").innerHTML = movements.length ? movements
    .sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0))
    .slice(0, 100).map(item => `<tr>
      <td>${dateText(item.createdAt)}</td><td>${esc(reagentName(item.reagentId))}</td>
      <td>${esc(item.type)}</td><td>${Number(item.quantity || 0)}</td>
      <td>${esc(item.notes || "—")}</td>
    </tr>`).join("") : `<tr><td colspan="5">No movements recorded.</td></tr>`;
}

async function submitAction(form, action, extra = {}) {
  const data = new FormData(form);
  const payload = Object.fromEntries(data.entries());
  if (payload.quantity !== undefined) payload.quantity = Number(payload.quantity);
  if (payload.reorderLevel !== undefined) payload.reorderLevel = Number(payload.reorderLevel);
  Object.assign(payload, extra, { action });

  if (action !== "create") {
    const reagent = selectedReagent(payload.reagentId);
    if (!reagent) throw new Error("Select an active reagent.");
    payload.expectedVersion = reagent.version;
  }

  await invoke(payload);
  form.reset();
  feedback("Inventory operation completed successfully.");
  await refresh();
}

$("#inventory-create").addEventListener("submit", async event => {
  event.preventDefault();
  try { await submitAction(event.currentTarget, "create"); }
  catch (error) { feedback(error.message || "Could not register reagent.", true); }
});

$("#inventory-receive").addEventListener("submit", async event => {
  event.preventDefault();
  try { await submitAction(event.currentTarget, "receive"); }
  catch (error) { feedback(error.message || "Could not receive stock.", true); }
});

$("#inventory-issue").addEventListener("submit", async event => {
  event.preventDefault();
  try { await submitAction(event.currentTarget, "issue"); }
  catch (error) { feedback(error.message || "Could not issue stock.", true); }
});

$("#inventory-refresh").addEventListener("click", () => {
  void refresh().catch(error => feedback(error.message, true));
});

$("#inventory-rows").addEventListener("click", async event => {
  const button = event.target.closest("[data-deactivate]");
  if (!button) return;
  const reagent = selectedReagent(button.dataset.deactivate);
  if (!reagent || reagent.onHand !== 0) return;
  if (!window.confirm(`Deactivate ${reagent.name}?`)) return;
  try {
    await invoke({
      action: "deactivate",
      reagentId: reagent.id,
      expectedVersion: reagent.version
    });
    feedback("Reagent deactivated.");
    await refresh();
  } catch (error) {
    feedback(error.message || "Could not deactivate reagent.", true);
  }
});

await refresh().catch(error => feedback(error.message || "Unable to load inventory.", true));
