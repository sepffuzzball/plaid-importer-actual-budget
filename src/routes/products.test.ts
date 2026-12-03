import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import Fastify from "fastify";

// The config singleton validates env before anything imports it. APP_URL drives
// the same-origin guard, so it must be deterministic before imports.
process.env.APP_URL ??= "http://localhost:8080";
process.env.APP_USER ??= "test";
process.env.APP_PASSWORD ??= "test";
process.env.SESSION_SECRET ??= "x".repeat(32);
process.env.PLAID_CLIENT_ID ??= "test";
process.env.PLAID_SECRET ??= "test";
process.env.ACTUAL_SERVER_PASSWORD ??= "";
process.env.TOKEN_ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid-products-routes-test-"));
process.env.DATABASE_PATH = path.join(tmpDir, "test.db");
process.env.ACTUAL_CACHE_DIR = path.join(tmpDir, "actual-cache");

const { runMigrations } = await import("../db/migrate.js");
const { users } = await import("../db/queries.js");
const { registerProductRoutes } = await import("./products.js");
const { emptyFlags } = await import("../products/policy.js");
import type {
  ConfigView,
  ItemView,
  ProductService,
  RunActionResult,
} from "../products/service.js";
const { ProductServiceError } = await import("../products/service.js");

runMigrations();

const ADMIN = users.create({ username: "admin", passwordHash: "x", role: "admin" });
const MEMBER = users.create({ username: "member", passwordHash: "x", role: "member" });

const APPLIED = "http://localhost:8080";

function flagsWith(override: Record<string, boolean> = {}) {
  const flags = emptyFlags();
  for (const [k, v] of Object.entries(override)) (flags as Record<string, boolean>)[k] = v;
  return flags;
}

function configView(): ConfigView {
  return { catalog: [], globalEnabled: flagsWith(), billingWarning: "", actions: [] };
}

function itemView(itemId: string, enabled?: boolean): ItemView {
  return {
    itemId,
    primaryProduct: null,
    enabled: flagsWith(),
    effective: flagsWith(),
    reports: [],
    attempts: [],
  };
}

function makeService(overrides: Partial<ProductService> = {}): ProductService {
  return {
    getConfig: () => configView(),
    updateConfig: (flags) => ({ ...configView(), globalEnabled: flags }),
    getItemView: (itemId) => itemView(itemId),
    updateItemPolicy: (itemId, _o, enabled) => ({ ...itemView(itemId), enabled, effective: enabled }),
    runAction: async (): Promise<RunActionResult> => ({ statusCode: 200, body: { ok: true } }),
    acknowledgeAttempt: () => ({ acknowledged: true }),
    ...overrides,
  };
}

function makeApp(service: ProductService, session?: Record<string, unknown>) {
  const app = Fastify();
  app.addHook("onRequest", async (req) => {
    (req as { session?: Record<string, unknown> }).session = session ?? { userId: ADMIN, authed: true };
  });
  registerProductRoutes(app, { service });
  return app;
}

function enabledBody(override: Record<string, boolean> = {}): string {
  return JSON.stringify({ enabled: flagsWith(override) });
}

test("GET /api/products/config returns the config with no-store and needs no same-origin header", async (t) => {
  const service = makeService();
  const app = makeApp(service);
  t.after(() => app.close());
  const res = await app.inject({ method: "GET", url: "/api/products/config" });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.ok(res.body.includes("globalEnabled"));
});

test("GET /api/products/config without a session user is 401", async (t) => {
  const app = makeApp(makeService(), { authed: true });
  t.after(() => app.close());
  const res = await app.inject({ method: "GET", url: "/api/products/config" });
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.json(), { error: "unauthenticated" });
});

test("PUT /api/products/config admin + same-origin persists the flags and returns the config", async (t) => {
  let captured: unknown;
  const service = makeService({
    updateConfig: (flags) => {
      captured = flags;
      return { ...configView(), globalEnabled: flags };
    },
  });
  const app = makeApp(service);
  t.after(() => app.close());
  const res = await app.inject({
    method: "PUT",
    url: "/api/products/config",
    headers: { origin: APPLIED, "content-type": "application/json" },
    payload: enabledBody({ balance: true }),
  });
  assert.equal(res.statusCode, 200);
  assert.equal((captured as Record<string, boolean>)?.balance, true);
  assert.equal(res.headers["cache-control"], "no-store");
});

test("PUT /api/products/config without an origin is 403 cross_origin", async (t) => {
  const app = makeApp(makeService());
  t.after(() => app.close());
  const res = await app.inject({
    method: "PUT",
    url: "/api/products/config",
    headers: { "content-type": "application/json" },
    payload: enabledBody(),
  });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json(), { error: "cross_origin" });
});

