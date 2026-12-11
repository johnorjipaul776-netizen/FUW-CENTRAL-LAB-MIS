import { collection, doc, getDoc, getDocs, query, where } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { httpsCallable } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-functions.js";
import { alertBox, badge, confirmDialog, emptyState, loadingState } from "../components/ui.js";
import { esc } from "../utils/dom.js";
import { db, functions } from "../config/firebase.js";
import { displayStatus, formatLagosDateTime } from "./equipment-model.js";

const CALLABLES = Object.freeze(Object.fromEntries([
  "recordEquipmentCommissioning", "activateEquipment", "setEquipmentQualification",
  "setEquipmentCalibrationRequirement", "submitEquipmentCalibration", "reviewEquipmentCalibration",
  "scheduleEquipmentMaintenance", "startEquipmentMaintenance", "completeEquipmentMaintenance",
  "verifyEquipmentMaintenance", "reportEquipmentFault", "resolveEquipmentFault",
  "recordEquipmentSafetyInspection", "applyEquipmentSafetyHold", "releaseEquipmentSafetyHold"
].map(name => [name, httpsCallable(functions, name)])));

const MANAGERS = new Set(["administrator", "director"]);
const TECHNICAL = new Set(["technician", "scientist", "senior_scientist"]);
const MAINTENANCE = new Set(["administrator", "director", "coordinator", ...TECHNICAL]);
const SAFETY = new Set(["administrator", "director", "safety_officer"]);
const HISTORY_COLLECTIONS = Object.freeze({
  commissioning: "equipmentCommissioningRecords",
  calibration: "equipmentCalibrationRecords",
  maintenance: "equipmentMaintenanceRecords",
  faults: "equipmentServiceRecords",
  inspections: "equipmentSafetyInspections",
  holds: "equipmentSafetyHolds"
});

