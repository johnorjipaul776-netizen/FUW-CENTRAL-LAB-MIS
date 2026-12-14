// Cloud Functions (2nd gen). Region must match FUNCTIONS_REGION in public/js/config/firebase.js.
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { setGlobalOptions } = require("firebase-functions/v2");
const { onDocumentCreated } = require("firebase-functions/v2/firestore");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");
const { isIP } = require("net");

function normalizeFirebasePrivateKey(value) {
  const diagnostic = "FIREBASE_PRIVATE_KEY must be a valid PEM private key.";
  if (typeof value !== "string") throw new Error(diagnostic);

  let privateKey = value
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\r\n?/g, "\n")
    .trim();
  if ((privateKey.startsWith('"') && privateKey.endsWith('"'))
    || (privateKey.startsWith("'") && privateKey.endsWith("'"))) {
    privateKey = privateKey.slice(1, -1)
      .replace(/\\r\\n/g, "\n")
      .replace(/\\n/g, "\n")
      .replace(/\r\n?/g, "\n")
      .trim();
  }
  if (!privateKey.startsWith("-----BEGIN PRIVATE KEY-----")
    || !privateKey.endsWith("-----END PRIVATE KEY-----")) {
    throw new Error(diagnostic);
  }
  return privateKey;
}

function configureVercelApplicationCredentials(projectId, clientEmail, privateKey) {
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) return;

  // ADC avoids passing the deprecated credentials option into GoogleAuth and Firestore.
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fuw-clmis-auth-"));
  const credentialPath = path.join(directory, "service-account.json");
  try {
    fs.writeFileSync(credentialPath, JSON.stringify({
      type: "service_account",
      project_id: projectId,
      client_email: clientEmail,
      private_key: privateKey
    }), { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw new Error("Vercel Google credentials could not be initialized securely.", { cause: error });
  }

  process.env.GOOGLE_APPLICATION_CREDENTIALS = credentialPath;
  process.on("exit", () => fs.rmSync(directory, { recursive: true, force: true }));
}

const isVercelRuntime = typeof process !== "undefined" && Boolean(process.env && process.env.VERCEL);
if (isVercelRuntime) {
  const { applicationDefault, getApps } = require("firebase-admin/app");
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY;
  if (projectId !== "fuw-central-lab-mis" || !clientEmail || !privateKey) {
    throw new Error("Vercel Firebase Admin credentials are missing or target the wrong project.");
  }
  if (!getApps().length) {
    const normalizedPrivateKey = normalizeFirebasePrivateKey(privateKey);
    configureVercelApplicationCredentials(projectId, clientEmail, normalizedPrivateKey);
    initializeApp({ credential: applicationDefault(), projectId });
  }
} else {
  initializeApp();
}
setGlobalOptions({ region: "europe-west1", maxInstances: 10 });

const db = getFirestore();
const auth = getAuth();
const ROLES = ["administrator","director","coordinator","senior_scientist","scientist","technician",
  "store_officer","finance_officer","safety_officer","researcher","student"];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UID_RE = /^[^/\\\u0000-\u001f\u007f]{1,128}$/;
const STATUSES = ["active", "suspended"];
const crypto = require("crypto");
const OPERATION_LEASE_MS = 10 * 60 * 1000;
const MAX_OPERATION_ATTEMPTS = 8;
const MAX_PASSWORD_SETUP_EMAIL_ATTEMPTS = 8;
const FIREBASE_WEB_API_KEY = typeof process !== "undefined" && process.env
  ? process.env.FIREBASE_WEB_API_KEY || ""
  : "";

async function requireAdmin(req) {
  const uid = req.auth && req.auth.uid;
  if (typeof uid !== "string" || !uid) throw new HttpsError("unauthenticated", "Sign in first.");

  // The live profile is authoritative. Token claims can be stale after a role/status change.
  let profile;
  try {
    const snap = await db.doc(`users/${uid}`).get();
    if (!snap.exists) throw new Error("profile missing");
    profile = snap.data();
  } catch (_) {
    throw new HttpsError("permission-denied", "Administrator access required.");
  }
  if (!profile || profile.role !== "administrator" || profile.status !== "active") {
    throw new HttpsError("permission-denied", "Administrator access required.");
  }
  return { uid, role: profile.role };
}

function requireEquipmentActorProfile(uid, profile, allowedRoles, message) {
  if (typeof uid !== "string" || !uid) throw new HttpsError("unauthenticated", "Sign in first.");
  if (!profile || !ROLES.includes(profile.role) || profile.status !== "active"
    || !allowedRoles.includes(profile.role)) {
    throw new HttpsError("permission-denied", message);
  }
  return { uid, role: profile.role };
}

async function requireEquipmentActorInTransaction(tx, req, allowedRoles, message) {
  const uid = req.auth && req.auth.uid;
  if (typeof uid !== "string" || !uid) throw new HttpsError("unauthenticated", "Sign in first.");
  const profileSnap = await tx.get(db.doc(`users/${uid}`));
  if (!profileSnap.exists) throw new HttpsError("permission-denied", message);
  return requireEquipmentActorProfile(uid, profileSnap.data(), allowedRoles, message);
}

function equipmentText(value, maxLength, name, required = false) {
  if (value === undefined || value === null) {
    if (required) throw new HttpsError("invalid-argument", `${name} is required.`);
    return "";
  }
  if (typeof value !== "string") throw new HttpsError("invalid-argument", `${name} must be text.`);
  const normalized = value.trim();
  if (required && !normalized) throw new HttpsError("invalid-argument", `${name} is required.`);
  if (normalized.length > maxLength) throw new HttpsError("invalid-argument", `${name} is too long.`);
  return normalized;
}

function equipmentOptionalId(value, name) {
  const id = equipmentText(value, 128, name);
  if (!id) return null;
  if (/[\/\\\u0000-\u001f\u007f]/.test(id)) {
    throw new HttpsError("invalid-argument", `${name} is invalid.`);
  }
  return id;
}

function equipmentSerial(value) {
  const serialNumber = equipmentText(value, 120, "Serial number");
  if (!serialNumber) return { serialNumber: null, normalizedSerialNumber: null };
  const normalizedSerialNumber = serialNumber.toUpperCase();
  // A serial is used as a claim document ID. Reject path separators, controls,
  // and reserved Firestore document IDs while allowing ordinary serial punctuation.
  if (/[\/\\\u0000-\u001f\u007f]/.test(normalizedSerialNumber)
    || normalizedSerialNumber === "." || normalizedSerialNumber === ".."
    || /^__.*__$/.test(normalizedSerialNumber)) {
    throw new HttpsError("invalid-argument", "Serial number contains unsupported characters.");
  }
  return { serialNumber, normalizedSerialNumber };
}

function equipmentAcquiredAt(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 40 || !Number.isFinite(Date.parse(value))) {
    throw new HttpsError("invalid-argument", "Acquisition date must be a valid date string.");
  }
  return Timestamp.fromMillis(Date.parse(value));
}

const EQUIPMENT_REGISTRATION_FIELDS = new Set([
  "assetCode", "name", "description", "categoryId", "locationId",
  "manufacturer", "model", "serialNumber", "acquiredAt"
]);

function equipmentRegistrationData(data) {
  const unknownField = Object.keys(data).find(key => !EQUIPMENT_REGISTRATION_FIELDS.has(key));
  if (unknownField) throw new HttpsError("invalid-argument", `Unsupported equipment field: ${unknownField}.`);

  const assetCode = equipmentText(data.assetCode, 40, "Asset code", true);
  const normalizedAssetCode = assetCode.toUpperCase();
  if (!/^[A-Z0-9]+(?:-[A-Z0-9]+)*$/.test(normalizedAssetCode)) {
    throw new HttpsError("invalid-argument", "Asset code may contain only letters, numbers, and hyphens.");
  }
  const name = equipmentText(data.name, 120, "Equipment name", true);
  const description = equipmentText(data.description, 2000, "Description") || null;
  const categoryId = equipmentOptionalId(data.categoryId, "Category ID");
  const locationId = equipmentOptionalId(data.locationId, "Location ID");
  const manufacturer = equipmentText(data.manufacturer, 120, "Manufacturer") || null;
  const model = equipmentText(data.model, 120, "Model") || null;
  const serial = equipmentSerial(data.serialNumber);
  const acquiredAt = equipmentAcquiredAt(data.acquiredAt);

  return {
    assetCode,
    normalizedAssetCode,
    name,
    description,
    categoryId,
    locationId,
    manufacturer,
    model,
    ...serial,
    acquiredAt
  };
}

const EQUIPMENT_CATALOG_MANAGER_ROLES = ["administrator", "director", "coordinator"];
const EQUIPMENT_CATEGORY_FIELDS = new Set(["name", "description"]);
const LAB_LOCATION_FIELDS = new Set(["name", "building", "room", "description"]);

function rejectUnknownFields(data, allowed) {
  const unknown = Object.keys(data).find(key => !allowed.has(key));
  if (unknown) throw new HttpsError("invalid-argument", `Unsupported field: ${unknown}.`);
}

async function normalizedCatalogName(value) {
  const validated = equipmentText(value, 120, "Name", true);
  const prepared = validated.normalize("NFKC").trim().replace(/\s+/gu, " ");
  // The package is ESM-only; dynamic import keeps this Functions module CommonJS.
  const { caseFold } = await import("unicode-case-folding");
  const normalized = caseFold(prepared).normalize("NFKC");
  if (!normalized || normalized.length > 120) {
    throw new HttpsError("invalid-argument", "Normalized name is empty or too long.");
  }
  return normalized;
}

function catalogNameClaimId(normalizedName) {
  return crypto.createHash("sha256").update(normalizedName, "utf8").digest("hex");
}

function catalogVersion(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new HttpsError("invalid-argument", "Expected version must be a positive safe integer.");
  }
  return value;
}

function nextCatalogVersion(version, label) {
  const next = version + 1;
  if (!Number.isSafeInteger(next)) {
    throw new HttpsError("failed-precondition", `${label} version limit reached; manual review is required.`);
  }
  return next;
}

function catalogDescription(data) {
  return equipmentText(data, 1000, "Description") || null;
}

function catalogError(error, label) {
  if (error instanceof HttpsError) throw error;
  if (error?.code === "already-exists" || error?.code === 6) {
    throw new HttpsError("already-exists", "That normalized name is already in use.");
  }
  throw new HttpsError("internal", `${label} could not be saved.`);
}

async function createEquipmentCatalogRecord(req, kind) {
  const isLocation = kind === "location";
  const fields = isLocation ? LAB_LOCATION_FIELDS : EQUIPMENT_CATEGORY_FIELDS;
  const label = isLocation ? "Laboratory location" : "Equipment category";
  const collectionName = isLocation ? "labLocations" : "equipmentCategories";
  const claimCollectionName = isLocation ? "labLocationNameClaims" : "equipmentCategoryNameClaims";
  const data = requestData(req);
  rejectUnknownFields(data, fields);
  if (!Object.prototype.hasOwnProperty.call(data, "name")
    || (isLocation && (!Object.prototype.hasOwnProperty.call(data, "building")
      || !Object.prototype.hasOwnProperty.call(data, "room")))) {
    throw new HttpsError("invalid-argument", `${label} required fields are missing.`);
  }
  const name = equipmentText(data.name, 120, "Name", true);
  const normalizedName = await normalizedCatalogName(name);
  const description = catalogDescription(data.description);
  const building = isLocation ? equipmentText(data.building, 120, "Building", true) : null;
  const room = isLocation ? equipmentText(data.room, 80, "Room", true) : null;
  const recordRef = db.collection(collectionName).doc();
  const claimRef = db.collection(claimCollectionName).doc(catalogNameClaimId(normalizedName));
  const auditRef = db.collection("auditLogs").doc();
  const authMessage = `Active administrator, director, or coordinator access is required to manage ${label.toLowerCase()}s.`;

  try {
    await db.runTransaction(async tx => {
      const currentActor = await requireEquipmentActorInTransaction(tx, req, EQUIPMENT_CATALOG_MANAGER_ROLES, authMessage);
      const claimSnap = await tx.get(claimRef);
      if (claimSnap.exists) throw new HttpsError("already-exists", "That normalized name is already in use.");
      const now = FieldValue.serverTimestamp();
      const record = {
        name, normalizedName, description,
        ...(isLocation ? { building, room } : {}),
        status: "active", createdBy: currentActor.uid, updatedBy: currentActor.uid,
        createdAt: now, updatedAt: now, version: 1
      };
      tx.create(claimRef, { recordId: recordRef.id, normalizedName,
        createdBy: currentActor.uid, createdAt: now });
      tx.create(recordRef, record);
      tx.create(auditRef, auditRecord(req, `equipment.${isLocation ? "location" : "category"}.create`,
        collectionName, recordRef.id, { newValue: { name, normalizedName, description,
          ...(isLocation ? { building, room } : {}), status: "active", version: 1 } }, currentActor.role));
    });
    return { [isLocation ? "locationId" : "categoryId"]: recordRef.id, version: 1, status: "active" };
  } catch (error) {
    catalogError(error, label);
  }
}

async function updateEquipmentCatalogRecord(req, kind) {
  const isLocation = kind === "location";
  const fields = isLocation ? LAB_LOCATION_FIELDS : EQUIPMENT_CATEGORY_FIELDS;
  const label = isLocation ? "Laboratory location" : "Equipment category";
  const collectionName = isLocation ? "labLocations" : "equipmentCategories";
  const claimCollectionName = isLocation ? "labLocationNameClaims" : "equipmentCategoryNameClaims";
  const idField = isLocation ? "locationId" : "categoryId";
  const data = requestData(req);
  rejectUnknownFields(data, new Set([...fields, idField, "expectedVersion"]));
  for (const field of [idField, "name", "expectedVersion", ...(isLocation ? ["building", "room"] : [])]) {
    if (!Object.prototype.hasOwnProperty.call(data, field)) throw new HttpsError("invalid-argument", `${field} is required.`);
  }
  const id = equipmentOptionalId(data[idField], `${label} ID`);
  if (!id) throw new HttpsError("invalid-argument", `${label} ID is required.`);
  const expectedVersion = catalogVersion(data.expectedVersion);
  const name = equipmentText(data.name, 120, "Name", true);
  const normalizedName = await normalizedCatalogName(name);
  const descriptionProvided = Object.prototype.hasOwnProperty.call(data, "description");
  const description = descriptionProvided ? catalogDescription(data.description) : undefined;
  const building = isLocation ? equipmentText(data.building, 120, "Building", true) : undefined;
  const room = isLocation ? equipmentText(data.room, 80, "Room", true) : undefined;
  const recordRef = db.collection(collectionName).doc(id);
  const newClaimRef = db.collection(claimCollectionName).doc(catalogNameClaimId(normalizedName));
  const auditRef = db.collection("auditLogs").doc();
  const authMessage = `Active administrator, director, or coordinator access is required to manage ${label.toLowerCase()}s.`;

  try {
    const result = await db.runTransaction(async tx => {
      const actor = await requireEquipmentActorInTransaction(tx, req, EQUIPMENT_CATALOG_MANAGER_ROLES, authMessage);
      const recordSnap = await tx.get(recordRef);
      if (!recordSnap.exists) throw new HttpsError("not-found", `${label} not found.`);
      const existing = recordSnap.data();
      if (!Number.isSafeInteger(existing.version) || existing.version < 1) {
        throw new HttpsError("failed-precondition", `${label} has an invalid version and requires repair.`);
      }
      if (existing.version !== expectedVersion) throw new HttpsError("failed-precondition", `${label} changed; reload it before updating.`);
      if (typeof existing.normalizedName !== "string" || !existing.normalizedName) {
        throw new HttpsError("failed-precondition", `${label} has an invalid normalized name and requires repair.`);
      }
      const oldClaimRef = db.collection(claimCollectionName).doc(catalogNameClaimId(existing.normalizedName));
      const renaming = normalizedName !== existing.normalizedName;
      const claimSnaps = await Promise.all(renaming
        ? [tx.get(oldClaimRef), tx.get(newClaimRef)]
        : [tx.get(oldClaimRef)]);
      if (!claimSnaps[0].exists || claimSnaps[0].data().recordId !== recordRef.id) {
        throw new HttpsError("failed-precondition", `${label} name claim is inconsistent and requires repair.`);
      }
      if (renaming && claimSnaps[1].exists) throw new HttpsError("already-exists", "That normalized name is already in use.");

      const version = nextCatalogVersion(existing.version, label);
      const patch = { name, normalizedName, ...(descriptionProvided ? { description } : {}),
        ...(isLocation ? { building, room } : {}), updatedBy: actor.uid,
        updatedAt: FieldValue.serverTimestamp(), version };
      const oldValue = { name: existing.name, normalizedName: existing.normalizedName,
        ...(descriptionProvided ? { description: existing.description ?? null } : {}),
        ...(isLocation ? { building: existing.building, room: existing.room } : {}) };
      const newValue = { name, normalizedName, ...(descriptionProvided ? { description } : {}),
        ...(isLocation ? { building, room } : {}), version };
      if (renaming) {
        tx.delete(oldClaimRef);
        tx.create(newClaimRef, { recordId: recordRef.id, normalizedName,
          createdBy: actor.uid, createdAt: FieldValue.serverTimestamp() });
      }
      tx.update(recordRef, patch);
      tx.create(auditRef, auditRecord(req, `equipment.${isLocation ? "location" : "category"}.update`,
        collectionName, recordRef.id, { oldValue, newValue }, actor.role));
      return { version, status: existing.status };
    });
    return { [idField]: recordRef.id, ...result };
  } catch (error) {
    catalogError(error, label);
  }
}

async function setEquipmentCatalogStatus(req, kind) {
  const isLocation = kind === "location";
  const label = isLocation ? "Laboratory location" : "Equipment category";
  const collectionName = isLocation ? "labLocations" : "equipmentCategories";
  const idField = isLocation ? "locationId" : "categoryId";
  const data = requestData(req);
  rejectUnknownFields(data, new Set([idField, "status", "expectedVersion"]));
  for (const field of [idField, "status", "expectedVersion"]) {
    if (!Object.prototype.hasOwnProperty.call(data, field)) throw new HttpsError("invalid-argument", `${field} is required.`);
  }
  const id = equipmentOptionalId(data[idField], `${label} ID`);
  if (!id) throw new HttpsError("invalid-argument", `${label} ID is required.`);
  if (data.status !== "active" && data.status !== "inactive") throw new HttpsError("invalid-argument", "Status must be active or inactive.");
  const expectedVersion = catalogVersion(data.expectedVersion);
  const recordRef = db.collection(collectionName).doc(id);
  const auditRef = db.collection("auditLogs").doc();
  const authMessage = `Active administrator, director, or coordinator access is required to manage ${label.toLowerCase()}s.`;
  try {
    const result = await db.runTransaction(async tx => {
      const actor = await requireEquipmentActorInTransaction(tx, req, EQUIPMENT_CATALOG_MANAGER_ROLES, authMessage);
      const recordSnap = await tx.get(recordRef);
      if (!recordSnap.exists) throw new HttpsError("not-found", `${label} not found.`);
      const existing = recordSnap.data();
      if (!Number.isSafeInteger(existing.version) || existing.version < 1) throw new HttpsError("failed-precondition", `${label} has an invalid version and requires repair.`);
      if (existing.version !== expectedVersion) throw new HttpsError("failed-precondition", `${label} changed; reload it before updating.`);
      if (existing.status !== "active" && existing.status !== "inactive") throw new HttpsError("failed-precondition", `${label} has an invalid status and requires repair.`);
      if (existing.status === data.status) return { unchanged: true, status: existing.status, version: existing.version };
      const version = nextCatalogVersion(existing.version, label);
      tx.update(recordRef, { status: data.status, updatedBy: actor.uid,
        updatedAt: FieldValue.serverTimestamp(), version });
      tx.create(auditRef, auditRecord(req, `equipment.${isLocation ? "location" : "category"}.status`,
        collectionName, recordRef.id, { oldValue: existing.status, newValue: data.status, version }, actor.role));
      return { unchanged: false, status: data.status, version };
    });
    return { [idField]: recordRef.id, ...result };
  } catch (error) {
    catalogError(error, label);
  }
}

exports.createEquipmentCategory = onCall(req => createEquipmentCatalogRecord(req, "category"));
exports.updateEquipmentCategory = onCall(req => updateEquipmentCatalogRecord(req, "category"));
exports.setEquipmentCategoryStatus = onCall(req => setEquipmentCatalogStatus(req, "category"));
exports.createLabLocation = onCall(req => createEquipmentCatalogRecord(req, "location"));
exports.updateLabLocation = onCall(req => updateEquipmentCatalogRecord(req, "location"));
exports.setLabLocationStatus = onCall(req => setEquipmentCatalogStatus(req, "location"));

exports.registerEquipment = onCall(async req => {
  const data = equipmentRegistrationData(requestData(req));
  const equipmentRef = db.collection("equipment").doc();
  const codeClaimRef = db.collection("equipmentCodeClaims").doc(data.normalizedAssetCode);
  const serialClaimRef = data.normalizedSerialNumber
    ? db.collection("equipmentSerialClaims").doc(data.normalizedSerialNumber)
    : null;
  const auditRef = db.collection("auditLogs").doc();

  try {
    await db.runTransaction(async tx => {
      const transactionActor = await requireEquipmentActorInTransaction(tx, req,
        ["administrator", "director", "coordinator", "store_officer"],
        "Equipment registration access required.");
      const refs = [codeClaimRef];
      if (serialClaimRef) refs.push(serialClaimRef);
      const categoryRef = data.categoryId ? db.doc(`equipmentCategories/${data.categoryId}`) : null;
      const locationRef = data.locationId ? db.doc(`labLocations/${data.locationId}`) : null;
      if (categoryRef) refs.push(categoryRef);
      if (locationRef) refs.push(locationRef);
      const claimSnaps = await Promise.all(refs.map(ref => tx.get(ref)));
      if (claimSnaps[0].exists) {
        throw new HttpsError("already-exists", "An equipment asset code is already registered.");
      }
      if (serialClaimRef && claimSnaps[1].exists) {
        throw new HttpsError("already-exists", "That equipment serial number is already registered.");
      }
      let nextRead = serialClaimRef ? 2 : 1;
      if (categoryRef) {
        const categorySnap = claimSnaps[nextRead++];
        if (!categorySnap.exists) throw new HttpsError("failed-precondition", "The selected equipment category does not exist.");
        if (categorySnap.data().status !== "active") throw new HttpsError("failed-precondition", "The selected equipment category is inactive.");
      }
      if (locationRef) {
        const locationSnap = claimSnaps[nextRead];
        if (!locationSnap.exists) throw new HttpsError("failed-precondition", "The selected laboratory location does not exist.");
        if (locationSnap.data().status !== "active") throw new HttpsError("failed-precondition", "The selected laboratory location is inactive.");
      }

      const now = FieldValue.serverTimestamp();
      const equipment = {
        ...data,
        lifecycleStatus: "commissioning",
        operationalStatus: "operational",
        createdBy: transactionActor.uid,
        updatedBy: transactionActor.uid,
        createdAt: now,
        updatedAt: now,
        version: 1
      };
      tx.create(codeClaimRef, {
        equipmentId: equipmentRef.id,
        assetCode: data.assetCode,
        normalizedAssetCode: data.normalizedAssetCode,
        createdBy: transactionActor.uid,
        createdAt: now
      });
      if (serialClaimRef) {
        tx.create(serialClaimRef, {
          equipmentId: equipmentRef.id,
          normalizedSerialNumber: data.normalizedSerialNumber,
          createdBy: transactionActor.uid,
          createdAt: now
        });
      }
      tx.create(equipmentRef, equipment);
      tx.create(auditRef, auditRecord(req, "equipment.register", "equipment", equipmentRef.id, {
        assetCode: data.assetCode,
        categoryId: data.categoryId,
        locationId: data.locationId,
        lifecycleStatus: equipment.lifecycleStatus,
        operationalStatus: equipment.operationalStatus
      }, transactionActor.role));
    });
  } catch (error) {
    if (error instanceof HttpsError) throw error;
    if (error?.code === "already-exists" || error?.code === 6) {
      throw new HttpsError("already-exists", "An equipment asset code or serial number is already registered.");
    }
    throw new HttpsError("internal", "Equipment registration could not be completed.");
  }

  return {
    equipmentId: equipmentRef.id,
    assetCode: data.assetCode,
    normalizedAssetCode: data.normalizedAssetCode,
    lifecycleStatus: "commissioning",
    operationalStatus: "operational",
    version: 1
  };
});
const SAMPLE_SUBMITTER_ROLES = [
  "administrator", "director", "coordinator", "senior_scientist",
  "scientist", "technician", "researcher", "student"
];
const SAMPLE_REVIEW_ROLES = [
  "administrator", "director", "coordinator", "senior_scientist", "scientist"
];
const SAMPLE_RECEIPT_ROLES = [
  "administrator", "director", "coordinator", "senior_scientist",
  "scientist", "technician"
];

function sampleRegistrationData(req) {
  const data = requestData(req);
  rejectFields(data, new Set([
    "sampleType", "sampleName", "source", "collectionDate", "description", "notes"
  ]));

  const sampleType = equipmentText(data.sampleType, 100, "Sample type", true);
  const sampleName = equipmentText(data.sampleName, 120, "Sample name");
  const source = equipmentText(data.source, 160, "Sample source", true);
  const collectionDate = equipmentText(data.collectionDate, 10, "Collection date");
  const description = equipmentText(data.description, 1000, "Description");
  const notes = equipmentText(data.notes, 1000, "Notes");

  if (collectionDate && (!/^\d{4}-\d{2}-\d{2}$/.test(collectionDate)
    || Number.isNaN(Date.parse(`${collectionDate}T00:00:00.000Z`))
    || new Date(`${collectionDate}T00:00:00.000Z`).toISOString().slice(0, 10) !== collectionDate)) {
    throw new HttpsError("invalid-argument", "Collection date must be a valid YYYY-MM-DD date.");
  }

  return { sampleType, sampleName: sampleName || null, source,
    collectionDate: collectionDate || null, description: description || null,
    notes: notes || null };
}

function sampleExpectedVersion(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new HttpsError("invalid-argument", "A valid expectedVersion is required.");
  }
  return value;
}

function sampleStatusEvent(sample, sampleId, fromStatus, toStatus, action, actor, note) {
  return {
    sampleId,
    submittedByUid: sample.submittedByUid,
    sampleRef: sample.sampleRef,
    fromStatus: fromStatus || null,
    toStatus,
    action,
    actorUid: actor.uid,
    actorRole: actor.role,
    note: note || null,
    createdAt: FieldValue.serverTimestamp()
  };
}

exports.registerSample = onCall(async req => {
  const data = sampleRegistrationData(req);
  const sampleRef = db.collection("samples").doc();
  const eventRef = db.collection("sampleEvents").doc();
  const auditRef = db.collection("auditLogs").doc();

  await db.runTransaction(async tx => {
    const actor = await requireEquipmentActorInTransaction(
      tx, req, SAMPLE_SUBMITTER_ROLES, "Sample registration access required."
    );

    const now = FieldValue.serverTimestamp();
    const sample = {
      ...data,
      sampleRef: `FUW-SMP-${sampleRef.id.toUpperCase()}`,
      submittedByUid: actor.uid,
      submittedByRole: actor.role,
      status: "pending_review",
      reviewNote: null,
      reviewedByUid: null,
      reviewedAt: null,
      sampleCondition: null,
      receiptNote: null,
      receivedByUid: null,
      receivedAt: null,
      createdAt: now,
      updatedAt: now,
      version: 1
    };

    tx.create(sampleRef, sample);
    tx.create(eventRef, sampleStatusEvent(
      sample, sampleRef.id, null, "pending_review", "sample.register", actor, null
    ));
    tx.create(auditRef, auditRecord(req, "sample.register", "sample", sampleRef.id, {
      sampleRef: sample.sampleRef,
      sampleType: sample.sampleType,
      status: sample.status
    }, actor.role));
  });

  return {
    sampleId: sampleRef.id,
    sampleRef: `FUW-SMP-${sampleRef.id.toUpperCase()}`,
    status: "pending_review",
    version: 1
  };
});

exports.reviewSample = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["sampleId", "decision", "reviewNote", "expectedVersion"]));

  const sampleId = equipmentOptionalId(data.sampleId, "Sample ID");
  if (!sampleId) throw new HttpsError("invalid-argument", "Sample ID is required.");

  const decision = equipmentText(data.decision, 20, "Decision", true);
  if (!["accept", "reject"].includes(decision)) {
    throw new HttpsError("invalid-argument", "Decision must be accept or reject.");
  }

  const reviewNote = equipmentText(data.reviewNote, 1000, "Review note");
  const expectedVersion = sampleExpectedVersion(data.expectedVersion);
  const sampleRef = db.doc(`samples/${sampleId}`);
  const eventRef = db.collection("sampleEvents").doc();
  const auditRef = db.collection("auditLogs").doc();

  await db.runTransaction(async tx => {
    const actor = await requireEquipmentActorInTransaction(
      tx, req, SAMPLE_REVIEW_ROLES, "Sample review access required."
    );
    const snap = await tx.get(sampleRef);
    if (!snap.exists) throw new HttpsError("not-found", "Sample not found.");

    const current = snap.data();
    if (current.submittedByUid === actor.uid) {
      throw new HttpsError("permission-denied", "You cannot review your own sample submission.");
    }
    if (current.status !== "pending_review") {
      throw new HttpsError("failed-precondition", "Only pending samples can be reviewed.");
    }
    if (current.version !== expectedVersion) {
      throw new HttpsError("failed-precondition", "The sample has changed. Refresh and try again.");
    }
    if (current.version >= Number.MAX_SAFE_INTEGER) {
      throw new HttpsError("failed-precondition", "Sample version limit reached.");
    }

    const nextStatus = decision === "accept" ? "awaiting_receipt" : "rejected";
    const now = FieldValue.serverTimestamp();

    tx.update(sampleRef, {
      status: nextStatus,
      reviewNote: reviewNote || null,
      reviewedByUid: actor.uid,
      reviewedByRole: actor.role,
      reviewedAt: now,
      updatedAt: now,
      version: current.version + 1
    });
    tx.create(eventRef, sampleStatusEvent(
      current, sampleId, current.status, nextStatus, `sample.${decision}`, actor, reviewNote
    ));
    tx.create(auditRef, auditRecord(req, `sample.${decision}`, "sample", sampleId, {
      sampleRef: current.sampleRef,
      fromStatus: current.status,
      toStatus: nextStatus,
      version: current.version + 1
    }, actor.role));
  });

  return {
    sampleId,
    status: decision === "accept" ? "awaiting_receipt" : "rejected",
    version: expectedVersion + 1
  };
});

exports.receiveSample = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["sampleId", "sampleCondition", "receiptNote", "expectedVersion"]));

  const sampleId = equipmentOptionalId(data.sampleId, "Sample ID");
  if (!sampleId) throw new HttpsError("invalid-argument", "Sample ID is required.");

  const sampleCondition = equipmentText(data.sampleCondition, 40, "Sample condition", true);
  if (!["acceptable", "damaged", "leaking", "insufficient", "other"].includes(sampleCondition.toLowerCase())) {
    throw new HttpsError("invalid-argument", "Select a valid sample condition.");
  }

  const receiptNote = equipmentText(data.receiptNote, 1000, "Receipt note");
  const expectedVersion = sampleExpectedVersion(data.expectedVersion);
  const sampleRef = db.doc(`samples/${sampleId}`);
  const eventRef = db.collection("sampleEvents").doc();
  const auditRef = db.collection("auditLogs").doc();

  await db.runTransaction(async tx => {
    const actor = await requireEquipmentActorInTransaction(
      tx, req, SAMPLE_RECEIPT_ROLES, "Sample receipt access required."
    );
    const snap = await tx.get(sampleRef);
    if (!snap.exists) throw new HttpsError("not-found", "Sample not found.");

    const current = snap.data();
    if (current.status !== "awaiting_receipt") {
      throw new HttpsError("failed-precondition", "Only accepted samples awaiting receipt can be received.");
    }
    if (current.version !== expectedVersion) {
      throw new HttpsError("failed-precondition", "The sample has changed. Refresh and try again.");
    }
    if (current.version >= Number.MAX_SAFE_INTEGER) {
      throw new HttpsError("failed-precondition", "Sample version limit reached.");
    }

    const now = FieldValue.serverTimestamp();
    tx.update(sampleRef, {
      status: "received",
      sampleCondition: sampleCondition.toLowerCase(),
      receiptNote: receiptNote || null,
      receivedByUid: actor.uid,
      receivedByRole: actor.role,
      receivedAt: now,
      updatedAt: now,
      version: current.version + 1
    });
    tx.create(eventRef, sampleStatusEvent(
      current, sampleId, current.status, "received", "sample.receive", actor, receiptNote
    ));
    tx.create(auditRef, auditRecord(req, "sample.receive", "sample", sampleId, {
      sampleRef: current.sampleRef,
      fromStatus: current.status,
      toStatus: "received",
      sampleCondition: sampleCondition.toLowerCase(),
      version: current.version + 1
    }, actor.role));
  });

  return { sampleId, status: "received", version: expectedVersion + 1 };
});

