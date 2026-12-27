const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env"), override: true });
const mongoose = require("mongoose");
const User = require("../models/User");
const { verifyPassword } = require("../utils/passwordUtils");

(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  const email = "test.admin@qrscan.dev";
  const user = await User.findOne({ email });
  if (!user) {
    console.log("NO USER FOUND for", email);
  } else {
    console.log("User found:", user.email, "role:", user.role);
    console.log("passwordHash:", user.passwordHash);
    console.log("verify 'Test@1234':", await verifyPassword("Test@1234", user.passwordHash));
  }
  await mongoose.disconnect();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
