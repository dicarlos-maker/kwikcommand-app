"use strict";

const crypto = require("node:crypto");

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, storedHash) {
  if (typeof storedHash !== "string") return false;
  const separator = storedHash.indexOf(":");
  if (separator <= 0) return false;
  const salt = storedHash.slice(0, separator);
  const expectedHex = storedHash.slice(separator + 1);
  if (!/^[a-f0-9]{128}$/i.test(expectedHex)) return false;

  const actual = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  return crypto.timingSafeEqual(actual, expected);
}

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

module.exports = { hashPassword, verifyPassword, hashToken };
