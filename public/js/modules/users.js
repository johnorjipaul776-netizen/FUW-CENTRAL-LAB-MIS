import { requireSession } from "../auth/session.js";
import { mountShell } from "../layouts/shell.js";
import { ROLES } from "../config/roles.js";
import { esc } from "../utils/dom.js";
import { alertBox, badge, confirmDialog, emptyState, loadingState, toast } from "../components/ui.js";
import { collection, getDocs } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { httpsCallable } from "../config/callable-api.js";
import { db, functions } from "../config/firebase.js";

const session = await requireSession("users");
const page = mountShell(session, { pageId: "users", title: "User Management" });

page.innerHTML = `
  <div class="page-head">
    <div><h1>User Management</h1><p>Administrators manage system accounts and access roles here.</p></div>
    <button class="btn btn--outline" id="refresh-users" type="button">Refresh</button>
  </div>
  <section class="card stack" aria-labelledby="create-user-heading">
    <div class="card__head">
      <div><h2 id="create-user-heading">Create User</h2><p class="text-sm text-muted">Create a system account and assign its initial access role.</p></div>
    </div>
    <form id="create-user-form" class="stack">
      <div class="row" style="flex-wrap:wrap;align-items:flex-start;gap:var(--s3)">
        <div class="field" style="flex:1;min-width:min(100%,220px)">
          <label for="create-user-name">Full name</label>
          <input class="input" id="create-user-name" name="displayName" type="text" maxlength="120" autocomplete="name" required>
        </div>
        <div class="field" style="flex:1;min-width:min(100%,220px)">
          <label for="create-user-email">Email address</label>
          <input class="input" id="create-user-email" name="email" type="email" maxlength="254" autocomplete="email" required>
        </div>
        <div class="field" style="flex:1;min-width:min(100%,180px)">
          <label for="create-user-staff-id">Staff ID</label>
          <input class="input" id="create-user-staff-id" name="staffId" type="text" maxlength="40">
        </div>
        <div class="field" style="flex:1;min-width:min(100%,200px)">
          <label for="create-user-department">Department</label>
          <input class="input" id="create-user-department" name="department" type="text" maxlength="120">
        </div>
        <div class="field" style="flex:1;min-width:min(100%,220px)">
          <label for="create-user-role">Role</label>
          <select class="select" id="create-user-role" name="role" required>
            <option value="">Select a role</option>
            ${Object.entries(ROLES).map(([key, label]) => `<option value="${esc(key)}">${esc(label)}</option>`).join("")}
          </select>
        </div>
      </div>
      <div class="row" style="flex-wrap:wrap;gap:var(--s3)">
        <button class="btn btn--primary" id="create-user-submit" type="submit">Create account</button>
        <span class="text-sm text-muted">Name, email and role are required.</span>
      </div>
    </form>
    <div id="create-user-message" aria-live="polite"></div>
    <div id="password-setup-email-result" aria-live="polite"></div>
  </section>
  <section class="card stack" aria-label="User directory">
    <div class="row" style="flex-wrap:wrap;gap:var(--s3)">
      <div class="field" style="flex:1;min-width:min(100%,260px);margin:0">
        <label for="user-search">Search users</label>
        <input class="input" id="user-search" type="search" placeholder="Name, email, staff ID, department or role" autocomplete="off">
      </div>
      <p class="text-sm text-muted" id="user-count" aria-live="polite">Loading records…</p>
    </div>
    <div id="user-message" aria-live="polite"></div>
    <div id="user-results">${loadingState()}</div>
  </section>`;

const searchInput = document.getElementById("user-search");
const refreshButton = document.getElementById("refresh-users");
const countElement = document.getElementById("user-count");
const messageElement = document.getElementById("user-message");
const resultsElement = document.getElementById("user-results");
const createForm = document.getElementById("create-user-form");
const createSubmit = document.getElementById("create-user-submit");
const createMessage = document.getElementById("create-user-message");
const passwordSetupEmailResult = document.getElementById("password-setup-email-result");

const createUserCall = httpsCallable(functions, "adminCreateUser");
const requestPasswordSetupEmailCall = httpsCallable(functions, "requestPasswordSetupEmail");
const setUserRoleCall = httpsCallable(functions, "setUserRole");
const setUserStatusCall = httpsCallable(functions, "setUserStatus");
const getAdminOperationStatusCall = httpsCallable(functions, "getAdminOperationStatus");
const getRecentUserOperationsCall = httpsCallable(functions, "getRecentUserOperations");
const requestAdminOperationReconciliationCall = httpsCallable(functions, "requestAdminOperationReconciliation");

