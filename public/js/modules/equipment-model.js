const EQUIPMENT_REGISTRARS = new Set(["administrator", "director", "coordinator", "store_officer"]);
const CATALOG_MANAGERS = new Set(["administrator", "director", "coordinator"]);
const SUPERVISOR_MANAGERS = new Set(["administrator", "director"]);

export function canRegisterEquipment(role) {
  return EQUIPMENT_REGISTRARS.has(role);
}

export function canManageEquipmentCatalog(role) {
  return CATALOG_MANAGERS.has(role);
}

export function canManageEquipmentSupervisors(role) {
  return SUPERVISOR_MANAGERS.has(role);
}

export function requiresBookingSupervisor(role) {
  return ["student", "researcher"].includes(role);
}

export function canDecideBooking(role, booking, uid) {
  if (!booking || booking.requesterUid === uid) return false;
  return role === "coordinator"
    || (["senior_scientist", "scientist"].includes(role) && booking.supervisorUid === uid);
}

function equipmentDateMillis(value) {
  if (typeof value?.toMillis === "function") return value.toMillis();
  if (typeof value?.seconds === "number") return value.seconds * 1000;
  return new Date(value).getTime();
}

export function isBookableEquipment(record) {
  if (record?.lifecycleStatus !== "active" || record?.operationalStatus !== "operational") return false;
  if (["activeSafetyHoldCount", "activeMaintenanceCount", "openServiceFaultCount"]
    .some(field => Number.isSafeInteger(record[field]) && record[field] > 0)) return false;
  if (record.calibrationRequired === true) {
    const dueAt = equipmentDateMillis(record.calibrationNextDueAt);
    if (record.calibrationStatus !== "current" || !Number.isFinite(dueAt) || dueAt <= Date.now()) return false;
  }
  return true;
}

export function bookingEligibilityReason(record) {
  if (!record || record.lifecycleStatus !== "active") return "Commissioning or inactive lifecycle";
  if (record.activeSafetyHoldCount > 0 || record.operationalStatus === "safety_hold") return "Safety hold";
  if (record.activeMaintenanceCount > 0 || record.operationalStatus === "under_maintenance") return "Under maintenance";
  if (record.openServiceFaultCount > 0 || ["out_of_service", "unserviceable"].includes(record.operationalStatus)) return "Operational restriction";
  if (record.calibrationRequired === true) {
    const dueAt = equipmentDateMillis(record.calibrationNextDueAt);
    if (record.calibrationStatus !== "current" || !Number.isFinite(dueAt) || dueAt <= Date.now()) return "Calibration due or incomplete";
  }
  return "Eligible; schedule checked on request";
}

export function displayStatus(value) {
  if (typeof value !== "string" || !value.trim()) return "Unknown";
  return value.trim().split(/[_-]+/).filter(Boolean)
    .map(part => part[0].toUpperCase() + part.slice(1).toLowerCase()).join(" ");
}

export function statusBadgeKind(value, type = "operational") {
  const status = String(value || "").toLowerCase();
  if (status === "active" || status === "operational" || status === "commissioned") return "success";
  if (status === "inactive" || status === "retired" || status === "decommissioned") return "neutral";
  if (status.includes("hold") || status.includes("maintenance") || status === "commissioning") return "warning";
  if (status.includes("out_of_service") || status === "unserviceable") return "danger";
  return type === "lifecycle" ? "info" : "warning";
}

export function sortEquipment(records) {
  return [...records].sort((a, b) => String(a.assetCode || "").localeCompare(String(b.assetCode || ""), undefined, { sensitivity: "base" }));
}

export function equipmentMatches(record, query, filters = {}) {
  const normalizedQuery = String(query || "").trim().toLocaleLowerCase();
  if (normalizedQuery) {
    const content = [record.assetCode, record.name, record.description, record.manufacturer,
      record.model, record.serialNumber, record.categoryLabel, record.locationLabel,
      displayStatus(record.lifecycleStatus), displayStatus(record.operationalStatus)]
      .filter(value => value !== undefined && value !== null).join(" ").toLocaleLowerCase();
    if (!content.includes(normalizedQuery)) return false;
  }
  return (!filters.lifecycleStatus || record.lifecycleStatus === filters.lifecycleStatus)
    && (!filters.operationalStatus || record.operationalStatus === filters.operationalStatus)
    && (!filters.categoryId || record.categoryId === filters.categoryId)
    && (!filters.locationId || record.locationId === filters.locationId);
}

export function formatEquipmentDate(value) {
  if (!value) return "—";
  let date;
  if (value instanceof Date) date = value;
  else if (typeof value?.toDate === "function") date = value.toDate();
  else if (typeof value === "string" || typeof value === "number") date = new Date(value);
  else if (typeof value?.seconds === "number") date = new Date(value.seconds * 1000);
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) return "—";
  return date.toLocaleDateString();
}

export function formatLagosDateTime(value) {
  if (!value) return "—";
  let date;
  if (value instanceof Date) date = value;
  else if (typeof value?.toDate === "function") date = value.toDate();
  else if (typeof value === "string" || typeof value === "number") date = new Date(value);
  else if (typeof value?.seconds === "number") date = new Date(value.seconds * 1000);
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) return "—";
  return new Intl.DateTimeFormat("en-NG", { timeZone: "Africa/Lagos", dateStyle: "medium", timeStyle: "short" }).format(date);
}
