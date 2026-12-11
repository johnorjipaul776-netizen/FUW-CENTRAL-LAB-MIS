import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const backend = readFileSync(new URL("../index.js", import.meta.url), "utf8");
const rules = readFileSync(new URL("../../firestore.rules", import.meta.url), "utf8");
const frontend = readFileSync(new URL("../../public/js/modules/safety.js", import.meta.url), "utf8");
const roles = readFileSync(new URL("../../public/js/config/roles.js", import.meta.url), "utf8");

test("safety incident callable supports report, investigate and resolve", () => {
  assert.match(backend, /exports\.manageSafetyIncident = onCall/);
  assert.match(backend, /action === "report"/);
  assert.match(backend, /action === "investigate"/);
  assert.match(backend, /action === "resolve"/);
});

test("safety incident backend enforces active actors and role restrictions", () => {
  assert.match(backend, /requireEquipmentActorInTransaction/);
  assert.match(backend, /SAFETY_INCIDENT_MANAGER_ROLES/);
  assert.match(backend, /investigatorSnap\.data\(\)\.status !== "active"/);
});

test("safety incident updates use version checks and audit records", () => {
  assert.match(backend, /current\.version !== expectedVersion/);
  assert.match(backend, /auditRecord\(\s*req,\s*"incident\.report"/);
  assert.match(backend, /auditRecord\(\s*req,\s*"incident\.investigate"/);
  assert.match(backend, /auditRecord\(\s*req,\s*"incident\.resolve"/);
});

test("safety incident Firestore rules allow scoped reads and deny client writes", () => {
  assert.match(rules, /function safetyIncidentReader/);
  assert.match(rules, /data\.reportedByUid == request\.auth\.uid/);
  assert.match(rules, /match \/safetyIncidents\/\{incidentId\}[\s\S]*?allow write: if false;/);
  assert.match(rules, /match \/safetyIncidentEvents\/\{eventId\}[\s\S]*?allow write: if false;/);
});

test("safety frontend uses callable mutations and reporter-scoped reads", () => {
  assert.match(frontend, /httpsCallable\(functions, "manageSafetyIncident"\)/);
  assert.match(frontend, /where\("reportedByUid", "==", uid\)/);
  assert.doesNotMatch(frontend, /\.addDoc\(|\.updateDoc\(|\.deleteDoc\(/);
});

test("safety navigation is enabled", () => {
  assert.match(roles, /id:\s*"safety"[\s\S]*?ready:\s*true/);
});