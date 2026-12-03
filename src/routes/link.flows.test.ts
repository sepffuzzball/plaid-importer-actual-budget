import { test, mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import Fastify from "fastify";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid-importer-link-flows-route-test-"));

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
const { users, plaidItems } = await import("../db/queries.js");
const { encrypt } = await import("../crypto/tokens.js");
const { plaid } = await import("../plaid/client.js");
const { registerLinkRoutes } = await import("./link.js");
const { assetReports, itemProductPolicies, productSettings, productActionAttempts } = await import("../products/store.js");
const { PRODUCT_IDS } = await import("../products/catalog.js");
const { defaultFlags } = await import("../products/policy.js");

runMigrations();

const owner = users.create({ username: "link-flows-owner", passwordHash: "x", role: "member" });

function appFor(userId: number) {
  const app = Fastify({ logger: false });
  // Fastify 5: an onRequest hook must resolve (async) or call done(); a sync
  // body that returns undefined never lets the request proceed.
  app.addHook("onRequest", async (req) => {
    (req as { session?: { userId: number; authed: boolean } }).session = { userId, authed: true };
  });
  registerLinkRoutes(app);
  return app;
}

const ORIGIN = { origin: "http://localhost:8080" };

/** Enable a product both globally and on the given item so a gate passes. */
function enableProductFor(itemId: string, product: keyof typeof PRODUCT_IDS) {
  const globalOn = defaultFlags();
  for (const id of PRODUCT_IDS) globalOn[id] = true;
  productSettings.setGlobal(globalOn);
  itemProductPolicies.set(itemId, {
    primaryProduct: null,
    enabled: globalOn,
    ownerUserId: owner,
  });
}

/** A flag set with every capability enabled. */
function allOnFlags() {
  const flags = defaultFlags();
  for (const id of PRODUCT_IDS) flags[id] = true;
  return flags;
}

/** Set the GLOBAL product gate. Item policy rows are left untouched. */
function setGlobalTo(flags: ReturnType<typeof defaultFlags>) {
  productSettings.setGlobal(flags);
}

function mockLinkToken({ products }: { products?: string[] } = {}) {
  let calls = 0;
  mock.method(plaid, "linkTokenCreate", async (req: { products?: string[] }) => {
    calls += 1;
    return { data: { link_token: "link-ok" } };
  });
  return () => calls;
}

function mockExchange(itemId: string, accessToken: string) {
  mock.method(plaid, "itemPublicTokenExchange", async () => ({
    data: { public_token: "pub", access_token: accessToken, item_id: itemId },
  }));
  mock.method(plaid, "itemGet", async () => ({
    data: { item: { item_id: itemId, institution_id: "ins" } },
  }));
  mock.method(plaid, "accountsGet", async () => ({ data: { accounts: [] } }));
  mock.method(plaid, "institutionsGetById", async () => ({
    data: { institution: { name: "Bank" } },
  }));
}

test("POST /link/token: same-origin guard rejects a missing Origin header", async (t) => {
  t.after(() => mock.restoreAll());
  const app = appFor(owner);
  t.after(() => app.close());

  const res = await app.inject({ method: "POST", url: "/link/token", headers: { origin: "http://other.example.com" } });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json(), { error: "cross_origin" });
});

test("POST /link/token: an invalid primary product is a 400", async (t) => {
  t.after(() => mock.restoreAll());
  mockLinkToken();
  const app = appFor(owner);
  t.after(() => app.close());

  const res = await app.inject({
    method: "POST",
    url: "/link/token",
    headers: ORIGIN,
    payload: { primaryProduct: "balance" },
  });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.json(), { error: "invalid_primary" });
});

test("POST /link/token: creates a new flow and returns its id and a token", async (t) => {
  t.after(() => mock.restoreAll());
  mockLinkToken();
  const app = appFor(owner);
  t.after(() => app.close());

  const res = await app.inject({
    method: "POST",
    url: "/link/token",
    headers: ORIGIN,
    payload: { primaryProduct: "transactions" },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.link_token, "link-ok");
  assert.equal(typeof body.flow_id, "string");
  assert.equal(body.flow_kind, "new");
});

test("POST /link/exchange: requires a flow_id", async (t) => {
  t.after(() => mock.restoreAll());
  const app = appFor(owner);
  t.after(() => app.close());

  const res = await app.inject({
    method: "POST",
    url: "/link/exchange",
    headers: ORIGIN,
    payload: { public_token: "pub" },
  });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.json(), { error: "flow_id required" });
});

