"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");

const root = path.resolve(__dirname, "../..");
const rootRequire = createRequire(path.join(root, "package.json"));

test("Firestore indexes support the filtered invoice aggregations in operational reports", () => {
  const indexFile = fs.readFileSync(path.join(root, "firestore.indexes.json"), "utf8").replace(/^\uFEFF/, "");
  const { indexes } = JSON.parse(indexFile);
  const invoiceIndex = indexes.find(index =>
    index.collectionGroup === "invoices" && index.queryScope === "COLLECTION"
  );

  assert.ok(invoiceIndex, "missing composite index for filtered invoice report totals");
  assert.deepEqual(
    invoiceIndex.fields.map(({ fieldPath, order }) => [fieldPath, order]),
    [
      ["status", "ASCENDING"],
      ["totalKobo", "ASCENDING"],
      ["paidKobo", "ASCENDING"],
      ["balanceKobo", "ASCENDING"]
    ]
  );
});

test("Vercel root dependencies provide Firestore aggregation used by the report", () => {
  const { getFirestore, AggregateField } = rootRequire("firebase-admin/firestore");
  const { initializeApp } = rootRequire("firebase-admin/app");
  const app = initializeApp({ projectId: "fuw-clmis-report-test" }, "report-test");
  const db = getFirestore(app);

  assert.equal(typeof db.collection("equipment").count, "function");
  assert.equal(typeof db.collection("invoices").aggregate, "function");
  assert.equal(typeof AggregateField.sum, "function");
});

test("Vercel operational-report endpoint verifies revocation and serializes the report", async () => {
  const backendPath = require.resolve(path.join(root, "api/_lib/backend.js"));
  const endpointPath = require.resolve(path.join(root, "api/functions/[operation].js"));
  const priorBackend = require.cache[backendPath];
  const priorEndpoint = require.cache[endpointPath];
  const report = {
    generatedAt: "2026-12-11T00:00:00.000Z",
    generatedByRole: "administrator",
    equipmentRecords: 3
  };
  let verifiedRevocation = false;
  let callableRequest;

  require.cache[backendPath] = {
    id: backendPath,
    filename: backendPath,
    loaded: true,
    exports: {
      handlers: {
        getOperationalReport: {
          __endpoint: { callableTrigger: {} },
          async run(request) {
            callableRequest = request;
            return report;
          }
        }
      },
      getAuth() {
        return {
          async verifyIdToken(token, checkRevoked) {
            assert.equal(token, "test-id-token");
            verifiedRevocation = checkRevoked;
            return { uid: "report-user" };
          }
        };
      }
    }
  };
  delete require.cache[endpointPath];

  try {
    const endpoint = require(endpointPath);
    const response = {
      headers: {},
      setHeader(name, value) { this.headers[name] = value; },
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; }
    };

    await endpoint({
      method: "POST",
      query: { operation: "getOperationalReport" },
      headers: { authorization: "Bearer test-id-token" },
      body: { data: null }
    }, response);

    assert.equal(verifiedRevocation, true);
    assert.equal(callableRequest.data, null);
    assert.deepEqual(callableRequest.auth, {
      uid: "report-user",
      token: { uid: "report-user" }
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body, { data: report });
  } finally {
    if (priorBackend) require.cache[backendPath] = priorBackend;
    else delete require.cache[backendPath];
    if (priorEndpoint) require.cache[endpointPath] = priorEndpoint;
    else delete require.cache[endpointPath];
  }
});

