# Vercel backend configuration

The Vercel API routes reuse the callable handlers in `functions/index.js`; they do not deploy Firebase Cloud Functions. Each frontend call sends the current Firebase Authentication ID token to `/api/functions/<operation>`. The API verifies the token (including revoked-token checks), then the existing handler continues to enforce its live Firestore role/profile checks, validation, transactions, and audit writes. Firebase Admin credentials remain server-side.

## Vercel environment variables

Configure the Firebase variables for every Vercel environment that should run the backend (Production, and Preview if used):

| Variable | Value |
| --- | --- |
| `FIREBASE_PROJECT_ID` | `fuw-central-lab-mis` |
| `FIREBASE_CLIENT_EMAIL` | The server service account's client email |
| `FIREBASE_PRIVATE_KEY` | The matching private key, stored as a Vercel secret. A multiline value or a value with `\n` escapes is accepted. |
| `FIREBASE_WEB_API_KEY` | The Firebase Web API key for `fuw-central-lab-mis`, matching `apiKey` in `public/js/config/firebase.js`. This is a project identifier, not a secret. |

`CRON_SECRET` is additionally required only if the protected admin-operation recovery endpoint will be used. Set it to a long random secret.

Use a service account with only the Firebase Authentication user-management and Firestore access required by these handlers. Add service-account values as server-only variables in Vercel Project Settings; never put the service-account email or private key in frontend-prefixed variables, source files, or client configuration. Configure `FIREBASE_WEB_API_KEY` separately as the matching project Web API key; this key is already a public client identifier in `public/js/config/firebase.js`, not an Admin credential.

The Firebase Web API key is used server-side only to call Firebase Authentication's supported `accounts:sendOobCode` REST endpoint. Configure the same `FIREBASE_WEB_API_KEY` in Vercel and the Firebase Functions runtime (for Firebase CLI deployments, use an uncommitted `functions/.env.fuw-central-lab-mis` or equivalent runtime environment configuration). Its API restrictions must allow the Identity Toolkit API; do not apply HTTP-referrer-only restrictions to this server-to-server use. The key is not an authorization credential: password setup remains gated by the server's live administrator check and the provisioned-user/operation binding.

Set the Vercel project Root Directory to the repository root, use Node.js 22, and keep the Output Directory set to `public` (as in `vercel.json`). No frontend build command or additional paid service is required by this configuration.

## Admin-operation recovery

Vercel invokes the bounded `drainAdminOperations()` worker synchronously from user creation and authenticated administrator recovery actions. The Firebase Firestore trigger and scheduled reconciler remain exported, but they must not be assumed to run unless Firebase Functions are deployed. The protected Vercel recovery route is available at `POST /api/cron/reconcile-admin-operations` with `Authorization: Bearer <CRON_SECRET>`; this repository does not schedule it. The User Management **Check status** action now invokes the same worker, processes eligible due work and then returns the latest persisted operation state. It respects the worker lease, retry backoff and retry limits; a busy response means the administrator should check again after the active worker releases its lease. This provides an authenticated recovery path without a paid scheduler, but does not provide unattended background retries. Configure an approved scheduler only if automatic retries are required and supported by the Vercel plan.

The Firebase Functions emulator remains available for local development when the existing `?emulator=1` opt-in is used. No Firebase production data is changed by this migration, and no deployment is performed.

Admin onboarding diagnostics use structured `admin_operation_stage_failed` events with a generated operation ID, job type (`operation`, `reconciliation`, or `password_setup_email`), fixed processing stage, sanitized Firebase error code, and retry attempt. They do not include raw exception messages, user IDs, email addresses, tokens, or credentials. Safe failure stage/code values are also persisted on operation records and returned only to an authorized administrator. Auth lookup, custom-claims update/verification, Firestore profile reads, dirty-marker writes, operation completion, and failure-state persistence have separate stages. A reconciliation document is keyed by target UID, but its `operationId` points to the original/latest admin operation; reconciliation attempt counts are separate from the operation's attempts.

Status-check responses distinguish an active worker lease, retry backoff, per-user sequence blocking, reconciliation backoff, and failure-state persistence problems. Persisted retry timestamps are epoch-based Firestore timestamps and are compared using UTC milliseconds; API timestamps use ISO 8601 UTC (`Z`), which the browser formats in the administrator's local timezone. A pending email request remains queued until the linked initial role operation reaches `synchronized`.

## User password setup email

User onboarding uses Firebase Authentication's built-in password-reset email service ([documented REST API](https://cloud.google.com/identity-platform/docs/reference/rest/v1/accounts/sendOobCode)). Enable Email/Password sign-in in Firebase Authentication and keep the project's `fuw-central-lab-mis.firebaseapp.com` auth domain authorized. The reset email uses Firebase's configured password-reset template and default hosted action handler; no custom continuation URL is sent. If a custom continuation URL is introduced later, its host must be explicitly allowlisted in Firebase Authentication's authorized domains.

`adminCreateUser` writes a durable password-email operation tied to the new user's provisioning ID and initial role operation. The existing serialized worker sends the request only after role synchronization is confirmed, using `POST https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode` with `requestType: PASSWORD_RESET`, the Auth account email, the request IP required by the API, and `returnOobLink: false`. The Vercel adapter passes the platform request context to the server handler; the Firebase Functions runtime supplies its callable request context. The response body is discarded; action links/codes are not returned, stored, or logged. The temporary client IP is held only in the server-only outbox while retries remain possible and is deleted once the request is accepted or reaches terminal failure.

Email states mean `pending` (queued or waiting for a bounded retry), `accepted` (Firebase accepted the request; inbox delivery is not confirmed), or `failed`. Explicit Firebase throttling rejections can be retried; rejected requests that are safe to retry use bounded backoff. A network error, server error, or expired `sending` lease has an uncertain outcome and is not resent automatically or by the administrator retry action, because Firebase does not offer an idempotency key and the prior request may already have been accepted. The UI identifies this case and requires administrator follow-up rather than risking duplicate mail. Definitive failures can be retried by an administrator for the same provisioned user and operation. No reset links, passwords, action codes, or raw Firebase error responses are persisted or exposed. The public forgot-password flow continues to return a generic response regardless of account existence.