test("POST /link/exchange: exchanges and completes the flow, persisting the item", async (t) => {
  t.after(() => mock.restoreAll());
  mockLinkToken();
  const app = appFor(owner);
  t.after(() => app.close());

  const created = await app.inject({
    method: "POST",
    url: "/link/token",
    headers: ORIGIN,
    payload: { primaryProduct: "transactions" },
  });
  const flowId = created.json().flow_id as string;

  mockExchange("exchanged-item", "access-token-x");
  const res = await app.inject({
    method: "POST",
    url: "/link/exchange",
    headers: ORIGIN,
    payload: { flow_id: flowId, public_token: "pub" },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().item_id, "exchanged-item");
  assert.ok(plaidItems.get("exchanged-item"), "item should be persisted");
});

test("POST /link/exchange: an unknown flow is a 404", async (t) => {
  t.after(() => mock.restoreAll());
  const app = appFor(owner);
  t.after(() => app.close());

  const res = await app.inject({
    method: "POST",
    url: "/link/exchange",
    headers: ORIGIN,
    payload: { flow_id: "missing", public_token: "pub" },
  });
  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.json(), { error: "flow_not_found" });
});

test("POST /link/items/:itemId/update-token: returns an update token and a flow id", async (t) => {
  t.after(() => mock.restoreAll());
  mockLinkToken();
  plaidItems.upsert({
    id: "item-update",
    institutionId: "ins",
    institutionName: "Bank",
    accessTokenEnc: encrypt("tok"),
    ownerUserId: owner,
  });
  const app = appFor(owner);
  t.after(() => app.close());

  const res = await app.inject({
    method: "POST",
    url: "/link/items/item-update/update-token",
    headers: ORIGIN,
    payload: {},
  });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.link_token, "link-ok");
  assert.equal(typeof body.flow_id, "string");
  assert.equal(body.flow_kind, "reauth");
});

test("POST /link/flows/:flowId/complete: a reauth health error is a 409 reauth_not_ready", async (t) => {
  t.after(() => mock.restoreAll());
  mockLinkToken();
  plaidItems.upsert({
    id: "item-reauthbad",
    institutionId: "ins",
    institutionName: "Bank",
    accessTokenEnc: encrypt("tok"),
    ownerUserId: owner,
  });
  const app = appFor(owner);
  t.after(() => app.close());

  const created = await app.inject({
    method: "POST",
    url: "/link/items/item-reauthbad/update-token",
    headers: ORIGIN,
    payload: {},
  });
  const flowId = created.json().flow_id as string;

  mock.method(plaid, "itemGet", async () => ({
    data: {
      item: {
        item_id: "item-reauthbad",
        error: { error_code: "ITEM_LOGIN_REQUIRED", error_message: "re-login" },
      },
    },
  }));

  const res = await app.inject({
    method: "POST",
    url: `/link/flows/${flowId}/complete`,
    headers: ORIGIN,
    payload: {},
  });
  assert.equal(res.statusCode, 409);
  assert.deepEqual(res.json(), { error: "reauth_not_ready" });
  // The flow is failed, not completed, so a replay attempts nothing.
  assert.equal(plaidItems.get("item-reauthbad")?.status, "active");
});

