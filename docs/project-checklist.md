# Project Checklist

Statuses: **Completed** · **Implemented, not tested** · **Tested** · **Pending** · **Blocked** (configuration or missing institutional information).

| Phase | Item | Status |
|---|---|---|
| 1 | Inspect Stitch ZIP | Completed |
| 1 | `docs/design-audit.md` | Completed |
| 1 | Screen inventory (149 screens) and gap analysis | Completed (this checklist and audit) |
| 1 | Architecture, collections, information requests | Completed (in chat; formal docs Pending) |
| 2 | Project structure, CSS tokens, base components (button, card, badge, alert, dialog, toast, forms, table styles), app shell, role-aware sidebar | Implemented, not tested (JS syntax-checked only; not rendered in a browser) |
| 2 | Firebase config module, sign-in, forgot password, pending/restricted screens, profile + change password | Implemented, not tested |
| 2 | Route guard using custom claims (role, status) | Implemented, not tested |
| 2 | Cloud Functions: adminCreateUser, setUserRole, setUserStatus (with audit entries) | Implemented, not tested |
| 2 | Firestore rules: default-deny, users and auditLogs only | Implemented, not tested |
| 2 | First-admin bootstrap script | Implemented, not tested |
| 2 | Draft permission matrix in `config/roles.js` | Pending approval by project team; `docs/permissions-matrix.md` not written |
| 2 | Notification bell, global search | Pending (omitted from header until functional) |
| 3 | Equipment, bookings, samples, tests, results | Pending |
| 4 | Inventory, calibration, maintenance, appointments, safety | Pending |
| 5 | Clients, users, billing, reports, audit, setup wizard | Pending |
| 6 | Cloud Functions, Firestore rules, indexes, emulator tests | Pending |
| 7 | Hosting config, deployment guide, security and cost review | Pending |
| — | Firebase connection verified against `fuw-central-lab-mis` | Blocked: no network access in this build environment; must be verified on your machine |
| — | Cloudinary preset unsigned/signed check | Blocked: cannot reach Cloudinary from here; needs your Cloudinary console |
| — | Cloud Functions deployment | Blocked: requires Firebase Blaze plan (your approval) |