// TEST MANAGEMENT AND RESULTS WORKFLOWS

const LAB_TEST_MANAGER_ROLES = [
  "administrator", "director", "coordinator",
  "senior_scientist", "scientist"
];

const LAB_TEST_ASSIGNER_ROLES = [
  ...LAB_TEST_MANAGER_ROLES, "technician"
];

const LAB_RESULT_REVIEWER_ROLES = [
  ...LAB_TEST_MANAGER_ROLES
];

function labWorkflowData(req, allowed) {
  const data = requestData(req);
  rejectFields(data, new Set(allowed));
  return data;
}

function labWorkflowId(value, name) {
  if (typeof value !== "string" || !value.trim()
      || value.length > 128 || /[\/\\\u0000-\u001f]/.test(value)) {
    throw new HttpsError("invalid-argument", `${name} is invalid.`);
  }
  return value.trim();
}

function labWorkflowVersion(value, name = "expectedVersion") {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new HttpsError("invalid-argument", `${name} must be a positive integer.`);
  }
  return value;
}

function labWorkflowText(value, name, max = 500, required = true) {
  if (typeof value !== "string") {
    if (!required && (value === null || value === undefined || value === "")) return null;
    throw new HttpsError("invalid-argument", `${name} is required.`);
  }
  const result = value.trim();
  if ((!result && required) || result.length > max) {
    throw new HttpsError("invalid-argument", `${name} is invalid.`);
  }
  return result || null;
}

function labTestPayload(data, creating) {
  const testCode = labWorkflowText(data.testCode, "Test code", 30);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(testCode)) {
    throw new HttpsError("invalid-argument", "Test code contains unsupported characters.");
  }

  return {
    testCode: testCode.toUpperCase(),
    name: labWorkflowText(data.name, "Test name", 120),
    category: labWorkflowText(data.category, "Category", 80),
    method: labWorkflowText(data.method, "Method", 300, false),
    unit: labWorkflowText(data.unit, "Unit", 40, false),
    referenceRange: labWorkflowText(data.referenceRange, "Reference range", 120, false),
    description: labWorkflowText(data.description, "Description", 1000, false)
  };
}

exports.createLabTest = onCall(async (req) => {
  const data = labWorkflowData(req, [
    "testCode", "name", "category", "method",
    "unit", "referenceRange", "description"
  ]);
  const payload = labTestPayload(data, true);
  const testId = payload.testCode.toLowerCase();
  const ref = db.collection("labTests").doc(testId);

  await db.runTransaction(async (tx) => {
    const actor = await requireEquipmentActorInTransaction(
      tx, req, LAB_TEST_MANAGER_ROLES,
      "You are not authorised to manage the test catalogue."
    );
    const existing = await tx.get(ref);
    if (existing.exists) {
      throw new HttpsError("already-exists", "A test with this code already exists.");
    }

    const now = Timestamp.now();
    tx.create(ref, {
      ...payload,
      status: "active",
      version: 1,
      createdByUid: req.auth.uid,
      createdAt: now,
      updatedAt: now
    });
    tx.create(db.collection("auditLogs").doc(), auditRecord(
      req, "lab_test_created", "labTest", testId,
      { testCode: payload.testCode }, actor?.role || null
    ));
  });

  return { success: true, testId };
});

exports.updateLabTest = onCall(async (req) => {
  const data = labWorkflowData(req, [
    "testId", "name", "category", "method",
    "unit", "referenceRange", "description", "expectedVersion"
  ]);
  const testId = labWorkflowId(data.testId, "testId");
  const expectedVersion = labWorkflowVersion(data.expectedVersion);
  const updates = {};

  for (const [key, label, max] of [
    ["name", "Test name", 120],
    ["category", "Category", 80],
    ["method", "Method", 300],
    ["unit", "Unit", 40],
    ["referenceRange", "Reference range", 120],
    ["description", "Description", 1000]
  ]) {
    if (Object.prototype.hasOwnProperty.call(data, key)) {
      updates[key] = labWorkflowText(data[key], label, max, false);
    }
  }
  if (!Object.keys(updates).length) {
    throw new HttpsError("invalid-argument", "At least one test field must be supplied.");
  }

  const ref = db.collection("labTests").doc(testId);
  await db.runTransaction(async (tx) => {
    const actor = await requireEquipmentActorInTransaction(
      tx, req, LAB_TEST_MANAGER_ROLES,
      "You are not authorised to manage the test catalogue."
    );
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Test not found.");
    const current = snap.data();

    if (current.version !== expectedVersion) {
      throw new HttpsError("aborted", "The test has changed. Refresh and try again.");
    }
    if (!Number.isSafeInteger(current.version) || current.version >= Number.MAX_SAFE_INTEGER) {
      throw new HttpsError("failed-precondition", "Test version cannot be incremented.");
    }

    tx.update(ref, {
      ...updates,
      version: current.version + 1,
      updatedAt: Timestamp.now(),
      updatedByUid: req.auth.uid
    });
    tx.create(db.collection("auditLogs").doc(), auditRecord(
      req, "lab_test_updated", "labTest", testId,
      { fields: Object.keys(updates) }, actor?.role || null
    ));
  });

  return { success: true, testId };
});

exports.setLabTestStatus = onCall(async (req) => {
  const data = labWorkflowData(req, ["testId", "status", "expectedVersion"]);
  const testId = labWorkflowId(data.testId, "testId");
  const expectedVersion = labWorkflowVersion(data.expectedVersion);
  if (!["active", "inactive"].includes(data.status)) {
    throw new HttpsError("invalid-argument", "Status must be active or inactive.");
  }

  const ref = db.collection("labTests").doc(testId);
  await db.runTransaction(async (tx) => {
    const actor = await requireEquipmentActorInTransaction(
      tx, req, LAB_TEST_MANAGER_ROLES,
      "You are not authorised to manage the test catalogue."
    );
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Test not found.");
    const current = snap.data();
    if (current.version !== expectedVersion) {
      throw new HttpsError("aborted", "The test has changed. Refresh and try again.");
    }
    if (!Number.isSafeInteger(current.version) || current.version >= Number.MAX_SAFE_INTEGER) {
      throw new HttpsError("failed-precondition", "Test version cannot be incremented.");
    }

    tx.update(ref, {
      status: data.status,
      version: current.version + 1,
      updatedAt: Timestamp.now(),
      updatedByUid: req.auth.uid
    });
    tx.create(db.collection("auditLogs").doc(), auditRecord(
      req, "lab_test_status_changed", "labTest", testId,
      { status: data.status }, actor?.role || null
    ));
  });

  return { success: true, testId, status: data.status };
});

exports.assignSampleTest = onCall(async (req) => {
  const data = labWorkflowData(req, [
    "sampleId", "testId", "expectedSampleVersion"
  ]);
  const sampleId = labWorkflowId(data.sampleId, "sampleId");
  const testId = labWorkflowId(data.testId, "testId");
  const expectedSampleVersion = labWorkflowVersion(data.expectedSampleVersion, "expectedSampleVersion");
  const assignmentId = `${sampleId}__${testId}`;

  const sampleRef = db.collection("samples").doc(sampleId);
  const testRef = db.collection("labTests").doc(testId);
  const assignmentRef = db.collection("sampleTests").doc(assignmentId);

  await db.runTransaction(async (tx) => {
    const actor = await requireEquipmentActorInTransaction(
      tx, req, LAB_TEST_ASSIGNER_ROLES,
      "You are not authorised to assign laboratory tests."
    );
    const sampleSnap = await tx.get(sampleRef);
    const testSnap = await tx.get(testRef);
    const assignmentSnap = await tx.get(assignmentRef);

    if (!sampleSnap.exists) throw new HttpsError("not-found", "Sample not found.");
    if (!testSnap.exists) throw new HttpsError("not-found", "Test not found.");
    if (assignmentSnap.exists) {
      throw new HttpsError("already-exists", "This test is already assigned to the sample.");
    }

    const sample = sampleSnap.data();
    const test = testSnap.data();
    if (sample.status !== "received") {
      throw new HttpsError("failed-precondition", "Only received samples can be assigned tests.");
    }
    if (sample.version !== expectedSampleVersion) {
      throw new HttpsError("aborted", "The sample has changed. Refresh and try again.");
    }
    if (test.status !== "active") {
      throw new HttpsError("failed-precondition", "The selected test is inactive.");
    }

    const now = Timestamp.now();
    tx.create(assignmentRef, {
      sampleId,
      sampleRef: sample.sampleRef || null,
      testId,
      testCode: test.testCode,
      testName: test.name,
      submittedByUid: sample.submittedByUid,
      assignedByUid: req.auth.uid,
      assignedByRole: actor?.role || null,
      status: "assigned",
      version: 1,
      assignedAt: now,
      updatedAt: now
    });
    tx.create(db.collection("testEvents").doc(), {
      sampleId,
      assignmentId,
      testId,
      submittedByUid: sample.submittedByUid,
      eventType: "test_assigned",
      fromStatus: null,
      toStatus: "assigned",
      actorUid: req.auth.uid,
      actorRole: actor?.role || null,
      createdAt: now
    });
    tx.create(db.collection("auditLogs").doc(), auditRecord(
      req, "sample_test_assigned", "sampleTest", assignmentId,
      { sampleId, testId }, actor?.role || null
    ));
  });

  return { success: true, assignmentId };
});

exports.recordTestResult = onCall(async (req) => {
  const data = labWorkflowData(req, [
    "assignmentId", "value", "unit", "interpretation",
    "notes", "expectedVersion"
  ]);
  const assignmentId = labWorkflowId(data.assignmentId, "assignmentId");
  const expectedVersion = labWorkflowVersion(data.expectedVersion);
  const value = labWorkflowText(data.value, "Result value", 500);
  const unit = labWorkflowText(data.unit, "Unit", 40, false);
  const interpretation = labWorkflowText(data.interpretation, "Interpretation", 100, false);
  const notes = labWorkflowText(data.notes, "Notes", 1000, false);

  const assignmentRef = db.collection("sampleTests").doc(assignmentId);
  const resultRef = db.collection("testResults").doc(assignmentId);

  await db.runTransaction(async (tx) => {
    const actor = await requireEquipmentActorInTransaction(
      tx, req, LAB_TEST_ASSIGNER_ROLES,
      "You are not authorised to enter test results."
    );
    const assignmentSnap = await tx.get(assignmentRef);
    const resultSnap = await tx.get(resultRef);

    if (!assignmentSnap.exists) throw new HttpsError("not-found", "Test assignment not found.");
    if (resultSnap.exists) throw new HttpsError("already-exists", "A result has already been recorded.");

    const assignment = assignmentSnap.data();
    if (assignment.status !== "assigned") {
      throw new HttpsError("failed-precondition", "This assignment is not awaiting a result.");
    }
    if (assignment.version !== expectedVersion) {
      throw new HttpsError("aborted", "The assignment has changed. Refresh and try again.");
    }
    if (!Number.isSafeInteger(assignment.version) || assignment.version >= Number.MAX_SAFE_INTEGER) {
      throw new HttpsError("failed-precondition", "Assignment version cannot be incremented.");
    }

    const now = Timestamp.now();
    tx.create(resultRef, {
      assignmentId,
      sampleId: assignment.sampleId,
      testId: assignment.testId,
      testCode: assignment.testCode,
      testName: assignment.testName,
      submittedByUid: assignment.submittedByUid,
      value,
      unit,
      interpretation,
      notes,
      status: "pending_review",
      version: 1,
      enteredByUid: req.auth.uid,
      enteredByRole: actor?.role || null,
      enteredAt: now,
      updatedAt: now
    });
    tx.update(assignmentRef, {
      status: "completed",
      version: assignment.version + 1,
      updatedAt: now
    });
    tx.create(db.collection("resultEvents").doc(), {
      assignmentId,
      sampleId: assignment.sampleId,
      submittedByUid: assignment.submittedByUid,
      eventType: "result_recorded",
      fromStatus: null,
      toStatus: "pending_review",
      actorUid: req.auth.uid,
      actorRole: actor?.role || null,
      createdAt: now
    });
    tx.create(db.collection("auditLogs").doc(), auditRecord(
      req, "test_result_recorded", "testResult", assignmentId,
      { sampleId: assignment.sampleId, testId: assignment.testId },
      actor?.role || null
    ));
  });

  return { success: true, resultId: assignmentId };
});

exports.reviewTestResult = onCall(async (req) => {
  const data = labWorkflowData(req, [
    "resultId", "decision", "reviewNote", "expectedVersion"
  ]);
  const resultId = labWorkflowId(data.resultId, "resultId");
  const expectedVersion = labWorkflowVersion(data.expectedVersion);
  if (!["approved", "rejected"].includes(data.decision)) {
    throw new HttpsError("invalid-argument", "Decision must be approved or rejected.");
  }
  const reviewNote = labWorkflowText(data.reviewNote, "Review note", 1000, false);
  if (data.decision === "rejected" && !reviewNote) {
    throw new HttpsError("invalid-argument", "A review note is required when rejecting a result.");
  }

  const ref = db.collection("testResults").doc(resultId);
  await db.runTransaction(async (tx) => {
    const actor = await requireEquipmentActorInTransaction(
      tx, req, LAB_RESULT_REVIEWER_ROLES,
      "You are not authorised to review test results."
    );
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Test result not found.");
    const result = snap.data();

    if (result.enteredByUid === req.auth.uid) {
      throw new HttpsError("permission-denied", "You cannot review a result you entered.");
    }
    if (result.status !== "pending_review") {
      throw new HttpsError("failed-precondition", "This result is not awaiting review.");
    }
    if (result.version !== expectedVersion) {
      throw new HttpsError("aborted", "The result has changed. Refresh and try again.");
    }
    if (!Number.isSafeInteger(result.version) || result.version >= Number.MAX_SAFE_INTEGER) {
      throw new HttpsError("failed-precondition", "Result version cannot be incremented.");
    }

    const now = Timestamp.now();
    tx.update(ref, {
      status: data.decision,
      reviewNote,
      reviewedByUid: req.auth.uid,
      reviewedByRole: actor?.role || null,
      reviewedAt: now,
      version: result.version + 1,
      updatedAt: now
    });
    tx.create(db.collection("resultEvents").doc(), {
      assignmentId: resultId,
      sampleId: result.sampleId,
      submittedByUid: result.submittedByUid,
      eventType: "result_reviewed",
      fromStatus: "pending_review",
      toStatus: data.decision,
      actorUid: req.auth.uid,
      actorRole: actor?.role || null,
      createdAt: now
    });
    tx.create(db.collection("auditLogs").doc(), auditRecord(
      req, "test_result_reviewed", "testResult", resultId,
      { decision: data.decision }, actor?.role || null
    ));
  });

  return { success: true, resultId, status: data.decision };
});


// SAFETY INCIDENT MANAGEMENT
const SAFETY_INCIDENT_MANAGER_ROLES = [
  "administrator", "director", "coordinator", "safety_officer"
];

function safetyIncidentVersion(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new HttpsError("invalid-argument", "A valid incident version is required.");
  }
  return value;
}

exports.manageSafetyIncident = onCall(async req => {
  const data = requestData(req);
  const action = equipmentText(data.action, 20, "Action", true);

  const reporterRoles = ROLES;
  const managerRoles = SAFETY_INCIDENT_MANAGER_ROLES;
  const incidentRef = data.incidentId
    ? db.doc(`safetyIncidents/${equipmentOptionalId(data.incidentId, "Incident ID")}`)
    : db.collection("safetyIncidents").doc();

  const eventRef = db.collection("safetyIncidentEvents").doc();
  const auditRef = db.collection("auditLogs").doc();

  if (action === "report") {
    rejectFields(data, new Set([
      "action", "incidentType", "severity", "location",
      "description", "occurredAt"
    ]));

    const incidentType = equipmentText(data.incidentType, 80, "Incident type", true);
    const severity = equipmentText(data.severity, 20, "Severity", true);
    const location = equipmentText(data.location, 200, "Location", true);
    const description = equipmentText(data.description, 3000, "Description", true);
    const occurredAt = equipmentText(data.occurredAt, 40, "Occurrence date", true);

    if (!["low", "moderate", "high", "critical"].includes(severity)) {
      throw new HttpsError("invalid-argument", "Invalid incident severity.");
    }
    if (!Number.isFinite(Date.parse(occurredAt))) {
      throw new HttpsError("invalid-argument", "A valid occurrence date is required.");
    }

    await db.runTransaction(async tx => {
      const actor = await requireEquipmentActorInTransaction(
        tx, req, reporterRoles, "Active account required to report an incident."
      );

      const now = FieldValue.serverTimestamp();
      const incident = {
        incidentRef: `FUW-INC-${incidentRef.id.toUpperCase()}`,
        incidentType,
        severity,
        location,
        description,
        occurredAt,
        reportedByUid: actor.uid,
        reportedByRole: actor.role,
        status: "reported",
        investigatorUid: null,
        investigatorRole: null,
        investigationNotes: null,
        resolution: null,
        correctiveAction: null,
        resolvedByUid: null,
        resolvedAt: null,
        version: 1,
        createdAt: now,
        updatedAt: now
      };

      tx.create(incidentRef, incident);
      tx.create(eventRef, {
        incidentId: incidentRef.id,
        incidentRef: incident.incidentRef,
        reportedByUid: actor.uid,
        action: "incident.report",
        fromStatus: null,
        toStatus: "reported",
        actorUid: actor.uid,
        actorRole: actor.role,
        createdAt: now
      });
      tx.create(auditRef, auditRecord(
        req, "incident.report", "safetyIncident", incidentRef.id,
        { incidentRef: incident.incidentRef, severity }, actor.role
      ));
    });

    return { success: true, incidentId: incidentRef.id };
  }

  if (action === "investigate") {
    rejectFields(data, new Set([
      "action", "incidentId", "expectedVersion",
      "investigatorUid", "investigationNotes"
    ]));

    const expectedVersion = safetyIncidentVersion(data.expectedVersion);
    const investigatorUid = equipmentText(
      data.investigatorUid, 128, "Investigator", true
    );
    const investigationNotes = equipmentText(
      data.investigationNotes, 3000, "Investigation notes"
    );
    const investigatorRef = db.doc(`users/${investigatorUid}`);

    await db.runTransaction(async tx => {
      const actor = await requireEquipmentActorInTransaction(
        tx, req, managerRoles, "Safety investigation access required."
      );

      const incidentSnap = await tx.get(incidentRef);
      const investigatorSnap = await tx.get(investigatorRef);

      if (!incidentSnap.exists) {
        throw new HttpsError("not-found", "Incident not found.");
      }
      if (!investigatorSnap.exists
        || investigatorSnap.data().status !== "active"
        || !ROLES.includes(investigatorSnap.data().role)) {
        throw new HttpsError("invalid-argument", "Investigator must be an active system user.");
      }

      const current = incidentSnap.data();
      if (current.status !== "reported") {
        throw new HttpsError("failed-precondition", "Only reported incidents can be assigned for investigation.");
      }
      if (current.version !== expectedVersion) {
        throw new HttpsError("failed-precondition", "Incident changed. Refresh and try again.");
      }
      if (current.version >= Number.MAX_SAFE_INTEGER) {
        throw new HttpsError("failed-precondition", "Incident version limit reached.");
      }

      const now = FieldValue.serverTimestamp();
      tx.update(incidentRef, {
        status: "under_investigation",
        investigatorUid,
        investigatorRole: investigatorSnap.data().role,
        investigationNotes: investigationNotes || null,
        version: current.version + 1,
        updatedAt: now
      });
      tx.create(eventRef, {
        incidentId: incidentRef.id,
        incidentRef: current.incidentRef,
        reportedByUid: current.reportedByUid,
        action: "incident.investigate",
        fromStatus: current.status,
        toStatus: "under_investigation",
        investigatorUid,
        actorUid: actor.uid,
        actorRole: actor.role,
        createdAt: now
      });
      tx.create(auditRef, auditRecord(
        req, "incident.investigate", "safetyIncident", incidentRef.id,
        { investigatorUid }, actor.role
      ));
    });

    return { success: true, incidentId: incidentRef.id };
  }

  if (action === "resolve") {
    rejectFields(data, new Set([
      "action", "incidentId", "expectedVersion",
      "resolution", "correctiveAction"
    ]));

    const expectedVersion = safetyIncidentVersion(data.expectedVersion);
    const resolution = equipmentText(data.resolution, 3000, "Resolution", true);
    const correctiveAction = equipmentText(
      data.correctiveAction, 3000, "Corrective action", true
    );

    await db.runTransaction(async tx => {
      const actor = await requireEquipmentActorInTransaction(
        tx, req, managerRoles, "Safety incident resolution access required."
      );
      const incidentSnap = await tx.get(incidentRef);

      if (!incidentSnap.exists) {
        throw new HttpsError("not-found", "Incident not found.");
      }

      const current = incidentSnap.data();
      if (current.status !== "under_investigation") {
        throw new HttpsError("failed-precondition", "Only incidents under investigation can be resolved.");
      }
      if (current.version !== expectedVersion) {
        throw new HttpsError("failed-precondition", "Incident changed. Refresh and try again.");
      }
      if (current.version >= Number.MAX_SAFE_INTEGER) {
        throw new HttpsError("failed-precondition", "Incident version limit reached.");
      }

      const now = FieldValue.serverTimestamp();
      tx.update(incidentRef, {
        status: "resolved",
        resolution,
        correctiveAction,
        resolvedByUid: actor.uid,
        resolvedAt: now,
        version: current.version + 1,
        updatedAt: now
      });
      tx.create(eventRef, {
        incidentId: incidentRef.id,
        incidentRef: current.incidentRef,
        reportedByUid: current.reportedByUid,
        action: "incident.resolve",
        fromStatus: current.status,
        toStatus: "resolved",
        actorUid: actor.uid,
        actorRole: actor.role,
        createdAt: now
      });
      tx.create(auditRef, auditRecord(
        req, "incident.resolve", "safetyIncident", incidentRef.id,
        { incidentRef: current.incidentRef }, actor.role
      ));
    });

    return { success: true, incidentId: incidentRef.id };
  }

  throw new HttpsError("invalid-argument", "Unsupported safety incident action.");
});

const str = (v, max, name, required = true) => {
  if (v !== undefined && v !== null && typeof v !== "string") {
    throw new HttpsError("invalid-argument", `${name} must be text.`);
  }
  const s = typeof v === "string" ? v.trim() : "";
  if (required && !s) throw new HttpsError("invalid-argument", `${name} is required.`);
  if (s.length > max) throw new HttpsError("invalid-argument", `${name} is too long.`);
  return s;
};

function requestData(req) {
  if (!req.data || typeof req.data !== "object" || Array.isArray(req.data)) {
    throw new HttpsError("invalid-argument", "Request data must be an object.");
  }
  return req.data;
}

function validateUid(value) {
  const uid = str(value, 128, "User");
  if (!UID_RE.test(uid)) throw new HttpsError("invalid-argument", "User ID is invalid.");
  return uid;
}

function profileState(data) {
  if (!data || !ROLES.includes(data.role) || !STATUSES.includes(data.status)) {
    throw new HttpsError("failed-precondition", "User profile has an invalid role or status; repair the profile before retrying.");
  }
  return { role: data.role, status: data.status };
}

function auditRecord(req, action, recordType, recordId, metadata = {}, actorRole = null) {
  return {
    action, recordType, recordId,
    actorUid: req.auth.uid, actorRole,
    metadata, createdAt: FieldValue.serverTimestamp()
  };
}

const BOOKING_MAX_DURATION_MS = 8 * 60 * 60 * 1000;
const BOOKING_REQUEST_FIELDS = new Set(["equipmentId", "purpose", "startAt", "endAt", "supervisorUid"]);
const BOOKING_DECISION_ROLES = ["administrator", "director", "coordinator", "senior_scientist", "scientist"];
const SUPERVISOR_MANAGER_ROLES = ["administrator", "director"];
const SUPERVISOR_ELIGIBLE_ROLES = ["senior_scientist", "scientist"];
const SUPERVISION_REQUIRED_ROLES = ["student", "researcher"];

function rejectFields(data, accepted) {
  const unexpected = Object.keys(data).find(key => !accepted.has(key));
  if (unexpected) throw new HttpsError("invalid-argument", `Unsupported field: ${unexpected}.`);
}

function equipmentSupervisorAssignmentId(equipmentId, supervisorUid) {
  return `${equipmentId}__${supervisorUid}`;
}

function localTimeParts(value, label) {
  if (typeof value !== "string") throw new HttpsError("invalid-argument", `${label} must be an Africa/Lagos local date and time.`);
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!match) throw new HttpsError("invalid-argument", `${label} must use YYYY-MM-DDTHH:mm local time.`);
  const parts = match.slice(1).map(Number);
  const [year, month, day, hour, minute] = parts;
  if (year < 2000 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) {
    throw new HttpsError("invalid-argument", `${label} is not a valid date and time.`);
  }
  const wallClockMillis = Date.UTC(year, month - 1, day, hour, minute);
  const check = new Date(wallClockMillis);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day || check.getUTCHours() !== hour || check.getUTCMinutes() !== minute) {
    throw new HttpsError("invalid-argument", `${label} is not a valid calendar time.`);
  }

  // Resolve the wall-clock value against the IANA zone rather than the browser/host zone.
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Lagos", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  });
  let instant = wallClockMillis;
  for (let attempt = 0; attempt < 3; attempt++) {
    const values = Object.fromEntries(formatter.formatToParts(new Date(instant))
      .filter(part => part.type !== "literal").map(part => [part.type, Number(part.value)]));
    const representedAsUtc = Date.UTC(values.year, values.month - 1, values.day, values.hour, values.minute);
    instant = wallClockMillis - (representedAsUtc - instant);
  }
  const resolved = new Date(instant);
  const resolvedValues = Object.fromEntries(formatter.formatToParts(resolved)
    .filter(part => part.type !== "literal").map(part => [part.type, Number(part.value)]));
  if (resolvedValues.year !== year || resolvedValues.month !== month || resolvedValues.day !== day
    || resolvedValues.hour !== hour || resolvedValues.minute !== minute) {
    throw new HttpsError("invalid-argument", `${label} is not a valid Africa/Lagos local time.`);
  }
  return Timestamp.fromMillis(instant);
}

function bookingTimeMillis(value, label) {
  if (!value || typeof value.toMillis !== "function") {
    throw new HttpsError("failed-precondition", `${label} is malformed; manual repair is required.`);
  }
  const millis = value.toMillis();
  if (!Number.isSafeInteger(millis) || millis <= 0) {
    throw new HttpsError("failed-precondition", `${label} is malformed; manual repair is required.`);
  }
  return millis;
}

async function requireBookableEquipment(tx, equipmentId, equipment) {
  if (!equipment || equipment.lifecycleStatus !== "active") {
    throw new HttpsError("failed-precondition", "Equipment is not in the active lifecycle state.");
  }
  if (equipment.operationalStatus !== "operational") {
    throw new HttpsError("failed-precondition", "Equipment is operationally restricted and cannot be booked.");
  }
  const controls = equipmentControls(equipment);
  const [calibrationSnap, maintenanceSnap, serviceSnap, holdSnap] = await Promise.all([
    tx.get(db.collection("equipmentCalibrationRecords").where("equipmentId", "==", equipmentId)),
    tx.get(db.collection("equipmentMaintenanceRecords").where("equipmentId", "==", equipmentId)),
    tx.get(db.collection("equipmentServiceRecords").where("equipmentId", "==", equipmentId)),
    tx.get(db.collection("equipmentSafetyHolds").where("equipmentId", "==", equipmentId))
  ]);
  const activeMaintenance = maintenanceSnap.docs.some(item => ["in_progress", "pending_verification"].includes(item.data().state));
  const openFault = serviceSnap.docs.some(item => item.data().kind === "fault" && item.data().state === "open");
  const activeSafetyHold = holdSnap.docs.some(item => item.data().state === "active");
  if (controls.maintenance > 0 || activeMaintenance) throw new HttpsError("failed-precondition", "Equipment has active maintenance and cannot be booked.");
  if (controls.faults > 0 || openFault) throw new HttpsError("failed-precondition", "Equipment has an unresolved service fault and cannot be booked.");
  if (controls.safety > 0 || activeSafetyHold) throw new HttpsError("failed-precondition", "Equipment has an active safety hold and cannot be booked.");
  if (equipment.calibrationRequired === true) {
    const currentId = equipment.calibrationRecordId;
    const current = calibrationSnap.docs.find(item => item.id === currentId);
    const dueAt = equipment.calibrationNextDueAt ? bookingTimeMillis(equipment.calibrationNextDueAt, "Calibration due date") : 0;
    if (equipment.calibrationStatus !== "current" || !current || current.data().outcome !== "passed"
      || current.data().state !== "approved" || current.data().reviewStatus !== "approved"
      || dueAt <= Date.now() || bookingTimeMillis(current.data().nextDueAt, "Calibration record due date") <= Date.now()) {
      throw new HttpsError("failed-precondition", "Required calibration is missing, failed, pending review, or overdue.");
    }
  }
}

function equipmentBookingLock(equipmentId) {
  return db.doc(`equipmentBookingLocks/${equipmentId}`);
}

function bookingRevision(snapshot) {
  const current = snapshot.exists ? snapshot.data().revision : 0;
  if (!Number.isSafeInteger(current) || current < 0 || !Number.isSafeInteger(current + 1)) {
    throw new HttpsError("failed-precondition", "Equipment booking revision is invalid; manual reconciliation is required.");
  }
  return current + 1;
}

function bookingEquipmentQuery(equipmentId) {
  return db.collection("equipmentBookings").where("equipmentId", "==", equipmentId);
}

function assertNoBookingConflict(snapshot, { equipmentId, startMillis, endMillis, excludeBookingId = "" }) {
  const conflict = snapshot.docs.find(item => {
    const booking = item.data();
    if (item.id === excludeBookingId || booking.equipmentId !== equipmentId
      || !["pending_approval", "approved"].includes(booking.state)) return false;
    const existingStart = bookingTimeMillis(booking.startAt, "Booking start");
    const currentEnd = bookingTimeMillis(booking.endAt, "Booking end");
    const extensionEnd = booking.pendingExtensionEndAt
      ? bookingTimeMillis(booking.pendingExtensionEndAt, "Pending extension end") : currentEnd;
    return startMillis < Math.max(currentEnd, extensionEnd) && endMillis > existingStart;
  });
  if (conflict) throw new HttpsError("already-exists", "This equipment has a pending or approved booking that overlaps the requested time.");
}

function bookingEventRecord({ bookingId, equipmentId, requesterUid, supervisorUid, actor, type, details = {} }) {
  return {
    bookingId, equipmentId, requesterUid, supervisorUid: supervisorUid || null,
    actorUid: actor.uid, actorRole: actor.role, type, details,
    createdAt: FieldValue.serverTimestamp()
  };
}

async function readActiveSupervisor(tx, equipmentId, supervisorUid, message = "The selected supervisor is not actively designated for this equipment.") {
  const assignmentRef = db.doc(`equipmentSupervisorAssignments/${equipmentSupervisorAssignmentId(equipmentId, supervisorUid)}`);
  const assignmentSnap = await tx.get(assignmentRef);
  if (!assignmentSnap.exists) throw new HttpsError("failed-precondition", message);
  const assignment = assignmentSnap.data();
  if (assignment.status !== "active" || assignment.equipmentId !== equipmentId || assignment.supervisorUid !== supervisorUid) {
    throw new HttpsError("failed-precondition", message);
  }
  const supervisorSnap = await tx.get(db.doc(`users/${supervisorUid}`));
  if (!supervisorSnap.exists) throw new HttpsError("failed-precondition", "The designated supervisor is no longer active.");
  const profile = supervisorSnap.data();
  if (profile.status !== "active" || !SUPERVISOR_ELIGIBLE_ROLES.includes(profile.role)) {
    throw new HttpsError("failed-precondition", "The designated supervisor is no longer active or eligible.");
  }
  return { assignment, profile };
}

async function requireBookingDecisionActor(tx, req, booking) {
  const actor = await requireEquipmentActorInTransaction(tx, req, BOOKING_DECISION_ROLES,
    "Active coordinator or currently designated supervisor access is required to decide bookings.");
  if (booking.requesterUid === actor.uid) throw new HttpsError("permission-denied", "Users cannot approve or reject their own booking requests.");
  if (actor.role === "coordinator") return actor;
  if (SUPERVISOR_ELIGIBLE_ROLES.includes(actor.role) && booking.supervisorUid === actor.uid) {
    await readActiveSupervisor(tx, booking.equipmentId, actor.uid);
    return actor;
  }
  throw new HttpsError("permission-denied", "Only an authorized coordinator or the active designated supervisor may decide this booking.");
}