test("PUT /api/products/config with a cross-site origin is 403 cross_origin", async (t) => {
  const app = makeApp(makeService());
  t.after(() => app.close());
  const res = await app.inject({
    method: "PUT",
    url: "/api/products/config",
    headers: { origin: "https://evil.example", "content-type": "application/json" },
    payload: enabledBody(),
  });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json(), { error: "cross_origin" });
});

test("PUT /api/products/config is admin-only (member is 403 forbidden)", async (t) => {
  const app = makeApp(makeService(), { userId: MEMBER, authed: true });
  t.after(() => app.close());
  const res = await app.inject({
    method: "PUT",
    url: "/api/products/config",
    headers: { origin: APPLIED, "content-type": "application/json" },
    payload: enabledBody(),
  });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json(), { error: "forbidden" });
});

test("PUT /api/products/config rejects missing, extra and non-boolean keys before the service", async (t) => {
  const app = makeApp(makeService());
  t.after(() => app.close());

  const missing = await app.inject({
    method: "PUT",
    url: "/api/products/config",
    headers: { origin: APPLIED, "content-type": "application/json" },
    payload: JSON.stringify({ enabled: { transactions: true } }),
  });
  assert.equal(missing.statusCode, 400);
  assert.deepEqual(missing.json(), { error: "invalid_product_flags" });

  const extra = await app.inject({
    method: "PUT",
    url: "/api/products/config",
    headers: { origin: APPLIED, "content-type": "application/json" },
    payload: JSON.stringify({ enabled: { ...flagsWith(), extra: true } }),
  });
  assert.equal(extra.statusCode, 400);
  assert.deepEqual(extra.json(), { error: "invalid_product_flags" });

  const nonBool = await app.inject({
    method: "PUT",
    url: "/api/products/config",
    headers: { origin: APPLIED, "content-type": "application/json" },
    payload: JSON.stringify({ enabled: { ...flagsWith(), balance: "yes" } }),
  });
  assert.equal(nonBool.statusCode, 400);
  assert.deepEqual(nonBool.json(), { error: "invalid_product_flags" });
});

test("PUT /api/products/config maps a service policy-busy error to 409 with the typed body", async (t) => {
  const service = makeService({
    updateConfig: () => {
      throw new ProductServiceError(409, "product_policy_busy");
    },
  });
  const app = makeApp(service);
  t.after(() => app.close());
  const res = await app.inject({
    method: "PUT",
    url: "/api/products/config",
    headers: { origin: APPLIED, "content-type": "application/json" },
    payload: enabledBody(),
  });
  assert.equal(res.statusCode, 409);
  assert.deepEqual(res.json(), { error: "product_policy_busy" });
});

test("GET /api/products/items/:itemId returns the owner-scoped item view with no-store", async (t) => {
  const service = makeService({ getItemView: (itemId) => itemView(itemId) });
  const app = makeApp(service);
  t.after(() => app.close());
  const res = await app.inject({ method: "GET", url: "/api/products/items/item-1" });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.json().itemId, "item-1");
});

test("GET /api/products/items/:itemId maps a service not-found error to 404", async (t) => {
  const service = makeService({
    getItemView: () => {
      throw new ProductServiceError(404, "item_not_found");
    },
  });
  const app = makeApp(service);
  t.after(() => app.close());
  const res = await app.inject({ method: "GET", url: "/api/products/items/nope" });
  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.json(), { error: "item_not_found" });
});

