"use strict";

// Local-only tests for the Admin operation worker. The production module is
// evaluated in a VM with mocked Firebase SDKs; no emulator or project is used.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const INDEX_SOURCE = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
const USERS_SOURCE = fs.readFileSync(path.join(__dirname, "..", "..", "public", "js", "modules", "users.js"), "utf8");
const ASSURANCE_SOURCE = fs.readFileSync(path.join(__dirname, "..", "..", "public", "js", "modules", "equipment-assurance.js"), "utf8");
const DASHBOARD_SOURCE = fs.readFileSync(path.join(__dirname, "..", "..", "public", "js", "modules", "dashboard.js"), "utf8");
const TEST_EXPORTS = `\nmodule.exports.__test = {
  normalizeFirebasePrivateKey,
  configureVercelApplicationCredentials,
  diagnosticErrorCode,
  signalLateAuthWrite,
  acquireOperationLease,
  claimOperationAttempt,
  recordOperationFailure,
  claimReconciliationAttempt,
  processReconciliationSignal,
  drainAdminOperations,
  normalizedCatalogName,
  catalogNameClaimId,
  localTimeParts,
  equipmentSupervisorAssignmentId,
  registerEquipment: exports.registerEquipment,
  createEquipmentCategory: exports.createEquipmentCategory,
  updateEquipmentCategory: exports.updateEquipmentCategory,
  setEquipmentCategoryStatus: exports.setEquipmentCategoryStatus,
  createLabLocation: exports.createLabLocation,
  updateLabLocation: exports.updateLabLocation,
  setLabLocationStatus: exports.setLabLocationStatus,
  setEquipmentSupervisor: exports.setEquipmentSupervisor,
  listEquipmentSupervisors: exports.listEquipmentSupervisors,
  requestEquipmentBooking: exports.requestEquipmentBooking,
  decideEquipmentBooking: exports.decideEquipmentBooking,
  requestEquipmentBookingExtension: exports.requestEquipmentBookingExtension,
  decideEquipmentBookingExtension: exports.decideEquipmentBookingExtension,
  cancelEquipmentBooking: exports.cancelEquipmentBooking,
  recordEquipmentCommissioning: exports.recordEquipmentCommissioning,
  activateEquipment: exports.activateEquipment,
  setEquipmentQualification: exports.setEquipmentQualification,
  getEquipmentAssuranceHistory: exports.getEquipmentAssuranceHistory,
  getDashboardSummary: exports.getDashboardSummary,
  setEquipmentCalibrationRequirement: exports.setEquipmentCalibrationRequirement,
  submitEquipmentCalibration: exports.submitEquipmentCalibration,
  reviewEquipmentCalibration: exports.reviewEquipmentCalibration,
  scheduleEquipmentMaintenance: exports.scheduleEquipmentMaintenance,
  startEquipmentMaintenance: exports.startEquipmentMaintenance,
  completeEquipmentMaintenance: exports.completeEquipmentMaintenance,
  verifyEquipmentMaintenance: exports.verifyEquipmentMaintenance,
  reportEquipmentFault: exports.reportEquipmentFault,
  resolveEquipmentFault: exports.resolveEquipmentFault,
  recordEquipmentSafetyInspection: exports.recordEquipmentSafetyInspection,
  applyEquipmentSafetyHold: exports.applyEquipmentSafetyHold,
  releaseEquipmentSafetyHold: exports.releaseEquipmentSafetyHold,
  setUserRole: exports.setUserRole,
  setUserStatus: exports.setUserStatus,
  registerSample: exports.registerSample,
  reviewSample: exports.reviewSample,
  receiveSample: exports.receiveSample,
  createLabTest: exports.createLabTest,
  updateLabTest: exports.updateLabTest,
  setLabTestStatus: exports.setLabTestStatus,
  assignSampleTest: exports.assignSampleTest,
  recordTestResult: exports.recordTestResult,
  reviewTestResult: exports.reviewTestResult,
  adminCreateUser: exports.adminCreateUser,
  getAdminOperationStatus: exports.getAdminOperationStatus,
  requestAdminOperationReconciliation: exports.requestAdminOperationReconciliation,
  getOperationalReport: exports.getOperationalReport,
  requestPasswordSetupEmail: exports.requestPasswordSetupEmail
};\n`;

class FakeTimestamp {
  constructor(milliseconds) { this.milliseconds = milliseconds; }
  toMillis() { return this.milliseconds; }
  static fromMillis(milliseconds) { return new FakeTimestamp(milliseconds); }
  static now() { return new FakeTimestamp(Date.now()); }
}

class FakeHttpsError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

class Snapshot {
  constructor(ref, value) {
    this.ref = ref;
    this.id = ref?.id;
    this.exists = value !== undefined;
    this._value = value;
  }
  data() { return this.exists ? { ...this._value } : undefined; }
}

class DocumentReference {
  constructor(database, pathName) {
    this.database = database;
    this.path = pathName;
    this.id = pathName.slice(pathName.lastIndexOf("/") + 1);
  }
  async get() {
    if (this.database.readErrors.has(this.path)) throw this.database.readErrors.get(this.path);
    return new Snapshot(this, this.database.documents.get(this.path));
  }
  async set(value) { this.database.documents.set(this.path, { ...value }); }
  async update(value) {
    const current = this.database.documents.get(this.path);
    if (!current) throw new Error(`missing document: ${this.path}`);
    this.database.documents.set(this.path, applyFields(current, value));
  }
  async delete() { this.database.documents.delete(this.path); }
}

class QueryReference {
  constructor(database, name, filters = []) { this.database = database; this.name = name; this.filters = filters; }
  where(field, operator, value) {
    assert.ok(operator === "==" || operator === "!=");
    return new QueryReference(this.database, this.name, [...this.filters, [field, operator, value]]);
  }
  snapshot() {
    const prefix = `${this.name}/`;
    const docs = [];
    for (const [documentPath, data] of this.database.documents) {
      if (documentPath.startsWith(prefix) && !documentPath.slice(prefix.length).includes("/")
        && this.filters.every(([field, operator, value]) => Object.prototype.hasOwnProperty.call(data, field)
          && (operator === "==" ? data[field] === value : data[field] !== value))) {
        const ref = new DocumentReference(this.database, documentPath);
        docs.push(new Snapshot(ref, data));
      }
    }
    return { docs };
  }
  async get() {
    if (this.database.queryErrors.has(this.name)) throw this.database.queryErrors.get(this.name);
    return this.snapshot();
  }
  count() {
    const query = this;
    return {
      async get() {
        if (query.database.countErrors.has(query.name)) {
          throw query.database.countErrors.get(query.name);
        }
        const count = query.snapshot().docs.length;
        return { data: () => ({ count }) };
      },
      query: this
    };
  }
  aggregate(fields) {
    const query = this;
    return {
      async get() {
        if (query.database.aggregateError) throw query.database.aggregateError;
        const docs = query.snapshot().docs.map(snapshot => snapshot.data());
        const totals = {};
        for (const [alias, field] of Object.entries(fields)) {
          totals[alias] = docs.reduce((sum, data) =>
            typeof data[field] === "number" && Number.isFinite(data[field])
              ? sum + data[field]
              : sum, 0);
        }
        return { data: () => totals };
      }
    };
  }
}

const DELETE_FIELD = Symbol("delete-field");
function applyFields(current, fields) {
  const next = { ...current };
  for (const [key, value] of Object.entries(fields)) {
    if (value === DELETE_FIELD) delete next[key];
    else next[key] = value;
  }
  return next;
}

class Transaction {
  constructor(database) { this.database = database; this.writes = []; this.writesStarted = false; }
  async get(ref) {
    if (this.writesStarted) throw new Error("Firestore transaction read after write");
    if (ref instanceof QueryReference) return ref.snapshot();
    if (this.database.readErrors.has(ref.path)) {
      const error = this.database.readErrors.get(ref.path);
      this.database.readErrors.delete(ref.path);
      throw error;
    }
    return new Snapshot(ref, this.database.documents.get(ref.path));
  }
  set(ref, data, options) {
    if (Object.values(data).includes(DELETE_FIELD) && options?.merge !== true) {
      throw new Error("FieldValue.delete() requires set() with merge:true or update().");
    }
    this.writesStarted = true;
    this.writes.push({ type: "set", ref, data });
  }
  update(ref, data) { this.writesStarted = true; this.writes.push({ type: "update", ref, data }); }
  create(ref, data) { this.writesStarted = true; this.writes.push({ type: "create", ref, data }); }
  delete(ref) { this.writesStarted = true; this.writes.push({ type: "delete", ref }); }
  commit() {
    const staged = new Map(this.database.documents);
    for (const write of this.writes) {
      const current = staged.get(write.ref.path);
      if (this.database.failWritePath === write.ref.path) {
        this.database.failWritePath = null;
        const injectedError = this.database.writeErrors.get(write.ref.path);
        this.database.writeErrors.delete(write.ref.path);
        if (injectedError) throw injectedError;
        throw new Error(`simulated transaction write failure: ${write.ref.path}`);
      }
      if (write.type === "create" && current) throw new Error(`already exists: ${write.ref.path}`);
      if (write.type === "update" && !current) throw new Error(`missing document: ${write.ref.path}`);
      if (write.type === "delete") staged.delete(write.ref.path);
      else if (write.type === "update") {
        staged.set(write.ref.path, applyFields(current, write.data));
      } else if (write.type === "set") {
        staged.set(write.ref.path, applyFields({}, write.data));
      } else {
        staged.set(write.ref.path, applyFields({}, write.data));
      }
    }
    this.database.documents = staged;
  }
}

class CollectionReference {
  constructor(database, name) { this.database = database; this.name = name; }
  doc(id) {
    const documentId = id || `auto-${++this.database.autoId}`;
    return new DocumentReference(this.database, `${this.name}/${documentId}`);
  }
  async get() { return new QueryReference(this.database, this.name).get(); }
  where(field, operator, value) {
    return new QueryReference(this.database, this.name).where(field, operator, value);
  }
  count() { return new QueryReference(this.database, this.name).count(); }
  aggregate(fields) { return new QueryReference(this.database, this.name).aggregate(fields); }
}

class MemoryFirestore {
  constructor() {
    this.documents = new Map();
    this.autoId = 0;
    this.transactionCalls = 0;
    this.transactionQueue = Promise.resolve();
    this.failWritePath = null;
    this.writeErrors = new Map();
    this.aggregateError = null;
    this.readErrors = new Map();
    this.countErrors = new Map();
    this.queryErrors = new Map();
  }
  doc(pathName) { return new DocumentReference(this, pathName); }
  collection(name) { return new CollectionReference(this, name); }
  seed(pathName, value) { this.documents.set(pathName, { ...value }); }
  async runTransaction(callback) {
    this.transactionCalls++;
    const execution = this.transactionQueue.then(async () => {
      const transaction = new Transaction(this);
      const result = await callback(transaction);
      transaction.commit();
      return result;
    });
    this.transactionQueue = execution.catch(() => {});
    return execution;
  }
  count(collectionName) {
    const prefix = `${collectionName}/`;
    return [...this.documents.keys()].filter(key => key.startsWith(prefix)
      && !key.slice(prefix.length).includes("/")).length;
  }
}

class MemoryAuth {
  constructor() {
    this.users = new Map();
    this.createAttempts = 0;
    this.createdPasswords = [];
    this.resetLinkGenerations = 0;
    this.claimWrites = 0;
    this.disabledWrites = 0;
    this.revocations = 0;
    this.failAfterNextClaimWrite = false;
    this.delayedDisabledUpdate = null;
  }
  async getUser(uid) {
    const user = this.users.get(uid);
    if (!user) throw new Error("auth/user-not-found");
    return { ...user, customClaims: { ...(user.customClaims || {}) } };
  }
  async setCustomUserClaims(uid, customClaims) {
    const user = this.users.get(uid);
    if (!user) throw new Error("auth/user-not-found");
    this.claimWrites++;
    user.customClaims = { ...customClaims };
    if (this.failAfterNextClaimWrite) {
      this.failAfterNextClaimWrite = false;
      throw new Error("simulated worker termination after Auth mutation");
    }
  }
  async updateUser(uid, changes) {
    this.disabledWrites++;
    if (this.delayedDisabledUpdate) {
      const deferred = this.delayedDisabledUpdate;
      this.delayedDisabledUpdate = null;
      deferred.startedResolve();
      await deferred.releasePromise;
    }
    Object.assign(this.users.get(uid), changes);
  }
  delayNextDisabledUpdate() {
    let startedResolve;
    let releaseResolve;
    const started = new Promise(resolve => { startedResolve = resolve; });
    const releasePromise = new Promise(resolve => { releaseResolve = resolve; });
    this.delayedDisabledUpdate = { startedResolve, releasePromise };
    return { started, release: releaseResolve };
  }
  async revokeRefreshTokens() { this.revocations++; }
  async createUser({ email, displayName, password }) {
    this.createAttempts++;
    if ([...this.users.values()].some(user => user.email === email)) {
      const error = new Error("duplicate email");
      error.code = "auth/email-already-exists";
      throw error;
    }
    const uid = `test-user-${this.createAttempts}`;
    this.createdPasswords.push(password);
    this.users.set(uid, { uid, email, displayName, disabled: false, customClaims: {} });
    return { uid, email, displayName };
  }
  async generatePasswordResetLink(email) {
    this.resetLinkGenerations++;
    return `https://reset.invalid/${encodeURIComponent(email)}`;
  }
  async deleteUser(uid) { this.users.delete(uid); }
}

function makeHarness({ fetchResponses = [], webApiKey = "test-web-api-key", environment = {} } = {}) {
  const db = new MemoryFirestore();
  const auth = new MemoryAuth();
  const sdkCalls = { initializeApp: 0, getFirestore: 0, getAuth: 0 };
  const appCalls = [];
  const exitCallbacks = [];
  const runtimeEnv = { FIREBASE_WEB_API_KEY: webApiKey, ...environment };
  const clock = { now: 1_800_000_000_000 };
  const fetchCalls = [];
  let fetchResponseBodyReads = 0;
  let fetchResponseIndex = 0;
  const fakeFetch = async (url, options) => {
    fetchCalls.push({ url, options });
    const response = fetchResponses[fetchResponseIndex++] || { ok: true, status: 200 };
    return {
      ok: response.ok,
      status: response.status,
      async json() {
        fetchResponseBodyReads++;
        throw new Error("The email API response body must not be exposed.");
      }
    };
  };
  class ControlledDate extends Date { static now() { return clock.now; } }
  const firestoreSdk = {
    getFirestore() { sdkCalls.getFirestore++; return db; },
      AggregateField: { sum: field => field },
      FieldValue: {
        serverTimestamp: () => new Date(),
        delete: () => DELETE_FIELD
      },
      Timestamp: FakeTimestamp
  };
  const fakeRequire = name => {
    if (name === "firebase-admin/app") return {
      initializeApp(options) { sdkCalls.initializeApp++; appCalls.push(options); },
      applicationDefault() { return { kind: "application-default" }; },
      getApps() { return []; }
    };
    if (name === "firebase-admin/auth") return { getAuth() { sdkCalls.getAuth++; return auth; } };
    if (name === "firebase-admin/firestore") return firestoreSdk;
    if (name === "firebase-functions/v2/https") {
      return { onCall: handler => handler, HttpsError: FakeHttpsError };
    }
    if (name === "firebase-functions/v2") return { setGlobalOptions() {} };
    if (name === "firebase-functions/v2/firestore") {
      return { onDocumentCreated: (_options, handler) => handler };
    }
    if (name === "firebase-functions/v2/scheduler") {
      return { onSchedule: (_options, handler) => handler };
    }
    return require(name);
  };
  const module = { exports: {} };
  const context = { module, exports: module.exports, require: fakeRequire, console, Date: ControlledDate,
    Promise, Number, Math, Set, Array, String, Object, Error, AbortSignal, fetch: fakeFetch,
    process: {
      env: runtimeEnv,
      on(event, callback) {
        if (event === "exit") exitCallbacks.push(callback);
      }
    },
    __loadCaseFoldModule: () => import("unicode-case-folding") };
  // vm's dynamic-import callback needs --experimental-vm-modules. Route only this
  // package load to Node's native CommonJS dynamic-import implementation instead.
  const testableSource = INDEX_SOURCE.replace(
    'await import("unicode-case-folding")',
    "await globalThis.__loadCaseFoldModule()"
  );
  assert.notEqual(testableSource, INDEX_SOURCE, "test harness must redirect the dynamic import");
  vm.runInNewContext(`${testableSource}${TEST_EXPORTS}`, context, { filename: "functions/index.js" });
  return {
    db, auth, clock, sdkCalls, appCalls, runtimeEnv, fetchCalls,
    cleanup() { for (const callback of exitCallbacks) callback(); },
    fetchResponseBodyReads: () => fetchResponseBodyReads,
    handlers: module.exports, internals: module.exports.__test
  };
}

const ADMIN_UID = "admin-uid";
const TARGET_UID = "target-uid";
const OPERATION_ID = "11111111-1111-4111-8111-111111111111";
const EQUIPMENT_REGISTRAR_UID = "equipment-registrar";

test("Functions initialize through modular Admin SDK entry points", () => {
  const harness = makeHarness();
  assert.deepEqual(harness.sdkCalls, { initializeApp: 1, getFirestore: 1, getAuth: 1 });
  assert.equal(typeof harness.handlers.adminCreateUser, "function");
});

test("operation diagnostics normalize direct, gRPC, Firebase, and nested cause codes", () => {
  const { internals } = makeHarness();
  assert.equal(internals.diagnosticErrorCode({ code: 9 }), "9");
  assert.equal(internals.diagnosticErrorCode({ code: "FAILED_PRECONDITION" }), "failed-precondition");
  assert.equal(internals.diagnosticErrorCode({
    code: "unknown",
    cause: { status: "PERMISSION_DENIED" }
  }), "permission-denied");
  assert.equal(internals.diagnosticErrorCode({
    code: "internal",
    cause: { code: 9, firebaseErrorCode: "firestore/failed-precondition" }
  }), "firestore/failed-precondition");
});

