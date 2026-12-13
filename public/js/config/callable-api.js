import { auth, useEmulators } from "./firebase-app.js";
import { getEmulatorCallable } from "./firebase.js";

function callableError(code, message, details) {
  const error = new Error(message);
  error.name = "FirebaseError";
  error.code = `functions/${code}`;
  if (details !== undefined) error.details = details;
  return error;
}

export function httpsCallable(_functions, name) {
  if (useEmulators) {
    return async data => {
      const callable = await getEmulatorCallable(name);
      return callable(data);
    };
  }

  return async data => {
    const user = auth.currentUser;
    if (!user) throw callableError("unauthenticated", "Sign in before performing this operation.");

    const token = await user.getIdToken();
    let response;
    try {
      response = await fetch(`/api/functions/${encodeURIComponent(name)}`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        credentials: "same-origin",
        cache: "no-store",
        body: JSON.stringify({ data })
      });
    } catch {
      throw callableError("unavailable", "The server could not be reached. Check your connection and try again.");
    }

    let result;
    try {
      result = await response.json();
    } catch {
      throw callableError("internal", "The server returned an invalid response.");
    }

    if (!response.ok || result.error) {
      const error = result.error || {};
      throw callableError(error.status || "internal", error.message || "The server could not complete the request.", error.details);
    }
    return { data: result.data };
  };
}