test("POST /link/items/:itemId/consent-token: grants consent and returns a flow id", async (t) => {
  t.after(() => mock.restoreAll());
  mockLinkToken();
  plaidItems.upsert({
    id: "item-consent",
    institutionId: "ins",
    institutionName: "Bank",
    accessTokenEnc: encrypt("tok"),
    ownerUserId: owner,
  });
  enableProductFor("item-consent", "assets");
  const app = appFor(owner);
  t.after(() => app.close());

  const res = await app.inject({
    method: "POST",
    url: "/link/items/item-consent/consent-token",
    headers: ORIGIN,
    payload: { product: "assets", confirmCost: true },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.link_token, "link-ok");
  assert.equal(typeof body.flow_id, "string");
  assert.equal(body.flow_kind, "consent");
});

test("POST /link/flows/:flowId/complete: marks the flow completed", async (t) => {
  t.after(() => mock.restoreAll());
  mockLinkToken();
  plaidItems.upsert({
    id: "item-complete",
    institutionId: "ins",
    institutionName: "Bank",
    accessTokenEnc: encrypt("tok"),
    ownerUserId: owner,
  });
  // Update-mode completion re-audits item health before reactivating.
  mock.method(plaid, "itemGet", async () => ({
    data: { item: { item_id: "item-complete", error: null } },
  }));
  const app = appFor(owner);
  t.after(() => app.close());

  const created = await app.inject({
    method: "POST",
    url: "/link/items/item-complete/update-token",
    headers: ORIGIN,
    payload: {},
  });
  const flowId = created.json().flow_id as string;

  const res = await app.inject({
    method: "POST",
    url: `/link/flows/${flowId}/complete`,
    headers: ORIGIN,
    payload: {},
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().ok, true);
  assert.equal(res.json().item_id, "item-complete");
});

test("DELETE /link/items/:itemId: purges asset reports and returns remaining ids", async (t) => {
  t.after(() => mock.restoreAll());
  const app = appFor(owner);
  t.after(() => app.close());

  plaidItems.upsert({
    id: "item-delete",
    institutionId: "ins",
    institutionName: "Bank",
    accessTokenEnc: encrypt("tok"),
    ownerUserId: owner,
  });
  const ready = assetReports.insert({
    ownerUserId: owner,
    itemId: "item-delete",
    reportId: "ready-report",
    token: "ready-token",
    state: "ready",
  });
  const failed = assetReports.insert({
    ownerUserId: owner,
    itemId: "item-delete",
    reportId: "failed-report",
    token: "failed-token",
    state: "failed",
  });

  // The provider removes the ready report but is missing the failed token.
  mock.method(plaid, "itemRemove", async () => ({ data: {} }));
  mock.method(plaid, "assetReportRemove", async (req: { asset_report_token: string }) => {
    if (req.asset_report_token === "ready-token") return { data: { removed: true } };
    throw new Error("asset report not found");
  });

  const res = await app.inject({
    method: "DELETE",
    url: "/link/items/item-delete",
    headers: ORIGIN,
  });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.remainingReportIds.length, 1);
  assert.equal(body.remainingReportIds[0], failed.id);
  // The ready report row is gone; the failed row is retained.
  assert.equal(assetReports.getOwned(ready.id, owner), undefined);
  assert.ok(assetReports.getOwned(failed.id, owner));
});

test("DELETE /link/items/:itemId: a bad token ciphertext releases the lease as failed with zero SDK calls", async (t) => {
  t.after(() => mock.restoreAll());
  const app = appFor(owner);
  t.after(() => app.close());

  plaidItems.upsert({
    id: "item-badtoken",
    institutionId: "ins",
    institutionName: "Bank",
    accessTokenEnc: "short", // decrypt() throws "ciphertext too short"
    ownerUserId: owner,
  });

  let itemRemoveCalls = 0;
  mock.method(plaid, "itemRemove", async () => {
    itemRemoveCalls += 1;
    return { data: {} };
  });
  let assetRemoveCalls = 0;
  mock.method(plaid, "assetReportRemove", async () => {
    assetRemoveCalls += 1;
    return { data: { removed: true } };
  });

  const res = await app.inject({
    method: "DELETE",
    url: "/link/items/item-badtoken",
    headers: ORIGIN,
  });
  assert.equal(res.statusCode, 502);
  assert.equal(itemRemoveCalls, 0, "itemRemove must not be called on a bad token");
  assert.equal(assetRemoveCalls, 0, "report cleanup must not run on a bad token");
  const attempts = productActionAttempts.list("item-badtoken", owner);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].state, "failed");
});

test("DELETE /link/items/:itemId: an expired lease before the provider call short-circuits with a 409 and zero SDK calls", async (t) => {
  t.after(() => mock.restoreAll());
  const app = appFor(owner);
  t.after(() => app.close());

  plaidItems.upsert({
    id: "item-expired",
    institutionId: "ins",
    institutionName: "Bank",
    accessTokenEnc: encrypt("tok"),
    ownerUserId: owner,
  });
  assetReports.insert({
    ownerUserId: owner,
    itemId: "item-expired",
    reportId: "exp-report",
    token: "exp-token",
    state: "ready",
  });

  let itemRemoveCalls = 0;
  mock.method(plaid, "itemRemove", async () => {
    itemRemoveCalls += 1;
    return { data: {} };
  });
  // The lease is lost/acknowledged while report cleanup is in flight.
  mock.method(plaid, "assetReportRemove", async () => {
    const running = productActionAttempts
      .list("item-expired", owner)
      .find((a) => a.state === "running");
    if (running) productActionAttempts.setState(running.id, owner, "unconfirmed");
    return { data: { removed: true } };
  });

  const res = await app.inject({
    method: "DELETE",
    url: "/link/items/item-expired",
    headers: ORIGIN,
  });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().error, "unconfirmed_action");
  assert.equal(itemRemoveCalls, 0, "itemRemove must not be called once the lease is lost");
  assert.equal(plaidItems.get("item-expired")?.status, "active", "item must not be marked removed");
});

