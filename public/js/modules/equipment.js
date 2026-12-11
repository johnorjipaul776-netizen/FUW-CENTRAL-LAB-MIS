import { requireSession } from "../auth/session.js";
import { mountShell } from "../layouts/shell.js";
import { esc } from "../utils/dom.js";
import { alertBox, badge, confirmDialog, emptyState, loadingState, toast } from "../components/ui.js";
import { collection, getDocs, query, where } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { httpsCallable } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-functions.js";
import { db, functions } from "../config/firebase.js";
import { bookingEligibilityReason, canManageEquipmentCatalog, canRegisterEquipment, displayStatus, equipmentMatches,
  formatEquipmentDate, sortEquipment, statusBadgeKind } from "./equipment-model.js";
import { mountEquipmentBookings } from "./equipment-bookings.js";
import { mountEquipmentAssurance } from "./equipment-assurance.js";

const session = await requireSession("equipment");
const canRegister = session.status === "active" && canRegisterEquipment(session.role);
const canManageCatalog = session.status === "active" && canManageEquipmentCatalog(session.role);
const page = mountShell(session, { pageId: "equipment", title: "Equipment Management" });

page.innerHTML = `
  <div class="page-head">
    <div><h1>Equipment Management</h1><p>Browse laboratory equipment, review its recorded lifecycle and operational status, and manage registration and catalogs according to your role.</p></div>
    <button class="btn btn--outline" id="refresh-equipment" type="button">Refresh</button>
  </div>
  <div id="equipment-feedback" aria-live="polite"></div>
  ${canRegister ? `
    <section class="card stack" aria-labelledby="register-equipment-heading">
      <div class="card__head"><div><h2 id="register-equipment-heading">Register Equipment</h2><p class="text-sm text-muted">Asset codes are manually assigned. The server enforces unique asset codes and optional serial numbers.</p></div></div>
      <form id="equipment-register-form" class="stack">
        <div class="equipment-grid">
          <div class="field"><label for="equipment-asset-code">Asset code</label><input class="input" id="equipment-asset-code" name="assetCode" maxlength="40" pattern="[A-Za-z0-9]+(-[A-Za-z0-9]+)*" required autocomplete="off"><span class="field__hint">Letters, numbers and hyphens only.</span></div>
          <div class="field"><label for="equipment-name">Equipment name</label><input class="input" id="equipment-name" name="name" maxlength="120" required></div>
          <div class="field"><label for="equipment-category">Category (optional)</label><select class="select" id="equipment-category" name="categoryId"><option value="">No category</option></select></div>
          <div class="field"><label for="equipment-location">Laboratory location (optional)</label><select class="select" id="equipment-location" name="locationId"><option value="">No location</option></select></div>
          <div class="field"><label for="equipment-manufacturer">Manufacturer</label><input class="input" id="equipment-manufacturer" name="manufacturer" maxlength="120"></div>
          <div class="field"><label for="equipment-model">Model</label><input class="input" id="equipment-model" name="model" maxlength="120"></div>
          <div class="field"><label for="equipment-serial">Serial number (optional)</label><input class="input" id="equipment-serial" name="serialNumber" maxlength="120"></div>
          <div class="field"><label for="equipment-acquired">Acquisition date</label><input class="input" id="equipment-acquired" name="acquiredAt" type="date"></div>
        </div>
        <div class="field"><label for="equipment-description">Description</label><textarea class="textarea" id="equipment-description" name="description" maxlength="2000"></textarea></div>
        <div class="equipment-form-actions"><button class="btn btn--primary" id="equipment-register-submit" type="submit">Register equipment</button><span class="text-sm text-muted">New records start in commissioning lifecycle status with operational status recorded as operational.</span></div>
      </form>
      <div id="equipment-register-message" aria-live="polite"></div>
    </section>` : ""}
  ${canManageCatalog ? `
    <section class="card stack" aria-labelledby="equipment-catalog-heading">
      <div class="card__head"><div><h2 id="equipment-catalog-heading">Categories and Laboratory Locations</h2><p class="text-sm text-muted">Manage catalog records with the authorized server functions. Records are deactivated rather than deleted.</p></div></div>
      <div id="equipment-catalog-message" aria-live="polite"></div>
      <div class="grid grid--2 equipment-grid--2">
        <section class="stack" aria-labelledby="category-management-heading">
          <h3 class="equipment-section-title" id="category-management-heading">Equipment categories</h3>
          <form id="equipment-category-form" class="stack">
            <input type="hidden" name="categoryId"><input type="hidden" name="expectedVersion">
            <div class="field"><label for="equipment-category-name">Category name</label><input class="input" id="equipment-category-name" name="name" maxlength="120" required></div>
            <div class="field"><label for="equipment-category-description">Description</label><textarea class="textarea" id="equipment-category-description" name="description" maxlength="1000"></textarea></div>
            <div class="equipment-form-actions"><button class="btn btn--primary" type="submit">Create category</button><button class="btn btn--outline" data-cancel-edit="category" type="button" hidden>Cancel edit</button></div>
          </form>
          <div id="equipment-category-list"></div>
        </section>
        <section class="stack" aria-labelledby="location-management-heading">
          <h3 class="equipment-section-title" id="location-management-heading">Laboratory locations</h3>
          <form id="equipment-location-form" class="stack">
            <input type="hidden" name="locationId"><input type="hidden" name="expectedVersion">
            <div class="field"><label for="equipment-location-name">Location name</label><input class="input" id="equipment-location-name" name="name" maxlength="120" required></div>
            <div class="equipment-grid equipment-grid--2">
              <div class="field"><label for="equipment-location-building">Building</label><input class="input" id="equipment-location-building" name="building" maxlength="120" required></div>
              <div class="field"><label for="equipment-location-room">Room</label><input class="input" id="equipment-location-room" name="room" maxlength="80" required></div>
            </div>
            <div class="field"><label for="equipment-location-description">Description</label><textarea class="textarea" id="equipment-location-description" name="description" maxlength="1000"></textarea></div>
            <div class="equipment-form-actions"><button class="btn btn--primary" type="submit">Create location</button><button class="btn btn--outline" data-cancel-edit="location" type="button" hidden>Cancel edit</button></div>
          </form>
          <div id="equipment-location-list"></div>
        </section>
      </div>
    </section>` : ""}
  <section class="card stack" aria-label="Equipment directory">
    <div class="card__head"><div><h2>Equipment Directory</h2><p class="text-sm text-muted">Booking eligibility requires active lifecycle and operational status. The server checks schedule conflicts when a request is submitted.</p></div><span id="equipment-count" class="text-sm text-muted" aria-live="polite">Loading equipment…</span></div>
    <div class="equipment-toolbar">
      <div class="field"><label for="equipment-search">Search equipment</label><input class="input" id="equipment-search" type="search" placeholder="Asset code, name, serial, model, category or location" autocomplete="off"></div>
      <div class="field"><label for="equipment-lifecycle-filter">Lifecycle status</label><select class="select" id="equipment-lifecycle-filter"><option value="">All lifecycle statuses</option></select></div>
      <div class="field"><label for="equipment-operational-filter">Operational status</label><select class="select" id="equipment-operational-filter"><option value="">All operational statuses</option></select></div>
      <div class="field"><label for="equipment-category-filter">Category</label><select class="select" id="equipment-category-filter"><option value="">All categories</option></select></div>
      <div class="field"><label for="equipment-location-filter">Location</label><select class="select" id="equipment-location-filter"><option value="">All locations</option></select></div>
    </div>
    <div id="equipment-directory-message" aria-live="polite"></div>
    <div id="equipment-results">${loadingState()}</div>
    <section id="equipment-detail" class="card equipment-detail" aria-live="polite" hidden></section>
  </section>`;
