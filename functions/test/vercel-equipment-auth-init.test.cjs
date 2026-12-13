"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const REPOSITORY_ROOT = path.join(__dirname, "..", "..");

test("Vercel equipment API handlers initialize through ADC without deprecated Google Auth APIs", () => {
  const script = `
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));
    try {
      const { handlers } = require("./api/_lib/backend.js");
      require("./api/functions/[operation].js");
      for (const operation of ["scheduleEquipmentMaintenance", "setEquipmentQualification"]) {
        if (typeof handlers[operation] !== "function") {
          throw new Error("Vercel operation handler did not initialize.");
        }
      }
      if (warnings.some(warning => /deprecated/i.test(warning))) {
        throw new Error("Deprecated Google Auth API was used during initialization.");
      }
      process.stdout.write("initialized");
    } finally {
      console.warn = originalWarn;
    }
  `;
  const env = {
    ...process.env,
    VERCEL: "1",
    FIREBASE_PROJECT_ID: "fuw-central-lab-mis",
    FIREBASE_CLIENT_EMAIL: "firebase-admin@example.test",
    FIREBASE_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\\nlocal-test-key\\n-----END PRIVATE KEY-----"
  };
  delete env.GOOGLE_APPLICATION_CREDENTIALS;

  const result = spawnSync(process.execPath, ["-e", script], {
    cwd: REPOSITORY_ROOT,
    env,
    encoding: "utf8",
    timeout: 120_000
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "initialized");
});
