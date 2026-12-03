import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid-importer-store-test-"));
const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(here, "../db/migrations");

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
process.env.PLAID_PRODUCTS = "transactions";

const { db } = await import("../db/client.js");
const {
  settings,
  users,
  plaidItems,
  plaidAccounts,
  accountMappings,
  plaidTxnEvents,
} = await import("../db/queries.js");
const {
  PLAID_PRODUCTS_SETTINGS_KEY,
  ACTION_RUNNING_EXPIRY_MS,
  productSettings,
  itemProductPolicies,
  productLinkFlows,
  assetReports,
  productActionAttempts,
  isProductAction,
} = await import("./store.js");
const { emptyFlags } = await import("./policy.js");

/** Apply migrations 0001..0013, run `seed` (if any), then apply 0014. */
function applyMigrations(seed?: () => void): void {
  const conn = db();
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const f of files) {
    if (f === "0014_product_features.sql") continue;
    conn.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, f), "utf8"));
  }
  seed?.();
  conn.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, "0014_product_features.sql"), "utf8"));
}

function flags(overrides: Record<string, boolean> = {}) {
  const f = emptyFlags();
  for (const [k, v] of Object.entries(overrides)) (f as Record<string, boolean>)[k] = v;
  return f;
}

let ownerA = 0;
let ownerB = 0;
let legacyItemId = "legacy-item-1";

applyMigrations(() => {
  ownerA = users.create({ username: "owner-a", passwordHash: "x", role: "admin" });
  ownerB = users.create({ username: "owner-b", passwordHash: "x", role: "member" });

  // A legacy Item present BEFORE migration 0014, with cursor, mapping, journal.
  plaidItems.upsert({
    id: legacyItemId,
    institutionId: "ins",
    institutionName: "Bank",
    accessTokenEnc: "enc",
    ownerUserId: ownerA,
  });
  plaidItems.setCursor(legacyItemId, "legacy-cursor");
  plaidAccounts.upsert({
    itemId: legacyItemId,
    plaidAccountId: "legacy-acct",
    name: "Checking",
    officialName: null,
    mask: "0001",
    type: "depository",
    subtype: "checking",
  });
  accountMappings.upsert({
    plaidAccountId: "legacy-acct",
    actualAccountId: "actual-1",
    actualAccountName: "Actual Checking",
  });
  plaidTxnEvents.appendDeltaAndAdvanceCursor({
    itemId: legacyItemId,
    events: [{ plaidAccountId: "legacy-acct", eventType: "added", plaidTxnId: "T1", payloadEnc: "x" }],
    nextCursor: "legacy-cursor",
  });
});

function makeItem(ownerUserId: number, id?: string): string {
  const itemId = id ?? crypto.randomUUID();
  plaidItems.upsert({
    id: itemId,
    institutionId: "ins",
    institutionName: "Bank",
    accessTokenEnc: "enc",
    ownerUserId,
  });
  return itemId;
}

// ── Global product gate ──────────────────────────────────────────────────

test("productSettings.getGlobal: ABSENT setting falls back to legacy transactions only", () => {
  const global = productSettings.getGlobal();
  assert.equal(global.transactions, true);
  assert.equal(global.balance, false);
  assert.equal(global.investments, false);
});

test("productSettings.getGlobal: a malformed stored override yields emptyFlags, not legacy", () => {
  settings.set(PLAID_PRODUCTS_SETTINGS_KEY, "{not json");
  const g = productSettings.getGlobal();
  assert.equal(g.transactions, false);
  assert.equal(g.balance, false);
  assert.equal(g.investments, false);

  assert.throws(() => productSettings.setGlobal({ transactions: true } as never), TypeError);

  // A valid stored value is honored.
  productSettings.setGlobal(flags({ balance: true }));
  assert.equal(productSettings.getGlobal().balance, true);

  // Restore clean global for later tests.
  productSettings.setGlobal(flags({ transactions: true }));
});

// ── Item product policy ──────────────────────────────────────────────────