function bookingVersion(current) {
  if (!Number.isSafeInteger(current) || current < 1 || !Number.isSafeInteger(current + 1)) {
    throw new HttpsError("failed-precondition", "Booking version is invalid; manual repair is required.");
  }
  return current + 1;
}

exports.setEquipmentSupervisor = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["equipmentId", "supervisorUid", "action"]));
  const equipmentId = equipmentOptionalId(data.equipmentId, "Equipment ID");
  const supervisorUid = validateUid(data.supervisorUid);
  if (!equipmentId || !["designate", "revoke"].includes(data.action)) {
    throw new HttpsError("invalid-argument", "Equipment ID and a valid supervisor action are required.");
  }
  const assignmentRef = db.doc(`equipmentSupervisorAssignments/${equipmentSupervisorAssignmentId(equipmentId, supervisorUid)}`);
  const equipmentRef = db.doc(`equipment/${equipmentId}`);
  const auditRef = db.collection("auditLogs").doc();
  const eventRef = db.collection("equipmentSupervisorEvents").doc(crypto.randomUUID());
  let result;
  await db.runTransaction(async tx => {
    const actor = await requireEquipmentActorInTransaction(tx, req, SUPERVISOR_MANAGER_ROLES,
      "Only active administrators and directors may manage equipment supervisors.");
    const [equipmentSnap, supervisorSnap, assignmentSnap] = await Promise.all([
      tx.get(equipmentRef), tx.get(db.doc(`users/${supervisorUid}`)), tx.get(assignmentRef)
    ]);
    if (!equipmentSnap.exists) throw new HttpsError("not-found", "Equipment not found.");
    if (!supervisorSnap.exists) throw new HttpsError("not-found", "Supervisor profile not found.");
    const supervisor = supervisorSnap.data();
    const existing = assignmentSnap.exists ? assignmentSnap.data() : null;
    if (data.action === "designate" && (supervisor.status !== "active" || !SUPERVISOR_ELIGIBLE_ROLES.includes(supervisor.role))) {
      throw new HttpsError("failed-precondition", "Only active senior scientists and scientists may be designated as equipment supervisors.");
    }
    if (data.action === "revoke" && !existing) throw new HttpsError("not-found", "No supervisor designation exists for this equipment and user.");
    if (existing && existing.status === (data.action === "designate" ? "active" : "revoked")) {
      result = { equipmentId, supervisorUid, status: existing.status, version: existing.version, unchanged: true };
      return;
    }
    const version = existing ? bookingVersion(existing.version) : 1;
    const status = data.action === "designate" ? "active" : "revoked";
    const timestamp = FieldValue.serverTimestamp();
    const record = {
      equipmentId, supervisorUid, supervisorName: equipmentText(supervisor.displayName, 120, "Supervisor name") || supervisorUid,
      supervisorRole: supervisor.role, status, version,
      createdBy: existing?.createdBy || actor.uid,
      createdAt: existing?.createdAt || timestamp,
      updatedBy: actor.uid, updatedAt: timestamp
    };
    if (assignmentSnap.exists) tx.update(assignmentRef, record);
    else tx.create(assignmentRef, record);
    const action = `equipment.supervisor.${data.action}`;
    tx.create(eventRef, { equipmentId, supervisorUid, action: data.action,
      actorUid: actor.uid, actorRole: actor.role, supervisorRole: supervisor.role,
      version, createdAt: timestamp });
    tx.create(auditRef, auditRecord(req, action, "equipmentSupervisorAssignments", assignmentRef.id,
      { equipmentId, supervisorUid, supervisorRole: supervisor.role, oldStatus: existing?.status || null, newStatus: status, version }, actor.role));
    result = { equipmentId, supervisorUid, status, version, unchanged: false };
  });
  return result;
});

exports.listEquipmentSupervisors = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["equipmentId"]));
  const equipmentId = equipmentOptionalId(data.equipmentId, "Equipment ID");
  if (!equipmentId) throw new HttpsError("invalid-argument", "Equipment ID is required.");
  const assignmentsQuery = db.collection("equipmentSupervisorAssignments").where("equipmentId", "==", equipmentId);
  return db.runTransaction(async tx => {
    await requireEquipmentActorInTransaction(tx, req, ROLES, "An active account is required to view equipment supervisors.");
    const equipmentSnap = await tx.get(db.doc(`equipment/${equipmentId}`));
    if (!equipmentSnap.exists) throw new HttpsError("not-found", "Equipment not found.");
    const assignmentsSnap = await tx.get(assignmentsQuery);
    const activeAssignments = assignmentsSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }))
      .filter(item => item.status === "active");
    const profiles = await Promise.all(activeAssignments.map(item => tx.get(db.doc(`users/${item.supervisorUid}`))));
    const supervisors = activeAssignments.flatMap((item, index) => {
      const profileSnap = profiles[index];
      if (!profileSnap.exists) return [];
      const profile = profileSnap.data();
      if (profile.status !== "active" || !SUPERVISOR_ELIGIBLE_ROLES.includes(profile.role)) return [];
      return [{ uid: item.supervisorUid, displayName: equipmentText(profile.displayName, 120, "Supervisor name") || item.supervisorUid, role: profile.role }];
    });
    supervisors.sort((a, b) => a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" }));
    return { equipmentId, supervisors };
  });
});

exports.requestEquipmentBooking = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, BOOKING_REQUEST_FIELDS);
  const equipmentId = equipmentOptionalId(data.equipmentId, "Equipment ID");
  const purpose = equipmentText(data.purpose, 1000, "Booking purpose", true);
  const startAt = localTimeParts(data.startAt, "Start time");
  const endAt = localTimeParts(data.endAt, "End time");
  const startMillis = bookingTimeMillis(startAt, "Start time");
  const endMillis = bookingTimeMillis(endAt, "End time");
  if (endMillis <= startMillis) throw new HttpsError("invalid-argument", "End time must be later than start time.");
  if (endMillis - startMillis > BOOKING_MAX_DURATION_MS) throw new HttpsError("invalid-argument", "An initial booking cannot exceed eight hours.");
  if (!equipmentId) throw new HttpsError("invalid-argument", "Equipment ID is required.");
  const suppliedSupervisorUid = data.supervisorUid ? validateUid(data.supervisorUid) : null;
  const bookingId = crypto.randomUUID();
  const bookingRef = db.doc(`equipmentBookings/${bookingId}`);
  const equipmentRef = db.doc(`equipment/${equipmentId}`);
  const lockRef = equipmentBookingLock(equipmentId);
  const eventRef = db.collection("equipmentBookingEvents").doc(crypto.randomUUID());
  const auditRef = db.collection("auditLogs").doc();
  let response;
  await db.runTransaction(async tx => {
    const actor = await requireEquipmentActorInTransaction(tx, req, ROLES, "An active account is required to request equipment bookings.");
    const [equipmentSnap, lockSnap] = await Promise.all([tx.get(equipmentRef), tx.get(lockRef)]);
    if (!equipmentSnap.exists) throw new HttpsError("not-found", "Equipment not found.");
    const equipment = equipmentSnap.data();
    await requireBookableEquipment(tx, equipmentId, equipment);
    if (startMillis <= Date.now()) throw new HttpsError("failed-precondition", "Booking start time must be in the future.");
    let supervisor = null;
    if (SUPERVISION_REQUIRED_ROLES.includes(actor.role) && !suppliedSupervisorUid) {
      throw new HttpsError("failed-precondition", "Students and researchers must select an active designated supervisor for this equipment.");
    }
    if (suppliedSupervisorUid) {
      if (suppliedSupervisorUid === actor.uid) throw new HttpsError("invalid-argument", "You cannot supervise your own booking request.");
      supervisor = await readActiveSupervisor(tx, equipmentId, suppliedSupervisorUid);
    }
    const conflictSnapshot = await tx.get(bookingEquipmentQuery(equipmentId));
    assertNoBookingConflict(conflictSnapshot, { equipmentId, startMillis, endMillis });
    const revision = bookingRevision(lockSnap);
    const timestamp = FieldValue.serverTimestamp();
    const booking = {
      bookingId, equipmentId, assetCode: equipment.assetCode || "", equipmentName: equipment.name || "",
      requesterUid: actor.uid, requesterRole: actor.role,
      supervisorUid: suppliedSupervisorUid, supervisorName: supervisor
        ? equipmentText(supervisor.profile.displayName, 120, "Supervisor name") || suppliedSupervisorUid : null,
      supervisorRole: supervisor?.profile.role || null,
      purpose, startAt, endAt, state: "pending_approval", version: 1,
      requestedAt: timestamp, updatedAt: timestamp, pendingExtensionId: null, pendingExtensionEndAt: null
    };
    tx.create(bookingRef, booking);
    tx.set(lockRef, { revision, updatedAt: timestamp });
    tx.create(eventRef, bookingEventRecord({ bookingId, equipmentId, requesterUid: actor.uid,
      supervisorUid: suppliedSupervisorUid, actor, type: "requested",
      details: { state: "pending_approval", startAt, endAt, revision } }));
    tx.create(auditRef, auditRecord(req, "equipment.booking.request", "equipmentBookings", bookingId,
      { equipmentId, state: "pending_approval", startAt, endAt, supervisorUid: suppliedSupervisorUid, revision }, actor.role));
    response = { bookingId, equipmentId, state: "pending_approval", revision };
  });
  return response;
});

exports.decideEquipmentBooking = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["bookingId", "decision", "rejectionReason"]));
  const bookingId = equipmentOptionalId(data.bookingId, "Booking ID");
  const decision = data.decision;
  if (!bookingId || !["approve", "reject"].includes(decision)) throw new HttpsError("invalid-argument", "Booking ID and a valid decision are required.");
  const rejectionReason = decision === "reject" ? equipmentText(data.rejectionReason, 1000, "Rejection reason", true) : "";
  const bookingRef = db.doc(`equipmentBookings/${bookingId}`);
  const eventRef = db.collection("equipmentBookingEvents").doc(crypto.randomUUID());
  const auditRef = db.collection("auditLogs").doc();
  let response;
  await db.runTransaction(async tx => {
    const profileUid = req.auth && req.auth.uid;
    if (typeof profileUid !== "string" || !profileUid) throw new HttpsError("unauthenticated", "Sign in first.");
    const bookingSnap = await tx.get(bookingRef);
    if (!bookingSnap.exists) throw new HttpsError("not-found", "Booking not found.");
    const booking = bookingSnap.data();
    const actor = await requireBookingDecisionActor(tx, req, booking);
    if (booking.state !== "pending_approval") throw new HttpsError("failed-precondition", "Only pending bookings may be approved or rejected.");
    const lockRef = equipmentBookingLock(booking.equipmentId);
    const lockSnap = await tx.get(lockRef);
    let equipmentSnap = null;
    if (decision === "approve") {
      equipmentSnap = await tx.get(db.doc(`equipment/${booking.equipmentId}`));
      if (!equipmentSnap.exists) throw new HttpsError("failed-precondition", "The equipment record is unavailable.");
      await requireBookableEquipment(tx, booking.equipmentId, equipmentSnap.data());
      const startMillis = bookingTimeMillis(booking.startAt, "Booking start");
      const endMillis = bookingTimeMillis(booking.endAt, "Booking end");
      if (startMillis <= Date.now()) throw new HttpsError("failed-precondition", "The booking start time has passed and cannot be approved.");
      const conflicts = await tx.get(bookingEquipmentQuery(booking.equipmentId));
      assertNoBookingConflict(conflicts, { equipmentId: booking.equipmentId, startMillis, endMillis, excludeBookingId: bookingId });
    }
    const revision = bookingRevision(lockSnap);
    const version = bookingVersion(booking.version);
    const timestamp = FieldValue.serverTimestamp();
    const state = decision === "approve" ? "approved" : "rejected";
    const update = { state, decision, decisionBy: actor.uid, decisionRole: actor.role,
      decisionAt: timestamp, updatedAt: timestamp, version };
    if (decision === "reject") update.rejectionReason = rejectionReason;
    if (booking.pendingExtensionId) {
      const extensionRef = db.doc(`equipmentBookingExtensions/${booking.pendingExtensionId}`);
      const extensionSnap = await tx.get(extensionRef);
      if (extensionSnap.exists && extensionSnap.data().state === "pending_approval") {
        tx.update(extensionRef, { state: "cancelled", decisionBy: actor.uid, decisionAt: timestamp,
          rejectionReason: "Parent booking was decided before the extension.", updatedAt: timestamp });
      }
      update.pendingExtensionId = FieldValue.delete();
      update.pendingExtensionEndAt = FieldValue.delete();
    }
    tx.update(bookingRef, update);
    tx.set(lockRef, { revision, updatedAt: timestamp });
    tx.create(eventRef, bookingEventRecord({ bookingId, equipmentId: booking.equipmentId,
      requesterUid: booking.requesterUid, supervisorUid: booking.supervisorUid, actor,
      type: decision === "approve" ? "approved" : "rejected",
      details: { state, ...(decision === "reject" ? { rejectionReason } : {}), revision } }));
    tx.create(auditRef, auditRecord(req, `equipment.booking.${decision}`, "equipmentBookings", bookingId,
      { equipmentId: booking.equipmentId, oldState: booking.state, newState: state,
        ...(decision === "reject" ? { rejectionReason } : {}), revision }, actor.role));
    response = { bookingId, state, decisionBy: actor.uid, revision };
  });
  return response;
});

exports.requestEquipmentBookingExtension = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["bookingId", "requestedEndAt", "reason"]));
  const bookingId = equipmentOptionalId(data.bookingId, "Booking ID");
  const requestedEndAt = localTimeParts(data.requestedEndAt, "Requested extension end time");
  const requestedEndMillis = bookingTimeMillis(requestedEndAt, "Requested extension end time");
  const reason = equipmentText(data.reason, 1000, "Extension reason", true);
  if (!bookingId) throw new HttpsError("invalid-argument", "Booking ID is required.");
  const bookingRef = db.doc(`equipmentBookings/${bookingId}`);
  const extensionId = crypto.randomUUID();
  const extensionRef = db.doc(`equipmentBookingExtensions/${extensionId}`);
  const eventRef = db.collection("equipmentBookingEvents").doc(crypto.randomUUID());
  const auditRef = db.collection("auditLogs").doc();
  let response;
  await db.runTransaction(async tx => {
    const bookingSnap = await tx.get(bookingRef);
    if (!bookingSnap.exists) throw new HttpsError("not-found", "Booking not found.");
    const booking = bookingSnap.data();
    const actor = await requireEquipmentActorInTransaction(tx, req, ROLES, "An active account is required to request booking extensions.");
    if (booking.requesterUid !== actor.uid) throw new HttpsError("permission-denied", "You may request extensions only for your own bookings.");
    if (booking.state !== "approved" || bookingTimeMillis(booking.endAt, "Booking end") <= Date.now()) {
      throw new HttpsError("failed-precondition", "Only an ongoing approved booking may be extended.");
    }
    if (booking.pendingExtensionId) throw new HttpsError("failed-precondition", "An extension request is already pending.");
    if (requestedEndMillis <= bookingTimeMillis(booking.endAt, "Booking end")) {
      throw new HttpsError("invalid-argument", "Extension end time must be later than the currently approved end.");
    }
    if (requestedEndMillis <= Date.now()) throw new HttpsError("failed-precondition", "The requested extension must end in the future.");
    const lockRef = equipmentBookingLock(booking.equipmentId);
    const [lockSnap, equipmentSnap] = await Promise.all([tx.get(lockRef), tx.get(db.doc(`equipment/${booking.equipmentId}`))]);
    if (!equipmentSnap.exists) throw new HttpsError("failed-precondition", "The equipment record is unavailable.");
    await requireBookableEquipment(tx, booking.equipmentId, equipmentSnap.data());
    const startMillis = bookingTimeMillis(booking.startAt, "Booking start");
    const conflicts = await tx.get(bookingEquipmentQuery(booking.equipmentId));
    assertNoBookingConflict(conflicts, { equipmentId: booking.equipmentId, startMillis,
      endMillis: requestedEndMillis, excludeBookingId: bookingId });
    const revision = bookingRevision(lockSnap);
    const version = bookingVersion(booking.version);
    const timestamp = FieldValue.serverTimestamp();
    tx.create(extensionRef, { extensionId, bookingId, equipmentId: booking.equipmentId,
      requesterUid: actor.uid, supervisorUid: booking.supervisorUid || null,
      currentEndAt: booking.endAt, requestedEndAt, reason, state: "pending_approval",
      requestedAt: timestamp, updatedAt: timestamp, version: 1 });
    tx.update(bookingRef, { pendingExtensionId: extensionId, pendingExtensionEndAt: requestedEndAt,
      updatedAt: timestamp, version });
    tx.set(lockRef, { revision, updatedAt: timestamp });
    tx.create(eventRef, bookingEventRecord({ bookingId, equipmentId: booking.equipmentId,
      requesterUid: actor.uid, supervisorUid: booking.supervisorUid, actor,
      type: "extension_requested", details: { extensionId, currentEndAt: booking.endAt, requestedEndAt, reason, revision } }));
    tx.create(auditRef, auditRecord(req, "equipment.booking.extension.request", "equipmentBookings", bookingId,
      { extensionId, equipmentId: booking.equipmentId, currentEndAt: booking.endAt, requestedEndAt, revision }, actor.role));
    response = { bookingId, extensionId, state: "pending_approval", revision };
  });
  return response;
});

exports.decideEquipmentBookingExtension = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["bookingId", "extensionId", "decision", "rejectionReason"]));
  const bookingId = equipmentOptionalId(data.bookingId, "Booking ID");
  const extensionId = equipmentOptionalId(data.extensionId, "Extension ID");
  const decision = data.decision;
  if (!bookingId || !extensionId || !["approve", "reject"].includes(decision)) {
    throw new HttpsError("invalid-argument", "Booking ID, extension ID and a valid decision are required.");
  }
  const rejectionReason = decision === "reject" ? equipmentText(data.rejectionReason, 1000, "Rejection reason", true) : "";
  const bookingRef = db.doc(`equipmentBookings/${bookingId}`);
  const extensionRef = db.doc(`equipmentBookingExtensions/${extensionId}`);
  const eventRef = db.collection("equipmentBookingEvents").doc(crypto.randomUUID());
  const auditRef = db.collection("auditLogs").doc();
  let response;
  await db.runTransaction(async tx => {
    const bookingSnap = await tx.get(bookingRef);
    const extensionSnap = await tx.get(extensionRef);
    if (!bookingSnap.exists || !extensionSnap.exists) throw new HttpsError("not-found", "Booking or extension request not found.");
    const booking = bookingSnap.data();
    const extension = extensionSnap.data();
    if (extension.bookingId !== bookingId || extension.equipmentId !== booking.equipmentId) {
      throw new HttpsError("failed-precondition", "Extension request does not match this booking.");
    }
    const actor = await requireBookingDecisionActor(tx, req, booking);
    if (booking.state !== "approved" || booking.pendingExtensionId !== extensionId || extension.state !== "pending_approval") {
      throw new HttpsError("failed-precondition", "This extension is no longer pending for the active booking.");
    }
    const lockRef = equipmentBookingLock(booking.equipmentId);
    const lockSnap = await tx.get(lockRef);
    let conflicts = null;
    const requestedEndMillis = bookingTimeMillis(extension.requestedEndAt, "Extension end");
    const bookingEndMillis = bookingTimeMillis(booking.endAt, "Booking end");
    if (bookingEndMillis <= Date.now()) throw new HttpsError("failed-precondition", "A completed booking cannot be changed.");
    if (decision === "approve") {
      if (requestedEndMillis <= bookingEndMillis || requestedEndMillis <= Date.now()) {
        throw new HttpsError("failed-precondition", "The requested extension is no longer valid.");
      }
      const equipmentSnap = await tx.get(db.doc(`equipment/${booking.equipmentId}`));
      if (!equipmentSnap.exists) throw new HttpsError("failed-precondition", "The equipment record is unavailable.");
      await requireBookableEquipment(tx, booking.equipmentId, equipmentSnap.data());
      conflicts = await tx.get(bookingEquipmentQuery(booking.equipmentId));
      assertNoBookingConflict(conflicts, { equipmentId: booking.equipmentId,
        startMillis: bookingTimeMillis(booking.startAt, "Booking start"), endMillis: requestedEndMillis,
        excludeBookingId: bookingId });
    }
    const revision = bookingRevision(lockSnap);
    const nextBookingVersion = bookingVersion(booking.version);
    const nextExtensionVersion = bookingVersion(extension.version);
    const timestamp = FieldValue.serverTimestamp();
    const state = decision === "approve" ? "approved" : "rejected";
    const extensionUpdate = { state, decisionBy: actor.uid, decisionRole: actor.role,
      decisionAt: timestamp, updatedAt: timestamp, version: nextExtensionVersion };
    if (decision === "reject") extensionUpdate.rejectionReason = rejectionReason;
    tx.update(extensionRef, extensionUpdate);
    const bookingUpdate = { pendingExtensionId: FieldValue.delete(), pendingExtensionEndAt: FieldValue.delete(),
      updatedAt: timestamp, version: nextBookingVersion };
    if (decision === "approve") bookingUpdate.endAt = extension.requestedEndAt;
    tx.update(bookingRef, bookingUpdate);
    tx.set(lockRef, { revision, updatedAt: timestamp });
    tx.create(eventRef, bookingEventRecord({ bookingId, equipmentId: booking.equipmentId,
      requesterUid: booking.requesterUid, supervisorUid: booking.supervisorUid, actor,
      type: decision === "approve" ? "extension_approved" : "extension_rejected",
      details: { extensionId, state, ...(decision === "approve" ? { oldEndAt: booking.endAt, newEndAt: extension.requestedEndAt } : { rejectionReason }), revision } }));
    tx.create(auditRef, auditRecord(req, `equipment.booking.extension.${decision}`, "equipmentBookings", bookingId,
      { extensionId, equipmentId: booking.equipmentId, oldState: extension.state, newState: state,
        ...(decision === "approve" ? { oldEndAt: booking.endAt, newEndAt: extension.requestedEndAt } : { rejectionReason }), revision }, actor.role));
    response = { bookingId, extensionId, state, revision };
  });
  return response;
});

exports.cancelEquipmentBooking = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["bookingId", "reason"]));
  const bookingId = equipmentOptionalId(data.bookingId, "Booking ID");
  const reason = equipmentText(data.reason, 1000, "Cancellation reason", true);
  if (!bookingId) throw new HttpsError("invalid-argument", "Booking ID is required.");
  const bookingRef = db.doc(`equipmentBookings/${bookingId}`);
  const eventRef = db.collection("equipmentBookingEvents").doc(crypto.randomUUID());
  const auditRef = db.collection("auditLogs").doc();
  let response;
  await db.runTransaction(async tx => {
    const bookingSnap = await tx.get(bookingRef);
    if (!bookingSnap.exists) throw new HttpsError("not-found", "Booking not found.");
    const booking = bookingSnap.data();
    const actor = await requireEquipmentActorInTransaction(tx, req, ROLES, "An active account is required to cancel bookings.");
    const privileged = ["administrator", "director", "coordinator"].includes(actor.role);
    if (booking.requesterUid !== actor.uid && !privileged) throw new HttpsError("permission-denied", "You may cancel only your own bookings unless you are an authorized booking manager.");
    if (!["pending_approval", "approved"].includes(booking.state)
      || bookingTimeMillis(booking.endAt, "Booking end") <= Date.now()) {
      throw new HttpsError("failed-precondition", "Only pending or ongoing bookings may be cancelled.");
    }
    const lockRef = equipmentBookingLock(booking.equipmentId);
    const lockSnap = await tx.get(lockRef);
    let extensionRef = null;
    let extensionSnap = null;
    if (booking.pendingExtensionId) {
      extensionRef = db.doc(`equipmentBookingExtensions/${booking.pendingExtensionId}`);
      extensionSnap = await tx.get(extensionRef);
    }
    const revision = bookingRevision(lockSnap);
    const version = bookingVersion(booking.version);
    const timestamp = FieldValue.serverTimestamp();
    tx.update(bookingRef, { state: "cancelled", cancelledBy: actor.uid, cancelledRole: actor.role,
      cancelledAt: timestamp, cancellationReason: reason,
      pendingExtensionId: FieldValue.delete(), pendingExtensionEndAt: FieldValue.delete(),
      updatedAt: timestamp, version });
    if (extensionSnap?.exists && extensionSnap.data().state === "pending_approval") {
      tx.update(extensionRef, { state: "cancelled", decisionBy: actor.uid, decisionAt: timestamp,
        rejectionReason: "Parent booking was cancelled.", updatedAt: timestamp,
        version: bookingVersion(extensionSnap.data().version) });
    }
    tx.set(lockRef, { revision, updatedAt: timestamp });
    tx.create(eventRef, bookingEventRecord({ bookingId, equipmentId: booking.equipmentId,
      requesterUid: booking.requesterUid, supervisorUid: booking.supervisorUid, actor,
      type: "cancelled", details: { oldState: booking.state, reason, revision } }));
    tx.create(auditRef, auditRecord(req, "equipment.booking.cancel", "equipmentBookings", bookingId,
      { equipmentId: booking.equipmentId, oldState: booking.state, newState: "cancelled", reason, revision }, actor.role));
    response = { bookingId, state: "cancelled", revision };
  });
  return response;
});

// Equipment assurance workflows. Every mutation below is server-authorized and
// writes its operational record, history event, and audit entry in one transaction.
const EQUIPMENT_TECHNICAL_ROLES = ["technician", "scientist", "senior_scientist"];
const EQUIPMENT_ASSURANCE_MANAGERS = ["administrator", "director"];
const EQUIPMENT_MAINTENANCE_ROLES = ["administrator", "director", "coordinator", ...EQUIPMENT_TECHNICAL_ROLES];
const EQUIPMENT_SAFETY_ROLES = ["administrator", "director", "safety_officer"];

function expectedEquipmentVersion(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new HttpsError("invalid-argument", "A valid expectedVersion is required.");
  return value;
}

function nextEquipmentVersion(equipment) {
  if (!Number.isSafeInteger(equipment.version) || equipment.version < 1 || !Number.isSafeInteger(equipment.version + 1)) {
    throw new HttpsError("failed-precondition", "Equipment version is invalid or exhausted; manual repair is required.");
  }
  return equipment.version + 1;
}

function equipmentDay(value, label, hour = "12:00") {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new HttpsError("invalid-argument", `${label} must be a valid YYYY-MM-DD date.`);
  }
  return localTimeParts(`${value}T${hour}`, label);
}

function equipmentCounter(equipment, field) {
  const value = equipment[field] === undefined ? 0 : equipment[field];
  if (!Number.isSafeInteger(value) || value < 0) throw new HttpsError("failed-precondition", `${field} is invalid; manual repair is required.`);
  return value;
}

function operationalFromControls(equipment, { safety, maintenance, faults }, base = equipment.baseOperationalStatus) {
  if (safety > 0) return "safety_hold";
  if (maintenance > 0) return "under_maintenance";
  if (faults > 0) return "out_of_service";
  const fallback = base || equipment.operationalStatus || "operational";
  return ["operational", "out_of_service", "unserviceable"].includes(fallback) ? fallback : "out_of_service";
}

function equipmentControls(equipment) {
  return {
    safety: equipmentCounter(equipment, "activeSafetyHoldCount"),
    maintenance: equipmentCounter(equipment, "activeMaintenanceCount"),
    faults: equipmentCounter(equipment, "openServiceFaultCount")
  };
}

function equipmentEvent(collectionName, values) {
  return db.collection(collectionName).doc(crypto.randomUUID());
}

function validateEquipmentObjectId(value, label) {
  const id = equipmentOptionalId(value, label);
  if (!id) throw new HttpsError("invalid-argument", `${label} is required.`);
  return id;
}

async function requireEquipmentAndVersion(tx, equipmentId, expectedVersion) {
  const ref = db.doc(`equipment/${equipmentId}`);
  const snap = await tx.get(ref);
  if (!snap.exists) throw new HttpsError("not-found", "Equipment not found.");
  const equipment = snap.data();
  if (equipment.version !== expectedVersion) throw new HttpsError("failed-precondition", "Equipment changed; refresh it before retrying.");
  return { ref, snap, equipment, nextVersion: nextEquipmentVersion(equipment) };
}

exports.recordEquipmentCommissioning = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["equipmentId", "expectedVersion", "checks", "condition", "notes"]));
  const equipmentId = validateEquipmentObjectId(data.equipmentId, "Equipment ID");
  const expectedVersion = expectedEquipmentVersion(data.expectedVersion);
  const checkNames = ["identityVerified", "installationComplete", "safetyInspectionPassed", "functionTestPassed"];
  if (!data.checks || typeof data.checks !== "object" || Array.isArray(data.checks)
    || Object.keys(data.checks).length !== checkNames.length
    || checkNames.some(name => typeof data.checks[name] !== "boolean")) {
    throw new HttpsError("invalid-argument", "All four commissioning acceptance checks must be recorded as true or false.");
  }
  const checks = Object.fromEntries(checkNames.map(name => [name, data.checks[name]]));
  const condition = data.condition;
  if (! ["good", "fair", "poor"].includes(condition)) throw new HttpsError("invalid-argument", "Condition must be good, fair, or poor.");
  const notes = equipmentText(data.notes, 2000, "Commissioning notes", false);
  const accepted = checkNames.every(name => checks[name]) && condition !== "poor";
  if (!accepted && !notes) throw new HttpsError("invalid-argument", "Document notes explaining failed checks or poor condition are required.");
  const recordRef = db.collection("equipmentCommissioningRecords").doc(crypto.randomUUID());
  const eventRef = equipmentEvent("equipmentCommissioningEvents");
  const auditRef = db.collection("auditLogs").doc();
  let response;
  await db.runTransaction(async tx => {
    const actor = await requireEquipmentActorInTransaction(tx, req,
      [...EQUIPMENT_ASSURANCE_MANAGERS, ...EQUIPMENT_TECHNICAL_ROLES],
      "Active technical commissioning access is required.");
    const { ref, equipment, nextVersion } = await requireEquipmentAndVersion(tx, equipmentId, expectedVersion);
    if (equipment.lifecycleStatus !== "commissioning") throw new HttpsError("failed-precondition", "Only commissioning equipment can receive acceptance checks.");
    const timestamp = FieldValue.serverTimestamp();
    const outcome = accepted ? "accepted" : "failed";
    tx.create(recordRef, { equipmentId, checks, condition, notes: notes || null, outcome,
      performedBy: actor.uid, performedRole: actor.role, performedAt: timestamp, version: 1 });
    tx.update(ref, { commissioningStatus: outcome, commissioningRecordId: recordRef.id,
      commissioningCondition: condition, commissioningUpdatedBy: actor.uid,
      commissioningUpdatedAt: timestamp, updatedBy: actor.uid, updatedAt: timestamp, version: nextVersion });
    tx.create(eventRef, { equipmentId, recordId: recordRef.id, type: "checks_recorded", outcome,
      actorUid: actor.uid, actorRole: actor.role, createdAt: timestamp });
    tx.create(auditRef, auditRecord(req, "equipment.commissioning.record", "equipment", equipmentId,
      { recordId: recordRef.id, checks, condition, outcome, version: nextVersion }, actor.role));
    response = { equipmentId, recordId: recordRef.id, outcome, version: nextVersion };
  });
  return response;
});

exports.activateEquipment = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["equipmentId", "expectedVersion"]));
  const equipmentId = validateEquipmentObjectId(data.equipmentId, "Equipment ID");
  const expectedVersion = expectedEquipmentVersion(data.expectedVersion);
  const auditRef = db.collection("auditLogs").doc();
  const eventRef = equipmentEvent("equipmentCommissioningEvents");
  let response;
  await db.runTransaction(async tx => {
    const actor = await requireEquipmentActorInTransaction(tx, req, EQUIPMENT_ASSURANCE_MANAGERS,
      "Only active administrators and directors may activate equipment.");
    const { ref, equipment, nextVersion } = await requireEquipmentAndVersion(tx, equipmentId, expectedVersion);
    if (equipment.lifecycleStatus !== "commissioning" || equipment.commissioningStatus !== "accepted" || !equipment.commissioningRecordId) {
      throw new HttpsError("failed-precondition", "Accepted commissioning checks are required before activation.");
    }
    const commissioningRef = db.doc(`equipmentCommissioningRecords/${equipment.commissioningRecordId}`);
    const commissioningSnap = await tx.get(commissioningRef);
    if (!commissioningSnap.exists || commissioningSnap.data().outcome !== "accepted"
      || commissioningSnap.data().equipmentId !== equipmentId
      || !["good", "fair"].includes(commissioningSnap.data().condition)
      || Object.values(commissioningSnap.data().checks || {}).some(value => value !== true)) {
      throw new HttpsError("failed-precondition", "The latest commissioning record is incomplete or failed.");
    }
    const timestamp = FieldValue.serverTimestamp();
    tx.update(ref, { lifecycleStatus: "active", activatedBy: actor.uid, activatedRole: actor.role,
      activatedAt: timestamp, updatedBy: actor.uid, updatedAt: timestamp, version: nextVersion });
    tx.update(commissioningRef, { activatedBy: actor.uid, activatedRole: actor.role, activatedAt: timestamp });
    tx.create(eventRef, { equipmentId, recordId: commissioningRef.id, type: "activated",
      actorUid: actor.uid, actorRole: actor.role, createdAt: timestamp });
    tx.create(auditRef, auditRecord(req, "equipment.activate", "equipment", equipmentId,
      { recordId: commissioningRef.id, lifecycleStatus: "active", version: nextVersion }, actor.role));
    response = { equipmentId, lifecycleStatus: "active", version: nextVersion };
  });
  return response;
});

