// Connections list: removed banks are surfaced for owner-only asset-report
// cleanup after a reload, without reactivating the bank or any sync path.

import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid-importer-connections-cleanup-test-"));

process.env.APP_URL ??= "http://localhost:8080";
process.env.APP_USER ??= "test";
process.env.APP_PASSWORD ??= "test";
process.env.SESSION_SECRET ??= "x".repeat(32);
process.env.PLAID_CLIENT_ID ??= "test";
process.env.PLAID_SECRET ??= "test";
process.env.ACTUAL_SERVER_URL ??= "https://budget.example.com";
process.env.ACTUAL_SERVER_PASSWORD ??= "";
process.env.TOKEN_ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
process.env.DATABASE_PATH = path.join(tmpDir, "test.db");
process.env.ACTUAL_CACHE_DIR = path.join(tmpDir, "actual-cache");

const { runMigrations } = await import("../db/migrate.js");
const { users, plaidItems, plaidAccounts } = await import("../db/queries.js");
const { assetReports } = await import("../products/store.js");
const { connectionsFor } = await import("./connections.js");

runMigrations();

const ownerA = users.create({ username: "ownerA", passwordHash: "x", role: "admin" });
const ownerB = users.create({ username: "ownerB", passwordHash: "x", role: "member" });

// Owner A.
// item-a1: removed + retained report -> visible cleanupOnly, no accounts.
plaidItems.upsert({ id: "item-a1", institutionId: "ins-a1", institutionName: "Bank A1", accessTokenEnc: "enc-a1", ownerUserId: ownerA });
const reportA1 = assetReports.insert({
  ownerUserId: ownerA,
  itemId: "item-a1",
  reportId: "plaid-report-a1",
  token: "report-token-a1",
});
plaidItems.setStatus("item-a1", "removed");

// item-a2: removed + no report -> absent from the connections list.
plaidItems.upsert({ id: "item-a2", institutionId: "ins-a2", institutionName: "Bank A2", accessTokenEnc: "enc-a2", ownerUserId: ownerA });
plaidItems.setStatus("item-a2", "removed");

// item-a3: active, with one account -> listed normally.
plaidItems.upsert({ id: "item-a3", institutionId: "ins-a3", institutionName: "Bank A3", accessTokenEnc: "enc-a3", ownerUserId: ownerA });
plaidAccounts.upsert({ itemId: "item-a3", plaidAccountId: "acct-a3", name: "Checking", officialName: null, mask: "0003", type: "depository", subtype: "checking" });

// Owner B.
// item-b1: owner B's removed + retained report -> cleanupOnly for B, hidden from A.
plaidItems.upsert({ id: "item-b1", institutionId: "ins-b1", institutionName: "Bank B1", accessTokenEnc: "enc-b1", ownerUserId: ownerB });
assetReports.insert({
  ownerUserId: ownerB,
  itemId: "item-b1",
  reportId: "plaid-report-b1",
  token: "report-token-b1",
});
plaidItems.setStatus("item-b1", "removed");

test("removed item with a retained report is listed cleanupOnly and exposes no accounts", () => {
  const view = connectionsFor(ownerA, Date.now());
  const item = view.items.find((i) => i.id === "item-a1");
  assert.ok(item, "removed item with a retained report must be listed");
  assert.equal(item.status, "removed");
  assert.equal(item.cleanupOnly, true);
  assert.equal(item.institutionName, "Bank A1");
  assert.deepEqual(item.accounts, [], "a cleanup-only bank has no accounts");
});

test("owner B cannot see owner A's cleanup item, and sees its own instead", () => {
  const viewA = connectionsFor(ownerA, Date.now());
  assert.equal(viewA.items.some((i) => i.id === "item-b1"), false, "owner A must not see owner B's cleanup item");

  const viewB = connectionsFor(ownerB, Date.now());
  assert.equal(viewB.items.some((i) => i.id === "item-a1"), false, "owner B must not see owner A's item");
  const b1 = viewB.items.find((i) => i.id === "item-b1");
  assert.ok(b1, "owner B sees its own removed item with a retained report");
  assert.equal(b1.cleanupOnly, true);
  assert.equal(b1.status, "removed");
  assert.deepEqual(b1.accounts, []);
});

test("removed item with no retained report is hidden", () => {
  const view = connectionsFor(ownerA, Date.now());
  assert.equal(view.items.some((i) => i.id === "item-a2"), false, "a removed item with no reports must not be listed");
  assert.equal(plaidItems.listByOwnerWithReportCleanup(ownerA).some((i) => i.id === "item-a2"), false);
});

test("active item still lists normally with its accounts", () => {
  const view = connectionsFor(ownerA, Date.now());
  const a3 = view.items.find((i) => i.id === "item-a3");
  assert.ok(a3, "active item is listed");
  assert.equal(a3.status, "active");
  assert.equal(a3.cleanupOnly, undefined, "an active item is not cleanup-only");
  assert.equal(a3.accounts.length, 1);
  assert.equal(a3.accounts[0]!.plaidAccountId, "acct-a3");
});

test("existing listByOwner is unchanged and excludes removed items", () => {
  const legacy = plaidItems.listByOwner(ownerA);
  assert.equal(legacy.some((i) => i.id === "item-a1"), false, "listByOwner must keep excluding removed items");
  assert.equal(legacy.some((i) => i.id === "item-a3"), true, "listByOwner keeps active items");
});

test("view serialization never carries a token or ciphertext credential", () => {
  const view = connectionsFor(ownerA, Date.now());
  const json = JSON.stringify(view);
  assert.equal(json.includes("token_enc"), false);
  assert.equal(json.includes("access_token_enc"), false);
  assert.equal(json.includes("report-token-a1"), false, "raw report token must not be serialized");
  assert.equal(json.includes("enc-a1"), false, "access-token ciphertext must not be serialized");

  for (const item of view.items) {
    const keys = Object.keys(item).sort();
    const expected = item.cleanupOnly
      ? ["accounts", "cleanupOnly", "freshness", "id", "institutionName", "lastSyncedAt", "rateLimit", "status"]
      : ["accounts", "freshness", "id", "institutionName", "lastSyncedAt", "rateLimit", "status"];
    assert.deepEqual(keys, expected, "connection view exposes only the documented fields");
  }
});

test("deleting the last retained report drops the item from future reads", () => {
  assert.equal(assetReports.delete(reportA1.id, ownerA), true);
  assert.equal(plaidItems.listByOwnerWithReportCleanup(ownerA).some((i) => i.id === "item-a1"), false);
  const view = connectionsFor(ownerA, Date.now());
  assert.equal(view.items.some((i) => i.id === "item-a1"), false, "item disappears once its last report is gone");
});
