module.exports = {
  handlers: require("../../functions/index.js"),
  getAuth: require("firebase-admin/auth").getAuth
};