exports.setEquipmentQualification = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["uid", "qualification", "status", "reason"]));
  const uid = validateUid(data.uid);
  if (!["calibrator", "reviewer"].includes(data.qualification) || !["active", "revoked"].includes(data.status)) {
    throw new HttpsError("invalid-argument", "A valid qualification and status are required.");
  }
  const reason = equipmentText(data.reason, 1000, "Reason", data.status === "revoked");
  const profileRef = db.doc(`users/${uid}`);
  const qualificationRef = db.doc(`equipmentQualifications/${uid}`);
  const eventRef = equipmentEvent("equipmentQualificationEvents");
  const auditRef = db.collection("auditLogs").doc();
  let response;
  await db.runTransaction(async tx => {
    const actor = await requireEquipmentActorInTransaction(tx, req, EQUIPMENT_ASSURANCE_MANAGERS,
      "Only active administrators and directors may grant or revoke technical qualifications.");
    const [profileSnap, qualificationSnap] = await Promise.all([tx.get(profileRef), tx.get(qualificationRef)]);
    if (!profileSnap.exists) throw new HttpsError("not-found", "User profile not found.");
    const profile = profileSnap.data();
    if (!ROLES.includes(profile.role) || !STATUSES.includes(profile.status)) throw new HttpsError("failed-precondition", "Target profile is malformed.");
    if (data.status === "active" && (profile.status !== "active" || !EQUIPMENT_TECHNICAL_ROLES.includes(profile.role))) {
      throw new HttpsError("failed-precondition", "Qualifications may be granted only to active technical staff.");
    }
    const current = qualificationSnap.exists ? qualificationSnap.data() : {};
    const field = `${data.qualification}Status`;
    const oldStatus = current[field] || "revoked";
    if (oldStatus === data.status) { response = { uid, qualification: data.qualification, status: data.status, unchanged: true }; return; }
    const version = current.version === undefined ? 1 : bookingVersion(current.version);
    const timestamp = FieldValue.serverTimestamp();
    tx.set(qualificationRef, { uid, calibratorStatus: current.calibratorStatus || "revoked",
      reviewerStatus: current.reviewerStatus || "revoked", [field]: data.status,
      version, createdAt: current.createdAt || timestamp, createdBy: current.createdBy || actor.uid,
      updatedAt: timestamp, updatedBy: actor.uid });
    tx.create(eventRef, { uid, qualification: data.qualification, oldStatus, newStatus: data.status,
      reason: reason || null, actorUid: actor.uid, actorRole: actor.role, createdAt: timestamp });
    tx.create(auditRef, auditRecord(req, `equipment.qualification.${data.status}`, "equipmentQualifications", uid,
      { qualification: data.qualification, oldStatus, newStatus: data.status, reason: reason || null, version }, actor.role));
    response = { uid, qualification: data.qualification, status: data.status, version };
  });
  return response;
});

exports.getEquipmentAssuranceHistory = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["equipmentId"]));
  const equipmentId = validateEquipmentObjectId(data.equipmentId, "Equipment ID");
  const uid = req.auth && req.auth.uid;
  if (typeof uid !== "string" || !uid) throw new HttpsError("unauthenticated", "Sign in first.");

  const profileSnap = await db.doc(`users/${uid}`).get();
  if (!profileSnap.exists) throw new HttpsError("permission-denied", "Active equipment access is required.");
  const actor = requireEquipmentActorProfile(uid, profileSnap.data(), ROLES,
    "Active equipment access is required.");
  const equipmentSnap = await db.doc(`equipment/${equipmentId}`).get();
  if (!equipmentSnap.exists) throw new HttpsError("not-found", "Equipment not found.");

  const isManager = EQUIPMENT_ASSURANCE_MANAGERS.includes(actor.role);
  const isTechnical = EQUIPMENT_TECHNICAL_ROLES.includes(actor.role);
  const qualificationSnap = await db.doc(`equipmentQualifications/${uid}`).get();
  const ownQualification = qualificationSnap.exists ? qualificationSnap.data() : {};
  const canView = {
    commissioning: isManager || isTechnical,
    calibration: isManager || (isTechnical
      && (ownQualification.calibratorStatus === "active" || ownQualification.reviewerStatus === "active")),
    maintenance: EQUIPMENT_MAINTENANCE_ROLES.includes(actor.role),
    faults: EQUIPMENT_MAINTENANCE_ROLES.includes(actor.role),
    inspections: EQUIPMENT_SAFETY_ROLES.includes(actor.role),
    holds: EQUIPMENT_SAFETY_ROLES.includes(actor.role)
  };
  const collections = {
    commissioning: "equipmentCommissioningRecords",
    calibration: "equipmentCalibrationRecords",
    maintenance: "equipmentMaintenanceRecords",
    faults: "equipmentServiceRecords",
    inspections: "equipmentSafetyInspections",
    holds: "equipmentSafetyHolds"
  };
  const entries = await Promise.all(Object.entries(collections)
    .filter(([category]) => canView[category])
    .map(async ([category, collectionName]) => {
      const snapshot = await db.collection(collectionName).where("equipmentId", "==", equipmentId).get();
      return [category, snapshot.docs.map(item => ({ ...item.data(), id: item.id }))];
    }));
  const qualificationRecords = isManager
    ? (await db.collection("equipmentQualifications").get()).docs
      .map(item => ({ ...item.data(), id: item.id }))
    : [];
  return {
    records: Object.fromEntries(entries),
    ownQualification,
    qualificationRecords
  };
});

exports.getDashboardSummary = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set());
  const uid = req.auth && req.auth.uid;
  if (typeof uid !== "string" || !uid) throw new HttpsError("unauthenticated", "Sign in first.");
  const profileSnap = await db.doc(`users/${uid}`).get();
  if (!profileSnap.exists) throw new HttpsError("permission-denied", "Active dashboard access is required.");
  requireEquipmentActorProfile(uid, profileSnap.data(), ROLES, "Active dashboard access is required.");

  const equipmentSnap = await db.collection("equipment").get();
  let operational = 0;
  let attention = 0;
  for (const item of equipmentSnap.docs) {
    const equipment = item.data();
    const operationalNow = equipment.lifecycleStatus === "active" && equipment.operationalStatus === "operational";
    if (operationalNow) operational++;
    if (!operationalNow
      || (equipment.calibrationRequired === true && equipment.calibrationStatus !== "current")) attention++;
  }
  return {
    equipment: {
      total: equipmentSnap.docs.length,
      operational,
      attention
    }
  };
});

exports.setEquipmentCalibrationRequirement = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["equipmentId", "required", "expectedVersion"]));
  const equipmentId = validateEquipmentObjectId(data.equipmentId, "Equipment ID");
  const expectedVersion = expectedEquipmentVersion(data.expectedVersion);
  if (typeof data.required !== "boolean") throw new HttpsError("invalid-argument", "required must be true or false.");
  const auditRef = db.collection("auditLogs").doc();
  let response;
  await db.runTransaction(async tx => {
    const actor = await requireEquipmentActorInTransaction(tx, req, EQUIPMENT_ASSURANCE_MANAGERS,
      "Only active administrators and directors may change calibration requirements.");
    const { ref, equipment, nextVersion } = await requireEquipmentAndVersion(tx, equipmentId, expectedVersion);
    const oldValue = equipment.calibrationRequired === true;
    if (oldValue === data.required) { response = { equipmentId, required: oldValue, version: equipment.version, unchanged: true }; return; }
    const timestamp = FieldValue.serverTimestamp();
    tx.update(ref, { calibrationRequired: data.required,
      calibrationStatus: data.required ? (equipment.calibrationStatus || "due") : "not_required",
      calibrationRequirementUpdatedBy: actor.uid, calibrationRequirementUpdatedAt: timestamp,
      updatedBy: actor.uid, updatedAt: timestamp, version: nextVersion });
    tx.create(auditRef, auditRecord(req, "equipment.calibration.requirement", "equipment", equipmentId,
      { oldValue, newValue: data.required, version: nextVersion }, actor.role));
    response = { equipmentId, required: data.required, version: nextVersion };
  });
  return response;
});

exports.submitEquipmentCalibration = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["equipmentId", "calibrationDate", "nextDueDate", "outcome", "notes", "expectedVersion"]));
  const equipmentId = validateEquipmentObjectId(data.equipmentId, "Equipment ID");
  const calibrationDate = equipmentDay(data.calibrationDate, "Calibration date");
  const nextDueAt = equipmentDay(data.nextDueDate, "Next due date", "23:59");
  if (bookingTimeMillis(calibrationDate, "Calibration date") > Date.now()
    || bookingTimeMillis(nextDueAt, "Next due date") <= bookingTimeMillis(calibrationDate, "Calibration date")) {
    throw new HttpsError("invalid-argument", "Calibration date must not be in the future and next due date must be later.");
  }
  if (!["passed", "failed"].includes(data.outcome)) throw new HttpsError("invalid-argument", "Calibration outcome must be passed or failed.");
  const notes = equipmentText(data.notes, 2000, "Calibration notes", data.outcome === "failed");
  const expectedVersion = expectedEquipmentVersion(data.expectedVersion);
  const recordRef = db.collection("equipmentCalibrationRecords").doc(crypto.randomUUID());
  const qualificationRefPath = (uid) => db.doc(`equipmentQualifications/${uid}`);
  const eventRef = equipmentEvent("equipmentCalibrationEvents");
  const auditRef = db.collection("auditLogs").doc();
  let response;
  await db.runTransaction(async tx => {
    const actor = await requireEquipmentActorInTransaction(tx, req, EQUIPMENT_TECHNICAL_ROLES,
      "Active technical staff access is required to perform calibrations.");
    const { ref, equipment, nextVersion } = await requireEquipmentAndVersion(tx, equipmentId, expectedVersion);
    const qualificationSnap = await tx.get(qualificationRefPath(actor.uid));
    if (!qualificationSnap.exists || qualificationSnap.data().calibratorStatus !== "active") {
      throw new HttpsError("permission-denied", "An active calibrator qualification is required.");
    }
    if (!["commissioning", "active"].includes(equipment.lifecycleStatus)) throw new HttpsError("failed-precondition", "Calibration is not available for retired equipment.");
    const timestamp = FieldValue.serverTimestamp();
    const state = data.outcome === "passed" ? "pending_review" : "failed";
    tx.create(recordRef, { equipmentId, calibrationDate, nextDueAt, outcome: data.outcome, notes: notes || null,
      state, reviewStatus: "pending", performedBy: actor.uid, performerRole: actor.role,
      performedAt: timestamp, version: 1 });
    tx.update(ref, { calibrationStatus: state === "failed" ? "failed" : "pending_review",
      calibrationRecordId: recordRef.id, calibrationDate, calibrationNextDueAt: nextDueAt,
      updatedBy: actor.uid, updatedAt: timestamp, version: nextVersion });
    tx.create(eventRef, { equipmentId, recordId: recordRef.id, type: "calibration_submitted",
      outcome: data.outcome, actorUid: actor.uid, actorRole: actor.role, createdAt: timestamp });
    tx.create(auditRef, auditRecord(req, "equipment.calibration.submit", "equipmentCalibrationRecords", recordRef.id,
      { equipmentId, outcome: data.outcome, state, version: nextVersion }, actor.role));
    response = { equipmentId, calibrationId: recordRef.id, state, version: nextVersion };
  });
  return response;
});

exports.reviewEquipmentCalibration = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["calibrationId", "decision", "notes"]));
  const calibrationId = validateEquipmentObjectId(data.calibrationId, "Calibration ID");
  if (!["accept", "reject"].includes(data.decision)) throw new HttpsError("invalid-argument", "Decision must be accept or reject.");
  const notes = equipmentText(data.notes, 2000, "Review notes", data.decision === "reject");
  const recordRef = db.doc(`equipmentCalibrationRecords/${calibrationId}`);
  const auditRef = db.collection("auditLogs").doc();
  const eventRef = equipmentEvent("equipmentCalibrationEvents");
  let response;
  await db.runTransaction(async tx => {
    const reviewer = await requireEquipmentActorInTransaction(tx, req, EQUIPMENT_TECHNICAL_ROLES,
      "Active qualified reviewers are required.");
    const recordSnap = await tx.get(recordRef);
    if (!recordSnap.exists) throw new HttpsError("not-found", "Calibration record not found.");
    const record = recordSnap.data();
    if (record.performedBy === reviewer.uid) throw new HttpsError("permission-denied", "A person cannot review their own calibration.");
    if (record.reviewStatus !== "pending" || !["pending_review", "failed"].includes(record.state)) throw new HttpsError("failed-precondition", "This calibration is not awaiting review.");
    const equipmentRef = db.doc(`equipment/${record.equipmentId}`);
    const [qualificationSnap, equipmentSnap] = await Promise.all([
      tx.get(db.doc(`equipmentQualifications/${reviewer.uid}`)), tx.get(equipmentRef)
    ]);
    if (!qualificationSnap.exists || qualificationSnap.data().reviewerStatus !== "active") throw new HttpsError("permission-denied", "An active calibration reviewer qualification is required.");
    if (!equipmentSnap.exists || equipmentSnap.data().calibrationRecordId !== calibrationId) throw new HttpsError("failed-precondition", "A newer calibration superseded this record.");
    const equipment = equipmentSnap.data();
    const nextVersion = nextEquipmentVersion(equipment);
    const dueAt = bookingTimeMillis(record.nextDueAt, "Next calibration due date");
    const accepted = data.decision === "accept" && record.outcome === "passed";
    const equipmentStatus = accepted ? (dueAt > Date.now() ? "current" : "overdue") : "failed";
    const timestamp = FieldValue.serverTimestamp();
    tx.update(recordRef, { state: accepted ? "approved" : "failed", reviewStatus: data.decision === "accept" ? "approved" : "rejected",
      reviewNotes: notes || null, reviewedBy: reviewer.uid, reviewerRole: reviewer.role,
      reviewedAt: timestamp, version: bookingVersion(record.version) });
    tx.update(equipmentRef, { calibrationStatus: equipmentStatus, calibrationReviewedBy: reviewer.uid,
      calibrationReviewedAt: timestamp, updatedBy: reviewer.uid, updatedAt: timestamp, version: nextVersion });
    tx.create(eventRef, { equipmentId: record.equipmentId, recordId: calibrationId, type: "calibration_reviewed",
      decision: data.decision, resultingStatus: equipmentStatus, actorUid: reviewer.uid, actorRole: reviewer.role, createdAt: timestamp });
    tx.create(auditRef, auditRecord(req, "equipment.calibration.review", "equipmentCalibrationRecords", calibrationId,
      { equipmentId: record.equipmentId, outcome: record.outcome, decision: data.decision, resultingStatus: equipmentStatus, version: nextVersion }, reviewer.role));
    response = { calibrationId, state: accepted ? "approved" : "failed", calibrationStatus: equipmentStatus, version: nextVersion };
  });
  return response;
});

function underlyingOperationalStatus(equipment, controls, baseStatus = null) {
  return operationalFromControls(equipment, controls, baseStatus || equipment.baseOperationalStatus);
}

function countPatch(equipment, controls, baseStatus = null) {
  const prior = equipmentControls(equipment);
  const storedBase = baseStatus || equipment.baseOperationalStatus;
  const observedBase = prior.safety + prior.maintenance + prior.faults === 0
    ? equipment.operationalStatus : "operational";
  const candidate = storedBase || observedBase;
  const base = ["operational", "out_of_service", "unserviceable"].includes(candidate)
    ? candidate : "out_of_service";
  return { activeSafetyHoldCount: controls.safety, activeMaintenanceCount: controls.maintenance,
    openServiceFaultCount: controls.faults, baseOperationalStatus: base,
    operationalStatus: underlyingOperationalStatus(equipment, controls, base) };
}

function incrementVersionedRecord(record, label) {
  if (!Number.isSafeInteger(record.version) || record.version < 1 || !Number.isSafeInteger(record.version + 1)) {
    throw new HttpsError("failed-precondition", `${label} version is invalid or exhausted; manual repair is required.`);
  }
  return record.version + 1;
}

exports.scheduleEquipmentMaintenance = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["equipmentId", "expectedVersion", "maintenanceType", "scheduledFor", "description"]));
  const equipmentId = validateEquipmentObjectId(data.equipmentId, "Equipment ID");
  const expectedVersion = expectedEquipmentVersion(data.expectedVersion);
  if (!["preventive", "corrective"].includes(data.maintenanceType)) throw new HttpsError("invalid-argument", "Maintenance type must be preventive or corrective.");
  const scheduledFor = localTimeParts(data.scheduledFor, "Maintenance schedule");
  if (bookingTimeMillis(scheduledFor, "Maintenance schedule") <= Date.now()) throw new HttpsError("invalid-argument", "Maintenance must be scheduled in the future.");
  const description = equipmentText(data.description, 2000, "Maintenance description", true);
  const recordRef = db.collection("equipmentMaintenanceRecords").doc(crypto.randomUUID());
  const eventRef = equipmentEvent("equipmentMaintenanceEvents");
  const auditRef = db.collection("auditLogs").doc();
  let response;
  await db.runTransaction(async tx => {
    const actor = await requireEquipmentActorInTransaction(tx, req, EQUIPMENT_MAINTENANCE_ROLES,
      "Active equipment maintenance access is required.");
    const { equipment, nextVersion } = await requireEquipmentAndVersion(tx, equipmentId, expectedVersion);
    if (! ["active", "commissioning"].includes(equipment.lifecycleStatus)) throw new HttpsError("failed-precondition", "Maintenance cannot be scheduled for retired equipment.");
    const timestamp = FieldValue.serverTimestamp();
    tx.create(recordRef, { equipmentId, maintenanceType: data.maintenanceType, scheduledFor,
      description, state: "scheduled", version: 1, createdBy: actor.uid, createdRole: actor.role,
      createdAt: timestamp, updatedAt: timestamp });
    tx.update(db.doc(`equipment/${equipmentId}`), { updatedBy: actor.uid, updatedAt: timestamp, version: nextVersion });
    tx.create(eventRef, { equipmentId, recordId: recordRef.id, type: "scheduled", scheduledFor,
      actorUid: actor.uid, actorRole: actor.role, createdAt: timestamp });
    tx.create(auditRef, auditRecord(req, "equipment.maintenance.schedule", "equipmentMaintenanceRecords", recordRef.id,
      { equipmentId, maintenanceType: data.maintenanceType, scheduledFor, version: nextVersion }, actor.role));
    response = { equipmentId, maintenanceId: recordRef.id, state: "scheduled", version: nextVersion };
  });
  return response;
});

exports.startEquipmentMaintenance = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["maintenanceId", "expectedVersion"]));
  const maintenanceId = validateEquipmentObjectId(data.maintenanceId, "Maintenance ID");
  const expectedVersion = expectedEquipmentVersion(data.expectedVersion);
  const recordRef = db.doc(`equipmentMaintenanceRecords/${maintenanceId}`);
  const auditRef = db.collection("auditLogs").doc();
  const eventRef = equipmentEvent("equipmentMaintenanceEvents");
  let response;
  await db.runTransaction(async tx => {
    const actor = await requireEquipmentActorInTransaction(tx, req, [...EQUIPMENT_ASSURANCE_MANAGERS, ...EQUIPMENT_TECHNICAL_ROLES],
      "Active technical maintenance access is required.");
    const recordSnap = await tx.get(recordRef);
    if (!recordSnap.exists) throw new HttpsError("not-found", "Maintenance record not found.");
    const record = recordSnap.data();
    if (record.version !== expectedVersion || record.state !== "scheduled") throw new HttpsError("failed-precondition", "Only the current scheduled maintenance record can be started.");
    const equipmentRef = db.doc(`equipment/${record.equipmentId}`);
    const equipmentSnap = await tx.get(equipmentRef);
    if (!equipmentSnap.exists) throw new HttpsError("not-found", "Equipment not found.");
    const equipment = equipmentSnap.data();
    const controls = equipmentControls(equipment);
    const activeQuery = db.collection("equipmentMaintenanceRecords").where("equipmentId", "==", record.equipmentId);
    const activeSnap = await tx.get(activeQuery);
    if (controls.maintenance > 0 || activeSnap.docs.some(item => item.id !== maintenanceId && ["in_progress", "pending_verification"].includes(item.data().state))) {
      throw new HttpsError("failed-precondition", "Another maintenance job is already active for this equipment.");
    }
    const timestamp = FieldValue.serverTimestamp();
    controls.maintenance++;
    const nextEquipmentVer = nextEquipmentVersion(equipment);
    tx.update(recordRef, { state: "in_progress", startedBy: actor.uid, startedRole: actor.role,
      startedAt: timestamp, updatedAt: timestamp, version: incrementVersionedRecord(record, "Maintenance") });
    tx.update(equipmentRef, { ...countPatch(equipment, controls), updatedBy: actor.uid,
      updatedAt: timestamp, version: nextEquipmentVer });
    tx.create(eventRef, { equipmentId: record.equipmentId, recordId: maintenanceId, type: "started",
      actorUid: actor.uid, actorRole: actor.role, createdAt: timestamp });
    tx.create(auditRef, auditRecord(req, "equipment.maintenance.start", "equipmentMaintenanceRecords", maintenanceId,
      { equipmentId: record.equipmentId, oldState: record.state, newState: "in_progress", version: nextEquipmentVer }, actor.role));
    response = { maintenanceId, state: "in_progress", operationalStatus: operationalFromControls(equipment, controls), version: nextEquipmentVer };
  });
  return response;
});

exports.completeEquipmentMaintenance = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["maintenanceId", "expectedVersion", "completionNotes"]));
  const maintenanceId = validateEquipmentObjectId(data.maintenanceId, "Maintenance ID");
  const expectedVersion = expectedEquipmentVersion(data.expectedVersion);
  const completionNotes = equipmentText(data.completionNotes, 2000, "Completion notes", true);
  const recordRef = db.doc(`equipmentMaintenanceRecords/${maintenanceId}`);
  const eventRef = equipmentEvent("equipmentMaintenanceEvents");
  const auditRef = db.collection("auditLogs").doc();
  let response;
  await db.runTransaction(async tx => {
    const actor = await requireEquipmentActorInTransaction(tx, req, [...EQUIPMENT_ASSURANCE_MANAGERS, ...EQUIPMENT_TECHNICAL_ROLES],
      "Active technical maintenance access is required.");
    const recordSnap = await tx.get(recordRef);
    if (!recordSnap.exists) throw new HttpsError("not-found", "Maintenance record not found.");
    const record = recordSnap.data();
    if (record.version !== expectedVersion || record.state !== "in_progress") throw new HttpsError("failed-precondition", "Only active maintenance can be completed.");
    const timestamp = FieldValue.serverTimestamp();
    tx.update(recordRef, { state: "pending_verification", completionNotes, completedBy: actor.uid,
      completedRole: actor.role, completedAt: timestamp, updatedAt: timestamp,
      version: incrementVersionedRecord(record, "Maintenance") });
    tx.create(eventRef, { equipmentId: record.equipmentId, recordId: maintenanceId, type: "completed_pending_verification",
      actorUid: actor.uid, actorRole: actor.role, createdAt: timestamp });
    tx.create(auditRef, auditRecord(req, "equipment.maintenance.complete", "equipmentMaintenanceRecords", maintenanceId,
      { equipmentId: record.equipmentId, state: "pending_verification" }, actor.role));
    response = { maintenanceId, state: "pending_verification" };
  });
  return response;
});

exports.verifyEquipmentMaintenance = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["maintenanceId", "expectedVersion", "decision", "verificationNotes"]));
  const maintenanceId = validateEquipmentObjectId(data.maintenanceId, "Maintenance ID");
  const expectedVersion = expectedEquipmentVersion(data.expectedVersion);
  if (!["pass", "fail"].includes(data.decision)) throw new HttpsError("invalid-argument", "Verification decision must be pass or fail.");
  const notes = equipmentText(data.verificationNotes, 2000, "Verification notes", data.decision === "fail");
  const recordRef = db.doc(`equipmentMaintenanceRecords/${maintenanceId}`);
  const auditRef = db.collection("auditLogs").doc();
  const eventRef = equipmentEvent("equipmentMaintenanceEvents");
  let response;
  await db.runTransaction(async tx => {
    const actor = await requireEquipmentActorInTransaction(tx, req, EQUIPMENT_MAINTENANCE_ROLES,
      "Active maintenance verification access is required.");
    const recordSnap = await tx.get(recordRef);
    if (!recordSnap.exists) throw new HttpsError("not-found", "Maintenance record not found.");
    const record = recordSnap.data();
    if (record.version !== expectedVersion || record.state !== "pending_verification") throw new HttpsError("failed-precondition", "Only completed maintenance awaiting verification can be closed.");
    if (actor.uid === record.completedBy) throw new HttpsError("permission-denied", "The person completing maintenance cannot verify their own work.");
    const equipmentRef = db.doc(`equipment/${record.equipmentId}`);
    const equipmentSnap = await tx.get(equipmentRef);
    if (!equipmentSnap.exists) throw new HttpsError("not-found", "Equipment not found.");
    const equipment = equipmentSnap.data();
    const controls = equipmentControls(equipment);
    if (controls.maintenance < 1) throw new HttpsError("failed-precondition", "Equipment maintenance counter is inconsistent; manual repair is required.");
    controls.maintenance--;
    const baseStatus = data.decision === "pass" ? equipment.baseOperationalStatus : "out_of_service";
    const timestamp = FieldValue.serverTimestamp();
    const state = data.decision === "pass" ? "completed" : "failed_verification";
    const nextEquipmentVer = nextEquipmentVersion(equipment);
    tx.update(recordRef, { state, verificationDecision: data.decision, verificationNotes: notes || null,
      verifiedBy: actor.uid, verifiedRole: actor.role, verifiedAt: timestamp, updatedAt: timestamp,
      version: incrementVersionedRecord(record, "Maintenance") });
    tx.update(equipmentRef, { ...countPatch(equipment, controls, baseStatus), updatedBy: actor.uid,
      updatedAt: timestamp, version: nextEquipmentVer });
    tx.create(eventRef, { equipmentId: record.equipmentId, recordId: maintenanceId, type: "verified",
      decision: data.decision, actorUid: actor.uid, actorRole: actor.role, createdAt: timestamp });
    tx.create(auditRef, auditRecord(req, "equipment.maintenance.verify", "equipmentMaintenanceRecords", maintenanceId,
      { equipmentId: record.equipmentId, oldState: record.state, newState: state, decision: data.decision,
        operationalStatus: operationalFromControls(equipment, controls, baseStatus), version: nextEquipmentVer }, actor.role));
    response = { maintenanceId, state, operationalStatus: operationalFromControls(equipment, controls, baseStatus), version: nextEquipmentVer };
  });
  return response;
});

exports.reportEquipmentFault = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["equipmentId", "expectedVersion", "severity", "description"]));
  const equipmentId = validateEquipmentObjectId(data.equipmentId, "Equipment ID");
  const expectedVersion = expectedEquipmentVersion(data.expectedVersion);
  if (!["low", "medium", "high", "critical"].includes(data.severity)) throw new HttpsError("invalid-argument", "Fault severity is invalid.");
  const description = equipmentText(data.description, 2000, "Fault description", true);
  const recordRef = db.collection("equipmentServiceRecords").doc(crypto.randomUUID());
  const eventRef = equipmentEvent("equipmentMaintenanceEvents");
  const auditRef = db.collection("auditLogs").doc();
  let response;
  await db.runTransaction(async tx => {
    const actor = await requireEquipmentActorInTransaction(tx, req, ROLES, "An active account is required to report an equipment fault.");
    const { ref, equipment, nextVersion } = await requireEquipmentAndVersion(tx, equipmentId, expectedVersion);
    const controls = equipmentControls(equipment);
    controls.faults++;
    const timestamp = FieldValue.serverTimestamp();
    tx.create(recordRef, { equipmentId, kind: "fault", severity: data.severity, description,
      state: "open", reportedBy: actor.uid, reportedRole: actor.role, reportedAt: timestamp,
      version: 1, updatedAt: timestamp });
    tx.update(ref, { ...countPatch(equipment, controls), updatedBy: actor.uid, updatedAt: timestamp, version: nextVersion });
    tx.create(eventRef, { equipmentId, recordId: recordRef.id, type: "fault_reported", severity: data.severity,
      actorUid: actor.uid, actorRole: actor.role, createdAt: timestamp });
    tx.create(auditRef, auditRecord(req, "equipment.fault.report", "equipmentServiceRecords", recordRef.id,
      { equipmentId, severity: data.severity, operationalStatus: operationalFromControls(equipment, controls), version: nextVersion }, actor.role));
    response = { equipmentId, faultId: recordRef.id, state: "open", operationalStatus: operationalFromControls(equipment, controls), version: nextVersion };
  });
  return response;
});

exports.resolveEquipmentFault = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["faultId", "expectedVersion", "resolution"]));
  const faultId = validateEquipmentObjectId(data.faultId, "Fault ID");
  const expectedVersion = expectedEquipmentVersion(data.expectedVersion);
  const resolution = equipmentText(data.resolution, 2000, "Resolution", true);
  const recordRef = db.doc(`equipmentServiceRecords/${faultId}`);
  const auditRef = db.collection("auditLogs").doc();
  const eventRef = equipmentEvent("equipmentMaintenanceEvents");
  let response;
  await db.runTransaction(async tx => {
    const actor = await requireEquipmentActorInTransaction(tx, req, EQUIPMENT_MAINTENANCE_ROLES,
      "Active technical service access is required to resolve equipment faults.");
    const recordSnap = await tx.get(recordRef);
    if (!recordSnap.exists) throw new HttpsError("not-found", "Fault record not found.");
    const record = recordSnap.data();
    if (record.version !== expectedVersion || record.state !== "open" || record.kind !== "fault") throw new HttpsError("failed-precondition", "Only an open fault can be resolved.");
    const equipmentRef = db.doc(`equipment/${record.equipmentId}`);
    const equipmentSnap = await tx.get(equipmentRef);
    if (!equipmentSnap.exists) throw new HttpsError("not-found", "Equipment not found.");
    const equipment = equipmentSnap.data();
    const controls = equipmentControls(equipment);
    if (controls.faults < 1) throw new HttpsError("failed-precondition", "Equipment fault counter is inconsistent; manual repair is required.");
    controls.faults--;
    const timestamp = FieldValue.serverTimestamp();
    const nextVersion = nextEquipmentVersion(equipment);
    tx.update(recordRef, { state: "resolved", resolution, resolvedBy: actor.uid, resolvedRole: actor.role,
      resolvedAt: timestamp, updatedAt: timestamp, version: incrementVersionedRecord(record, "Fault") });
    tx.update(equipmentRef, { ...countPatch(equipment, controls), updatedBy: actor.uid, updatedAt: timestamp, version: nextVersion });
    tx.create(eventRef, { equipmentId: record.equipmentId, recordId: faultId, type: "fault_resolved",
      actorUid: actor.uid, actorRole: actor.role, createdAt: timestamp });
    tx.create(auditRef, auditRecord(req, "equipment.fault.resolve", "equipmentServiceRecords", faultId,
      { equipmentId: record.equipmentId, resolution, operationalStatus: operationalFromControls(equipment, controls), version: nextVersion }, actor.role));
    response = { faultId, state: "resolved", operationalStatus: operationalFromControls(equipment, controls), version: nextVersion };
  });
  return response;
});

