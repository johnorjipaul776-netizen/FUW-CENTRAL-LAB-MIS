const admin = require('../functions/node_modules/firebase-admin');

const authEmulatorHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
if (!['127.0.0.1:9099', 'localhost:9099'].includes(authEmulatorHost)) {
  throw new Error('Refusing to change a password: set FIREBASE_AUTH_EMULATOR_HOST to 127.0.0.1:9099 to target the local Auth Emulator.');
}

admin.initializeApp({
  projectId: 'fuw-central-lab-mis'
});

async function main() {
  const email = process.env.ADMIN_EMAIL;
  const password = process.env.ADMIN_PASSWORD;

  if (!email || !password) {
    throw new Error('Missing administrator email or password.');
  }

  const user = await admin.auth().getUserByEmail(email);

  await admin.auth().updateUser(user.uid, {
    password: password
  });

  console.log(`SUCCESS: Auth Emulator password updated for UID ${user.uid}.`);
}

main().catch(error => {
  console.error('FAILED:', error.message);
  process.exitCode = 1;
});