test("Vercel Admin auth uses ADC without replacing existing external credentials", () => {
  const pem = "-----BEGIN PRIVATE KEY-----\nvercel-test-key\n-----END PRIVATE KEY-----";
  const harness = makeHarness({
    environment: {
      VERCEL: "1",
      FIREBASE_PROJECT_ID: "fuw-central-lab-mis",
      FIREBASE_CLIENT_EMAIL: "firebase-admin@example.test",
      FIREBASE_PRIVATE_KEY: pem
    }
  });
  const generatedCredentialPath = harness.runtimeEnv.GOOGLE_APPLICATION_CREDENTIALS;
  try {
    assert.equal(harness.appCalls[0].projectId, "fuw-central-lab-mis");
    assert.deepEqual(harness.appCalls[0].credential, { kind: "application-default" });
    const serviceAccount = JSON.parse(fs.readFileSync(generatedCredentialPath, "utf8"));
    assert.equal(serviceAccount.type, "service_account");
    assert.equal(serviceAccount.project_id, "fuw-central-lab-mis");
    assert.equal(serviceAccount.client_email, "firebase-admin@example.test");
    assert.equal(serviceAccount.private_key, pem);
  } finally {
    harness.cleanup();
  }

  const externalCredentialPath = "C:\\vercel\\external-credentials.json";
  const externalHarness = makeHarness({
    environment: {
      VERCEL: "1",
      FIREBASE_PROJECT_ID: "fuw-central-lab-mis",
      FIREBASE_CLIENT_EMAIL: "firebase-admin@example.test",
      FIREBASE_PRIVATE_KEY: pem,
      GOOGLE_APPLICATION_CREDENTIALS: externalCredentialPath
    }
  });
  assert.equal(externalHarness.runtimeEnv.GOOGLE_APPLICATION_CREDENTIALS, externalCredentialPath);
  externalHarness.cleanup();
});

test("operational report authorizes an active administrator and filters invoice totals", async () => {
  const { db, internals } = makeHarness();
  db.seed(`users/${ADMIN_UID}`, { uid: ADMIN_UID, role: "administrator", status: "active" });
  db.seed("invoices/issued-a", {
    status: "issued", totalKobo: 1000, paidKobo: 300, balanceKobo: 700
  });
  db.seed("invoices/paid-b", {
    status: "paid", totalKobo: 250, paidKobo: 250, balanceKobo: 0
  });
  db.seed("invoices/issued-c", {
    status: "issued", totalKobo: 700, paidKobo: 200, balanceKobo: 500
  });
  db.seed("invoices/issued-d", {
    status: "issued", totalKobo: 400, paidKobo: 0, balanceKobo: 400
  });
  db.seed("invoices/void", {
    status: "void", totalKobo: 900000, paidKobo: 800000, balanceKobo: 100000
  });
  db.seed("invoices/missing-paid-and-balance", {
    status: "issued", totalKobo: 70
  });
  db.seed("invoices/missing-total", {
    status: "issued", paidKobo: 50, balanceKobo: 50
  });
  db.seed("invoices/nonnumeric", {
    status: "issued", totalKobo: "bad", paidKobo: null, balanceKobo: {}
  });

  const report = await internals.getOperationalReport({
    auth: { uid: ADMIN_UID }, data: {}
  });

  assert.equal(report.generatedByRole, "administrator");
  assert.equal(report.invoices, 8, "invoice count includes all invoice records, including void and incomplete records");
  assert.equal(report.totalInvoicedKobo, 2420);
  assert.equal(report.totalPaidKobo, 800);
  assert.equal(report.totalOutstandingKobo, 1650);
  assert.equal(db.transactionCalls, 0, "report authorization should not open a write transaction");
});

test("operational report rejects unauthenticated, inactive, and unauthorized users", async () => {
  const { db, internals } = makeHarness();
  db.seed("users/inactive-admin", { role: "administrator", status: "suspended" });
  db.seed("users/student", { role: "student", status: "active" });

  await assertCallableCode(internals.getOperationalReport({ auth: null, data: {} }), "unauthenticated");
  await assertCallableCode(internals.getOperationalReport({
    auth: { uid: "inactive-admin" }, data: {}
  }), "permission-denied");
  await assertCallableCode(internals.getOperationalReport({
    auth: { uid: "student" }, data: {}
  }), "permission-denied");
});

test("operational report returns zero totals for empty invoices and ignores missing or nonnumeric amounts", async () => {
  const { db, internals } = makeHarness();
  db.seed(`users/${ADMIN_UID}`, { uid: ADMIN_UID, role: "administrator", status: "active" });

  const emptyReport = await internals.getOperationalReport({
    auth: { uid: ADMIN_UID }, data: {}
  });
  assert.equal(emptyReport.invoices, 0);
  assert.equal(emptyReport.totalInvoicedKobo, 0);
  assert.equal(emptyReport.totalPaidKobo, 0);
  assert.equal(emptyReport.totalOutstandingKobo, 0);

  db.seed("invoices/missing", { status: "issued", totalKobo: 70 });
  db.seed("invoices/nonnumeric", {
    status: "issued", totalKobo: "bad", paidKobo: null, balanceKobo: {}
  });
  const report = await internals.getOperationalReport({
    auth: { uid: ADMIN_UID }, data: {}
  });

  assert.equal(report.invoices, 2);
  assert.equal(report.totalInvoicedKobo, 70);
  assert.equal(report.totalPaidKobo, 0);
  assert.equal(report.totalOutstandingKobo, 0);
});

test("operational report propagates invoice query failures with the report stage", async () => {
  const { db, internals } = makeHarness();
  db.seed(`users/${ADMIN_UID}`, { uid: ADMIN_UID, role: "administrator", status: "active" });
  const queryError = Object.assign(new Error("simulated Firestore query failure"), { code: 9 });
  db.queryErrors.set("invoices", queryError);

  await assert.rejects(internals.getOperationalReport({
    auth: { uid: ADMIN_UID }, data: {}
  }), error => error === queryError && error.adminOperationStage === "report_invoice_totals");
});

test("operational report preserves Firebase errors and identifies every failed Firestore stage", async () => {
  const stages = [
    { stage: "report_authorization_profile_read", path: `users/${ADMIN_UID}` },
    { stage: "report_count_equipment", collection: "equipment" },
    { stage: "report_count_samples", collection: "samples" },
    { stage: "report_count_sample_tests", collection: "sampleTests" },
    { stage: "report_count_test_results", collection: "testResults" },
    { stage: "report_count_appointments", collection: "appointments" },
    { stage: "report_count_safety_incidents", collection: "safetyIncidents" },
    { stage: "report_count_reagents", collection: "reagents" },
    { stage: "report_count_reagent_stock_batches", collection: "reagentStockBatches" },
    { stage: "report_count_invoices", collection: "invoices" },
    { stage: "report_count_payments", collection: "payments" },
    { stage: "report_invoice_totals", query: true }
  ];

  for (const { stage, path: profilePath, collection, query } of stages) {
    const { db, internals } = makeHarness();
    db.seed(`users/${ADMIN_UID}`, { role: "administrator", status: "active" });
    const firestoreError = Object.assign(new Error("internal Firestore detail"), {
      code: 9,
      firebaseErrorCode: "firestore/failed-precondition"
    });
    if (profilePath) db.readErrors.set(profilePath, firestoreError);
    if (collection) db.countErrors.set(collection, firestoreError);
    if (query) db.queryErrors.set("invoices", firestoreError);

    await assert.rejects(internals.getOperationalReport({
      auth: { uid: ADMIN_UID }, data: {}
    }), error => error === firestoreError
      && error.code === 9
      && error.firebaseErrorCode === "firestore/failed-precondition"
      && error.adminOperationStage === stage, `expected failure stage ${stage}`);
  }
});

test("User Management displays separate account, role-sync and password-email states", () => {
  for (const message of [
    "Account created; role synchronization pending",
    "Account created; role synchronization completed",
    "Password setup email pending",
    "Password setup email request accepted",
    "Password setup email failed; administrator action required"
  ]) {
    assert.ok(USERS_SOURCE.includes(message), `missing onboarding status message: ${message}`);
  }
  assert.match(USERS_SOURCE, /getAdminOperationStatusCall\(\{ operationId \}\)/);
  assert.match(USERS_SOURCE, /data-operation-context="\$\{context\}"/);
  assert.match(USERS_SOURCE, /button\.dataset\.operationContext === "account_creation" \? "account creation" : "user update"/);
  assert.match(USERS_SOURCE, /Another administrator operation is being processed/);
  assert.match(USERS_SOURCE, /earlier operation for this account is still waiting/);
  assert.match(USERS_SOURCE, /new Date\(result\.nextAttemptAt\)\.toLocaleString\(\)/);
  assert.match(USERS_SOURCE, /Diagnostic: \$\{esc\(result\.errorStage\)\}/);
  assert.match(USERS_SOURCE, /Automatic retries are disabled to prevent duplicate emails/);
});

test("Firebase Admin key normalization accepts multiline PEM with CRLF and surrounding whitespace", () => {
  const { internals } = makeHarness();
  const pem = "-----BEGIN PRIVATE KEY-----\nkey-material\n-----END PRIVATE KEY-----";

  assert.equal(
    internals.normalizeFirebasePrivateKey(` \t${pem.replace(/\n/g, "\r\n")}\r\n `),
    pem
  );
});

test("Firebase Admin key normalization expands escaped newlines", () => {
  const { internals } = makeHarness();
  const pem = "-----BEGIN PRIVATE KEY-----\nkey-material\n-----END PRIVATE KEY-----";
  const escapedPem = pem.replace(/\n/g, "\\n");
  const escapedCrlfPem = pem.replace(/\n/g, "\\r\\n");

  assert.equal(internals.normalizeFirebasePrivateKey(` ${escapedPem} `), pem);
  assert.equal(internals.normalizeFirebasePrivateKey(escapedCrlfPem), pem);
});

test("Firebase Admin key normalization rejects malformed PEM without exposing its contents", () => {
  const { internals } = makeHarness();
  const sensitiveText = "do-not-include-this-key-content";

  assert.throws(
    () => internals.normalizeFirebasePrivateKey(`-----BEGIN PRIVATE KEY-----${sensitiveText}`),
    error => {
      assert.match(error.message, /FIREBASE_PRIVATE_KEY/);
      assert.equal(error.message.includes(sensitiveText), false);
      return true;
    }
  );
});

function seedEquipmentRegistrar(db, { role = "coordinator", status = "active" } = {}) {
  db.seed(`users/${EQUIPMENT_REGISTRAR_UID}`, {
    uid: EQUIPMENT_REGISTRAR_UID, role, status
  });
  db.seed("equipmentCategories/centrifuge", { name: "Centrifuge", normalizedName: "centrifuge", status: "active", version: 1 });
  db.seed("labLocations/lab-a-room-1", { name: "Laboratory A", building: "Building A", room: "1", normalizedName: "laboratory a", status: "active", version: 1 });
}

function equipmentRegistrationRequest(overrides = {}, uid = EQUIPMENT_REGISTRAR_UID) {
  return {
    auth: uid ? { uid } : null,
    data: {
      assetCode: "fuw-eqp-001",
      name: "Centrifuge",
      categoryId: "centrifuge",
      locationId: "lab-a-room-1",
      manufacturer: "Example Instruments",
      model: "C-100",
      serialNumber: "SN-100",
      ...overrides
    }
  };
}

async function assertCallableCode(promise, code) {
  await assert.rejects(promise, error => error && error.code === code);
}

function seedAdminAndTarget(db, { role = "scientist", status = "active" } = {}) {
  db.seed(`users/${ADMIN_UID}`, { uid: ADMIN_UID, role: "administrator", status: "active" });
  db.seed(`users/${TARGET_UID}`, {
    uid: TARGET_UID, role, status,
    lastAdminOperationId: OPERATION_ID,
    lastAdminOperationSequence: 7,
    recentAdminOperationIds: [OPERATION_ID]
  });
}

function seedOperation(db, { type = "role", state = "pending", attempts = 0 } = {}) {
  db.seed(`adminOperations/${OPERATION_ID}`, {
    operationId: OPERATION_ID,
    sequence: 7,
    targetUid: TARGET_UID,
    type,
    from: type === "role" ? "researcher" : "suspended",
    to: type === "role" ? "scientist" : "active",
    state,
    attempts,
    manualRetryCount: 0,
    actorUid: ADMIN_UID,
    createdAt: new Date(),
    updatedAt: new Date()
  });
}

function seedAuth(auth, { role = "researcher", status = "active", disabled = false } = {}) {
  auth.users.set(TARGET_UID, {
    uid: TARGET_UID,
    email: "target@example.invalid",
    disabled,
    customClaims: { role, status, unrelatedClaim: "preserved" }
  });
}

test("late Auth write while pending advances the signal but preserves its active retry context", async () => {
  const { db, internals } = makeHarness();
  seedAdminAndTarget(db);
  db.seed(`adminReconciliations/${TARGET_UID}`, {
    targetUid: TARGET_UID, operationId: OPERATION_ID, version: 4,
    requestedProfileSequence: 7, includeDisabled: false, state: "pending",
    attempts: 3, manualRetryCount: 1, lastError: "temporary Auth failure"
  });

  await internals.signalLateAuthWrite({ operationId: OPERATION_ID, targetUid: TARGET_UID, type: "role" }, "stale-worker", 3);
  const signal = (await db.doc(`adminReconciliations/${TARGET_UID}`).get()).data();

  assert.equal(signal.state, "pending");
  assert.equal(signal.version, 5);
  assert.equal(signal.attempts, 3);
  assert.equal(signal.manualRetryCount, 1);
  assert.equal(signal.lastError, "temporary Auth failure");
});

test("late Auth write reopens needs_attention and the scheduled worker processes the bounded recovery", async () => {
  const { db, auth, internals } = makeHarness();
  seedAdminAndTarget(db);
  seedAuth(auth);
  db.seed(`adminReconciliations/${TARGET_UID}`, {
    targetUid: TARGET_UID, operationId: OPERATION_ID, version: 8,
    requestedProfileSequence: 7, includeDisabled: false, state: "needs_attention",
    attempts: 8, manualRetryCount: 2, lastError: "attempt limit reached"
  });

  await internals.signalLateAuthWrite({ operationId: OPERATION_ID, targetUid: TARGET_UID, type: "role" }, "stale-worker", 4);
  const reopened = (await db.doc(`adminReconciliations/${TARGET_UID}`).get()).data();
  assert.equal(reopened.state, "pending");
  assert.equal(reopened.version, 9);
  assert.equal(reopened.attempts, 0);
  assert.equal(reopened.manualRetryCount, 2);
  assert.equal(reopened.lastRecoveryAttemptCount, 8);
  assert.equal(reopened.lastRecoveryError, "attempt limit reached");
  assert.equal(reopened.lastError, "attempt limit reached");

  await internals.drainAdminOperations();
  const recovered = (await db.doc(`adminReconciliations/${TARGET_UID}`).get()).data();
  assert.equal(recovered.state, "synchronized", JSON.stringify(recovered));
  assert.equal(recovered.manualRetryCount, 2);
  assert.equal(auth.users.get(TARGET_UID).customClaims.role, "scientist");
});

test("two concurrent workers cannot both acquire the operation lease or process the same operation", async () => {
  const { db, auth, internals } = makeHarness();
  seedAdminAndTarget(db);
  seedOperation(db);
  seedAuth(auth);

  const [first, second] = await Promise.all([
    internals.drainAdminOperations(),
    internals.drainAdminOperations()
  ]);

  assert.equal([first, second].filter(result => result.busy).length, 1);
  assert.equal(auth.claimWrites, 1);
  assert.equal(auth.disabledWrites, 0);
  assert.equal(auth.revocations, 1);
  const operation = (await db.doc(`adminOperations/${OPERATION_ID}`).get()).data();
  assert.equal(operation.state, "synchronized");
  assert.equal(operation.attempts, 1);
});

test("concurrent status processing performs one disabled-state update", async () => {
  const { db, auth, internals } = makeHarness();
  seedAdminAndTarget(db, { role: "scientist", status: "active" });
  seedOperation(db, { type: "status" });
  auth.users.set(TARGET_UID, {
    uid: TARGET_UID,
    email: "target@example.invalid",
    disabled: true,
    customClaims: { role: "scientist", status: "suspended" }
  });

  await Promise.all([internals.drainAdminOperations(), internals.drainAdminOperations()]);

  assert.equal(auth.disabledWrites, 1);
  assert.equal(auth.users.get(TARGET_UID).disabled, false);
  assert.equal(auth.users.get(TARGET_UID).customClaims.status, "active");
  assert.equal((await db.doc(`adminOperations/${OPERATION_ID}`).get()).data().state, "synchronized");
});

test("authorized operation status checks drain pending work and return verified current status", async () => {
  const { db, auth, internals } = makeHarness();
  seedAdminAndTarget(db);
  seedOperation(db);
  seedAuth(auth);

  const status = await internals.getAdminOperationStatus({
    auth: { uid: ADMIN_UID },
    data: { operationId: OPERATION_ID }
  });

  assert.equal(status.state, "synchronized");
  assert.equal(status.currentAuthStatus, "synchronized");
  assert.equal(status.workerBusy, false);
  assert.equal(status.workerProcessed, 1);
  assert.equal(auth.users.get(TARGET_UID).customClaims.role, "scientist");
});