exports.recordEquipmentSafetyInspection = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["equipmentId", "expectedVersion", "outcome", "findings"]));
  const equipmentId = validateEquipmentObjectId(data.equipmentId, "Equipment ID");
  const expectedVersion = expectedEquipmentVersion(data.expectedVersion);
  if (!["passed", "failed"].includes(data.outcome)) throw new HttpsError("invalid-argument", "Inspection outcome must be passed or failed.");
  const findings = equipmentText(data.findings, 2000, "Inspection findings", data.outcome === "failed");
  const recordRef = db.collection("equipmentSafetyInspections").doc(crypto.randomUUID());
  const holdRef = data.outcome === "failed" ? db.collection("equipmentSafetyHolds").doc(crypto.randomUUID()) : null;
  const eventRef = equipmentEvent("equipmentSafetyEvents");
  const auditRef = db.collection("auditLogs").doc();
  let response;
  await db.runTransaction(async tx => {
    const actor = await requireEquipmentActorInTransaction(tx, req, EQUIPMENT_SAFETY_ROLES,
      "Active safety officer, administrator, or director access is required.");
    const { ref, equipment, nextVersion } = await requireEquipmentAndVersion(tx, equipmentId, expectedVersion);
    const controls = equipmentControls(equipment);
    if (holdRef) controls.safety++;
    const timestamp = FieldValue.serverTimestamp();
    tx.create(recordRef, { equipmentId, outcome: data.outcome, findings: findings || null,
      inspectorUid: actor.uid, inspectorRole: actor.role, inspectedAt: timestamp, version: 1,
      ...(holdRef ? { holdId: holdRef.id } : {}) });
    if (holdRef) tx.create(holdRef, { equipmentId, source: "failed_inspection", inspectionId: recordRef.id,
      reason: findings, state: "active", appliedBy: actor.uid, appliedRole: actor.role,
      appliedAt: timestamp, version: 1, updatedAt: timestamp });
    tx.update(ref, { ...(holdRef ? countPatch(equipment, controls) : {}), updatedBy: actor.uid,
      updatedAt: timestamp, version: nextVersion });
    tx.create(eventRef, { equipmentId, recordId: recordRef.id, holdId: holdRef?.id || null,
      type: "inspection_recorded", outcome: data.outcome, actorUid: actor.uid, actorRole: actor.role, createdAt: timestamp });
    tx.create(auditRef, auditRecord(req, "equipment.safety.inspect", "equipmentSafetyInspections", recordRef.id,
      { equipmentId, outcome: data.outcome, holdId: holdRef?.id || null, version: nextVersion }, actor.role));
    response = { equipmentId, inspectionId: recordRef.id, outcome: data.outcome, holdId: holdRef?.id || null, version: nextVersion };
  });
  return response;
});

exports.applyEquipmentSafetyHold = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["equipmentId", "expectedVersion", "reason"]));
  const equipmentId = validateEquipmentObjectId(data.equipmentId, "Equipment ID");
  const expectedVersion = expectedEquipmentVersion(data.expectedVersion);
  const reason = equipmentText(data.reason, 2000, "Safety hold reason", true);
  const holdRef = db.collection("equipmentSafetyHolds").doc(crypto.randomUUID());
  const eventRef = equipmentEvent("equipmentSafetyEvents");
  const auditRef = db.collection("auditLogs").doc();
  let response;
  await db.runTransaction(async tx => {
    const actor = await requireEquipmentActorInTransaction(tx, req, EQUIPMENT_SAFETY_ROLES,
      "Active safety officer, administrator, or director access is required.");
    const { ref, equipment, nextVersion } = await requireEquipmentAndVersion(tx, equipmentId, expectedVersion);
    const controls = equipmentControls(equipment);
    controls.safety++;
    const timestamp = FieldValue.serverTimestamp();
    tx.create(holdRef, { equipmentId, source: "manual", reason, state: "active", appliedBy: actor.uid,
      appliedRole: actor.role, appliedAt: timestamp, version: 1, updatedAt: timestamp });
    tx.update(ref, { ...countPatch(equipment, controls), updatedBy: actor.uid, updatedAt: timestamp, version: nextVersion });
    tx.create(eventRef, { equipmentId, holdId: holdRef.id, type: "hold_applied", reason,
      actorUid: actor.uid, actorRole: actor.role, createdAt: timestamp });
    tx.create(auditRef, auditRecord(req, "equipment.safety.hold.apply", "equipmentSafetyHolds", holdRef.id,
      { equipmentId, reason, activeSafetyHoldCount: controls.safety, version: nextVersion }, actor.role));
    response = { equipmentId, holdId: holdRef.id, state: "active", operationalStatus: "safety_hold", version: nextVersion };
  });
  return response;
});

exports.releaseEquipmentSafetyHold = onCall(async req => {
  const data = requestData(req);
  rejectFields(data, new Set(["holdId", "expectedVersion", "verificationOutcome", "verification", "reason"]));
  const holdId = validateEquipmentObjectId(data.holdId, "Safety hold ID");
  const expectedVersion = expectedEquipmentVersion(data.expectedVersion);
  if (!["safe", "unsafe"].includes(data.verificationOutcome)) throw new HttpsError("invalid-argument", "Verification outcome must be safe or unsafe.");
  const verification = equipmentText(data.verification, 2000, "Release verification", true);
  const reason = equipmentText(data.reason, 1000, "Release reason", true);
  const holdRef = db.doc(`equipmentSafetyHolds/${holdId}`);
  const auditRef = db.collection("auditLogs").doc();
  const eventRef = equipmentEvent("equipmentSafetyEvents");
  let response;
  await db.runTransaction(async tx => {
    const actor = await requireEquipmentActorInTransaction(tx, req, EQUIPMENT_SAFETY_ROLES,
      "Active safety officer, administrator, or director access is required.");
    const holdSnap = await tx.get(holdRef);
    if (!holdSnap.exists) throw new HttpsError("not-found", "Safety hold not found.");
    const hold = holdSnap.data();
    if (hold.state !== "active" || hold.version < 1) throw new HttpsError("failed-precondition", "Only an active safety hold can be released.");
    const equipmentRef = db.doc(`equipment/${hold.equipmentId}`);
    const equipmentSnap = await tx.get(equipmentRef);
    if (!equipmentSnap.exists) throw new HttpsError("not-found", "Equipment not found.");
    const equipment = equipmentSnap.data();
    if (equipment.version !== expectedVersion) throw new HttpsError("failed-precondition", "Equipment changed; refresh it before releasing the hold.");
    const controls = equipmentControls(equipment);
    if (controls.safety < 1) throw new HttpsError("failed-precondition", "Equipment safety-hold counter is inconsistent; manual repair is required.");
    controls.safety--;
    const baseStatus = data.verificationOutcome === "safe" ? equipment.baseOperationalStatus : "out_of_service";
    const timestamp = FieldValue.serverTimestamp();
    const equipmentVersion = nextEquipmentVersion(equipment);
    tx.update(holdRef, { state: "released", verificationOutcome: data.verificationOutcome,
      verification, releaseReason: reason, releasedBy: actor.uid, releasedRole: actor.role,
      releasedAt: timestamp, updatedAt: timestamp, version: incrementVersionedRecord(hold, "Safety hold") });
    tx.update(equipmentRef, { ...countPatch(equipment, controls, baseStatus), updatedBy: actor.uid,
      updatedAt: timestamp, version: equipmentVersion });
    tx.create(eventRef, { equipmentId: hold.equipmentId, holdId, type: "hold_released",
      verificationOutcome: data.verificationOutcome, reason, actorUid: actor.uid, actorRole: actor.role, createdAt: timestamp });
    tx.create(auditRef, auditRecord(req, "equipment.safety.hold.release", "equipmentSafetyHolds", holdId,
      { equipmentId: hold.equipmentId, verificationOutcome: data.verificationOutcome,
        reason, operationalStatus: operationalFromControls(equipment, controls, baseStatus), version: equipmentVersion }, actor.role));
    response = { equipmentId: hold.equipmentId, holdId, state: "released",
      operationalStatus: operationalFromControls(equipment, controls, baseStatus), version: equipmentVersion };
  });
  return response;
});

const operationCollection = () => db.collection("adminOperations");
const reconciliationCollection = () => db.collection("adminReconciliations");
const passwordSetupEmailCollection = () => db.collection("passwordSetupEmailOperations");
const sequenceRef = db.doc("system/adminOperationSequence");
const workerLockRef = db.doc("system/adminOperationWorker");

