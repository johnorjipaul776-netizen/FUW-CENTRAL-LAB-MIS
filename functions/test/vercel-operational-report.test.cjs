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
