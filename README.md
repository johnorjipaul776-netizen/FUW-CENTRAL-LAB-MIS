# FUW Central Laboratory Management Information System (FUW-CLMIS)

Federal University Wukari · Faculty of Computing · Department of Information Systems · Group 10.
Stack: HTML, CSS, vanilla JavaScript (ES modules), Firebase (Auth, Firestore, Functions, Hosting), Cloudinary.

**Current state: Phase 2 foundation. Written but NOT yet run against Firebase.** See `docs/project-checklist.md`.

## What exists
Login, forgot password, pending and restricted screens, role-aware shell (sidebar, header, breadcrumbs), role dashboard placeholder,
profile with change password, Cloud Functions (create user, set role, suspend/reactivate), default-deny Firestore rules, first-admin script.

## Run on Windows (PowerShell)
1. Install Node.js 20 LTS from https://nodejs.org, then reopen PowerShell. Check: `node --version`
2. Install the Firebase CLI: `npm install -g firebase-tools`, then `firebase login`
3. In the project folder: `cd functions` then `npm install` then `cd ..`
4. Start the emulators (no cloud cost or billing): `firebase emulators:start --project fuw-central-lab-mis`. Emulator Auth and Firestore data are imported from `.firebase/emulator-data` when present and exported there when you stop cleanly with Ctrl+C.
5. Open `http://localhost:5000/login.html?emulator=1` (the `?emulator=1` makes the page use local emulators)
6. Emulator-only first admin: run `scripts/bootstrap-admin.js` with `FIRESTORE_EMULATOR_HOST=127.0.0.1:8080` and `FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099` set. The script assigns the initial claims and profile. The emulator selection is remembered for the browser tab after opening a page with `?emulator=1`, so internal redirects continue using local services.

To preserve emulator data, stop the suite with Ctrl+C and allow its export to finish. The next start imports `.firebase/emulator-data`. The first run creates that export on shutdown; no existing export directory was present when this project was inspected. Keep this directory as local data and do not delete it if you need those Auth users and Firestore records.

## Before using the real Firebase project
- Firebase Console → Authentication → Get started → enable **Email/Password**.
- Firebase Console → Firestore Database → Create database (choose region carefully; it cannot be changed).
- Deploy rules only (free): `firebase deploy --only firestore:rules,firestore:indexes`
- Cloud Functions need the **Blaze** plan. Do not enable it until you have read the cost notes in `docs/deployment-guide.md` (to be written) and set a budget alert.
- Create the first administrator with `scripts/bootstrap-admin.js` (needs a service-account key kept OUTSIDE this folder).

## Known gaps
No screens for equipment, bookings, samples, results, inventory, billing, etc. yet. Cloudinary is not wired yet. No automated tests yet.
Password reset uses Firebase's default email template and hosted reset page.
