# Vercel backend configuration

The Vercel API routes reuse the callable handlers in `functions/index.js`; they do not deploy Firebase Cloud Functions. Each frontend call sends the current Firebase Authentication ID token to `/api/functions/<operation>`. The API verifies the token (including revoked-token checks), then the existing handler continues to enforce its live Firestore role/profile checks, validation, transactions, and audit writes. Firebase Admin credentials remain server-side.

## Vercel environment variables

Configure the Firebase variables for every Vercel environment that should run the backend (Production, and Preview if used):

| Variable | Value |
| --- | --- |
| `FIREBASE_PROJECT_ID` | `fuw-central-lab-mis` |
| `FIREBASE_CLIENT_EMAIL` | The server service account's client email |
| `FIREBASE_PRIVATE_KEY` | The matching private key, stored as a Vercel secret. A multiline value or a value with `\n` escapes is accepted. |

`CRON_SECRET` is additionally required only if the protected admin-operation recovery endpoint will be used. Set it to a long random secret.

Use a service account with only the Firebase Authentication user-management and Firestore access required by these handlers. Add these values in Vercel Project Settings → Environment Variables; do not add them to frontend-prefixed variables, source files, or client configuration. The Firebase web API key in `public/js/config/firebase.js` is a client identifier, not the Admin credential.

Set the Vercel project Root Directory to the repository root, use Node.js 22, and keep the Output Directory set to `public` (as in `vercel.json`). No frontend build command or additional paid service is required by this configuration.

## Admin-operation recovery

The former Firestore-create trigger is replaced by the existing synchronous `drainAdminOperations()` attempts inside user creation and role/status updates. Queue and audit records remain durable, and the original reconciliation handler is available at `POST /api/cron/reconcile-admin-operations` with `Authorization: Bearer <CRON_SECRET>`. The route is intentionally not scheduled here: automatic Vercel Cron frequency and availability depend on the Vercel plan, and this migration must not introduce a paid service. If a user operation remains pending after a transient failure, an operator can invoke this route or an administrator can use the existing reconciliation workflow.

The Firebase Functions emulator remains available for local development when the existing `?emulator=1` opt-in is used. No Firebase production data is changed by this migration, and no deployment is performed.
