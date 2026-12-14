import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const backend = readFileSync(new URL("../index.js", import.meta.url), "utf8");
const rules = readFileSync(new URL("../../firestore.rules", import.meta.url), "utf8");
const billing = readFileSync(new URL("../../public/js/modules/billing.js", import.meta.url), "utf8");
const appointments = readFileSync(new URL("../../public/js/modules/appointments.js", import.meta.url), "utf8");
const reports = readFileSync(new URL("../../public/js/modules/reports.js", import.meta.url), "utf8");
const roles = readFileSync(new URL("../../public/js/config/roles.js", import.meta.url), "utf8");

test("billing callable exposes invoice creation, payment and void actions", () => {
  assert.match(backend, /exports\.manageBilling\s*=\s*onCall/);
  assert.match(backend, /action\s*===\s*"createInvoice"/);
  assert.match(backend, /action\s*===\s*"recordPayment"/);
  assert.match(backend, /action\s*===\s*"voidInvoice"/);
});

test("billing uses integer kobo and NGN with payment and balance tracking", () => {
  assert.match(backend, /BATCH3_BILLING_ROLES/);
  assert.match(backend, /batch3Money/);
  assert.match(backend, /currency:\s*"NGN"/);
  assert.match(backend, /totalKobo/);
  assert.match(backend, /paidKobo/);
  assert.match(backend, /balanceKobo/);
  assert.match(backend, /amountKobo\s*>\s*invoice\.balanceKobo/);
});

test("billing enforces versions, prevents voiding paid invoices and audits mutations", () => {
  assert.match(backend, /batch3Version/);
  assert.match(backend, /expectedVersion/);
  assert.match(backend, /voidInvoice/);
  assert.match(backend, /auditRecord/);
  assert.match(backend, /invoiceEvents/);
  assert.match(backend, /payments/);
});

test("billing frontend uses callable mutations and scoped invoice reads", () => {
  assert.match(billing, /httpsCallable\(functions,\s*"manageBilling"\)/);
  assert.match(billing, /clientUid/);
  assert.doesNotMatch(billing, /\.addDoc\(|\.updateDoc\(|\.deleteDoc\(/);
});

test("appointment callable exposes request, external booking and management actions", () => {
  assert.match(backend, /exports\.manageAppointment\s*=\s*onCall/);
  for (const action of ["request", "createExternal", "approve", "reject", "schedule", "reschedule", "complete", "cancel"]) {
    assert.ok(backend.includes(`action === "${action}"`), `Missing appointment action: ${action}`);
  }
});

test("appointments enforce role restrictions, versions and event history", () => {
  assert.match(backend, /BATCH3_APPOINTMENT_MANAGERS/);
  assert.match(backend, /expectedVersion/);
  assert.match(backend, /appointmentEvents/);
  assert.match(backend, /auditRecord/);
});

test("appointments frontend uses callable mutations and owner-scoped reads", () => {
  assert.match(appointments, /httpsCallable\(functions,\s*"manageAppointment"\)/);
  assert.match(appointments, /requesterUid/);
  assert.doesNotMatch(appointments, /\.addDoc\(|\.updateDoc\(|\.deleteDoc\(/);
});

test("operational report callable is role restricted and returns report data", () => {
  assert.match(backend, /exports\.getOperationalReport\s*=\s*onCall/);
  assert.match(backend, /BATCH3_REPORT_ROLES/);
  assert.match(backend, /getOperationalReport/);
  assert.match(backend, /\.count\(\)\.get\(\)/);
});

test("reports frontend invokes the report callable", () => {
  assert.match(reports, /httpsCallable\(functions,\s*"getOperationalReport"\)/);
});

test("billing Firestore rules restrict reads and deny client writes", () => {
  assert.match(rules, /function billingReader/);
  for (const collection of ["invoices", "payments", "invoiceEvents"]) {
    assert.match(
      rules,
      new RegExp(`match \\/${collection}\\/\\{[^}]+\\}[\\s\\S]*?allow read: if billingReader\\(resource\\.data\\);[\\s\\S]*?allow write: if false;`)
    );
  }
});

test("appointment Firestore rules restrict reads and deny client writes", () => {
  assert.match(rules, /function appointmentReader/);
  assert.match(rules, /data\.requesterUid == request\.auth\.uid/);
  for (const collection of ["appointments", "appointmentEvents"]) {
    assert.match(
      rules,
      new RegExp(`match \\/${collection}\\/\\{[^}]+\\}[\\s\\S]*?allow read: if appointmentReader\\(resource\\.data\\);[\\s\\S]*?allow write: if false;`)
    );
  }
});

test("Batch 3 navigation entries are enabled", () => {
  for (const id of ["billing", "appointments", "reports"]) {
    assert.match(roles, new RegExp(`id:\\s*"${id}"[\\s\\S]*?ready:\\s*true`));
  }
});


test("internal invoices validate active researcher or student client profiles", () => {
  assert.match(backend, /clientSnapshot\.exists/);
  assert.match(backend, /clientProfile\.status !== "active"/);
  assert.match(backend, /\["researcher", "student"\]\.includes\(clientProfile\.role\)/);
});

test("financial reports calculate invoice, payment and outstanding totals", () => {
  assert.match(backend, /\.where\("status",\s*"!=",\s*"void"\)\s*\.get\(\)/);
  assert.match(backend, /\["totalInvoicedKobo",\s*"totalKobo"\]/);
  assert.match(backend, /\["totalPaidKobo",\s*"paidKobo"\]/);
  assert.match(backend, /\["totalOutstandingKobo",\s*"balanceKobo"\]/);
  assert.match(backend, /Number\.isFinite\(amount\)/);
  assert.doesNotMatch(backend, /AggregateField\.sum/);
  assert.match(backend, /totalOutstandingKobo/);
});

test("staff create external appointments while researchers and students request internal appointments", () => {
  assert.match(appointments, /managers \? "external" : "internal"/);
  assert.match(appointments, /Staff-created appointments are for external clients/);
  assert.doesNotMatch(appointments, /name="appointmentType"/);
});

test("financial report frontend formats kobo values as NGN", () => {
  assert.match(reports, /Intl\.NumberFormat/);
  assert.match(reports, /currency:\s*"NGN"/);
  assert.match(reports, /\/\s*100/);
});
