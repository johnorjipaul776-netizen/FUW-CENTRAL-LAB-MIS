// Firestore initialization is separated from Firebase App/Auth for lightweight auth-only pages.
import { getFirestore, connectFirestoreEmulator } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { app, auth, isDevelopment, useEmulators } from "./firebase-app.js";

// Must match the region used in functions/index.js.
export const FUNCTIONS_REGION = "europe-west1";

const db = getFirestore(app);
export let functions = null;
let emulatorFunctionsPromise = null;

// Connect before exporting these instances to any code that can make Firebase calls.
if (useEmulators) {
  connectFirestoreEmulator(db, "127.0.0.1", 8080);
  console.debug("[FUW-CLMIS] Firestore emulator connected:", "127.0.0.1:8080");
}

export async function getEmulatorCallable(name) {
  if (!useEmulators) throw new Error("Firebase callable emulation is not enabled.");
  if (!emulatorFunctionsPromise) {
    emulatorFunctionsPromise = import("https://www.gstatic.com/firebasejs/10.14.1/firebase-functions.js")
      .then(sdk => {
        const client = sdk.getFunctions(app, FUNCTIONS_REGION);
        sdk.connectFunctionsEmulator(client, "127.0.0.1", 5001);
        functions = client;
        console.debug("[FUW-CLMIS] Functions emulator connected:", "127.0.0.1:5001");
        return { client, httpsCallable: sdk.httpsCallable };
      })
      .catch(error => {
        emulatorFunctionsPromise = null;
        throw error;
      });
  }
  const { client, httpsCallable } = await emulatorFunctionsPromise;
  return httpsCallable(client, name);
}

export { app, auth, db, isDevelopment, useEmulators };
export default app;