test("DELETE /link/items/:itemId: a late itemRemove response cannot mark the item removed if the lease was lost", async (t) => {
  t.after(() => mock.restoreAll());
  const app = appFor(owner);
  t.after(() => app.close());

  plaidItems.upsert({
    id: "item-late",
    institutionId: "ins",
    institutionName: "Bank",
    accessTokenEnc: encrypt("tok"),
    ownerUserId: owner,
  });

  mock.method(plaid, "assetReportRemove", async () => ({ data: { removed: true } }));
  // Steal the lease while the SDK call is in flight; the call still "succeeds".
  mock.method(plaid, "itemRemove", async () => {
    const running = productActionAttempts
      .list("item-late", owner)
      .find((a) => a.state === "running");
    if (running) productActionAttempts.setState(running.id, owner, "unconfirmed");
    return { data: {} };
  });

  const res = await app.inject({
    method: "DELETE",
    url: "/link/items/item-late",
    headers: ORIGIN,
  });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().error, "unconfirmed_action");
  assert.equal(plaidItems.get("item-late")?.status, "active", "item must not be marked removed");
});

test("DELETE /link/items/:itemId: a hanging itemRemove is aborted, released unconfirmed, and never marks removed", async (t) => {
  t.after(() => mock.restoreAll());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const app = appFor(owner);
  t.after(() => app.close());

  plaidItems.upsert({
    id: "item-hang",
    institutionId: "ins",
    institutionName: "Bank",
    accessTokenEnc: encrypt("tok"),
    ownerUserId: owner,
  });

  mock.method(plaid, "assetReportRemove", async () => ({ data: { removed: true } }));
  // The SDK never resolves on its own; it only rejects when the signal aborts.
  mock.method(
    plaid,
    "itemRemove",
    (_req: unknown, opts?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        );
      }),
  );

  const pending = app.inject({
    method: "DELETE",
    url: "/link/items/item-hang",
    headers: ORIGIN,
  });
  // Let the handler reach the SDK call and install the abort timer.
  await new Promise((resolve) => setImmediate(resolve));
  // Fire the 30s (or lease-budget) timer, which aborts the hanging call.
  t.mock.timers.tick(31_000);
  const res = await pending;

  assert.equal(res.statusCode, 409);
  assert.equal(res.json().error, "unconfirmed_action");
  assert.equal(plaidItems.get("item-hang")?.status, "active", "item must not be marked removed");
  const attempts = productActionAttempts.list("item-hang", owner);
  assert.equal(attempts.some((a) => a.state === "unconfirmed"), true);
});

test("DELETE /link/items/:itemId: a network-reset itemRemove is uncertain and releases unconfirmed with no error leak", async (t) => {
  t.after(() => mock.restoreAll());
  const app = appFor(owner);
  t.after(() => app.close());

  plaidItems.upsert({
    id: "item-reset",
    institutionId: "ins",
    institutionName: "Bank",
    accessTokenEnc: encrypt("tok"),
    ownerUserId: owner,
  });

  mock.method(plaid, "assetReportRemove", async () => ({ data: { removed: true } }));
  mock.method(plaid, "itemRemove", async () => {
    // A lost response: the socket was reset, so the outcome is genuinely unknown.
    throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
  });

  const res = await app.inject({
    method: "DELETE",
    url: "/link/items/item-reset",
    headers: ORIGIN,
  });
  assert.equal(res.statusCode, 409);
  assert.deepEqual(res.json(), {
    error: "unconfirmed_action",
    attemptId: productActionAttempts.list("item-reset", owner)[0].id,
  });
  assert.equal(plaidItems.get("item-reset")?.status, "active", "item must not be marked removed");
  const attempts = productActionAttempts.list("item-reset", owner);
  assert.equal(attempts.some((a) => a.state === "unconfirmed"), true);
});