test("Vercel status check dispatches the authorized status callable and returns its latest result", async () => {
  const backendPath = require.resolve(path.join(root, "api/_lib/backend.js"));
  const endpointPath = require.resolve(path.join(root, "api/functions/[operation].js"));
  const priorBackend = require.cache[backendPath];
  const priorEndpoint = require.cache[endpointPath];
  const latestStatus = {
    operationId: "11111111-1111-4111-8111-111111111111",
    state: "pending",
    pendingReason: "retry_backoff",
    nextAttemptAt: "2026-12-12T17:10:00.000Z"
  };
  let callableRequest;
  let verifiedRevocation = false;

  require.cache[backendPath] = {
    id: backendPath,
    filename: backendPath,
    loaded: true,
    exports: {
      handlers: {
        getAdminOperationStatus: {
          __endpoint: { callableTrigger: {} },
          async run(request) {
            callableRequest = request;
            return latestStatus;
          }
        }
      },
      getAuth() {
        return {
          async verifyIdToken(token, checkRevoked) {
            assert.equal(token, "admin-id-token");
            verifiedRevocation = checkRevoked;
            return { uid: "admin-user" };
          }
        };
      }
    }
  };
  delete require.cache[endpointPath];

  try {
    const endpoint = require(endpointPath);
    const response = {
      headers: {},
      status(code) { this.statusCode = code; return this; },
      setHeader(name, value) { this.headers[name] = value; },
      json(body) { this.body = body; return this; }
    };
    const rawRequest = {
      method: "POST",
      query: { operation: "getAdminOperationStatus" },
      headers: { authorization: "Bearer admin-id-token" },
      body: { data: { operationId: latestStatus.operationId } }
    };

    await endpoint(rawRequest, response);

    assert.equal(verifiedRevocation, true);
    assert.equal(callableRequest.data.operationId, latestStatus.operationId);
    assert.equal(callableRequest.auth.uid, "admin-user");
    assert.equal(callableRequest.rawRequest, rawRequest);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body, { data: latestStatus });
  } finally {
    if (priorBackend) require.cache[backendPath] = priorBackend;
    else delete require.cache[backendPath];
    if (priorEndpoint) require.cache[endpointPath] = priorEndpoint;
    else delete require.cache[endpointPath];
  }
});

test("protected Vercel recovery endpoint logs only the worker stage and sanitized error code", async () => {
  const backendPath = require.resolve(path.join(root, "api/_lib/backend.js"));
  const endpointPath = require.resolve(path.join(root, "api/cron/reconcile-admin-operations.js"));
  const priorBackend = require.cache[backendPath];
  const priorEndpoint = require.cache[endpointPath];
  const priorSecret = process.env.CRON_SECRET;
  const secretText = "service-account-private-key never-log-this";
  const diagnostics = [];
  let calls = 0;
  require.cache[backendPath] = {
    id: backendPath,
    filename: backendPath,
    loaded: true,
    exports: {
      handlers: {
        reconcileAdminOperations: {
          async run() {
            calls++;
            throw Object.assign(new Error(secretText), {
              code: "firestore/permission-denied",
              adminOperationStage: "firestore_operation_queue_read"
            });
          }
        }
      }
    }
  };
  process.env.CRON_SECRET = "test-cron-secret";
  delete require.cache[endpointPath];
  const originalConsoleError = console.error;
  console.error = (...args) => diagnostics.push(args);

  try {
    const endpoint = require(endpointPath);
    const response = {
      headers: {},
      setHeader(name, value) { this.headers[name] = value; },
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; }
    };

    await endpoint({ method: "POST", headers: { authorization: "Bearer wrong" } }, response);
    assert.equal(response.statusCode, 401);
    assert.equal(calls, 0);

    await endpoint({ method: "POST", headers: { authorization: "Bearer test-cron-secret" } }, response);
    assert.equal(response.statusCode, 500);
    assert.deepEqual(response.body, { error: "Admin operation reconciliation failed." });
    assert.deepEqual(diagnostics[0][1], {
      event: "admin_operation_recovery_failed",
      stage: "firestore_operation_queue_read",
      errorCode: "firestore/permission-denied"
    });
    assert.equal(JSON.stringify(diagnostics).includes(secretText), false);
    assert.equal(JSON.stringify(diagnostics).includes("test-cron-secret"), false);
  } finally {
    console.error = originalConsoleError;
    if (priorSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = priorSecret;
    if (priorBackend) require.cache[backendPath] = priorBackend;
    else delete require.cache[backendPath];
    if (priorEndpoint) require.cache[endpointPath] = priorEndpoint;
    else delete require.cache[endpointPath];
  }
});

