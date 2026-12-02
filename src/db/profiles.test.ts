import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid-importer-profiles-test-"));

process.env.APP_URL ??= "http://localhost:8080";
process.env.APP_USER ??= "test";
process.env.APP_PASSWORD ??= "test";
process.env.SESSION_SECRET ??= "x".repeat(32);
process.env.PLAID_CLIENT_ID ??= "test";
process.env.PLAID_SECRET ??= "test";
process.env.ACTUAL_SERVER_URL ??= "https://budget.example.com";
process.env.ACTUAL_SERVER_PASSWORD ??= "actual-pw";
process.env.TOKEN_ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
process.env.DATABASE_PATH = path.join(tmpDir, "test.db");
process.env.ACTUAL_CACHE_DIR = path.join(tmpDir, "actual-cache");

const { runMigrations } = await import("./migrate.js");
const { encrypt, decrypt } = await import("../crypto/tokens.js");
const {
  users,
  plaidItems,
  plaidAccounts,
  profiles,
  profileAccountMappings,
  profileItemDelivery,
  plaidTxnEvents,
} = await import("./queries.js");

runMigrations();

const adminId = users.create({ username: "admin", passwordHash: "x", role: "admin" });
plaidItems.upsert({ id: "item-1", institutionId: "ins", institutionName: "Bank", accessTokenEnc: "enc", ownerUserId: adminId });
plaidAccounts.upsert({ itemId: "item-1", plaidAccountId: "acct-1", name: "Checking", officialName: null, mask: "0001", type: "depository", subtype: "checking" });

// A profile mapping acct-1 (created directly; profiles are made in the UI).
const defProfileId = profiles.create({
  ownerUserId: adminId,
  name: "Default",
  serverUrl: "https://budget.example.com",
  budgetId: "sync-1",
  serverPasswordEnc: encrypt("actual-pw"),
  encryptionPasswordEnc: null,
});
profileAccountMappings.upsert({ profileId: defProfileId, plaidAccountId: "acct-1", actualAccountId: "actual-1", actualAccountName: "Actual Checking" });
profileAccountMappings.setPendingVisible(defProfileId, "acct-1", true);
profileItemDelivery.ensure(defProfileId, "item-1", 0);

test("appendDeltaAndAdvanceCursor: writes events and advances the cursor atomically", () => {
  plaidTxnEvents.appendDeltaAndAdvanceCursor({
    itemId: "item-1",
    events: [
      { plaidAccountId: "acct-1", eventType: "added", plaidTxnId: "T1", payloadEnc: "x" },
      { plaidAccountId: "acct-1", eventType: "added", plaidTxnId: "T2", payloadEnc: "y" },
    ],
    nextCursor: "cursor-A",
  });
  assert.equal(plaidItems.get("item-1")?.cursor, "cursor-A");
  assert.equal(plaidTxnEvents.maxEventIdForItem("item-1"), 2);
  assert.equal(plaidTxnEvents.listForItemSince("item-1", 0).length, 2);
  assert.equal(plaidTxnEvents.listForItemSince("item-1", 1).length, 1);
});

test("profileItemDelivery: ensure is a no-op when present; watermark + min + prune", () => {
  const def = profiles.listByOwner(adminId)[0]!;
  profileItemDelivery.setWatermark(def.id, "item-1", 1);
  profileItemDelivery.ensure(def.id, "item-1", 99);
  assert.equal(profileItemDelivery.getWatermark(def.id, "item-1"), 1);
  assert.equal(profileItemDelivery.minDeliveredForItem("item-1"), 1);

  const before = plaidTxnEvents.listForItemSince("item-1", 0).length;
  const removed = plaidTxnEvents.pruneForItem("item-1", 1);
  assert.equal(removed, 1);
  assert.equal(plaidTxnEvents.listForItemSince("item-1", 0).length, before - 1);
});

test("minDeliveredForItem: null when no profile is connected", () => {
  assert.equal(profileItemDelivery.minDeliveredForItem("item-unknown"), null);
});

test("profileAccountMappings: same account maps independently across profiles", () => {
  const def = profiles.listByOwner(adminId)[0]!;
  const second = profiles.create({
    ownerUserId: adminId,
    name: "Second",
    serverUrl: "https://b.example.com",
    budgetId: "sync-2",
    serverPasswordEnc: "x",
    encryptionPasswordEnc: null,
  });
  profileAccountMappings.upsert({ profileId: second, plaidAccountId: "acct-1", actualAccountId: "actual-B", actualAccountName: "B" });

  assert.equal(profileAccountMappings.get(def.id, "acct-1")?.pending_visible, 1);
  assert.equal(profileAccountMappings.get(second, "acct-1")?.pending_visible, 0);
  profileAccountMappings.setPendingVisible(second, "acct-1", true);
  assert.equal(profileAccountMappings.get(def.id, "acct-1")?.pending_visible, 1);
  assert.equal(profileAccountMappings.get(second, "acct-1")?.pending_visible, 1);

  assert.equal(profiles.listConnectedToItem("item-1").length, 2);
});

