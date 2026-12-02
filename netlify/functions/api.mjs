import serverless from "serverless-http";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const { createDatabase } = require("../../db.js");
const { createApplication, seedPlatformAdmin } = require("../../http-app.js");

const isNetlifyDev = process.env.CONTEXT === "dev" || process.env.NETLIFY_DEV === "true";
const isProduction = process.env.CONTEXT === "production"
  || (!process.env.CONTEXT && process.env.NODE_ENV === "production");
const requiredVariables = ["ADMIN_USERNAME", "ADMIN_PASSWORD"];
if (!isNetlifyDev) requiredVariables.push("DATABASE_URL");
if (!process.env.PUBLIC_BASE_URL && !process.env.URL && !isNetlifyDev) {
  requiredVariables.push("PUBLIC_BASE_URL");
}
const missingVariables = requiredVariables.filter(name => !process.env[name]);
if (missingVariables.length) {
  throw new Error(`Missing Netlify environment variables: ${missingVariables.join(", ")}`);
}
if (process.env.ADMIN_PASSWORD.length < 24) {
  throw new Error("ADMIN_PASSWORD must contain at least 24 characters.");
}

const configuredPublicUrl = process.env.PUBLIC_BASE_URL || process.env.URL
  || "http://localhost:8888";
const publicUrl = new URL(configuredPublicUrl);
if ((isProduction && publicUrl.protocol !== "https:") || !["http:", "https:"].includes(publicUrl.protocol)
  || publicUrl.pathname !== "/" || publicUrl.search
  || publicUrl.hash || publicUrl.username || publicUrl.password) {
  throw new Error("PUBLIC_BASE_URL must be an origin; production URLs must use HTTPS.");
}

const database = createDatabase({
  databaseUrl: process.env.DATABASE_URL,
  poolMax: 1,
  migrationsDirectory: path.join(process.cwd(), "migrations")
});
const application = createApplication({
  database,
  adminUsername: process.env.ADMIN_USERNAME,
  adminPassword: process.env.ADMIN_PASSWORD,
  isProduction,
  publicBaseUrl: publicUrl.origin
});
const invokeApplication = serverless(application);
let initialization;

async function ensureInitialized() {
  if (!initialization) {
    initialization = (async () => {
      await database.initialize();
      await seedPlatformAdmin(database, process.env.ADMIN_USERNAME, process.env.ADMIN_PASSWORD);
    })().catch(error => {
      initialization = undefined;
      throw error;
    });
  }
  await initialization;
}

export default async function handler(request, context) {
  await ensureInitialized();
  const requestUrl = new URL(request.url);
  const event = {
    version: "2.0",
    rawPath: requestUrl.pathname,
    rawQueryString: requestUrl.search.slice(1),
    headers: Object.fromEntries(request.headers),
    requestContext: {
      http: {
        method: request.method,
        path: requestUrl.pathname,
        sourceIp: context.ip || "127.0.0.1"
      }
    },
    body: request.body ? await request.text() : "",
    isBase64Encoded: false
  };
  const result = await invokeApplication(event, context);
  const headers = new Headers(result.headers);
  for (const cookie of result.cookies || []) headers.append("set-cookie", cookie);
  const body = result.isBase64Encoded ? Buffer.from(result.body, "base64") : result.body;
  return new Response(body, { status: result.statusCode, headers });
}

export const config = {
  path: "/api/*",
  method: ["GET", "POST", "PATCH", "DELETE"]
};