test("auth marker creation and updates replace stale fields, retry commit failures, and reconcile", async () => {
  for (const markerExists of [false, true]) {
    const { db, auth, clock, internals } = makeHarness();
    seedAdminAndTarget(db);
    seedOperation(db);
    seedAuth(auth);
    const markerPath = `adminReconciliations/${TARGET_UID}`;
    if (markerExists) {
      db.seed(markerPath, {
        targetUid: TARGET_UID,
        operationId: OPERATION_ID,
        version: 4,
        requestedProfileSequence: 7,
        includeDisabled: false,
        state: "synchronized",
        attempts: 2,
        manualRetryCount: 1,
        nextAttemptAt: new FakeTimestamp(clock.now + 60_000),
        lastError: "stale failure detail",
        lastErrorCode: "internal",
        lastErrorStage: "old_stage"
      });
    }

    const sensitiveText = "private Firestore transaction details";
    const grpcCause = Object.assign(new Error(sensitiveText), {
      code: 9,
      firebaseErrorCode: "firestore/failed-precondition"
    });
    const transactionError = new Error("wrapped Firestore failure", { cause: grpcCause });
    db.failWritePath = markerPath;
    db.writeErrors.set(markerPath, transactionError);
    const diagnostics = [];
    const originalConsoleError = console.error;
    console.error = (...args) => diagnostics.push(args);

    let status;
    try {
      status = await internals.getAdminOperationStatus({
        auth: { uid: ADMIN_UID },
        data: { operationId: OPERATION_ID }
      });
    } finally {
      console.error = originalConsoleError;
    }

    const failedOperation = (await db.doc(`adminOperations/${OPERATION_ID}`).get()).data();
    assert.equal(status.state, "pending");
    assert.equal(status.pendingReason, "retry_backoff");
    assert.equal(status.errorCode, "firestore/failed-precondition");
    assert.equal(status.errorStage, "firestore_auth_marker_commit");
    assert.equal(failedOperation.attempts, 1);
    assert.equal(failedOperation.lastErrorCode, "firestore/failed-precondition");
    assert.equal(failedOperation.lastErrorStage, "firestore_auth_marker_commit");
    assert.equal(diagnostics[0][1].stage, "firestore_auth_marker_commit");
    assert.equal(diagnostics[0][1].firebaseErrorCode, "firestore/failed-precondition");
    assert.equal(diagnostics[0][1].originalErrorCode, "9");
    assert.equal(JSON.stringify(diagnostics).includes(sensitiveText), false);
    assert.equal(status.errorSummary.includes(sensitiveText), false);

    clock.now += 30_000;
    status = await internals.getAdminOperationStatus({
      auth: { uid: ADMIN_UID },
      data: { operationId: OPERATION_ID }
    });

    const synchronizedMarker = (await db.doc(markerPath).get()).data();
    assert.equal(status.state, "synchronized");
    assert.equal(synchronizedMarker.state, "synchronized");
    assert.equal(synchronizedMarker.version, markerExists ? 5 : 1);
    assert.equal(Object.hasOwn(synchronizedMarker, "nextAttemptAt"), false);
    assert.equal(Object.hasOwn(synchronizedMarker, "lastError"), false);
    assert.equal(Object.hasOwn(synchronizedMarker, "lastErrorCode"), false);
    assert.equal(Object.hasOwn(synchronizedMarker, "lastErrorStage"), false);
  }
});

test("auth marker transaction read failures retain nested gRPC codes and exact stages", async () => {
  const { db, auth, internals } = makeHarness();
  seedAdminAndTarget(db);
  seedOperation(db);
  seedAuth(auth);
  const sensitiveText = "private transaction read details";
  const firestoreError = new Error("Firestore wrapper", {
    cause: Object.assign(new Error(sensitiveText), { status: "FAILED_PRECONDITION" })
  });
  db.readErrors.set(`adminReconciliations/${TARGET_UID}`, firestoreError);
  const diagnostics = [];
  const originalConsoleError = console.error;
  console.error = (...args) => diagnostics.push(args);

  let status;
  try {
    status = await internals.getAdminOperationStatus({
      auth: { uid: ADMIN_UID },
      data: { operationId: OPERATION_ID }
    });
  } finally {
    console.error = originalConsoleError;
  }

  assert.equal(status.state, "pending");
  assert.equal(status.errorCode, "failed-precondition");
  assert.equal(status.errorStage, "firestore_auth_marker_signal_read");
  assert.equal(diagnostics[0][1].stage, "firestore_auth_marker_signal_read");
  assert.equal(diagnostics[0][1].errorCode, "failed-precondition");
  assert.equal(JSON.stringify(diagnostics).includes(sensitiveText), false);
  assert.equal(status.errorSummary.includes(sensitiveText), false);
});

test("manual reconciliation retries a terminal operation and synchronizes its marker", async () => {
  const { db, auth, internals } = makeHarness();
  seedAdminAndTarget(db);
  seedAuth(auth);
  seedOperation(db, { state: "needs_attention", attempts: 8 });
  db.seed(`adminReconciliations/${TARGET_UID}`, {
    targetUid: TARGET_UID,
    operationId: OPERATION_ID,
    version: 8,
    requestedProfileSequence: 7,
    includeDisabled: false,
    state: "needs_attention",
    attempts: 8,
    manualRetryCount: 0,
    lastError: "previous safe failure"
  });

  const result = await internals.requestAdminOperationReconciliation({
    auth: { uid: ADMIN_UID },
    data: { operationId: OPERATION_ID }
  });
  const operation = (await db.doc(`adminOperations/${OPERATION_ID}`).get()).data();
  const signal = (await db.doc(`adminReconciliations/${TARGET_UID}`).get()).data();

  assert.equal(result.alreadyRequested, false);
  assert.equal(result.state, "synchronized");
  assert.equal(operation.state, "synchronized");
  assert.equal(operation.manualRetryCount, 1);
  assert.equal(signal.state, "synchronized");
  assert.equal(signal.manualRetryCount, 1);
  assert.equal(auth.users.get(TARGET_UID).customClaims.role, "scientist");
});

test("operation status checks report an active worker without competing for its lease", async () => {
  const { db, auth, clock, internals } = makeHarness();
  seedAdminAndTarget(db);
  seedOperation(db);
  seedAuth(auth);
  db.seed("system/adminOperationWorker", {
    ownerId: "active-worker", generation: 1,
    leaseExpiresAt: new FakeTimestamp(clock.now + 60_000)
  });

  const status = await internals.getAdminOperationStatus({
    auth: { uid: ADMIN_UID },
    data: { operationId: OPERATION_ID }
  });

  assert.equal(status.state, "pending");
  assert.equal(status.workerBusy, true);
  assert.equal(status.workerProcessed, 0);
  assert.equal(status.pendingReason, "worker_busy");
  assert.equal(status.workerLeaseExpiresAt, new Date(clock.now + 60_000).toISOString());
  assert.equal(auth.claimWrites, 0);
});

test("status checks expose retry backoff and log the Auth failure stage without sensitive details", async () => {
  const { db, auth, clock, internals } = makeHarness();
  seedAdminAndTarget(db);
  seedOperation(db);
  seedAuth(auth);
  const privateDetails = "service-account-private-key admin@example.test";
  auth.setCustomUserClaims = async () => {
    const error = new Error(privateDetails);
    error.code = "auth/insufficient-permission";
    throw error;
  };
  const diagnostics = [];
  const originalConsoleError = console.error;
  console.error = (...args) => diagnostics.push(args);

  let status;
  try {
    status = await internals.getAdminOperationStatus({
      auth: { uid: ADMIN_UID },
      data: { operationId: OPERATION_ID }
    });
  } finally {
    console.error = originalConsoleError;
  }

  const operation = (await db.doc(`adminOperations/${OPERATION_ID}`).get()).data();
  assert.equal(status.state, "pending");
  assert.equal(status.pendingReason, "retry_backoff");
  assert.equal(status.nextAttemptAt, new Date(clock.now + 30_000).toISOString());
  assert.equal(operation.lastErrorCode, "auth/insufficient-permission");
  assert.match(operation.lastError, /service-account permissions/);
  assert.equal(operation.lastError.includes(privateDetails), false);
  assert.equal(JSON.stringify(diagnostics).includes(privateDetails), false);
  assert.equal(diagnostics[0][0], "[FUW-CLMIS] Admin operation failed");
  assert.deepEqual(JSON.parse(JSON.stringify(diagnostics[0][1])), {
    event: "admin_operation_stage_failed",
    operationId: OPERATION_ID,
    jobType: "operation",
    stage: "auth_set_custom_claims",
    errorCode: "auth/insufficient-permission",
    attempt: 1
  });
});

test("operation completion Firestore writes report their exact failure stage and retry in UTC", async () => {
  const { db, auth, clock, internals } = makeHarness();
  seedAdminAndTarget(db);
  seedOperation(db);
  seedAuth(auth);
  const diagnostics = [];
  const originalConsoleError = console.error;
  console.error = (...args) => diagnostics.push(args);
  auth.revokeRefreshTokens = async () => {
    db.failWritePath = `adminOperations/${OPERATION_ID}`;
  };

  let status;
  try {
    status = await internals.getAdminOperationStatus({
      auth: { uid: ADMIN_UID },
      data: { operationId: OPERATION_ID }
    });
  } finally {
    console.error = originalConsoleError;
  }

  const operation = (await db.doc(`adminOperations/${OPERATION_ID}`).get()).data();
  assert.equal(status.state, "pending");
  assert.equal(status.pendingReason, "retry_backoff");
  assert.equal(status.nextAttemptAt, new Date(clock.now + 30_000).toISOString());
  assert.equal(operation.state, "pending");
  assert.equal(operation.lastErrorCode, "unknown");
  assert.equal(operation.lastErrorStage, "firestore_operation_completion");
  assert.equal(status.errorCode, "unknown");
  assert.equal(status.errorStage, "firestore_operation_completion");
  assert.equal(diagnostics[0][1].stage, "firestore_operation_completion");
  assert.equal(diagnostics[0][1].errorCode, "unknown");
});

test("custom-claims verification failures identify the second Auth lookup and remain retryable", async () => {
  const { db, auth, clock, internals } = makeHarness();
  seedAdminAndTarget(db);
  seedOperation(db);
  seedAuth(auth);
  const getUser = auth.getUser.bind(auth);
  let lookups = 0;
  auth.getUser = async uid => {
    lookups++;
    if (lookups === 2) {
      const error = new Error("sensitive Auth response details");
      error.code = "auth/internal-error";
      throw error;
    }
    return getUser(uid);
  };
  const diagnostics = [];
  const originalConsoleError = console.error;
  console.error = (...args) => diagnostics.push(args);

  let status;
  try {
    status = await internals.getAdminOperationStatus({
      auth: { uid: ADMIN_UID },
      data: { operationId: OPERATION_ID }
    });
  } finally {
    console.error = originalConsoleError;
  }

  const operation = (await db.doc(`adminOperations/${OPERATION_ID}`).get()).data();
  assert.equal(lookups, 2);
  assert.equal(status.state, "pending");
  assert.equal(status.nextAttemptAt, new Date(clock.now + 30_000).toISOString());
  assert.equal(operation.lastErrorCode, "auth/internal-error");
  assert.equal(operation.lastErrorStage, "auth_verify_claims");
  assert.equal(status.errorCode, "auth/internal-error");
  assert.equal(status.errorStage, "auth_verify_claims");
  assert.equal(diagnostics[0][1].stage, "auth_verify_claims");
  assert.equal(diagnostics[0][1].errorCode, "auth/internal-error");
  assert.equal(JSON.stringify(diagnostics).includes("sensitive Auth response details"), false);
});

test("expired worker leases are identified when an operation failure cannot be persisted", async () => {
  const { db, auth, clock, internals } = makeHarness();
  seedAdminAndTarget(db);
  seedOperation(db);
  seedAuth(auth);
  auth.setCustomUserClaims = async () => {
    db.seed("system/adminOperationWorker", {
      ownerId: "expired-worker",
      generation: 1,
      leaseExpiresAt: new FakeTimestamp(clock.now - 1)
    });
    const error = new Error("private Auth failure details");
    error.code = "auth/internal-error";
    throw error;
  };
  const diagnostics = [];
  const originalConsoleError = console.error;
  console.error = (...args) => diagnostics.push(args);

  let status;
  try {
    status = await internals.getAdminOperationStatus({
      auth: { uid: ADMIN_UID },
      data: { operationId: OPERATION_ID }
    });
  } finally {
    console.error = originalConsoleError;
  }

  const operation = (await db.doc(`adminOperations/${OPERATION_ID}`).get()).data();
  assert.equal(status.state, "pending");
  assert.equal(status.pendingReason, "failure_persist_failed");
  assert.equal(operation.attempts, 1);
  assert.equal(operation.nextAttemptAt, undefined);
  assert.ok(diagnostics.some((entry) => entry[1].stage === "firestore_operation_failure_not_applied"));
  assert.equal(JSON.stringify(diagnostics).includes("private Auth failure details"), false);
});

test("reconciliation failures log the original operation id and distinguish the reconciliation job", async () => {
  const { db, auth, clock, internals } = makeHarness();
  seedAdminAndTarget(db);
  seedAuth(auth);
  auth.setCustomUserClaims = async () => {
    const error = new Error("sensitive exception text");
    error.code = "auth/insufficient-permission";
    throw error;
  };
  db.seed(`adminReconciliations/${TARGET_UID}`, {
    targetUid: TARGET_UID,
    operationId: OPERATION_ID,
    version: 1,
    requestedProfileSequence: 7,
    includeDisabled: false,
    state: "pending",
    attempts: 0,
    manualRetryCount: 0,
    requestedAt: new Date()
  });
  const diagnostics = [];
  const originalConsoleError = console.error;
  console.error = (...args) => diagnostics.push(args);

  try { await internals.drainAdminOperations(); }
  finally { console.error = originalConsoleError; }

  const signal = (await db.doc(`adminReconciliations/${TARGET_UID}`).get()).data();
  assert.equal(signal.state, "pending");
  assert.equal(signal.attempts, 1);
  assert.equal(signal.nextAttemptAt.toMillis(), clock.now + 30_000);
  assert.equal(diagnostics[0][1].operationId, OPERATION_ID);
  assert.equal(diagnostics[0][1].jobType, "reconciliation");
  assert.equal(diagnostics[0][1].stage, "auth_set_custom_claims");
  assert.equal(diagnostics[0][1].errorCode, "auth/insufficient-permission");
  assert.equal(JSON.stringify(diagnostics).includes("sensitive exception text"), false);
});

test("a later same-user operation reports the earlier operation that blocks queue ordering", async () => {
  const { db, auth, clock, internals } = makeHarness();
  const laterOperationId = "22222222-2222-4222-8222-222222222222";
  seedAdminAndTarget(db);
  seedAuth(auth);
  seedOperation(db, { state: "pending" });
  await db.doc(`adminOperations/${OPERATION_ID}`).update({
    sequence: 6,
    nextAttemptAt: new FakeTimestamp(clock.now + 60_000)
  });
  db.seed("adminOperations/33333333-3333-4333-8333-333333333333", {
    operationId: "33333333-3333-4333-8333-333333333333",
    sequence: 5,
    targetUid: "another-user-uid",
    type: "role",
    state: "pending",
    attempts: 1,
    manualRetryCount: 0,
    nextAttemptAt: new FakeTimestamp(clock.now + 15_000),
    actorUid: ADMIN_UID,
    createdAt: new Date(),
    updatedAt: new Date()
  });
  db.seed(`adminOperations/${laterOperationId}`, {
    operationId: laterOperationId,
    sequence: 7,
    targetUid: TARGET_UID,
    type: "role",
    from: "researcher",
    to: "scientist",
    state: "pending",
    attempts: 0,
    manualRetryCount: 0,
    nextAttemptAt: new FakeTimestamp(clock.now + 30_000),
    actorUid: ADMIN_UID,
    createdAt: new Date(),
    updatedAt: new Date()
  });

  const status = await internals.getAdminOperationStatus({
    auth: { uid: ADMIN_UID },
    data: { operationId: laterOperationId }
  });

  assert.equal(status.operationId, laterOperationId);
  assert.equal(status.state, "pending");
  assert.equal(status.workerProcessed, 0);
  assert.equal(status.pendingReason, "sequence_blocked");
  assert.equal(status.nextEligibleAt, new Date(clock.now + 60_000).toISOString());
  assert.equal(status.nextAttemptAt, new Date(clock.now + 60_000).toISOString());
});

test("operation status checks preserve authorization and report safe failure causes", async () => {
  const { db, auth, internals } = makeHarness();
  seedAdminAndTarget(db);
  seedOperation(db);
  seedAuth(auth);
  auth.getUser = async () => {
    const error = new Error("private credential detail");
    error.code = "auth/insufficient-permission";
    throw error;
  };
  const diagnostics = [];
  const originalConsoleError = console.error;
  console.error = (...args) => diagnostics.push(args);

  let status;
  try {
    await assertCallableCode(internals.getAdminOperationStatus({
      auth: { uid: TARGET_UID },
      data: { operationId: OPERATION_ID }
    }), "permission-denied");
    assert.equal((await db.doc(`adminOperations/${OPERATION_ID}`).get()).data().state, "pending");
    assert.equal(auth.claimWrites, 0);

    status = await internals.getAdminOperationStatus({
      auth: { uid: ADMIN_UID },
      data: { operationId: OPERATION_ID }
    });
  } finally {
    console.error = originalConsoleError;
  }
  const operation = (await db.doc(`adminOperations/${OPERATION_ID}`).get()).data();
  assert.equal(status.state, "pending");
  assert.match(status.errorSummary, /Vercel service-account permissions/);
  assert.equal(status.errorSummary.includes("private credential detail"), false);
  assert.equal(operation.lastError.includes("private credential detail"), false);
  assert.equal(operation.lastErrorCode, "auth/insufficient-permission");
  assert.equal(operation.lastErrorStage, "auth_user_lookup");
  assert.equal(diagnostics[0][1].stage, "auth_user_lookup");
  assert.equal(diagnostics[0][1].errorCode, "auth/insufficient-permission");
  assert.equal(JSON.stringify(diagnostics).includes("private credential detail"), false);
});

test("a worker failure after mutating Auth leaves a durable signal for later recovery", async () => {
  const { db, auth, internals } = makeHarness();
  seedAdminAndTarget(db);
  seedOperation(db);
  seedAuth(auth);
  auth.failAfterNextClaimWrite = true;

  await internals.drainAdminOperations();
  const interruptedSignal = (await db.doc(`adminReconciliations/${TARGET_UID}`).get()).data();
  const interruptedOperation = (await db.doc(`adminOperations/${OPERATION_ID}`).get()).data();
  assert.equal(interruptedSignal.state, "pending");
  assert.equal(interruptedOperation.state, "pending");
  assert.equal(auth.users.get(TARGET_UID).customClaims.role, "scientist");

  await internals.drainAdminOperations();
  const recoveredSignal = (await db.doc(`adminReconciliations/${TARGET_UID}`).get()).data();
  const recoveredOperation = (await db.doc(`adminOperations/${OPERATION_ID}`).get()).data();
  assert.equal(recoveredSignal.state, "synchronized", JSON.stringify(recoveredSignal));
  assert.equal(recoveredOperation.state, "synchronized");
  assert.equal(recoveredOperation.synchronizedProfileSequence, 7);
  assert.equal(recoveredSignal.manualRetryCount, 0);
  assert.equal(auth.users.get(TARGET_UID).customClaims.unrelatedClaim, "preserved");
});

