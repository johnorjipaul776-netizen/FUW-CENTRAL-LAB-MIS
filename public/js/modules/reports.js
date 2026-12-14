import { requireSession } from "../auth/session.js";
import { mountShell } from "../layouts/shell.js";
import { esc } from "../utils/dom.js";
import { httpsCallable } from "../config/callable-api.js";
import { functions } from "../config/firebase.js";

const session = await requireSession("reports");
const page = mountShell(session, { pageId: "reports", title: "Laboratory Reports" });

page.innerHTML = `
  <section class="page-section report-section">
    <div class="section-heading">
      <div>
        <p class="report-eyebrow">REPORTING</p>
        <h1>Operational summary</h1>
        <p>Current laboratory activity and resource totals, based on your access role.</p>
      </div>
    </div>
    <div class="report-controls">
      <p>Generate a fresh summary from the latest records.</p>
      <button id="generate-report" class="btn btn--primary report-generate" type="button">Generate Report</button>
    </div>
    <div id="report-output" class="report-output" aria-live="polite" aria-atomic="true">
      <div class="report-empty"><span class="report-empty__mark" aria-hidden="true">↗</span><div><strong>Ready when you are</strong><p>Select Generate Report to retrieve the latest operational summary.</p></div></div>
    </div>
  </section>
`;

const output = page.querySelector("#report-output");
const button = page.querySelector("#generate-report");

function label(key) {
  return key.replace(/([A-Z])/g, " $1").replace(/^./, value => value.toUpperCase());
}

button.addEventListener("click", async () => {
  button.disabled = true;
  button.textContent = "Generating…";
  output.setAttribute("aria-busy", "true");
  output.innerHTML = `<div class="report-loading"><span class="spinner" aria-hidden="true"></span><span>Collecting the latest operational figures…</span></div>`;

  try {
    const result = await httpsCallable(functions, "getOperationalReport")({});
    const report = result.data || {};
    const entries = Object.entries(report).filter(([key]) => key !== "generatedAt" && key !== "generatedByRole");

    output.innerHTML = `
      <div class="report-result-head"><div><p class="report-eyebrow">REPORT READY</p><h2>Summary figures</h2></div><div class="report-meta"><span>Generated</span><strong>${esc(new Date(report.generatedAt).toLocaleString())}</strong><span>Access role</span><strong>${esc(String(report.generatedByRole || ""))}</strong></div></div>
      <div class="table-responsive"><table class="report-table">
        <thead><tr><th>Metric</th><th>Value</th></tr></thead>
        <tbody>${entries.map(([key, value]) => {
          const isMoney = key.endsWith("Kobo");
          const displayValue = isMoney
            ? new Intl.NumberFormat("en-NG", {
                style: "currency",
                currency: "NGN"
              }).format(Number(value || 0) / 100)
            : Number(value || 0).toLocaleString();

          return `<tr><td>${esc(label(key))}</td><td>${esc(displayValue)}</td></tr>`;
        }).join("")}</tbody>
      </table></div>
    `;
  } catch (error) {
    const stageLabels = {
      report_authorization_profile_read: "the account access profile",
      report_count_equipment: "equipment totals",
      report_count_samples: "sample totals",
      report_count_sample_tests: "assigned test totals",
      report_count_test_results: "test result totals",
      report_count_appointments: "appointment totals",
      report_count_safety_incidents: "safety incident totals",
      report_count_reagents: "reagent totals",
      report_count_reagent_stock_batches: "stock batch totals",
      report_count_invoices: "invoice totals",
      report_count_payments: "payment totals",
      report_invoice_totals: "invoice amount totals"
    };
    const failedStage = stageLabels[error.details?.stage];
    const message = failedStage
      ? `The report service could not retrieve ${failedStage}. Please try again. If the problem continues, ask an administrator to check the report service logs.`
      : error.message === "The server could not complete the request."
        ? "The report service could not retrieve the summary. Please try again. If the problem continues, ask an administrator to check the report service logs."
        : (error.message || "Unable to generate report. Please try again.");
    output.innerHTML = `<div class="report-error"><strong>Report could not be generated</strong><p>${esc(message)}</p></div>`;
  } finally {
    button.disabled = false;
    button.textContent = "Generate Report";
    output.removeAttribute("aria-busy");
  }
});