test("0014 backfills a pre-existing legacy Item with transactions-only and leaves other records untouched", () => {
  const policy = itemProductPolicies.get(legacyItemId);
  assert.equal(policy.primaryProduct, "transactions");
  assert.equal(policy.enabled.transactions, true);
  assert.equal(policy.enabled.balance, false);
  assert.equal(policy.enabled.investments, false);

  // Existing records are unchanged.
  assert.equal(plaidItems.get(legacyItemId)?.cursor, "legacy-cursor");
  assert.equal(accountMappings.getByPlaidId("legacy-acct")?.actual_account_id, "actual-1");
  assert.equal(plaidTxnEvents.listForItemSince(legacyItemId, 0).length, 1);
});

test("a NEW item with no policy resolves fail-closed to emptyFlags", () => {
  const itemId = makeItem(ownerA);
  const policy = itemProductPolicies.get(itemId);
  assert.equal(policy.primaryProduct, null);
  assert.equal(policy.enabled.transactions, false);
  assert.equal(policy.enabled.balance, false);
  assert.equal(itemProductPolicies.transactionsEnabled(itemId), false);
});

test("new Investments-only item never gains Transactions", () => {
  productSettings.setGlobal(flags({ transactions: true, investments: true }));
  const itemId = makeItem(ownerA);
  itemProductPolicies.initializeNew(itemId, "investments", flags({ investments: true }), ownerA);

  const policy = itemProductPolicies.get(itemId);
  assert.equal(policy.primaryProduct, "investments");
  assert.equal(policy.enabled.investments, true);
  assert.equal(policy.enabled.transactions, false);

  const effective = itemProductPolicies.effectiveProducts(itemId);
  assert.equal(effective.investments, true);
  assert.equal(effective.transactions, false);
  assert.equal(itemProductPolicies.transactionsEnabled(itemId), false);
});

test("itemProductPolicies.set validates owner/item INSIDE the transaction", () => {
  const itemId = makeItem(ownerA);

  // Cross-owner write is rejected.
  assert.throws(() =>
    itemProductPolicies.set(itemId, {
      primaryProduct: "transactions",
      enabled: flags({ transactions: true }),
      ownerUserId: ownerB,
    }),
  );

  // Removed item write is rejected.
  plaidItems.setStatus(itemId, "removed");
  assert.throws(() =>
    itemProductPolicies.set(itemId, {
      primaryProduct: "transactions",
      enabled: flags({ transactions: true }),
      ownerUserId: ownerA,
    }),
  );
  plaidItems.setStatus(itemId, "active");

  // Nonexistent item write is rejected.
  assert.throws(() =>
    itemProductPolicies.set("does-not-exist", {
      primaryProduct: "transactions",
      enabled: flags({ transactions: true }),
      ownerUserId: ownerA,
    }),
  );

  // Valid owned write succeeds.
  itemProductPolicies.set(itemId, {
    primaryProduct: "transactions",
    enabled: flags({ transactions: true }),
    ownerUserId: ownerA,
  });
  assert.equal(itemProductPolicies.get(itemId).enabled.transactions, true);
});

test("initializeNew preserves an existing policy on re-auth and never overwrites", () => {
  const itemId = makeItem(ownerA);
  itemProductPolicies.set(itemId, {
    primaryProduct: "liabilities",
    enabled: flags({ liabilities: true }),
    ownerUserId: ownerA,
  });
  itemProductPolicies.initializeNew(itemId, "investments", flags({ investments: true }), ownerA);
  const policy = itemProductPolicies.get(itemId);
  assert.equal(policy.primaryProduct, "liabilities");
  assert.equal(policy.enabled.liabilities, true);
  assert.equal(policy.enabled.investments, false);
});

test("effectiveProducts ANDs global and item gates and enforces dependencies", () => {
  productSettings.setGlobal(flags({ transactions: true, recurring_transactions: true }));
  const itemId = makeItem(ownerA);
  itemProductPolicies.set(itemId, {
    primaryProduct: "transactions",
    enabled: flags({ transactions: true, recurring_transactions: true }),
    ownerUserId: ownerA,
  });
  const eff = itemProductPolicies.effectiveProducts(itemId);
  assert.equal(eff.transactions, true);
  assert.equal(eff.recurring_transactions, true);

  const itemId2 = makeItem(ownerA);
  itemProductPolicies.set(itemId2, {
    primaryProduct: "transactions",
    enabled: flags({ recurring_transactions: true }),
    ownerUserId: ownerA,
  });
  const eff2 = itemProductPolicies.effectiveProducts(itemId2);
  assert.equal(eff2.transactions, false);
  assert.equal(eff2.recurring_transactions, false);

  productSettings.setGlobal(flags({ transactions: true }));
});

