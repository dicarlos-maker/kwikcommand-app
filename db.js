"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { Pool } = require("pg");

const ROOT = __dirname;
const LOCAL_DATABASE_DIRECTORY = path.join(ROOT, ".data", "postgres");

function createDatabase(options = {}) {
  const databaseUrl = options.databaseUrl || process.env.DATABASE_URL;
  const migrationsDirectory = options.migrationsDirectory || path.join(ROOT, "migrations");
  const usePostgres = Boolean(databaseUrl);
  let client;
  if (usePostgres) {
    client = new Pool({
      connectionString: databaseUrl,
      ssl: options.ssl,
      max: options.poolMax
    });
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
    const migrationFiles = fs.readdirSync(migrationsDirectory)
      .filter(file => /^\d+_.+\.sql$/.test(file))
      .sort();
    const connection = usePostgres ? await client.connect() : null;
    const migrationQuery = connection
      ? (text, values) => connection.query(text, values)
      : query;

    try {
      if (connection) {
        await migrationQuery("SELECT pg_advisory_lock(hashtext('kwikcommande:migrations'))");
      }
      await migrationQuery("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");

      for (const file of migrationFiles) {
        const applied = await migrationQuery("SELECT 1 FROM schema_migrations WHERE name = $1", [file]);
        if (applied.rows.length) continue;

        const migration = fs.readFileSync(path.join(migrationsDirectory, file), "utf8");
        if (connection) {
          await migrationQuery("BEGIN");
          try {
            await migrationQuery(migration);
            await migrationQuery("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
            await migrationQuery("COMMIT");
          } catch (error) {
            await migrationQuery("ROLLBACK");
            throw error;
          }
        } else {
          await client.transaction(async transaction => {
            await transaction.exec(migration);
            await transaction.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
          });
        }
      }
    } finally {
      if (connection) {
        try {
          await migrationQuery("SELECT pg_advisory_unlock(hashtext('kwikcommande:migrations'))");
        } finally {
          connection.release();
        }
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