function messageFor(error) {
  const code = String(error?.code || "").replace(/^functions\//, "");
  return ({
    unauthenticated: "Your session is no longer valid. Sign in again.",
    "permission-denied": "Your current profile or qualification does not permit this action.",
    "invalid-argument": "Review the required fields and correct invalid values.",
    "already-exists": "A conflicting equipment record already exists.",
    "failed-precondition": "The equipment or record state has changed or is incomplete. Refresh before retrying.",
    "not-found": "The selected record is no longer available.",
    unavailable: "The service is unavailable. Check the connection and refresh.",
    internal: "The server could not confirm the operation. Refresh the current record state before retrying."
  })[code] || "The operation could not be completed. Refresh and check the current record state.";
}

function dateValue(value) {
  if (typeof value?.toDate === "function") value = value.toDate();
  else if (typeof value?.seconds === "number") value = new Date(value.seconds * 1000);
  else if (!(value instanceof Date)) value = new Date(value);
  return Number.isFinite(value.getTime()) ? new Intl.DateTimeFormat("en-NG", {
    timeZone: "Africa/Lagos", dateStyle: "medium", timeStyle: "short"
  }).format(value) : "—";
}

function recordStatus(record) {
  return badge(displayStatus(record.state || record.outcome || record.status || "unknown"),
    ["accepted", "approved", "completed", "resolved", "passed", "current", "released"].includes(record.state || record.outcome || record.status) ? "success"
      : ["failed", "rejected", "open", "active", "in_progress", "pending_verification", "pending_review", "overdue"].includes(record.state || record.outcome || record.status) ? "warning" : "neutral");
}

export async function mountEquipmentAssurance(root, { session, getEquipmentRecords, refreshEquipment }) {
  if (!root || !session?.user?.uid || session.status !== "active") return;
  const role = session.role;
  const isManager = MANAGERS.has(role);
  const isTechnical = TECHNICAL.has(role);
  const isMaintenance = MAINTENANCE.has(role);
  const isSafety = SAFETY.has(role);
  root.innerHTML = `<section class="card stack equipment-assurance" aria-labelledby="assurance-heading">
    <div class="page-head"><div><h2 id="assurance-heading">Commissioning, Calibration, Maintenance and Safety</h2><p class="text-sm text-muted">All changes are validated and audited by server functions. Active restrictions are checked again by the booking service.</p></div><button class="btn btn--outline" type="button" data-assurance-refresh>Refresh records</button></div>
    <div data-assurance-feedback aria-live="polite"></div>
    <div class="field"><label for="assurance-equipment">Equipment record</label><select class="select" id="assurance-equipment"><option value="">Choose equipment</option></select></div>
    <p data-assurance-status class="text-sm text-muted">Select equipment to inspect its current controls and history.</p>
    ${isManager || isTechnical ? `<form class="card stack" data-assurance-form="commissioning"><h3>Commissioning acceptance</h3><p class="text-sm text-muted">Record all checks. Any failed check or poor condition prevents activation.</p><div class="equipment-grid equipment-grid--2">${[["identityVerified","Identity and asset code verified"],["installationComplete","Installation and setup complete"],["safetyInspectionPassed","Safety inspection passed"],["functionTestPassed","Function test passed"]].map(([name,label])=>`<label class="check-row"><input type="checkbox" name="${name}"><span>${esc(label)}</span></label>`).join("")}<div class="field"><label for="commissioning-condition">Observed condition</label><select class="select" id="commissioning-condition" name="condition" required><option value="">Select condition</option><option value="good">Good</option><option value="fair">Fair</option><option value="poor">Poor</option></select></div></div><div class="field"><label for="commissioning-notes">Notes (required for failed checks or poor condition)</label><textarea class="textarea" id="commissioning-notes" name="notes" maxlength="2000"></textarea></div><button class="btn btn--primary" type="submit">Record acceptance checks</button></form>` : ""}
    ${isManager ? `<div class="equipment-actions"><button class="btn btn--primary" type="button" data-assurance-action="activate" disabled>Activate equipment</button></div>
      <form class="card stack" data-assurance-form="qualification"><h3>Calibrator and reviewer qualifications</h3><div class="equipment-grid equipment-grid--2"><div class="field"><label for="qualification-uid">Technical staff UID</label><input class="input" id="qualification-uid" name="uid" maxlength="128" required></div><div class="field"><label for="qualification-kind">Qualification</label><select class="select" id="qualification-kind" name="qualification"><option value="calibrator">Calibrator</option><option value="reviewer">Calibration reviewer</option></select></div><div class="field"><label for="qualification-status">Action</label><select class="select" id="qualification-status" name="status"><option value="active">Grant</option><option value="revoked">Revoke</option></select></div><div class="field"><label for="qualification-reason">Reason (required to revoke)</label><input class="input" id="qualification-reason" name="reason" maxlength="1000"></div></div><button class="btn btn--primary" type="submit">Save qualification</button><div data-qualification-list>${loadingState()}</div></form>
      <form class="equipment-actions" data-assurance-form="calibration-requirement"><label class="check-row"><input type="checkbox" name="required"><span>Calibration is required before this equipment can be booked</span></label><button class="btn btn--outline" type="submit">Save calibration requirement</button></form>` : ""}
    ${isTechnical ? `<form class="card stack" data-assurance-form="calibration"><h3>Submit calibration</h3><div class="equipment-grid equipment-grid--2"><div class="field"><label for="calibration-date">Calibration date</label><input class="input" id="calibration-date" name="calibrationDate" type="date" required></div><div class="field"><label for="calibration-due">Next due date</label><input class="input" id="calibration-due" name="nextDueDate" type="date" required></div><div class="field"><label for="calibration-outcome">Outcome</label><select class="select" id="calibration-outcome" name="outcome"><option value="passed">Passed</option><option value="failed">Failed</option></select></div></div><div class="field"><label for="calibration-notes">Calibration notes (required on failure)</label><textarea class="textarea" id="calibration-notes" name="notes" maxlength="2000"></textarea></div><button class="btn btn--primary" type="submit">Submit calibration</button></form>
      <section class="card stack"><h3>Calibration review queue</h3><div data-calibration-review-list>${loadingState()}</div></section>` : ""}
    ${isMaintenance ? `<form class="card stack" data-assurance-form="maintenance-schedule"><h3>Schedule preventive or corrective maintenance</h3><div class="equipment-grid equipment-grid--2"><div class="field"><label for="maintenance-type">Type</label><select class="select" id="maintenance-type" name="maintenanceType"><option value="preventive">Preventive</option><option value="corrective">Corrective</option></select></div><div class="field"><label for="maintenance-date">Scheduled time (WAT)</label><input class="input" id="maintenance-date" name="scheduledFor" type="datetime-local" required></div></div><div class="field"><label for="maintenance-description">Work description</label><textarea class="textarea" id="maintenance-description" name="description" maxlength="2000" required></textarea></div><button class="btn btn--primary" type="submit">Schedule maintenance</button></form>` : ""}
    <form class="card stack" data-assurance-form="fault"><h3>Report equipment fault</h3><div class="equipment-grid equipment-grid--2"><div class="field"><label for="fault-severity">Severity</label><select class="select" id="fault-severity" name="severity"><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option><option value="critical">Critical</option></select></div><div class="field"><label for="fault-description">Fault or service issue</label><input class="input" id="fault-description" name="description" maxlength="2000" required></div></div><button class="btn btn--danger" type="submit">Report fault</button></form>
    ${isSafety ? `<form class="card stack" data-assurance-form="inspection"><h3>Safety inspection</h3><div class="field"><label for="safety-outcome">Outcome</label><select class="select" id="safety-outcome" name="outcome"><option value="passed">Passed</option><option value="failed">Failed (applies a hold)</option></select></div><div class="field"><label for="safety-findings">Findings (required on failure)</label><textarea class="textarea" id="safety-findings" name="findings" maxlength="2000"></textarea></div><button class="btn btn--primary" type="submit">Record inspection</button></form>
      <form class="card stack" data-assurance-form="hold"><h3>Apply safety hold</h3><div class="field"><label for="hold-reason">Reason</label><textarea class="textarea" id="hold-reason" name="reason" maxlength="2000" required></textarea></div><button class="btn btn--danger" type="submit">Apply hold</button></form>` : ""}
    <div class="grid grid--2 equipment-assurance__history"><section class="stack"><h3>Commissioning history</h3><div data-history="commissioning">${loadingState()}</div><h3>Calibration history</h3><div data-history="calibration">${loadingState()}</div><h3>Maintenance work history</h3><div data-history="maintenance">${loadingState()}</div></section><section class="stack"><h3>Fault and service history</h3><div data-history="faults">${loadingState()}</div><h3>Safety inspections</h3><div data-history="inspections">${loadingState()}</div><h3>Safety holds</h3><div data-history="holds">${loadingState()}</div></section></div>
  </section>`;

  const picker = root.querySelector("#assurance-equipment");
  const feedback = root.querySelector("[data-assurance-feedback]");
  const statusLine = root.querySelector("[data-assurance-status]");
  const pending = new Set();
  let records = Object.fromEntries(Object.keys(HISTORY_COLLECTIONS).map(key => [key, []]));
  let qualificationRecords = [];
  let ownQualification = {};

  function selectedEquipment() { return getEquipmentRecords().find(item => item.id === picker.value) || null; }
  function showFeedback(kind, title, message) { feedback.innerHTML = alertBox(kind, title, message); }

  function updatePicker() {
    const list = getEquipmentRecords();
    const previous = picker.value;
    picker.innerHTML = `<option value="">Choose equipment</option>${list.map(item => `<option value="${esc(item.id)}">${esc(`${item.assetCode || ""} ${item.name || "Equipment"}`.trim())}</option>`).join("")}`;
    if (list.some(item => item.id === previous)) picker.value = previous;
  }

  function renderStatus() {
    const equipment = selectedEquipment();
    const activate = root.querySelector('[data-assurance-action="activate"]');
    if (activate) activate.disabled = !equipment || equipment.lifecycleStatus !== "commissioning" || equipment.commissioningStatus !== "accepted";
    const requirement = root.querySelector('[data-assurance-form="calibration-requirement"]');
    if (requirement) requirement.elements.required.checked = equipment?.calibrationRequired === true;
    if (!equipment) { statusLine.textContent = "Select equipment to inspect its current controls and history."; return; }
    const facts = [`Lifecycle: ${displayStatus(equipment.lifecycleStatus)}`,
      `Operational: ${displayStatus(equipment.operationalStatus)}`,
      `Calibration: ${equipment.calibrationRequired === true ? displayStatus(equipment.calibrationStatus || "due") : "Not required"}`,
      `Active maintenance: ${Number(equipment.activeMaintenanceCount || 0)}`,
      `Open faults: ${Number(equipment.openServiceFaultCount || 0)}`,
      `Active safety holds: ${Number(equipment.activeSafetyHoldCount || 0)}`];
    statusLine.innerHTML = esc(facts.join(" · "));
  }

  function renderRecordList(key) {
    const target = root.querySelector(`[data-history="${key}"]`);
    const list = records[key] || [];
    if (!target) return;
    if (!list.length) { target.innerHTML = emptyState("No records", "No history is recorded for this equipment yet."); return; }
    target.innerHTML = `<div class="equipment-assurance__records">${list.map(item => {
      const id = item.id;
      const detail = item.description || item.findings || item.notes || item.reason || item.completionNotes || item.resolution || "";
      const date = item.performedAt || item.inspectedAt || item.reportedAt || item.createdAt || item.scheduledFor || item.appliedAt;
      const actions = [];
      if (key === "commissioning" && isManager && item.outcome === "accepted" && selectedEquipment()?.commissioningRecordId === id
        && selectedEquipment()?.lifecycleStatus === "commissioning") actions.push(`<button class="btn btn--primary" type="button" data-assurance-action="activate">Activate equipment</button>`);
      if (key === "calibration" && isTechnical && item.reviewStatus === "pending" && ownQualification.reviewerStatus === "active" && item.performedBy !== session.user.uid) {
        actions.push(`<button class="btn btn--primary" type="button" data-assurance-action="review-calibration" data-record-id="${esc(id)}" data-decision="accept">Accept calibration</button>`);
        actions.push(`<button class="btn btn--outline" type="button" data-assurance-action="review-calibration" data-record-id="${esc(id)}" data-decision="reject">Reject calibration</button>`);
      }
      if (key === "maintenance" && item.state === "scheduled" && isMaintenance) actions.push(`<button class="btn btn--primary" type="button" data-assurance-action="start-maintenance" data-record-id="${esc(id)}" data-version="${esc(item.version)}">Start work</button>`);
      if (key === "maintenance" && item.state === "in_progress" && (isTechnical || isManager)) actions.push(`<button class="btn btn--primary" type="button" data-assurance-action="complete-maintenance" data-record-id="${esc(id)}" data-version="${esc(item.version)}">Complete work</button>`);
      if (key === "maintenance" && item.state === "pending_verification" && isMaintenance && item.completedBy !== session.user.uid) actions.push(`<button class="btn btn--primary" type="button" data-assurance-action="verify-maintenance" data-record-id="${esc(id)}" data-version="${esc(item.version)}">Verify and close</button>`);
      if (key === "faults" && item.kind === "fault" && item.state === "open" && isMaintenance) actions.push(`<button class="btn btn--outline" type="button" data-assurance-action="resolve-fault" data-record-id="${esc(id)}" data-version="${esc(item.version)}">Resolve fault</button>`);
      if (key === "holds" && item.state === "active" && isSafety) actions.push(`<button class="btn btn--danger" type="button" data-assurance-action="release-hold" data-record-id="${esc(id)}">Verify and release</button>`);
      return `<article class="equipment-assurance__record"><div><strong>${esc(displayStatus(item.type || item.maintenanceType || item.outcome || item.kind || item.source || item.state || "record"))}</strong> ${recordStatus(item)}</div><p>${esc(detail || "No additional notes")}</p><p class="text-sm text-muted">${esc(dateValue(date))}${item.performedBy ? ` · Performed by ${esc(item.performedBy)}` : ""}${item.reviewedBy ? ` · Reviewed by ${esc(item.reviewedBy)}` : ""}</p>${actions.length ? `<div class="equipment-actions">${actions.join("")}</div>` : ""}</article>`;
    }).join("")}</div>`;
  }

  function renderQualificationList() {
    const target = root.querySelector("[data-qualification-list]");
    if (!target) return;
    if (!qualificationRecords.length) { target.innerHTML = emptyState("No qualifications", "No technical qualifications are recorded yet."); return; }
    target.innerHTML = `<div class="table-wrap"><table class="table"><thead><tr><th>Staff UID</th><th>Calibrator</th><th>Reviewer</th><th>Updated</th></tr></thead><tbody>${qualificationRecords.map(item => `<tr><td>${esc(item.uid)}</td><td>${badge(displayStatus(item.calibratorStatus), item.calibratorStatus === "active" ? "success" : "neutral")}</td><td>${badge(displayStatus(item.reviewerStatus), item.reviewerStatus === "active" ? "success" : "neutral")}</td><td>${esc(dateValue(item.updatedAt))}</td></tr>`).join("")}</tbody></table></div>`;
  }

  async function refreshRecords() {
    const equipment = selectedEquipment();
    if (!equipment) {
      for (const key of Object.keys(HISTORY_COLLECTIONS)) root.querySelector(`[data-history="${key}"]`).innerHTML = emptyState("Choose equipment", "Select equipment to view its records.");
      renderStatus();
      return;
    }
    for (const key of Object.keys(HISTORY_COLLECTIONS)) root.querySelector(`[data-history="${key}"]`).innerHTML = loadingState();
    try {
      const entries = await Promise.all(Object.entries(HISTORY_COLLECTIONS).map(async ([key, name]) => {
        const snapshot = await getDocs(query(collection(db, name), where("equipmentId", "==", equipment.id)));
        return [key, snapshot.docs.map(item => ({ ...item.data(), id: item.id }))];
      }));
      records = Object.fromEntries(entries);
      for (const list of Object.values(records)) list.sort((a, b) => String(dateValue(b.createdAt || b.performedAt || b.inspectedAt || b.reportedAt || b.appliedAt)).localeCompare(String(dateValue(a.createdAt || a.performedAt || a.inspectedAt || a.reportedAt || a.appliedAt))));
      for (const key of Object.keys(HISTORY_COLLECTIONS)) renderRecordList(key);
      const qualificationRef = doc(db, "equipmentQualifications", session.user.uid);
      const qualificationSnapshot = await getDoc(qualificationRef);
      ownQualification = qualificationSnapshot.exists() ? qualificationSnapshot.data() : {};
      const reviewList = root.querySelector("[data-calibration-review-list]");
      if (reviewList) {
        const waiting = records.calibration.filter(item => item.reviewStatus === "pending");
        reviewList.innerHTML = waiting.length ? waiting.map(item => `<article class="equipment-assurance__record"><strong>${esc(item.id)}</strong> ${recordStatus(item)}<p>Performed by ${esc(item.performedBy || "Unknown")} · ${esc(displayStatus(item.outcome))} · Due ${esc(dateValue(item.nextDueAt))}</p></article>`).join("") : emptyState("No calibration reviews pending", "No calibration records currently await review.");
      }
      if (isManager) {
        const qualificationSnapshotAll = await getDocs(collection(db, "equipmentQualifications"));
        qualificationRecords = qualificationSnapshotAll.docs.map(item => ({ ...item.data(), id: item.id }));
        renderQualificationList();
      }
      renderStatus();
    } catch (error) {
      for (const key of Object.keys(HISTORY_COLLECTIONS)) root.querySelector(`[data-history="${key}"]`).innerHTML = alertBox("danger", "Unable to load equipment history", messageFor(error));
      showFeedback("danger", "History unavailable", messageFor(error));
    }
  }

  async function runAction(key, button, action) {
    if (pending.has(key)) return;
    pending.add(key);
    if (button) button.disabled = true;
    try {
      await action();
      showFeedback("success", "Equipment record updated", "The server accepted the change and wrote its history and audit record.");
      await Promise.all([refreshEquipment(), refreshRecords()]);
    } catch (error) {
      showFeedback("warning", "Equipment update not confirmed", `${messageFor(error)} Refresh records before retrying.`);
    } finally {
      pending.delete(key);
      if (button?.isConnected) button.disabled = false;
    }
  }

  async function submitForm(form) {
    if (pending.has(form.dataset.assuranceForm) || !form.reportValidity()) return;
    const equipment = selectedEquipment();
    if (!equipment) { showFeedback("danger", "Equipment required", "Choose an equipment record first."); return; }
    const values = new FormData(form);
    const kind = form.dataset.assuranceForm;
    const payload = { equipmentId: equipment.id, expectedVersion: equipment.version };
    if (kind === "commissioning") {
      payload.checks = Object.fromEntries(["identityVerified", "installationComplete", "safetyInspectionPassed", "functionTestPassed"].map(field => [field, form.elements[field].checked]));
      payload.condition = String(values.get("condition") || ""); payload.notes = String(values.get("notes") || "").trim();
      if ((!Object.values(payload.checks).every(Boolean) || payload.condition === "poor") && !payload.notes) { showFeedback("danger", "Notes required", "Document why a check failed or the condition is poor."); return; }
      await CALLABLES.recordEquipmentCommissioning(payload);
    } else if (kind === "qualification") {
      payload.uid = String(values.get("uid") || "").trim(); payload.qualification = String(values.get("qualification") || "");
      payload.status = String(values.get("status") || ""); payload.reason = String(values.get("reason") || "").trim();
      await CALLABLES.setEquipmentQualification(payload);
    } else if (kind === "calibration-requirement") {
      payload.required = Boolean(form.elements.required.checked);
      await CALLABLES.setEquipmentCalibrationRequirement(payload);
    } else if (kind === "calibration") {
      payload.calibrationDate = String(values.get("calibrationDate") || ""); payload.nextDueDate = String(values.get("nextDueDate") || "");
      payload.outcome = String(values.get("outcome") || ""); payload.notes = String(values.get("notes") || "").trim();
      if (payload.outcome === "failed" && !payload.notes) { showFeedback("danger", "Notes required", "Explain the failed calibration result."); return; }
      await CALLABLES.submitEquipmentCalibration(payload);
    } else if (kind === "maintenance-schedule") {
      payload.maintenanceType = String(values.get("maintenanceType") || ""); payload.scheduledFor = String(values.get("scheduledFor") || "");
      payload.description = String(values.get("description") || "").trim();
      await CALLABLES.scheduleEquipmentMaintenance(payload);
    } else if (kind === "fault") {
      payload.severity = String(values.get("severity") || ""); payload.description = String(values.get("description") || "").trim();
      await CALLABLES.reportEquipmentFault(payload);
    } else if (kind === "inspection") {
      payload.outcome = String(values.get("outcome") || ""); payload.findings = String(values.get("findings") || "").trim();
      if (payload.outcome === "failed" && !payload.findings) { showFeedback("danger", "Findings required", "Document the unsafe finding."); return; }
      await CALLABLES.recordEquipmentSafetyInspection(payload);
    } else if (kind === "hold") {
      payload.reason = String(values.get("reason") || "").trim();
      await CALLABLES.applyEquipmentSafetyHold(payload);
    }
    form.reset();
  }

  picker.addEventListener("change", () => { renderStatus(); void refreshRecords(); });
  root.querySelector("[data-assurance-refresh]").addEventListener("click", () => {
    updatePicker(); void refreshEquipment().then(refreshRecords);
  });
  root.addEventListener("submit", event => {
    const form = event.target.closest("[data-assurance-form]");
    if (!form) return;
    event.preventDefault();
    void runAction(`form:${form.dataset.assuranceForm}`, form.querySelector('[type="submit"]'), () => submitForm(form));
  });
  root.addEventListener("click", async event => {
    const button = event.target.closest("[data-assurance-action]");
    if (!button || button.disabled) return;
    const action = button.dataset.assuranceAction;
    const equipment = selectedEquipment();
    if (action === "activate") {
      if (!equipment) return;
      const confirmed = await confirmDialog({ title: "Activate equipment?", message: "Activation is allowed only after accepted commissioning checks. The server verifies the latest commissioning record.", confirmLabel: "Activate" });
      if (!confirmed) return;
      return void runAction("activate", button, () => CALLABLES.activateEquipment({ equipmentId: equipment.id, expectedVersion: equipment.version }));
    }
    const recordId = button.dataset.recordId;
    const version = Number(button.dataset.version);
    if (action === "review-calibration") {
      const decision = button.dataset.decision;
      const notes = decision === "reject" ? window.prompt("Reason for rejecting this calibration:") : window.prompt("Review notes (optional):") || "";
      if (decision === "reject" && !String(notes || "").trim()) return;
      return void runAction(`calibration:${recordId}`, button, () => CALLABLES.reviewEquipmentCalibration({ calibrationId: recordId, decision, notes: String(notes || "").trim() }));
    }
    if (action === "start-maintenance") {
      const ok = await confirmDialog({ title: "Start maintenance?", message: "The equipment will be blocked from booking until work is completed and verified.", confirmLabel: "Start work" });
      if (ok) return void runAction(`maintenance:${recordId}`, button, () => CALLABLES.startEquipmentMaintenance({ maintenanceId: recordId, expectedVersion: version }));
    }
    if (action === "complete-maintenance") {
      const notes = window.prompt("Describe work completed:");
      if (!String(notes || "").trim()) return;
      return void runAction(`maintenance:${recordId}`, button, () => CALLABLES.completeEquipmentMaintenance({ maintenanceId: recordId, expectedVersion: version, completionNotes: String(notes).trim() }));
    }
    if (action === "verify-maintenance") {
      const decision = await confirmDialog({ title: "Verify maintenance passed?", message: "Choose Continue to mark verification as passed. Cancel leaves the work awaiting verification.", confirmLabel: "Passed" });
      const verificationNotes = window.prompt("Verification notes (required if verification fails):") || "";
      const finalDecision = decision ? "pass" : "fail";
      if (finalDecision === "fail" && !verificationNotes.trim()) return;
      return void runAction(`maintenance:${recordId}`, button, () => CALLABLES.verifyEquipmentMaintenance({ maintenanceId: recordId, expectedVersion: version, decision: finalDecision, verificationNotes: verificationNotes.trim() }));
    }
    if (action === "resolve-fault") {
      const resolution = window.prompt("Describe the fault resolution:");
      if (!String(resolution || "").trim()) return;
      return void runAction(`fault:${recordId}`, button, () => CALLABLES.resolveEquipmentFault({ faultId: recordId, expectedVersion: version, resolution: String(resolution).trim() }));
    }
    if (action === "release-hold") {
      const verification = window.prompt("Describe the safety verification:");
      if (!String(verification || "").trim()) return;
      const reason = window.prompt("Reason for releasing this hold:");
      if (!String(reason || "").trim()) return;
      const verificationOutcome = await confirmDialog({ title: "Verification passed?", message: "Confirm only if the equipment is safe for operation.", confirmLabel: "Safe", danger: false }) ? "safe" : "unsafe";
      const confirmed = await confirmDialog({ title: "Release safety hold?", message: `The hold will be released with verification outcome ${verificationOutcome}. Unsafe verification leaves the equipment out of service.`, confirmLabel: "Release hold", danger: verificationOutcome === "unsafe" });
      if (!confirmed) return;
      const hold = records.holds.find(item => item.id === recordId);
      const equipmentVersion = equipment?.version;
      return void runAction(`hold:${recordId}`, button, () => CALLABLES.releaseEquipmentSafetyHold({ holdId: recordId, expectedVersion: equipmentVersion, verificationOutcome, verification: String(verification).trim(), reason: String(reason).trim() }));
    }
  });

  updatePicker();
  const initialEquipment = getEquipmentRecords()[0]?.id || "";
  if (initialEquipment) picker.value = initialEquipment;
  await refreshRecords();
}