// ── Product link flows ───────────────────────────────────────────────────

test("productLinkFlows: create/getOwned is owner-scoped and new carries no item", () => {
  const flow = productLinkFlows.create({ ownerUserId: ownerA, kind: "new", itemId: "ignored" });
  assert.equal(flow.kind, "new");
  assert.equal(flow.itemId, null);
  assert.equal(flow.state, "pending");
  assert.ok(flow.expiresAt - flow.createdAt >= 15 * 60 * 1000);

  assert.equal(productLinkFlows.getOwned(flow.id, ownerA)?.id, flow.id);
  assert.equal(productLinkFlows.getOwned(flow.id, ownerB), undefined);
});

test("productLinkFlows: non-new create validates item ownership/status inside the txn", () => {
  const itemId = makeItem(ownerA);

  // reauth is allowed, including for requires_relink items.
  plaidItems.setStatus(itemId, "requires_relink");
  assert.ok(productLinkFlows.create({ ownerUserId: ownerA, kind: "reauth", itemId }));
  plaidItems.setStatus(itemId, "active");

  // cross-owner item rejected
  assert.throws(() => productLinkFlows.create({ ownerUserId: ownerB, kind: "reauth", itemId }));
  // nonexistent item rejected
  assert.throws(() => productLinkFlows.create({ ownerUserId: ownerA, kind: "reauth", itemId: "nope" }));
  // removed item rejected
  plaidItems.setStatus(itemId, "removed");
  assert.throws(() => productLinkFlows.create({ ownerUserId: ownerA, kind: "reauth", itemId }));
  plaidItems.setStatus(itemId, "active");
});

test("productLinkFlows: claim transitions pending->completing exactly once, owner-scoped", () => {
  const flow = productLinkFlows.create({ ownerUserId: ownerA, kind: "consent" });
  const first = productLinkFlows.claim(flow.id, ownerA);
  assert.equal(first.ok, true);
  assert.equal(productLinkFlows.getOwned(flow.id, ownerA)?.state, "completing");

  const second = productLinkFlows.claim(flow.id, ownerA);
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.code, "already_claimed");

  const other = productLinkFlows.claim(flow.id, ownerB);
  assert.equal(other.ok, false);
  if (!other.ok) assert.equal(other.code, "not_found");
});

test("productLinkFlows: complete only from completing; replay is a no-op", () => {
  const flow = productLinkFlows.create({ ownerUserId: ownerA, kind: "new" });
  // Not yet claimed -> complete is a no-op.
  assert.equal(productLinkFlows.complete(flow.id, ownerA), false);

  productLinkFlows.claim(flow.id, ownerA);
  assert.equal(productLinkFlows.complete(flow.id, ownerA), true);
  assert.equal(productLinkFlows.getOwned(flow.id, ownerA)?.state, "completed");
  assert.equal(productLinkFlows.complete(flow.id, ownerA), false);
});

test("productLinkFlows: an expired flow cannot be claimed (strict boundary)", () => {
  const flow = productLinkFlows.create({ ownerUserId: ownerA, kind: "new" });
  db()
    .prepare("UPDATE product_link_flows SET expires_at = ? WHERE id = ?")
    .run(Date.now() - 1, flow.id);
  const res = productLinkFlows.claim(flow.id, ownerA);
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.code, "expired");

  // Exact boundary (expires_at == now) is expired too.
  const flow2 = productLinkFlows.create({ ownerUserId: ownerA, kind: "new" });
  db()
    .prepare("UPDATE product_link_flows SET expires_at = ? WHERE id = ?")
    .run(Date.now(), flow2.id);
  const res2 = productLinkFlows.claim(flow2.id, ownerA);
  assert.equal(res2.ok, false);
  if (!res2.ok) assert.equal(res2.code, "expired");
});

test("productLinkFlows: fail transitions a pending flow", () => {
  const flow = productLinkFlows.create({ ownerUserId: ownerA, kind: "new" });
  assert.equal(productLinkFlows.fail(flow.id, ownerA), true);
  assert.equal(productLinkFlows.getOwned(flow.id, ownerA)?.state, "failed");
});

