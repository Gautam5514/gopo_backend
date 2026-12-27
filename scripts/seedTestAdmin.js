#!/usr/bin/env node
"use strict";

/**
 * Upserts a fixed test admin account for manual/QA login testing.
 *
 *   node backend/scripts/seedTestAdmin.js
 *
 * Credentials can be overridden via env vars:
 *   TEST_ADMIN_EMAIL, TEST_ADMIN_PASSWORD, TEST_ADMIN_NAME
 */

const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env"), override: true });

const mongoose = require("mongoose");
const User = require("../models/User");
const { hashPassword } = require("../utils/passwordUtils");

const EMAIL = (process.env.TEST_ADMIN_EMAIL || "test.admin@qrscan.dev").trim().toLowerCase();
const PASSWORD = process.env.TEST_ADMIN_PASSWORD || "Test@1234";
const NAME = process.env.TEST_ADMIN_NAME || "Test Admin";

const run = async () => {
  const passwordHash = await hashPassword(PASSWORD);
  await mongoose.connect(process.env.MONGO_URI);

  const user = await User.findOneAndUpdate(
    { email: EMAIL },
    {
      $set: {
        name: NAME,
        email: EMAIL,
        passwordHash,
        role: "admin",
      },
    },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
  );

  console.log("Test admin ready:");
  console.log(`  email:    ${user.email}`);
  console.log(`  password: ${PASSWORD}`);
  console.log(`  role:     ${user.role}`);

  await mongoose.disconnect();
};

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Seed failed:", err);
    process.exit(1);
  });