test("findByOwnerServerBudget: detects same-owner duplicate budget, allows distinct", () => {
  const def = profiles.listByOwner(adminId)[0]!;
  const dup = profiles.findByOwnerServerBudget(adminId, def.server_url, def.budget_id);
  assert.ok(dup, "finds the existing profile for this server+budget");
  assert.equal(profiles.findByOwnerServerBudget(adminId, def.server_url, "different-budget"), undefined);

  const other = users.create({ username: "other", passwordHash: "x", role: "member" });
  assert.equal(profiles.findByOwnerServerBudget(other, def.server_url, def.budget_id), undefined);
});

test("profiles.create: defaults auth_method to 'password' for legacy callers", () => {
  const id = profiles.create({
    ownerUserId: adminId,
    name: "Legacy",
    serverUrl: "https://legacy.example.com",
    budgetId: "sync-legacy",
    serverPasswordEnc: encrypt("legacy-pw"),
    encryptionPasswordEnc: null,
  });
  const row = profiles.get(id)!;
  assert.equal(row.auth_method, "password");
  assert.equal(decrypt(row.server_password_enc), "legacy-pw");
});

test("profiles.create: an explicit auth_method is stored; update can change and preserve it", () => {
  const id = profiles.create({
    ownerUserId: adminId,
    name: "Keyed",
    serverUrl: "https://keyed.example.com",
    budgetId: "sync-keyed",
    serverPasswordEnc: encrypt("KEY"),
    encryptionPasswordEnc: null,
    authMethod: "apikey",
  });
  assert.equal(profiles.get(id)!.auth_method, "apikey");

  // Omitting authMethod on update keeps the stored method.
  profiles.update(id, {
    name: "Keyed Renamed",
    serverUrl: "https://keyed.example.com",
    budgetId: "sync-keyed",
  });
  assert.equal(profiles.get(id)!.auth_method, "apikey");

  // Providing a new method switches it in the row.
  profiles.update(id, {
    name: "Keyed Renamed",
    serverUrl: "https://keyed.example.com",
    budgetId: "sync-keyed",
    serverPasswordEnc: encrypt("PW"),
    authMethod: "password",
  });
  assert.equal(profiles.get(id)!.auth_method, "password");
});

test("migration 0013: pre-migration rows default to 'password' and keep their ciphertext", () => {
  const conn = new Database(":memory:");
  const dir = new URL("migrations/", import.meta.url);
  const files = fs
    .readdirSync(fileURLToPath(dir))
    .filter((f) => f.endsWith(".sql") && f < "0013_profile_auth_method.sql")
    .sort();
  for (const f of files) {
    conn.exec(fs.readFileSync(fileURLToPath(new URL(f, dir)), "utf8"));
  }

  // Insert a row under schema 0012: no auth_method column yet.
  conn.exec(
    `INSERT INTO users (id, username, password_hash, role, created_at, updated_at)
     VALUES (1, 'legacy', 'x', 'member', 0, 0)`,
  );
  conn.exec(
    `INSERT INTO profiles
       (owner_user_id, name, server_url, budget_id, server_password_enc, encryption_password_enc, created_at, updated_at)
     VALUES (1, 'Legacy', 'https://b.example', 'sync-1', 'CIPHERTEXT_KEEP', NULL, 0, 0)`,
  );

  // Apply the real 0013 migration SQL.
  conn.exec(
    fs.readFileSync(fileURLToPath(new URL("0013_profile_auth_method.sql", dir)), "utf8"),
  );

  const row = conn.prepare("SELECT * FROM profiles").get() as {
    auth_method: string;
    server_password_enc: string;
  };
  assert.equal(row.auth_method, "password", "legacy rows default to the password method");
  assert.equal(row.server_password_enc, "CIPHERTEXT_KEEP", "ciphertext is never re-encrypted");

  // An invalid auth_method value is rejected by the CHECK constraint.
  assert.throws(
    () =>
      conn.exec(
        `INSERT INTO profiles
           (owner_user_id, name, server_url, budget_id, server_password_enc, encryption_password_enc, auth_method, created_at, updated_at)
         VALUES (1, 'Bad', 'https://b.example', 'sync-2', 'x', NULL, 'bogus', 0, 0)`,
      ),
    /CHECK/,
  );
  conn.close();
});