// ── Asset reports ────────────────────────────────────────────────────────

test("assetReports: insert encrypts token and public DTO never leaks it", () => {
  const itemId = makeItem(ownerA);
  const dto = assetReports.insert({ ownerUserId: ownerA, itemId, reportId: "r1", token: "super-secret" });
  assert.equal("token" in dto, false);
  const row = db()
    .prepare<[string], { token_enc: string }>("SELECT token_enc FROM asset_reports WHERE id = ?")
    .get(dto.id);
  assert.ok(row);
  assert.notEqual(row!.token_enc, "super-secret");
  assert.equal(assetReports.getToken(dto.id, ownerA), "super-secret");
});

test("assetReports: getOwned/listByOwnedItem/updateState/delete are owner-scoped", () => {
  const itemId = makeItem(ownerA);
  const dto = assetReports.insert({ ownerUserId: ownerA, itemId, reportId: "r2", token: "tok" });
  assert.equal(assetReports.getOwned(dto.id, ownerA)?.id, dto.id);
  assert.equal(assetReports.getOwned(dto.id, ownerB), undefined);
  assert.equal(assetReports.listByOwnedItem(ownerA, itemId).length, 1);
  assert.equal(assetReports.listByOwnedItem(ownerB, itemId).length, 0);

  assert.equal(assetReports.updateState(dto.id, ownerA, "ready"), true);
  assert.equal(assetReports.getOwned(dto.id, ownerA)?.state, "ready");
  assert.equal(assetReports.updateState(dto.id, ownerB, "failed"), false);
  assert.equal(assetReports.delete(dto.id, ownerA), true);
  assert.equal(assetReports.getOwned(dto.id, ownerA), undefined);
});

test("assetReports: insert validates active owned item and same-owner parent", () => {
  const itemId = makeItem(ownerA);
  const parent = assetReports.insert({ ownerUserId: ownerA, itemId, reportId: "parent", token: "t" });
  const child = assetReports.insert({
    ownerUserId: ownerA,
    itemId,
    reportId: "child",
    token: "t2",
    parentId: parent.id,
  });
  assert.equal(child.parentId, parent.id);

  // A parent belonging to another owner / item is rejected.
  const otherItem = makeItem(ownerB);
  const otherParent = assetReports.insert({
    ownerUserId: ownerB,
    itemId: otherItem,
    reportId: "other-parent",
    token: "tp",
  });
  assert.throws(() =>
    assetReports.insert({
      ownerUserId: ownerA,
      itemId,
      reportId: "bad",
      token: "t3",
      parentId: otherParent.id,
    }),
  );
  // own report on a different item is fine if not passing a parent
  assert.ok(assetReports.insert({ ownerUserId: ownerA, itemId: makeItem(ownerA), reportId: "other", token: "t4" }));

  // insert on a missing item is rejected.
  assert.throws(() =>
    assetReports.insert({ ownerUserId: ownerA, itemId: "nope", reportId: "x", token: "t" }),
  );
});

test("assetReports: refresh produces a new row, retains the old, and removed items keep reports", () => {
  const itemId = makeItem(ownerA);
  const first = assetReports.insert({ ownerUserId: ownerA, itemId, reportId: "old", token: "tok-old" });
  const second = assetReports.insert({
    ownerUserId: ownerA,
    itemId,
    reportId: "new",
    token: "tok-new",
    parentId: first.id,
  });
  assert.equal(assetReports.listByOwnedItem(ownerA, itemId).length, 2);

  // Removed item: reports/tokens are retained; creating a new one is rejected.
  plaidItems.setStatus(itemId, "removed");
  assert.equal(assetReports.getOwned(second.id, ownerA)?.id, second.id);
  assert.equal(assetReports.listByOwnedItem(ownerA, itemId).length, 2);
  assert.throws(() =>
    assetReports.insert({ ownerUserId: ownerA, itemId, reportId: "z", token: "z" }),
  );
  plaidItems.setStatus(itemId, "active");
});

// ── Product action attempts ──────────────────────────────────────────────

