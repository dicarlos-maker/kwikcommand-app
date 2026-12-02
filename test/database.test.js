"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createDatabase } = require("../db");

test("migrations create tenant-scoped shop data and preserve it across restarts", async () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "kwikcommande-db-"));
  let database = createDatabase({ dataDirectory });

  try {
    await database.initialize();
    await database.query(
      "INSERT INTO shops (id, slug, name, kind) VALUES ($1, $2, $3, $4)",
      ["shop-a", "shop-a", "Boutique A", "shop"]
    );
    await database.query(
      "INSERT INTO shops (id, slug, name, kind) VALUES ($1, $2, $3, $4)",
      ["shop-b", "shop-b", "Boutique B", "restaurant"]
    );
    await database.query(
      "INSERT INTO products (shop_id, name, category, price) VALUES ($1, $2, $3, $4)",
      ["shop-a", "Riz local", "Épicerie", 900]
    );

    const scopedProducts = await database.query(
      "SELECT name FROM products WHERE shop_id = $1",
      ["shop-b"]
    );
    assert.deepEqual(scopedProducts.rows, []);
  } finally {
    await database.close();
  }

  database = createDatabase({ dataDirectory });
  try {
    await database.initialize();
    const result = await database.query(
      "SELECT name FROM products WHERE shop_id = $1",
      ["shop-a"]
    );
    assert.deepEqual(result.rows.map(row => row.name), ["Riz local"]);
  } finally {
    await database.close();
    fs.rmSync(dataDirectory, { recursive: true, force: true });
  }
});

test("database constraints prevent products from referencing an unknown shop", async () => {
  const database = createDatabase({ dataDirectory: "memory://" });
  try {
    await database.initialize();
    await assert.rejects(database.query(
      "INSERT INTO products (shop_id, name, category, price) VALUES ($1, $2, $3, $4)",
      ["missing-shop", "Produit", "Autre", 100]
    ));
  } finally {
    await database.close();
  }
});
