import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { canDecideBooking, canManageEquipmentCatalog, canManageEquipmentSupervisors,
  canRegisterEquipment, displayStatus, equipmentMatches, formatEquipmentDate, formatLagosDateTime,
  isBookableEquipment, requiresBookingSupervisor, sortEquipment, statusBadgeKind } from "../../public/js/modules/equipment-model.js";

const root = new URL("../../", import.meta.url);
const source = relativePath => readFile(new URL(relativePath, root), "utf8");

test("equipment controls match the existing server callable role policies", () => {
  assert.deepEqual(["administrator", "director", "coordinator", "store_officer"].filter(canRegisterEquipment),
    ["administrator", "director", "coordinator", "store_officer"]);
  assert.deepEqual(["administrator", "director", "coordinator"].filter(canManageEquipmentCatalog),
    ["administrator", "director", "coordinator"]);
  for (const role of ["senior_scientist", "scientist", "technician", "finance_officer", "safety_officer", "researcher", "student"]) {
    assert.equal(canManageEquipmentCatalog(role), false);
  }
});

test("booking controls respect active-role policy, supervision, and server decision scope", () => {
  assert.equal(requiresBookingSupervisor("student"), true);
  assert.equal(requiresBookingSupervisor("researcher"), true);
  assert.equal(requiresBookingSupervisor("technician"), false);
  assert.equal(canManageEquipmentSupervisors("administrator"), true);
  assert.equal(canManageEquipmentSupervisors("director"), true);
  assert.equal(canManageEquipmentSupervisors("coordinator"), false);
  const booking = { requesterUid: "requester", supervisorUid: "supervisor" };
  assert.equal(canDecideBooking("coordinator", booking, "coordinator"), true);
  assert.equal(canDecideBooking("senior_scientist", booking, "supervisor"), true);
  assert.equal(canDecideBooking("scientist", booking, "other-scientist"), false);
  assert.equal(canDecideBooking("administrator", booking, "administrator"), false);
  assert.equal(canDecideBooking("coordinator", booking, "requester"), false);
});

test("booking eligibility fails closed and times are presented in Africa/Lagos", () => {
  assert.equal(isBookableEquipment({ lifecycleStatus: "active", operationalStatus: "operational" }), true);
  assert.equal(isBookableEquipment({ lifecycleStatus: "commissioning", operationalStatus: "operational" }), false);
  assert.equal(isBookableEquipment({ lifecycleStatus: "active", operationalStatus: "safety_hold" }), false);
  assert.match(formatLagosDateTime("2030-05-01T09:00:00.000Z"), /10:00/);
});

test("equipment status labels and badges keep lifecycle and operational state distinct", () => {
  assert.equal(displayStatus("under_maintenance"), "Under Maintenance");
  assert.equal(displayStatus("commissioning"), "Commissioning");
  assert.equal(statusBadgeKind("operational"), "success");
  assert.equal(statusBadgeKind("commissioning", "lifecycle"), "warning");
  assert.equal(statusBadgeKind("retired", "lifecycle"), "neutral");
});

test("directory search and filters match equipment metadata without losing records", () => {
  const record = { assetCode: "FUW-102", name: "Centrifuge", serialNumber: "SN-5", categoryLabel: "Molecular", locationLabel: "Block A — 12", lifecycleStatus: "commissioning", operationalStatus: "operational", categoryId: "cat-a", locationId: "loc-a" };
  assert.equal(equipmentMatches(record, "sn-5"), true);
  assert.equal(equipmentMatches(record, "block a"), true);
  assert.equal(equipmentMatches(record, "microscope"), false);
  assert.equal(equipmentMatches(record, "", { categoryId: "cat-a", operationalStatus: "operational" }), true);
  assert.equal(equipmentMatches(record, "", { locationId: "loc-b" }), false);
});

test("equipment directory sorting is stable by asset code and date formatting tolerates missing values", () => {
  const sorted = sortEquipment([{ assetCode: "FUW-20" }, { assetCode: "FUW-03" }]);
  assert.deepEqual(sorted.map(item => item.assetCode), ["FUW-03", "FUW-20"]);
  assert.equal(formatEquipmentDate(null), "—");
  assert.equal(formatEquipmentDate("not-a-date"), "—");
  assert.match(formatEquipmentDate({ seconds: 1_700_000_000 }), /\d/);
});

