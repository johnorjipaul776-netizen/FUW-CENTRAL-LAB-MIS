import { collection, getDocs, query, where } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { httpsCallable } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-functions.js";
import { alertBox, badge, confirmDialog, emptyState, loadingState } from "../components/ui.js";
import { esc } from "../utils/dom.js";
import { db, functions } from "../config/firebase.js";
import { canDecideBooking, canManageEquipmentSupervisors, displayStatus, formatLagosDateTime,
  isBookableEquipment, requiresBookingSupervisor } from "./equipment-model.js";

const bookingCalls = Object.freeze({
  request: httpsCallable(functions, "requestEquipmentBooking"),
  decide: httpsCallable(functions, "decideEquipmentBooking"),
  requestExtension: httpsCallable(functions, "requestEquipmentBookingExtension"),
  decideExtension: httpsCallable(functions, "decideEquipmentBookingExtension"),
  cancel: httpsCallable(functions, "cancelEquipmentBooking"),
  setSupervisor: httpsCallable(functions, "setEquipmentSupervisor"),
  listSupervisors: httpsCallable(functions, "listEquipmentSupervisors")
});

const MANAGERS = new Set(["administrator", "director", "coordinator"]);
const SUPERVISORS = new Set(["senior_scientist", "scientist"]);

function friendlyError(error) {
  const code = String(error?.code || "").replace(/^functions\//, "");
  const messages = {
    unauthenticated: "Your session is no longer valid. Sign in again.",
    "permission-denied": "Your current profile is not authorized for this action.",
    "invalid-argument": "Review the entered booking details and try again.",
    "already-exists": "This time overlaps a pending or approved booking.",
    "failed-precondition": "The booking or equipment state has changed. Refresh and review the current details.",
    "not-found": "The selected booking or equipment is no longer available.",
    unavailable: "The service is unavailable. Refresh before retrying.",
    internal: "The server could not confirm the request. Refresh the booking list before retrying."
  };
  return messages[code] || "The request could not be completed. Refresh and check the current booking state before retrying.";
}

function timestampMillis(value) {
  if (typeof value?.toMillis === "function") return value.toMillis();
  if (typeof value?.toDate === "function") return value.toDate().getTime();
  if (typeof value?.seconds === "number") return value.seconds * 1000;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

function statusKind(state) {
  return ({ approved: "success", pending_approval: "warning", rejected: "danger", cancelled: "neutral" })[state] || "neutral";
}

function canCancel(booking, session) {
  const active = ["pending_approval", "approved"].includes(booking.state) && timestampMillis(booking.endAt) > Date.now();
  const own = booking.requesterUid === session.user.uid;
  const manager = ["administrator", "director", "coordinator"].includes(session.role);
  return active && (own || manager);
}

function renderBookingCard(booking, session, area) {
  const decide = area === "queue" && booking.state === "pending_approval" && canDecideBooking(session.role, booking, session.user.uid);
  const cancel = canCancel(booking, session);
  return `<article class="equipment-booking-card">
    <div class="equipment-booking-card__head"><div><h4>${esc(booking.equipmentName || "Equipment")}</h4><span class="mono">${esc(booking.assetCode || booking.equipmentId || "")}</span></div>${badge(displayStatus(booking.state), statusKind(booking.state))}</div>
    <p>${esc(booking.purpose || "No purpose provided")}</p>
    <dl class="equipment-booking-times"><div><dt>From (WAT)</dt><dd>${esc(formatLagosDateTime(booking.startAt))}</dd></div><div><dt>Until (WAT)</dt><dd>${esc(formatLagosDateTime(booking.endAt))}</dd></div></dl>
    ${booking.supervisorName ? `<p class="text-sm text-muted">Supervised by ${esc(booking.supervisorName)}</p>` : ""}
    ${booking.pendingExtensionEndAt ? `<p class="text-sm">Extension requested until ${esc(formatLagosDateTime(booking.pendingExtensionEndAt))}</p>` : ""}
    <div class="equipment-actions"><button class="btn btn--outline" type="button" data-booking-action="details" data-booking-id="${esc(booking.id)}">Details and history</button>
      ${decide ? `<button class="btn btn--primary" type="button" data-booking-action="approve" data-booking-id="${esc(booking.id)}">Approve</button><button class="btn btn--outline" type="button" data-booking-action="reject" data-booking-id="${esc(booking.id)}">Reject</button>` : ""}
      ${cancel ? `<button class="btn btn--danger" type="button" data-booking-action="cancel" data-booking-id="${esc(booking.id)}">Cancel booking</button>` : ""}</div>
  </article>`;
}

export async function mountEquipmentBookings(root, { session, getEquipmentRecords, refreshEquipment }) {
  if (!root || !session?.user?.uid) return;
  const role = session.role;
  const isManager = MANAGERS.has(role);
  const isSupervisor = SUPERVISORS.has(role);
  const managerSupervisors = session.status === "active" && canManageEquipmentSupervisors(role);
  root.innerHTML = `
    <section class="card stack equipment-bookings" id="bookings" aria-labelledby="equipment-bookings-heading">
      <div class="page-head"><div><h2 id="equipment-bookings-heading">Equipment Bookings</h2><p class="text-sm text-muted">Requests are checked against current equipment status and schedule conflicts by the server. Times are interpreted as Nigeria time (WAT, Africa/Lagos).</p></div><button class="btn btn--outline" type="button" data-bookings-refresh>Refresh bookings</button></div>
      <div data-bookings-feedback aria-live="polite"></div>
      <form class="card stack" data-booking-request-form>
        <h3>Request equipment</h3>
        <div class="equipment-grid equipment-grid--2">
          <div class="field"><label for="booking-equipment">Equipment</label><select class="select" id="booking-equipment" name="equipmentId" required><option value="">Choose eligible equipment</option></select></div>
          <div class="field"><label for="booking-supervisor">Designated supervisor${requiresBookingSupervisor(role) ? " (required)" : " (optional)"}</label><select class="select" id="booking-supervisor" name="supervisorUid"${requiresBookingSupervisor(role) ? " required" : ""} disabled><option value="">Choose equipment first</option></select></div>
          <div class="field"><label for="booking-start">Start time (WAT)</label><input class="input" id="booking-start" name="startAt" type="datetime-local" required></div>
          <div class="field"><label for="booking-end">End time (WAT)</label><input class="input" id="booking-end" name="endAt" type="datetime-local" required></div>
        </div>
        <div class="field"><label for="booking-purpose">Purpose</label><textarea class="textarea" id="booking-purpose" name="purpose" maxlength="1000" required></textarea></div>
        <p class="text-sm text-muted">Students and researchers must select an active designated supervisor. A request is pending until an authorized coordinator or designated supervisor reviews it. Initial bookings are limited to eight hours.</p>
        <button class="btn btn--primary" type="submit">Submit booking request</button>
      </form>
      ${managerSupervisors ? `<section class="card stack"><h3>Designated equipment supervisors</h3><p class="text-sm text-muted">Only active senior scientists and scientists can be designated. The server checks eligibility.</p>
        <form class="equipment-grid equipment-grid--2" data-supervisor-form><div class="field"><label for="supervisor-equipment">Equipment</label><select class="select" id="supervisor-equipment" name="equipmentId" required></select></div><div class="field"><label for="supervisor-uid">Staff UID</label><input class="input" id="supervisor-uid" name="supervisorUid" maxlength="128" required autocomplete="off"></div><div class="equipment-actions"><button class="btn btn--primary" type="submit">Designate supervisor</button><button class="btn btn--outline" type="button" data-supervisor-action="revoke">Revoke designation</button></div></form>
        <div data-supervisor-list aria-live="polite"></div></section>` : ""}
      <section class="stack"><h3>My bookings</h3><div data-my-bookings>${loadingState()}</div></section>
      ${isManager || isSupervisor ? `<section class="stack"><h3>Approval queue</h3><p class="text-sm text-muted">Pending requests only. Administrators and directors can review the queue; coordinator or designated supervisor approval is required to decide.</p><div data-approval-queue>${loadingState()}</div></section>` : ""}
      <section class="card stack" data-booking-detail hidden aria-live="polite"></section>
    </section>`;

  const feedback = root.querySelector("[data-bookings-feedback]");
  const myList = root.querySelector("[data-my-bookings]");
  const queue = root.querySelector("[data-approval-queue]");
  const detail = root.querySelector("[data-booking-detail]");
  const requestForm = root.querySelector("[data-booking-request-form]");
  const equipmentSelect = root.querySelector("#booking-equipment");
  const supervisorSelect = root.querySelector("#booking-supervisor");
  const supervisorForm = root.querySelector("[data-supervisor-form]");
  const pendingActions = new Set();
  let myBookings = [];
  let queueBookings = [];
  let supervisorChoices = [];

  function showFeedback(kind, title, message) {
    feedback.innerHTML = alertBox(kind, title, message);
  }

  function updateEquipmentOptions() {
    const records = getEquipmentRecords().filter(isBookableEquipment);
    const previous = equipmentSelect.value;
    equipmentSelect.innerHTML = `<option value="">Choose eligible equipment</option>${records.map(record => `<option value="${esc(record.id)}">${esc(`${record.assetCode || ""} ${record.name || "Equipment"}`.trim())}</option>`).join("")}`;
    if (records.some(record => record.id === previous)) equipmentSelect.value = previous;
    if (supervisorForm) {
      const managerEquipment = getEquipmentRecords();
      const select = supervisorForm.elements.equipmentId;
      const prior = select.value;
      select.innerHTML = `<option value="">Choose equipment</option>${managerEquipment.map(record => `<option value="${esc(record.id)}">${esc(`${record.assetCode || ""} ${record.name || "Equipment"}`.trim())}</option>`).join("")}`;
      if (managerEquipment.some(record => record.id === prior)) select.value = prior;
    }
  }

  async function loadSupervisorChoices(equipmentId) {
    supervisorChoices = [];
    if (!equipmentId) {
      supervisorSelect.innerHTML = '<option value="">Choose equipment first</option>';
      supervisorSelect.disabled = true;
      return;
    }
    supervisorSelect.disabled = true;
    supervisorSelect.innerHTML = '<option value="">Loading supervisors…</option>';
    try {
      const response = await bookingCalls.listSupervisors({ equipmentId });
      supervisorChoices = Array.isArray(response.data?.supervisors) ? response.data.supervisors : [];
      supervisorSelect.innerHTML = `<option value="">${supervisorChoices.length ? "Choose a designated supervisor" : "No active designated supervisors"}</option>${supervisorChoices.map(item => `<option value="${esc(item.uid)}">${esc(item.displayName)} (${esc(displayStatus(item.role))})</option>`).join("")}`;
      supervisorSelect.disabled = supervisorChoices.length === 0;
    } catch {
      supervisorSelect.innerHTML = '<option value="">Unable to load supervisors</option>';
      supervisorSelect.disabled = true;
      showFeedback("danger", "Unable to load supervisors", friendlyError({ code: "unavailable" }));
    }
  }

  function renderLists() {
    myList.innerHTML = myBookings.length ? myBookings.map(booking => renderBookingCard(booking, session, "mine")).join("")
      : emptyState("No bookings yet", "Your equipment requests and booking history will appear here.");
    if (queue) {
      const pending = queueBookings.filter(item => item.requesterUid !== session.user.uid
        && (item.state === "pending_approval" || (item.state === "approved" && Boolean(item.pendingExtensionId))));
      queue.innerHTML = pending.length ? pending.map(booking => renderBookingCard(booking, session, "queue")).join("")
        : emptyState("No pending approvals", "There are no booking requests awaiting review for your access scope.");
    }
  }

  async function refreshBookings() {
    myList.innerHTML = loadingState();
    if (queue) queue.innerHTML = loadingState();
    const myQuery = query(collection(db, "equipmentBookings"), where("requesterUid", "==", session.user.uid));
    const queueQuery = queue ? (isManager
      ? collection(db, "equipmentBookings")
      : query(collection(db, "equipmentBookings"), where("supervisorUid", "==", session.user.uid))) : null;
    try {
      const [mine, approvals] = await Promise.all([
        getDocs(myQuery),
        queueQuery ? getDocs(queueQuery) : Promise.resolve({ docs: [] })
      ]);
      myBookings = mine.docs.map(item => ({ ...item.data(), id: item.id }));
      queueBookings = approvals.docs.map(item => ({ ...item.data(), id: item.id }));
      myBookings.sort((a, b) => timestampMillis(b.requestedAt) - timestampMillis(a.requestedAt));
      queueBookings.sort((a, b) => timestampMillis(a.startAt) - timestampMillis(b.startAt));
      renderLists();
    } catch (error) {
      myList.innerHTML = alertBox("danger", "Unable to load bookings", friendlyError(error));
      if (queue) queue.innerHTML = alertBox("danger", "Unable to load approval queue", friendlyError(error));
    }
  }

  async function loadBookingDetail(bookingId) {
    const booking = [...myBookings, ...queueBookings].find(item => item.id === bookingId);
    if (!booking) return;
    detail.hidden = false;
    detail.innerHTML = loadingState();
    try {
      const readRelated = async collectionName => {
        const records = collection(db, collectionName);
        if (isManager) return (await getDocs(query(records, where("bookingId", "==", bookingId)))).docs;
        const own = getDocs(query(records, where("bookingId", "==", bookingId), where("requesterUid", "==", session.user.uid)));
        const supervised = getDocs(query(records, where("bookingId", "==", bookingId), where("supervisorUid", "==", session.user.uid)));
        const snapshots = await Promise.all([own, supervised]);
        return [...new Map(snapshots.flatMap(snapshot => snapshot.docs).map(item => [item.id, item])).values()];
      };
      const [eventDocs, extensionDocs] = await Promise.all([
        readRelated("equipmentBookingEvents"), readRelated("equipmentBookingExtensions")
      ]);
      const events = eventDocs.map(item => ({ ...item.data(), id: item.id }))
        .sort((a, b) => timestampMillis(a.createdAt) - timestampMillis(b.createdAt));
      const extensions = extensionDocs.map(item => ({ ...item.data(), id: item.id }));
      const pendingExtension = extensions.find(item => item.state === "pending_approval");
      const ownsBooking = booking.requesterUid === session.user.uid;
      const canDecide = booking.state === "pending_approval" && canDecideBooking(role, booking, session.user.uid);
      const canDecideExtension = Boolean(pendingExtension && booking.state === "approved"
        && timestampMillis(booking.endAt) > Date.now() && canDecideBooking(role, booking, session.user.uid));
      const canExtend = ownsBooking && booking.state === "approved" && timestampMillis(booking.endAt) > Date.now() && !pendingExtension;
      const eventRows = events.length ? events.map(item => {
        const reason = item.details?.reason || item.details?.rejectionReason || "";
        return `<li><strong>${esc(displayStatus(item.type))}</strong><span>${esc(formatLagosDateTime(item.createdAt))}</span>${item.actorRole ? `<span class="text-sm text-muted">${esc(displayStatus(item.actorRole))}</span>` : ""}${reason ? `<p>${esc(reason)}</p>` : ""}</li>`;
      }).join("") : "<li>No event history available.</li>";
      const extensionDetails = extensions.map(item => `<li>${esc(displayStatus(item.state))}: ${esc(formatLagosDateTime(item.currentEndAt))} → ${esc(formatLagosDateTime(item.requestedEndAt))}${item.reason ? ` — ${esc(item.reason)}` : ""}</li>`).join("");
      detail.innerHTML = `<div class="equipment-detail__head"><div><h3>Booking details</h3><p class="mono">${esc(booking.id)}</p></div><button class="btn btn--outline" type="button" data-booking-action="close-detail">Close</button></div>
        <dl class="equipment-detail__grid"><div><dt>Equipment</dt><dd>${esc(booking.equipmentName || booking.equipmentId)}</dd></div><div><dt>Requester</dt><dd>${esc(booking.requesterRole ? displayStatus(booking.requesterRole) : "User")} ${ownsBooking ? "(you)" : ""}</dd></div><div><dt>State</dt><dd>${badge(displayStatus(booking.state), statusKind(booking.state))}</dd></div><div><dt>Purpose</dt><dd>${esc(booking.purpose || "—")}</dd></div><div><dt>Start</dt><dd>${esc(formatLagosDateTime(booking.startAt))}</dd></div><div><dt>End</dt><dd>${esc(formatLagosDateTime(booking.endAt))}</dd></div><div><dt>Supervisor</dt><dd>${esc(booking.supervisorName || "Not assigned")}</dd></div></dl>
        ${pendingExtension ? `<div class="alert alert--warning" role="status">${timestampMillis(booking.endAt) > Date.now()
          ? `Extension review pending until ${esc(formatLagosDateTime(pendingExtension.requestedEndAt))}.`
          : "The booking has completed while its extension request was still pending. No decision is available after completion; administrator follow-up is required."}</div>` : ""}
        <div class="equipment-actions">${canDecide ? `<button class="btn btn--primary" type="button" data-booking-action="approve" data-booking-id="${esc(booking.id)}">Approve</button><button class="btn btn--outline" type="button" data-booking-action="reject" data-booking-id="${esc(booking.id)}">Reject</button>` : ""}
        ${canDecideExtension ? `<button class="btn btn--primary" type="button" data-booking-action="approve-extension" data-booking-id="${esc(booking.id)}" data-extension-id="${esc(pendingExtension.id)}">Approve extension</button><button class="btn btn--outline" type="button" data-booking-action="reject-extension" data-booking-id="${esc(booking.id)}" data-extension-id="${esc(pendingExtension.id)}">Reject extension</button>` : ""}</div>
        ${canExtend ? `<form class="stack" data-extension-form data-booking-id="${esc(booking.id)}"><h4>Request an extension</h4><div class="field"><label for="extension-end-${esc(booking.id)}">Requested end time (WAT)</label><input class="input" type="datetime-local" id="extension-end-${esc(booking.id)}" name="requestedEndAt" required></div><div class="field"><label for="extension-reason-${esc(booking.id)}">Reason</label><textarea class="textarea" id="extension-reason-${esc(booking.id)}" name="reason" maxlength="1000" required></textarea></div><button class="btn btn--primary" type="submit">Request extension</button></form>` : ""}
        ${canCancel(booking, session) ? `<button class="btn btn--danger" type="button" data-booking-action="cancel" data-booking-id="${esc(booking.id)}">Cancel booking</button>` : ""}
        <section><h4>Extension history</h4>${extensionDetails ? `<ul class="equipment-history">${extensionDetails}</ul>` : emptyState("No extensions", "No extension requests have been made.")}</section>
        <section><h4>Booking history</h4><ol class="equipment-history">${eventRows}</ol></section>`;
    } catch (error) {
      detail.innerHTML = `${alertBox("danger", "Unable to load booking history", friendlyError(error))}<button class="btn btn--outline" type="button" data-booking-action="close-detail">Close</button>`;
    }
  }

  async function refreshAssignments() {
    if (!supervisorForm) return;
    const target = root.querySelector("[data-supervisor-list]");
    const equipmentId = supervisorForm.elements.equipmentId.value;
    if (!equipmentId) { target.innerHTML = emptyState("Choose equipment", "Current designations will be shown here."); return; }
    target.innerHTML = loadingState();
    try {
      const snapshot = await getDocs(query(collection(db, "equipmentSupervisorAssignments"), where("equipmentId", "==", equipmentId)));
      const rows = snapshot.docs.map(item => ({ ...item.data(), id: item.id }));
      target.innerHTML = rows.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>Supervisor</th><th>Role at designation</th><th>Status</th></tr></thead><tbody>${rows.map(item => `<tr><td>${esc(item.supervisorName || item.supervisorUid)}</td><td>${esc(displayStatus(item.supervisorRole))}</td><td>${badge(displayStatus(item.status), item.status === "active" ? "success" : "neutral")}</td></tr>`).join("")}</tbody></table></div>`
        : emptyState("No supervisor designations", "Designate an active senior scientist or scientist above.");
    } catch (error) {
      target.innerHTML = alertBox("danger", "Unable to load designations", friendlyError(error));
    }
  }

  equipmentSelect.addEventListener("change", () => void loadSupervisorChoices(equipmentSelect.value));
  root.querySelector("[data-bookings-refresh]").addEventListener("click", () => void refreshBookings());
  requestForm.addEventListener("submit", async event => {
    event.preventDefault();
    if (pendingActions.has("request") || !requestForm.reportValidity()) return;
    const form = new FormData(requestForm);
    const equipmentId = String(form.get("equipmentId") || "");
    const supervisorUid = String(form.get("supervisorUid") || "");
    if (!isBookableEquipment(getEquipmentRecords().find(item => item.id === equipmentId))) {
      showFeedback("danger", "Equipment unavailable", "Refresh and select equipment that is active and operational.");
      return;
    }
    if (requiresBookingSupervisor(role) && !supervisorUid) {
      showFeedback("danger", "Supervisor required", "Select an active designated supervisor before submitting.");
      return;
    }
    pendingActions.add("request");
    for (const control of requestForm.elements) control.disabled = true;
    try {
      await bookingCalls.request({ equipmentId, supervisorUid: supervisorUid || null,
        startAt: String(form.get("startAt") || ""), endAt: String(form.get("endAt") || ""),
        purpose: String(form.get("purpose") || "").trim() });
      requestForm.reset();
      supervisorSelect.innerHTML = '<option value="">Choose equipment first</option>';
      supervisorSelect.disabled = true;
      showFeedback("success", "Request submitted", "Your request is pending authorized approval. The booking is not confirmed until it is approved.");
      await Promise.all([refreshBookings(), refreshEquipment()]);
    } catch (error) {
      showFeedback("warning", "Booking request not confirmed", `${friendlyError(error)} Check My Bookings before submitting the request again.`);
    } finally {
      pendingActions.delete("request");
      for (const control of requestForm.elements) control.disabled = false;
      updateEquipmentOptions();
      supervisorSelect.disabled = !equipmentSelect.value || supervisorChoices.length === 0;
    }
  });

  if (supervisorForm) {
    supervisorForm.addEventListener("change", () => void refreshAssignments());
    supervisorForm.addEventListener("submit", async event => {
      event.preventDefault();
      if (pendingActions.has("supervisor") || !supervisorForm.reportValidity()) return;
      pendingActions.add("supervisor");
      const button = supervisorForm.querySelector('[type="submit"]');
      button.disabled = true;
      try {
        await bookingCalls.setSupervisor({ equipmentId: supervisorForm.elements.equipmentId.value,
          supervisorUid: supervisorForm.elements.supervisorUid.value.trim(), action: "designate" });
        supervisorForm.elements.supervisorUid.value = "";
        showFeedback("success", "Supervisor designated", "The server accepted the designation.");
        await refreshAssignments();
      } catch (error) { showFeedback("danger", "Unable to designate supervisor", friendlyError(error)); }
      finally { pendingActions.delete("supervisor"); button.disabled = false; }
    });
  }

  root.addEventListener("submit", async event => {
    const form = event.target.closest("[data-extension-form]");
    if (!form) return;
    event.preventDefault();
    const bookingId = form.dataset.bookingId;
    const key = `extension:${bookingId}`;
    if (pendingActions.has(key) || !form.reportValidity()) return;
    pendingActions.add(key);
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    const values = new FormData(form);
    try {
      await bookingCalls.requestExtension({ bookingId, requestedEndAt: String(values.get("requestedEndAt") || ""), reason: String(values.get("reason") || "").trim() });
      showFeedback("success", "Extension submitted", "The extension is pending authorized approval; the currently approved end time remains in effect until then.");
      await refreshBookings();
      await loadBookingDetail(bookingId);
    } catch (error) { showFeedback("warning", "Extension request not confirmed", `${friendlyError(error)} Check the booking details before retrying.`); }
    finally { pendingActions.delete(key); }
  });

  root.addEventListener("click", async event => {
    const button = event.target.closest("[data-booking-action], [data-supervisor-action]");
    if (!button || button.disabled) return;
    const action = button.dataset.bookingAction || button.dataset.supervisorAction;
    if (action === "close-detail") { detail.hidden = true; detail.replaceChildren(); return; }
    if (action === "details") { await loadBookingDetail(button.dataset.bookingId); detail.scrollIntoView({ behavior: "smooth", block: "nearest" }); return; }
    if (action === "revoke") {
      const equipmentId = supervisorForm?.elements.equipmentId.value;
      const supervisorUid = supervisorForm?.elements.supervisorUid.value.trim();
      if (!equipmentId || !supervisorUid) { showFeedback("danger", "Supervisor UID required", "Enter the designated staff UID and select equipment before revoking."); return; }
      const yes = await confirmDialog({ title: "Revoke supervisor designation?", message: "This supervisor will no longer be able to decide new booking requests for this equipment.", confirmLabel: "Revoke", danger: true });
      if (!yes || pendingActions.has("supervisor")) return;
      pendingActions.add("supervisor"); button.disabled = true;
      try {
        await bookingCalls.setSupervisor({ equipmentId, supervisorUid, action: "revoke" });
        supervisorForm.elements.supervisorUid.value = "";
        showFeedback("success", "Designation revoked", "The server accepted the revocation. Existing booking history is preserved.");
        await refreshAssignments();
      } catch (error) { showFeedback("danger", "Unable to revoke designation", friendlyError(error)); }
      finally { pendingActions.delete("supervisor"); button.disabled = false; }
      return;
    }

    const bookingId = button.dataset.bookingId;
    const extensionId = button.dataset.extensionId;
    const key = `${action}:${bookingId}`;
    if (!bookingId || pendingActions.has(key)) return;
    if (!["approve", "reject", "approve-extension", "reject-extension", "cancel"].includes(action)) return;
    const isReject = action === "reject" || action === "reject-extension";
    const isCancel = action === "cancel";
    const title = isCancel ? "Cancel this booking?" : isReject ? "Reject this request?" : action === "approve-extension" ? "Approve this extension?" : action === "reject-extension" ? "Reject this extension?" : "Approve this booking?";
    const confirmed = await confirmDialog({ title, message: "The server will recheck your current authorization and the latest booking/equipment state.", confirmLabel: isCancel ? "Cancel booking" : isReject ? "Reject" : "Approve", danger: isCancel || isReject });
    if (!confirmed) return;
    const reason = (isReject || isCancel) ? window.prompt(isCancel ? "Reason for cancellation:" : "Reason for rejection:") : "";
    if ((isReject || isCancel) && !String(reason || "").trim()) return;
    pendingActions.add(key); button.disabled = true;
    try {
      if (action === "approve" || action === "reject") await bookingCalls.decide({ bookingId, decision: action, ...(isReject ? { rejectionReason: String(reason).trim() } : {}) });
      else if (action === "approve-extension" || action === "reject-extension") await bookingCalls.decideExtension({ bookingId, extensionId, decision: action === "approve-extension" ? "approve" : "reject", ...(isReject ? { rejectionReason: String(reason).trim() } : {}) });
      else await bookingCalls.cancel({ bookingId, reason: String(reason).trim() });
      showFeedback("success", "Booking updated", "The requested change was accepted and the current booking list has been refreshed.");
      await refreshBookings();
      await refreshEquipment();
      if (!detail.hidden) await loadBookingDetail(bookingId);
    } catch (error) { showFeedback("warning", "Booking update not confirmed", `${friendlyError(error)} Refresh the current booking state before retrying.`); }
    finally { pendingActions.delete(key); button.disabled = false; }
  });

  updateEquipmentOptions();
  if (supervisorForm) {
    const initialEquipment = getEquipmentRecords()[0]?.id || "";
    if (initialEquipment) supervisorForm.elements.equipmentId.value = initialEquipment;
    await refreshAssignments();
  }
  await refreshBookings();
  if (location.hash === "#bookings") root.scrollIntoView({ behavior: "smooth", block: "start" });
}