test("Vercel callable keeps internal failures generic and logs safe backend diagnostics", async () => {
  const backendPath = require.resolve(path.join(root, "api/_lib/backend.js"));
  const endpointPath = require.resolve(path.join(root, "api/functions/[operation].js"));
  const priorBackend = require.cache[backendPath];
  const priorEndpoint = require.cache[endpointPath];
  const secretText = "FIREBASE_PRIVATE_KEY=never-log-this administrator@example.test";
  const backendError = Object.assign(new Error(secretText), {
    code: 9,
    adminOperationStage: "report_invoice_totals"
  });
  const diagnostics = [];

  require.cache[backendPath] = {
    id: backendPath,
    filename: backendPath,
    loaded: true,
    exports: {
      handlers: {
        getOperationalReport: {
          __endpoint: { callableTrigger: {} },
          async run() { throw backendError; }
        }
      },
      getAuth() {
        return {
          async verifyIdToken() { return { uid: "report-user" }; }
        };
      }
    }
  };
  delete require.cache[endpointPath];
  const originalConsoleError = console.error;
  console.error = (...args) => diagnostics.push(args);

  try {
    const endpoint = require(endpointPath);
    const response = {
      headers: {},
      setHeader(name, value) { this.headers[name] = value; },
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; }
    };

    await endpoint({
      method: "POST",
      query: { operation: "getOperationalReport" },
      headers: { authorization: "Bearer test-id-token" },
      body: { data: {} }
    }, response);

    assert.equal(response.statusCode, 500);
    assert.deepEqual(response.body, {
      error: {
        status: "internal",
        message: "The server could not complete the request.",
        details: { stage: "report_invoice_totals" }
      }
    });
    assert.equal(diagnostics.length, 1);
    assert.deepEqual(diagnostics[0], [
      "[FUW-CLMIS API] Callable failed",
      {
        operation: "getOperationalReport",
        stage: "report_invoice_totals",
        errorCode: "9",
        errorCategory: "failed-precondition",
        diagnosticMessage: "Firestore rejected a query or operation precondition."
      }
    ]);
    assert.equal(JSON.stringify(diagnostics).includes(secretText), false);

    backendError.code = "internal";
    backendError.firebaseErrorCode = "firestore/failed-precondition";
    const secondResponse = {
      headers: {},
      setHeader(name, value) { this.headers[name] = value; },
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; }
    };
    await endpoint({
      method: "POST",
      query: { operation: "getOperationalReport" },
      headers: { authorization: "Bearer test-id-token" },
      body: { data: {} }
    }, secondResponse);

    assert.equal(secondResponse.statusCode, 500);
    assert.deepEqual(secondResponse.body, {
      error: {
        status: "internal",
        message: "The server could not complete the request.",
        details: { stage: "report_invoice_totals" }
      }
    });
    assert.deepEqual(diagnostics[1][1], {
      operation: "getOperationalReport",
      stage: "report_invoice_totals",
      errorCode: "internal",
      firebaseErrorCode: "firestore/failed-precondition",
      errorCategory: "failed-precondition",
      diagnosticMessage: "Firestore rejected a query or operation precondition."
    });
    assert.equal(JSON.stringify(diagnostics).includes(secretText), false);

    backendError.code = "failed-precondition";
    const thirdResponse = {
      headers: {},
      setHeader(name, value) { this.headers[name] = value; },
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; }
    };
    await endpoint({
      method: "POST",
      query: { operation: "getOperationalReport" },
      headers: { authorization: "Bearer test-id-token" },
      body: { data: {} }
    }, thirdResponse);

    assert.equal(thirdResponse.statusCode, 500);
    assert.deepEqual(thirdResponse.body, {
      error: {
        status: "internal",
        message: "The server could not complete the request.",
        details: { stage: "report_invoice_totals" }
      }
    });
    assert.deepEqual(diagnostics[2][1], {
      operation: "getOperationalReport",
      stage: "report_invoice_totals",
      errorCode: "failed-precondition",
      firebaseErrorCode: "firestore/failed-precondition",
      errorCategory: "failed-precondition",
      diagnosticMessage: "Firestore rejected a query or operation precondition."
    });
    assert.equal(JSON.stringify(thirdResponse.body).includes(secretText), false);
    assert.equal(JSON.stringify(diagnostics).includes(secretText), false);

    backendError.adminOperationStage = "private_user_email_lookup";
    const unapprovedStageResponse = {
      headers: {},
      setHeader(name, value) { this.headers[name] = value; },
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; }
    };
    await endpoint({
      method: "POST",
      query: { operation: "getOperationalReport" },
      headers: { authorization: "Bearer test-id-token" },
      body: { data: {} }
    }, unapprovedStageResponse);

    assert.equal(unapprovedStageResponse.statusCode, 500);
    assert.deepEqual(unapprovedStageResponse.body, {
      error: { status: "internal", message: "The server could not complete the request." }
    });
    assert.equal(diagnostics[3][1].stage, "request_handler");
    assert.equal(JSON.stringify(unapprovedStageResponse.body).includes("private_user_email_lookup"), false);
    assert.equal(JSON.stringify(diagnostics).includes("private_user_email_lookup"), false);
  } finally {
    console.error = originalConsoleError;
    if (priorBackend) require.cache[backendPath] = priorBackend;
    else delete require.cache[backendPath];
    if (priorEndpoint) require.cache[endpointPath] = priorEndpoint;
    else delete require.cache[endpointPath];
  }
});
