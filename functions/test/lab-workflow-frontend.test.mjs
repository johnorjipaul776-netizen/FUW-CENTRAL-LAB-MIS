import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = relative => fs.readFileSync(path.join(root, relative), "utf8");

test("test management page uses callable mutations and Firestore reads", () => {
  const source = read("public/js/modules/tests.js");
  for (const name of ["createLabTest", "setLabTestStatus", "assignSampleTest"]) {
    assert.ok(source.includes(`"${name}"`), `Missing callable ${name}`);
  }
  assert.match(source, /collection\(db,\s*"labTests"\)/);
  assert.match(source, /collection\(db,\s*"samples"\)/);
  assert.doesNotMatch(source, /\b(addDoc|setDoc|updateDoc|deleteDoc)\s*\(/);
});

test("results page scopes non-staff reads to the signed-in submitter", () => {
  const source = read("public/js/modules/results.js");
  assert.match(source, /where\("submittedByUid",\s*"==",\s*uid\)/);
  for (const name of ["recordTestResult", "reviewTestResult"]) {
    assert.ok(source.includes(`"${name}"`), `Missing callable ${name}`);
  }
  assert.doesNotMatch(source, /\b(addDoc|setDoc|updateDoc|deleteDoc)\s*\(/);
});

test("test and results pages are activated in role navigation", () => {
  const source = read("public/js/config/roles.js");
  assert.match(source, /\bid:\s*"tests"[\s\S]*?ready:\s*true/);
  assert.match(source, /\bid:\s*"results"[\s\S]*?ready:\s*true/);
});

test("Firestore workflow rules protect owner-scoped records and deny client writes", () => {
  const source = read("firestore.rules");
  for (const collection of ["labTests", "sampleTests", "testResults", "testEvents", "resultEvents"]) {
    assert.ok(source.includes(`match /${collection}/{`), `Missing rules for ${collection}`);
  }
  assert.match(source, /data\.submittedByUid == request\.auth\.uid/);
  assert.match(source, /allow write: if false/);
});