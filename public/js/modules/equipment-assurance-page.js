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

page.content.innerHTML = `
  <section class="page-section">
    <p>Manage equipment assurance records using the existing authorized workflows.</p>
    <div id="assurance-workspace"></div>
  </section>
`;

let equipmentRecords = [];

async function refreshEquipment() {
  const snapshot = await getDocs(collection(db, "equipment"));
  equipmentRecords = snapshot.docs.map(item => ({
    ...item.data(),
    id: item.id
  }));
  return equipmentRecords;
}

await refreshEquipment();

await mountEquipmentAssurance(
  page.content.querySelector("#assurance-workspace"),
  {
    session,
    getEquipmentRecords: () => equipmentRecords,
    refreshEquipment
  }
);
