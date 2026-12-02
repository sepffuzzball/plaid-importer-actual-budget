import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid-importer-ratelimit-test-"));

// The module imports the config singleton (validates env) and the DB client.
process.env.APP_URL ??= "http://localhost:8080";
process.env.APP_USER ??= "test";
process.env.APP_PASSWORD ??= "test";
process.env.SESSION_SECRET ??= "x".repeat(32);
process.env.PLAID_CLIENT_ID ??= "test";
process.env.PLAID_SECRET ??= "test";
process.env.TOKEN_ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
process.env.DATABASE_PATH = path.join(tmpDir, "test.db");
process.env.ACTUAL_CACHE_DIR = path.join(tmpDir, "actual-cache");

const { parseSyncLimit, retryAfterMinutes } = await import("./ratelimit.js");

test("parseSyncLimit: valid values", () => {
  assert.deepEqual(parseSyncLimit("5", "24"), { max: 5, windowHours: 24 });
  assert.deepEqual(parseSyncLimit("5.9", "24"), { max: 5, windowHours: 24 });
});

test("parseSyncLimit: disabled / invalid → null", () => {
  assert.equal(parseSyncLimit("0", "24"), null);
  assert.equal(parseSyncLimit("5", "0"), null);
  assert.equal(parseSyncLimit("", "24"), null);
  assert.equal(parseSyncLimit(undefined, undefined), null);
  assert.equal(parseSyncLimit("abc", "24"), null);
  assert.equal(parseSyncLimit("-3", "24"), null);
});

test("retryAfterMinutes: time until the window frees a slot", () => {
  const now = 1_000_000_000_000;
  assert.equal(retryAfterMinutes(now, 1, now), 60);
  assert.equal(retryAfterMinutes(now - 30 * 60_000, 1, now), 30);
  // already past → at least 1
  assert.equal(retryAfterMinutes(now - 2 * 3600_000, 1, now), 1);
});