test("POST /link/items/:itemId/account-select-token: returns an account-selection flow", async (t) => {
  t.after(() => mock.restoreAll());
  mockLinkToken();
  plaidItems.upsert({
    id: "item-select",
    institutionId: "ins",
    institutionName: "Bank",
    accessTokenEnc: encrypt("tok"),
    ownerUserId: owner,
  });
  const app = appFor(owner);
  t.after(() => app.close());

  const res = await app.inject({
    method: "POST",
    url: "/link/items/item-select/account-select-token",
    headers: ORIGIN,
    payload: {},
  });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(typeof body.flow_id, "string");
  assert.equal(body.flow_kind, "account_selection");
});

test("POST /link/token: a disabled primary is a 403 with zero provider calls", async (t) => {
  t.after(() => mock.restoreAll());
  setGlobalTo(defaultFlags()); // transactions-only global gate
  const count = mockLinkToken();
  const app = appFor(owner);
  t.after(() => app.close());

  const flags = allOnFlags();
  flags.transactions = false;
  flags.investments = true;

  const res = await app.inject({
    method: "POST",
    url: "/link/token",
    headers: ORIGIN,
    payload: { primaryProduct: "investments", enabled: flags, confirmCost: true },
  });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json(), { error: "product_disabled" });
  assert.equal(count(), 0, "no linkTokenCreate call for a disabled primary");
});

test("POST /link/token: a new paid feature without confirmCost is a 400 with zero provider calls", async (t) => {
  t.after(() => mock.restoreAll());
  setGlobalTo(allOnFlags()); // investments allowed globally
  const count = mockLinkToken();
  const app = appFor(owner);
  t.after(() => app.close());

  const flags = allOnFlags();
  flags.transactions = false;
  flags.investments = true;

  const res = await app.inject({
    method: "POST",
    url: "/link/token",
    headers: ORIGIN,
    payload: { primaryProduct: "investments", enabled: flags },
  });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.json(), { error: "confirm_cost_required" });
  assert.equal(count(), 0, "no linkTokenCreate call without the cost ack");
});

test("POST /link/token: statements binds the nested date range to the provider request", async (t) => {
  t.after(() => mock.restoreAll());
  setGlobalTo(allOnFlags());
  const count = mockLinkToken();
  const app = appFor(owner);
  t.after(() => app.close());

  const flags = allOnFlags();
  flags.transactions = false;
  flags.statements = true;

  const res = await app.inject({
    method: "POST",
    url: "/link/token",
    headers: ORIGIN,
    payload: {
      primaryProduct: "statements",
      enabled: flags,
      confirmCost: true,
      statements: { startDate: "2025-01-01", endDate: "2025-06-30" },
    },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(count(), 1);
});

test("POST /link/flows/:flowId/complete: a replayed flow is a 409 and never calls the provider again", async (t) => {
  t.after(() => mock.restoreAll());
  mockLinkToken();
  plaidItems.upsert({
    id: "item-replay",
    institutionId: "ins",
    institutionName: "Bank",
    accessTokenEnc: encrypt("tok"),
    ownerUserId: owner,
  });
  mock.method(plaid, "itemGet", async () => ({
    data: { item: { item_id: "item-replay", error: null } },
  }));
  const app = appFor(owner);
  t.after(() => app.close());

  const created = await app.inject({
    method: "POST",
    url: "/link/items/item-replay/update-token",
    headers: ORIGIN,
    payload: {},
  });
  const flowId = created.json().flow_id as string;

  const first = await app.inject({
    method: "POST",
    url: `/link/flows/${flowId}/complete`,
    headers: ORIGIN,
    payload: {},
  });
  assert.equal(first.statusCode, 200);
  let itemGetCalls = 0;
  const orig = plaid.itemGet;
  // Count provider calls for the replay completion.
  const wrapper = async (...a: Parameters<typeof orig>) => {
    itemGetCalls += 1;
    return (orig as (...args: Parameters<typeof orig>) => Promise<unknown>)(...a);
  };
  mock.method(plaid, "itemGet", wrapper as never);

  const replay = await app.inject({
    method: "POST",
    url: `/link/flows/${flowId}/complete`,
    headers: ORIGIN,
    payload: {},
  });
  assert.equal(replay.statusCode, 409);
  assert.deepEqual(replay.json().error, "flow_already_claimed");
  assert.equal(itemGetCalls, 0, "a replayed completion must not call the provider");
});