test("reconciliation recovery completes the linked provisioning operation before sending setup email", async () => {
  const { db, auth, fetchCalls, internals } = makeHarness();
  seedAdminAndTarget(db);
  seedAuth(auth);
  auth.failAfterNextClaimWrite = true;
  const created = await internals.adminCreateUser({
    auth: { uid: ADMIN_UID },
    data: {
      email: "recovered-user@example.invalid", displayName: "Recovered User",
      role: "technician", staffId: "", department: ""
    },
    rawRequest: { ip: "203.0.113.15", headers: {} }
  });

  assert.equal(created.roleSynchronizationStatus, "pending");
  assert.equal(created.passwordSetupEmailStatus, "pending");
  assert.equal(fetchCalls.length, 0);

  await internals.drainAdminOperations();

  const operation = (await db.doc(`adminOperations/${created.operationId}`).get()).data();
  const profile = (await db.doc(`users/${created.uid}`).get()).data();
  const emailOperation = (await db.doc(`passwordSetupEmailOperations/${created.uid}`).get()).data();
  assert.equal(operation.state, "synchronized");
  assert.equal(profile.passwordSetupEmailStatus, "accepted");
  assert.equal(emailOperation.state, "accepted");
  assert.equal(fetchCalls.length, 1);
});

test("user creation sends Firebase's password reset email for the provisioned account without exposing action data", async () => {
  const { db, auth, fetchCalls, fetchResponseBodyReads, internals } = makeHarness();
  seedAdminAndTarget(db);
  seedAuth(auth);
  const createRequest = { auth: { uid: ADMIN_UID }, data: {
    email: "new-user@example.invalid", displayName: "Test User", role: "technician",
    staffId: "T-1", department: "Lab"
  }, rawRequest: { ip: "203.0.113.8", headers: {} } };
  const created = await internals.adminCreateUser(createRequest);
  assert.equal(created.uid, "test-user-1");
  assert.equal(created.accountCreationStatus, "created");
  assert.equal(created.roleSynchronizationStatus, "completed");
  assert.equal(created.passwordSetupEmailStatus, "accepted");
  assert.equal(created.passwordSetupEmailRetryable, false);
  assert.equal(created.passwordSetupEmailAttempts, 1);
  assert.equal(Object.hasOwn(created, "resetLink"), false);
  assert.equal(Object.hasOwn(created, "resetLinkGenerated"), false);
  assert.equal(auth.resetLinkGenerations, 0);
  assert.equal(auth.createdPasswords.length, 1);
  assert.match(auth.createdPasswords[0], /^[A-Za-z0-9_-]{32}$/);
  assert.equal(JSON.stringify(created).includes(auth.createdPasswords[0]), false);
  const createdProfile = (await db.doc("users/test-user-1").get()).data();
  assert.equal(createdProfile.passwordSetupEmailStatus, "accepted");
  assert.equal(createdProfile.passwordSetupEmailAttempts, 1);
  const authMarker = (await db.doc("adminReconciliations/test-user-1").get()).data();
  assert.equal(authMarker.state, "synchronized");
  assert.equal(authMarker.targetUid, created.uid);
  assert.equal(authMarker.operationId, created.operationId);
  assert.equal(authMarker.requestedProfileSequence, createdProfile.lastAdminOperationSequence);
  const emailOperation = (await db.doc("passwordSetupEmailOperations/test-user-1").get()).data();
  assert.equal(emailOperation.state, "accepted");
  assert.equal(Object.hasOwn(emailOperation, "requestIp"), false);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchResponseBodyReads(), 0);
  assert.match(fetchCalls[0].url, /^https:\/\/identitytoolkit\.googleapis\.com\/v1\/accounts:sendOobCode\?key=/);
  assert.equal(fetchCalls[0].options.method, "POST");
  assert.deepEqual(JSON.parse(fetchCalls[0].options.body), {
    requestType: "PASSWORD_RESET",
    email: "new-user@example.invalid",
    userIp: "203.0.113.8",
    returnOobLink: false
  });
  assert.equal(JSON.stringify([...db.documents.values()]).includes("oobCode"), false);
  assert.equal(JSON.stringify([...db.documents.values()]).includes("resetLink"), false);
  assert.equal(JSON.stringify([...db.documents.values()]).includes(auth.createdPasswords[0]), false);
  assert.equal(db.count("users"), 3);
  assert.equal(auth.users.size, 2);
  assert.equal(db.count("adminOperations"), 1);
  assert.equal(db.count("auditLogs"), 1);
});

test("Firebase email request failures are retryable and the scheduled worker retries without duplicating accepted requests", async () => {
  const { db, auth, clock, fetchCalls, internals } = makeHarness({
    fetchResponses: [{ ok: false, status: 429 }, { ok: true, status: 200 }]
  });
  seedAdminAndTarget(db);
  seedAuth(auth);
  const created = await internals.adminCreateUser({
    auth: { uid: ADMIN_UID },
    data: {
      email: "retry-user@example.invalid", displayName: "Retry User", role: "technician",
      staffId: "", department: ""
    },
    rawRequest: { ip: "203.0.113.9", headers: {} }
  });
  assert.equal(created.passwordSetupEmailStatus, "pending");
  assert.equal(created.passwordSetupEmailRetryable, true);
  assert.equal(created.passwordSetupEmailAttempts, 1);
  assert.equal(fetchCalls.length, 1);
  const queued = (await db.doc(`passwordSetupEmailOperations/${created.uid}`).get()).data();
  assert.equal(queued.state, "pending");
  assert.equal(queued.retryable, true);
  assert.equal(queued.requestIp, "203.0.113.9");

  clock.now += 30_000;
  await internals.drainAdminOperations();
  const acceptedProfile = (await db.doc(`users/${created.uid}`).get()).data();
  assert.equal(acceptedProfile.passwordSetupEmailStatus, "accepted");
  assert.equal(acceptedProfile.passwordSetupEmailAttempts, 2);
  assert.equal(fetchCalls.length, 2);

  const retryRequest = {
    auth: { uid: ADMIN_UID },
    data: { uid: created.uid, operationId: created.operationId },
    rawRequest: { ip: "203.0.113.9", headers: {} }
  };
  const duplicate = await internals.requestPasswordSetupEmail(retryRequest);
  assert.equal(duplicate.passwordSetupEmailStatus, "accepted");
  assert.equal(duplicate.alreadyRequested, true);
  assert.equal(fetchCalls.length, 2);
});

test("uncertain or stale email requests are not retried to avoid duplicate setup emails", async () => {
  const { db, auth, clock, fetchCalls, internals } = makeHarness();
  seedAdminAndTarget(db);
  seedAuth(auth);
  const created = await internals.adminCreateUser({
    auth: { uid: ADMIN_UID },
    data: {
      email: "uncertain-email@example.invalid", displayName: "Uncertain Email",
      role: "technician", staffId: "", department: ""
    },
    rawRequest: { ip: "203.0.113.16", headers: {} }
  });
  assert.equal(created.passwordSetupEmailStatus, "accepted");
  assert.equal(fetchCalls.length, 1);

  const emailRef = db.doc(`passwordSetupEmailOperations/${created.uid}`);
  const currentEmail = (await emailRef.get()).data();
  await emailRef.update({
    state: "sending",
    requestIp: "203.0.113.16",
    attemptStartedAt: new FakeTimestamp(clock.now - 10 * 60 * 1000 - 1)
  });
  await db.doc(`users/${created.uid}`).update({ passwordSetupEmailStatus: "pending" });

  await internals.drainAdminOperations();

  const failedEmail = (await emailRef.get()).data();
  const profile = (await db.doc(`users/${created.uid}`).get()).data();
  assert.equal(failedEmail.state, "failed");
  assert.equal(failedEmail.failureCode, "request_outcome_unknown");
  assert.equal(failedEmail.retryable, false);
  assert.equal(Object.hasOwn(failedEmail, "requestIp"), false);
  assert.equal(profile.passwordSetupEmailFailureCode, "request_outcome_unknown");
  assert.equal(fetchCalls.length, 1);

  const retryResult = await internals.requestPasswordSetupEmail({
    auth: { uid: ADMIN_UID },
    data: { uid: created.uid, operationId: created.operationId },
    rawRequest: { ip: "203.0.113.16", headers: {} }
  });
  assert.equal(retryResult.passwordSetupEmailStatus, "failed");
  assert.equal(retryResult.passwordSetupEmailManualRetryAvailable, false);
  assert.equal(retryResult.alreadyRequested, true);
  assert.equal(fetchCalls.length, 1);
});

test("a Firebase server error leaves the email request outcome unknown rather than retrying", async () => {
  const { db, auth, fetchCalls, internals } = makeHarness({
    fetchResponses: [{ ok: false, status: 503 }]
  });
  seedAdminAndTarget(db);
  seedAuth(auth);
  const created = await internals.adminCreateUser({
    auth: { uid: ADMIN_UID },
    data: {
      email: "server-error-email@example.invalid", displayName: "Server Error",
      role: "technician", staffId: "", department: ""
    },
    rawRequest: { ip: "203.0.113.17", headers: {} }
  });
  assert.equal(created.passwordSetupEmailStatus, "failed");
  assert.equal(created.passwordSetupEmailFailureCode, "request_outcome_unknown");
  assert.equal(created.passwordSetupEmailRetryable, false);
  assert.equal(created.passwordSetupEmailManualRetryAvailable, false);
  assert.equal(fetchCalls.length, 1);
});

test("missing Web API key fails closed without sending or exposing password setup data", async () => {
  const { db, auth, fetchCalls, internals } = makeHarness({ webApiKey: "" });
  seedAdminAndTarget(db);
  seedAuth(auth);
  const created = await internals.adminCreateUser({
    auth: { uid: ADMIN_UID },
    data: {
      email: "missing-key@example.invalid", displayName: "Missing Key", role: "technician",
      staffId: "", department: ""
    },
    rawRequest: { ip: "203.0.113.14", headers: {} }
  });

  assert.equal(created.passwordSetupEmailStatus, "failed");
  assert.equal(created.passwordSetupEmailFailureCode, "configuration_missing");
  assert.equal(created.passwordSetupEmailManualRetryAvailable, true);
  assert.equal(fetchCalls.length, 0);
  assert.equal(Object.hasOwn(created, "resetLink"), false);
  assert.equal(Object.hasOwn(created, "password"), false);
  assert.equal(JSON.stringify([...db.documents.values()]).includes("oobCode"), false);
});

test("a terminal email failure can only be manually retried by an administrator for its matching operation", async () => {
  const { db, auth, fetchCalls, internals } = makeHarness({
    fetchResponses: [{ ok: false, status: 400 }, { ok: true, status: 200 }]
  });
  seedAdminAndTarget(db);
  seedAuth(auth);
  const created = await internals.adminCreateUser({
    auth: { uid: ADMIN_UID },
    data: {
      email: "manual-retry@example.invalid", displayName: "Manual Retry", role: "technician",
      staffId: "", department: ""
    },
    rawRequest: { ip: "203.0.113.11", headers: {} }
  });
  assert.equal(created.passwordSetupEmailStatus, "failed");
  assert.equal(created.passwordSetupEmailManualRetryAvailable, true);
  assert.equal(fetchCalls.length, 1);
  db.seed("users/second-admin-uid", {
    uid: "second-admin-uid", role: "administrator", status: "active"
  });

  await assertCallableCode(internals.requestPasswordSetupEmail({
    auth: { uid: TARGET_UID },
    data: { uid: created.uid, operationId: created.operationId },
    rawRequest: { ip: "203.0.113.12", headers: {} }
  }), "permission-denied");
  await assertCallableCode(internals.requestPasswordSetupEmail({
    auth: { uid: ADMIN_UID },
    data: { uid: TARGET_UID, operationId: created.operationId },
    rawRequest: { ip: "203.0.113.12", headers: {} }
  }), "not-found");
  assert.equal(fetchCalls.length, 1);

  const retried = await internals.requestPasswordSetupEmail({
    auth: { uid: "second-admin-uid" },
    data: { uid: created.uid, operationId: created.operationId },
    rawRequest: { ip: "203.0.113.13", headers: {} }
  });
  assert.equal(retried.passwordSetupEmailStatus, "accepted");
  assert.equal(retried.passwordSetupEmailManualRetryAvailable, false);
  assert.equal(fetchCalls.length, 2);
  assert.equal((await db.doc(`passwordSetupEmailOperations/${created.uid}`).get()).data().manualRetryCount, 1);
});

test("user creation reports role synchronization and password email request statuses separately", async () => {
  const { db, auth, clock, fetchCalls, internals } = makeHarness();
  seedAdminAndTarget(db);
  seedAuth(auth);
  db.seed("system/adminOperationWorker", {
    ownerId: "active-worker", generation: 1,
    leaseExpiresAt: new FakeTimestamp(clock.now + 60_000)
  });

  const created = await internals.adminCreateUser({
    auth: { uid: ADMIN_UID },
    data: {
      email: "pending-user@example.invalid", displayName: "Pending User", role: "technician",
      staffId: "", department: ""
    }
  });

  assert.equal(created.accountCreationStatus, "created");
  assert.equal(created.roleSynchronizationStatus, "pending");
  assert.equal(created.passwordSetupEmailStatus, "pending");
  assert.equal(created.passwordSetupEmailRetryable, true);
  assert.equal(Object.hasOwn(created, "resetLink"), false);
  assert.equal(fetchCalls.length, 0);
  assert.equal(auth.users.size, 2);
  assert.equal((await db.doc(`adminOperations/${created.operationId}`).get()).data().state, "pending");
});

test("adminCreateUser still rejects non-administrators before creating an Auth user", async () => {
  const { db, auth, fetchCalls, internals } = makeHarness();
  seedAdminAndTarget(db);
  const request = {
    auth: { uid: TARGET_UID },
    data: {
      email: "unauthorized@example.invalid", displayName: "Unauthorized",
      role: "technician", staffId: "", department: ""
    }
  };

  await assertCallableCode(internals.adminCreateUser(request), "permission-denied");
  assert.equal(auth.createAttempts, 0);
  assert.equal(db.count("users"), 2);
  assert.equal(db.count("adminOperations"), 0);
  await assertCallableCode(internals.requestPasswordSetupEmail({
    auth: { uid: TARGET_UID },
    data: { uid: TARGET_UID, operationId: OPERATION_ID },
    rawRequest: { ip: "203.0.113.10", headers: {} }
  }), "permission-denied");
  assert.equal(fetchCalls.length, 0);
});

test("adminCreateUser logs only a safe stage when Firebase Auth account creation fails", async () => {
  const { db, auth, internals } = makeHarness();
  seedAdminAndTarget(db);
  const sensitiveDetails = "private-key-material new-user@example.test";
  auth.createUser = async () => {
    const error = new Error(sensitiveDetails);
    error.code = "auth/internal-error";
    throw error;
  };
  const diagnostics = [];
  const originalConsoleError = console.error;
  console.error = (...args) => diagnostics.push(args);

  try {
    await assertCallableCode(internals.adminCreateUser({
      auth: { uid: ADMIN_UID },
      data: {
        email: "new-user@example.test", displayName: "New User", role: "technician",
        staffId: "", department: ""
      }
    }), "internal");
  } finally {
    console.error = originalConsoleError;
  }

  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0][1].stage, "auth_account_creation");
  assert.equal(diagnostics[0][1].errorCode, "auth/internal-error");
  assert.equal(JSON.stringify(diagnostics).includes(sensitiveDetails), false);
  assert.equal(db.count("users"), 2);
  assert.equal(auth.users.size, 0);
});

test("unchanged role/status requests and duplicate email creation do not duplicate records", async () => {
  const { db, auth, internals } = makeHarness();
  seedAdminAndTarget(db);
  seedAuth(auth);
  const request = uid => ({ auth: { uid }, data: {} });

  const roleResult = await internals.setUserRole({ ...request(ADMIN_UID), data: { uid: TARGET_UID, role: "scientist" } });
  const statusResult = await internals.setUserStatus({ ...request(ADMIN_UID), data: { uid: TARGET_UID, status: "active" } });
  assert.equal(roleResult.unchanged, true);
  assert.equal(statusResult.unchanged, true);
  assert.equal(db.count("adminOperations"), 0);
  assert.equal(db.count("auditLogs"), 0);
  assert.equal(auth.claimWrites, 0);
  assert.equal(auth.disabledWrites, 0);

  const createRequest = { auth: { uid: ADMIN_UID }, data: {
    email: "new-user@example.invalid", displayName: "Test User", role: "technician",
    staffId: "T-1", department: "Lab"
  } };
  await internals.adminCreateUser(createRequest);
  assert.equal(auth.users.size, 2);
  assert.equal(db.count("users"), 3);

  await assert.rejects(internals.adminCreateUser(createRequest), error => error.code === "already-exists");
  assert.equal(auth.users.size, 2);
  assert.equal(db.count("users"), 3);
  assert.equal(db.count("adminOperations"), 1);
  assert.equal(db.count("auditLogs"), 1);
});

test("an expired lease is replaced safely and stale workers cannot alter the recovered operation or lease", async () => {
  const { db, auth, clock, internals } = makeHarness();
  seedAdminAndTarget(db);
  seedOperation(db);
  seedAuth(auth);
  db.seed("auditLogs/original-operation-audit", { action: "user.role_change", recordId: TARGET_UID });
  db.seed("system/adminOperationWorker", {
    ownerId: "expired-worker", generation: 4,
    leaseExpiresAt: { toMillis: () => clock.now - 1 }
  });

  const replacementGeneration = await internals.acquireOperationLease("replacement-worker");
  assert.equal(replacementGeneration, 5);
  const operationRef = db.doc(`adminOperations/${OPERATION_ID}`);
  assert.equal(await internals.claimOperationAttempt(operationRef, "expired-worker", 4), null);
  assert.equal(await internals.recordOperationFailure(
    operationRef, "expired-worker", 4, 1, new Error("stale worker failure")
  ), false);

  let operation = (await operationRef.get()).data();
  let lease = (await db.doc("system/adminOperationWorker").get()).data();
  assert.equal(operation.state, "pending");
  assert.equal(operation.attempts, 0);
  assert.equal(lease.ownerId, "replacement-worker");
  assert.equal(lease.generation, replacementGeneration);

  // Let the replacement lease expire, then let the normal queue worker recover it.
  clock.now += 11 * 60 * 1000;
  const recovery = await internals.drainAdminOperations();
  assert.equal(recovery.busy, false);
  operation = (await operationRef.get()).data();
  lease = (await db.doc("system/adminOperationWorker").get()).data();
  assert.equal(operation.state, "synchronized");
  assert.equal(operation.attempts, 1);
  assert.equal(auth.claimWrites, 1);
  assert.equal(auth.disabledWrites, 0);
  assert.equal(db.count("auditLogs"), 1);
  assert.equal(lease.ownerId, null);
  assert.equal(lease.generation, 6);

  assert.equal(await internals.claimOperationAttempt(operationRef, "expired-worker", 4), null);
  assert.equal((await operationRef.get()).data().state, "synchronized");
  lease = (await db.doc("system/adminOperationWorker").get()).data();
  assert.equal(lease.generation, 6);
  assert.equal(lease.ownerId, null);
});

