"use strict";

const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const publishDirectory = path.join(root, "dist");
fs.mkdirSync(publishDirectory, { recursive: true });

for (const file of ["index.html", "styles.css", "app.js"]) {
  fs.copyFileSync(path.join(root, file), path.join(publishDirectory, file));
}
