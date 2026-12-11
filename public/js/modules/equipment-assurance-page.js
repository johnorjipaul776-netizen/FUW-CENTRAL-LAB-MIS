import { requireSession } from "../auth/session.js";
import { mountShell } from "../layouts/shell.js";
import { collection, getDocs } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { db } from "../config/firebase.js";
import { mountEquipmentAssurance } from "./equipment-assurance.js";

const pageId = document.body.dataset.assurancePage || "calibration";
const titles = {
  calibration: "Calibration Management",
  maintenance: "Equipment Maintenance"
};

const session = await requireSession("equipment");
const page = mountShell(session, {
  pageId,
  title: titles[pageId] || "Equipment Assurance"
});

page.innerHTML = `
  <section class="page-section">
    <p>Manage equipment assurance records using the existing authorized workflows.</p>
    <div id="assurance-load-error" aria-live="polite"></div>
    <button id="assurance-retry" class="btn btn--outline" type="button" hidden>Retry loading records</button>
    <div id="assurance-workspace"></div>
  </section>
`;

const loadError = page.querySelector("#assurance-load-error");
const retryButton = page.querySelector("#assurance-retry");
const workspace = page.querySelector("#assurance-workspace");
let equipmentRecords = [];

async function refreshEquipment() {
  const snapshot = await getDocs(collection(db, "equipment"));
  equipmentRecords = snapshot.docs.map(item => ({
    ...item.data(),
    id: item.id
  }));
  return equipmentRecords;
}

async function loadEquipmentAssurance() {
  loadError.textContent = "";
  loadError.className = "";
  retryButton.hidden = true;
  retryButton.disabled = true;
  workspace.textContent = "Loading equipment records…";

  try {
    await refreshEquipment();
    await mountEquipmentAssurance(workspace, {
      session,
      getEquipmentRecords: () => equipmentRecords,
      refreshEquipment
    });
  } catch (error) {
    workspace.textContent = "";
    loadError.className = "alert alert--danger";
    loadError.textContent = error?.message || "Unable to load equipment records. Check your access and connection, then retry.";
    retryButton.hidden = false;
  } finally {
    retryButton.disabled = false;
  }
}

retryButton.addEventListener("click", loadEquipmentAssurance);
await loadEquipmentAssurance();
