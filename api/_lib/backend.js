const { createRequire } = require("module");

const backendPath = require.resolve("../../functions/index.js");
const backendRequire = createRequire(backendPath);

module.exports = {
  handlers: backendRequire(backendPath),
  getAuth: backendRequire("firebase-admin/auth").getAuth
};
