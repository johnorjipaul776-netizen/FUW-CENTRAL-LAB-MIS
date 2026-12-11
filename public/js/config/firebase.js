// Central Firebase initialisation. Project: fuw-central-lab-mis
// No bundler is used, so the modular SDK is imported from Google's CDN at a pinned version.
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import { getAuth, connectAuthEmulator } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { getFirestore, connectFirestoreEmulator } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { getFunctions, connectFunctionsEmulator } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-functions.js";

const isLocalHost = ["localhost", "127.0.0.1"].includes(location.hostname);
const emulatorOptIn = new URLSearchParams(location.search).get("emulator") === "1";
if (isLocalHost && emulatorOptIn) {
  try { sessionStorage.setItem("fuw-clmis-emulator", "1"); }
  catch (error) { console.warn("[FUW-CLMIS] Could not persist emulator selection for this tab.", error); }
}
// Keep the explicit emulator choice across same-origin navigation, where the query string
// may be dropped by a redirect or ordinary link.
let rememberedEmulatorOptIn = false;
try { rememberedEmulatorOptIn = sessionStorage.getItem("fuw-clmis-emulator") === "1"; }
catch (error) { console.warn("[FUW-CLMIS] Could not read this tab's emulator selection.", error); }
export const useEmulators = isLocalHost && (emulatorOptIn || rememberedEmulatorOptIn);
export const isDevelopment = isLocalHost;

// Client configuration values (identifiers, not secrets). Security comes from Firestore Rules and Cloud Functions.
const firebaseConfig = {
  apiKey: "AIzaSyCFqCeGRcob8lwwARU9Y5RXad_SLO2liG4",
  authDomain: "fuw-central-lab-mis.firebaseapp.com",
  projectId: useEmulators ? "demo-fuw-clmis" : "fuw-central-lab-mis",
  storageBucket: "fuw-central-lab-mis.firebasestorage.app",
  messagingSenderId: "601092315455",
  appId: "1:601092315455:web:1758c7cc0221123ca25b8a"
};

// Must match the region used in functions/index.js.
export const FUNCTIONS_REGION = "europe-west1";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const functions = getFunctions(app, FUNCTIONS_REGION);

// Connect before exporting these instances to any code that can make Firebase calls.
if (isDevelopment) console.debug("[FUW-CLMIS] Firebase project:", firebaseConfig.projectId);
if (useEmulators) {
  connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
  connectFirestoreEmulator(db, "127.0.0.1", 8080);
  connectFunctionsEmulator(functions, "127.0.0.1", 5001);
  console.debug("[FUW-CLMIS] Firebase emulators connected:", {
    auth: "127.0.0.1:9099", firestore: "127.0.0.1:8080", functions: "127.0.0.1:5001"
  });
} else if (isDevelopment) {
  console.info("[FUW-CLMIS] Using Firebase production services (add ?emulator=1 to use local emulators).");
}
export { auth, db, functions };
export default app;
