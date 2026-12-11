import { esc } from "../utils/dom.js";
import { icon } from "./icons.js";

export function toast(message, kind = "") {
  let box = document.querySelector(".toasts");
  if (!box) { box = document.createElement("div"); box.className = "toasts"; box.setAttribute("role", "status"); document.body.appendChild(box); }
  const t = document.createElement("div");
  t.className = "toast" + (kind ? ` toast--${kind}` : "");
  t.textContent = message;
  box.appendChild(t);
  setTimeout(() => t.remove(), 5000);
}

export function confirmDialog({ title, message, confirmLabel = "Confirm", danger = false }) {
  return new Promise(resolve => {
    const d = document.createElement("dialog");
    d.className = "dlg";
    d.innerHTML = `<h3>${esc(title)}</h3><p class="text-muted">${esc(message)}</p>
      <div class="row"><button class="btn btn--outline" data-v="0">Cancel</button>
      <button class="btn ${danger ? "btn--danger" : "btn--primary"}" data-v="1">${esc(confirmLabel)}</button></div>`;
    d.addEventListener("click", e => { const b = e.target.closest("[data-v]"); if (b) { d.close(b.dataset.v); } });
    d.addEventListener("close", () => { resolve(d.returnValue === "1"); d.remove(); });
    document.body.appendChild(d);
    d.showModal();
  });
}

export function alertBox(kind, title, text) {
  return `<div class="alert alert--${kind}" role="alert">${icon("circle-alert")}<div><strong>${esc(title)}</strong>${esc(text)}</div></div>`;
}
export function emptyState(title, text) {
  return `<div class="empty">${icon("inbox")}<h4>${esc(title)}</h4><p>${esc(text)}</p></div>`;
}
export function loadingState() { return `<div class="loading"><div class="spinner" role="status" aria-label="Loading"></div></div>`; }
export function badge(label, kind = "") { return `<span class="badge${kind ? " badge--" + kind : ""}">${esc(label)}</span>`; }
