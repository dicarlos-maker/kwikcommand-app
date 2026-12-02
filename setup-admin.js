"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const envPath = path.join(__dirname, ".env");
const username = process.argv[2] || "admin";

if (fs.existsSync(envPath)) {
  const existing = fs.readFileSync(envPath, "utf8");
  if (/^ADMIN_USERNAME=.+$/m.test(existing) && /^ADMIN_PASSWORD=.+$/m.test(existing)) {
    console.log("Admin credentials are already configured in .env. Existing values were not changed.");
    process.exit(0);
  }
  console.error(".env already exists but admin credentials are incomplete. Update it manually; it was not overwritten.");
  process.exit(1);
}

if (!/^[a-zA-Z0-9._-]{3,40}$/.test(username)) {
  console.error("Username must be 3–40 characters using letters, numbers, dots, underscores or hyphens.");
  process.exit(1);
}

const password = crypto.randomBytes(24).toString("hex");
const contents = [
  `ADMIN_USERNAME=${username}`,
  `ADMIN_PASSWORD=${password}`,
  "PORT=3000",
  "HOST=127.0.0.1",
  "NODE_ENV=development",
  ""
].join("\n");

try {
  fs.writeFileSync(envPath, contents, { encoding: "utf8", flag: "wx" });
} catch (error) {
  console.error("Could not create .env. Check folder permissions and try again.");
  console.error(error.message);
  process.exit(1);
}

console.log("KwikCommande admin credentials created and saved to the ignored .env file.");
console.log(`Username: ${username}`);
console.log(`Password: ${password}`);
console.log("Save this password now. It will not be printed again.");