test("a delayed stale status write leaves a durable signal and a later worker restores current profile status", async () => {
  const { db, auth, clock, internals } = makeHarness();
  seedAdminAndTarget(db, { role: "scientist", status: "suspended" });
  seedOperation(db, { type: "status" });
  seedAuth(auth, { role: "scientist", status: "active", disabled: false });
  db.seed("system/adminOperationSequence", { value: 7 });
  db.seed("auditLogs/original-status-audit", { action: "user.suspend", recordId: TARGET_UID });
  db.seed(`adminReconciliations/${TARGET_UID}`, {
    targetUid: TARGET_UID, operationId: OPERATION_ID, version: 10,
    requestedProfileSequence: 7, includeDisabled: true, state: "pending",
    attempts: 8, manualRetryCount: 2, lastError: "earlier reconciliation failure"
  });
  const delayedUpdate = auth.delayNextDisabledUpdate();

  const staleWorker = internals.drainAdminOperations();
  await delayedUpdate.started;
  const signalDuringWrite = (await db.doc(`adminReconciliations/${TARGET_UID}`).get()).data();
  assert.equal(signalDuringWrite.state, "pending");
  assert.equal(signalDuringWrite.includeDisabled, true);

  // A newer accepted request makes the profile authoritative for active status.
  const newerRequest = await internals.setUserStatus({
    auth: { uid: ADMIN_UID },
    data: { uid: TARGET_UID, status: "active" }
  });
  assert.equal(newerRequest.pending, true);
  const latestProfile = (await db.doc(`users/${TARGET_UID}`).get()).data();
  const latestOperationId = latestProfile.lastAdminOperationId;
  assert.equal(latestProfile.status, "active");
  assert.equal(latestProfile.lastAdminOperationSequence, 8);

  // A second generation claims the exhausted signal while the first Auth call is in flight.
  clock.now += 11 * 60 * 1000;
  const secondGeneration = await internals.acquireOperationLease("second-worker");
  assert.equal(secondGeneration, 2);
  const signalRef = db.doc(`adminReconciliations/${TARGET_UID}`);
  const attentionClaim = await internals.claimReconciliationAttempt(signalRef, "second-worker", secondGeneration);
  assert.equal(attentionClaim.needsAttention, true);
  const attentionSignal = (await signalRef.get()).data();
  assert.equal(attentionSignal.state, "needs_attention");

  // The old request completes late, after generation 2 owns the lease.
  delayedUpdate.release();
  await staleWorker;
  let lateSignal = (await signalRef.get()).data();
  let lease = (await db.doc("system/adminOperationWorker").get()).data();
  assert.equal(auth.users.get(TARGET_UID).disabled, true);
  assert.equal(lateSignal.state, "pending");
  assert.equal(lateSignal.version, attentionSignal.version + 1);
  assert.equal(lateSignal.operationId, latestOperationId);
  assert.equal(lateSignal.requestedProfileSequence, 8);
  assert.equal(lateSignal.includeDisabled, true);
  assert.equal(lateSignal.attempts, 0);
  assert.equal(lateSignal.manualRetryCount, 2);
  assert.equal(lateSignal.lastRecoveryAttemptCount, 8);
  assert.match(lateSignal.lastRecoveryError, /attempt limit reached/i);
  assert.equal(lease.ownerId, "second-worker");
  assert.equal(lease.generation, secondGeneration);

  // Generation 3 processes only the durable signal using the latest Firestore profile.
  clock.now += 11 * 60 * 1000;
  const thirdGeneration = await internals.acquireOperationLease("recovery-worker");
  assert.equal(thirdGeneration, 3);
  const recoveryClaim = await internals.claimReconciliationAttempt(signalRef, "recovery-worker", thirdGeneration);
  assert.equal(recoveryClaim.needsAttention, undefined);
  assert.equal(await internals.processReconciliationSignal(signalRef, "recovery-worker", thirdGeneration, recoveryClaim), true);

  lateSignal = (await signalRef.get()).data();
  assert.equal(lateSignal.state, "synchronized");
  assert.equal(lateSignal.manualRetryCount, 2);
  assert.equal(lateSignal.lastRecoveryAttemptCount, 8);
  assert.match(lateSignal.lastRecoveryError, /attempt limit reached/i);
  assert.equal(auth.users.get(TARGET_UID).disabled, false);
  assert.equal(auth.users.get(TARGET_UID).customClaims.status, "active");
  assert.equal(db.count("auditLogs"), 2);
});

test("authorized active registrar creates an equipment record and identifier claims", async () => {
  const { db, internals } = makeHarness();
  seedEquipmentRegistrar(db, { role: "store_officer" });

  const result = await internals.registerEquipment(equipmentRegistrationRequest({
    acquiredAt: "2025-03-04T10:30:00.000Z"
  }));
  const equipment = (await db.doc(`equipment/${result.equipmentId}`).get()).data();

  assert.equal(result.assetCode, "fuw-eqp-001");
  assert.equal(result.normalizedAssetCode, "FUW-EQP-001");
  assert.equal(result.lifecycleStatus, "commissioning");
  assert.equal(result.operationalStatus, "operational");
  assert.equal(result.version, 1);
  assert.equal(equipment.assetCode, "fuw-eqp-001");
  assert.equal(equipment.normalizedAssetCode, "FUW-EQP-001");
  assert.equal(equipment.normalizedSerialNumber, "SN-100");
  assert.equal(equipment.createdBy, EQUIPMENT_REGISTRAR_UID);
  assert.equal(equipment.updatedBy, EQUIPMENT_REGISTRAR_UID);
  assert.equal(equipment.lifecycleStatus, "commissioning");
  assert.equal(equipment.operationalStatus, "operational");
  assert.equal(equipment.version, 1);
  assert.equal("available" in equipment, false);
  assert.equal(db.count("equipmentCodeClaims"), 1);
  assert.equal(db.count("equipmentSerialClaims"), 1);
  assert.equal(db.count("auditLogs"), 1);
});

test("equipment registration rejects unauthenticated requests", async () => {
  const { internals } = makeHarness();
  await assertCallableCode(
    internals.registerEquipment(equipmentRegistrationRequest({}, null)),
    "unauthenticated"
  );
});

test("equipment registration rejects an inactive current profile", async () => {
  const { db, internals } = makeHarness();
  seedEquipmentRegistrar(db, { status: "suspended" });
  await assertCallableCode(internals.registerEquipment(equipmentRegistrationRequest()), "permission-denied");
});

test("equipment registration rejects roles outside the registrar allowlist", async () => {
  const { db, internals } = makeHarness();
  seedEquipmentRegistrar(db, { role: "researcher" });
  await assertCallableCode(internals.registerEquipment(equipmentRegistrationRequest()), "permission-denied");
});

test("equipment registration validates the asset-code character set", async () => {
  const { db, internals } = makeHarness();
  seedEquipmentRegistrar(db);
  await assertCallableCode(
    internals.registerEquipment(equipmentRegistrationRequest({ assetCode: "EQP/001" })),
    "invalid-argument"
  );
  assert.equal(db.count("equipment"), 0);
  assert.equal(db.count("equipmentCodeClaims"), 0);
});

test("duplicate normalized asset codes are rejected without partial writes", async () => {
  const { db, internals } = makeHarness();
  seedEquipmentRegistrar(db);
  db.seed("equipmentCodeClaims/FUW-EQP-001", {
    equipmentId: "existing-equipment", normalizedAssetCode: "FUW-EQP-001"
  });

  await assertCallableCode(internals.registerEquipment(equipmentRegistrationRequest()), "already-exists");
  assert.equal(db.count("equipment"), 0);
  assert.equal(db.count("equipmentCodeClaims"), 1);
  assert.equal(db.count("equipmentSerialClaims"), 0);
  assert.equal(db.count("auditLogs"), 0);
});

test("duplicate serial numbers are rejected without leaving an asset-code claim", async () => {
  const { db, internals } = makeHarness();
  seedEquipmentRegistrar(db);
  db.seed("equipmentSerialClaims/SN-100", {
    equipmentId: "existing-equipment", normalizedSerialNumber: "SN-100"
  });

  await assertCallableCode(internals.registerEquipment(equipmentRegistrationRequest()), "already-exists");
  assert.equal(db.count("equipment"), 0);
  assert.equal(db.count("equipmentCodeClaims"), 0);
  assert.equal(db.count("equipmentSerialClaims"), 1);
  assert.equal(db.count("auditLogs"), 0);
});

test("serial-number uniqueness is case-insensitive and ignores surrounding whitespace", async () => {
  const { db, internals } = makeHarness();
  seedEquipmentRegistrar(db);
  await internals.registerEquipment(equipmentRegistrationRequest({ serialNumber: "  AbC-900  " }));

  await assertCallableCode(internals.registerEquipment(equipmentRegistrationRequest({
    assetCode: "FUW-EQP-002", serialNumber: "abc-900"
  })), "already-exists");
  assert.equal(db.count("equipment"), 1);
  assert.equal(db.count("equipmentCodeClaims"), 1);
  assert.equal(db.count("equipmentSerialClaims"), 1);
  assert.equal(db.count("auditLogs"), 1);
});

test("a uniqueness conflict creates no equipment, claims, or audit record", async () => {
  const { db, internals } = makeHarness();
  seedEquipmentRegistrar(db);
  db.seed("equipmentSerialClaims/SERIAL-X", {
    equipmentId: "existing-equipment", normalizedSerialNumber: "SERIAL-X"
  });

  await assertCallableCode(internals.registerEquipment(equipmentRegistrationRequest({
    assetCode: "FUW-EQP-NEW", serialNumber: "serial-x"
  })), "already-exists");
  assert.equal(db.count("equipment"), 0);
  assert.equal(db.count("equipmentCodeClaims"), 0);
  assert.equal(db.count("equipmentSerialClaims"), 1);
  assert.equal(db.count("auditLogs"), 0);
});

test("successful equipment registration creates an atomic audit record without serial details", async () => {
  const { db, internals } = makeHarness();
  seedEquipmentRegistrar(db, { role: "director" });

  const result = await internals.registerEquipment(equipmentRegistrationRequest());
  const auditPath = [...db.documents.keys()].find(pathName => pathName.startsWith("auditLogs/"));
  const audit = (await db.doc(auditPath).get()).data();

  assert.equal(audit.action, "equipment.register");
  assert.equal(audit.recordType, "equipment");
  assert.equal(audit.recordId, result.equipmentId);
  assert.equal(audit.actorUid, EQUIPMENT_REGISTRAR_UID);
  assert.equal(audit.actorRole, "director");
  assert.equal(audit.metadata.assetCode, "fuw-eqp-001");
  assert.equal("serialNumber" in audit.metadata, false);
  assert.equal("normalizedSerialNumber" in audit.metadata, false);
  assert.equal(db.count("equipment"), 1);
  assert.equal(db.count("equipmentCodeClaims"), 1);
  assert.equal(db.count("equipmentSerialClaims"), 1);
});

test("simultaneous registration with the same asset code leaves one complete record", async () => {
  const { db, internals } = makeHarness();
  seedEquipmentRegistrar(db);

  const results = await Promise.allSettled([
    internals.registerEquipment(equipmentRegistrationRequest()),
    internals.registerEquipment(equipmentRegistrationRequest({ serialNumber: "SN-SECOND" }))
  ]);

  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(results.filter(result => result.status === "rejected"
    && result.reason.code === "already-exists").length, 1);
  assert.equal(db.count("equipment"), 1);
  assert.equal(db.count("equipmentCodeClaims"), 1);
  assert.equal(db.count("equipmentSerialClaims"), 1);
  assert.equal(db.count("auditLogs"), 1);
});

function catalogRequest(uid, data) { return { auth: uid ? { uid } : null, data }; }

test("category and location management allows only active administrators, directors, and coordinators", async () => {
  for (const role of ["administrator", "director", "coordinator"]) {
    const { db, internals } = makeHarness();
    seedEquipmentRegistrar(db, { role });
    const created = await internals.createEquipmentCategory(catalogRequest(EQUIPMENT_REGISTRAR_UID, { name: `Category ${role}` }));
    assert.equal(created.status, "active");
  }
  for (const role of ["scientist", "technician", "store_officer", "finance_officer", "safety_officer", "researcher", "student"]) {
    const { db, internals } = makeHarness();
    seedEquipmentRegistrar(db, { role });
    await assertCallableCode(internals.createLabLocation(catalogRequest(EQUIPMENT_REGISTRAR_UID, {
      name: "Restricted location", building: "B", room: "1"
    })), "permission-denied");
    assert.equal(db.count("labLocations"), 1); // only the registration fixture
    assert.equal(db.count("auditLogs"), 0);
  }
});

test("catalog mutations reject inactive or missing profiles, unauthenticated calls, and malformed fields", async () => {
  const missing = makeHarness();
  await assertCallableCode(missing.internals.createEquipmentCategory(catalogRequest(null, { name: "A" })), "unauthenticated");
  await assertCallableCode(missing.internals.createEquipmentCategory(catalogRequest(EQUIPMENT_REGISTRAR_UID, { name: "A" })), "permission-denied");

  const inactive = makeHarness();
  seedEquipmentRegistrar(inactive.db, { status: "suspended" });
  await assertCallableCode(inactive.internals.createEquipmentCategory(catalogRequest(EQUIPMENT_REGISTRAR_UID, { name: "A" })), "permission-denied");

  const valid = makeHarness();
  seedEquipmentRegistrar(valid.db);
  await assertCallableCode(valid.internals.createEquipmentCategory(catalogRequest(EQUIPMENT_REGISTRAR_UID, { name: " " })), "invalid-argument");
  await assertCallableCode(valid.internals.createEquipmentCategory(catalogRequest(EQUIPMENT_REGISTRAR_UID, { name: "A", unexpected: true })), "invalid-argument");
  await assertCallableCode(valid.internals.createLabLocation(catalogRequest(EQUIPMENT_REGISTRAR_UID, { name: "A", building: "B" })), "invalid-argument");
  await assertCallableCode(valid.internals.updateEquipmentCategory(catalogRequest(EQUIPMENT_REGISTRAR_UID, {
    categoryId: "not-there", name: "A", expectedVersion: 0
  })), "invalid-argument");
});

test("malformed current profiles cannot mutate catalog records", async () => {
  const { db, internals } = makeHarness();
  db.seed(`users/${EQUIPMENT_REGISTRAR_UID}`, { uid: EQUIPMENT_REGISTRAR_UID, status: "active" });
  const categoryCount = db.count("equipmentCategories");
  await assertCallableCode(internals.createEquipmentCategory(catalogRequest(EQUIPMENT_REGISTRAR_UID, {
    name: "Must not be created"
  })), "permission-denied");
  assert.equal(db.count("equipmentCategories"), categoryCount);
  assert.equal(db.count("equipmentCategoryNameClaims"), 0);
  assert.equal(db.count("auditLogs"), 0);
});

test("category names normalize Unicode, case, and whitespace before uniqueness checks", async () => {
  const { db, internals } = makeHarness();
  seedEquipmentRegistrar(db);
  const first = await internals.createEquipmentCategory(catalogRequest(EQUIPMENT_REGISTRAR_UID, { name: "  Café   Centrifuge " }));
  const category = (await db.doc(`equipmentCategories/${first.categoryId}`).get()).data();
  assert.equal(category.normalizedName, "café centrifuge");
  await assertCallableCode(internals.createEquipmentCategory(catalogRequest(EQUIPMENT_REGISTRAR_UID, {
    name: "CAFE\u0301 centrifuge"
  })), "already-exists");
  assert.equal(db.count("auditLogs"), 1);
});

test("full case folding equates sharp S, canonical Unicode, case, and whitespace across catalogs", async () => {
  const { db, internals } = makeHarness();
  seedEquipmentRegistrar(db);
  const fold = internals.normalizedCatalogName;
  const claimId = internals.catalogNameClaimId;
  assert.equal(await fold("Straße"), "strasse");
  assert.equal(await fold("STRASSE"), "strasse");
  assert.equal(await fold("ß"), "ss");
  assert.equal(await fold("ss"), "ss");
  assert.equal(claimId(await fold("Straße")), claimId(await fold("STRASSE")));
  assert.equal(await fold("Café"), await fold("Cafe\u0301"));
  assert.equal(await fold("Labor CENTRIFUGE"), await fold("labor centrifuge"));
  assert.equal(await fold("  Molecular   Lab  "), await fold("molecular lab"));

  const category = await internals.createEquipmentCategory(catalogRequest(EQUIPMENT_REGISTRAR_UID, { name: "Straße" }));
  const location = await internals.createLabLocation(catalogRequest(EQUIPMENT_REGISTRAR_UID, {
    name: "STRASSE", building: "Building A", room: "1"
  }));
  assert.equal((await db.doc(`equipmentCategories/${category.categoryId}`).get()).data().normalizedName,
    (await db.doc(`labLocations/${location.locationId}`).get()).data().normalizedName);
  await assertCallableCode(internals.createEquipmentCategory(catalogRequest(EQUIPMENT_REGISTRAR_UID, { name: "STRASSE" })), "already-exists");
  await assertCallableCode(internals.createLabLocation(catalogRequest(EQUIPMENT_REGISTRAR_UID, {
    name: "Straße", building: "Building B", room: "2"
  })), "already-exists");
  assert.equal(db.count("auditLogs"), 2);
});

test("concurrent creates with the same normalized name create one record, claim, and audit", async () => {
  const { db, internals } = makeHarness();
  seedEquipmentRegistrar(db);
  const outcomes = await Promise.allSettled([
    internals.createEquipmentCategory(catalogRequest(EQUIPMENT_REGISTRAR_UID, { name: "Shared Name" })),
    internals.createEquipmentCategory(catalogRequest(EQUIPMENT_REGISTRAR_UID, { name: " shared   name " }))
  ]);
  assert.equal(outcomes.filter(x => x.status === "fulfilled").length, 1);
  assert.equal(outcomes.filter(x => x.status === "rejected" && x.reason.code === "already-exists").length, 1);
  assert.equal(db.count("equipmentCategories"), 2); // registration fixture plus the successful create
  assert.equal(db.count("equipmentCategoryNameClaims"), 1);
  assert.equal(db.count("auditLogs"), 1);
});

