import { requireSession } from "../auth/session.js";
import { mountShell } from "../layouts/shell.js";
import { esc } from "../utils/dom.js";
import { collection, getDocs, query, where, orderBy } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { httpsCallable } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-functions.js";
import { db, functions } from "../config/firebase.js";

const session = await requireSession("billing");
const uid = session.uid || session.user?.uid;
const role = session.role || session.user?.role || "";
const managers = ["administrator", "director", "finance_officer"].includes(role);
const page = mountShell(session, { pageId: "billing", title: "Billing & Payments" });

page.content.innerHTML = `
  ${managers ? `
  <section class="page-section">
    <h2>Create invoice</h2>
    <form id="invoice-form" class="form-card">
      <label>Client type
        <select name="clientType" required>
          <option value="internal">Internal user</option>
          <option value="external">External client</option>
        </select>
      </label>
      <label>Internal client UID (required for internal invoices)
        <input name="clientUid" maxlength="128">
      </label>
      <label>Client name<input name="clientName" maxlength="160" required></label>
      <label>Client contact<input name="clientContact" maxlength="120"></label>
      <label>Service / item description<input name="description" maxlength="160" required></label>
      <label>Quantity<input name="quantity" type="number" min="1" max="100000" value="1" required></label>
      <label>Unit price (NGN)<input name="unitPrice" inputmode="decimal" placeholder="e.g. 2500.00" required></label>
      <label>Discount (NGN)<input name="discount" inputmode="decimal" value="0"></label>
      <button type="submit">Create invoice</button>
    </form>
  </section>` : ""}
  <section class="page-section">
    <h2>Invoice register</h2>
    <div id="invoice-list" aria-live="polite">Loading invoices…</div>
  </section>
  <div id="billing-feedback" aria-live="polite"></div>
`;

const list = page.content.querySelector("#invoice-list");
const feedback = page.content.querySelector("#billing-feedback");

const call = (action, data) => httpsCallable(functions, "manageBilling")({ action, ...data });

function message(text, error = false) {
  feedback.textContent = text;
  feedback.className = error ? "alert alert-error" : "alert alert-success";
}

function nairaToKobo(value, field) {
  const text = String(value ?? "").trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) {
    throw new Error(`${field} must be a valid NGN amount with up to two decimal places.`);
  }
  const parts = text.split(".");
  const result = Number(parts[0]) * 100 + Number((parts[1] || "").padEnd(2, "0"));
  if (!Number.isSafeInteger(result)) throw new Error(`${field} is too large.`);
  return result;
}

function money(kobo) {
  return `₦${(Number(kobo || 0) / 100).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

let invoices = [];

async function refresh() {
  list.textContent = "Loading invoices…";
  const base = collection(db, "invoices");
  const q = managers
    ? query(base, orderBy("createdAt", "desc"))
    : query(base, where("clientUid", "==", uid));

  const snapshot = await getDocs(q);
  invoices = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));

  if (!invoices.length) {
    list.textContent = "No invoices found.";
    return;
  }

  list.innerHTML = `<div class="table-responsive"><table>
    <thead><tr><th>Invoice</th><th>Client</th><th>Total</th><th>Paid</th><th>Balance</th><th>Status</th><th>Actions</th></tr></thead>
    <tbody>${invoices.map(item => `<tr>
      <td>${esc(item.invoiceRef || item.id)}</td>
      <td>${esc(item.clientName || "")}</td>
      <td>${money(item.totalKobo)}</td>
      <td>${money(item.paidKobo)}</td>
      <td>${money(item.balanceKobo)}</td>
      <td>${esc(item.status || "")}</td>
      <td>${managers && item.balanceKobo > 0 && item.status !== "void" ? `
        <button type="button" data-pay="${esc(item.id)}">Record payment</button>` : ""}
        ${managers && item.paidKobo === 0 && item.status !== "void" ? `
        <button type="button" data-void="${esc(item.id)}">Void</button>` : ""}
      </td>
    </tr>`).join("")}</tbody></table></div>`;

  list.querySelectorAll("[data-pay]").forEach(button => {
    button.addEventListener("click", () => recordPayment(button.dataset.pay));
  });
  list.querySelectorAll("[data-void]").forEach(button => {
    button.addEventListener("click", () => voidInvoice(button.dataset.void));
  });
}

async function recordPayment(id) {
  const invoice = invoices.find(item => item.id === id);
  if (!invoice) return;
  const amount = prompt(`Outstanding balance: ${money(invoice.balanceKobo)}\nPayment amount (NGN):`);
  if (amount === null) return;
  const method = prompt("Payment method: cash, bank_transfer, pos, or other", "bank_transfer");
  if (method === null) return;
  const reference = prompt("Payment reference (optional):", "") ?? "";

  try {
    await call("recordPayment", {
      invoiceId: id,
      amountKobo: nairaToKobo(amount, "Payment amount"),
      method,
      reference,
      expectedVersion: invoice.version
    });
    message("Payment recorded successfully.");
    await refresh();
  } catch (error) {
    message(error.message || "Unable to record payment.", true);
  }
}

async function voidInvoice(id) {
  const invoice = invoices.find(item => item.id === id);
  if (!invoice) return;
  const reason = prompt("Reason for voiding this invoice:");
  if (!reason) return;
  try {
    await call("voidInvoice", { invoiceId: id, reason, expectedVersion: invoice.version });
    message("Invoice voided.");
    await refresh();
  } catch (error) {
    message(error.message || "Unable to void invoice.", true);
  }
}

const form = page.content.querySelector("#invoice-form");
if (form) {
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const data = new FormData(form);
    try {
      const clientType = data.get("clientType");
      const clientUid = String(data.get("clientUid") || "").trim();
      if (clientType === "internal" && !clientUid) {
        throw new Error("Enter the internal user's UID.");
      }
      await call("createInvoice", {
        clientType,
        clientUid: clientType === "internal" ? clientUid : null,
        clientName: data.get("clientName"),
        clientContact: data.get("clientContact"),
        lineItems: [{
          description: data.get("description"),
          quantity: Number(data.get("quantity")),
          unitPriceKobo: nairaToKobo(data.get("unitPrice"), "Unit price")
        }],
        discountKobo: nairaToKobo(data.get("discount") || "0", "Discount")
      });
      form.reset();
      message("Invoice created successfully.");
      await refresh();
    } catch (error) {
      message(error.message || "Unable to create invoice.", true);
    }
  });
}

try {
  await refresh();
} catch (error) {
  list.textContent = error.message || "Unable to load invoices.";
}