async function enqueueUserChange(req, { uid, field, value, action, actorRole }) {
  const operationId = crypto.randomUUID();
  const operationRef = operationCollection().doc(operationId);
  const auditRef = db.collection("auditLogs").doc();
  const profileRef = db.doc(`users/${uid}`);
  let result;

  await runAdminOperationStage("firestore_user_change_enqueue", () => db.runTransaction(async tx => {
    const profileSnap = await tx.get(profileRef);
    if (!profileSnap.exists) throw new HttpsError("not-found", "User not found.");
    const profileData = profileSnap.data();
    const current = profileState(profileData);
    if (current[field] === value) {
      result = { unchanged: true, state: current };
      return;
    }
    const sequenceSnap = await tx.get(sequenceRef);
    const previousSequence = sequenceSnap.exists ? sequenceSnap.data().value : 0;
    if (!Number.isSafeInteger(previousSequence) || previousSequence < 0) {
      throw new HttpsError("failed-precondition", "Operation sequence is invalid; manual reconciliation is required.");
    }
    const sequence = previousSequence + 1;
    const recentIds = Array.isArray(profileData.recentAdminOperationIds)
      ? profileData.recentAdminOperationIds.filter(id => typeof id === "string" && OPERATION_ID_RE.test(id))
      : [];
    if (typeof profileData.lastAdminOperationId === "string" && OPERATION_ID_RE.test(profileData.lastAdminOperationId)) {
      recentIds.push(profileData.lastAdminOperationId);
    }
    const recentAdminOperationIds = [...new Set(recentIds.filter(id => id !== operationId)), operationId].slice(-20);
    const nextState = { ...current, [field]: value };
    const oldValue = current[field];
    tx.set(sequenceRef, { value: sequence, updatedAt: FieldValue.serverTimestamp() });
    tx.update(profileRef, {
      [field]: value,
      lastAdminOperationId: operationId,
      lastAdminOperationSequence: sequence,
      recentAdminOperationIds,
      updatedAt: FieldValue.serverTimestamp()
    });
    tx.create(operationRef, {
      operationId, sequence, targetUid: uid,
      type: field === "role" ? "role" : "status",
      from: oldValue, to: value, state: "pending", attempts: 0,
      actorUid: req.auth.uid,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    tx.set(auditRef, auditRecord(req, action, "users", uid, {
      from: oldValue, to: value, operationId, sequence
    }, actorRole));
    result = { unchanged: false, operationId, sequence, state: nextState };
  }));
  return result;
}

async function acquireOperationLease(ownerId) {
  return db.runTransaction(async tx => {
    const snap = await tx.get(workerLockRef);
    const data = snap.exists ? snap.data() : {};
    const expiresAt = data.leaseExpiresAt;
    if (data.ownerId && expiresAt && expiresAt.toMillis() > Date.now()) return null;
    if (snap.exists && (!Number.isSafeInteger(data.generation) || data.generation < 0 || data.generation >= Number.MAX_SAFE_INTEGER)) {
      throw new Error("worker generation is invalid; manual reconciliation is required");
    }
    const generation = snap.exists ? data.generation + 1 : 1;
    tx.set(workerLockRef, {
      ownerId,
      generation,
      leaseExpiresAt: Timestamp.fromMillis(Date.now() + OPERATION_LEASE_MS),
      updatedAt: FieldValue.serverTimestamp()
    });
    return generation;
  });
}

async function ownsOperationLease(ownerId, generation) {
  const snap = await workerLockRef.get();
  return snap.exists && snap.data().ownerId === ownerId
    && snap.data().generation === generation
    && snap.data().leaseExpiresAt.toMillis() > Date.now();
}

async function activeOperationLeaseExpiry() {
  const snap = await workerLockRef.get();
  if (!snap.exists) return null;
  const data = snap.data();
  const expiresAt = data.leaseExpiresAt;
  if (!data.ownerId || !expiresAt || typeof expiresAt.toMillis !== "function"
    || expiresAt.toMillis() <= Date.now()) return null;
  return new Date(expiresAt.toMillis()).toISOString();
}

function stagedOperationError(error, stage) {
  if (typeof error?.adminOperationStage === "string") return error;
  const staged = new Error("Firebase Authentication synchronization failed.",
    error && (typeof error === "object" || typeof error === "function") ? { cause: error } : undefined);
  const directCode = normalizeDiagnosticErrorCode(error?.code);
  let causeCode;
  let cause = error?.cause;
  const seen = new Set();
  while (cause && (typeof cause === "object" || typeof cause === "function")
    && !seen.has(cause) && causeCode === undefined) {
    seen.add(cause);
    if (normalizeDiagnosticErrorCode(cause.code)) causeCode = cause.code;
    else if (normalizeDiagnosticErrorCode(cause.status)) causeCode = cause.status;
    cause = cause.cause;
  }
  const useCauseCode = causeCode !== undefined
    && (!directCode || ["unknown", "internal"].includes(directCode));
  const code = useCauseCode ? causeCode : error?.code;
  if (typeof code === "string" || (typeof code === "number" && Number.isInteger(code))) {
    staged.code = code;
  }
  if (typeof error?.firebaseErrorCode === "string"
    || (typeof error?.firebaseErrorCode === "number" && Number.isInteger(error.firebaseErrorCode))) {
    staged.firebaseErrorCode = error.firebaseErrorCode;
  } else {
    const firebaseErrorCode = diagnosticErrorDetails(error).firebaseErrorCode;
    if (firebaseErrorCode) staged.firebaseErrorCode = firebaseErrorCode;
  }
  staged.adminOperationStage = stage;
  return staged;
}

async function runAdminOperationStage(stage, action) {
  try { return await action(); }
  catch (error) { throw stagedOperationError(error, stage); }
}

const GRPC_ERROR_CODES = Object.freeze({
  ABORTED: "aborted",
  CANCELLED: "cancelled",
  DATA_LOSS: "data-loss",
  DEADLINE_EXCEEDED: "deadline-exceeded",
  FAILED_PRECONDITION: "failed-precondition",
  INTERNAL: "internal",
  INVALID_ARGUMENT: "invalid-argument",
  NOT_FOUND: "not-found",
  OUT_OF_RANGE: "out-of-range",
  PERMISSION_DENIED: "permission-denied",
  RESOURCE_EXHAUSTED: "resource-exhausted",
  UNAUTHENTICATED: "unauthenticated",
  UNAVAILABLE: "unavailable",
  UNIMPLEMENTED: "unimplemented",
  UNKNOWN: "unknown"
});

function normalizeDiagnosticErrorCode(value) {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 16) {
    return String(value);
  }
  if (typeof value !== "string") return null;
  const code = value.trim();
  if (!code || code.length > 80) return null;
  const grpcCode = GRPC_ERROR_CODES[code.toUpperCase()];
  if (grpcCode) return grpcCode;
  if (/^(0|[1-9]|1[0-6])$/.test(code)) return code;
  return /^(auth|app|firestore|functions)\/[a-z0-9-]{1,60}$/i.test(code)
    || [
      "aborted", "already-exists", "cancelled", "data-loss", "deadline-exceeded",
      "failed-precondition", "internal", "invalid-argument", "not-found",
      "out-of-range", "permission-denied", "resource-exhausted", "unauthenticated",
      "unavailable", "unimplemented", "unknown", "worker_lease_lost",
      "request_outcome_unknown", "configuration_missing", "request_context_missing",
      "account_unavailable", "account_mismatch", "temporary_service_failure",
      "email_action_not_enabled", "request_rejected", "attempt_limit_reached",
      "request_failed", "invalid-operation-record", "invalid-reconciliation-record"
    ].includes(code.toLowerCase())
    ? code.toLowerCase() : null;
}

function diagnosticErrorDetails(error) {
  const chain = [];
  const seen = new Set();
  let current = error;
  while (current && (typeof current === "object" || typeof current === "function")
    && !seen.has(current) && chain.length < 8) {
    seen.add(current);
    chain.push(current);
    current = current.cause;
  }
  const firebaseErrorCode = chain
    .map(item => normalizeDiagnosticErrorCode(item.firebaseErrorCode))
    .find(Boolean);
  const codeCandidates = chain.flatMap(item => [
    normalizeDiagnosticErrorCode(item.code),
    normalizeDiagnosticErrorCode(item.status)
  ]).filter(Boolean);
  const errorCode = firebaseErrorCode
    || codeCandidates.find(code => !["unknown", "internal"].includes(code))
    || codeCandidates[0]
    || "unknown";
  const directErrorCode = normalizeDiagnosticErrorCode(error?.code)
    || normalizeDiagnosticErrorCode(error?.status);
  const causeErrorCode = chain.slice(1).flatMap(item => [
    normalizeDiagnosticErrorCode(item.code),
    normalizeDiagnosticErrorCode(item.status)
  ]).find(Boolean);
  return {
    errorCode,
    originalErrorCode: directErrorCode,
    firebaseErrorCode,
    causeErrorCode
  };
}

function diagnosticErrorCode(error) {
  return diagnosticErrorDetails(error).errorCode;
}

function diagnosticOperationStage(error) {
  const stage = error?.adminOperationStage;
  return typeof stage === "string" && /^[a-z][a-z0-9_]{0,59}$/.test(stage)
    ? stage : "unknown";
}

function logAdminOperationFailure(operationId, stage, error, attempt, jobType) {
  const safeStage = typeof stage === "string" && /^[a-z][a-z0-9_]{0,59}$/.test(stage)
    ? stage : "unknown";
  const codes = diagnosticErrorDetails(error);
  console.error("[FUW-CLMIS] Admin operation failed", {
    event: "admin_operation_stage_failed",
    operationId: typeof operationId === "string" && OPERATION_ID_RE.test(operationId)
      ? operationId : "unknown",
    jobType: ["operation", "reconciliation", "password_setup_email"].includes(jobType)
      ? jobType : safeStage.startsWith("reconciliation_") ? "reconciliation" : "operation",
    stage: safeStage,
    errorCode: codes.errorCode,
    ...(codes.originalErrorCode && codes.originalErrorCode !== "unknown"
      && codes.originalErrorCode !== codes.errorCode
      ? { originalErrorCode: codes.originalErrorCode } : {}),
    ...(codes.firebaseErrorCode ? { firebaseErrorCode: codes.firebaseErrorCode } : {}),
    ...(codes.causeErrorCode && codes.causeErrorCode !== codes.errorCode
      && codes.causeErrorCode !== codes.originalErrorCode
      ? { causeErrorCode: codes.causeErrorCode } : {}),
    ...(Number.isSafeInteger(attempt) ? { attempt } : {})
  });
}

function profileSequence(data) {
  const sequence = data.lastAdminOperationSequence;
  if (sequence === undefined) return 0;
  if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error("profile operation sequence is invalid");
  return sequence;
}

async function signalLateAuthWrite(operation, ownerId, generation) {
  const profileRef = db.doc(`users/${operation.targetUid}`);
  const signalRef = reconciliationCollection().doc(operation.targetUid);
  await runAdminOperationStage("firestore_late_auth_reconciliation_signal", () => db.runTransaction(async tx => {
    const [profileSnap, signalSnap] = await Promise.all([tx.get(profileRef), tx.get(signalRef)]);
    if (!profileSnap.exists) throw new Error("cannot queue reconciliation for a missing profile");
    const currentSignal = signalSnap.exists ? signalSnap.data() : {};
    const version = currentSignal.version === undefined ? 0 : currentSignal.version;
    const attempts = currentSignal.attempts === undefined ? 0 : currentSignal.attempts;
    const manualRetryCount = currentSignal.manualRetryCount === undefined ? 0 : currentSignal.manualRetryCount;
    if (!Number.isSafeInteger(version) || version < 0 || version >= Number.MAX_SAFE_INTEGER
      || !Number.isSafeInteger(attempts) || attempts < 0 || attempts > MAX_OPERATION_ATTEMPTS
      || !Number.isSafeInteger(manualRetryCount) || manualRetryCount < 0 || manualRetryCount > 3
      || (signalSnap.exists && (currentSignal.targetUid !== operation.targetUid
        || !OPERATION_ID_RE.test(currentSignal.operationId || "")
        || typeof currentSignal.includeDisabled !== "boolean"))
      || (signalSnap.exists && !["pending", "synchronized", "needs_attention"].includes(currentSignal.state))) {
      throw new Error("reconciliation signal record is malformed");
    }
    // A late Auth write is new evidence that Auth may have drifted after the prior
    // bounded retry cycle. Reopen reconciliation; do not carry an exhausted worker
    // attempt count into the new cycle or it would immediately become terminal again.
    const lateWriteRecovery = currentSignal.state === "needs_attention";
    const state = "pending";
    const latestProfileSequence = profileSequence(profileSnap.data());
    const includeDisabled = currentSignal.state === "synchronized"
      ? operation.type === "status"
      : currentSignal.includeDisabled === true || operation.type === "status";
    const newReconciliationCycle = lateWriteRecovery || currentSignal.state === "synchronized"
      || currentSignal.requestedProfileSequence !== latestProfileSequence;
    const latestOperationId = typeof profileSnap.data().lastAdminOperationId === "string"
      && OPERATION_ID_RE.test(profileSnap.data().lastAdminOperationId)
      ? profileSnap.data().lastAdminOperationId : operation.operationId;
    tx.set(signalRef, {
      targetUid: operation.targetUid,
      operationId: latestOperationId,
      version: version + 1,
      requestedProfileSequence: latestProfileSequence,
      includeDisabled,
      state,
      // Reopening an exhausted signal starts one bounded cycle. Preserve the prior
      // attempt count/error as context and keep the manual retry counter unchanged.
      attempts: newReconciliationCycle ? 0 : attempts,
      manualRetryCount,
      ...(currentSignal.lastRecoveryAttemptCount !== undefined
        ? { lastRecoveryAttemptCount: currentSignal.lastRecoveryAttemptCount } : {}),
      ...(currentSignal.lastRecoveryError !== undefined
        ? { lastRecoveryError: currentSignal.lastRecoveryError } : {}),
      ...(lateWriteRecovery && (attempts > 0 || currentSignal.lastError) ? {
        lastRecoveryAttemptCount: attempts,
        lastRecoveryError: currentSignal.lastError || "Previous reconciliation cycle reached needs_attention."
      } : {}),
      signalRequestedByGeneration: generation,
      signalRequestedByWorker: ownerId,
      requestedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      ...(currentSignal.lastError ? { lastError: currentSignal.lastError } : {}),
      ...(currentSignal.lastErrorCode ? { lastErrorCode: currentSignal.lastErrorCode } : {}),
      ...(currentSignal.lastErrorStage ? { lastErrorStage: currentSignal.lastErrorStage } : {})
    });
  }));
}

// Write a durable dirty marker before each Auth mutation. The marker is deliberately
// retained until a worker verifies Auth against the latest profile and completes it
// under the same lease generation and signal version.
async function prepareAuthMutation(operation, ownerId, generation, expectedProfileSequence, expectedState) {
  const profileRef = db.doc(`users/${operation.targetUid}`);
  const signalRef = reconciliationCollection().doc(operation.targetUid);
  let markerWriteQueued = false;
  try {
    return await db.runTransaction(async tx => {
      const [lockSnap, profileSnap, signalSnap] = await Promise.all([
        runAdminOperationStage("firestore_auth_marker_lease_read", () => tx.get(workerLockRef)),
        runAdminOperationStage("firestore_auth_marker_profile_read", () => tx.get(profileRef)),
        runAdminOperationStage("firestore_auth_marker_signal_read", () => tx.get(signalRef))
      ]);
      if (!lockSnap.exists || lockSnap.data().ownerId !== ownerId
        || lockSnap.data().generation !== generation
        || lockSnap.data().leaseExpiresAt.toMillis() <= Date.now()) {
        const error = new Error("operation lease was lost before Authentication mutation");
        error.code = "worker_lease_lost";
        throw error;
      }
      if (!profileSnap.exists) throw stagedOperationError(new Error("target profile is missing"), "firestore_profile_read");
      const profile = profileState(profileSnap.data());
      const profileSeq = profileSequence(profileSnap.data());
      if (profileSeq !== expectedProfileSequence
        || profile.role !== expectedState.role || profile.status !== expectedState.status) return null;

      const current = signalSnap.exists ? signalSnap.data() : {};
      const version = current.version === undefined ? 0 : current.version;
      const attempts = current.attempts === undefined ? 0 : current.attempts;
      const manualRetryCount = current.manualRetryCount === undefined ? 0 : current.manualRetryCount;
      if (!Number.isSafeInteger(version) || version < 0 || version >= Number.MAX_SAFE_INTEGER
        || !Number.isSafeInteger(attempts) || attempts < 0 || attempts > MAX_OPERATION_ATTEMPTS
        || !Number.isSafeInteger(manualRetryCount) || manualRetryCount < 0 || manualRetryCount > 3
        || (signalSnap.exists && (current.targetUid !== operation.targetUid
          || !OPERATION_ID_RE.test(current.operationId || "")
          || typeof current.includeDisabled !== "boolean"
          || !["pending", "synchronized", "needs_attention"].includes(current.state)))) {
        const error = new Error("reconciliation signal is malformed");
        error.code = "invalid-reconciliation-record";
        throw error;
      }
      const newProfileVersion = current.requestedProfileSequence !== profileSeq;
      const includeDisabled = current.state === "synchronized"
        ? operation.type === "status"
        : current.includeDisabled === true || operation.type === "status";
      const latestOperationId = typeof profileSnap.data().lastAdminOperationId === "string"
        && OPERATION_ID_RE.test(profileSnap.data().lastAdminOperationId)
        ? profileSnap.data().lastAdminOperationId : operation.operationId;
      const nextVersion = version + 1;
      // This replacing set clears omitted retry/error fields without delete transforms.
      await runAdminOperationStage("firestore_auth_marker_write", () => {
        tx.set(signalRef, {
          targetUid: operation.targetUid,
          operationId: latestOperationId,
          version: nextVersion,
          requestedProfileSequence: profileSeq,
          includeDisabled,
          state: "pending",
          attempts: newProfileVersion ? 0 : attempts,
          manualRetryCount,
          ...(current.lastRecoveryAttemptCount !== undefined
            ? { lastRecoveryAttemptCount: current.lastRecoveryAttemptCount } : {}),
          ...(current.lastRecoveryError !== undefined
            ? { lastRecoveryError: current.lastRecoveryError } : {}),
          signalRequestedByGeneration: generation,
          signalRequestedByWorker: ownerId,
          requestedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        });
        markerWriteQueued = true;
      });
      return nextVersion;
    });
  } catch (error) {
    throw stagedOperationError(error,
      markerWriteQueued ? "firestore_auth_marker_commit" : "firestore_auth_marker_transaction");
  }
}

async function completeReconciliationSignal(targetUid, ownerId, generation, version, profileSeq, sessionRevocationPending) {
  const signalRef = reconciliationCollection().doc(targetUid);
  const profileRef = db.doc(`users/${targetUid}`);
  return db.runTransaction(async tx => {
    const [lockSnap, signalSnap, profileSnap] = await Promise.all([
      tx.get(workerLockRef), tx.get(signalRef), tx.get(profileRef)
    ]);
    if (!lockSnap.exists || lockSnap.data().ownerId !== ownerId
      || lockSnap.data().generation !== generation
      || lockSnap.data().leaseExpiresAt.toMillis() <= Date.now()
      || !signalSnap.exists || signalSnap.data().state !== "pending"
      || signalSnap.data().version !== version || !profileSnap.exists
      || profileSequence(profileSnap.data()) !== profileSeq) return false;
    const profile = profileSnap.data();
    const signal = signalSnap.data();
    if (signal.requestedProfileSequence !== profileSeq) return false;
    const latestOperationId = profile.lastAdminOperationId;
    const operationRef = typeof latestOperationId === "string" && OPERATION_ID_RE.test(latestOperationId)
      ? operationCollection().doc(latestOperationId) : null;
    const operationSnap = operationRef ? await tx.get(operationRef) : null;
    tx.update(signalRef, {
      state: "synchronized", synchronizedProfileSequence: profileSeq,
      synchronizedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      nextAttemptAt: FieldValue.delete(),
      lastError: FieldValue.delete(),
      lastErrorCode: FieldValue.delete(),
      lastErrorStage: FieldValue.delete()
    });
    if (operationSnap?.exists) {
      const currentOperation = operationSnap.data();
      const operationMatchesProfile = currentOperation.operationId === latestOperationId
        && currentOperation.targetUid === targetUid
        && currentOperation.sequence === profileSeq
        && ["pending", "needs_attention"].includes(currentOperation.state)
        && ["role", "status"].includes(currentOperation.type)
        && (currentOperation.type !== "status" || signal.includeDisabled === true);
      if (operationMatchesProfile) {
        tx.update(operationRef, {
          state: "synchronized",
          synchronizedAt: FieldValue.serverTimestamp(),
          synchronizedProfileSequence: profileSeq,
          sessionRevocationPending: sessionRevocationPending === true,
          nextAttemptAt: FieldValue.delete(),
          lastError: FieldValue.delete(),
          lastErrorCode: FieldValue.delete(),
          lastErrorStage: FieldValue.delete(),
          updatedAt: FieldValue.serverTimestamp()
        });
      }
    }
    return true;
  });
}

async function noteLateAuthWrite(operation, ownerId, generation, error) {
  if (await runAdminOperationStage("worker_lease_check", () => ownsOperationLease(ownerId, generation))) return false;
  await signalLateAuthWrite(operation, ownerId, generation);
  const lateWriteError = error || Object.assign(
    new Error("operation lease was lost after an Authentication request"),
    { code: "worker_lease_lost" }
  );
  throw stagedOperationError(lateWriteError, "worker_lease_check");
}

async function claimOperationAttempt(operationRef, ownerId, generation) {
  return db.runTransaction(async tx => {
    const [lockSnap, operationSnap] = await Promise.all([tx.get(workerLockRef), tx.get(operationRef)]);
    if (!lockSnap.exists || lockSnap.data().ownerId !== ownerId
      || lockSnap.data().generation !== generation
      || lockSnap.data().leaseExpiresAt.toMillis() <= Date.now()
      || !operationSnap.exists || operationSnap.data().state !== "pending") return null;
    const operationData = operationSnap.data();
    const currentAttempts = operationData.attempts;
    const manualRetries = operationData.manualRetryCount === undefined ? 0 : operationData.manualRetryCount;
    if (!Number.isSafeInteger(currentAttempts) || currentAttempts < 0 || currentAttempts > MAX_OPERATION_ATTEMPTS
      || !Number.isSafeInteger(manualRetries) || manualRetries < 0 || manualRetries > 3) {
      tx.update(operationRef, {
        state: "needs_attention", lastError: "Operation retry counters are malformed; manual review is required.",
        updatedAt: FieldValue.serverTimestamp()
      });
      return { needsAttention: true };
    }
    if (currentAttempts >= MAX_OPERATION_ATTEMPTS) {
      tx.update(operationRef, {
        state: "needs_attention", lastError: "Worker attempt limit reached; administrator reconciliation is required.",
        updatedAt: FieldValue.serverTimestamp()
      });
      return { needsAttention: true };
    }
    const attempts = currentAttempts + 1;
    tx.update(operationRef, { attempts, lastAttemptAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
    return { attempts };
  });
}

async function applyLatestProfileToAuth(operation, ownerId, generation) {
  const profileRef = db.doc(`users/${operation.targetUid}`);
  // Bounded rereads catch updates accepted while an Auth request was in flight.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!await runAdminOperationStage("worker_lease_check", () => ownsOperationLease(ownerId, generation))) {
      const error = new Error("operation lease was lost");
      error.code = "worker_lease_lost";
      throw stagedOperationError(error, "worker_lease_check");
    }
    const profileSnap = await runAdminOperationStage("firestore_profile_read", () => profileRef.get());
    if (!profileSnap.exists) throw stagedOperationError(new Error("target profile is missing"), "firestore_profile_read");
    let state;
    let currentProfileSequence;
    try {
      state = profileState(profileSnap.data());
      currentProfileSequence = profileSequence(profileSnap.data());
    } catch (error) { throw stagedOperationError(error, "firestore_profile_validation"); }

    let signalVersion = await runAdminOperationStage(
      "firestore_auth_marker",
      () => prepareAuthMutation(operation, ownerId, generation, currentProfileSequence, state)
    );
    if (signalVersion === null) continue;
    operation.reconciliationSignalVersion = signalVersion;
    let authUser;
    try { authUser = await auth.getUser(operation.targetUid); }
    catch (error) { throw stagedOperationError(error, "auth_user_lookup"); }
    const claims = { ...(authUser.customClaims || {}), role: state.role, status: state.status };
    if (!await runAdminOperationStage("worker_lease_check", () => ownsOperationLease(ownerId, generation))) {
      await noteLateAuthWrite(operation, ownerId, generation);
    }
    try { await auth.setCustomUserClaims(operation.targetUid, claims); }
    catch (error) { throw stagedOperationError(error, "auth_set_custom_claims"); }
    if (!await runAdminOperationStage("worker_lease_check", () => ownsOperationLease(ownerId, generation))) {
      await noteLateAuthWrite(operation, ownerId, generation);
    }
    // Role operations never alter enabled/disabled state. A status operation applies the
    // latest profile status, even when a newer status request arrived while queued.
    if (operation.type === "status") {
      signalVersion = await runAdminOperationStage(
        "firestore_auth_marker",
        () => prepareAuthMutation(operation, ownerId, generation, currentProfileSequence, state)
      );
      if (signalVersion === null) continue;
      operation.reconciliationSignalVersion = signalVersion;
      if (!await runAdminOperationStage("worker_lease_check", () => ownsOperationLease(ownerId, generation))) {
        await noteLateAuthWrite(operation, ownerId, generation);
      }
      try { await auth.updateUser(operation.targetUid, { disabled: state.status === "suspended" }); }
      catch (error) { throw stagedOperationError(error, "auth_update_disabled_state"); }
      if (!await runAdminOperationStage("worker_lease_check", () => ownsOperationLease(ownerId, generation))) {
        await noteLateAuthWrite(operation, ownerId, generation);
      }
    }

    let verified;
    try { verified = await auth.getUser(operation.targetUid); }
    catch (error) { throw stagedOperationError(error, "auth_verify_claims"); }
    if (!await runAdminOperationStage("worker_lease_check", () => ownsOperationLease(ownerId, generation))) {
      await noteLateAuthWrite(operation, ownerId, generation);
    }
    const claimsMatch = verified.customClaims?.role === state.role
      && verified.customClaims?.status === state.status;
    const disabledMatches = operation.type !== "status"
      || verified.disabled === (state.status === "suspended");
    if (!claimsMatch || !disabledMatches) {
      const error = new Error("Authentication state verification failed");
      error.code = "auth/state-mismatch";
      throw stagedOperationError(error, "auth_claims_verification");
    }

    const latestSnap = await runAdminOperationStage("firestore_profile_recheck", () => profileRef.get());
    if (!latestSnap.exists) {
      throw stagedOperationError(new Error("target profile disappeared during synchronization"), "firestore_profile_recheck");
    }
    let latest;
    let latestSequence;
    try {
      latest = profileState(latestSnap.data());
      latestSequence = profileSequence(latestSnap.data());
    } catch (error) { throw stagedOperationError(error, "firestore_profile_recheck_validation"); }
    if (latestSequence === currentProfileSequence && latest.role === state.role && latest.status === state.status) {
      return { state, profileSequence: currentProfileSequence, signalVersion };
    }
  }
  throw stagedOperationError(new Error("profile kept changing during synchronization; retry is required"),
    "firestore_profile_recheck");
}

async function processOneAdminOperation(operationSnap, ownerId, generation) {
  const ref = operationSnap.ref;
  const operation = operationSnap.data();
  const applied = await applyLatestProfileToAuth(operation, ownerId, generation);
  const mayRevoke = await runAdminOperationStage("firestore_completion_guard", () => db.runTransaction(async tx => {
    const signalRef = reconciliationCollection().doc(operation.targetUid);
    const [lockSnap, opSnap, signalSnap] = await Promise.all([
      tx.get(workerLockRef), tx.get(ref), tx.get(signalRef)
    ]);
    return lockSnap.exists && lockSnap.data().ownerId === ownerId
      && lockSnap.data().generation === generation
      && lockSnap.data().leaseExpiresAt.toMillis() > Date.now()
      && opSnap.exists && opSnap.data().state === "pending"
      && signalSnap.exists && signalSnap.data().state === "pending"
      && signalSnap.data().version === applied.signalVersion;
  }));
  if (!mayRevoke) {
    throw stagedOperationError(new Error("operation or reconciliation signal changed before session revocation"),
      "firestore_completion_guard");
  }
  const sessionRevocationPending = await revokeOperationSessions(operation, "operation");

  await runAdminOperationStage("firestore_operation_completion", () => db.runTransaction(async tx => {
    const signalRef = reconciliationCollection().doc(operation.targetUid);
    const [lockSnap, opSnap, profileSnap, signalSnap] = await Promise.all([
      tx.get(workerLockRef), tx.get(ref), tx.get(db.doc(`users/${operation.targetUid}`)), tx.get(signalRef)
    ]);
    if (!lockSnap.exists || lockSnap.data().ownerId !== ownerId
      || lockSnap.data().generation !== generation
      || lockSnap.data().leaseExpiresAt.toMillis() <= Date.now()) throw new Error("operation lease was lost before completion");
    if (!opSnap.exists || opSnap.data().state !== "pending") return;
    if (!signalSnap.exists || signalSnap.data().state !== "pending"
      || signalSnap.data().version !== applied.signalVersion) {
      throw new Error("reconciliation signal changed before operation completion");
    }
    if (!profileSnap.exists) throw new Error("target profile disappeared before completion");
    const currentSequence = Number.isSafeInteger(profileSnap.data().lastAdminOperationSequence)
      ? profileSnap.data().lastAdminOperationSequence : 0;
    if (currentSequence > applied.profileSequence) {
      tx.update(ref, {
        state: "superseded", supersededBySequence: currentSequence,
        supersededAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
      return;
    }
    if (currentSequence !== applied.profileSequence) throw new Error("profile sequence changed before operation completion");
    tx.update(ref, {
      state: "synchronized", synchronizedAt: FieldValue.serverTimestamp(),
      synchronizedProfileSequence: applied.profileSequence,
      sessionRevocationPending, lastError: FieldValue.delete(),
      lastErrorCode: FieldValue.delete(),
      lastErrorStage: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp()
    });
    // A role-only operation cannot discharge an outstanding status reconciliation.
    if (operation.type === "status" || signalSnap.data().includeDisabled !== true) {
      tx.update(signalRef, {
        state: "synchronized", synchronizedProfileSequence: applied.profileSequence,
        synchronizedAt: FieldValue.serverTimestamp(),
        nextAttemptAt: FieldValue.delete(),
        lastError: FieldValue.delete(), lastErrorCode: FieldValue.delete(),
        lastErrorStage: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp()
      });
    }
  }));
}

async function revokeOperationSessions(operation, jobType, attempt) {
  try {
    await auth.revokeRefreshTokens(operation.targetUid);
    return false;
  } catch (error) {
    logAdminOperationFailure(operation.operationId, "auth_revoke_refresh_tokens", error, attempt, jobType);
    return true;
  }
}

async function recordOperationFailure(operationRef, ownerId, generation, attempt, error) {
  return runAdminOperationStage("firestore_operation_failure_persist", () => db.runTransaction(async tx => {
    const operationSnap = await tx.get(operationRef);
    const operation = operationSnap.exists ? operationSnap.data() : null;
    if (!operation || operation.state !== "pending") return false;
    const [lockSnap, profileSnap] = await Promise.all([
      tx.get(workerLockRef), tx.get(db.doc(`users/${operation.targetUid}`))
    ]);
    if (!lockSnap.exists || lockSnap.data().ownerId !== ownerId
      || lockSnap.data().generation !== generation
      || lockSnap.data().leaseExpiresAt.toMillis() <= Date.now()) return false;
    if (!profileSnap.exists) throw new Error("target profile is missing");
    const currentSequence = Number.isSafeInteger(profileSnap.data().lastAdminOperationSequence)
      ? profileSnap.data().lastAdminOperationSequence : 0;
    if (currentSequence > operation.sequence) {
      tx.update(operationRef, {
        state: "superseded", supersededBySequence: currentSequence,
        supersededAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
      return true;
    }
    const terminal = attempt >= MAX_OPERATION_ATTEMPTS;
    const delayMs = Math.min(60 * 60 * 1000, 30 * 1000 * (2 ** Math.min(attempt - 1, 7)));
    tx.update(operationRef, {
      state: terminal ? "needs_attention" : "pending",
      nextAttemptAt: terminal ? FieldValue.delete()
        : Timestamp.fromMillis(Date.now() + delayMs),
      lastError: OPERATION_FAILURE_MESSAGES[operationFailureCode(error)],
      lastErrorCode: diagnosticErrorCode(error),
      lastErrorStage: diagnosticOperationStage(error),
      failedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    return true;
  }));
}

async function claimReconciliationAttempt(signalRef, ownerId, generation) {
  return db.runTransaction(async tx => {
    const [lockSnap, signalSnap] = await Promise.all([tx.get(workerLockRef), tx.get(signalRef)]);
    if (!lockSnap.exists || lockSnap.data().ownerId !== ownerId
      || lockSnap.data().generation !== generation
      || lockSnap.data().leaseExpiresAt.toMillis() <= Date.now()
      || !signalSnap.exists || signalSnap.data().state !== "pending") return null;
    const data = signalSnap.data();
    const manualRetries = data.manualRetryCount === undefined ? 0 : data.manualRetryCount;
    if (!Number.isSafeInteger(data.version) || data.version < 1
      || !Number.isSafeInteger(data.attempts) || data.attempts < 0 || data.attempts > MAX_OPERATION_ATTEMPTS
      || !Number.isSafeInteger(manualRetries) || manualRetries < 0 || manualRetries > 3
      || !UID_RE.test(data.targetUid || "") || signalRef.id !== data.targetUid
      || !OPERATION_ID_RE.test(data.operationId || "")
      || !Number.isSafeInteger(data.requestedProfileSequence) || data.requestedProfileSequence < 0
      || typeof data.includeDisabled !== "boolean") {
      tx.update(signalRef, {
        state: "needs_attention", lastError: "Reconciliation signal is malformed; manual review is required.",
        updatedAt: FieldValue.serverTimestamp()
      });
      return { needsAttention: true };
    }
    if (data.attempts >= MAX_OPERATION_ATTEMPTS) {
      tx.update(signalRef, {
        state: "needs_attention", lastError: "Reconciliation attempt limit reached; administrator action is required.",
        updatedAt: FieldValue.serverTimestamp()
      });
      return { needsAttention: true };
    }
    const attempts = data.attempts + 1;
    tx.update(signalRef, { attempts, lastAttemptAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
    return { attempts, version: data.version, signal: data };
  });
}

async function processReconciliationSignal(signalRef, ownerId, generation, claim) {
  const signal = claim.signal;
  if (!UID_RE.test(signal.targetUid || "") || signalRef.id !== signal.targetUid
    || !OPERATION_ID_RE.test(signal.operationId || "")
    || !Number.isSafeInteger(signal.requestedProfileSequence) || signal.requestedProfileSequence < 0
    || typeof signal.includeDisabled !== "boolean") throw new Error("reconciliation signal is malformed");
  const operation = {
    operationId: signal.operationId,
    targetUid: signal.targetUid,
    type: signal.includeDisabled === true ? "status" : "role"
  };
  let applied;
  try {
    applied = await applyLatestProfileToAuth(operation, ownerId, generation);
  } catch (error) {
    claim.currentVersion = operation.reconciliationSignalVersion || claim.version;
    throw error;
  }
  claim.currentVersion = applied.signalVersion;
  if (!await runAdminOperationStage("worker_lease_check", () => ownsOperationLease(ownerId, generation))) {
    await noteLateAuthWrite(operation, ownerId, generation);
  }
  const sessionRevocationPending = await revokeOperationSessions(operation, "reconciliation", claim.attempts);
  const completed = await runAdminOperationStage("firestore_reconciliation_completion",
    () => completeReconciliationSignal(signal.targetUid, ownerId, generation,
      applied.signalVersion, applied.profileSequence, sessionRevocationPending));
  if (!completed && !await runAdminOperationStage(
    "worker_lease_check", () => ownsOperationLease(ownerId, generation)
  )) {
    await noteLateAuthWrite(operation, ownerId, generation);
  }
  return completed;
}

async function recordReconciliationFailure(signalRef, ownerId, generation, claim, error) {
  return runAdminOperationStage("firestore_reconciliation_failure_persist", () => db.runTransaction(async tx => {
    const [lockSnap, signalSnap] = await Promise.all([tx.get(workerLockRef), tx.get(signalRef)]);
    if (!lockSnap.exists || lockSnap.data().ownerId !== ownerId
      || lockSnap.data().generation !== generation
      || lockSnap.data().leaseExpiresAt.toMillis() <= Date.now()
      || !signalSnap.exists || signalSnap.data().state !== "pending"
      || signalSnap.data().version !== (claim.currentVersion || claim.version)) return false;
    const signal = signalSnap.data();
    const attempts = signal.attempts;
    const manualRetries = signal.manualRetryCount === undefined ? 0 : signal.manualRetryCount;
    if (!Number.isSafeInteger(attempts) || attempts < 0 || attempts > MAX_OPERATION_ATTEMPTS
      || !Number.isSafeInteger(manualRetries) || manualRetries < 0 || manualRetries > 3) {
      tx.update(signalRef, { state: "needs_attention", lastError: "Reconciliation attempt counter is malformed; manual review is required.", updatedAt: FieldValue.serverTimestamp() });
      return true;
    }
    const terminal = attempts >= MAX_OPERATION_ATTEMPTS;
    const delayMs = Math.min(60 * 60 * 1000, 30 * 1000 * (2 ** Math.min(Math.max(attempts - 1, 0), 7)));
    tx.update(signalRef, {
      state: terminal ? "needs_attention" : "pending",
      nextAttemptAt: terminal ? FieldValue.delete()
        : Timestamp.fromMillis(Date.now() + delayMs),
      lastError: OPERATION_FAILURE_MESSAGES[operationFailureCode(error)],
      lastErrorCode: diagnosticErrorCode(error),
      lastErrorStage: diagnosticOperationStage(error),
      failedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    return true;
  }));
}

function passwordSetupRequestIp(req) {
  const rawRequest = req && req.rawRequest;
  const directIp = typeof rawRequest?.ip === "string" ? rawRequest.ip.trim() : "";
  if (isIP(directIp)) return directIp;
  const forwarded = rawRequest?.headers?.["x-forwarded-for"];
  const forwardedIp = typeof forwarded === "string" ? forwarded.split(",")[0].trim() : "";
  return isIP(forwardedIp) ? forwardedIp : "";
}

function canManuallyRetryPasswordSetupEmail(data) {
  const manualRetryCount = data.manualRetryCount || 0;
  return data.state === "failed"
    && data.failureCode !== "request_outcome_unknown"
    && Number.isSafeInteger(manualRetryCount)
    && manualRetryCount >= 0
    && manualRetryCount < 3;
}

async function sendFirebasePasswordSetupEmail(uid, expectedEmail, userIp) {
  if (!FIREBASE_WEB_API_KEY) {
    return { accepted: false, retryable: false, failureCode: "configuration_missing", stage: "password_email_configuration" };
  }
  if (!isIP(userIp)) {
    return { accepted: false, retryable: false, failureCode: "request_context_missing", stage: "password_email_request_context" };
  }

  let user;
  try { user = await auth.getUser(uid); }
  catch (error) {
    if (error?.code === "auth/user-not-found") {
      return {
        accepted: false, retryable: false, failureCode: "account_unavailable",
        stage: "auth_password_email_account_lookup",
        diagnosticCode: diagnosticErrorCode(error)
      };
    }
    return {
      accepted: false, retryable: true, failureCode: "temporary_service_failure",
      stage: "auth_password_email_account_lookup",
      diagnosticCode: diagnosticErrorCode(error)
    };
  }
  const email = typeof user.email === "string" ? user.email.trim().toLowerCase() : "";
  if (!email || email !== expectedEmail.trim().toLowerCase()) {
    return { accepted: false, retryable: false, failureCode: "account_mismatch", stage: "auth_password_email_account_validation" };
  }

  try {
    const response = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=${encodeURIComponent(FIREBASE_WEB_API_KEY)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({
          requestType: "PASSWORD_RESET",
          email,
          userIp,
          returnOobLink: false
        })
      }
    );
    if (response.ok) return { accepted: true, retryable: false };
    let firebaseErrorCode = "";
    try {
      const body = await response.json();
      const code = body && body.error && body.error.message;
      if (typeof code === "string" && /^[A-Z0-9_]+$/.test(code)) firebaseErrorCode = code;
    } catch (_) { /* Error bodies are optional and are never logged or persisted. */ }
    const retryable = response.status === 429 || response.status >= 500
      || firebaseErrorCode === "TOO_MANY_ATTEMPTS_TRY_LATER";
    const outcomeUnknown = response.status >= 500;
    return {
      accepted: false,
      retryable: retryable && !outcomeUnknown,
      failureCode: outcomeUnknown ? "request_outcome_unknown"
        : retryable ? "temporary_service_failure"
          : firebaseErrorCode === "OPERATION_NOT_ALLOWED" ? "email_action_not_enabled" : "request_rejected",
      stage: "firebase_password_email_request"
    };
  } catch (_) {
    return {
      accepted: false, retryable: false, failureCode: "request_outcome_unknown",
      stage: "firebase_password_email_request"
    };
  }
}

async function nextPasswordSetupEmailJob(now) {
  const [pendingSnap, sendingSnap] = await runAdminOperationStage("firestore_password_email_queue_read", () => Promise.all([
    passwordSetupEmailCollection().where("state", "==", "pending").get(),
    passwordSetupEmailCollection().where("state", "==", "sending").get()
  ]));
  const jobs = [...pendingSnap.docs, ...sendingSnap.docs]
    .filter(doc => {
      const data = doc.data();
      if (data.state === "pending") return !data.nextAttemptAt || data.nextAttemptAt.toMillis() <= now;
      return data.attemptStartedAt && data.attemptStartedAt.toMillis() <= now - OPERATION_LEASE_MS;
    })
    .sort((a, b) => (a.data().createdAt?.toMillis?.() || 0) - (b.data().createdAt?.toMillis?.() || 0));

  for (const job of jobs) {
    const data = job.data();
    if (!UID_RE.test(data.targetUid || "") || job.ref.id !== data.targetUid
      || !OPERATION_ID_RE.test(data.operationId || "")) continue;
    const [profileSnap, operationSnap] = await runAdminOperationStage("firestore_password_email_binding_read", () => Promise.all([
      db.doc(`users/${data.targetUid}`).get(),
      operationCollection().doc(data.operationId).get()
    ]));
    if (profileSnap.exists && operationSnap.exists
      && profileSnap.data().provisioningId === data.operationId
      && operationSnap.data().actorUid === profileSnap.data().createdBy
      && operationSnap.data().targetUid === data.targetUid
      && operationSnap.data().type === "role"
      && operationSnap.data().from === null
      && operationSnap.data().state === "synchronized") return job;
  }
  return null;
}

async function claimPasswordSetupEmailAttempt(emailRef, ownerId, generation) {
  return runAdminOperationStage("firestore_password_email_claim", () => db.runTransaction(async tx => {
    const initial = await tx.get(emailRef);
    if (!initial.exists) return null;
    const data = initial.data();
    if (!UID_RE.test(data.targetUid || "") || emailRef.id !== data.targetUid
      || !OPERATION_ID_RE.test(data.operationId || "")) return { invalid: true };
    const [lockSnap, profileSnap, operationSnap] = await Promise.all([
      tx.get(workerLockRef),
      tx.get(db.doc(`users/${data.targetUid}`)),
      tx.get(operationCollection().doc(data.operationId))
    ]);
    if (!lockSnap.exists || lockSnap.data().ownerId !== ownerId
      || lockSnap.data().generation !== generation
      || lockSnap.data().leaseExpiresAt.toMillis() <= Date.now()) return null;
    if (!profileSnap.exists || !operationSnap.exists
      || profileSnap.data().provisioningId !== data.operationId
      || operationSnap.data().actorUid !== profileSnap.data().createdBy
      || operationSnap.data().targetUid !== data.targetUid
      || operationSnap.data().type !== "role"
      || operationSnap.data().from !== null) return { invalid: true };
    if (operationSnap.data().state !== "synchronized") return { notReady: true };

    const now = Date.now();
    const due = data.state === "pending"
      && (!data.nextAttemptAt || data.nextAttemptAt.toMillis() <= now);
    const stale = data.state === "sending"
      && data.attemptStartedAt?.toMillis() <= now - OPERATION_LEASE_MS;
    if (stale) {
      tx.update(emailRef, {
        state: "failed", retryable: false, failureCode: "request_outcome_unknown",
        requestIp: FieldValue.delete(), attemptStartedAt: FieldValue.delete(),
        nextAttemptAt: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp()
      });
      tx.update(db.doc(`users/${data.targetUid}`), {
        passwordSetupEmailStatus: "failed", passwordSetupEmailRetryable: false,
        passwordSetupEmailFailureCode: "request_outcome_unknown",
        updatedAt: FieldValue.serverTimestamp()
      });
      return {
        outcomeUnknown: true, targetUid: data.targetUid,
        operationId: data.operationId, attempts: data.attempts
      };
    }
    if (!due && !stale) return null;
    if (!Number.isSafeInteger(data.attempts) || data.attempts < 0
      || data.attempts >= MAX_PASSWORD_SETUP_EMAIL_ATTEMPTS) {
      tx.update(emailRef, {
        state: "failed", retryable: false, failureCode: "attempt_limit_reached",
        requestIp: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp()
      });
      tx.update(db.doc(`users/${data.targetUid}`), {
        passwordSetupEmailStatus: "failed", passwordSetupEmailRetryable: false,
        passwordSetupEmailFailureCode: "attempt_limit_reached",
        updatedAt: FieldValue.serverTimestamp()
      });
      return { invalid: true };
    }

    const attempts = data.attempts + 1;
    tx.update(emailRef, {
      state: "sending", attempts, attemptStartedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    tx.update(db.doc(`users/${data.targetUid}`), {
      passwordSetupEmailStatus: "pending",
      passwordSetupEmailRetryable: true,
      passwordSetupEmailAttempts: attempts,
      updatedAt: FieldValue.serverTimestamp()
    });
    return { attempts, targetUid: data.targetUid, operationId: data.operationId, requestIp: data.requestIp };
  }));
}

async function recordPasswordSetupEmailResult(emailRef, ownerId, generation, claim, result) {
  return runAdminOperationStage("firestore_password_email_result", () => db.runTransaction(async tx => {
    const [lockSnap, emailSnap] = await Promise.all([tx.get(workerLockRef), tx.get(emailRef)]);
    if (!lockSnap.exists || lockSnap.data().ownerId !== ownerId
      || lockSnap.data().generation !== generation
      || lockSnap.data().leaseExpiresAt.toMillis() <= Date.now()
      || !emailSnap.exists || emailSnap.data().state !== "sending"
      || emailSnap.data().attempts !== claim.attempts) return false;
    const profileRef = db.doc(`users/${claim.targetUid}`);
    const profileSnap = await tx.get(profileRef);
    if (!profileSnap.exists || profileSnap.data().provisioningId !== claim.operationId) return false;

    if (result.accepted) {
      tx.update(emailRef, {
        state: "accepted", retryable: false, acceptedAt: FieldValue.serverTimestamp(),
        requestIp: FieldValue.delete(), nextAttemptAt: FieldValue.delete(),
        failureCode: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp()
      });
      tx.update(profileRef, {
        passwordSetupEmailStatus: "accepted", passwordSetupEmailRetryable: false,
        passwordSetupEmailAcceptedAt: FieldValue.serverTimestamp(),
        passwordSetupEmailFailureCode: FieldValue.delete(),
        passwordSetupEmailAttempts: claim.attempts,
        updatedAt: FieldValue.serverTimestamp()
      });
      return true;
    }

    const retryable = result.retryable === true && claim.attempts < MAX_PASSWORD_SETUP_EMAIL_ATTEMPTS;
    const delayMs = Math.min(60 * 60 * 1000, 30 * 1000 * (2 ** Math.min(claim.attempts - 1, 7)));
    const failureCode = result.failureCode || "request_failed";
    tx.update(emailRef, {
      state: retryable ? "pending" : "failed",
      retryable,
      failureCode,
      ...(retryable ? { nextAttemptAt: Timestamp.fromMillis(Date.now() + delayMs) } : {
        nextAttemptAt: FieldValue.delete(), requestIp: FieldValue.delete()
      }),
      updatedAt: FieldValue.serverTimestamp()
    });
    tx.update(profileRef, {
      passwordSetupEmailStatus: retryable ? "pending" : "failed",
      passwordSetupEmailRetryable: retryable,
      passwordSetupEmailFailureCode: failureCode,
      passwordSetupEmailAttempts: claim.attempts,
      updatedAt: FieldValue.serverTimestamp()
    });
    return true;
  }));
}

async function processPasswordSetupEmailJob(emailSnap, ownerId, generation) {
  const claim = await claimPasswordSetupEmailAttempt(emailSnap.ref, ownerId, generation);
  if (claim?.outcomeUnknown) {
    logAdminOperationFailure(claim.operationId, "password_email_outcome_unknown",
      { code: "request_outcome_unknown" }, claim.attempts, "password_setup_email");
    return true;
  }
  if (!claim || claim.notReady || claim.invalid) return false;
  const profileSnap = await runAdminOperationStage("firestore_password_email_profile_read",
    () => db.doc(`users/${claim.targetUid}`).get());
  const expectedEmail = profileSnap.exists && typeof profileSnap.data().email === "string"
    ? profileSnap.data().email.trim().toLowerCase()
    : "";
  const result = expectedEmail
    ? await sendFirebasePasswordSetupEmail(claim.targetUid, expectedEmail, claim.requestIp)
    : {
      accepted: false, retryable: false, failureCode: "account_unavailable",
      stage: "firestore_password_email_profile_validation"
    };
  if (!result.accepted) {
    logAdminOperationFailure(claim.operationId, result.stage || "firebase_password_email_request",
        { code: result.diagnosticCode || result.failureCode }, claim.attempts, "password_setup_email");
  }
  const recorded = await recordPasswordSetupEmailResult(emailSnap.ref, ownerId, generation, claim, result);
  if (!recorded) {
    logAdminOperationFailure(claim.operationId, "firestore_password_email_result_not_applied",
      { code: "worker_lease_lost" }, claim.attempts, "password_setup_email");
  }
  return true;
}

async function drainAdminOperations() {
  const ownerId = crypto.randomUUID();
  const generation = await runAdminOperationStage("firestore_worker_lease_acquire", () => acquireOperationLease(ownerId));
  if (!generation) return { busy: true, processed: 0, stopReason: "worker_busy" };
  let processed = 0;
  let stopReason = "queue_empty";
  let deferredReason = "";
  let nextEligibleAt = null;
  let nextEligibleByUid = new Map();
  try {
    // Bounded batch; scheduled recovery continues after crashes or transient failures.
    for (let i = 0; i < 10; i++) {
      if (!await runAdminOperationStage("worker_lease_check", () => ownsOperationLease(ownerId, generation))) {
        stopReason = "worker_lease_lost";
        break;
      }
      const now = Date.now();
      // Late Auth completions requeue needs_attention signals as pending in
      // signalLateAuthWrite(). Keep worker claims restricted to pending state so
      // terminal records are not retried without a new durable recovery request.
      const signals = await runAdminOperationStage(
        "firestore_reconciliation_queue_read",
        () => reconciliationCollection().where("state", "==", "pending").get()
      );
      const signalSnap = signals.docs
        .filter(doc => !doc.data().nextAttemptAt || doc.data().nextAttemptAt.toMillis() <= now)
        .sort((a, b) => (a.data().requestedAt?.toMillis() || 0) - (b.data().requestedAt?.toMillis() || 0))[0];
      if (signalSnap) {
        const claim = await runAdminOperationStage(
          "firestore_reconciliation_claim",
          () => claimReconciliationAttempt(signalSnap.ref, ownerId, generation)
        );
        if (!claim) {
          stopReason = "reconciliation_claim_changed";
          break;
        }
        if (claim.needsAttention) { processed++; continue; }
        try {
          await processReconciliationSignal(signalSnap.ref, ownerId, generation, claim);
          processed++;
        } catch (error) {
          const diagnosticOperationId = claim.signal?.operationId || "unknown";
          stopReason = error.adminOperationStage || "reconciliation_processing";
          logAdminOperationFailure(diagnosticOperationId, stopReason, error, claim.attempts, "reconciliation");
          try {
            const recorded = await recordReconciliationFailure(signalSnap.ref, ownerId, generation, claim, error);
            if (!recorded) {
              const persistenceError = new Error("reconciliation failure state was not persisted");
              persistenceError.code = "worker_lease_lost";
              stopReason = "firestore_reconciliation_failure_not_applied";
              logAdminOperationFailure(diagnosticOperationId, stopReason, persistenceError, claim.attempts, "reconciliation");
            }
          }
          catch (recordError) {
            stopReason = recordError.adminOperationStage || "firestore_reconciliation_failure_persist";
            logAdminOperationFailure(diagnosticOperationId, stopReason, recordError, claim.attempts, "reconciliation");
          }
          break;
        }
        continue;
      }

      const query = await runAdminOperationStage(
        "firestore_operation_queue_read",
        () => operationCollection().where("state", "==", "pending").get()
      );
      const ordered = query.docs.sort((a, b) => a.data().sequence - b.data().sequence);
      const blockedUids = new Set();
      nextEligibleAt = null;
      nextEligibleByUid = new Map();
      let opSnap = null;
      for (const candidate of ordered) {
        const data = candidate.data();
        const uid = data.targetUid;
        if (blockedUids.has(uid)) continue;
        const due = !data.nextAttemptAt || data.nextAttemptAt.toMillis() <= now;
        if (due) { opSnap = candidate; break; }
        // Keep per-user sequence order while allowing unrelated users' ready operations through.
        blockedUids.add(uid);
        if (data.nextAttemptAt && typeof data.nextAttemptAt.toMillis === "function") {
          const eligibleAt = new Date(data.nextAttemptAt.toMillis()).toISOString();
          if (!nextEligibleByUid.has(uid)) nextEligibleByUid.set(uid, eligibleAt);
          if (!nextEligibleAt || Date.parse(eligibleAt) < Date.parse(nextEligibleAt)) {
            nextEligibleAt = eligibleAt;
          }
        }
      }
      if (opSnap) {
        const claim = await runAdminOperationStage(
          "firestore_operation_claim",
          () => claimOperationAttempt(opSnap.ref, ownerId, generation)
        );
        if (!claim) {
          stopReason = "operation_claim_changed";
          break;
        }
        if (claim.needsAttention) { processed++; continue; }
        try {
          await processOneAdminOperation(opSnap, ownerId, generation);
          processed++;
        } catch (error) {
          stopReason = error.adminOperationStage || "operation_processing";
          logAdminOperationFailure(opSnap.id, stopReason, error, claim.attempts);
          try {
            const recorded = await recordOperationFailure(opSnap.ref, ownerId, generation, claim.attempts, error);
            if (!recorded) {
              const persistenceError = new Error("operation failure state was not persisted");
              persistenceError.code = "worker_lease_lost";
              stopReason = "firestore_operation_failure_not_applied";
              logAdminOperationFailure(opSnap.id, stopReason, persistenceError, claim.attempts);
            }
          }
          catch (recordError) {
            stopReason = recordError.adminOperationStage || "firestore_operation_failure_persist";
            logAdminOperationFailure(opSnap.id, stopReason, recordError, claim.attempts);
          }
          break;
        }
        continue;
      }

      if (ordered.length) deferredReason = blockedUids.size ? "operation_retry_or_sequence_blocked" : "operation_not_selectable";
      else if (signals.docs.length) deferredReason = "reconciliation_retry_backoff";
      const emailSnap = await nextPasswordSetupEmailJob(now);
      if (!emailSnap) {
        stopReason = deferredReason || "queue_empty";
        break;
      }
      try {
        const didProcess = await processPasswordSetupEmailJob(emailSnap, ownerId, generation);
        if (!didProcess) {
          stopReason = "email_job_not_claimed";
          break;
        }
        processed++;
      } catch (error) {
        const emailOperationId = emailSnap.data().operationId;
        stopReason = error.adminOperationStage || "password_email_processing";
        logAdminOperationFailure(emailOperationId, stopReason, error, emailSnap.data().attempts, "password_setup_email");
        break;
      }
    }
    if (processed >= 10 && stopReason === "queue_empty") stopReason = "batch_limit";
    return {
      busy: false,
      processed,
      stopReason,
      ...(nextEligibleAt ? { nextEligibleAt } : {}),
      nextEligibleByUid
    };
  } finally {
    try {
      await db.runTransaction(async tx => {
        const snap = await tx.get(workerLockRef);
        if (snap.exists && snap.data().ownerId === ownerId && snap.data().generation === generation) {
          tx.update(workerLockRef, {
            ownerId: null,
            leaseExpiresAt: Timestamp.fromMillis(0),
            updatedAt: FieldValue.serverTimestamp()
          });
        }
      });
    } catch (error) {
      logAdminOperationFailure("unknown", "firestore_worker_lease_release", error);
    }
  }
}

exports.processAdminOperation = onDocumentCreated({
  document: "adminOperations/{operationId}", retry: true,
  timeoutSeconds: 540, maxInstances: 1, concurrency: 1
}, async () => drainAdminOperations());

exports.reconcileAdminOperations = onSchedule({
  schedule: "every 5 minutes", timeZone: "UTC",
  timeoutSeconds: 540, maxInstances: 1, concurrency: 1
}, async () => drainAdminOperations());

const OPERATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validateOperationId(value) {
  const operationId = str(value, 36, "Operation ID");
  if (!OPERATION_ID_RE.test(operationId)) throw new HttpsError("invalid-argument", "Operation ID is invalid.");
  return operationId;
}

function readOperationTarget(data) {
  if (!data || !UID_RE.test(data.targetUid || "") || !["role", "status"].includes(data.type)) {
    throw new HttpsError("failed-precondition", "Operation record is invalid; manual review is required.");
  }
}

function requireNonnegativeSafeInteger(value, name, { optional = false } = {}) {
  if (optional && value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new HttpsError("failed-precondition", `${name} is invalid; manual review is required.`);
  }
  return value;
}

const OPERATION_FAILURE_MESSAGES = Object.freeze({
  "auth/user-not-found": "The linked Firebase Authentication account no longer exists.",
  "auth/insufficient-permission": "Firebase Admin credentials lack permission to update Authentication users. Verify the Vercel service-account permissions.",
  "auth/invalid-credential": "Firebase rejected the Admin credentials. Verify the Vercel Production credentials and project ID.",
  "app/invalid-credential": "Firebase rejected the Admin credentials. Verify the Vercel Production credentials and project ID.",
  "auth/project-not-found": "Firebase could not find the configured project. Verify FIREBASE_PROJECT_ID and the production project mapping.",
  "auth/invalid-uid": "The linked Firebase Authentication UID is invalid and requires administrator review.",
  "auth/state-mismatch": "Firebase Authentication claims or account status did not match the latest Firestore profile after verification.",
  "auth/invalid-claims": "Firebase rejected the role or status claims. Review the assigned role and claim values.",
  "auth/claims-too-large": "Firebase rejected the custom claims because their payload exceeds the supported limit.",
  "auth/too-many-requests": "Firebase Authentication is rate-limiting this operation. Wait before retrying.",
  "auth/internal-error": "Firebase Authentication returned a temporary internal error. The bounded retry can be checked again later.",
  "app/network-error": "The backend could not reach Firebase Authentication. Verify connectivity and retry after the scheduled backoff.",
  worker_lease_lost: "The worker lease expired before synchronization completed. The durable operation can be retried.",
  synchronization_failed: "Firebase Authentication synchronization failed. The operation is retryable or requires administrator reconciliation."
});

function operationFailureCode(error) {
  const code = diagnosticErrorCode(error);
  if (Object.hasOwn(OPERATION_FAILURE_MESSAGES, code)) return code;
  if (/operation lease was lost/i.test(String(error?.message || ""))) return "worker_lease_lost";
  return "synchronization_failed";
}

async function operationResult(operationId, data) {
  const state = data.state;
  const attempts = requireNonnegativeSafeInteger(data.attempts, "Operation attempt count");
  if (attempts > MAX_OPERATION_ATTEMPTS) throw new HttpsError("failed-precondition", "Operation attempt count is invalid; manual review is required.");
  const manualRetries = requireNonnegativeSafeInteger(data.manualRetryCount, "Operation manual retry count", { optional: true });
  if (manualRetries > 3) throw new HttpsError("failed-precondition", "Operation retry count is invalid; manual review is required.");
  const signalSnap = await runAdminOperationStage("firestore_reconciliation_status_read",
    () => reconciliationCollection().doc(data.targetUid).get());
  const signal = signalSnap.exists ? signalSnap.data() : null;
  if (signal) {
    const signalAttempts = requireNonnegativeSafeInteger(signal.attempts, "Reconciliation attempt count");
    const signalRetries = requireNonnegativeSafeInteger(signal.manualRetryCount, "Reconciliation manual retry count", { optional: true });
    if (signalAttempts > MAX_OPERATION_ATTEMPTS || signalRetries > 3) {
      throw new HttpsError("failed-precondition", "Reconciliation counters are invalid; manual review is required.");
    }
  }
  let currentAuthStatus = "unknown";
  if (signal && signal.state === "needs_attention") currentAuthStatus = "needs_attention";
  else if (signal && signal.state === "pending") currentAuthStatus = "pending";
  else if (signal && signal.state === "synchronized") currentAuthStatus = "synchronized";
  else if (state === "needs_attention") currentAuthStatus = "needs_attention";
  else if (state === "pending") currentAuthStatus = "pending";
  else if (state === "synchronized") currentAuthStatus = "synchronized";
  let reconciliationStatus;
  if (state === "superseded") reconciliationStatus = "superseded_by_newer_operation";
  else if (currentAuthStatus === "needs_attention") reconciliationStatus = signal?.state === "needs_attention" ? "late_auth_needs_attention" : "required";
  else if (currentAuthStatus === "pending") reconciliationStatus = signal?.state === "pending" ? "late_auth_pending" : "pending";
  else reconciliationStatus = "complete";
  const hasFailure = Boolean(data.lastError || signal?.lastError);
  const failureCode = data.lastErrorCode || signal?.lastErrorCode;
  const failureStage = data.lastErrorStage || signal?.lastErrorStage;
  const failureMessage = failureCode && Object.hasOwn(OPERATION_FAILURE_MESSAGES, failureCode)
    ? OPERATION_FAILURE_MESSAGES[failureCode]
    : "Firebase Authentication synchronization needs review.";
  const retryTimestamps = [signal?.state === "pending" ? signal.nextAttemptAt : null,
    data.state === "pending" ? data.nextAttemptAt : null]
    .filter(value => value && typeof value.toMillis === "function")
    .sort((a, b) => a.toMillis() - b.toMillis());
  const retryAt = retryTimestamps[0];
  return {
    operationId,
    targetUid: data.targetUid,
    type: data.type,
    state,
    attempts,
    ...(hasFailure ? {
      errorSummary: state === "needs_attention"
        ? `${failureMessage} Automatic retries are exhausted; request administrator reconciliation or operator follow-up.`
        : `${failureMessage} A bounded retry is pending.`,
      errorCode: diagnosticErrorCode({ code: failureCode }),
      errorStage: typeof failureStage === "string" && /^[a-z][a-z0-9_]{0,59}$/.test(failureStage)
        ? failureStage : "unknown"
    } : {}),
    ...(retryAt && typeof retryAt.toMillis === "function"
      ? { nextAttemptAt: new Date(retryAt.toMillis()).toISOString() } : {}),
    reconciliationStatus,
    currentAuthStatus,
    sessionRevocationPending: data.sessionRevocationPending === true
  };
}

exports.getAdminOperationStatus = onCall(async req => {
  await requireAdmin(req);
  const data = requestData(req);
  const operationId = validateOperationId(data.operationId);
  const operationRef = operationCollection().doc(operationId);
  const snap = await runAdminOperationStage("firestore_operation_status_read", () => operationRef.get());
  if (!snap.exists) throw new HttpsError("not-found", "Operation not found.");
  const operation = snap.data();
  readOperationTarget(operation);
  if (!Number.isSafeInteger(operation.sequence) || operation.sequence < 1
    || !["pending", "synchronized", "needs_attention", "superseded"].includes(operation.state)) {
    throw new HttpsError("failed-precondition", "Operation record is invalid; manual review is required.");
  }
  let workerResult;
  try { workerResult = await drainAdminOperations(); }
  catch (error) {
    logAdminOperationFailure(operationId, error.adminOperationStage || "status_check_worker", error);
    throw error;
  }
  const latest = await runAdminOperationStage("firestore_operation_status_reread", () => operationRef.get());
  if (!latest.exists) throw new HttpsError("not-found", "Operation not found.");
  const latestOperation = latest.data();
  const workerLeaseExpiresAt = workerResult.busy
    ? await runAdminOperationStage("firestore_worker_lease_read", () => activeOperationLeaseExpiry())
    : null;
  const latestStatus = await operationResult(operationId, latestOperation);
  const targetNextEligibleAt = workerResult.nextEligibleByUid instanceof Map
    ? workerResult.nextEligibleByUid.get(latestOperation.targetUid)
    : null;
  const nextEligibleAt = targetNextEligibleAt || workerResult.nextEligibleAt || null;
  const retryAt = workerResult.stopReason === "operation_retry_or_sequence_blocked"
    ? nextEligibleAt || latestStatus.nextAttemptAt || null
    : latestStatus.nextAttemptAt
      || nextEligibleAt;
  const pendingReason = latestOperation.state !== "pending" ? undefined
    : workerResult.busy ? "worker_busy"
      : workerResult.stopReason === "operation_retry_or_sequence_blocked" ? "sequence_blocked"
        : workerResult.stopReason === "reconciliation_retry_backoff" ? "reconciliation_retry_backoff"
          : retryAt && Date.parse(retryAt) > Date.now() ? "retry_backoff"
            : workerResult.stopReason
              && (workerResult.stopReason.includes("_failure_persist")
                || workerResult.stopReason.endsWith("_failure_not_applied"))
              ? "failure_persist_failed"
              : workerResult.stopReason !== "queue_empty" && workerResult.stopReason !== "batch_limit"
                ? "worker_stage_failed"
                : workerResult.processed === 0 ? "not_processed" : "worker_processed_other_operation";
  if (latestOperation.state === "pending") {
    console.info("[FUW-CLMIS] Admin operation status checked", {
      event: "admin_operation_status_pending",
      operationId,
      stage: "status_check_complete",
      pendingReason,
      attempts: latestOperation.attempts,
      workerProcessed: workerResult.processed,
      workerBusy: workerResult.busy === true,
      workerStopReason: workerResult.stopReason || "unknown",
      ...(retryAt ? { nextAttemptAt: retryAt } : {}),
      ...(workerLeaseExpiresAt ? { workerLeaseExpiresAt } : {}),
      ...(latestOperation.lastErrorCode
        ? { errorCode: diagnosticErrorCode({ code: latestOperation.lastErrorCode }) }
        : {}),
      ...(latestOperation.lastErrorStage
        ? { errorStage: diagnosticOperationStage({ adminOperationStage: latestOperation.lastErrorStage }) }
        : {})
    });
  }
  return {
    ...latestStatus,
    ...(retryAt ? { nextAttemptAt: retryAt } : {}),
    workerBusy: workerResult.busy === true,
    workerProcessed: workerResult.processed,
    workerStopReason: workerResult.stopReason || "unknown",
    ...(pendingReason ? { pendingReason } : {}),
    ...(nextEligibleAt ? { nextEligibleAt } : {}),
    ...(workerLeaseExpiresAt ? { workerLeaseExpiresAt } : {})
  };
});

function timestampIso(value) {
  return value && typeof value.toDate === "function" ? value.toDate().toISOString() : null;
}

exports.getRecentUserOperations = onCall(async req => {
  await requireAdmin(req);
  const data = requestData(req);
  const uid = validateUid(data.uid);
  const profileSnap = await db.doc(`users/${uid}`).get();
  if (!profileSnap.exists) throw new HttpsError("not-found", "User not found.");
  const profile = profileSnap.data();
  const lateSignalSnap = await reconciliationCollection().doc(uid).get();
  const lateSignal = lateSignalSnap.exists ? lateSignalSnap.data() : null;
  let ids = Array.isArray(profile.recentAdminOperationIds) ? profile.recentAdminOperationIds : [];
  if (typeof profile.lastAdminOperationId === "string") ids = [...ids, profile.lastAdminOperationId];
  ids = [...new Set(ids.filter(id => typeof id === "string" && OPERATION_ID_RE.test(id)))].reverse();
  if (lateSignal && ["pending", "needs_attention"].includes(lateSignal.state)
    && typeof lateSignal.operationId === "string" && OPERATION_ID_RE.test(lateSignal.operationId)) {
    ids = [lateSignal.operationId, ...ids.filter(id => id !== lateSignal.operationId)];
  }
  ids = ids.slice(0, 20);
  const snapshots = await Promise.all(ids.map(id => operationCollection().doc(id).get()));
  const operations = [];
  for (let index = 0; index < snapshots.length; index++) {
    const snap = snapshots[index];
    if (!snap.exists) continue;
    const operation = snap.data();
    if (operation.targetUid !== uid || !["role", "status"].includes(operation.type)
      || !["pending", "synchronized", "needs_attention", "superseded"].includes(operation.state)) continue;
    const summary = await operationResult(snap.id, operation);
    const operationUpdatedMillis = operation.updatedAt && typeof operation.updatedAt.toMillis === "function"
      ? operation.updatedAt.toMillis() : 0;
    const signalUpdatedMillis = lateSignal?.operationId === snap.id
      && lateSignal.updatedAt && typeof lateSignal.updatedAt.toMillis === "function"
      ? lateSignal.updatedAt.toMillis() : 0;
    const updatedAt = signalUpdatedMillis > operationUpdatedMillis
      ? lateSignal.updatedAt : operation.updatedAt;
    operations.push({
      operationId: snap.id, type: operation.type, state: operation.state,
      createdAt: timestampIso(operation.createdAt), updatedAt: timestampIso(updatedAt),
      attempts: summary.attempts,
      ...(summary.errorSummary ? { errorSummary: summary.errorSummary } : {}),
      reconciliationStatus: summary.reconciliationStatus,
      currentAuthStatus: summary.currentAuthStatus,
      sessionRevocationPending: summary.sessionRevocationPending
    });
  }
  return { operations };
});

exports.requestAdminOperationReconciliation = onCall(async req => {
  const actor = await requireAdmin(req);
  const data = requestData(req);
  const operationId = validateOperationId(data.operationId);
  const operationRef = operationCollection().doc(operationId);
  const auditRef = db.collection("auditLogs").doc();
  let outcome;

  await runAdminOperationStage("firestore_manual_reconciliation_request", () => db.runTransaction(async tx => {
    const operationSnap = await tx.get(operationRef);
    if (!operationSnap.exists) throw new HttpsError("not-found", "Operation not found.");
    const operation = operationSnap.data();
    readOperationTarget(operation);
    if (!Number.isSafeInteger(operation.sequence) || operation.sequence < 1) {
      throw new HttpsError("failed-precondition", "Operation sequence is invalid; manual review is required.");
    }
    const profileRef = db.doc(`users/${operation.targetUid}`);
    const signalRef = reconciliationCollection().doc(operation.targetUid);
    const [profileSnap, signalSnap] = await Promise.all([tx.get(profileRef), tx.get(signalRef)]);
    if (!profileSnap.exists) throw new HttpsError("failed-precondition", "Target profile is missing; manual reconciliation is required.");
    profileState(profileSnap.data());
    const signal = signalSnap.exists ? signalSnap.data() : null;
    const retryOperation = operation.state === "needs_attention";
    const retrySignal = signal?.state === "needs_attention";
    if (!retryOperation && !retrySignal) {
      outcome = { alreadyRequested: operation.state === "pending" || signal?.state === "pending", data: operation };
      return;
    }
    let operationRetryCount = 0;
    if (retryOperation) {
      const attempts = requireNonnegativeSafeInteger(operation.attempts, "Operation attempt count");
      if (attempts > MAX_OPERATION_ATTEMPTS) throw new HttpsError("failed-precondition", "Operation attempt count is invalid; manual review is required.");
      operationRetryCount = requireNonnegativeSafeInteger(operation.manualRetryCount, "Operation manual retry count", { optional: true });
      if (operationRetryCount >= 3) throw new HttpsError("failed-precondition", "Manual retry limit reached; operator intervention is required.");
      tx.update(operationRef, {
        state: "pending", attempts: 0, manualRetryCount: operationRetryCount + 1,
        nextAttemptAt: FieldValue.delete(), lastError: FieldValue.delete(),
        lastErrorCode: FieldValue.delete(), lastErrorStage: FieldValue.delete(),
        reconciliationRequestedBy: actor.uid,
        reconciliationRequestedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
    }
    let signalRetryCount = 0;
    if (retrySignal) {
      requireNonnegativeSafeInteger(signal.version, "Reconciliation signal version");
      const attempts = requireNonnegativeSafeInteger(signal.attempts, "Reconciliation attempt count");
      if (attempts > MAX_OPERATION_ATTEMPTS) throw new HttpsError("failed-precondition", "Reconciliation attempt count is invalid; manual review is required.");
      signalRetryCount = requireNonnegativeSafeInteger(signal.manualRetryCount, "Reconciliation manual retry count", { optional: true });
      if (signalRetryCount >= 3) throw new HttpsError("failed-precondition", "Manual reconciliation retry limit reached; operator intervention is required.");
      tx.update(signalRef, {
        state: "pending", attempts: 0, manualRetryCount: signalRetryCount + 1,
        nextAttemptAt: FieldValue.delete(), lastError: FieldValue.delete(),
        lastErrorCode: FieldValue.delete(), lastErrorStage: FieldValue.delete(),
        reconciliationRequestedBy: actor.uid,
        reconciliationRequestedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
    }
    tx.set(auditRef, auditRecord(req, "user.operation_reconcile_requested", "adminOperations", operationId, {
      operationId, sequence: operation.sequence, targetUid: operation.targetUid,
      operationRetryCount: retryOperation ? operationRetryCount + 1 : null,
      signalRetryCount: retrySignal ? signalRetryCount + 1 : null
    }, actor.role));
    outcome = { alreadyRequested: false, data: { ...operation, state: retryOperation ? "pending" : operation.state, attempts: retryOperation ? 0 : operation.attempts } };
  }));

  try { await drainAdminOperations(); }
  catch (error) {
    logAdminOperationFailure(operationId, error.adminOperationStage || "admin_reconciliation_worker", error);
  }
  const latest = await runAdminOperationStage("firestore_operation_status_reread", () => operationRef.get());
  if (!latest.exists) throw new HttpsError("internal", "Operation disappeared during reconciliation; manual review is required.");
  return { ...await operationResult(operationId, latest.data()), alreadyRequested: outcome.alreadyRequested };
});

exports.adminCreateUser = onCall(async req => {
  const actor = await requireAdmin(req);
  const data = requestData(req);
  const email = str(data.email, 254, "Email").toLowerCase();
  if (!EMAIL_RE.test(email)) throw new HttpsError("invalid-argument", "Enter a valid email address.");
  const displayName = str(data.displayName, 120, "Name");
  const role = data.role;
  if (!ROLES.includes(role)) throw new HttpsError("invalid-argument", "Unknown role.");
  const staffId = str(data.staffId, 40, "Staff ID", false);
  const department = str(data.department, 120, "Department", false);

  const provisioningId = crypto.randomUUID();
  let user;
  try {
    // The person sets their password through Firebase's built-in reset email.
    user = await auth.createUser({ email, displayName, password: crypto.randomBytes(24).toString("base64url") });
  } catch (e) {
    if (e.code === "auth/email-already-exists") throw new HttpsError("already-exists", "An account with this email already exists.");
    logAdminOperationFailure(provisioningId, "auth_account_creation", e);
    throw new HttpsError("internal", "Account could not be created.");
  }
  const profileRef = db.doc(`users/${user.uid}`);
  const auditRef = db.collection("auditLogs").doc();
  const operationRef = operationCollection().doc(provisioningId);
  const passwordEmailRef = passwordSetupEmailCollection().doc(user.uid);
  try {
    await db.runTransaction(async tx => {
      const [existing, sequenceSnap, existingOperation, existingPasswordEmail] = await Promise.all([
        tx.get(profileRef), tx.get(sequenceRef), tx.get(operationRef), tx.get(passwordEmailRef)
      ]);
      if (existing.exists || existingOperation.exists || existingPasswordEmail.exists) {
        throw new HttpsError("already-exists", "A profile already exists for this account.");
      }
      const previousSequence = sequenceSnap.exists ? sequenceSnap.data().value : 0;
      if (!Number.isSafeInteger(previousSequence) || previousSequence < 0 || previousSequence >= Number.MAX_SAFE_INTEGER) {
        throw new HttpsError("failed-precondition", "Operation sequence is invalid; manual reconciliation is required.");
      }
      const sequence = previousSequence + 1;
      tx.set(sequenceRef, { value: sequence, updatedAt: FieldValue.serverTimestamp() });
      tx.set(profileRef, {
        uid: user.uid, email, displayName, role, status: "active", staffId, department,
        provisioningId, lastAdminOperationId: provisioningId,
        lastAdminOperationSequence: sequence, recentAdminOperationIds: [provisioningId],
        passwordSetupEmailStatus: "pending", passwordSetupEmailRetryable: true,
        passwordSetupEmailAttempts: 0,
        createdBy: actor.uid, createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
      tx.create(operationRef, {
        operationId: provisioningId, sequence, targetUid: user.uid, type: "role",
        from: null, to: role, state: "pending", attempts: 0, manualRetryCount: 0,
        actorUid: actor.uid,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
      tx.create(passwordEmailRef, {
        operationId: provisioningId, targetUid: user.uid,
        state: "pending", retryable: true, attempts: 0, manualRetryCount: 0,
        requestIp: passwordSetupRequestIp(req),
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
      tx.set(auditRef, auditRecord(req, "user.create", "users", user.uid, {
        role, email, operationId: provisioningId, sequence
      }, actor.role));
    });
  } catch (e) {
    logAdminOperationFailure(provisioningId, "firestore_account_provisioning", e);
    const failures = [];
    // A transaction acknowledgement can be lost after commit. Continue only if all
    // provisioning records carry this invocation's ID; otherwise clean up owned records.
    let ownsProfile = false;
    let ownsOperation = false;
    let ownsPasswordEmail = false;
    let committed = false;
    try {
      const [current, currentOperation, currentPasswordEmail] = await Promise.all([
        profileRef.get(), operationRef.get(), passwordEmailRef.get()
      ]);
      ownsProfile = current.exists && current.data().provisioningId === provisioningId;
      ownsOperation = currentOperation.exists && currentOperation.data().operationId === provisioningId
        && currentOperation.data().targetUid === user.uid;
      ownsPasswordEmail = currentPasswordEmail.exists
        && currentPasswordEmail.data().operationId === provisioningId
        && currentPasswordEmail.data().targetUid === user.uid;
      committed = ownsProfile && ownsOperation && ownsPasswordEmail;
    } catch (_) {
      throw new HttpsError("internal", "Account provisioning outcome is uncertain; do not retry until an administrator verifies the account and operation records.");
    }
    if (!committed) {
      if (ownsProfile) {
        try { await profileRef.delete(); } catch (_) { failures.push("profile cleanup"); }
      }
      if (ownsOperation) {
        try { await operationRef.delete(); } catch (_) { failures.push("operation cleanup"); }
      }
      if (ownsPasswordEmail) {
        try { await passwordEmailRef.delete(); } catch (_) { failures.push("password email cleanup"); }
      }
      if (ownsProfile) {
        try { await auditRef.delete(); } catch (_) { failures.push("audit cleanup"); }
      }
      try { await auth.deleteUser(user.uid); } catch (_) { failures.push("Auth account cleanup"); }
      if (failures.length) {
        throw new HttpsError("internal", `Account provisioning failed and cleanup was incomplete (${failures.join(", ")}); manual reconciliation is required.`);
      }
      if (e instanceof HttpsError && e.code === "already-exists") throw e;
      throw new HttpsError("internal", "Account provisioning failed; the new account and profile were removed. You can retry.");
    }
  }

  // Claims are applied only by the serialized worker, which writes a durable signal first.
  let workerResult = { busy: false, processed: 0 };
  let workerErrorSummary;
  try { workerResult = await drainAdminOperations(); }
  catch (error) {
    logAdminOperationFailure(provisioningId, error.adminOperationStage || "admin_create_worker", error);
    workerErrorSummary = OPERATION_FAILURE_MESSAGES[operationFailureCode(error)];
  }
  let operationStatus = {
    operationId: provisioningId, operationState: "unknown", pending: false,
    statusUnavailable: true,
    errorSummary: "The account was created, but its role-synchronization record could not be read. Check the operation status before taking further action."
  };
  try {
    const operationSnap = await runAdminOperationStage("firestore_account_operation_status_read",
      () => operationRef.get());
    if (operationSnap.exists) {
      const result = await operationResult(provisioningId, operationSnap.data());
      operationStatus = {
        ...result,
        operationState: result.state,
        pending: result.state === "pending" || result.reconciliationStatus === "late_auth_pending",
        reconciliationRequired: result.state === "needs_attention"
          || result.reconciliationStatus === "required" || result.reconciliationStatus === "late_auth_needs_attention"
      };
    }
  } catch (error) {
    logAdminOperationFailure(provisioningId, error.adminOperationStage || "account_operation_status_read", error);
    operationStatus = {
      operationId: provisioningId, operationState: "unknown", pending: false,
      statusUnavailable: true,
      errorSummary: "The account was created, but its role-synchronization status could not be read. Check the operation status before taking further action."
    };
  }

  const roleSynchronizationStatus = operationStatus.operationState === "synchronized"
    ? "completed"
    : operationStatus.reconciliationRequired || operationStatus.operationState === "needs_attention"
      ? "failed"
      : operationStatus.statusUnavailable ? "unknown" : "pending";
  let passwordSetupEmailStatus = "unknown";
  let passwordSetupEmailRetryable = false;
  let passwordSetupEmailFailureCode;
  let passwordSetupEmailAttempts = 0;
  let passwordSetupEmailManualRetryAvailable = false;
  try {
    const [profileSnap, emailSnap] = await runAdminOperationStage("firestore_account_email_status_read",
      () => Promise.all([profileRef.get(), passwordEmailRef.get()]));
    if (!profileSnap.exists || !emailSnap.exists) throw new Error("provisioning status record missing");
    const profile = profileSnap.data();
    passwordSetupEmailStatus = profile.passwordSetupEmailStatus || "pending";
    passwordSetupEmailRetryable = profile.passwordSetupEmailRetryable === true;
    passwordSetupEmailFailureCode = profile.passwordSetupEmailFailureCode;
    passwordSetupEmailAttempts = profile.passwordSetupEmailAttempts || 0;
    passwordSetupEmailManualRetryAvailable = canManuallyRetryPasswordSetupEmail(emailSnap.data());
  } catch (error) {
    logAdminOperationFailure(provisioningId, error.adminOperationStage || "account_email_status_read", error);
    passwordSetupEmailStatus = "unknown";
    passwordSetupEmailRetryable = false;
    passwordSetupEmailFailureCode = "status_unavailable";
  }
  return {
    uid: user.uid,
    ...operationStatus,
    accountCreationStatus: "created",
    roleSynchronizationStatus,
    passwordSetupEmailStatus,
    passwordSetupEmailRetryable,
    passwordSetupEmailAttempts,
    passwordSetupEmailManualRetryAvailable,
    workerBusy: workerResult.busy === true,
    workerProcessed: workerResult.processed,
    ...(workerErrorSummary ? { workerErrorSummary } : {}),
    ...(passwordSetupEmailFailureCode ? { passwordSetupEmailFailureCode } : {})
  };
});

exports.requestPasswordSetupEmail = onCall(async req => {
  await requireAdmin(req);
  const data = requestData(req);
  const uid = validateUid(data.uid);
  const operationId = validateOperationId(data.operationId);
  const profileRef = db.doc(`users/${uid}`);
  const operationRef = operationCollection().doc(operationId);
  const emailRef = passwordSetupEmailCollection().doc(uid);
  const [profileSnap, operationSnap, emailSnap] = await runAdminOperationStage("firestore_password_email_binding_read", () => Promise.all([
    profileRef.get(), operationRef.get(), emailRef.get()
  ]));
  if (!profileSnap.exists || !operationSnap.exists || !emailSnap.exists
    || profileSnap.data().provisioningId !== operationId
    || operationSnap.data().actorUid !== profileSnap.data().createdBy
    || operationSnap.data().targetUid !== uid
    || operationSnap.data().type !== "role"
    || operationSnap.data().from !== null
    || emailSnap.data().targetUid !== uid
    || emailSnap.data().operationId !== operationId) {
    throw new HttpsError("not-found", "Password setup request is unavailable.");
  }

  if (emailSnap.data().state === "failed"
    && emailSnap.data().failureCode !== "request_outcome_unknown") {
    const userIp = passwordSetupRequestIp(req);
    if (!userIp) throw new HttpsError("failed-precondition", "A valid request context is required to retry password setup.");
    await runAdminOperationStage("firestore_password_email_manual_retry", () => db.runTransaction(async tx => {
      const [currentProfile, currentOperation, currentEmail] = await Promise.all([
        tx.get(profileRef), tx.get(operationRef), tx.get(emailRef)
      ]);
      if (!currentProfile.exists || !currentOperation.exists || !currentEmail.exists
        || currentProfile.data().provisioningId !== operationId
        || currentOperation.data().actorUid !== currentProfile.data().createdBy
        || currentOperation.data().targetUid !== uid
        || currentOperation.data().type !== "role"
        || currentOperation.data().from !== null
        || currentOperation.data().state !== "synchronized"
        || currentEmail.data().targetUid !== uid
        || currentEmail.data().operationId !== operationId) {
        throw new HttpsError("failed-precondition", "Password setup request is not ready to retry.");
      }
      if (currentEmail.data().state !== "failed") return;
      const manualRetryCount = currentEmail.data().manualRetryCount || 0;
      if (!Number.isSafeInteger(manualRetryCount) || manualRetryCount < 0 || manualRetryCount >= 3) {
        throw new HttpsError("resource-exhausted", "Password setup retry limit reached; operator intervention is required.");
      }
      tx.update(emailRef, {
        state: "pending", retryable: true, attempts: 0,
        manualRetryCount: manualRetryCount + 1,
        requestIp: userIp, nextAttemptAt: FieldValue.delete(),
        failureCode: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp()
      });
      tx.update(profileRef, {
        passwordSetupEmailStatus: "pending", passwordSetupEmailRetryable: true,
        passwordSetupEmailAttempts: 0, passwordSetupEmailFailureCode: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp()
      });
    }));
  }

  let workerResult = { busy: false, processed: 0 };
  try { workerResult = await drainAdminOperations(); }
  catch (error) {
    logAdminOperationFailure(operationId, error.adminOperationStage || "password_email_worker", error);
  }
  const [currentProfile, currentEmail] = await runAdminOperationStage("firestore_password_email_status_read", () => Promise.all([
    profileRef.get(), emailRef.get()
  ]));
  if (!currentProfile.exists || !currentEmail.exists) {
    throw new HttpsError("internal", "Password setup request status is unavailable.");
  }
  const emailData = currentEmail.data();
  return {
    uid,
    operationId,
    passwordSetupEmailStatus: currentProfile.data().passwordSetupEmailStatus || "pending",
    passwordSetupEmailRetryable: currentProfile.data().passwordSetupEmailRetryable === true,
    passwordSetupEmailAttempts: currentProfile.data().passwordSetupEmailAttempts || 0,
    passwordSetupEmailManualRetryAvailable: canManuallyRetryPasswordSetupEmail(emailData),
    workerBusy: workerResult.busy === true,
    workerProcessed: workerResult.processed,
    ...(currentProfile.data().passwordSetupEmailFailureCode
      ? { passwordSetupEmailFailureCode: currentProfile.data().passwordSetupEmailFailureCode }
      : {}),
    alreadyRequested: ["accepted", "pending", "sending"].includes(emailData.state)
      || emailData.failureCode === "request_outcome_unknown"
  };
});

exports.setUserRole = onCall(async req => {
  const actor = await requireAdmin(req);
  const data = requestData(req);
  const uid = validateUid(data.uid);
  const role = data.role;
  if (!ROLES.includes(role)) throw new HttpsError("invalid-argument", "Unknown role.");
  if (uid === actor.uid) throw new HttpsError("failed-precondition", "You cannot change your own role.");
  const queued = await enqueueUserChange(req, { uid, field: "role", value: role, action: "user.role_change", actorRole: actor.role });
  if (queued.unchanged) return { ok: true, unchanged: true };
  try { await drainAdminOperations(); }
  catch (error) {
    logAdminOperationFailure(queued.operationId, error.adminOperationStage || "admin_operation_worker", error);
  }
  let operation;
  try {
    operation = await runAdminOperationStage("firestore_operation_status_read",
      () => operationCollection().doc(queued.operationId).get());
  } catch (error) {
    logAdminOperationFailure(queued.operationId, error.adminOperationStage || "operation_status_read", error);
    operation = null;
  }
  if (!operation?.exists) return { ok: true, operationId: queued.operationId, pending: true };
  const result = await operationResult(queued.operationId, operation.data());
  return {
    ok: true, ...result,
    pending: operation.data().state === "pending" || result.reconciliationStatus === "late_auth_pending",
    reconciliationRequired: operation.data().state === "needs_attention"
      || result.reconciliationStatus === "required" || result.reconciliationStatus === "late_auth_needs_attention"
  };
});

exports.setUserStatus = onCall(async req => {
  const actor = await requireAdmin(req);
  const data = requestData(req);
  const uid = validateUid(data.uid);
  const status = data.status;
  if (!STATUSES.includes(status)) throw new HttpsError("invalid-argument", "Status must be active or suspended.");
  if (uid === actor.uid) throw new HttpsError("failed-precondition", "You cannot change your own status.");
  const action = status === "suspended" ? "user.suspend" : "user.reactivate";
  const queued = await enqueueUserChange(req, { uid, field: "status", value: status, action, actorRole: actor.role });
  if (queued.unchanged) return { ok: true, unchanged: true };
  try { await drainAdminOperations(); }
  catch (error) {
    logAdminOperationFailure(queued.operationId, error.adminOperationStage || "admin_operation_worker", error);
  }
  let operation;
  try {
    operation = await runAdminOperationStage("firestore_operation_status_read",
      () => operationCollection().doc(queued.operationId).get());
  } catch (error) {
    logAdminOperationFailure(queued.operationId, error.adminOperationStage || "operation_status_read", error);
    operation = null;
  }
  if (!operation?.exists) return { ok: true, operationId: queued.operationId, pending: true };
  const result = await operationResult(queued.operationId, operation.data());
  return {
    ok: true, ...result,
    pending: operation.data().state === "pending" || result.reconciliationStatus === "late_auth_pending",
    reconciliationRequired: operation.data().state === "needs_attention"
      || result.reconciliationStatus === "required" || result.reconciliationStatus === "late_auth_needs_attention"
  };
});

// Reagent inventory: server-controlled stock, FEFO issue and audit history.
const INVENTORY_ROLES = [
  "administrator", "director", "coordinator", "store_officer"
];

function inventoryText(value, max, label, required = true) {
  return equipmentText(value, max, label, required);
}

function inventoryQuantity(value, label) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0 || number > 1000000000) {
    throw new HttpsError("invalid-argument", `${label} must be a positive quantity.`);
  }
  return Math.round(number * 1000) / 1000;
}

function inventoryVersion(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new HttpsError("invalid-argument", "A valid expected version is required.");
  }
  return value;
}

function inventoryExpiry(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new HttpsError("invalid-argument", "Expiry date must use YYYY-MM-DD.");
  }
  const date = new Date(`${value}T23:59:59.999Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new HttpsError("invalid-argument", "Expiry date is invalid.");
  }
  if (date.getTime() <= Date.now()) {
    throw new HttpsError("invalid-argument", "New stock must not already be expired.");
  }
  return Timestamp.fromDate(date);
}

exports.manageReagentInventory = onCall(async req => {
  const data = requestData(req);
  const action = inventoryText(data.action, 20, "Action");
  const allowed = {
    create: new Set(["action", "code", "name", "unit", "reorderLevel"]),
    receive: new Set(["action", "reagentId", "expectedVersion", "batchNumber", "quantity", "expiryDate", "notes"]),
    issue: new Set(["action", "reagentId", "expectedVersion", "quantity", "notes"]),
    deactivate: new Set(["action", "reagentId", "expectedVersion"])
  }[action];

  if (!allowed) throw new HttpsError("invalid-argument", "Unsupported inventory action.");
  rejectFields(data, allowed);

  const actor = await db.runTransaction(async tx => {
    const profileSnap = await tx.get(db.doc(`users/${req.auth?.uid || ""}`));
    if (!profileSnap.exists) {
      throw new HttpsError("permission-denied", "An active inventory staff profile is required.");
    }
    return requireEquipmentActorProfile(
      req.auth?.uid,
      profileSnap.data(),
      INVENTORY_ROLES,
      "Your role cannot manage reagent inventory."
    );
  });

  if (action === "create") {
    const code = inventoryText(data.code, 40, "Reagent code").toUpperCase();
    if (!/^[A-Z0-9]+(?:-[A-Z0-9]+)*$/.test(code)) {
      throw new HttpsError("invalid-argument", "Reagent code may contain letters, numbers and hyphens.");
    }
    const name = inventoryText(data.name, 160, "Reagent name");
    const unit = inventoryText(data.unit, 30, "Unit");
    const reorderLevel = data.reorderLevel === undefined ? 0 : Number(data.reorderLevel);
    if (!Number.isFinite(reorderLevel) || reorderLevel < 0 || reorderLevel > 1000000000) {
      throw new HttpsError("invalid-argument", "Reorder level must be zero or greater.");
    }

    const ref = db.collection("reagents").doc();
    await db.runTransaction(async tx => {
      const duplicate = await tx.get(
        db.collection("reagents").where("normalizedCode", "==", code)
      );
      if (!duplicate.empty) throw new HttpsError("already-exists", "That reagent code is already registered.");

      tx.create(ref, {
        code, normalizedCode: code, name, unit,
        reorderLevel: Math.round(reorderLevel * 1000) / 1000,
        onHand: 0, status: "active", version: 1,
        createdByUid: actor.uid, createdByRole: actor.role,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
      const auditRef = db.collection("auditLogs").doc();
      tx.create(auditRef, auditRecord(req, "reagent.created", "reagent", ref.id, { code, name }, actor.role));
    });
    return { reagentId: ref.id, action };
  }

  const reagentId = equipmentOptionalId(data.reagentId, "Reagent ID");
  if (!reagentId) throw new HttpsError("invalid-argument", "Reagent ID is required.");
  const expectedVersion = inventoryVersion(data.expectedVersion);
  const reagentRef = db.collection("reagents").doc(reagentId);

  if (action === "receive") {
    const batchNumber = inventoryText(data.batchNumber, 100, "Batch number");
    const quantity = inventoryQuantity(data.quantity, "Received quantity");
    const expiryAt = inventoryExpiry(data.expiryDate);
    const notes = inventoryText(data.notes, 1000, "Notes", false);
    const batchRef = db.collection("reagentStockBatches").doc();
    const movementRef = db.collection("reagentStockMovements").doc();

    await db.runTransaction(async tx => {
      const reagentSnap = await tx.get(reagentRef);
      if (!reagentSnap.exists) throw new HttpsError("not-found", "Reagent not found.");
      const reagent = reagentSnap.data();
      if (reagent.status !== "active") throw new HttpsError("failed-precondition", "This reagent is inactive.");
      if (reagent.version !== expectedVersion) throw new HttpsError("failed-precondition", "Reagent changed. Refresh and retry.");

      const batches = await tx.get(
        db.collection("reagentStockBatches").where("reagentId", "==", reagentId)
      );
      if (batches.docs.some(item => String(item.data().batchNumber).toUpperCase() === batchNumber.toUpperCase())) {
        throw new HttpsError("already-exists", "That batch number already exists for this reagent.");
      }

      tx.create(batchRef, {
        reagentId, batchNumber, quantityReceived: quantity, quantityRemaining: quantity,
        expiryAt, status: "active", receivedByUid: actor.uid,
        receivedByRole: actor.role, receivedAt: FieldValue.serverTimestamp(),
        createdAt: FieldValue.serverTimestamp()
      });
      tx.update(reagentRef, {
        onHand: Math.round((Number(reagent.onHand || 0) + quantity) * 1000) / 1000,
        version: expectedVersion + 1, updatedAt: FieldValue.serverTimestamp()
      });
      tx.create(movementRef, {
        reagentId, batchId: batchRef.id, batchNumber, type: "receipt",
        quantity, notes, actorUid: actor.uid, actorRole: actor.role,
        createdAt: FieldValue.serverTimestamp()
      });
      const auditRef = db.collection("auditLogs").doc();
      tx.create(auditRef, auditRecord(req, "reagent.stock_received", "reagent", reagentId, {
        batchNumber, quantity, batchId: batchRef.id
      }, actor.role));
    });
    return { reagentId, batchNumber, quantity, action };
  }

  if (action === "issue") {
    const quantity = inventoryQuantity(data.quantity, "Issued quantity");
    const notes = inventoryText(data.notes, 1000, "Notes", false);
    const movementRef = db.collection("reagentStockMovements").doc();

    await db.runTransaction(async tx => {
      const reagentSnap = await tx.get(reagentRef);
      if (!reagentSnap.exists) throw new HttpsError("not-found", "Reagent not found.");
      const reagent = reagentSnap.data();
      if (reagent.status !== "active") throw new HttpsError("failed-precondition", "This reagent is inactive.");
      if (reagent.version !== expectedVersion) throw new HttpsError("failed-precondition", "Reagent changed. Refresh and retry.");
      if (Number(reagent.onHand || 0) < quantity) {
        throw new HttpsError("failed-precondition", "Insufficient stock for this issue.");
      }

      const snapshot = await tx.get(
        db.collection("reagentStockBatches").where("reagentId", "==", reagentId)
      );
      const now = Date.now();
      const batches = snapshot.docs
        .map(item => ({ ref: item.ref, id: item.id, ...item.data() }))
        .filter(item => item.status === "active"
          && Number(item.quantityRemaining || 0) > 0
          && item.expiryAt?.toMillis?.() > now)
        .sort((a, b) => a.expiryAt.toMillis() - b.expiryAt.toMillis());

      const available = batches.reduce((sum, item) => sum + Number(item.quantityRemaining || 0), 0);
      if (available < quantity) {
        throw new HttpsError("failed-precondition", "Unexpired batch stock is insufficient. Review expired or unavailable batches.");
      }

      let remaining = quantity;
      const issuedBatches = [];
      for (const batch of batches) {
        if (remaining <= 0) break;
        const take = Math.min(remaining, Number(batch.quantityRemaining));
        const left = Math.round((Number(batch.quantityRemaining) - take) * 1000) / 1000;
        tx.update(batch.ref, {
          quantityRemaining: left,
          status: left === 0 ? "depleted" : "active"
        });
        issuedBatches.push({ batchId: batch.id, batchNumber: batch.batchNumber, quantity: take });
        remaining = Math.round((remaining - take) * 1000) / 1000;
      }

      tx.update(reagentRef, {
        onHand: Math.round((Number(reagent.onHand || 0) - quantity) * 1000) / 1000,
        version: expectedVersion + 1, updatedAt: FieldValue.serverTimestamp()
      });
      tx.create(movementRef, {
        reagentId, type: "issue", quantity, notes, issuedBatches,
        actorUid: actor.uid, actorRole: actor.role,
        createdAt: FieldValue.serverTimestamp()
      });
      const auditRef = db.collection("auditLogs").doc();
      tx.create(auditRef, auditRecord(req, "reagent.stock_issued", "reagent", reagentId, {
        quantity, issuedBatches
      }, actor.role));
    });
    return { reagentId, quantity, action };
  }

  await db.runTransaction(async tx => {
    const reagentSnap = await tx.get(reagentRef);
    if (!reagentSnap.exists) throw new HttpsError("not-found", "Reagent not found.");
    const reagent = reagentSnap.data();
    if (reagent.version !== expectedVersion) throw new HttpsError("failed-precondition", "Reagent changed. Refresh and retry.");
    if (Number(reagent.onHand || 0) > 0) {
      throw new HttpsError("failed-precondition", "Issue or reconcile remaining stock before deactivating this reagent.");
    }
    tx.update(reagentRef, {
      status: "inactive", version: expectedVersion + 1,
      updatedAt: FieldValue.serverTimestamp()
    });
    const auditRef = db.collection("auditLogs").doc();
    tx.create(auditRef, auditRecord(req, "reagent.deactivated", "reagent", reagentId, {}, actor.role));
  });
  return { reagentId, action };
});
// BATCH3_BACKEND_START
// Billing, appointments and operational reports.
// All mutations are server-side. Amounts are stored as integer kobo.

const BATCH3_BILLING_ROLES = [
  "administrator", "director", "finance_officer"
];

const BATCH3_APPOINTMENT_MANAGERS = [
  "administrator", "director", "coordinator", "finance_officer"
];

const BATCH3_REPORT_ROLES = [
  "administrator", "director", "coordinator",
  "finance_officer", "store_officer", "safety_officer"
];

function batch3Text(value, name, max = 200, required = true) {
  if (typeof value !== "string") {
    if (!required && (value === undefined || value === null)) return "";
    throw new HttpsError("invalid-argument", `${name} must be text.`);
  }
  const result = value.trim();
  if (required && !result) {
    throw new HttpsError("invalid-argument", `${name} is required.`);
  }
  if (result.length > max) {
    throw new HttpsError("invalid-argument", `${name} is too long.`);
  }
  return result;
}

function batch3Money(value, name, allowZero = false) {
  if (!Number.isSafeInteger(value) || value < 0 || (!allowZero && value === 0)) {
    throw new HttpsError("invalid-argument", `${name} must be a valid amount in kobo.`);
  }
  return value;
}

function batch3Version(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new HttpsError("invalid-argument", "A valid expectedVersion is required.");
  }
  return value;
}

function batch3Uid(req) {
  if (!req.auth?.uid) {
    throw new HttpsError("unauthenticated", "Sign in to continue.");
  }
  return req.auth.uid;
}

function batch3Event(action, recordType, recordId, actor, metadata = {}) {
  return {
    action,
    recordType,
    recordId,
    actorUid: actor.uid,
    actorRole: actor.role,
    metadata,
    createdAt: FieldValue.serverTimestamp()
  };
}

async function batch3Actor(tx, req, roles, message) {
  const profile = await requireEquipmentActorInTransaction(tx, req, roles, message);
  return {
    uid: req.auth.uid,
    role: profile.role
  };
}

exports.manageBilling = onCall(async req => {
  const data = requestData(req);
  const action = batch3Text(data.action, "action", 40);
  const uid = batch3Uid(req);

  if (action === "createInvoice") {
    rejectFields(data, new Set([
      "action", "clientType", "clientUid", "clientName",
      "clientContact", "sampleId", "appointmentId",
      "lineItems", "discountKobo"
    ]));

    const clientType = batch3Text(data.clientType, "clientType", 20);
    if (!["internal", "external"].includes(clientType)) {
      throw new HttpsError("invalid-argument", "Invalid client type.");
    }

    const clientUid = data.clientUid
      ? batch3Text(data.clientUid, "clientUid", 128)
      : null;

    if (clientType === "internal" && !clientUid) {
      throw new HttpsError("invalid-argument", "Internal invoices require a client UID.");
    }
    if (clientType === "external" && clientUid) {
      throw new HttpsError("invalid-argument", "External invoices must not contain a client UID.");
    }

    const clientName = batch3Text(data.clientName, "clientName", 160);
    const clientContact = batch3Text(data.clientContact || "", "clientContact", 120, false);
    const sampleId = data.sampleId ? batch3Text(data.sampleId, "sampleId", 128) : null;
    const appointmentId = data.appointmentId
      ? batch3Text(data.appointmentId, "appointmentId", 128)
      : null;

    if (!Array.isArray(data.lineItems) || data.lineItems.length < 1 || data.lineItems.length > 20) {
      throw new HttpsError("invalid-argument", "Provide between 1 and 20 invoice line items.");
    }

    const lineItems = data.lineItems.map((item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new HttpsError("invalid-argument", `Invalid line item ${index + 1}.`);
      }
      const description = batch3Text(item.description, `Line ${index + 1} description`, 160);
      const quantity = item.quantity;
      if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 100000) {
        throw new HttpsError("invalid-argument", `Invalid quantity on line ${index + 1}.`);
      }
      const unitPriceKobo = batch3Money(item.unitPriceKobo, `Line ${index + 1} unit price`, true);
      const lineTotalKobo = quantity * unitPriceKobo;
      if (!Number.isSafeInteger(lineTotalKobo)) {
        throw new HttpsError("invalid-argument", "Invoice line total is too large.");
      }
      return { description, quantity, unitPriceKobo, lineTotalKobo };
    });

    const subtotalKobo = lineItems.reduce((sum, item) => sum + item.lineTotalKobo, 0);
    if (!Number.isSafeInteger(subtotalKobo)) {
      throw new HttpsError("invalid-argument", "Invoice total is too large.");
    }

    const discountKobo = batch3Money(data.discountKobo ?? 0, "discountKobo", true);
    if (discountKobo > subtotalKobo) {
      throw new HttpsError("invalid-argument", "Discount cannot exceed the subtotal.");
    }

    const totalKobo = subtotalKobo - discountKobo;
    if (totalKobo < 1) {
      throw new HttpsError("invalid-argument", "Invoice total must be greater than zero.");
    }

    const invoiceRef = db.collection("invoices").doc();
    const eventRef = db.collection("invoiceEvents").doc();
    const auditRef = db.collection("auditLogs").doc();

    await db.runTransaction(async tx => {
      const actor = await batch3Actor(
        tx, req, BATCH3_BILLING_ROLES,
        "You are not authorized to create invoices."
      );

      if (clientType === "internal") {
        const clientSnapshot = await tx.get(db.doc(`users/${clientUid}`));
        const clientProfile = clientSnapshot.exists ? clientSnapshot.data() : null;

        if (
          !clientProfile ||
          clientProfile.status !== "active" ||
          !["researcher", "student"].includes(clientProfile.role)
        ) {
          throw new HttpsError(
            "failed-precondition",
            "The internal client must be an active researcher or student."
          );
        }
      }

      const invoice = {
        invoiceRef: `FUW-INV-${invoiceRef.id.toUpperCase()}`,
        clientType,
        clientUid,
        clientName,
        clientContact,
        sampleId,
        appointmentId,
        lineItems,
        subtotalKobo,
        discountKobo,
        totalKobo,
        paidKobo: 0,
        balanceKobo: totalKobo,
        currency: "NGN",
        status: "issued",
        version: 1,
        createdByUid: actor.uid,
        createdByRole: actor.role,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      };

      tx.create(invoiceRef, invoice);
      tx.create(eventRef, {
        invoiceId: invoiceRef.id,
        clientUid,
        action: "created",
        actorUid: actor.uid,
        actorRole: actor.role,
        createdAt: FieldValue.serverTimestamp()
      });
      tx.create(auditRef, auditRecord(
        req, "billing.invoice.created", "invoice", invoiceRef.id,
        { totalKobo, currency: "NGN", clientType }, actor.role
      ));
    });

    return { invoiceId: invoiceRef.id, invoiceRef: `FUW-INV-${invoiceRef.id.toUpperCase()}` };
  }

  if (action === "recordPayment") {
    rejectFields(data, new Set([
      "action", "invoiceId", "amountKobo", "method", "reference", "expectedVersion"
    ]));

    const invoiceId = batch3Text(data.invoiceId, "invoiceId", 128);
    const amountKobo = batch3Money(data.amountKobo, "amountKobo");
    const method = batch3Text(data.method, "method", 30);
    if (!["cash", "bank_transfer", "pos", "other"].includes(method)) {
      throw new HttpsError("invalid-argument", "Invalid payment method.");
    }
    const reference = batch3Text(data.reference || "", "reference", 120, false);
    const expectedVersion = batch3Version(data.expectedVersion);

    const invoiceRef = db.collection("invoices").doc(invoiceId);
    const paymentRef = db.collection("payments").doc();
    const eventRef = db.collection("invoiceEvents").doc();
    const auditRef = db.collection("auditLogs").doc();

    await db.runTransaction(async tx => {
      const actor = await batch3Actor(
        tx, req, BATCH3_BILLING_ROLES,
        "You are not authorized to record payments."
      );
      const snapshot = await tx.get(invoiceRef);
      if (!snapshot.exists) throw new HttpsError("not-found", "Invoice not found.");

      const invoice = snapshot.data();
      if (invoice.version !== expectedVersion) {
        throw new HttpsError("aborted", "Invoice changed. Refresh and try again.");
      }
      if (["void", "paid"].includes(invoice.status)) {
        throw new HttpsError("failed-precondition", "This invoice cannot accept another payment.");
      }
      if (amountKobo > invoice.balanceKobo) {
        throw new HttpsError("invalid-argument", "Payment exceeds the outstanding balance.");
      }

      const paidKobo = invoice.paidKobo + amountKobo;
      const balanceKobo = invoice.totalKobo - paidKobo;
      const status = balanceKobo === 0 ? "paid" : "partially_paid";

      tx.create(paymentRef, {
        invoiceId,
        invoiceRef: invoice.invoiceRef,
        clientUid: invoice.clientUid || null,
        amountKobo,
        currency: "NGN",
        method,
        reference,
        recordedByUid: actor.uid,
        recordedByRole: actor.role,
        receivedAt: FieldValue.serverTimestamp()
      });
      tx.update(invoiceRef, {
        paidKobo,
        balanceKobo,
        status,
        version: invoice.version + 1,
        updatedAt: FieldValue.serverTimestamp()
      });
      tx.create(eventRef, {
        invoiceId,
        clientUid: invoice.clientUid || null,
        action: "payment_recorded",
        amountKobo,
        paymentId: paymentRef.id,
        actorUid: actor.uid,
        actorRole: actor.role,
        createdAt: FieldValue.serverTimestamp()
      });
      tx.create(auditRef, auditRecord(
        req, "billing.payment.recorded", "invoice", invoiceId,
        { paymentId: paymentRef.id, amountKobo, method }, actor.role
      ));
    });

    return { paymentId: paymentRef.id };
  }

  if (action === "voidInvoice") {
    rejectFields(data, new Set(["action", "invoiceId", "reason", "expectedVersion"]));

    const invoiceId = batch3Text(data.invoiceId, "invoiceId", 128);
    const reason = batch3Text(data.reason, "reason", 500);
    const expectedVersion = batch3Version(data.expectedVersion);
    const invoiceRef = db.collection("invoices").doc(invoiceId);
    const eventRef = db.collection("invoiceEvents").doc();
    const auditRef = db.collection("auditLogs").doc();

    await db.runTransaction(async tx => {
      const actor = await batch3Actor(
        tx, req, ["administrator", "director", "finance_officer"],
        "You are not authorized to void invoices."
      );
      const snapshot = await tx.get(invoiceRef);
      if (!snapshot.exists) throw new HttpsError("not-found", "Invoice not found.");
      const invoice = snapshot.data();

      if (invoice.version !== expectedVersion) {
        throw new HttpsError("aborted", "Invoice changed. Refresh and try again.");
      }
      if (invoice.paidKobo !== 0 || invoice.status === "paid") {
        throw new HttpsError("failed-precondition", "An invoice with recorded payments cannot be voided.");
      }
      if (invoice.status === "void") {
        throw new HttpsError("failed-precondition", "Invoice is already void.");
      }

      tx.update(invoiceRef, {
        status: "void",
        voidReason: reason,
        voidedByUid: actor.uid,
        voidedAt: FieldValue.serverTimestamp(),
        version: invoice.version + 1,
        updatedAt: FieldValue.serverTimestamp()
      });
      tx.create(eventRef, {
        invoiceId,
        clientUid: invoice.clientUid || null,
        action: "voided",
        reason,
        actorUid: actor.uid,
        actorRole: actor.role,
        createdAt: FieldValue.serverTimestamp()
      });
      tx.create(auditRef, auditRecord(
        req, "billing.invoice.voided", "invoice", invoiceId, { reason }, actor.role
      ));
    });

    return { invoiceId, status: "void" };
  }

  throw new HttpsError("invalid-argument", "Unknown billing action.");
});

exports.manageAppointment = onCall(async req => {
  const data = requestData(req);
  const action = batch3Text(data.action, "action", 40);
  const uid = batch3Uid(req);

  const managerActions = [
    "createExternal", "schedule", "reschedule", "approve",
    "reject", "complete"
  ];

  if (action === "request" || action === "createExternal") {
    const external = action === "createExternal";
    rejectFields(data, new Set([
      "action", "clientName", "clientContact", "serviceType",
      "requestedDate", "notes"
    ]));

    const clientName = batch3Text(data.clientName, "clientName", 160);
    const clientContact = batch3Text(data.clientContact || "", "clientContact", 120, false);
    const serviceType = batch3Text(data.serviceType, "serviceType", 120);
    const requestedDate = batch3Text(data.requestedDate, "requestedDate", 40);
    const date = new Date(requestedDate);
    if (!Number.isFinite(date.getTime())) {
      throw new HttpsError("invalid-argument", "Provide a valid requested date.");
    }
    const notes = batch3Text(data.notes || "", "notes", 1000, false);

    const appointmentRef = db.collection("appointments").doc();
    const eventRef = db.collection("appointmentEvents").doc();
    const auditRef = db.collection("auditLogs").doc();

    await db.runTransaction(async tx => {
      const actor = await batch3Actor(
        tx, req,
        external ? BATCH3_APPOINTMENT_MANAGERS : ["researcher", "student"],
        external
          ? "You are not authorized to create external-client appointments."
          : "Only researchers and students can request appointments."
      );

      const appointment = {
        appointmentRef: `FUW-APT-${appointmentRef.id.toUpperCase()}`,
        appointmentType: external ? "external" : "internal",
        requesterUid: external ? null : uid,
        clientUid: external ? null : uid,
        clientName,
        clientContact,
        serviceType,
        requestedDate: Timestamp.fromDate(date),
        scheduledAt: null,
        notes,
        status: "pending",
        version: 1,
        createdByUid: actor.uid,
        createdByRole: actor.role,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      };

      tx.create(appointmentRef, appointment);
      tx.create(eventRef, {
        appointmentId: appointmentRef.id,
        requesterUid: appointment.requesterUid,
        action: "requested",
        actorUid: actor.uid,
        actorRole: actor.role,
        createdAt: FieldValue.serverTimestamp()
      });
      tx.create(auditRef, auditRecord(
        req, "appointment.created", "appointment", appointmentRef.id,
        { appointmentType: appointment.appointmentType, serviceType }, actor.role
      ));
    });

    return {
      appointmentId: appointmentRef.id,
      appointmentRef: `FUW-APT-${appointmentRef.id.toUpperCase()}`
    };
  }

  if (managerActions.includes(action) || action === "cancel") {
    rejectFields(data, new Set([
      "action", "appointmentId", "scheduledAt", "reason",
      "expectedVersion"
    ]));

    const appointmentId = batch3Text(data.appointmentId, "appointmentId", 128);
    const expectedVersion = batch3Version(data.expectedVersion);
    const reason = batch3Text(data.reason || "", "reason", 500, false);
    let scheduledAt = null;

    if (["schedule", "reschedule"].includes(action)) {
      const dateText = batch3Text(data.scheduledAt, "scheduledAt", 40);
      const date = new Date(dateText);
      if (!Number.isFinite(date.getTime())) {
        throw new HttpsError("invalid-argument", "Provide a valid scheduled date and time.");
      }
      scheduledAt = Timestamp.fromDate(date);
    }

    const appointmentRef = db.collection("appointments").doc(appointmentId);
    const eventRef = db.collection("appointmentEvents").doc();
    const auditRef = db.collection("auditLogs").doc();

    await db.runTransaction(async tx => {
      const manager = managerActions.includes(action);
      const actor = await batch3Actor(
        tx, req,
        manager ? BATCH3_APPOINTMENT_MANAGERS : ROLES,
        "You are not authorized to change this appointment."
      );

      const snapshot = await tx.get(appointmentRef);
      if (!snapshot.exists) throw new HttpsError("not-found", "Appointment not found.");
      const appointment = snapshot.data();

      if (appointment.version !== expectedVersion) {
        throw new HttpsError("aborted", "Appointment changed. Refresh and try again.");
      }

      if (!manager && appointment.requesterUid !== uid) {
        throw new HttpsError("permission-denied", "You can only cancel your own appointment.");
      }

      let status = appointment.status;
      const updates = {};

      if (action === "approve") {
        if (status !== "pending") throw new HttpsError("failed-precondition", "Only pending appointments can be approved.");
        status = "approved";
      } else if (action === "reject") {
        if (status !== "pending") throw new HttpsError("failed-precondition", "Only pending appointments can be rejected.");
        status = "rejected";
      } else if (action === "schedule") {
        if (!["pending", "approved"].includes(status)) {
          throw new HttpsError("failed-precondition", "This appointment cannot be scheduled.");
        }
        status = "scheduled";
        updates.scheduledAt = scheduledAt;
      } else if (action === "reschedule") {
        if (status !== "scheduled") throw new HttpsError("failed-precondition", "Only scheduled appointments can be rescheduled.");
        updates.scheduledAt = scheduledAt;
      } else if (action === "complete") {
        if (status !== "scheduled") throw new HttpsError("failed-precondition", "Only scheduled appointments can be completed.");
        status = "completed";
      } else if (action === "cancel") {
        if (["completed", "cancelled", "rejected"].includes(status)) {
          throw new HttpsError("failed-precondition", "This appointment cannot be cancelled.");
        }
        status = "cancelled";
      }

      updates.status = status;
      updates.version = appointment.version + 1;
      updates.updatedAt = FieldValue.serverTimestamp();
      updates.lastActionByUid = actor.uid;
      updates.lastActionByRole = actor.role;
      if (reason) updates.lastActionReason = reason;

      tx.update(appointmentRef, updates);
      tx.create(eventRef, {
        appointmentId,
        requesterUid: appointment.requesterUid || null,
        action,
        reason,
        scheduledAt,
        actorUid: actor.uid,
        actorRole: actor.role,
        createdAt: FieldValue.serverTimestamp()
      });
      tx.create(auditRef, auditRecord(
        req, `appointment.${action}`, "appointment", appointmentId,
        { status, reason }, actor.role
      ));
    });

    return { appointmentId, action };
  }

  throw new HttpsError("invalid-argument", "Unknown appointment action.");
});

async function runOperationalReportStage(stage, action) {
  try {
    return await action();
  } catch (error) {
    if (error && (typeof error === "object" || typeof error === "function")) {
      if (typeof error.adminOperationStage !== "string") {
        try {
          Object.defineProperty(error, "adminOperationStage", {
            value: stage,
            configurable: true,
            writable: true
          });
        } catch {
          const staged = new Error("Operational report operation failed.");
          for (const key of ["code", "firebaseErrorCode"]) {
            if (typeof error[key] === "string" || (typeof error[key] === "number" && Number.isInteger(error[key]))) {
              staged[key] = error[key];
            }
          }
          staged.adminOperationStage = stage;
          throw staged;
        }
      }
      throw error;
    }

    const staged = new Error("Operational report operation failed.");
    staged.adminOperationStage = stage;
    throw staged;
  }
}

exports.getOperationalReport = onCall(async req => {
  const uid = batch3Uid(req);
  const profileSnap = await runOperationalReportStage("report_authorization_profile_read",
    () => db.doc(`users/${uid}`).get());
  if (!profileSnap.exists) {
    throw new HttpsError("permission-denied", "You are not authorized to view operational reports.");
  }
  const actor = requireEquipmentActorProfile(
    uid,
    profileSnap.data(),
    BATCH3_REPORT_ROLES,
    "You are not authorized to view operational reports."
  );
  const report = {
    generatedAt: new Date().toISOString(),
    generatedByRole: actor.role
  };
  const role = actor.role;
  const count = async (collectionName, stage) => {
    const result = await runOperationalReportStage(stage,
      () => db.collection(collectionName).count().get());
    return result.data().count;
  };

  const tasks = [];

  if (["administrator", "director", "coordinator"].includes(role)) {
    tasks.push(
      count("equipment", "report_count_equipment").then(value => { report.equipmentRecords = value; }),
      count("samples", "report_count_samples").then(value => { report.samples = value; }),
      count("sampleTests", "report_count_sample_tests").then(value => { report.assignedTests = value; }),
      count("testResults", "report_count_test_results").then(value => { report.testResults = value; }),
      count("appointments", "report_count_appointments").then(value => { report.appointments = value; }),
      count("safetyIncidents", "report_count_safety_incidents").then(value => { report.safetyIncidents = value; })
    );
  }

  if (["administrator", "director", "coordinator", "store_officer"].includes(role)) {
    tasks.push(
      count("reagents", "report_count_reagents").then(value => { report.reagentTypes = value; }),
      count("reagentStockBatches", "report_count_reagent_stock_batches").then(value => { report.stockBatches = value; })
    );
  }

  if (["administrator", "director", "coordinator", "finance_officer"].includes(role)) {
    tasks.push(
      count("invoices", "report_count_invoices").then(value => { report.invoices = value; }),
      count("payments", "report_count_payments").then(value => { report.paymentRecords = value; }),
      runOperationalReportStage("report_invoice_totals", () => db.collection("invoices")
        .where("status", "!=", "void")
        .get())
        .then(invoiceSnapshot => {
          const totals = {
            totalInvoicedKobo: 0,
            totalPaidKobo: 0,
            totalOutstandingKobo: 0
          };
          for (const invoiceDocument of invoiceSnapshot.docs) {
            const invoice = invoiceDocument.data();
            for (const [totalKey, field] of [
              ["totalInvoicedKobo", "totalKobo"],
              ["totalPaidKobo", "paidKobo"],
              ["totalOutstandingKobo", "balanceKobo"]
            ]) {
              const amount = invoice[field];
              if (typeof amount === "number" && Number.isFinite(amount)) {
                totals[totalKey] += amount;
              }
            }
          }
          Object.assign(report, totals);
        })
    );
  }

  if (role === "safety_officer") {
    tasks.push(
      count("safetyIncidents", "report_count_safety_incidents").then(value => { report.safetyIncidents = value; })
    );
  }

  await Promise.all(tasks);
  return report;
});
// BATCH3_BACKEND_END
