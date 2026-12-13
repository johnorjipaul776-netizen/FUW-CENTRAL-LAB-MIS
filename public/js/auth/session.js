// Centralized authentication state and protected-page checks.
// Authorization comes from Admin SDK / Cloud Functions claims; the client cannot write profiles.
import { auth, isDevelopment, useEmulators } from "../config/firebase-app.js";
import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { ROLES, canAccess } from "../config/roles.js";

let currentUser = null;
let initialized = false;
let resolveInitialState;
const initialState = new Promise(resolve => { resolveInitialState = resolve; });

function debug(...args) {
  if (isDevelopment) console.debug("[FUW-CLMIS auth]", ...args);
}

function logError(context, error) {
  if (isDevelopment) console.error(`[FUW-CLMIS auth] ${context}`, {
    code: error?.code || null, message: error?.message || String(error), stack: error?.stack || null
  });
}

// Exactly one listener owns auth state for this page and updates it across sign-in/out events.
onAuthStateChanged(auth, user => {
  currentUser = user;
  if (!initialized) {
    initialized = true;
    resolveInitialState();
  }
  debug("Auth state changed", { authenticated: !!user, uid: user?.uid || null });
}, error => {
  logError("Auth state listener failed", error);
  if (!initialized) {
    initialized = true;
    resolveInitialState();
  }
});

export async function waitForUser() {
  await initialState;
  return currentUser;
}

export async function readClaims(user, forceRefresh = false) {
  const result = await user.getIdTokenResult(forceRefresh);
  const claims = { role: result.claims.role || null, status: result.claims.status || null };
  debug("Custom claims loaded", { uid: user.uid, ...claims, forceRefresh });
  return claims;
}

function redirect(path, reason) {
  const target = new URL(path, location.origin);
  if (useEmulators) target.searchParams.set("emulator", "1");
  const destination = `${target.pathname}${target.search}${target.hash}`;
  debug("Redirecting", { path: destination, reason });
  location.replace(destination);
}

function stopAt(path, reason) {
  redirect(path, reason);
  return new Promise(() => {});
}

// Call at the top of every protected page. Resolves only after claims and the owner's
// Firestore profile have both been checked. Read failures never silently sign a user out.

export async function requireSession(pageId) {
  const user = await waitForUser();
  if (!user) {
    return stopAt("/login.html?next=" + encodeURIComponent(location.pathname), "no-session");
  }

  let claims;

  try {
    claims = await readClaims(user);
    if (!claims.role || !claims.status) {
      claims = await readClaims(user, true);
    }
  } catch (error) {
    logError("Could not read authentication claims", error);
    return stopAt("/restricted.html?reason=auth-check", "claims-read-failed");
  }

  if (claims.status === "suspended") {
    try {
      await signOut(auth);
    } catch (error) {
      logError("Could not sign out suspended account", error);
    }
    return stopAt("/restricted.html?reason=suspended", "suspended");
  }

  if (!ROLES[claims.role] || claims.status !== "active") {
    return stopAt("/pending.html?reason=claims", "missing-or-inactive-claims");
  }

  let profile;
  let profileId;

  try {
    const [{ db }, { doc, getDoc }] = await Promise.all([
      import("../config/firebase.js"),
      import("https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js")
    ]);
    const snapshot = await getDoc(doc(db, "users", user.uid));

    if (!snapshot.exists()) {
      return stopAt("/pending.html?reason=profile-missing", "profile-missing");
    }

    profile = snapshot.data();
    profileId = snapshot.id;
  } catch (error) {
    logError("Firestore profile lookup failed", error);
    return stopAt("/pending.html?reason=profile-error", "profile-lookup-failed");
  }

  if ((profile.uid || profileId) !== user.uid ||
      profile.role !== claims.role ||
      profile.status !== claims.status) {
    return stopAt("/restricted.html?reason=profile-mismatch", "profile-claims-mismatch");
  }

  if (!canAccess(claims.role, pageId)) {
    return stopAt("/restricted.html?reason=role", "role-cannot-access-page");
  }

  return {
    user,
    role: claims.role,
    roleLabel: ROLES[claims.role],
    status: claims.status,
    name: profile.displayName || user.displayName || user.email,
    email: profile.email || user.email
  };
}

export async function logout() {
  try {
    await signOut(auth);
    redirect("/login.html", "user-signed-out");
  } catch (error) {
    logError("Sign-out failed", error);
    throw error;
  }
}

export function friendlyAuthError(error) {
  switch (error?.code) {
    case "auth/invalid-credential": case "auth/wrong-password": case "auth/user-not-found": case "auth/invalid-email":
      return "Check your email address and password, then try again.";
    case "auth/too-many-requests": return "Too many failed attempts. Wait a few minutes or reset your password.";
    case "auth/user-disabled": return "This account has been disabled. Contact the system administrator.";
    case "auth/network-request-failed": return "Could not reach Firebase. Check that the selected Firebase services are available.";
    case "auth/requires-recent-login": return "Sign in again before changing your password.";
    case "auth/weak-password": return "Use a password of at least 8 characters.";
    default: return "The request could not be completed. Check the connection and try again.";
  }
}