test("rename transfers claims atomically, rejects collisions, and enforces expected versions", async () => {
  const { db, internals } = makeHarness();
  seedEquipmentRegistrar(db);
  const one = await internals.createEquipmentCategory(catalogRequest(EQUIPMENT_REGISTRAR_UID, { name: "One" }));
  const two = await internals.createEquipmentCategory(catalogRequest(EQUIPMENT_REGISTRAR_UID, { name: "Two" }));
  await assertCallableCode(internals.updateEquipmentCategory(catalogRequest(EQUIPMENT_REGISTRAR_UID, {
    categoryId: one.categoryId, name: "TWO", expectedVersion: 1
  })), "already-exists");
  await assertCallableCode(internals.updateEquipmentCategory(catalogRequest(EQUIPMENT_REGISTRAR_UID, {
    categoryId: one.categoryId, name: "One Renamed", expectedVersion: 2
  })), "failed-precondition");
  const updated = await internals.updateEquipmentCategory(catalogRequest(EQUIPMENT_REGISTRAR_UID, {
    categoryId: one.categoryId, name: "One Renamed", expectedVersion: 1, description: "updated"
  }));
  assert.equal(updated.version, 2);
  assert.equal(db.documents.has(`equipmentCategoryNameClaims/${require("node:crypto").createHash("sha256").update("one").digest("hex")}`), false);
  const renamedClaimId = require("node:crypto").createHash("sha256").update("one renamed").digest("hex");
  assert.equal((await db.doc(`equipmentCategoryNameClaims/${renamedClaimId}`).get()).data().recordId, one.categoryId);
  assert.equal((await db.doc(`equipmentCategories/${two.categoryId}`).get()).data().version, 1);
});

test("category update refuses version overflow without changing record, claims, or audit", async () => {
  const { db, internals } = makeHarness();
  seedEquipmentRegistrar(db);
  const oldHash = require("node:crypto").createHash("sha256").update("overflow category").digest("hex");
  db.seed("equipmentCategories/overflow-category", {
    name: "Overflow Category", normalizedName: "overflow category", description: null,
    status: "active", version: Number.MAX_SAFE_INTEGER
  });
  db.seed(`equipmentCategoryNameClaims/${oldHash}`, { recordId: "overflow-category", normalizedName: "overflow category" });
  await assertCallableCode(internals.updateEquipmentCategory(catalogRequest(EQUIPMENT_REGISTRAR_UID, {
    categoryId: "overflow-category", name: "Renamed Category", expectedVersion: Number.MAX_SAFE_INTEGER
  })), "failed-precondition");
  const record = (await db.doc("equipmentCategories/overflow-category").get()).data();
  assert.equal(record.name, "Overflow Category");
  assert.equal(record.version, Number.MAX_SAFE_INTEGER);
  assert.equal(db.count("equipmentCategoryNameClaims"), 1);
  assert.equal(db.count("auditLogs"), 0);
});

test("location status refuses version overflow without changing record or writing audit", async () => {
  const { db, internals } = makeHarness();
  seedEquipmentRegistrar(db);
  db.seed("labLocations/overflow-location", {
    name: "Overflow Location", normalizedName: "overflow location", building: "B", room: "1",
    status: "active", version: Number.MAX_SAFE_INTEGER
  });
  await assertCallableCode(internals.setLabLocationStatus(catalogRequest(EQUIPMENT_REGISTRAR_UID, {
    locationId: "overflow-location", status: "inactive", expectedVersion: Number.MAX_SAFE_INTEGER
  })), "failed-precondition");
  const record = (await db.doc("labLocations/overflow-location").get()).data();
  assert.equal(record.status, "active");
  assert.equal(record.version, Number.MAX_SAFE_INTEGER);
  assert.equal(db.count("auditLogs"), 0);
});

test("location creation and rename use normalized unique claims and preserve location fields", async () => {
  const { db, internals } = makeHarness();
  seedEquipmentRegistrar(db, { role: "director" });
  const created = await internals.createLabLocation(catalogRequest(EQUIPMENT_REGISTRAR_UID, {
    name: "  Molecular   Lab ", building: "Research Block", room: "B-12", description: "Shared facility"
  }));
  const location = (await db.doc(`labLocations/${created.locationId}`).get()).data();
  assert.equal(location.normalizedName, "molecular lab");
  assert.equal(location.building, "Research Block");
  await assertCallableCode(internals.createLabLocation(catalogRequest(EQUIPMENT_REGISTRAR_UID, {
    name: "MOLECULAR LAB", building: "Other", room: "1"
  })), "already-exists");
  const updated = await internals.updateLabLocation(catalogRequest(EQUIPMENT_REGISTRAR_UID, {
    locationId: created.locationId, name: "Molecular Lab East", building: "Research Block",
    room: "B-13", expectedVersion: 1
  }));
  assert.equal(updated.version, 2);
  assert.equal((await db.doc(`labLocations/${created.locationId}`).get()).data().room, "B-13");
  assert.equal(db.count("auditLogs"), 2);
});

test("status mutations audit changes, no-op without audit, and retain reserved name claims", async () => {
  const { db, internals } = makeHarness();
  seedEquipmentRegistrar(db);
  const created = await internals.createLabLocation(catalogRequest(EQUIPMENT_REGISTRAR_UID, {
    name: "Cold Room", building: "North", room: "2"
  }));
  const claimCount = db.count("labLocationNameClaims");
  const changed = await internals.setLabLocationStatus(catalogRequest(EQUIPMENT_REGISTRAR_UID, {
    locationId: created.locationId, status: "inactive", expectedVersion: 1
  }));
  assert.equal(changed.version, 2);
  const auditCount = db.count("auditLogs");
  const noop = await internals.setLabLocationStatus(catalogRequest(EQUIPMENT_REGISTRAR_UID, {
    locationId: created.locationId, status: "inactive", expectedVersion: 2
  }));
  assert.equal(noop.unchanged, true);
  assert.equal(db.count("auditLogs"), auditCount);
  assert.equal(db.count("labLocationNameClaims"), claimCount);
  const audit = [...db.documents.entries()].find(([key, value]) => key.startsWith("auditLogs/") && value.action === "equipment.location.status")[1];
  assert.equal(audit.actorUid, EQUIPMENT_REGISTRAR_UID);
  assert.equal(audit.actorRole, "coordinator");
  assert.equal(audit.metadata.oldValue, "active");
  assert.equal(audit.metadata.newValue, "inactive");
});

test("audit write failure rolls back catalog record and name claim in the atomic mock", async () => {
  const { db, internals } = makeHarness();
  seedEquipmentRegistrar(db);
  db.failWritePath = "auditLogs/auto-2";
  await assertCallableCode(internals.createEquipmentCategory(catalogRequest(EQUIPMENT_REGISTRAR_UID, { name: "No partial commit" })), "internal");
  assert.equal(db.count("equipmentCategories"), 1); // registration fixture only
  assert.equal(db.count("equipmentCategoryNameClaims"), 0);
  assert.equal(db.count("auditLogs"), 0);
});

test("registration validates optional category and location references and inactive records remain valid historical references", async () => {
  const { db, internals } = makeHarness();
  seedEquipmentRegistrar(db);
  await internals.registerEquipment(equipmentRegistrationRequest({ assetCode: "FUW-EQP-201", serialNumber: null, categoryId: null, locationId: null }));
  await assertCallableCode(internals.registerEquipment(equipmentRegistrationRequest({ assetCode: "FUW-EQP-202", serialNumber: null, categoryId: "missing" })), "failed-precondition");
  await assertCallableCode(internals.registerEquipment(equipmentRegistrationRequest({ assetCode: "FUW-EQP-203", serialNumber: null, locationId: "missing" })), "failed-precondition");

  db.seed("equipmentCategories/retired-category", { name: "Retired", normalizedName: "retired", status: "inactive", version: 2 });
  await assertCallableCode(internals.registerEquipment(equipmentRegistrationRequest({ assetCode: "FUW-EQP-204", serialNumber: null, categoryId: "retired-category" })), "failed-precondition");
  db.seed("labLocations/closed-location", { name: "Closed", normalizedName: "closed", status: "inactive", version: 2 });
  await assertCallableCode(internals.registerEquipment(equipmentRegistrationRequest({ assetCode: "FUW-EQP-205", serialNumber: null, locationId: "closed-location" })), "failed-precondition");

  const registered = await internals.registerEquipment(equipmentRegistrationRequest({ assetCode: "FUW-EQP-206" }));
  const equipmentRef = db.doc(`equipment/${registered.equipmentId}`);
  const equipmentBefore = (await equipmentRef.get()).data();
  await internals.setEquipmentCategoryStatus(catalogRequest(EQUIPMENT_REGISTRAR_UID, {
    categoryId: "centrifuge", status: "inactive", expectedVersion: 1
  }));
  const equipmentAfter = (await equipmentRef.get()).data();
  assert.equal(equipmentAfter.categoryId, equipmentBefore.categoryId);
  assert.equal(equipmentAfter.locationId, equipmentBefore.locationId);
  assert.equal(equipmentAfter.categoryId, "centrifuge");
});

test("registration and category deactivation are serializable in the in-memory transaction mock", async () => {
  const { db, internals } = makeHarness();
  seedEquipmentRegistrar(db);
  const [registration, deactivation] = await Promise.all([
    internals.registerEquipment(equipmentRegistrationRequest({ assetCode: "FUW-EQP-301" })),
    internals.setEquipmentCategoryStatus(catalogRequest(EQUIPMENT_REGISTRAR_UID, {
      categoryId: "centrifuge", status: "inactive", expectedVersion: 1
    }))
  ]);
  assert.ok(registration.equipmentId);
  assert.equal(deactivation.status, "inactive");
  assert.equal((await db.doc(`equipment/${registration.equipmentId}`).get()).data().categoryId, "centrifuge");
});

function seedBookingFixture(db, { requesterRole = "student", requesterStatus = "active", equipment = {} } = {}) {
  db.seed("users/booking-admin", { uid: "booking-admin", role: "administrator", status: "active", displayName: "Admin" });
  db.seed("users/booking-director", { uid: "booking-director", role: "director", status: "active", displayName: "Director" });
  db.seed("users/booking-coordinator", { uid: "booking-coordinator", role: "coordinator", status: "active", displayName: "Coordinator" });
  db.seed("users/booking-requester", { uid: "booking-requester", role: requesterRole, status: requesterStatus, displayName: "Requester" });
  db.seed("users/booking-supervisor", { uid: "booking-supervisor", role: "senior_scientist", status: "active", displayName: "Senior Supervisor" });
  db.seed("users/booking-scientist", { uid: "booking-scientist", role: "scientist", status: "active", displayName: "Scientist Supervisor" });
  db.seed("users/booking-inactive-supervisor", { uid: "booking-inactive-supervisor", role: "scientist", status: "suspended", displayName: "Inactive Supervisor" });
  db.seed("users/booking-ineligible", { uid: "booking-ineligible", role: "technician", status: "active", displayName: "Technician" });
  db.seed("equipment/booking-equipment", {
    equipmentId: "booking-equipment", assetCode: "LAB-BOOK-1", name: "Booking Microscope",
    lifecycleStatus: "active", operationalStatus: "operational", version: 1, ...equipment
  });
}

function seedSupervisorAssignment(db, { supervisorUid = "booking-supervisor", equipmentId = "booking-equipment", status = "active" } = {}) {
  const id = `equipmentSupervisorAssignments/${equipmentId}__${supervisorUid}`;
  db.seed(id, { equipmentId, supervisorUid, supervisorName: "Designated Supervisor",
    supervisorRole: "senior_scientist", status, version: 1, createdBy: "booking-admin", updatedBy: "booking-admin" });
  return id;
}

function bookingCall(harness, name, uid, data) {
  return harness.handlers[name]({ auth: { uid }, data });
}

const BOOKING_INTERVAL = { equipmentId: "booking-equipment", purpose: "Routine microscopy", startAt: "2030-05-01T10:00", endAt: "2030-05-01T12:00" };

test("supervisor designation is administrator/director-only, transactional, and preserves revocation history", async () => {
  const { db, handlers } = makeHarness();
  seedBookingFixture(db);
  const first = await bookingCall({ handlers }, "setEquipmentSupervisor", "booking-admin", {
    equipmentId: "booking-equipment", supervisorUid: "booking-supervisor", action: "designate"
  });
  assert.equal(first.status, "active");
  assert.equal(db.count("equipmentSupervisorEvents"), 1);
  assert.equal(db.count("auditLogs"), 1);
  await assert.rejects(bookingCall({ handlers }, "setEquipmentSupervisor", "booking-coordinator", {
    equipmentId: "booking-equipment", supervisorUid: "booking-scientist", action: "designate"
  }), error => error.code === "permission-denied");
  const revoked = await bookingCall({ handlers }, "setEquipmentSupervisor", "booking-director", {
    equipmentId: "booking-equipment", supervisorUid: "booking-supervisor", action: "revoke"
  });
  assert.equal(revoked.status, "revoked");
  assert.equal(db.documents.get("equipmentSupervisorAssignments/booking-equipment__booking-supervisor").status, "revoked");
  assert.equal(db.count("equipmentSupervisorEvents"), 2);
  assert.equal(db.count("auditLogs"), 2);
});

test("supervisors must be active senior scientists or scientists and no invalid designation writes occur", async () => {
  const { db, handlers } = makeHarness();
  seedBookingFixture(db);
  for (const supervisorUid of ["booking-inactive-supervisor", "booking-ineligible"]) {
    await assert.rejects(bookingCall({ handlers }, "setEquipmentSupervisor", "booking-admin", {
      equipmentId: "booking-equipment", supervisorUid, action: "designate"
    }), error => error.code === "failed-precondition");
  }
  assert.equal(db.count("equipmentSupervisorAssignments"), 0);
  assert.equal(db.count("equipmentSupervisorEvents"), 0);
  assert.equal(db.count("auditLogs"), 0);
});

test("supervisor list callable returns only currently active designated supervisors", async () => {
  const { db, handlers } = makeHarness();
  seedBookingFixture(db);
  seedSupervisorAssignment(db);
  seedSupervisorAssignment(db, { supervisorUid: "booking-inactive-supervisor" });
  const response = await bookingCall({ handlers }, "listEquipmentSupervisors", "booking-requester", { equipmentId: "booking-equipment" });
  assert.deepEqual(response.supervisors.map(item => item.uid), ["booking-supervisor"]);
  assert.equal(response.supervisors[0].role, "senior_scientist");
});

test("students and researchers require an active equipment-specific supervisor and every request stays pending", async () => {
  const { db, handlers } = makeHarness();
  seedBookingFixture(db);
  await assert.rejects(bookingCall({ handlers }, "requestEquipmentBooking", "booking-requester", BOOKING_INTERVAL),
    error => error.code === "failed-precondition");
  seedSupervisorAssignment(db);
  const result = await bookingCall({ handlers }, "requestEquipmentBooking", "booking-requester", {
    ...BOOKING_INTERVAL, supervisorUid: "booking-supervisor"
  });
  assert.equal(result.state, "pending_approval");
  assert.equal(db.documents.get(`equipmentBookings/${result.bookingId}`).state, "pending_approval");
  assert.equal(db.count("equipmentBookingEvents"), 1);
  assert.equal(db.count("auditLogs"), 1);
});

test("revoked or inactive supervisors cannot be assigned to new requests or approve bookings", async () => {
  const { db, handlers } = makeHarness();
  seedBookingFixture(db);
  seedSupervisorAssignment(db, { status: "revoked" });
  await assert.rejects(bookingCall({ handlers }, "requestEquipmentBooking", "booking-requester", {
    ...BOOKING_INTERVAL, supervisorUid: "booking-supervisor"
  }), error => error.code === "failed-precondition");
  seedSupervisorAssignment(db, { supervisorUid: "booking-inactive-supervisor" });
  const bookingId = "assigned-to-inactive";
  db.seed(`equipmentBookings/${bookingId}`, { bookingId, equipmentId: "booking-equipment",
    requesterUid: "booking-requester", supervisorUid: "booking-inactive-supervisor", state: "pending_approval",
    startAt: localTimestamp("2030-05-01T10:00"), endAt: localTimestamp("2030-05-01T12:00"), version: 1 });
  await assert.rejects(bookingCall({ handlers }, "decideEquipmentBooking", "booking-inactive-supervisor", {
    bookingId, decision: "approve"
  }), error => error.code === "permission-denied" || error.code === "failed-precondition");
  assert.equal(db.documents.get(`equipmentBookings/${bookingId}`).state, "pending_approval");
});

function localTimestamp(value) {
  const [date, time] = value.split("T");
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  return FakeTimestamp.fromMillis(Date.UTC(year, month - 1, day, hour - 1, minute));
}

test("Africa/Lagos local booking times convert to UTC and reject malformed calendar values", async () => {
  const { internals } = makeHarness();
  assert.equal(new Date(internals.localTimeParts("2030-05-01T10:00", "Start").toMillis()).toISOString(), "2030-05-01T09:00:00.000Z");
  assert.throws(() => internals.localTimeParts("2030-02-30T10:00", "Start"), error => error.code === "invalid-argument");
  assert.throws(() => internals.localTimeParts("2030-05-01T10:00Z", "Start"), error => error.code === "invalid-argument");
});

test("booking requests reject past times, invalid intervals and durations over eight hours", async () => {
  const { db, handlers } = makeHarness();
  seedBookingFixture(db, { requesterRole: "technician" });
  const invalidRequests = [
    { ...BOOKING_INTERVAL, startAt: "2020-05-01T10:00", endAt: "2020-05-01T11:00" },
    { ...BOOKING_INTERVAL, startAt: "2030-05-01T12:00", endAt: "2030-05-01T12:00" },
    { ...BOOKING_INTERVAL, endAt: "2030-05-01T19:00" },
    { ...BOOKING_INTERVAL, extra: "unexpected" }
  ];
  for (const data of invalidRequests) {
    await assert.rejects(bookingCall({ handlers }, "requestEquipmentBooking", "booking-requester", data));
  }
  assert.equal(db.count("equipmentBookings"), 0);
  assert.equal(db.count("auditLogs"), 0);
});