test("equipment page calls only existing registration and catalog callables", async () => {
  const js = await source("public/js/modules/equipment.js");
  const html = await source("public/pages/equipment/index.html");
  const roles = await source("public/js/config/roles.js");
  const functionSource = await source("functions/index.js");
  for (const name of ["registerEquipment", "createEquipmentCategory", "updateEquipmentCategory", "setEquipmentCategoryStatus", "createLabLocation", "updateLabLocation", "setLabLocationStatus"]) {
    assert.match(js, new RegExp(`httpsCallable\\(functions, \\\"${name}\\\"\\)`));
    assert.match(functionSource, new RegExp(`exports\\.${name}\\s*=`));
  }
  assert.match(html, /src="\/js\/modules\/equipment\.js"/);
  assert.match(roles, /id: "equipment"[^\n]*ready: true/);
  assert.doesNotMatch(js, /\b(?:setDoc|addDoc|updateDoc|deleteDoc|writeBatch|runTransaction)\s*\(/);
  assert.match(js, /getDocs\(collection\(db, "equipment"\)\)/);
});

test("equipment booking page integrates only existing server callables and does not write Firestore directly", async () => {
  const js = await source("public/js/modules/equipment-bookings.js");
  const equipment = await source("public/js/modules/equipment.js");
  const roles = await source("public/js/config/roles.js");
  const functionSource = await source("functions/index.js");
  const callableNames = ["requestEquipmentBooking", "decideEquipmentBooking", "requestEquipmentBookingExtension",
    "decideEquipmentBookingExtension", "cancelEquipmentBooking", "setEquipmentSupervisor", "listEquipmentSupervisors"];
  for (const name of callableNames) {
    assert.match(js, new RegExp(`httpsCallable\\(functions, \\\"${name}\\\"\\)`));
    assert.match(functionSource, new RegExp(`exports\\.${name}\\s*=`));
  }
  assert.match(equipment, /mountEquipmentBookings/);
  assert.match(roles, /id: "bookings"[^\n]*href: "\/pages\/equipment\/index\.html#bookings"[^\n]*ready: true/);
  assert.doesNotMatch(js, /\b(?:setDoc|addDoc|updateDoc|deleteDoc|writeBatch|runTransaction)\s*\(/);
  assert.match(js, /where\("requesterUid", "==", session\.user\.uid\)/);
  assert.match(js, /where\("supervisorUid", "==", session\.user\.uid\)/);
  assert.match(js, /import \{ esc \} from "\.\.\/utils\/dom\.js"/);
});

test("equipment reads and financial records remain separated by the client security boundary", async () => {
  const rules = await source("firestore.rules");
  assert.match(rules, /function validProfile\(uid\)[\s\S]*?data\.role in \[[\s\S]*?'administrator', 'director', 'coordinator', 'senior_scientist',[\s\S]*?'scientist', 'technician', 'store_officer', 'finance_officer',[\s\S]*?'safety_officer', 'researcher', 'student'/);
  assert.match(rules, /match \/equipment\/\{equipmentId\}[\s\S]*?allow read: if equipmentReader\(\);\s*allow write: if false;/);
  assert.match(rules, /match \/equipmentFinancials\/\{equipmentId\}[\s\S]*?allow read, write: if false;/);
  assert.match(rules, /match \/\{document=\*\*\}[\s\S]*?allow read, write: if false;/);
});


test("sample page integrates only existing server callables and protects submitter-scoped reads", async () => {
  const js = await source("public/js/modules/samples.js");
  const html = await source("public/pages/samples/index.html");
  const roles = await source("public/js/config/roles.js");
  const backend = await source("functions/index.js");
  const rules = await source("firestore.rules");

  for (const name of ["registerSample", "reviewSample", "receiveSample"]) {
    assert.match(js, new RegExp(`httpsCallable\\(functions, \\\"${name}\\\"\\)`));
    assert.match(backend, new RegExp(`exports\\.${name}\\s*=`));
  }

  assert.match(js, /where\("submittedByUid", "==", uid\)/);
  assert.match(js, /where\("sampleId", "==", sampleId\)/);
  assert.match(js, /where\("submittedByUid", "==", uid\)/);
  assert.match(js, /expectedVersion/);
  assert.match(js, /session\.role/);
  assert.match(html, /src="\/js\/modules\/samples\.js"/);
  assert.match(roles, /id: "samples"[^\n]*ready: true/);
  assert.match(rules, /match \/samples\/\{sampleId\}[\s\S]*?allow read: if sampleReader\(resource\.data\);\s*allow write: if false;/);
  assert.match(rules, /match \/sampleEvents\/\{eventId\}[\s\S]*?resource\.data\.submittedByUid == request\.auth\.uid/);
  assert.match(backend, /submittedByUid: sample\.submittedByUid/);
  assert.doesNotMatch(js, /\b(?:setDoc|addDoc|updateDoc|deleteDoc|writeBatch|runTransaction)\s*\(/);
});