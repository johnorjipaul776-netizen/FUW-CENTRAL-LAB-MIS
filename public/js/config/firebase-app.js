// Shared Firebase app and Auth initialization for pages that do not need Firestore.
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import { getAuth, connectAuthEmulator } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";

const isLocalHost = ["localhost", "127.0.0.1"].includes(location.hostname);
const emulatorOptIn = new URLSearchParams(location.search).get("emulator") === "1";
if (isLocalHost && emulatorOptIn) {
  try { sessionStorage.setItem("fuw-clmis-emulator", "1"); }
  catch (error) { console.warn("[FUW-CLMIS] Could not persist emulator selection for this tab.", error); }
}

let rememberedEmulatorOptIn = false;
try { rememberedEmulatorOptIn = sessionStorage.getItem("fuw-clmis-emulator") === "1"; }
catch (error) { console.warn("[FUW-CLMIS] Could not read this tab's emulator selection.", error); }

export const useEmulators = isLocalHost && (emulatorOptIn || rememberedEmulatorOptIn);
export const isDevelopment = isLocalHost;
const firebaseConfig = {
  apiKey: "AIzaSyCFqCeGRcob8lwwARU9Y5RXad_SLO2liG4",
  authDomain: "fuw-central-lab-mis.firebaseapp.com",
  projectId: useEmulators ? "demo-fuw-clmis" : "fuw-central-lab-mis",
  storageBucket: "fuw-central-lab-mis.firebasestorage.app",
  messagingSenderId: "601092315455",
  appId: "1:601092315455:web:1758c7cc0221123ca25b8a"
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);

if (isDevelopment) console.debug("[FUW-CLMIS] Firebase project:", firebaseConfig.projectId);
if (useEmulators) {
  connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
  console.debug("[FUW-CLMIS] Firebase Auth emulator connected:", "127.0.0.1:9099");
} else if (isDevelopment) {
  console.info("[FUW-CLMIS] Using Firebase production services (add ?emulator=1 to use local emulators).");
}