test("PUT /api/products/items/:itemId is owner-only (no admin), persists flags and returns the view", async (t) => {
  let captured: unknown;
  const service = makeService({
    updateItemPolicy: (itemId, _o, enabled) => {
      captured = enabled;
      return { ...itemView(itemId), enabled, effective: enabled };
    },
  });
  const app = makeApp(service); // member session: owner-only route must still succeed
  t.after(() => app.close());
  const res = await app.inject({
    method: "PUT",
    url: "/api/products/items/item-1",
    headers: { origin: APPLIED, "content-type": "application/json" },
    payload: enabledBody({ balance: true }),
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal((captured as Record<string, boolean>)?.balance, true);
  assert.equal(res.json().itemId, "item-1");
});

test("PUT /api/products/items/:itemId rejects malformed flags and cross-origin writes", async (t) => {
  const app = makeApp(makeService());
  t.after(() => app.close());

  const bad = await app.inject({
    method: "PUT",
    url: "/api/products/items/item-1",
    headers: { origin: APPLIED, "content-type": "application/json" },
    payload: JSON.stringify({ enabled: { transactions: true } }),
  });
  assert.equal(bad.statusCode, 400);
  assert.deepEqual(bad.json(), { error: "invalid_product_flags" });

  const cross = await app.inject({
    method: "PUT",
    url: "/api/products/items/item-1",
    headers: { origin: "https://evil.example", "content-type": "application/json" },
    payload: enabledBody(),
  });
  assert.equal(cross.statusCode, 403);
  assert.deepEqual(cross.json(), { error: "cross_origin" });
});

test("POST /api/products/items/:itemId/actions/:action returns the JSON body and no-store", async (t) => {
  const service = makeService({
    runAction: async () => ({ statusCode: 200, body: { ok: true, action: "balance_get", state: "ready" } }),
  });
  const app = makeApp(service);
  t.after(() => app.close());
  const res = await app.inject({
    method: "POST",
    url: "/api/products/items/item-1/actions/balance_get",
    headers: { origin: APPLIED, "content-type": "application/json" },
    payload: JSON.stringify({ confirmCost: true }),
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.json().state, "ready");
});

test("POST .../actions/:action serves an application/pdf attachment with no-store", async (t) => {
  const service = makeService({
    runAction: async () => ({
      statusCode: 200,
      body: undefined,
      pdf: Buffer.from("%PDF-1.4 sample"),
      pdfFilename: "statement.pdf",
    }),
  });
  const app = makeApp(service);
  t.after(() => app.close());
  const res = await app.inject({
    method: "POST",
    url: "/api/products/items/item-1/actions/statements_download",
    headers: { origin: APPLIED, "content-type": "application/json" },
    payload: JSON.stringify({ confirmCost: true, statementId: "s1" }),
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["content-type"], "application/pdf");
  assert.equal(res.headers["content-disposition"], 'attachment; filename="statement.pdf"');
  assert.equal(res.headers["cache-control"], "no-store");
  assert.ok(res.rawPayload.subarray(0, 5).toString() === "%PDF-");
});

test("POST .../actions/:action rejects a missing same-origin header with 403", async (t) => {
  const app = makeApp(makeService());
  t.after(() => app.close());
  const res = await app.inject({
    method: "POST",
    url: "/api/products/items/item-1/actions/balance_get",
    headers: { "content-type": "application/json" },
    payload: JSON.stringify({ confirmCost: true }),
  });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json(), { error: "cross_origin" });
});

test("POST .../actions/:action forwards a provider retry-after header", async (t) => {
  const service = makeService({
    runAction: async () => ({ statusCode: 429, body: { error: "rate_limited" }, retryAfter: 7 }),
  });
  const app = makeApp(service);
  t.after(() => app.close());
  const res = await app.inject({
    method: "POST",
    url: "/api/products/items/item-1/actions/balance_get",
    headers: { origin: APPLIED, "content-type": "application/json" },
    payload: JSON.stringify({ confirmCost: true }),
  });
  assert.equal(res.statusCode, 429);
  assert.equal(res.headers["retry-after"], "7");
  assert.equal(res.json().error, "rate_limited");
});

test("POST .../actions/:action preserves a 202 pending result", async (t) => {
  const service = makeService({
    runAction: async () => ({
      statusCode: 202,
      body: { ok: true, action: "balance_get", state: "requested", requestId: "req-1" },
    }),
  });
  const app = makeApp(service);
  t.after(() => app.close());
  const res = await app.inject({
    method: "POST",
    url: "/api/products/items/item-1/actions/balance_get",
    headers: { origin: APPLIED, "content-type": "application/json" },
    payload: JSON.stringify({ confirmCost: true }),
  });
  assert.equal(res.statusCode, 202);
  assert.equal(res.json().state, "requested");
});

test("POST .../attempts/:attemptId/acknowledge confirms with the same-origin guard", async (t) => {
  let ackBody: unknown;
  const service = makeService({
    acknowledgeAttempt: (_attemptId, _itemId, _owner, body) => {
      ackBody = body;
      return { acknowledged: true };
    },
  });
  const app = makeApp(service);
  t.after(() => app.close());
  const res = await app.inject({
    method: "POST",
    url: "/api/products/items/item-1/attempts/attempt-1/acknowledge",
    headers: { origin: APPLIED, "content-type": "application/json" },
    payload: JSON.stringify({ confirmCost: true }),
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { acknowledged: true });
  assert.deepEqual(ackBody, { confirmCost: true });
});

test("POST .../acknowledge maps a service cost-required error to 400 and guards origin", async (t) => {
  const service = makeService({
    acknowledgeAttempt: () => {
      throw new ProductServiceError(400, "confirm_cost_required");
    },
  });
  const app = makeApp(service);
  t.after(() => app.close());

  const cross = await app.inject({
    method: "POST",
    url: "/api/products/items/item-1/attempts/attempt-1/acknowledge",
    headers: { "content-type": "application/json" },
    payload: JSON.stringify({ confirmCost: true }),
  });
  assert.equal(cross.statusCode, 403);
  assert.deepEqual(cross.json(), { error: "cross_origin" });

  const ok = await app.inject({
    method: "POST",
    url: "/api/products/items/item-1/attempts/attempt-1/acknowledge",
    headers: { origin: APPLIED, "content-type": "application/json" },
    payload: JSON.stringify({ confirmCost: true }),
  });
  assert.equal(ok.statusCode, 400);
  assert.deepEqual(ok.json(), { error: "confirm_cost_required" });
});