page.insertAdjacentHTML("beforeend", '<div id="equipment-bookings"></div>');
page.insertAdjacentHTML("beforeend", '<div id="equipment-assurance"></div>');

const registerCallable = httpsCallable(functions, "registerEquipment");
const createCategoryCallable = httpsCallable(functions, "createEquipmentCategory");
const updateCategoryCallable = httpsCallable(functions, "updateEquipmentCategory");
const setCategoryStatusCallable = httpsCallable(functions, "setEquipmentCategoryStatus");
const createLocationCallable = httpsCallable(functions, "createLabLocation");
const updateLocationCallable = httpsCallable(functions, "updateLabLocation");
const setLocationStatusCallable = httpsCallable(functions, "setLabLocationStatus");

const refreshButton = document.getElementById("refresh-equipment");
const countElement = document.getElementById("equipment-count");
const resultsElement = document.getElementById("equipment-results");
const directoryMessage = document.getElementById("equipment-directory-message");
const detailElement = document.getElementById("equipment-detail");
const feedbackElement = document.getElementById("equipment-feedback");
const searchInput = document.getElementById("equipment-search");
const lifecycleFilter = document.getElementById("equipment-lifecycle-filter");
const operationalFilter = document.getElementById("equipment-operational-filter");
const categoryFilter = document.getElementById("equipment-category-filter");
const locationFilter = document.getElementById("equipment-location-filter");
const equipmentRegisterForm = document.getElementById("equipment-register-form");
const categoryForm = document.getElementById("equipment-category-form");
const locationForm = document.getElementById("equipment-location-form");
const registerMessage = document.getElementById("equipment-register-message");
const catalogMessage = document.getElementById("equipment-catalog-message");