test("booking requests fail closed for commissioning or non-operational equipment", async () => {
  for (const equipment of [{ lifecycleStatus: "commissioning" }, { operationalStatus: "out_of_service" }, { operationalStatus: "safety_hold" }]) {
    const { db, handlers } = makeHarness();
    seedBookingFixture(db, { requesterRole: "technician", equipment });
    await assert.rejects(bookingCall({ handlers }, "requestEquipmentBooking", "booking-requester", BOOKING_INTERVAL),
      error => error.code === "failed-precondition");
    assert.equal(db.count("equipmentBookings"), 0);
    assert.equal(db.count("auditLogs"), 0);
  }
});

test("per-equipment transaction revision serializes concurrent overlapping requests", async () => {
  const { db, handlers } = makeHarness();
  seedBookingFixture(db, { requesterRole: "technician" });
  const outcomes = await Promise.allSettled([
    bookingCall({ handlers }, "requestEquipmentBooking", "booking-requester", BOOKING_INTERVAL),
    bookingCall({ handlers }, "requestEquipmentBooking", "booking-coordinator", BOOKING_INTERVAL)
  ]);
  assert.equal(outcomes.filter(item => item.status === "fulfilled").length, 1);
  assert.equal(outcomes.filter(item => item.status === "rejected").length, 1);
  const rejected = outcomes.find(item => item.status === "rejected");
  assert.equal(rejected.reason.code, "already-exists");
  assert.equal(db.count("equipmentBookings"), 1);
  assert.equal(db.count("equipmentBookingEvents"), 1);
  assert.equal(db.count("auditLogs"), 1);
  assert.equal(db.documents.get("equipmentBookingLocks/booking-equipment").revision, 1);
});

test("booking decisions reject self-approval and recheck equipment conflicts before approval", async () => {
  const { db, handlers } = makeHarness();
  seedBookingFixture(db);
  seedSupervisorAssignment(db);
  const created = await bookingCall({ handlers }, "requestEquipmentBooking", "booking-requester", {
    ...BOOKING_INTERVAL, supervisorUid: "booking-supervisor"
  });
  await assert.rejects(bookingCall({ handlers }, "decideEquipmentBooking", "booking-requester", {
    bookingId: created.bookingId, decision: "approve"
  }), error => error.code === "permission-denied");
  await assert.rejects(bookingCall({ handlers }, "decideEquipmentBooking", "booking-admin", {
    bookingId: created.bookingId, decision: "approve"
  }), error => error.code === "permission-denied");
  db.seed("equipmentBookings/conflicting-approved", { equipmentId: "booking-equipment", requesterUid: "another-user",
    state: "approved", startAt: localTimestamp("2030-05-01T11:00"), endAt: localTimestamp("2030-05-01T13:00") });
  await assert.rejects(bookingCall({ handlers }, "decideEquipmentBooking", "booking-coordinator", {
    bookingId: created.bookingId, decision: "approve"
  }), error => error.code === "already-exists");
  assert.equal(db.documents.get(`equipmentBookings/${created.bookingId}`).state, "pending_approval");
});

test("coordinators and active assigned supervisors may decide, but rejection needs a reason", async () => {
  const { db, handlers } = makeHarness();
  seedBookingFixture(db);
  seedSupervisorAssignment(db);
  const created = await bookingCall({ handlers }, "requestEquipmentBooking", "booking-requester", {
    ...BOOKING_INTERVAL, supervisorUid: "booking-supervisor"
  });
  await assert.rejects(bookingCall({ handlers }, "decideEquipmentBooking", "booking-coordinator", {
    bookingId: created.bookingId, decision: "reject"
  }), error => error.code === "invalid-argument");
  const approved = await bookingCall({ handlers }, "decideEquipmentBooking", "booking-supervisor", {
    bookingId: created.bookingId, decision: "approve"
  });
  assert.equal(approved.state, "approved");
  assert.equal(db.documents.get(`equipmentBookings/${created.bookingId}`).decisionBy, "booking-supervisor");
  assert.equal(db.count("equipmentBookingEvents"), 2);
  assert.equal(db.count("auditLogs"), 2);
});

test("extension requests reserve the proposed interval and approved decisions preserve extension history", async () => {
  const { db, handlers } = makeHarness();
  seedBookingFixture(db);
  seedSupervisorAssignment(db);
  const bookingId = "extension-booking";
  db.seed(`equipmentBookings/${bookingId}`, { bookingId, equipmentId: "booking-equipment", assetCode: "LAB-BOOK-1",
    requesterUid: "booking-requester", supervisorUid: "booking-supervisor", state: "approved", version: 1,
    startAt: localTimestamp("2030-05-01T10:00"), endAt: localTimestamp("2030-05-01T12:00") });
  const requested = await bookingCall({ handlers }, "requestEquipmentBookingExtension", "booking-requester", {
    bookingId, requestedEndAt: "2030-05-01T14:00", reason: "Additional measurements"
  });
  assert.equal(requested.state, "pending_approval");
  await assert.rejects(bookingCall({ handlers }, "requestEquipmentBooking", "booking-coordinator", {
    ...BOOKING_INTERVAL, startAt: "2030-05-01T13:00", endAt: "2030-05-01T15:00"
  }), error => error.code === "already-exists");
  const decided = await bookingCall({ handlers }, "decideEquipmentBookingExtension", "booking-supervisor", {
    bookingId, extensionId: requested.extensionId, decision: "approve"
  });
  assert.equal(decided.state, "approved");
  assert.equal(db.documents.get(`equipmentBookings/${bookingId}`).endAt.toMillis(), localTimestamp("2030-05-01T14:00").toMillis());
  assert.equal(db.documents.get(`equipmentBookingExtensions/${requested.extensionId}`).state, "approved");
  assert.equal(db.count("equipmentBookingEvents"), 2);
  assert.equal(db.count("auditLogs"), 2);
});

test("completed bookings cannot be changed through extension rejection", async () => {
  const { db, handlers } = makeHarness();
  seedBookingFixture(db);
  seedSupervisorAssignment(db);
  const bookingId = "completed-extension-booking";
  const extensionId = "completed-extension";
  db.seed(`equipmentBookings/${bookingId}`, { bookingId, equipmentId: "booking-equipment",
    requesterUid: "booking-requester", supervisorUid: "booking-supervisor", state: "approved",
    pendingExtensionId: extensionId, pendingExtensionEndAt: localTimestamp("2020-05-01T14:00"), version: 2,
    startAt: localTimestamp("2020-05-01T10:00"), endAt: localTimestamp("2020-05-01T12:00") });
  db.seed(`equipmentBookingExtensions/${extensionId}`, { extensionId, bookingId,
    equipmentId: "booking-equipment", requesterUid: "booking-requester", supervisorUid: "booking-supervisor",
    state: "pending_approval", version: 1, currentEndAt: localTimestamp("2020-05-01T12:00"),
    requestedEndAt: localTimestamp("2020-05-01T14:00") });
  await assert.rejects(bookingCall({ handlers }, "decideEquipmentBookingExtension", "booking-supervisor", {
    bookingId, extensionId, decision: "reject", rejectionReason: "Too late"
  }), error => error.code === "failed-precondition");
  assert.equal(db.documents.get(`equipmentBookings/${bookingId}`).pendingExtensionId, extensionId);
  assert.equal(db.documents.get(`equipmentBookingExtensions/${extensionId}`).state, "pending_approval");
  assert.equal(db.count("auditLogs"), 0);
});

test("commissioning records documented checks and only accepted records permit administrator activation", async () => {
  const { db, handlers } = makeHarness();
  seedBookingFixture(db, { requesterRole: "technician", equipment: { lifecycleStatus: "commissioning" } });
  await assert.rejects(bookingCall({ handlers }, "recordEquipmentCommissioning", "booking-coordinator", {
    equipmentId: "booking-equipment", expectedVersion: 1,
    checks: { identityVerified: true, installationComplete: true, safetyInspectionPassed: true, functionTestPassed: true },
    condition: "good", notes: "Coordinator cannot attest commissioning"
  }), error => error.code === "permission-denied");
  const failed = await bookingCall({ handlers }, "recordEquipmentCommissioning", "booking-supervisor", {
    equipmentId: "booking-equipment", expectedVersion: 1,
    checks: { identityVerified: true, installationComplete: true, safetyInspectionPassed: false, functionTestPassed: true },
    condition: "good", notes: "Safety inspection incomplete"
  });
  assert.equal(failed.outcome, "failed");
  await assert.rejects(bookingCall({ handlers }, "activateEquipment", "booking-admin", {
    equipmentId: "booking-equipment", expectedVersion: 2
  }), error => error.code === "failed-precondition");
  const accepted = await bookingCall({ handlers }, "recordEquipmentCommissioning", "booking-ineligible", {
    equipmentId: "booking-equipment", expectedVersion: 2,
    checks: { identityVerified: true, installationComplete: true, safetyInspectionPassed: true, functionTestPassed: true },
    condition: "good", notes: "All acceptance checks passed"
  });
  assert.equal(accepted.outcome, "accepted");
  const activated = await bookingCall({ handlers }, "activateEquipment", "booking-director", {
    equipmentId: "booking-equipment", expectedVersion: 3
  });
  assert.equal(activated.lifecycleStatus, "active");
  assert.equal(db.documents.get("equipment/booking-equipment").lifecycleStatus, "active");
  assert.equal(db.count("equipmentCommissioningRecords"), 2);
  assert.equal(db.count("equipmentCommissioningEvents"), 3);
  assert.equal(db.count("auditLogs"), 3);
});

test("equipment assurance history requires an active profile and returns calibration only to qualified staff", async () => {
  const { db, handlers } = makeHarness();
  seedBookingFixture(db, { requesterRole: "student" });
  db.seed("equipmentQualifications/booking-supervisor", {
    uid: "booking-supervisor", calibratorStatus: "active", reviewerStatus: "revoked"
  });
  db.seed("equipmentCalibrationRecords/cal-1", {
    equipmentId: "booking-equipment", performedBy: "booking-supervisor", reviewStatus: "pending"
  });
  db.seed("equipmentServiceRecords/fault-1", {
    equipmentId: "booking-equipment", kind: "fault", state: "open"
  });

  await assert.rejects(bookingCall({ handlers }, "getEquipmentAssuranceHistory", null, {
    equipmentId: "booking-equipment"
  }), error => error.code === "unauthenticated");
  const qualified = await bookingCall({ handlers }, "getEquipmentAssuranceHistory", "booking-supervisor", {
    equipmentId: "booking-equipment"
  });
  assert.equal(qualified.records.calibration.length, 1);
  assert.equal(qualified.records.faults.length, 1);

  const student = await bookingCall({ handlers }, "getEquipmentAssuranceHistory", "booking-requester", {
    equipmentId: "booking-equipment"
  });
  assert.equal(Object.hasOwn(student.records, "calibration"), false);
  assert.equal(Object.hasOwn(student.records, "inspections"), false);
  assert.equal(Object.hasOwn(student.records, "faults"), false);
  assert.equal(student.qualificationRecords.length, 0);

  db.seed("users/inactive-history-user", { role: "technician", status: "suspended" });
  await assert.rejects(bookingCall({ handlers }, "getEquipmentAssuranceHistory", "inactive-history-user", {
    equipmentId: "booking-equipment"
  }), error => error.code === "permission-denied");
});

