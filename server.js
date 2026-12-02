"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { createDatabase } = require("./db");
const { createApplication, seedPlatformAdmin } = require("./http-app");

const ROOT = __dirname;
const envPath = path.join(ROOT, ".env");
if (fs.existsSync(envPath)) {
  for (const rawLine of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim().replace(/^(['"])(.*)\1$/, "$2");
    if (!Object.prototype.hasOwnProperty.call(process.env, key)) process.env[key] = value;
  }
}

const adminUsername = process.env.ADMIN_USERNAME;
const adminPassword = process.env.ADMIN_PASSWORD;
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || "127.0.0.1";
const isProduction = process.env.NODE_ENV === "production";

if (!adminUsername || !adminPassword || adminPassword.length < 24) {
  console.error("Admin credentials are missing or too short. Run `npm run setup-admin` first.");
  process.exit(1);
}
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("PORT must be an integer between 1 and 65535.");
  process.exit(1);
}
if (isProduction && !process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required in production.");
  process.exit(1);
}
if (isProduction && !process.env.PUBLIC_BASE_URL) {
  console.error("PUBLIC_BASE_URL is required in production.");
  process.exit(1);
}

let publicOrigin;
try {
  const parsedPublicUrl = new URL(process.env.PUBLIC_BASE_URL || `http://127.0.0.1:${port}`);
  if (!["http:", "https:"].includes(parsedPublicUrl.protocol)
    || parsedPublicUrl.pathname !== "/" || parsedPublicUrl.search || parsedPublicUrl.hash
    || parsedPublicUrl.username || parsedPublicUrl.password
    || (isProduction && parsedPublicUrl.protocol !== "https:")) {
    throw new Error("Use an origin-only URL; production URLs must use HTTPS.");
  }
  publicOrigin = parsedPublicUrl.origin;
} catch (error) {
  console.error(`Invalid PUBLIC_BASE_URL: ${error.message}`);
  process.exit(1);
}

const database = createDatabase();
const application = createApplication({
  database,
  adminUsername,
  adminPassword,
  isProduction,
  publicBaseUrl: publicOrigin
});
const server = http.createServer(application);
server.headersTimeout = 10000;
server.requestTimeout = 20000;
server.keepAliveTimeout = 5000;

let stopping = false;
async function stopServer() {
  if (stopping) return;
  stopping = true;
  if (server.listening) {
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  }
  await database.close();
}

process.once("SIGINT", () => {
  stopServer().then(() => process.exit(0)).catch(error => {
    console.error("Unable to stop cleanly:", error);
    process.exit(1);
  });
});
process.once("SIGTERM", () => {
  stopServer().then(() => process.exit(0)).catch(error => {
    console.error("Unable to stop cleanly:", error);
    process.exit(1);
  });
});

async function startServer() {
  await database.initialize();
  await seedPlatformAdmin(database, adminUsername, adminPassword);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  console.log(`KwikCommande running at http://${host}:${port}`);
}

startServer().catch(async error => {
  console.error("Unable to initialize the database or start the server:", error);
  try {
    await database.close();
  } catch (closeError) {
    console.error("Unable to close the database cleanly:", closeError);
  }
  process.exitCode = 1;
});
