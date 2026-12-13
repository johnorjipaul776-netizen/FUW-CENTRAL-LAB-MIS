"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRequire } = require("node:module");

const root = path.resolve(__dirname, "../..");
const rootRequire = createRequire(path.join(root, "package.json"));

test("Vercel admin-operation errors preserve causes, stages, and generic client responses", async () => {
  const backendPath = require.resolve(path.join(root, "api/_lib/backend.js"));
  const endpointPath = require.resolve(path.join(root, "api/functions/[operation].js"));
  const priorBackend = require.cache[backendPath];
  const priorEndpoint = require.cache[endpointPath];
  const secretText = "service-account-private-key and internal Firestore message";
  const markerCommitError = Object.assign(new Error(secretText), {
    code: "unknown",
    adminOperationStage: "firestore_auth_marker_commit",
    cause: Object.assign(new Error(secretText), {
      code: 9,
      firebaseErrorCode: "firestore/failed-precondition"
    })
  });
  const markerWriteError = Object.assign(new Error(secretText), {
    code: "FAILED_PRECONDITION",
    adminOperationStage: "firestore_auth_marker_write"
  });
  const operations = {
    getAdminOperationStatus: markerCommitError,
    requestAdminOperationReconciliation: markerWriteError
  };
  const diagnostics = [];

  require.cache[backendPath] = {
    id: backendPath,
    filename: backendPath,
    loaded: true,
    exports: {
      handlers: Object.fromEntries(Object.entries(operations).map(([name, error]) => [name, {
        __endpoint: { callableTrigger: {} },
        async run() { throw error; }
      }])),
      getAuth() {
        return {
          async verifyIdToken() { return { uid: "admin-user" }; }
        };
      }
    }
  };
  delete require.cache[endpointPath];
  const originalConsoleError = console.error;
  console.error = (...args) => diagnostics.push(args);

  try {
    const endpoint = rootRequire(endpointPath);
    for (const operation of Object.keys(operations)) {
      const response = {
        setHeader() {},
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; }
      };
      await endpoint({
        method: "POST",
        query: { operation },
        headers: { authorization: "Bearer test-id-token" },
        body: { data: { operationId: "11111111-1111-4111-8111-111111111111" } }
      }, response);
      assert.equal(response.statusCode, 500);
      assert.deepEqual(response.body, {
        error: { status: "internal", message: "The server could not complete the request." }
      });
    }

    assert.deepEqual(diagnostics[0][1], {
      operation: "getAdminOperationStatus",
      stage: "firestore_auth_marker_commit",
      errorCode: "unknown",
      firebaseErrorCode: "firestore/failed-precondition",
      causeErrorCode: "9",
      errorCategory: "failed-precondition",
      diagnosticMessage: "Firestore rejected a query or operation precondition."
    });
    assert.deepEqual(diagnostics[1][1], {
      operation: "requestAdminOperationReconciliation",
      stage: "firestore_auth_marker_write",
      errorCode: "failed-precondition",
      errorCategory: "failed-precondition",
      diagnosticMessage: "Firestore rejected a query or operation precondition."
    });
    assert.equal(JSON.stringify(diagnostics).includes(secretText), false);
  } finally {
    console.error = originalConsoleError;
    if (priorBackend) require.cache[backendPath] = priorBackend;
    else delete require.cache[backendPath];
    if (priorEndpoint) require.cache[endpointPath] = priorEndpoint;
    else delete require.cache[endpointPath];
  }
});