let equipmentRecords = [];
let categories = [];
let locations = [];
let hasLoaded = false;
let activeRefresh = null;
let refreshQueued = false;
let selectedEquipmentId = "";
let registrationPending = false;
const pendingCatalogMutations = new Set();
const pendingCatalogForms = new Set();

function errorText(error) {
  const code = String(error?.code || "").replace(/^functions\//, "");
  const known = {
    "unauthenticated": "Your session is no longer valid. Sign in again.",
    "permission-denied": "Your current profile does not have permission for this action.",
    "invalid-argument": "Review the entered values and correct any invalid fields.",
    "already-exists": "An equipment asset code, serial number or normalized catalog name is already in use.",
    "failed-precondition": "The selected record is inactive or has changed. Refresh the directory and try again.",
    "not-found": "The selected record no longer exists. Refresh the directory.",
    "unavailable": "The service is unavailable. Check the connection and try again.",
    "internal": "The server could not complete the request. Check current records before retrying."
  };
  return known[code] || "The request could not be completed. Check the connection and current record state.";
}

function isAmbiguous(error) {
  const code = String(error?.code || "").replace(/^functions\//, "");
  return !code || ["unavailable", "internal", "deadline-exceeded", "unknown", "cancelled", "network-request-failed"].includes(code);
}

function displayLocation(location) {
  if (!location) return "Location unavailable or inactive";
  return [location.name, [location.building, location.room].filter(Boolean).join(" · ")].filter(Boolean).join(" — ");
}

function mapEquipment(snapshot) {
  const categoryById = new Map(categories.map(item => [item.id, item]));
  const locationById = new Map(locations.map(item => [item.id, item]));
  return sortEquipment(snapshot.docs.map(item => {
    const record = { ...item.data(), id: item.id };
    record.categoryLabel = record.categoryId ? categoryById.get(record.categoryId)?.name || "Category unavailable or inactive" : "Uncategorized";
    record.locationLabel = record.locationId ? displayLocation(locationById.get(record.locationId)) : "Location not assigned";
    return record;
  }));
}

function populateSelect(select, entries, firstLabel, labelFor) {
  const previous = select.value;
  select.innerHTML = `<option value="">${esc(firstLabel)}</option>${entries.map(item =>
    `<option value="${esc(item.id)}">${esc(labelFor(item))}</option>`).join("")}`;
  if (entries.some(item => item.id === previous)) select.value = previous;
}

function populateStatusFilter(select, records, field, label) {
  const previous = select.value;
  const values = [...new Set(records.map(record => record[field]).filter(value => typeof value === "string" && value))]
    .sort((a, b) => a.localeCompare(b));
  select.innerHTML = `<option value="">All ${label}</option>${values.map(value =>
    `<option value="${esc(value)}">${esc(displayStatus(value))}</option>`).join("")}`;
  if (values.includes(previous)) select.value = previous;
}

function updateSelects() {
  const activeCategories = categories.filter(item => item.status === "active");
  const activeLocations = locations.filter(item => item.status === "active");
  const labelLocation = item => displayLocation(item);
  const categorySelect = document.getElementById("equipment-category");
  const locationSelect = document.getElementById("equipment-location");
  if (categorySelect) populateSelect(categorySelect, activeCategories, "No category", item => item.name);
  if (locationSelect) populateSelect(locationSelect, activeLocations, "No location", labelLocation);
  populateSelect(categoryFilter, categories, "All categories", item => `${item.name}${item.status === "inactive" ? " (inactive)" : ""}`);
  populateSelect(locationFilter, locations, "All locations", item => `${labelLocation(item)}${item.status === "inactive" ? " (inactive)" : ""}`);
  populateStatusFilter(lifecycleFilter, equipmentRecords, "lifecycleStatus", "lifecycle statuses");
  populateStatusFilter(operationalFilter, equipmentRecords, "operationalStatus", "operational statuses");
}

function equipmentBadge(value, type) {
  return badge(displayStatus(value), statusBadgeKind(value, type));
}

function filteredEquipment() {
  const filters = {
    lifecycleStatus: lifecycleFilter.value,
    operationalStatus: operationalFilter.value,
    categoryId: categoryFilter.value,
    locationId: locationFilter.value
  };
  return equipmentRecords.filter(record => equipmentMatches(record, searchInput.value, filters));
}

function renderDetails(record) {
  if (!record) {
    detailElement.hidden = true;
    detailElement.replaceChildren();
    return;
  }
  detailElement.hidden = false;
  const fields = [
    ["Asset code", record.assetCode], ["Equipment name", record.name], ["Description", record.description],
    ["Category", record.categoryLabel], ["Laboratory location", record.locationLabel],
    ["Manufacturer", record.manufacturer], ["Model", record.model], ["Serial number", record.serialNumber],
    ["Acquisition date", formatEquipmentDate(record.acquiredAt)], ["Lifecycle status", displayStatus(record.lifecycleStatus)],
    ["Operational status", displayStatus(record.operationalStatus)], ["Record created", formatEquipmentDate(record.createdAt)]
  ];
  detailElement.innerHTML = `<div class="equipment-detail__head"><div><h3>${esc(record.name || "Equipment details")}</h3><p class="mono">${esc(record.assetCode || "")}</p></div><button class="btn btn--outline" type="button" data-close-detail>Close details</button></div>
    <dl class="equipment-detail__grid">${fields.map(([label, value]) => `<div class="equipment-detail__item"><dt>${esc(label)}</dt><dd>${esc(value || "—")}</dd></div>`).join("")}</dl>`;
}

function renderEquipment() {
  const records = filteredEquipment();
  countElement.textContent = `${equipmentRecords.length} total record${equipmentRecords.length === 1 ? "" : "s"}${records.length !== equipmentRecords.length ? ` · ${records.length} shown` : ""}`;
  if (!equipmentRecords.length) {
    resultsElement.innerHTML = emptyState("No equipment registered", "Equipment records will appear here after an authorized staff member registers them.");
    renderDetails(null);
    return;
  }
  if (!records.length) {
    resultsElement.innerHTML = emptyState("No matching equipment", "Change the search text or filters and try again.");
    renderDetails(null);
    return;
  }
  resultsElement.innerHTML = `<div class="table-wrap"><table class="table equipment-table"><thead><tr>
    <th scope="col">Asset / equipment</th><th scope="col">Category</th><th scope="col">Location</th><th scope="col">Manufacturer / model</th>
    <th scope="col">Lifecycle</th><th scope="col">Operational</th><th scope="col">Booking eligibility</th><th scope="col">Actions</th>
  </tr></thead><tbody>${records.map(record => `<tr data-equipment-id="${esc(record.id)}">
    <td><div class="equipment-ident"><strong>${esc(record.name || "Unnamed equipment")}</strong><span class="mono">${esc(record.assetCode || "No asset code")}</span></div></td>
    <td>${esc(record.categoryLabel)}</td><td>${esc(record.locationLabel)}</td>
    <td>${esc([record.manufacturer, record.model].filter(Boolean).join(" · ") || "—")}</td>
    <td>${equipmentBadge(record.lifecycleStatus, "lifecycle")}</td><td>${equipmentBadge(record.operationalStatus, "operational")}</td>
    <td>${badge(bookingEligibilityReason(record), bookingEligibilityReason(record).startsWith("Eligible") ? "success" : "warning")}</td>
    <td><button class="btn btn--outline" type="button" data-equipment-details="${esc(record.id)}">Details</button></td>
  </tr>`).join("")}</tbody></table></div>`;
  renderDetails(records.find(record => record.id === selectedEquipmentId));
}

function renderCatalogList(kind) {
  const isCategory = kind === "category";
  const records = isCategory ? categories : locations;
  const target = document.getElementById(isCategory ? "equipment-category-list" : "equipment-location-list");
  if (!target) return;
  if (!records.length) {
    target.innerHTML = emptyState(`No ${isCategory ? "categories" : "locations"} yet`, "Create a record using the form above.");
    return;
  }
  const idField = isCategory ? "categoryId" : "locationId";
  target.innerHTML = `<div class="table-wrap"><table class="table"><thead><tr><th scope="col">Name</th>${isCategory ? "" : "<th scope=\"col\">Building / room</th>"}<th scope="col">Status</th><th scope="col">Version</th><th scope="col">Actions</th></tr></thead><tbody>
    ${records.map(record => `<tr><td>${esc(record.name || "Unnamed")}</td>${isCategory ? "" : `<td>${esc([record.building, record.room].filter(Boolean).join(" · ") || "—")}</td>`}<td>${badge(displayStatus(record.status), record.status === "active" ? "success" : "neutral")}</td><td>${esc(record.version ?? "—")}</td>
    <td><div class="equipment-actions"><button class="btn btn--outline" type="button" data-catalog-action="edit-${kind}" data-record-id="${esc(record.id)}">Edit</button><button class="btn ${record.status === "active" ? "btn--danger" : "btn--outline"}" type="button" data-catalog-action="toggle-${kind}" data-record-id="${esc(record.id)}" data-next-status="${record.status === "active" ? "inactive" : "active"}"${pendingCatalogMutations.has(`${kind}:${record.id}`) ? " disabled" : ""}>${pendingCatalogMutations.has(`${kind}:${record.id}`) ? "Saving…" : record.status === "active" ? "Deactivate" : "Activate"}</button></div></td></tr>`).join("")}
  </tbody></table></div>`;
  target.dataset.idField = idField;
}

function renderCatalogs() {
  if (!canManageCatalog) return;
  renderCatalogList("category");
  renderCatalogList("location");
}

async function readDirectory() {
  directoryMessage.innerHTML = "";
  if (!hasLoaded) resultsElement.innerHTML = loadingState();
  try {
    const categoryCollection = collection(db, "equipmentCategories");
    const locationCollection = collection(db, "labLocations");
    const categoryRead = canManageCatalog ? getDocs(categoryCollection) : getDocs(query(categoryCollection, where("status", "==", "active")));
    const locationRead = canManageCatalog ? getDocs(locationCollection) : getDocs(query(locationCollection, where("status", "==", "active")));
    const [equipmentSnapshot, categorySnapshot, locationSnapshot] = await Promise.all([
      getDocs(collection(db, "equipment")), categoryRead, locationRead
    ]);
    categories = categorySnapshot.docs.map(snapshot => ({ ...snapshot.data(), id: snapshot.id }));
    locations = locationSnapshot.docs.map(snapshot => ({ ...snapshot.data(), id: snapshot.id }));
    equipmentRecords = mapEquipment(equipmentSnapshot);
    hasLoaded = true;
    updateSelects();
    renderCatalogs();
    renderEquipment();
  } catch (error) {
    const code = typeof error?.code === "string" && error.code ? ` (Code: ${esc(error.code)})` : "";
    directoryMessage.innerHTML = alertBox("danger", "Unable to load equipment", `Equipment and catalog records could not be retrieved${code}. Check the connection and your current profile access, then refresh.`);
    if (!hasLoaded) {
      countElement.textContent = "Records unavailable";
      resultsElement.innerHTML = emptyState("Equipment directory unavailable", "Refresh after checking the connection and access rules.");
    } else {
      renderEquipment();
    }
  }
}

function refreshDirectory() {
  if (activeRefresh) {
    refreshQueued = true;
    return activeRefresh;
  }
  refreshButton.disabled = true;
  refreshButton.textContent = "Refreshing…";
  activeRefresh = (async () => {
    do {
      refreshQueued = false;
      await readDirectory();
    } while (refreshQueued);
  })();
  const current = activeRefresh;
  const finish = () => {
    if (activeRefresh !== current) return;
    activeRefresh = null;
    refreshButton.disabled = false;
    refreshButton.textContent = "Refresh";
    if (refreshQueued) void refreshDirectory();
  };
  current.then(finish, finish);
  return current;
}

function showFeedback(target, kind, title, text) {
  target.innerHTML = alertBox(kind, title, text);
}

function catalogFormPayload(form, kind) {
  const values = new FormData(form);
  const payload = {
    name: String(values.get("name") || "").trim(),
    description: String(values.get("description") || "").trim()
  };
  if (kind === "location") {
    payload.building = String(values.get("building") || "").trim();
    payload.room = String(values.get("room") || "").trim();
  }
  const recordId = String(values.get(kind === "category" ? "categoryId" : "locationId") || "");
  if (recordId) {
    payload[kind === "category" ? "categoryId" : "locationId"] = recordId;
    payload.expectedVersion = Number(values.get("expectedVersion"));
  }
  return { payload, updating: Boolean(recordId) };
}

function setCatalogFormMode(kind, record = null) {
  const form = kind === "category" ? categoryForm : locationForm;
  if (!form) return;
  form.reset();
  form.elements[kind === "category" ? "categoryId" : "locationId"].value = record?.id || "";
  form.elements.expectedVersion.value = record?.version ?? "";
  if (record) {
    form.elements.name.value = record.name || "";
    form.elements.description.value = record.description || "";
    if (kind === "location") {
      form.elements.building.value = record.building || "";
      form.elements.room.value = record.room || "";
    }
  }
  form.querySelector('[type="submit"]').textContent = record ? `Save ${kind}` : `Create ${kind}`;
  form.querySelector(`[data-cancel-edit="${kind}"]`).hidden = !record;
  if (record) form.elements.name.focus();
}

function setFormPending(form, pending, kind) {
  pendingCatalogForms.add(kind);
  for (const element of form.elements) element.disabled = pending;
  const cancel = form.querySelector(`[data-cancel-edit="${kind}"]`);
  if (cancel) cancel.disabled = pending;
  form.querySelector('[type="submit"]').textContent = pending ? "Saving…" : form.elements[kind === "category" ? "categoryId" : "locationId"].value ? `Save ${kind}` : `Create ${kind}`;
  if (!pending) pendingCatalogForms.delete(kind);
}

async function submitCatalogForm(event, kind) {
  event.preventDefault();
  const form = event.currentTarget;
  if (pendingCatalogForms.has(kind) || !form.reportValidity()) return;
  const { payload, updating } = catalogFormPayload(form, kind);
  setFormPending(form, true, kind);
  catalogMessage.innerHTML = "";
  try {
    if (kind === "category") await (updating ? updateCategoryCallable(payload) : createCategoryCallable(payload));
    else await (updating ? updateLocationCallable(payload) : createLocationCallable(payload));
    form.reset();
    setCatalogFormMode(kind);
    showFeedback(catalogMessage, "success", `${kind === "category" ? "Category" : "Location"} saved`, "The server accepted the catalog update.");
    await refreshDirectory();
  } catch (error) {
    showFeedback(catalogMessage, "danger", `Unable to save ${kind}`, errorText(error));
  } finally {
    setFormPending(form, false, kind);
  }
}

async function toggleCatalogRecord(button, kind) {
  const id = button.dataset.recordId;
  const nextStatus = button.dataset.nextStatus;
  const records = kind === "category" ? categories : locations;
  const record = records.find(item => item.id === id);
  if (!record || !["active", "inactive"].includes(nextStatus)) return;
  const key = `${kind}:${id}`;
  if (pendingCatalogMutations.has(key)) return;
  pendingCatalogMutations.add(key);
  button.disabled = true;
  try {
    const confirmed = await confirmDialog({
      title: `${nextStatus === "inactive" ? "Deactivate" : "Activate"} ${kind}?`,
      message: nextStatus === "inactive"
        ? `Deactivate “${record.name}”? Existing equipment references will remain intact, but this record cannot be assigned to new equipment.`
        : `Reactivate “${record.name}” for new equipment assignments?`,
      confirmLabel: nextStatus === "inactive" ? "Deactivate" : "Activate",
      danger: nextStatus === "inactive"
    });
    if (!confirmed) return;
    button.textContent = "Saving…";
    const field = kind === "category" ? "categoryId" : "locationId";
    const callable = kind === "category" ? setCategoryStatusCallable : setLocationStatusCallable;
    await callable({ [field]: id, status: nextStatus, expectedVersion: record.version });
    showFeedback(catalogMessage, "success", `${kind === "category" ? "Category" : "Location"} updated`, `The record is now ${nextStatus}.`);
    await refreshDirectory();
  } catch (error) {
    showFeedback(catalogMessage, "danger", `Unable to update ${kind} status`, errorText(error));
  } finally {
    pendingCatalogMutations.delete(key);
    renderCatalogs();
  }
}

function editCatalogRecord(button, kind) {
  const records = kind === "category" ? categories : locations;
  const record = records.find(item => item.id === button.dataset.recordId);
  if (record) setCatalogFormMode(kind, record);
}

if (equipmentRegisterForm) {
  equipmentRegisterForm.addEventListener("submit", async event => {
    event.preventDefault();
    if (registrationPending || !equipmentRegisterForm.reportValidity()) return;
    const values = new FormData(equipmentRegisterForm);
    const payload = {
      assetCode: String(values.get("assetCode") || "").trim(),
      name: String(values.get("name") || "").trim(),
      description: String(values.get("description") || "").trim(),
      categoryId: String(values.get("categoryId") || "") || null,
      locationId: String(values.get("locationId") || "") || null,
      manufacturer: String(values.get("manufacturer") || "").trim(),
      model: String(values.get("model") || "").trim(),
      serialNumber: String(values.get("serialNumber") || "").trim(),
      acquiredAt: String(values.get("acquiredAt") || "") || null
    };
    registrationPending = true;
    for (const control of equipmentRegisterForm.elements) control.disabled = true;
    equipmentRegisterForm.querySelector('[type="submit"]').textContent = "Registering…";
    registerMessage.innerHTML = "";
    try {
      const response = await registerCallable(payload);
      const record = response.data || {};
      equipmentRegisterForm.reset();
      showFeedback(registerMessage, "success", "Equipment registered", `Asset ${record.assetCode || payload.assetCode} was registered. Lifecycle status: ${displayStatus(record.lifecycleStatus)}. Operational status: ${displayStatus(record.operationalStatus)}.`);
      await refreshDirectory();
    } catch (error) {
      if (isAmbiguous(error)) {
        showFeedback(registerMessage, "warning", "Could not confirm registration", `The request may have completed, but its response was not confirmed. Check asset code “${payload.assetCode}” in the directory before retrying.`);
      } else {
        showFeedback(registerMessage, "danger", "Unable to register equipment", errorText(error));
      }
    } finally {
      registrationPending = false;
      for (const control of equipmentRegisterForm.elements) control.disabled = false;
      equipmentRegisterForm.querySelector('[type="submit"]').textContent = "Register equipment";
    }
  });
}

if (categoryForm) categoryForm.addEventListener("submit", event => void submitCatalogForm(event, "category"));
if (locationForm) locationForm.addEventListener("submit", event => void submitCatalogForm(event, "location"));
page.addEventListener("click", event => {
  const detailButton = event.target.closest("[data-equipment-details]");
  if (detailButton) {
    selectedEquipmentId = detailButton.dataset.equipmentDetails;
    renderDetails(equipmentRecords.find(record => record.id === selectedEquipmentId));
    detailElement.scrollIntoView({ behavior: "smooth", block: "nearest" });
    return;
  }
  if (event.target.closest("[data-close-detail]")) {
    selectedEquipmentId = "";
    renderDetails(null);
    return;
  }
  const cancel = event.target.closest("[data-cancel-edit]");
  if (cancel) {
    setCatalogFormMode(cancel.dataset.cancelEdit);
    return;
  }
  const action = event.target.closest("[data-catalog-action]");
  if (!action || action.disabled) return;
  const [, verb, kind] = action.dataset.catalogAction.match(/^(edit|toggle)-(category|location)$/) || [];
  if (verb === "edit") editCatalogRecord(action, kind);
  if (verb === "toggle") void toggleCatalogRecord(action, kind);
});

for (const filter of [searchInput, lifecycleFilter, operationalFilter, categoryFilter, locationFilter]) {
  filter.addEventListener(filter === searchInput ? "input" : "change", renderEquipment);
}
refreshButton.addEventListener("click", () => void refreshDirectory());
await refreshDirectory();
await mountEquipmentAssurance(document.getElementById("equipment-assurance"), {
  session,
  getEquipmentRecords: () => equipmentRecords,
  refreshEquipment: refreshDirectory
});
await mountEquipmentBookings(document.getElementById("equipment-bookings"), {
  session,
  getEquipmentRecords: () => equipmentRecords,
  refreshEquipment: refreshDirectory
});