let profiles = [];
let hasLoaded = false;
let creatingUser = false;
let requestedRefreshVersion = 0;
let completedRefreshVersion = 0;
let activeRefresh = null;
const refreshWaiters = [];
const pendingActions = new Set();
const pendingOperationRequests = new Set();

function textValue(value, fallback = "—") {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const text = String(value).trim();
  return text || fallback;
}

function roleValue(profile) {
  const key = textValue(profile.role, "");
  return { key, label: key ? (ROLES[key] || key) : "Unassigned" };
}

function statusValue(profile) {
  return textValue(profile.status, "unknown").toLowerCase();
}

function statusBadge(status) {
  if (status === "active") return badge("Active", "success");
  if (status === "suspended") return badge("Suspended", "danger");
  return badge(status === "unknown" ? "Unknown" : status, "info");
}

function callableErrorMessage(error) {
  const code = String(error?.code || "").replace(/^functions\//, "");
  const messages = {
    unauthenticated: "Your session is no longer valid. Sign in again and retry.",
    "permission-denied": "Administrator access is required for this action.",
    "invalid-argument": "Some submitted details are invalid. Review the fields and try again.",
    "already-exists": "An account with this email or user profile already exists.",
    "failed-precondition": "The account is not in a valid state for this change. Review its profile before retrying.",
    unavailable: "The service is temporarily unavailable. Try again shortly.",
    internal: "The server could not complete the request. Check the account state before retrying."
  };
  return messages[code] || "The request could not be completed. Check the connection and try again.";
}

function creationFailure(error) {
  const code = String(error?.code || "").replace(/^functions\//, "");
  const uncertain = !code || ["unavailable", "internal", "deadline-exceeded", "unknown", "cancelled", "network-request-failed"].includes(code);
  if (uncertain) {
    return {
      title: "Could not confirm account creation",
      message: "The request may have completed, but its response could not be confirmed. Check the directory for this email before retrying; do not submit the request again until you verify the account state."
    };
  }
  return { title: "Unable to create account", message: callableErrorMessage(error) };
}

function mutationFailureMessage(error) {
  const code = String(error?.code || "").replace(/^functions\//, "");
  if (["unavailable", "internal", "deadline-exceeded", "unknown", "cancelled", "network-request-failed"].includes(code)) {
    return "The response could not confirm whether the operation was accepted. Refresh the directory and check the account state before retrying.";
  }
  return callableErrorMessage(error);
}

function operationActionButton(action, operationId, label, context) {
  const operationContext = ["account_creation", "user_update"].includes(context)
    ? ` data-operation-context="${context}"`
    : "";
  return `<button class="btn btn--outline" type="button" data-operation-action="${esc(action)}" data-operation-id="${esc(operationId)}"${operationContext}>${esc(label)}</button>`;
}

function operationStatePresentation(operation) {
  const reconciliation = String(operation.reconciliationStatus || "");
  // Historical operation state takes precedence over the user's separate Auth status.
  if (operation.state === "superseded") return { label: "Superseded", kind: "info", action: "check" };
  if (operation.state === "needs_attention" || reconciliation === "required" || reconciliation.endsWith("needs_attention")) {
    return { label: "Needs attention", kind: "danger", action: "reconcile" };
  }
  if (operation.state === "pending" || reconciliation.endsWith("pending")) {
    return { label: "Pending", kind: "warning", action: "check" };
  }
  if (operation.sessionRevocationPending) return { label: "Session revocation follow-up", kind: "warning", action: "check" };
  return { label: "Synchronized", kind: "success", action: "check" };
}

function currentAuthStatusLabel(status) {
  const labels = {
    pending: "Synchronization pending",
    needs_attention: "Reconciliation needs attention",
    synchronized: "Authentication synchronized",
    unknown: "Current sync status unknown"
  };
  return labels[status] || labels.unknown;
}

function operationDiagnostic(result) {
  if (typeof result.errorStage !== "string" || typeof result.errorCode !== "string") return "";
  return ` Diagnostic: ${esc(result.errorStage)} (${esc(result.errorCode)}).`;
}

function emailFailureMessage(code) {
  const messages = {
    status_unavailable: "The account was created, but the password-email status record could not be read. Check the email-request status before retrying.",
    configuration_missing: "FIREBASE_WEB_API_KEY is missing from the Vercel Production environment.",
    request_context_missing: "The server could not determine the request IP needed for the Firebase email action. Verify Vercel's forwarded request headers.",
    email_action_not_enabled: "Firebase rejected password-reset email actions. Enable Email/Password sign-in and review the password-reset email template.",
    account_unavailable: "The provisioned Firebase Authentication account could not be found.",
    account_mismatch: "The provisioned Firebase account email no longer matches the onboarding request.",
    temporary_service_failure: "Firebase temporarily could not accept the email request. Check status again after the retry delay.",
    request_outcome_unknown: "Firebase may have accepted the email, but the response could not be confirmed. Automatic retries are disabled to prevent duplicate emails; verify with the user before further action.",
    attempt_limit_reached: "Automatic email retries are exhausted. Review Firebase configuration before using the bounded administrator retry.",
    request_rejected: "Firebase rejected the email request. Review Firebase Authentication email-action settings and the backend configuration."
  };
  return messages[code] || "Firebase did not accept the email request. Check the Firebase Authentication configuration, then retry if available.";
}

async function inspectRecentOperations(button) {
  const uid = button.dataset.userUid;
  if (!uid) return;
  const requestKey = `recent:${uid}`;
  if (pendingOperationRequests.has(requestKey)) return;
  pendingOperationRequests.add(requestKey);
  button.disabled = true;
  const originalText = button.textContent;
  button.textContent = "Loading…";
  try {
    const response = await getRecentUserOperationsCall({ uid });
    const operations = Array.isArray(response.data?.operations) ? response.data.operations : [];
    if (!operations.length) {
      createMessage.innerHTML = alertBox("info", "Recent user operations", "No recent role or status operations were found for this account.");
      return;
    }
    const rows = operations.map(operation => {
      const presentation = operationStatePresentation(operation);
      const createdAt = typeof operation.createdAt === "string" ? operation.createdAt : "";
      const updatedAt = typeof operation.updatedAt === "string" ? operation.updatedAt : "";
      const createdLabel = createdAt && Number.isFinite(Date.parse(createdAt)) ? new Date(createdAt).toLocaleString() : "—";
      const updatedLabel = updatedAt && Number.isFinite(Date.parse(updatedAt)) ? new Date(updatedAt).toLocaleString() : "—";
      const retry = operation.currentAuthStatus === "needs_attention"
        ? operationActionButton("reconcile", operation.operationId, "Request reconciliation") : "";
      return `<tr>
        <td><code>${esc(operation.operationId)}</code></td>
        <td>${esc(operation.type === "role" ? "Role change" : operation.type === "status" ? "Status change" : "Operation")}</td>
        <td>${badge(presentation.label, presentation.kind)}<div class="text-sm text-muted">Current Auth: ${esc(currentAuthStatusLabel(operation.currentAuthStatus))}</div></td>
        <td>${esc(createdLabel)}</td><td>${esc(updatedLabel)}</td>
        <td>${esc(operation.attempts)}</td>
        <td>${esc(operation.errorSummary || "—")}</td>
        <td><div class="row" style="flex-wrap:wrap;gap:var(--s2)">${operationActionButton("check", operation.operationId, "Check status")}${retry}</div></td>
      </tr>`;
    }).join("");
    createMessage.innerHTML = `<section class="stack" aria-label="Recent user operations">
      <h3>Recent user operations</h3>
      <div class="table-wrap"><table class="table"><thead><tr>
        <th>Operation ID</th><th>Type</th><th>State</th><th>Created</th><th>Updated</th><th>Attempts</th><th>Summary</th><th>Actions</th>
      </tr></thead><tbody>${rows}</tbody></table></div></section>`;
  } catch (error) {
    createMessage.innerHTML = alertBox("danger", "Unable to load recent operations", callableErrorMessage(error));
  } finally {
    pendingOperationRequests.delete(requestKey);
    if (button.isConnected) {
      button.disabled = false;
      button.textContent = originalText;
    }
  }
}

function showOperationOutcome(result, operationId, actionLabel) {
  if (result.unchanged) {
    createMessage.innerHTML = alertBox("info", "No change needed", "The user profile already has the requested value.");
    toast("No change was needed.");
    return;
  }
  const state = result.state || (result.pending ? "pending" : "synchronized");
  const id = result.operationId || operationId;
  if (!id) {
    createMessage.innerHTML = alertBox("danger", "Operation status unavailable", "The server did not return an operation ID. Refresh the directory before retrying.");
    return;
  }

  const reconciliationStatus = String(result.reconciliationStatus || "");
  const operationContext = actionLabel === "account creation" ? "account_creation" : "user_update";
  const statusButton = operationActionButton("check", id, "Check status", operationContext);
  if (state === "superseded") {
    const currentAuth = currentAuthStatusLabel(result.currentAuthStatus);
    const reconciliationAction = result.currentAuthStatus === "needs_attention"
      ? operationActionButton("reconcile", id, "Request reconciliation") : "";
    createMessage.innerHTML = `${alertBox("info", "Operation superseded", `This historical operation was replaced by a newer change. Current user Authentication status: ${esc(currentAuth)}.`)}
      <div class="row" style="flex-wrap:wrap;gap:var(--s2);margin-top:var(--s2)">${statusButton}${reconciliationAction}</div>`;
    return;
  }
  if (result.statusUnavailable) {
    const title = actionLabel === "account creation"
      ? "Account created; role synchronization status unavailable"
      : "Synchronization status unavailable";
    const description = result.errorSummary || "The backend could not read the current synchronization status. Check again before retrying.";
    createMessage.innerHTML = `${alertBox("warning", title, description)}
      <div class="row" style="flex-wrap:wrap;gap:var(--s2);margin-top:var(--s2)">${statusButton}</div>`;
    return;
  }
  if (result.reconciliationRequired || state === "needs_attention" || reconciliationStatus === "required" || reconciliationStatus.endsWith("needs_attention")) {
    const title = actionLabel === "account creation"
      ? "Account created; role synchronization needs administrator action"
      : "Administrator follow-up required";
    const defaultDescription = actionLabel === "account creation"
      ? "The account and profile were created, but role synchronization needs reconciliation. Request a bounded retry or escalate for manual review."
      : `The ${actionLabel} was accepted, but Authentication synchronization needs reconciliation. Request a bounded retry or escalate for manual review.`;
    const description = `${result.errorSummary || defaultDescription}${operationDiagnostic(result)}`;
    createMessage.innerHTML = `${alertBox("warning", title, description)}
      <div class="row" style="flex-wrap:wrap;gap:var(--s2);margin-top:var(--s2)">
        ${statusButton}
        ${operationActionButton("reconcile", id, "Request reconciliation", operationContext)}
      </div>`;
    return;
  }
  const reconciliationPending = String(result.reconciliationStatus || "").endsWith("pending");
  if (result.pending || state === "pending" || reconciliationPending) {
    const title = actionLabel === "account creation"
      ? "Account created; role synchronization pending"
      : "Profile update accepted; Authentication sync pending";
    const defaultDescription = actionLabel === "account creation"
      ? "The Authentication account and Firestore profile were created. Role synchronization is still pending."
      : `The ${actionLabel} is saved in the user profile. Authentication synchronization has not yet been confirmed.`;
    const retryAt = typeof result.nextAttemptAt === "string" && Number.isFinite(Date.parse(result.nextAttemptAt))
      ? ` The next retry is scheduled for ${new Date(result.nextAttemptAt).toLocaleString()}.`
      : "";
    const workerStatus = [
      result.pendingReason === "worker_busy"
        ? `A worker currently holds the operation lease${result.workerLeaseExpiresAt && Number.isFinite(Date.parse(result.workerLeaseExpiresAt))
          ? ` until ${new Date(result.workerLeaseExpiresAt).toLocaleString()}`
          : ""}. Check again after it expires.`
        : result.pendingReason === "retry_backoff"
          ? "The operation is waiting for its bounded retry delay."
          : result.pendingReason === "sequence_blocked"
            ? `An earlier operation for this account is still waiting${result.nextEligibleAt && Number.isFinite(Date.parse(result.nextEligibleAt))
              ? ` until ${new Date(result.nextEligibleAt).toLocaleString()}`
              : ""}; later operations remain queued to preserve order.`
          : result.pendingReason === "reconciliation_retry_backoff"
            ? "A reconciliation job is waiting for its bounded retry delay."
          : result.pendingReason === "failure_persist_failed"
            ? "The worker could not persist its failure status. Check Vercel logs for the failure-persist stage before retrying."
          : result.pendingReason === "worker_stage_failed"
            ? "The worker failed before completing the status check. Check Vercel logs for the reported backend stage."
          : result.pendingReason === "not_processed"
            ? "The worker did not process this operation during the check. Review the backend diagnostic log for its stage."
            : result.pendingReason === "worker_processed_other_operation"
              ? "The worker processed other queued work, but this operation remains queued. Check status again to continue recovery."
            : result.workerBusy ? "Another administrator operation is being processed; check again shortly." : "",
      result.workerErrorSummary || result.errorSummary || ""
    ].filter(Boolean).join(" ");
    const description = `${defaultDescription}${workerStatus ? ` ${workerStatus}` : ""}${retryAt}${operationDiagnostic(result)}`;
    createMessage.innerHTML = `${alertBox("info", title, description)}
      <div class="row" style="flex-wrap:wrap;gap:var(--s2);margin-top:var(--s2)">${statusButton}</div>`;
    return;
  }
  if (result.sessionRevocationPending) {
    createMessage.innerHTML = alertBox("warning", "Update complete; session revocation needs follow-up", "The profile and Authentication state were synchronized, but refresh-token revocation needs administrative follow-up. Existing ID tokens may remain valid until they expire.");
    toast("Update complete; session revocation needs follow-up.");
  } else {
    const title = actionLabel === "account creation"
      ? "Account created; role synchronization completed"
      : "Update complete";
    const description = actionLabel === "account creation"
      ? "The Authentication account, Firestore profile and role synchronization are complete."
      : `The ${actionLabel} and Authentication synchronization completed.`;
    createMessage.innerHTML = alertBox("success", title, description);
    toast(`${actionLabel} complete.`, "success");
  }
}

function showPasswordSetupEmailOutcome(result) {
  const status = result.passwordSetupEmailStatus;
  const canCheck = result.uid && result.operationId;
  const checkButton = canCheck
    ? `<button class="btn btn--outline" type="button" data-password-email-retry data-user-uid="${esc(result.uid)}" data-operation-id="${esc(result.operationId)}">Check email request status</button>`
    : "";
  if (status === "accepted") {
    passwordSetupEmailResult.innerHTML = alertBox("success", "Password setup email request accepted", "Firebase accepted the password setup email request. Inbox delivery is not confirmed.");
  } else if (status === "pending") {
    const pendingDetail = result.workerBusy
      ? "Another administrator operation is being processed; check again shortly."
      : typeof result.workerErrorSummary === "string"
        ? result.workerErrorSummary
      : typeof result.passwordSetupEmailFailureCode === "string"
        ? emailFailureMessage(result.passwordSetupEmailFailureCode)
        : "The request is queued or awaiting its retry time. Inbox delivery is not yet confirmed.";
    passwordSetupEmailResult.innerHTML = `${alertBox("info", "Password setup email pending", pendingDetail)}
      ${checkButton ? `<div class="row" style="margin-top:var(--s2)">${checkButton}</div>` : ""}`;
  } else if (status === "unknown") {
    passwordSetupEmailResult.innerHTML = `${alertBox("warning", "Password setup email status unavailable", emailFailureMessage(result.passwordSetupEmailFailureCode))}
      ${checkButton ? `<div class="row" style="margin-top:var(--s2)">${checkButton}</div>` : ""}`;
  } else {
    const retry = result.passwordSetupEmailManualRetryAvailable && canCheck
      ? `<button class="btn btn--outline" type="button" data-password-email-retry data-user-uid="${esc(result.uid)}" data-operation-id="${esc(result.operationId)}">Retry password setup email</button>` : "";
    passwordSetupEmailResult.innerHTML = `${alertBox("danger", "Password setup email failed; administrator action required", emailFailureMessage(result.passwordSetupEmailFailureCode))}
      ${retry ? `<div class="row" style="margin-top:var(--s2)">${retry}</div>` : ""}`;
  }
}

async function retryPasswordSetupEmail(button) {
  const uid = button.dataset.userUid;
  const operationId = button.dataset.operationId;
  if (!uid || !operationId || button.disabled) return;
  button.disabled = true;
  const originalText = button.textContent;
  button.textContent = originalText.startsWith("Check") ? "Checking…" : "Retrying…";
  try {
    const response = await requestPasswordSetupEmailCall({ uid, operationId });
    showPasswordSetupEmailOutcome(response.data || {});
  } catch (error) {
    passwordSetupEmailResult.innerHTML = alertBox("danger", "Could not confirm password setup email status", mutationFailureMessage(error));
  } finally {
    if (button.isConnected) {
      button.disabled = false;
      button.textContent = originalText;
    }
  }
}

async function handleOperationAction(button) {
  const operationId = button.dataset.operationId;
  const action = button.dataset.operationAction;
  if (!operationId || !["check", "reconcile"].includes(action)) return;
  const requestKey = `${operationId}:${action}`;
  if (pendingOperationRequests.has(requestKey)) return;
  pendingOperationRequests.add(requestKey);
  button.disabled = true;
  const originalText = button.textContent;
  button.textContent = action === "check" ? "Checking…" : "Requesting…";
  try {
    if (action === "check") {
      const response = await getAdminOperationStatusCall({ operationId });
      const context = button.dataset.operationContext === "account_creation" ? "account creation" : "user update";
      showOperationOutcome(response.data || {}, operationId, context);
    } else {
      const confirmed = await confirmDialog({
        title: "Request operation reconciliation?",
        message: "The worker will retry synchronization from the latest committed user profile. Retries are bounded; this does not restore an older Authentication state.",
        confirmLabel: "Request Reconciliation"
      });
      if (!confirmed) return;
      const response = await requestAdminOperationReconciliationCall({ operationId });
      showOperationOutcome(response.data || {}, operationId, "user update");
      await loadProfiles({ afterMutation: true });
    }
  } catch (error) {
    createMessage.innerHTML = `${alertBox("danger", "Could not confirm operation status", mutationFailureMessage(error))}
      <div class="row" style="margin-top:var(--s2)">${operationActionButton("check", operationId, "Check status again")}</div>`;
  } finally {
    pendingOperationRequests.delete(requestKey);
    if (button.isConnected) {
      button.disabled = false;
      button.textContent = originalText;
    }
  }
}

function filteredProfiles() {
  const query = searchInput.value.trim().toLocaleLowerCase();
  if (!query) return profiles;
  return profiles.filter(profile => {
    const role = roleValue(profile);
    const searchable = [
      profile.displayName, profile.email, profile.staffId, profile.department, role.key, role.label
    ].map(value => textValue(value, "")).join(" ").toLocaleLowerCase();
    return searchable.includes(query);
  });
}

function actionCells(profile, role) {
  const uid = textValue(profile.uid, "");
  const isSelf = uid === session.user.uid;
  const roleIsValid = Boolean(ROLES[role.key]);
  const status = statusValue(profile);
  const rolePending = pendingActions.has(`${uid}:role`);
  const statusPending = pendingActions.has(`${uid}:status`);
  const roleOptions = Object.entries(ROLES).map(([key, label]) =>
    `<option value="${esc(key)}"${key === role.key ? " selected" : ""}>${esc(label)}</option>`
  ).join("");
  const roleAction = roleIsValid
    ? `<div class="row" style="flex-wrap:wrap;gap:var(--s2)">
        <select class="select" data-role-select aria-label="Role for ${esc(textValue(profile.displayName, "user"))}"${isSelf || rolePending ? " disabled" : ""}>${roleOptions}</select>
        <button class="btn btn--outline" type="button" data-action="change-role"${isSelf || rolePending ? " disabled title=\"You cannot change your own role.\"" : ""}>${rolePending ? "Saving…" : "Change Role"}</button>
      </div>`
    : `<span class="text-sm text-muted">Role unavailable</span>`;
  const nextStatus = status === "active" ? "suspended" : status === "suspended" ? "active" : "";
  const statusLabel = nextStatus === "suspended" ? "Suspend" : "Activate";
  const statusAction = nextStatus
    ? `<button class="btn ${nextStatus === "suspended" ? "btn--danger" : "btn--outline"}" type="button" data-action="change-status" data-next-status="${esc(nextStatus)}"${isSelf || statusPending ? " disabled" : ""} title="${isSelf ? "You cannot change your own status." : ""}">${statusPending ? "Saving…" : statusLabel}</button>`
    : `<button class="btn btn--outline" type="button" disabled>Unavailable</button>`;
  const recentOperations = `<button class="btn btn--outline" type="button" data-action="recent-operations" data-user-uid="${esc(uid)}">Recent operations</button>`;
  return `<td><div class="stack" style="gap:var(--s2)">${roleAction}${statusAction}${recentOperations}</div></td>`;
}

function renderProfiles() {
  const matches = filteredProfiles();
  countElement.textContent = `${profiles.length} total record${profiles.length === 1 ? "" : "s"}`;

  if (!profiles.length) {
    resultsElement.innerHTML = emptyState("No users yet", "User profiles will appear here when accounts are added.");
    return;
  }
  if (!matches.length) {
    resultsElement.innerHTML = emptyState("No matching users", "Try a different name, email, staff ID, department or role.");
    return;
  }

  resultsElement.innerHTML = `
    <div class="table-wrap">
      <table class="table">
        <thead><tr>
          <th scope="col">Full name</th><th scope="col">Email</th><th scope="col">Staff ID</th>
          <th scope="col">Department</th><th scope="col">Role</th><th scope="col">Account status</th><th scope="col">Actions</th>
        </tr></thead>
        <tbody>${matches.map(profile => {
          const role = roleValue(profile);
          const uid = textValue(profile.uid, "");
          return `<tr data-user-uid="${esc(uid)}">
            <td>${esc(textValue(profile.displayName))}</td>
            <td>${esc(textValue(profile.email))}</td>
            <td>${esc(textValue(profile.staffId))}</td>
            <td>${esc(textValue(profile.department))}</td>
            <td>${esc(role.label)}</td>
            <td>${statusBadge(statusValue(profile))}</td>
            ${actionCells(profile, role)}
          </tr>`;
        }).join("")}</tbody>
      </table>
    </div>`;
}

async function readProfilesOnce() {
  messageElement.innerHTML = "";
  if (!hasLoaded) resultsElement.innerHTML = loadingState();

  try {
    const snapshot = await getDocs(collection(db, "users"));
    profiles = snapshot.docs.map(userDoc => {
      const data = userDoc.data();
      return { ...data, uid: data.uid || userDoc.id };
    });
    profiles.sort((a, b) => {
      const nameA = textValue(a.displayName, "");
      const nameB = textValue(b.displayName, "");
      if (!nameA && nameB) return 1;
      if (nameA && !nameB) return -1;
      return nameA.localeCompare(nameB, undefined, { sensitivity: "base" });
    });
    hasLoaded = true;
    renderProfiles();
  } catch (error) {
    const code = typeof error?.code === "string" && error.code ? ` (Code: ${esc(error.code)})` : "";
    const detail = hasLoaded
      ? `Refresh failed${code}. Showing the last successfully loaded records.`
      : `User profiles could not be retrieved${code}. Check the connection and Firestore access, then refresh.`;
    messageElement.innerHTML = alertBox("danger", "Unable to load users", detail);
    if (!hasLoaded) {
      countElement.textContent = "Records unavailable";
      resultsElement.innerHTML = emptyState("Directory unavailable", "Refresh after checking the connection and Firestore access.");
    }
  }
}

function resolveRefreshWaiters() {
  for (let index = refreshWaiters.length - 1; index >= 0; index--) {
    if (refreshWaiters[index].version <= completedRefreshVersion) {
      refreshWaiters[index].resolve();
      refreshWaiters.splice(index, 1);
    }
  }
}

function startProfileRefreshes() {
  if (activeRefresh) return;
  refreshButton.disabled = true;
  refreshButton.textContent = "Refreshing…";

  const refreshRun = (async () => {
    while (completedRefreshVersion < requestedRefreshVersion) {
      const versionBeingRead = requestedRefreshVersion;
      try {
        await readProfilesOnce();
      } catch (_) {
        messageElement.innerHTML = alertBox("danger", "Unable to load users", "The directory refresh failed unexpectedly. Try refreshing again.");
      }
      completedRefreshVersion = versionBeingRead;
      resolveRefreshWaiters();
    }
  })();

  activeRefresh = refreshRun;
  const finish = () => {
    if (activeRefresh !== refreshRun) return;
    activeRefresh = null;
    refreshButton.disabled = false;
    refreshButton.textContent = "Refresh";
    resolveRefreshWaiters();
    if (completedRefreshVersion < requestedRefreshVersion) startProfileRefreshes();
  };
  refreshRun.then(finish, finish);
}

function loadProfiles({ afterMutation = false } = {}) {
  const targetVersion = activeRefresh
    ? afterMutation ? ++requestedRefreshVersion : requestedRefreshVersion
    : ++requestedRefreshVersion;
  const completion = new Promise(resolve => {
    if (completedRefreshVersion >= targetVersion && !activeRefresh) resolve();
    else refreshWaiters.push({ version: targetVersion, resolve });
  });
  startProfileRefreshes();
  return completion;
}

function setCreatePending(pending) {
  creatingUser = pending;
  for (const control of createForm.elements) control.disabled = pending;
  createSubmit.textContent = pending ? "Creating account…" : "Create account";
}

createForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (creatingUser) return;
  passwordSetupEmailResult.replaceChildren();
  createMessage.innerHTML = "";
  if (!createForm.reportValidity()) return;

  const formData = new FormData(createForm);
  const displayName = String(formData.get("displayName") || "").trim();
  const email = String(formData.get("email") || "").trim();
  const staffId = String(formData.get("staffId") || "").trim();
  const department = String(formData.get("department") || "").trim();
  const role = String(formData.get("role") || "");
  if (!displayName || !email || !role || !ROLES[role]) {
    createMessage.innerHTML = alertBox("danger", "Check required fields", "Enter a name, valid email address and role.");
    return;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    createMessage.innerHTML = alertBox("danger", "Check the email address", "Enter a valid email address.");
    return;
  }

  setCreatePending(true);
  try {
    const response = await createUserCall({ email, displayName, staffId, department, role });
    const result = response.data || {};
    if (!result.uid) throw new Error("The server response did not confirm account creation.");
    createForm.reset();
    await loadProfiles({ afterMutation: true });
    showOperationOutcome({
      ...result,
      operationId: result.operationId,
      state: result.operationState || result.state || (result.pending ? "pending" : "synchronized")
    }, result.operationId, "account creation");
    showPasswordSetupEmailOutcome(result);
  } catch (error) {
    const failure = creationFailure(error);
    createMessage.innerHTML = alertBox("danger", failure.title, failure.message);
  } finally {
    setCreatePending(false);
  }
});

async function changeRole(button) {
  const row = button.closest("tr");
  const uid = row?.dataset.userUid;
  const select = row?.querySelector("[data-role-select]");
  const profile = profiles.find(item => String(item.uid) === uid);
  if (!uid || !select || !profile) return;
  const currentRole = roleValue(profile).key;
  const nextRole = select.value;
  if (nextRole === currentRole) return;
  if (!ROLES[nextRole]) return;

  const actionKey = `${uid}:role`;
  if (pendingActions.has(actionKey)) return;
  pendingActions.add(actionKey);
  renderProfiles();
  try {
    const confirmed = await confirmDialog({
      title: "Change user role?",
      message: `Change ${textValue(profile.displayName, "this user")}'s role from ${ROLES[currentRole] || currentRole} to ${ROLES[nextRole]}?`,
      confirmLabel: "Change Role"
    });
    if (!confirmed) return;
    const response = await setUserRoleCall({ uid, role: nextRole });
    const result = response.data || {};
    showOperationOutcome(result, result.operationId, "role change");
    await loadProfiles({ afterMutation: true });
  } catch (error) {
    createMessage.innerHTML = alertBox("danger", "Unable to confirm role change", mutationFailureMessage(error));
  } finally {
    pendingActions.delete(actionKey);
    if (hasLoaded) renderProfiles();
  }
}

async function changeStatus(button) {
  const row = button.closest("tr");
  const uid = row?.dataset.userUid;
  const profile = profiles.find(item => String(item.uid) === uid);
  const nextStatus = button.dataset.nextStatus;
  if (!uid || !profile || !["active", "suspended"].includes(nextStatus)) return;
  if (nextStatus === statusValue(profile)) return;

  const actionKey = `${uid}:status`;
  if (pendingActions.has(actionKey)) return;
  pendingActions.add(actionKey);
  renderProfiles();
  try {
    const suspending = nextStatus === "suspended";
    const confirmed = await confirmDialog({
      title: suspending ? "Suspend user account?" : "Activate user account?",
      message: `${suspending ? "Suspend" : "Activate"} ${textValue(profile.displayName, "this user")}'s account?`,
      confirmLabel: suspending ? "Suspend" : "Activate",
      danger: suspending
    });
    if (!confirmed) return;
    const response = await setUserStatusCall({ uid, status: nextStatus });
    const result = response.data || {};
    showOperationOutcome(result, result.operationId, `account ${nextStatus === "active" ? "activation" : "suspension"}`);
    await loadProfiles({ afterMutation: true });
  } catch (error) {
    createMessage.innerHTML = alertBox("danger", "Unable to confirm account status change", mutationFailureMessage(error));
  } finally {
    pendingActions.delete(actionKey);
    if (hasLoaded) renderProfiles();
  }
}

resultsElement.addEventListener("click", event => {
  const button = event.target.closest("button[data-action]");
  if (!button || button.disabled) return;
  if (button.dataset.action === "change-role") void changeRole(button);
  if (button.dataset.action === "change-status") void changeStatus(button);
  if (button.dataset.action === "recent-operations") void inspectRecentOperations(button);
});

createMessage.addEventListener("click", event => {
  const button = event.target.closest("button[data-operation-action]");
  if (button && !button.disabled) void handleOperationAction(button);
});

passwordSetupEmailResult.addEventListener("click", event => {
  const button = event.target.closest("button[data-password-email-retry]");
  if (button && !button.disabled) void retryPasswordSetupEmail(button);
});

searchInput.addEventListener("input", () => {
  if (hasLoaded) renderProfiles();
});
refreshButton.addEventListener("click", loadProfiles);
await loadProfiles();
