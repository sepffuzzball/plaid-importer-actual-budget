import { test, mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid-importer-sync-lease-test-"));

process.env.APP_URL ??= "http://localhost:8080";
process.env.APP_USER ??= "test";
process.env.APP_PASSWORD ??= "test";
process.env.SESSION_SECRET ??= "x".repeat(32);
process.env.PLAID_CLIENT_ID ??= "test";
process.env.PLAID_SECRET ??= "test";
process.env.TOKEN_ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
process.env.DATABASE_PATH = path.join(tmpDir, "test.db");
process.env.ACTUAL_CACHE_DIR = path.join(tmpDir, "actual-cache");

const { runMigrations } = await import("../db/migrate.js");
const { plaidAccounts, plaidItems, plaidTxnEvents, syncAccountResults, users } = await import("../db/queries.js");
const { encrypt } = await import("../crypto/tokens.js");
const { plaid } = await import("../plaid/client.js");
const { syncItem } = await import("../plaid/sync.js");
const { itemProductPolicies, productActionAttempts } = await import("../products/store.js");
const { defaultFlags } = await import("../products/policy.js");
const { runSync } = await import("../sync/run.js");

runMigrations();

function makeItemWithAccount(ownerUserId: number, id: string): void {
  plaidItems.upsert({
    id,
    institutionId: "ins",
    institutionName: "Bank",
    accessTokenEnc: encrypt("access-token"),
    ownerUserId,
  });
  plaidAccounts.upsert({
    itemId: id,
    plaidAccountId: `${id}-acct`,
    name: "Checking",
    officialName: null,
    mask: null,
    type: "depository",
    subtype: "checking",
  });
}

test("syncItem: forwards { signal, timeout } to transactionsSync and returns the delta", async (t) => {
  t.after(() => mock.restoreAll());
  let capturedReq: unknown;
  let capturedOpts: unknown;
  mock.method(plaid, "transactionsSync", async (req: unknown, opts: unknown) => {
    capturedReq = req;
    capturedOpts = opts;
    return {
      data: {
        added: [
          {
            transaction_id: "t1",
            account_id: "a1",
            date: "2026-01-01",
            amount: 1,
            pending: false,
            name: "x",
          },
        ],
        modified: [],
        removed: [],
        next_cursor: "c1",
        has_more: false,
      },
    };
  });

  const delta = await syncItem({ accessToken: "tok", cursor: null });

  assert.equal(delta.nextCursor, "c1");
  assert.equal(delta.added.length, 1);
  const req = capturedReq as { access_token: string; cursor?: string };
  assert.equal(req.access_token, "tok");
  assert.equal(req.cursor, undefined);
  const opts = capturedOpts as { signal: AbortSignal; timeout: number };
  assert.ok(opts.signal instanceof AbortSignal, "an AbortSignal must be supplied");
  assert.equal(typeof opts.timeout, "number");
  assert.ok(opts.timeout >= 1 && opts.timeout <= 90_000, "timeout must be bounded to 1..90000ms");
});

test("runSync: a lease lost before a page aborts the pull with zero SDK calls (unconfirmed_action)", async (t) => {
  t.after(() => mock.restoreAll());
  const userId = users.create({ username: "lease-before-page", passwordHash: "x", role: "member" });
  const itemId = "item-lease-page";
  makeItemWithAccount(userId, itemId);
  itemProductPolicies.initializeNew(itemId, "transactions", defaultFlags(), userId);

  let sdkCalls = 0;
  mock.method(plaid, "transactionsSync", async () => {
    sdkCalls += 1;
    return { data: { added: [], modified: [], removed: [], next_cursor: "c", has_more: false } };
  });
  // The lease is no longer `running` (it expired and was reconciled), so the
  // beforeRequest hook must fail closed before requesting a page.
  mock.method(productActionAttempts, "get", () => ({ state: "unconfirmed" }));

  const res = await runSync({ triggeredBy: "manual", scope: "all", ownerUserId: userId });

  assert.equal(sdkCalls, 0, "no page should be requested once the lease is lost");
  assert.equal(res.status, "success");
  assert.deepEqual(res.skippedItems, [{ itemId, reason: "unconfirmed_action" }]);
  assert.equal(plaidItems.get(itemId)?.cursor, null);
  assert.equal(plaidItems.get(itemId)?.last_synced_at, null);
  assert.equal(plaidTxnEvents.listForItemSince(itemId, 0).length, 0);
  // The uncertain lease is NOT overwritten with `failed`.
  assert.equal(productActionAttempts.list(itemId, userId)[0]?.state, "running");
  assert.equal(syncAccountResults.listForRun(res.runId).length, 0);
});

test("runSync: a lease lost after the final response rolls back cursor/journal atomically", async (t) => {
  t.after(() => mock.restoreAll());
  const userId = users.create({ username: "lease-commit", passwordHash: "x", role: "member" });
  const itemId = "item-lease-commit";
  makeItemWithAccount(userId, itemId);
  itemProductPolicies.initializeNew(itemId, "transactions", defaultFlags(), userId);

  let sdkCalls = 0;
  mock.method(plaid, "transactionsSync", async () => {
    sdkCalls += 1;
    return {
      data: {
        added: [
          {
            transaction_id: "t1",
            account_id: `${itemId}-acct`,
            date: "2026-01-01",
            amount: 1,
            pending: false,
            name: "x",
          },
        ],
        modified: [],
        removed: [],
        next_cursor: "c-commit",
        has_more: false,
      },
    };
  });

  // The page is requested once (the beforeRequest read sees the lease running);
  // the COMMIT read then sees it lost, so the atomic cursor/journal write rolls back.
  let getCalls = 0;
  mock.method(productActionAttempts, "get", () => {
    getCalls += 1;
    return { state: getCalls === 1 ? "running" : "unconfirmed" };
  });

  const res = await runSync({ triggeredBy: "manual", scope: "all", ownerUserId: userId });

  assert.equal(sdkCalls, 1, "the page is requested once; the loss is only detected at commit");
  assert.equal(res.status, "success");
  assert.deepEqual(res.skippedItems, [{ itemId, reason: "unconfirmed_action" }]);
  assert.equal(plaidItems.get(itemId)?.cursor, null, "cursor must not advance");
  assert.equal(plaidItems.get(itemId)?.last_synced_at, null, "last_synced must not advance");
  assert.equal(plaidTxnEvents.listForItemSince(itemId, 0).length, 0, "journal events must roll back");
  // The uncertain lease is NOT overwritten with `failed`.
  assert.equal(productActionAttempts.list(itemId, userId)[0]?.state, "running");
  assert.equal(syncAccountResults.listForRun(res.runId).length, 0);
});