test("equipment assurance frontend reads history through the authorized callable", () => {
  assert.match(ASSURANCE_SOURCE, /getEquipmentAssuranceHistory/);
  assert.match(ASSURANCE_SOURCE, /CALLABLES\.getEquipmentAssuranceHistory/);
  assert.doesNotMatch(ASSURANCE_SOURCE, /getDocs\(|getDoc\(|collection\(db/);
});

test("dashboard summary reports real equipment status and requires an active profile", async () => {
  const { db, internals } = makeHarness();
  db.seed("users/dashboard-user", { role: "researcher", status: "active" });
  db.seed("equipment/operational", {
    lifecycleStatus: "active", operationalStatus: "operational", calibrationRequired: true, calibrationStatus: "current"
  });
  db.seed("equipment/attention", {
    lifecycleStatus: "active", operationalStatus: "out_of_service", calibrationRequired: true, calibrationStatus: "due"
  });
  db.seed("equipment/commissioning", { lifecycleStatus: "commissioning", operationalStatus: "operational" });

  const summary = await internals.getDashboardSummary({ auth: { uid: "dashboard-user" }, data: {} });
  assert.equal(summary.equipment.total, 3);
  assert.equal(summary.equipment.operational, 1);
  assert.equal(summary.equipment.attention, 2);
  const emptyHarness = makeHarness();
  emptyHarness.db.seed("users/dashboard-user", { role: "researcher", status: "active" });
  const emptySummary = await emptyHarness.internals.getDashboardSummary({
    auth: { uid: "dashboard-user" }, data: {}
  });
  assert.equal(emptySummary.equipment.total, 0);
  assert.equal(emptySummary.equipment.operational, 0);
  assert.equal(emptySummary.equipment.attention, 0);
  await assertCallableCode(internals.getDashboardSummary({ auth: null, data: {} }), "unauthenticated");
  db.seed("users/inactive-dashboard-user", { role: "scientist", status: "suspended" });
  await assertCallableCode(internals.getDashboardSummary({ auth: { uid: "inactive-dashboard-user" }, data: {} }), "permission-denied");
});

test("dashboard distinguishes empty equipment from failed requests and follows role navigation", () => {
  assert.match(DASHBOARD_SOURCE, /getDashboardSummary/);
  assert.match(DASHBOARD_SOURCE, /No equipment records/);
  assert.match(DASHBOARD_SOURCE, /Dashboard data unavailable/);
  assert.match(DASHBOARD_SOURCE, /navFor\(s\.role\)/);
  assert.doesNotMatch(DASHBOARD_SOURCE, /Foundation build/);
});

test("qualification changes preserve history and only qualified different staff can review calibration", async () => {
  const { db, handlers } = makeHarness();
  seedBookingFixture(db, { requesterRole: "technician" });
  db.seed("users/booking-ineligible", { uid: "booking-ineligible", role: "technician", status: "active" });
  db.seed("users/booking-reviewer", { uid: "booking-reviewer", role: "senior_scientist", status: "active" });
  for (const [uid, qualification] of [["booking-ineligible", "calibrator"], ["booking-reviewer", "reviewer"]]) {
    await bookingCall({ handlers }, "setEquipmentQualification", "booking-admin", { uid, qualification, status: "active" });
  }
  const requirement = await bookingCall({ handlers }, "setEquipmentCalibrationRequirement", "booking-admin", {
    equipmentId: "booking-equipment", required: true, expectedVersion: 1
  });
  const submitted = await bookingCall({ handlers }, "submitEquipmentCalibration", "booking-ineligible", {
    equipmentId: "booking-equipment", expectedVersion: requirement.version,
    calibrationDate: "2026-06-01", nextDueDate: "2030-06-01", outcome: "passed", notes: "Reference standard verified"
  });
  assert.equal(submitted.state, "pending_review");
  await assert.rejects(bookingCall({ handlers }, "reviewEquipmentCalibration", "booking-ineligible", {
    calibrationId: submitted.calibrationId, decision: "accept"
  }), error => error.code === "permission-denied");
  const reviewed = await bookingCall({ handlers }, "reviewEquipmentCalibration", "booking-reviewer", {
    calibrationId: submitted.calibrationId, decision: "accept", notes: "Results independently checked"
  });
  assert.equal(reviewed.calibrationStatus, "current");
  const booking = await bookingCall({ handlers }, "requestEquipmentBooking", "booking-requester", BOOKING_INTERVAL);
  assert.equal(booking.state, "pending_approval");
  await bookingCall({ handlers }, "setEquipmentQualification", "booking-director", {
    uid: "booking-ineligible", qualification: "calibrator", status: "revoked", reason: "Qualification expired"
  });
  assert.equal(db.documents.get("equipmentQualifications/booking-ineligible").calibratorStatus, "revoked");
  assert.equal(db.count("equipmentQualificationEvents"), 3);
  assert.equal(db.count("auditLogs"), 7);
});

test("overdue or failed required calibration blocks booking server-side", async () => {
  for (const nextDueDate of ["2026-06-01", "2030-06-01"]) {
    const { db, handlers } = makeHarness();
    seedBookingFixture(db, { requesterRole: "technician" });
    db.seed("users/booking-ineligible", { uid: "booking-ineligible", role: "technician", status: "active" });
    db.seed("users/booking-reviewer", { uid: "booking-reviewer", role: "scientist", status: "active" });
    db.seed("equipmentQualifications/booking-ineligible", { uid: "booking-ineligible", calibratorStatus: "active", reviewerStatus: "revoked" });
    db.seed("equipmentQualifications/booking-reviewer", { uid: "booking-reviewer", calibratorStatus: "revoked", reviewerStatus: "active" });
    await bookingCall({ handlers }, "setEquipmentCalibrationRequirement", "booking-admin", {
      equipmentId: "booking-equipment", required: true, expectedVersion: 1
    });
    const submitted = await bookingCall({ handlers }, "submitEquipmentCalibration", "booking-ineligible", {
      equipmentId: "booking-equipment", expectedVersion: 2, calibrationDate: "2025-01-01",
      nextDueDate, outcome: nextDueDate.startsWith("2026") ? "passed" : "failed", notes: "Calibration result"
    });
    if (submitted.state === "pending_review") {
      await bookingCall({ handlers }, "reviewEquipmentCalibration", "booking-reviewer", {
        calibrationId: submitted.calibrationId, decision: "accept"
      });
    }
    await assert.rejects(bookingCall({ handlers }, "requestEquipmentBooking", "booking-requester", BOOKING_INTERVAL),
      error => error.code === "failed-precondition");
    assert.equal(db.count("equipmentBookings"), 0);
  }
});

test("maintenance blocks booking until independent verification and safe restoration", async () => {
  const { db, handlers } = makeHarness();
  seedBookingFixture(db, { requesterRole: "technician" });
  db.seed("users/booking-ineligible", { uid: "booking-ineligible", role: "technician", status: "active" });
  const scheduled = await bookingCall({ handlers }, "scheduleEquipmentMaintenance", "booking-coordinator", {
    equipmentId: "booking-equipment", expectedVersion: 1, maintenanceType: "preventive",
    scheduledFor: "2030-04-01T09:00", description: "Annual preventive service"
  });
  const started = await bookingCall({ handlers }, "startEquipmentMaintenance", "booking-ineligible", {
    maintenanceId: scheduled.maintenanceId, expectedVersion: 1
  });
  assert.equal(started.operationalStatus, "under_maintenance");
  await assert.rejects(bookingCall({ handlers }, "requestEquipmentBooking", "booking-requester", BOOKING_INTERVAL),
    error => error.code === "failed-precondition");
  await bookingCall({ handlers }, "completeEquipmentMaintenance", "booking-ineligible", {
    maintenanceId: scheduled.maintenanceId, expectedVersion: 2, completionNotes: "Preventive service complete"
  });
  await assert.rejects(bookingCall({ handlers }, "requestEquipmentBooking", "booking-requester", BOOKING_INTERVAL),
    error => error.code === "failed-precondition");
  const verified = await bookingCall({ handlers }, "verifyEquipmentMaintenance", "booking-director", {
    maintenanceId: scheduled.maintenanceId, expectedVersion: 3, decision: "pass", verificationNotes: "Function tests passed"
  });
  assert.equal(verified.operationalStatus, "operational");
  const booking = await bookingCall({ handlers }, "requestEquipmentBooking", "booking-requester", BOOKING_INTERVAL);
  assert.equal(booking.state, "pending_approval");
  assert.equal(db.documents.get(`equipmentMaintenanceRecords/${scheduled.maintenanceId}`).state, "completed");
});

test("safety holds and unresolved service faults block booking until verified clearance", async () => {
  const { db, handlers } = makeHarness();
  seedBookingFixture(db, { requesterRole: "technician" });
  db.seed("users/booking-safety", { uid: "booking-safety", role: "safety_officer", status: "active" });
  const applied = await bookingCall({ handlers }, "applyEquipmentSafetyHold", "booking-safety", {
    equipmentId: "booking-equipment", expectedVersion: 1, reason: "Electrical hazard observed"
  });
  await assert.rejects(bookingCall({ handlers }, "requestEquipmentBooking", "booking-requester", BOOKING_INTERVAL),
    error => error.code === "failed-precondition");
  const released = await bookingCall({ handlers }, "releaseEquipmentSafetyHold", "booking-safety", {
    holdId: applied.holdId, expectedVersion: 2, verificationOutcome: "safe",
    verification: "Electrical inspection passed", reason: "Hazard corrected"
  });
  assert.equal(released.operationalStatus, "operational");
  const fault = await bookingCall({ handlers }, "reportEquipmentFault", "booking-requester", {
    equipmentId: "booking-equipment", expectedVersion: 3, severity: "high", description: "Unexpected vibration"
  });
  await assert.rejects(bookingCall({ handlers }, "requestEquipmentBooking", "booking-coordinator", BOOKING_INTERVAL),
    error => error.code === "failed-precondition");
  await bookingCall({ handlers }, "resolveEquipmentFault", "booking-coordinator", {
    faultId: fault.faultId, expectedVersion: 1, resolution: "Rotor assembly inspected and replaced"
  });
  assert.equal(db.documents.get(`equipmentServiceRecords/${fault.faultId}`).state, "resolved");
  assert.equal(db.count("equipmentSafetyEvents"), 2);
});

test("overlapping pending bookings cannot both be approved", async () => {
  const { db, handlers } = makeHarness();
  seedBookingFixture(db, { requesterRole: "technician" });
  for (const id of ["approval-a", "approval-b"]) db.seed(`equipmentBookings/${id}`, {
    bookingId: id, equipmentId: "booking-equipment", requesterUid: `requester-${id}`,
    supervisorUid: null, state: "pending_approval", startAt: localTimestamp("2030-05-01T10:00"),
    endAt: localTimestamp("2030-05-01T12:00"), version: 1
  });

  const outcomes = await Promise.allSettled(["approval-a", "approval-b"].map(bookingId =>
    bookingCall({ handlers }, "decideEquipmentBooking", "booking-coordinator", { bookingId, decision: "approve" })));

  assert.equal(outcomes.filter(item => item.status === "fulfilled").length, 0);
  assert.equal(outcomes.filter(item => item.status === "rejected" && item.reason.code === "already-exists").length, 2);
  assert.equal(["approval-a", "approval-b"].filter(id => db.documents.get(`equipmentBookings/${id}`).state === "approved").length, 0);
  assert.equal(db.documents.has("equipmentBookingLocks/booking-equipment"), false);
});

test("competing non-overlapping approvals serialize on the per-equipment revision", async () => {
  const { db, handlers } = makeHarness();
  seedBookingFixture(db, { requesterRole: "technician" });
  for (const [id, start, end] of [
    ["approval-a", "2030-05-01T10:00", "2030-05-01T12:00"],
    ["approval-b", "2030-05-01T13:00", "2030-05-01T15:00"]
  ]) db.seed(`equipmentBookings/${id}`, {
    bookingId: id, equipmentId: "booking-equipment", requesterUid: `requester-${id}`,
    supervisorUid: null, state: "pending_approval", startAt: localTimestamp(start),
    endAt: localTimestamp(end), version: 1
  });

  const outcomes = await Promise.allSettled(["approval-a", "approval-b"].map(bookingId =>
    bookingCall({ handlers }, "decideEquipmentBooking", "booking-coordinator", { bookingId, decision: "approve" })));

  assert.equal(outcomes.filter(item => item.status === "fulfilled").length, 2);
  assert.equal(["approval-a", "approval-b"].filter(id => db.documents.get(`equipmentBookings/${id}`).state === "approved").length, 2);
  assert.equal(db.documents.get("equipmentBookingLocks/booking-equipment").revision, 2);
});

test("booking cancellation is owner/manager-only, requires a reason and preserves the cancellation event", async () => {
  const { db, handlers } = makeHarness();
  seedBookingFixture(db, { requesterRole: "technician" });
  const created = await bookingCall({ handlers }, "requestEquipmentBooking", "booking-requester", BOOKING_INTERVAL);
  await assert.rejects(bookingCall({ handlers }, "cancelEquipmentBooking", "booking-scientist", {
    bookingId: created.bookingId, reason: "Wrong user"
  }), error => error.code === "permission-denied");
  await assert.rejects(bookingCall({ handlers }, "cancelEquipmentBooking", "booking-requester", {
    bookingId: created.bookingId, reason: ""
  }), error => error.code === "invalid-argument");
  const cancelled = await bookingCall({ handlers }, "cancelEquipmentBooking", "booking-requester", {
    bookingId: created.bookingId, reason: "Schedule changed"
  });
  assert.equal(cancelled.state, "cancelled");
  assert.equal(db.documents.get(`equipmentBookings/${created.bookingId}`).cancellationReason, "Schedule changed");
  assert.equal(db.count("equipmentBookingEvents"), 2);
});

test("booking audit and event failure rolls back the booking and equipment revision atomically", async () => {
  const { db, handlers } = makeHarness();
  seedBookingFixture(db, { requesterRole: "technician" });
  db.failWritePath = "auditLogs/auto-1";
  await assert.rejects(bookingCall({ handlers }, "requestEquipmentBooking", "booking-requester", BOOKING_INTERVAL));
  assert.equal(db.count("equipmentBookings"), 0);
  assert.equal(db.count("equipmentBookingEvents"), 0);
  assert.equal(db.count("auditLogs"), 0);
  assert.equal(db.documents.has("equipmentBookingLocks/booking-equipment"), false);
});


function seedSampleActors(db) {
  db.seed("users/sample-student", {
    uid: "sample-student", role: "student", status: "active"
  });
  db.seed("users/sample-researcher", {
    uid: "sample-researcher", role: "researcher", status: "active"
  });
  db.seed("users/sample-scientist", {
    uid: "sample-scientist", role: "scientist", status: "active"
  });
  db.seed("users/sample-technician", {
    uid: "sample-technician", role: "technician", status: "active"
  });
  db.seed("users/sample-outsider", {
    uid: "sample-outsider", role: "finance_officer", status: "active"
  });
}

function sampleRequest(uid, data) {
  return { auth: uid ? { uid } : null, data };
}

test("students and researchers can register samples into pending review", async () => {
  const { db, internals } = makeHarness();
  seedSampleActors(db);

  const result = await internals.registerSample(sampleRequest("sample-student", {
    sampleType: "Soil",
    sampleName: "Field sample A",
    source: "Field site A",
    collectionDate: "2030-05-01",
    description: "Soil collected for analysis"
  }));

  assert.equal(result.status, "pending_review");
  assert.match(result.sampleRef, /^FUW-SMP-/);
  const saved = (await db.doc(`samples/${result.sampleId}`).get()).data();
  assert.equal(saved.submittedByUid, "sample-student");
  assert.equal(saved.status, "pending_review");
  assert.equal(saved.version, 1);
  assert.equal(db.count("sampleEvents"), 1);
  assert.equal(db.count("auditLogs"), 1);
});

test("sample registration rejects inactive, unauthorized, and malformed submissions", async () => {
  const { db, internals } = makeHarness();
  seedSampleActors(db);
  db.seed("users/inactive-student", {
    uid: "inactive-student", role: "student", status: "suspended"
  });

  await assertCallableCode(internals.registerSample(sampleRequest("sample-outsider", {
    sampleType: "Soil", source: "Field site A"
  })), "permission-denied");

  await assertCallableCode(internals.registerSample(sampleRequest("inactive-student", {
    sampleType: "Soil", source: "Field site A"
  })), "permission-denied");

  await assertCallableCode(internals.registerSample(sampleRequest("sample-student", {
    sampleType: "Soil", source: "Field site A", unexpectedField: "not allowed"
  })), "invalid-argument");

  assert.equal(db.count("samples"), 0);
  assert.equal(db.count("auditLogs"), 0);
});

test("sample review prevents self-review and moves accepted submissions to awaiting receipt", async () => {
  const { db, internals } = makeHarness();
  seedSampleActors(db);

  const created = await internals.registerSample(sampleRequest("sample-student", {
    sampleType: "Water", source: "River site"
  }));

  await assertCallableCode(internals.reviewSample(sampleRequest("sample-student", {
    sampleId: created.sampleId, decision: "accept", expectedVersion: 1
  })), "permission-denied");

  const reviewed = await internals.reviewSample(sampleRequest("sample-scientist", {
    sampleId: created.sampleId, decision: "accept",
    reviewNote: "Submission checked", expectedVersion: 1
  }));

  assert.equal(reviewed.status, "awaiting_receipt");
  const saved = (await db.doc(`samples/${created.sampleId}`).get()).data();
  assert.equal(saved.status, "awaiting_receipt");
  assert.equal(saved.reviewedByUid, "sample-scientist");
  assert.equal(saved.version, 2);
  assert.equal(db.count("sampleEvents"), 2);
  assert.equal(db.count("auditLogs"), 2);
});

test("sample receipt requires acceptance and records condition and receiving officer", async () => {
  const { db, internals } = makeHarness();
  seedSampleActors(db);

  const created = await internals.registerSample(sampleRequest("sample-researcher", {
    sampleType: "Water", source: "Borehole"
  }));

  await assertCallableCode(internals.receiveSample(sampleRequest("sample-technician", {
    sampleId: created.sampleId, sampleCondition: "acceptable", expectedVersion: 1
  })), "failed-precondition");

  await internals.reviewSample(sampleRequest("sample-scientist", {
    sampleId: created.sampleId, decision: "accept", expectedVersion: 1
  }));

  const received = await internals.receiveSample(sampleRequest("sample-technician", {
    sampleId: created.sampleId,
    sampleCondition: "acceptable",
    receiptNote: "Container intact",
    expectedVersion: 2
  }));

  assert.equal(received.status, "received");
  const saved = (await db.doc(`samples/${created.sampleId}`).get()).data();
  assert.equal(saved.status, "received");
  assert.equal(saved.sampleCondition, "acceptable");
  assert.equal(saved.receivedByUid, "sample-technician");
  assert.equal(saved.version, 3);
  assert.equal(db.count("sampleEvents"), 3);
  assert.equal(db.count("auditLogs"), 3);
});

test("sample review and receipt reject stale versions and invalid status transitions", async () => {
  const { db, internals } = makeHarness();
  seedSampleActors(db);

  const created = await internals.registerSample(sampleRequest("sample-student", {
    sampleType: "Soil", source: "Farm site"
  }));

  await assertCallableCode(internals.reviewSample(sampleRequest("sample-scientist", {
    sampleId: created.sampleId, decision: "reject", expectedVersion: 2
  })), "failed-precondition");

  await internals.reviewSample(sampleRequest("sample-scientist", {
    sampleId: created.sampleId, decision: "reject", expectedVersion: 1
  }));

  await assertCallableCode(internals.receiveSample(sampleRequest("sample-technician", {
    sampleId: created.sampleId, sampleCondition: "acceptable", expectedVersion: 2
  })), "failed-precondition");

  const saved = (await db.doc(`samples/${created.sampleId}`).get()).data();
  assert.equal(saved.status, "rejected");
  assert.equal(saved.version, 2);
  assert.equal(db.count("sampleEvents"), 2);
  assert.equal(db.count("auditLogs"), 2);
});
// LAB TEST MANAGEMENT AND RESULTS WORKFLOW TESTS

function seedLabWorkflowRecords(db) {
  seedSampleActors(db);
  db.seed("samples/sample-1", {
    sampleRef: "FUW-SMP-SAMPLE1",
    submittedByUid: "sample-student",
    status: "received",
    version: 2
  });
  db.seed("labTests/ph-01", {
    testCode: "PH-01",
    name: "Water pH",
    category: "Water quality",
    status: "active",
    version: 1
  });
}

test("lab test catalogue creation validates roles and creates an audited record", async () => {
  const { db, internals } = makeHarness();
  seedSampleActors(db);

  const created = await internals.createLabTest(sampleRequest("sample-scientist", {
    testCode: "PH-01",
    name: "Water pH",
    category: "Water quality",
    method: "Electrometric"
  }));

  assert.equal(created.success, true);
  const saved = (await db.doc("labTests/ph-01").get()).data();
  assert.equal(saved.testCode, "PH-01");
  assert.equal(saved.status, "active");
  assert.equal(saved.version, 1);
  assert.equal(db.count("auditLogs"), 1);

  await assertCallableCode(internals.createLabTest(sampleRequest("sample-outsider", {
    testCode: "EC-01",
    name: "Conductivity",
    category: "Water quality"
  })), "permission-denied");

  await assertCallableCode(internals.createLabTest(sampleRequest("sample-scientist", {
    testCode: "PH-01",
    name: "Duplicate pH",
    category: "Water quality"
  })), "already-exists");
});

test("received samples can receive an active test assignment exactly once", async () => {
  const { db, internals } = makeHarness();
  seedLabWorkflowRecords(db);

  const assigned = await internals.assignSampleTest(sampleRequest("sample-technician", {
    sampleId: "sample-1",
    testId: "ph-01",
    expectedSampleVersion: 2
  }));

  assert.equal(assigned.success, true);
  const saved = (await db.doc("sampleTests/sample-1__ph-01").get()).data();
  assert.equal(saved.status, "assigned");
  assert.equal(saved.version, 1);
  assert.equal(saved.submittedByUid, "sample-student");
  assert.equal(db.count("testEvents"), 1);

  await assertCallableCode(internals.assignSampleTest(sampleRequest("sample-technician", {
    sampleId: "sample-1",
    testId: "ph-01",
    expectedSampleVersion: 2
  })), "already-exists");

  await assertCallableCode(internals.assignSampleTest(sampleRequest("sample-outsider", {
    sampleId: "sample-1",
    testId: "ph-01",
    expectedSampleVersion: 2
  })), "permission-denied");
});

test("result entry is version-checked and independent review approves it", async () => {
  const { db, internals } = makeHarness();
  seedLabWorkflowRecords(db);
  db.seed("sampleTests/sample-1__ph-01", {
    sampleId: "sample-1",
    testId: "ph-01",
    testCode: "PH-01",
    testName: "Water pH",
    submittedByUid: "sample-student",
    status: "assigned",
    version: 1
  });

  const recorded = await internals.recordTestResult(sampleRequest("sample-technician", {
    assignmentId: "sample-1__ph-01",
    value: "7.2",
    unit: "pH",
    interpretation: "Neutral",
    expectedVersion: 1
  }));

  assert.equal(recorded.success, true);
  const result = (await db.doc("testResults/sample-1__ph-01").get()).data();
  assert.equal(result.status, "pending_review");
  assert.equal(result.enteredByUid, "sample-technician");
  assert.equal(result.version, 1);

  const assignment = (await db.doc("sampleTests/sample-1__ph-01").get()).data();
  assert.equal(assignment.status, "completed");
  assert.equal(assignment.version, 2);

  await assertCallableCode(internals.reviewTestResult(sampleRequest("sample-technician", {
    resultId: "sample-1__ph-01",
    decision: "approved",
    expectedVersion: 1
  })), "permission-denied");

  const reviewed = await internals.reviewTestResult(sampleRequest("sample-scientist", {
    resultId: "sample-1__ph-01",
    decision: "approved",
    reviewNote: "Result verified",
    expectedVersion: 1
  }));

  assert.equal(reviewed.status, "approved");
  const approved = (await db.doc("testResults/sample-1__ph-01").get()).data();
  assert.equal(approved.status, "approved");
  assert.equal(approved.version, 2);
  assert.equal(approved.reviewedByUid, "sample-scientist");
  assert.equal(db.count("resultEvents"), 2);
});

test("test assignment and result transitions reject stale versions and invalid states", async () => {
  const { db, internals } = makeHarness();
  seedLabWorkflowRecords(db);

  await assertCallableCode(internals.assignSampleTest(sampleRequest("sample-technician", {
    sampleId: "sample-1",
    testId: "ph-01",
    expectedSampleVersion: 1
  })), "aborted");

  db.seed("sampleTests/sample-1__ph-01", {
    sampleId: "sample-1",
    testId: "ph-01",
    testCode: "PH-01",
    testName: "Water pH",
    submittedByUid: "sample-student",
    status: "assigned",
    version: 2
  });

  await assertCallableCode(internals.recordTestResult(sampleRequest("sample-technician", {
    assignmentId: "sample-1__ph-01",
    value: "7.2",
    expectedVersion: 1
  })), "aborted");

  assert.equal(db.count("testResults"), 0);
});
