import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid-importer-run-test-"));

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

const { pulledItemsNeedingMarker } = await import("./run.js");

test("pulledItemsNeedingMarker: marks pulled connections with no recorded result", () => {
  // A, B, C targeted. A errored (already has failure rows), B drained results,
  // C pulled but recorded nothing (no-op / unmapped) → only C needs a marker.
  const targets = ["A", "B", "C"];
  const errored = new Set(["A"]);
  const withResults = new Set(["B"]);

  assert.deepEqual(pulledItemsNeedingMarker(targets, errored, withResults), ["C"]);
});

test("pulledItemsNeedingMarker: none needed when every pulled item already recorded", () => {
  assert.deepEqual(
    pulledItemsNeedingMarker(["A", "B"], new Set(), new Set(["A", "B"])),
    [],
  );
});

test("pulledItemsNeedingMarker: all no-op pulls need markers", () => {
  assert.deepEqual(
    pulledItemsNeedingMarker(["A", "B"], new Set(), new Set()),
    ["A", "B"],
  );
});