function reserveOk(itemId: string, action: string, ownerUserId = ownerA) {
  const r = productActionAttempts.reserveAction({
    itemId,
    action: action as never,
    ownerUserId,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.ok ? r.attempt : undefined!;
}

function makeOwner(username: string): number {
  return users.create({ username, passwordHash: "x", role: "member" });
}

/** Insert an attempt row directly (crash/clock simulation without reserve). */
function insertAttempt(
  ownerUserId: number,
  itemId: string,
  action: string,
  state: string,
  startedAt: number,
  requestId: string | null = null,
): string {
  const id = crypto.randomUUID();
  db()
    .prepare(
      `INSERT INTO product_action_attempts
         (id, owner_user_id, item_id, action, state, request_id, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    .run(id, ownerUserId, itemId, action, state, requestId, startedAt);
  return id;
}

test("reserveAction: initial reservation succeeds and a concurrent one is busy", () => {
  const itemId = makeItem(ownerA);
  const attempt = reserveOk(itemId, "balance_get");
  assert.equal(attempt.state, "running");

  const again = productActionAttempts.reserveAction({ itemId, action: "balance_get", ownerUserId: ownerA });
  assert.equal(again.ok, false);
  if (!again.ok) assert.equal(again.code, "busy");

  // Owner-scoped reads.
  assert.equal(productActionAttempts.get(attempt.id, ownerA)?.id, attempt.id);
  assert.equal(productActionAttempts.get(attempt.id, ownerB), undefined);
  assert.equal(productActionAttempts.list(itemId, ownerA).length, 1);
  assert.equal(productActionAttempts.list(itemId, ownerB).length, 0);
});

test("reserveAction: ONE per-item running lock across ALL actions; other items are independent", () => {
  const itemA = makeItem(ownerA);
  const attempt = reserveOk(itemA, "balance_get");
  assert.equal(attempt.state, "running");

  // A DIFFERENT action on the SAME item is busy: the per-item running lock
  // serializes all actions, not just the same action.
  const otherAction = productActionAttempts.reserveAction({ itemId: itemA, action: "liabilities_get", ownerUserId: ownerA });
  assert.equal(otherAction.ok, false);
  if (!otherAction.ok) assert.equal(otherAction.code, "busy");

  // A different item for the SAME owner is independent.
  const itemB = makeItem(ownerA);
  const otherItem = productActionAttempts.reserveAction({ itemId: itemB, action: "liabilities_get", ownerUserId: ownerA });
  assert.equal(otherItem.ok, true);

  // A different OWNER (different item) is independent too.
  const itemC = makeItem(ownerB);
  const otherOwner = productActionAttempts.reserveAction({ itemId: itemC, action: "liabilities_get", ownerUserId: ownerB });
  assert.equal(otherOwner.ok, true);
});

test("reserveAction: unknown action returns invalid_action (no fallback bucket)", () => {
  const itemId = makeItem(ownerA);
  assert.equal(isProductAction("balance_get"), true);
  assert.equal(isProductAction("bogus"), false);
  const r = productActionAttempts.reserveAction({ itemId, action: "bogus" as never, ownerUserId: ownerA });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "invalid_action");
});

test("transactions_preview is a reservable read-only diagnostic action", () => {
  const itemId = makeItem(ownerA);
  assert.equal(isProductAction("transactions_preview"), true);
  const attempt = reserveOk(itemId, "transactions_preview");
  assert.equal(attempt.action, "transactions_preview");
});

test("reserveAction: min-interval throttles a finished attempt", () => {
  const itemId = makeItem(ownerA);
  const attempt = reserveOk(itemId, "assets_create");
  productActionAttempts.setState(attempt.id, ownerA, "ready");
  const again = productActionAttempts.reserveAction({ itemId, action: "assets_create", ownerUserId: ownerA });
  assert.equal(again.ok, false);
  if (!again.ok) assert.equal(again.code, "rate_limited");
});

test("reserveAction: setState only mutates an owned attempt", () => {
  const itemId = makeItem(ownerA);
  const attempt = reserveOk(itemId, "transactions_sync");
  productActionAttempts.setState(attempt.id, ownerB, "ready");
  assert.equal(productActionAttempts.get(attempt.id, ownerA)?.state, "running");
  productActionAttempts.setState(attempt.id, ownerA, "ready");
  assert.equal(productActionAttempts.get(attempt.id, ownerA)?.state, "ready");
});

test("reserveAction: expired running -> unconfirmed -> exact ack -> slot free", () => {
  const itemId = makeItem(ownerA);
  const oldId = crypto.randomUUID();
  db()
    .prepare(
      `INSERT INTO product_action_attempts
         (id, owner_user_id, item_id, action, state, request_id, started_at, finished_at)
       VALUES (?, ?, ?, ?, 'running', NULL, ?, NULL)`,
    )
    .run(oldId, ownerA, itemId, "balance_get", Date.now() - 200_000);

  const res = productActionAttempts.reserveAction({ itemId, action: "balance_get", ownerUserId: ownerA });
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.code, "unconfirmed_action");

  // Ack is exact attempt + owner.
  assert.equal(productActionAttempts.acknowledgeUnconfirmed(oldId, ownerA), true);
  assert.equal(productActionAttempts.get(oldId, ownerA)?.state, "failed");
  assert.equal(productActionAttempts.acknowledgeUnconfirmed(oldId, ownerA), false);

  const res2 = productActionAttempts.reserveAction({ itemId, action: "balance_get", ownerUserId: ownerA });
  assert.equal(res2.ok, true);
});

test("reserveAction: a running lease expires at the exact boundary (<= expiry)", () => {
  const itemId = makeItem(ownerA);
  const id = crypto.randomUUID();
  const boundaryStart = Date.now() - ACTION_RUNNING_EXPIRY_MS;
  db()
    .prepare(
      `INSERT INTO product_action_attempts
         (id, owner_user_id, item_id, action, state, request_id, started_at, finished_at)
       VALUES (?, ?, ?, ?, 'running', NULL, ?, NULL)`,
    )
    .run(id, ownerA, itemId, "balance_get", boundaryStart);

  // started_at + 120s == now -> expired (strict boundary), flips to unconfirmed.
  const res = productActionAttempts.reserveAction({ itemId, action: "balance_get", ownerUserId: ownerA });
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.code, "unconfirmed_action");
  assert.equal(productActionAttempts.get(id, ownerA)?.state, "unconfirmed");
});

test("reserveAction: ANY unconfirmed attempt on the item blocks a different paid action until an exact owner ack", () => {
  const itemId = makeItem(ownerA);
  const uid = crypto.randomUUID();
  db()
    .prepare(
      `INSERT INTO product_action_attempts
         (id, owner_user_id, item_id, action, state, request_id, started_at, finished_at)
       VALUES (?, ?, ?, ?, 'unconfirmed', NULL, ?, ?)`,
    )
    .run(uid, ownerA, itemId, "balance_get", Date.now() - 10_000, null);

  // A DIFFERENT paid action on the same item is blocked by the uncertain barrier.
  const res = productActionAttempts.reserveAction({ itemId, action: "assets_check", ownerUserId: ownerA });
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.code, "unconfirmed_action");

  // The wrong owner's ack does NOT clear the barrier.
  assert.equal(productActionAttempts.acknowledgeUnconfirmed(uid, ownerB), false);
  assert.equal(productActionAttempts.get(uid, ownerA)?.state, "unconfirmed");
  const stillBlocked = productActionAttempts.reserveAction({ itemId, action: "assets_check", ownerUserId: ownerA });
  assert.equal(stillBlocked.ok, false);
  if (!stillBlocked.ok) assert.equal(stillBlocked.code, "unconfirmed_action");

  // Only the EXACT owner ack clears it.
  assert.equal(productActionAttempts.acknowledgeUnconfirmed(uid, ownerA), true);
  const res2 = productActionAttempts.reserveAction({ itemId, action: "assets_check", ownerUserId: ownerA });
  assert.equal(res2.ok, true);
});

test("reserveAction: a requested attempt is accepted history, not a per-item lease", () => {
  const owner = makeOwner("req-owner");
  const itemId = makeItem(owner);
  const rid = crypto.randomUUID();
  const fresh = Date.now();
  db()
    .prepare(
      `INSERT INTO product_action_attempts
         (id, owner_user_id, item_id, action, state, request_id, started_at, finished_at)
       VALUES (?, ?, ?, ?, 'requested', 'req-1', ?, NULL)`,
    )
    .run(rid, owner, itemId, "transactions_refresh", fresh);

  // A requested attempt is NOT a running lease, so it never holds the per-item
  // lock and is not reported by hasRunningActions.
  assert.equal(productActionAttempts.hasRunningActions(owner), false);

  // A different action on the same item is allowed (requested is not a lock).
  const other = productActionAttempts.reserveAction({ itemId, action: "balance_get", ownerUserId: owner });
  assert.equal(other.ok, true);
  // Release that lease before the cooldown checks below.
  if (other.ok) productActionAttempts.setState(other.attempt.id, owner, "ready");

  // Same action respects the cooldown: a fresh `requested` record stays in the
  // rate window, so an explicit reserve is rate_limited (never auto-refreshed).
  const sameFresh = productActionAttempts.reserveAction({ itemId, action: "transactions_refresh", ownerUserId: owner });
  assert.equal(sameFresh.ok, false);
  if (!sameFresh.ok) assert.equal(sameFresh.code, "rate_limited");

  // History is preserved: the requested record is not rewritten.
  assert.equal(productActionAttempts.get(rid, owner)?.state, "requested");

  // After the cooldown passes (clock advance), an explicit reserve is allowed.
  db()
    .prepare("UPDATE product_action_attempts SET started_at = ? WHERE id = ?")
    .run(Date.now() - 70_000, rid);
  const sameLater = productActionAttempts.reserveAction({ itemId, action: "transactions_refresh", ownerUserId: owner });
  assert.equal(sameLater.ok, true);
  // Preserved history: still requested, not failed/ready.
  assert.equal(productActionAttempts.get(rid, owner)?.state, "requested");
});

test("reserveAction: hourly cap returns rate_limited (balance_get 30/hr)", () => {
  const itemId = makeItem(ownerA);
  const base = Date.now() - 70_000;
  const conn = db();
  const insert = conn.prepare(
    `INSERT INTO product_action_attempts
       (id, owner_user_id, item_id, action, state, request_id, started_at, finished_at)
     VALUES (?, ?, ?, ?, 'failed', NULL, ?, ?)`,
  );
  conn.transaction(() => {
    for (let i = 0; i < 30; i++) {
      insert.run(crypto.randomUUID(), ownerA, itemId, "balance_get", base - i * 5_000, base - i * 5_000);
    }
  })();

  const res = productActionAttempts.reserveAction({ itemId, action: "balance_get", ownerUserId: ownerA });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.code, "rate_limited");
    assert.ok(res.retryAfter >= 1);
  }
});

test("reserveAction: failed attempts still count toward the ledger and are never deleted", () => {
  const itemId = makeItem(ownerA);
  const attempt = reserveOk(itemId, "transactions_sync");
  productActionAttempts.setState(attempt.id, ownerA, "failed");
  const list = productActionAttempts.list(itemId, ownerA);
  assert.ok(list.some((a) => a.id === attempt.id && a.state === "failed"));
});

test("reserveAction: cleanup (assets_remove) passes the uncertain barrier", () => {
  const itemId = makeItem(ownerA);
  const uid = crypto.randomUUID();
  db()
    .prepare(
      `INSERT INTO product_action_attempts
         (id, owner_user_id, item_id, action, state, request_id, started_at, finished_at)
       VALUES (?, ?, ?, ?, 'unconfirmed', NULL, ?, NULL)`,
    )
    .run(uid, ownerA, itemId, "assets_remove", Date.now() - 5_000);

  const res = productActionAttempts.reserveAction({ itemId, action: "assets_remove", ownerUserId: ownerA });
  assert.equal(res.ok, true);
});

test("hasRunningActions reflects in-flight attempts, owner-filtered", () => {
  const owner = makeOwner("running-owner");
  const itemId = makeItem(owner);
  const attempt = reserveOk(itemId, "consent_check", owner);
  assert.equal(productActionAttempts.hasRunningActions(owner), true);
  assert.equal(productActionAttempts.hasRunningActions(), true);
  productActionAttempts.setState(attempt.id, owner, "ready");
  assert.equal(productActionAttempts.hasRunningActions(owner), false);
});

// ── Expired-running-lease reconciliation ─────────────────────────────────

test("reconcile: expired running becomes unconfirmed via hasRunningActions/list/get without a new reserve", () => {
  const owner = makeOwner("reconcile-read-owner");
  const itemId = makeItem(owner);
  const id = insertAttempt(owner, itemId, "balance_get", "running", Date.now() - 200_000);

  // Reading through the policy/history helpers (NOT a reserve) reconciles the
  // stale lease first: no running lease remains and the attempt is unconfirmed.
  assert.equal(productActionAttempts.hasRunningActions(owner), false);
  const listed = productActionAttempts.list(itemId, owner);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.state, "unconfirmed");
  assert.equal(productActionAttempts.get(id, owner)?.state, "unconfirmed");
});

test("reconcile: an expired lease still blocks a new paid call until an exact owner ack", () => {
  const owner = makeOwner("reconcile-block-owner");
  const itemId = makeItem(owner);
  const id = insertAttempt(owner, itemId, "balance_get", "running", Date.now() - 200_000);

  // list() reconciles it to unconfirmed, but a new paid call is still blocked
  // by the uncertain barrier until the exact owner ack.
  productActionAttempts.list(itemId, owner);
  const res = productActionAttempts.reserveAction({ itemId, action: "assets_check", ownerUserId: owner });
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.code, "unconfirmed_action");

  assert.equal(productActionAttempts.acknowledgeUnconfirmed(id, owner), true);
  const res2 = productActionAttempts.reserveAction({ itemId, action: "assets_check", ownerUserId: owner });
  assert.equal(res2.ok, true);
});

test("reconcile: a late finalizer after expiry cannot overwrite unconfirmed/acked state", () => {
  const owner = makeOwner("reconcile-late-owner");
  const itemId = makeItem(owner);
  const id = insertAttempt(owner, itemId, "transactions_sync", "running", Date.now() - 200_000);

  // The lease is already expired. A late completion to 'ready' must NOT
  // overwrite the unconfirmed state it reconciles into (setState only acts on
  // state='running', which no longer matches).
  const finished = productActionAttempts.setState(id, owner, "ready");
  assert.equal(finished, false);
  assert.equal(productActionAttempts.get(id, owner)?.state, "unconfirmed");

  // After an exact ack, a second late finalizer must not resurrect it.
  assert.equal(productActionAttempts.acknowledgeUnconfirmed(id, owner), true);
  assert.equal(productActionAttempts.get(id, owner)?.state, "failed");
  const again = productActionAttempts.setState(id, owner, "ready");
  assert.equal(again, false);
  assert.equal(productActionAttempts.get(id, owner)?.state, "failed");
});

test("reconcile: requested history is never expired or overwritten", () => {
  const owner = makeOwner("reconcile-requested-owner");
  const itemId = makeItem(owner);
  const rid = insertAttempt(owner, itemId, "transactions_refresh", "requested", Date.now() - 400_000, "req-1");

  // Even after a long clock advance, reconcile (via list/get) leaves the
  // requested record untouched and it is not a running lease.
  const listed = productActionAttempts.list(itemId, owner);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.state, "requested");
  assert.equal(productActionAttempts.get(rid, owner)?.state, "requested");
  assert.equal(productActionAttempts.hasRunningActions(owner), false);
});

test("reconcile: an expired lease is reconciled only for its own owner", () => {
  const a = makeOwner("reconcile-a");
  const b = makeOwner("reconcile-b");
  const itemA = makeItem(a);
  const itemB = makeItem(b);
  const idA = insertAttempt(a, itemA, "balance_get", "running", Date.now() - 200_000);
  const idB = reserveOk(itemB, "consent_check", b);

  // Owner A's stale lease is reconciled to unconfirmed and reports no running.
  assert.equal(productActionAttempts.hasRunningActions(a), false);
  assert.equal(productActionAttempts.get(idA, a)?.state, "unconfirmed");
  assert.equal(productActionAttempts.list(itemA, a)[0]!.state, "unconfirmed");

  // Owner B's live lease is untouched: still running and reported as running.
  assert.equal(productActionAttempts.hasRunningActions(b), true);
  assert.equal(productActionAttempts.get(idB.id, b)?.state, "running");
  assert.equal(productActionAttempts.list(itemB, b)[0]!.state, "running");
});
