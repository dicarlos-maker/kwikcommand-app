"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { Pool } = require("pg");

const ROOT = __dirname;
const MIGRATIONS_DIRECTORY = path.join(ROOT, "migrations");
const LOCAL_DATABASE_DIRECTORY = path.join(ROOT, ".data", "postgres");

function createDatabase(options = {}) {
  const databaseUrl = options.databaseUrl || process.env.DATABASE_URL;
  const usePostgres = Boolean(databaseUrl);
  let client;
  if (usePostgres) {
    client = new Pool({ connectionString: databaseUrl, ssl: options.ssl });
  } else {
    const { PGlite } = require("@electric-sql/pglite");
    client = new PGlite(options.dataDirectory || process.env.PGLITE_DATA_DIR || LOCAL_DATABASE_DIRECTORY);
  }
  let initialized = false;

  async function query(text, values) {
    if (usePostgres) return client.query(text, values);
    return client.query(text, values);
  }

  async function transaction(callback) {
    if (usePostgres) {
      const connection = await client.connect();
      try {
        await connection.query("BEGIN");
        const result = await callback({ query: (text, values) => connection.query(text, values) });
        await connection.query("COMMIT");
        return result;
      } catch (error) {
        await connection.query("ROLLBACK");
        throw error;
      } finally {
        connection.release();
      }
    }

    return client.transaction(transactionClient => callback({
      query: (text, values) => transactionClient.query(text, values)
    }));
  }

  async function migrate() {
    const migrationFiles = fs.readdirSync(MIGRATIONS_DIRECTORY)
      .filter(file => /^\d+_.+\.sql$/.test(file))
      .sort();
    await query("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");

    for (const file of migrationFiles) {
      const applied = await query("SELECT 1 FROM schema_migrations WHERE name = $1", [file]);
      if (applied.rows.length) continue;

      const migration = fs.readFileSync(path.join(MIGRATIONS_DIRECTORY, file), "utf8");
      if (usePostgres) {
        const connection = await client.connect();
        try {
          await connection.query("BEGIN");
          await connection.query(migration);
          await connection.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
          await connection.query("COMMIT");
        } catch (error) {
          await connection.query("ROLLBACK");
          throw error;
        } finally {
          connection.release();
        }
      } else {
        await client.transaction(async transaction => {
          await transaction.exec(migration);
          await transaction.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
        });
      }
    }
    initialized = true;
  }

  return {
    query,
    transaction,
    async initialize() {
      if (!initialized) await migrate();
    },
    async close() {
      if (usePostgres) await client.end();
      else await client.close();
    }
  };
}

module.exports = { createDatabase };
