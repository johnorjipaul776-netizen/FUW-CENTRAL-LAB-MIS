// Roles and navigation registry.
// DRAFT permission assignment: to be reviewed against docs/permissions-matrix.md and approved by the project team.
// Frontend visibility is a convenience only. Real enforcement is in firestore.rules and Cloud Functions.
export const ROLES = {
  administrator:    "Administrator",
  director:         "Laboratory Director",
  coordinator:      "Laboratory Coordinator",
  senior_scientist: "Senior Scientist",
  scientist:        "Scientist",
  technician:       "Laboratory Technician",
  store_officer:    "Store Officer",
  finance_officer:  "Finance Officer",
  safety_officer:   "Safety Officer",
  researcher:       "Researcher",
  student:          "Student"
};
export const ROLE_KEYS = Object.keys(ROLES);
const ALL = ROLE_KEYS;
const STAFF = ["administrator","director","coordinator","senior_scientist","scientist","technician"];

// ready:false entries are planned modules. They are hidden from navigation until their pages exist.
export const NAV = [
  { group: "Overview", items: [
    { id: "dashboard", label: "Dashboard", icon: "layout-dashboard", href: "/index.html", roles: ALL, ready: true }
  ]},
  { group: "Laboratory Operations", items: [
    { id: "equipment", label: "Equipment", icon: "flask-conical", href: "/pages/equipment/index.html", roles: ALL, ready: true },
    { id: "bookings",  label: "Equipment Bookings", icon: "calendar", href: "/pages/equipment/index.html#bookings", roles: ALL, ready: true },
    { id: "samples",   label: "Samples", icon: "flask-conical", href: "/pages/samples/index.html", roles: [...STAFF,"researcher","student"], ready: true },
    { id: "tests",     label: "Test Management", icon: "flask-conical", href: "/pages/tests/index.html", roles: STAFF, ready: true },
    { id: "results",   label: "Results & Approvals", icon: "shield-check", href: "/pages/results/index.html", roles: [...STAFF,"researcher","student"], ready: true }
  ]},
  { group: "Resources", items: [
    { id: "inventory",   label: "Reagent Inventory", icon: "flask-conical", href: "/pages/inventory/index.html", roles: ["administrator","director","coordinator","store_officer"], ready: true },
    { id: "calibration", label: "Calibration", icon: "sliders", href: "/pages/calibration/index.html", roles: STAFF, ready: true },
    { id: "maintenance", label: "Maintenance", icon: "flask-conical", href: "/pages/maintenance/index.html", roles: STAFF, ready: true },
    { id: "safety",      label: "Safety Incidents", icon: "shield-check", href: "/pages/safety/index.html", roles: ["administrator","director","safety_officer","coordinator"], ready: true }
  ]},
  { group: "Administration", items: [
    { id: "appointments", label: "Appointments", icon: "calendar", href: "/pages/appointments/index.html", roles: ["administrator","director","coordinator","finance_officer","researcher","student"], ready: true },
    { id: "billing",      label: "Billing & Payments", icon: "flask-conical", href: "/pages/billing/index.html", roles: ["administrator","director","finance_officer","researcher","student"], ready: true },
    { id: "reports",      label: "Reports", icon: "flask-conical", href: "/pages/reports/index.html", roles: ["administrator","director","coordinator","finance_officer","store_officer","safety_officer"], ready: true }
  ]},
  { group: "System", items: [
    { id: "users",    label: "User Management", icon: "user", href: "/pages/users/index.html", roles: ["administrator"], ready: true },
  ]}
];

// Pages every signed-in, active user may open (not shown as module nav entries).
export const COMMON_PAGES = ["profile"];

export function navFor(role) {
  return NAV.map(g => ({ group: g.group, items: g.items.filter(i => i.ready && i.roles.includes(role)) }))
            .filter(g => g.items.length);
}
export function canAccess(role, pageId) {
  if (COMMON_PAGES.includes(pageId)) return !!ROLES[role];
  const item = NAV.flatMap(g => g.items).find(i => i.id === pageId);
  return !!item && item.roles.includes(role);
}
export function plannedModulesFor(role) {
  return NAV.flatMap(g => g.items).filter(i => !i.ready && i.roles.includes(role)).map(i => i.label);
}
