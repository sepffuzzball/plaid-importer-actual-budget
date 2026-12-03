// Pure helpers behind the Plaid product UI: flag payloads, dependencies, Link
// selection, cost acknowledgement, flow completion, downloads and stale-answer
// guards. There is no DOM harness, so network calls are checked with a stubbed
// fetch and "never on render" is checked against the component sources.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { PRODUCT_CATALOG, PRODUCT_IDS } from "../../src/products/catalog";
import { actionBody, api, ApiError, callBlob, DOWNLOAD_JSON_MAX, errorFrom, filenameFrom, isCleanupOnly, PRODUCT_ACTIONS, type AssetReportView, type ProductCatalogItem } from "./api";
import {
  addUtcMonths,
  allFlags,
  consentTarget,
  createRequestGuard,
  effectivePreview,
  flagsPayload,
  isLegacyOnly,
  legacyFlags,
  linkPrimaryOptions,
  linkTokenBody,
  missingDependencies,
  normalizeFlags,
  planLink,
  rangeProblem,
  setFlag,
  unavailableReason,
} from "./components/ProductControls";
import {
  ACTION_PRODUCT,
  balanceRows,
  classifyError,
  classifyResponse,
  liabilityRows,
  needsLedgerRefresh,
  previewRows,
  recurringRows,
  reportParams,
  saveBlob,
  statementRows,
} from "./components/ProductData";
import { removalWarning, skipMessage, syncNotes } from "./pages/Connections";
import { clearFlow, completeFlow, completionRequest, flowContext, FLOW_KEY, FLOW_TTL_MS, readFlow, saveFlow, TOKEN_KEY, type FlowContext } from "./plaid";

const CATALOG: ProductCatalogItem[] = PRODUCT_IDS.map((id) => ({ ...PRODUCT_CATALOG[id] }));
const ALL_ON = allFlags(true);

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
/** Replaces fetch for one test, recording every call. */
function stubFetch(answer: (url: string) => Response): { calls: Call[]; restore: () => void } {
  const calls: Call[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({
      url,
      method: init?.method ?? "GET",
      headers: Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return answer(url);
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function memoryStore() {
  const m = new Map<string, string>();
  return {
    map: m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

// ── flags and dependencies ────────────────────────────────────────────────

test("every one of the nine toggles produces a complete nine-key boolean payload", () => {
  assert.equal(PRODUCT_IDS.length, 9);
  for (const id of PRODUCT_IDS) {
    for (const on of [true, false]) {
      const { enabled } = flagsPayload(setFlag(legacyFlags(), id, on));
      assert.deepEqual(Object.keys(enabled).sort(), [...PRODUCT_IDS].sort());
      for (const other of PRODUCT_IDS) {
        const expected = other === id ? on : other === "transactions";
        assert.equal(enabled[other], expected, `${id}=${on}: ${other}`);
      }
    }
  }
});

test("defaults: Transactions only; partial or junk input never turns anything on", () => {
  assert.deepEqual(legacyFlags(), { ...allFlags(false), transactions: true });
  assert.deepEqual(normalizeFlags({ balance: "yes", assets: 1, liabilities: true } as Record<string, unknown>), { ...allFlags(false), liabilities: true });
  assert.ok(isLegacyOnly(legacyFlags()));
  assert.ok(!isLegacyOnly(setFlag(legacyFlags(), "balance", true)));
});

test("effective = global AND local, with dependencies enforced", () => {
  const local = allFlags(true);
  // Global off wins.
  assert.equal(effectivePreview(setFlag(ALL_ON, "liabilities", false), local, CATALOG).liabilities, false);
  // Local off wins.
  assert.equal(effectivePreview(ALL_ON, setFlag(local, "balance", false), CATALOG).balance, false);
  // Recurring and transactions refresh need Transactions; investments refresh needs Investments.
  const noTx = effectivePreview(ALL_ON, setFlag(local, "transactions", false), CATALOG);
  assert.equal(noTx.recurring_transactions, false);
  assert.equal(noTx.transactions_refresh, false);
  assert.equal(noTx.investments_refresh, true);
  const noInv = effectivePreview(setFlag(ALL_ON, "investments", false), local, CATALOG);
  assert.equal(noInv.investments_refresh, false);
  assert.deepEqual(missingDependencies("investments_refresh", noInv, CATALOG), ["investments"]);
  assert.deepEqual(unavailableReason("recurring_transactions", ALL_ON, setFlag(local, "transactions", false), CATALOG), { reason: "dependency", missing: ["transactions"] });
  assert.deepEqual(unavailableReason("assets", setFlag(ALL_ON, "assets", false), local, CATALOG), { reason: "global" });
  assert.equal(unavailableReason("assets", ALL_ON, local, CATALOG), null);
});

// ── Link selection and cost acknowledgement ──────────────────────────────

test("Link primaries are the five cores the admin made available", () => {
  assert.deepEqual(linkPrimaryOptions(ALL_ON), ["transactions", "liabilities", "investments", "statements", "assets"]);
  assert.deepEqual(linkPrimaryOptions(legacyFlags()), ["transactions"]);
  assert.deepEqual(linkPrimaryOptions(setFlag(setFlag(allFlags(false), "investments", true), "balance", true)), ["investments"]);
});

test("an Investments-only link asks for Investments alone, never forcing Transactions", () => {
  const plan = planLink("investments", [], ALL_ON);
  assert.deepEqual(plan.enabled, { ...allFlags(false), investments: true });
  assert.deepEqual(plan.additionalConsent, []);
  assert.equal(plan.needsCost, true);
  assert.throws(() => linkTokenBody(plan, { costAcknowledged: false }), /cost_ack_required/);
  const body = linkTokenBody(plan, { costAcknowledged: true });
  assert.deepEqual(body, { primaryProduct: "investments", enabled: { ...allFlags(false), investments: true }, confirmCost: true });
});

test("the default Transactions link carries no cost flag; extras need the acknowledgement", () => {
  const legacy = linkTokenBody(planLink("transactions", [], legacyFlags()), { costAcknowledged: false });
  assert.deepEqual(legacy, { primaryProduct: "transactions", enabled: legacyFlags() });
  const plan = planLink("transactions", ["liabilities", "investments", "statements", "assets", "balance"], ALL_ON);
  assert.deepEqual(plan.additionalConsent, ["liabilities", "investments"]);
  assert.deepEqual(plan.grantLater, ["statements", "assets"]);
  assert.throws(() => linkTokenBody(plan, { costAcknowledged: false }));
  assert.equal(linkTokenBody(plan, { costAcknowledged: true }).confirmCost, true);
});

test("extras the admin hasn't made available are dropped from the link", () => {
  const plan = planLink("transactions", ["liabilities", "assets"], setFlag(legacyFlags(), "assets", true));
  assert.equal(plan.enabled.liabilities, false);
  assert.equal(plan.enabled.assets, true);
});

test("a Statements primary needs a valid, non-future range of at most 24 months", () => {
  const plan = planLink("statements", [], ALL_ON);
  assert.ok(plan.needsDates);
  assert.throws(() => linkTokenBody(plan, { costAcknowledged: true }), /statements_dates_required/);
  const body = linkTokenBody(plan, { costAcknowledged: true, statements: { startDate: "2025-01-01", endDate: "2026-01-01" } });
  assert.deepEqual(body.statements, { startDate: "2025-01-01", endDate: "2026-01-01" });
  const today = "2026-12-02";
  assert.equal(rangeProblem("2024-12-02", "2026-12-02", { maxMonths: 24 }, today), null);
  assert.equal(rangeProblem("2024-12-01", "2026-12-02", { maxMonths: 24 }, today), "products.range.tooLongMonths");
  assert.equal(rangeProblem("2026-12-01", "2026-12-03", { maxMonths: 24 }, today), "products.range.future");
  assert.equal(rangeProblem("2026-02-30", "2026-03-01", { maxMonths: 24 }, today), "products.range.invalid");
  assert.equal(rangeProblem("2026-03-02", "2026-03-01", { maxDays: 365 }, today), "products.range.order");
  assert.equal(rangeProblem("2025-01-01", "2026-01-01", { maxDays: 365 }, today), null);
  assert.equal(rangeProblem("2025-01-01", "2026-01-02", { maxDays: 365 }, today), "products.range.tooLongDays");
});

test("bank grants: cores grant themselves, add-ons use their underlying consent", () => {
  assert.equal(consentTarget("liabilities"), "liabilities");
  assert.equal(consentTarget("statements"), "statements");
  assert.equal(consentTarget("recurring_transactions"), "transactions");
  assert.equal(consentTarget("transactions_refresh"), "transactions");
  assert.equal(consentTarget("investments_refresh"), "investments");
  assert.equal(consentTarget("balance"), null);
});

// ── product actions ───────────────────────────────────────────────────────

test("every provider action carries confirmCost; only the consent check doesn't", () => {
  for (const action of PRODUCT_ACTIONS) {
    const body = actionBody(action, {});
    if (action === "consent_check") assert.equal(body.confirmCost, undefined);
    else assert.equal(body.confirmCost, true, action);
    assert.ok(ACTION_PRODUCT[action] !== undefined, `${action} has a product gate`);
  }
  assert.deepEqual(actionBody("assets_create", { daysRequested: 30, startDate: "" }), { daysRequested: 30, confirmCost: true });
});

test("the manual preview posts dates to the product route, never to /sync", async () => {
  const f = stubFetch(() => json({ ok: true, action: "transactions_preview", state: "ready", data: { transactions: [] }, fetchedAt: 1 }));
  try {
    await api.productAction("item/1", "transactions_preview", { startDate: "2026-11-01", endDate: "2026-12-01" });
  } finally {
    f.restore();
  }
  assert.equal(f.calls.length, 1);
  const [c] = f.calls;
  assert.equal(c!.url, "/api/products/items/item%2F1/actions/transactions_preview");
  assert.equal(c!.method, "POST");
  assert.deepEqual(c!.body, { startDate: "2026-11-01", endDate: "2026-12-01", confirmCost: true });
  assert.ok(!f.calls.some((x) => x.url.startsWith("/sync")));
  // The browser sets Origin; the app must not try to.
  assert.equal(c!.headers.origin, undefined);
});

test("202 is an accepted request, not fresh data; PRODUCT_NOT_READY is pending", async () => {
  const f = stubFetch(() => json({ ok: true, action: "investments_refresh", state: "requested", data: null, fetchedAt: 1 }, 202));
  let res;
  try {
    res = await api.productAction("i", "investments_refresh");
  } finally {
    f.restore();
  }
  assert.equal(res.accepted, true);
  assert.equal(classifyResponse(res), "pending");
  assert.equal(classifyResponse({ ok: true, action: "balance_get", state: "ready", data: {}, fetchedAt: 1 }), "fresh");
  assert.equal(classifyResponse({ ok: true, action: "balance_get", state: "unconfirmed", data: null, fetchedAt: 1 }), "unconfirmed");
  assert.equal(classifyError(new ApiError("plaid_product_failed", 409, { upstreamCode: "PRODUCT_NOT_READY" })).kind, "pending");
  assert.equal(classifyError(new ApiError("product_policy_busy", 409)).kind, "busy");
  // The service sends product_action_busy as a 429: it is busy, not throttling.
  assert.equal(classifyError(new ApiError("product_action_busy", 429, { retryAfterSeconds: 5 })).kind, "busy");
  assert.equal(classifyError(new ApiError("unconfirmed_action", 409)).kind, "unconfirmed");
  assert.equal(classifyError(new ApiError("rate_limited", 429)).kind, "rateLimited");
});

test("errors keep only safe fields; Retry-After is read from 429", () => {
  const e = errorFrom(
    { status: 429, headers: new Headers({ "retry-after": "30" }) },
    { error: "rate_limited", upstreamCode: "RATE_LIMIT_EXCEEDED", requestId: "req-1", message: "raw stack", stack: "at x", access_token: "secret" },
  );
  assert.equal(e.code, "rate_limited");
  assert.deepEqual(e.detail, { upstreamCode: "RATE_LIMIT_EXCEEDED", requestId: "req-1", retryAfterSeconds: 30 });
  const f = classifyError(e);
  assert.equal(f.kind, "rateLimited");
  assert.equal(f.retryAfterSeconds, 30);
  assert.ok(!JSON.stringify(f).includes("secret"));
  // Readable server text (hint, detail, a sentence as code) is never carried.
  const v = errorFrom({ status: 400, headers: new Headers() }, { error: "invalid_request", detail: "startDate and endDate are required", hint: "Ask Plaid support", code: "not a code" });
  assert.equal(v.code, "invalid_request");
  assert.deepEqual(v.detail, {});
  assert.equal(errorFrom({ status: 400, headers: new Headers() }, { error: "flow_id required" }).code, "http_400");
  // product_action_busy carries its retry hint in the body.
  assert.equal(errorFrom({ status: 429, headers: new Headers() }, { error: "product_action_busy", retryAfter: 12 }).detail.retryAfterSeconds, 12);
});

test("acknowledging an uncertain attempt posts the cost acknowledgement", async () => {
  const f = stubFetch(() => json({ ok: true }));
  try {
    await api.acknowledgeAttempt("i1", "a1");
  } finally {
    f.restore();
  }
  assert.equal(f.calls[0]!.url, "/api/products/items/i1/attempts/a1/acknowledge");
  assert.deepEqual(f.calls[0]!.body, { confirmCost: true });
});

// ── binary downloads ──────────────────────────────────────────────────────

test("PDF downloads are read as a Blob, never parsed as JSON", async () => {
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]); // %PDF-
  const res = new Response(bytes, { status: 200, headers: { "content-type": "application/pdf", "content-disposition": 'attachment; filename="../stmt 2026.pdf"', "cache-control": "no-store" } });
  let jsonCalled = false;
  res.json = async () => {
    jsonCalled = true;
    throw new Error("must not parse");
  };
  const f = stubFetch(() => res);
  let out;
  try {
    out = await api.productDownload("i", "statements_download", { statementId: "s1" });
  } finally {
    f.restore();
  }
  assert.equal(jsonCalled, false);
  assert.equal(out.kind, "file");
  if (out.kind !== "file") return;
  assert.deepEqual(new Uint8Array(await out.blob.arrayBuffer()), bytes);
  assert.equal(out.filename, ".._stmt 2026.pdf");
  assert.deepEqual(f.calls[0]!.body, { statementId: "s1", confirmCost: true });
});

test("a failed download surfaces the JSON error; a non-PDF answer is rejected", async () => {
  let f = stubFetch(() => json({ error: "product_not_enabled" }, 403));
  await assert.rejects(callBlob("/x", {}), (e: ApiError) => e.code === "product_not_enabled");
  f.restore();
  f = stubFetch(() => new Response("<html>", { status: 200, headers: { "content-type": "text/html" } }));
  await assert.rejects(callBlob("/x", {}), (e: ApiError) => e.code === "unexpected_download");
  f.restore();
  assert.equal(filenameFrom(null), null);
  assert.equal(filenameFrom("attachment; filename*=UTF-8''report%201.pdf"), "report 1.pdf");
});

test("a download answered with JSON is a pending or uncertain result, not a bad PDF", async () => {
  let f = stubFetch(() => json({ ok: true, action: "assets_download", state: "requested", data: null, requestId: "req-9", fetchedAt: 5 }, 202));
  let out = await callBlob("/x", {});
  f.restore();
  assert.equal(out.kind, "json");
  if (out.kind === "json") {
    assert.equal(out.res.accepted, true);
    assert.equal(classifyResponse(out.res), "pending");
    assert.equal(out.res.requestId, "req-9");
  }
  f = stubFetch(() => json({ ok: true, action: "statements_download", state: "unconfirmed", data: null, fetchedAt: 5 }));
  out = await callBlob("/x", {});
  f.restore();
  assert.ok(out.kind === "json" && classifyResponse(out.res) === "unconfirmed");
  // 409 barrier: a normal, classified error.
  f = stubFetch(() => json({ error: "unconfirmed_action" }, 409));
  await assert.rejects(callBlob("/x", {}), (e: ApiError) => classifyError(e).kind === "unconfirmed");
  f.restore();
  // JSON that isn't an action result, or too large, is still an invalid download.
  f = stubFetch(() => json({ hello: "world" }));
  await assert.rejects(callBlob("/x", {}), (e: ApiError) => e.code === "unexpected_download");
  f.restore();
  f = stubFetch(() => json({ ok: true, action: "assets_download", state: "ready", data: "x".repeat(DOWNLOAD_JSON_MAX) }));
  await assert.rejects(callBlob("/x", {}), (e: ApiError) => e.code === "unexpected_download");
  f.restore();
  // A 202 that claims to be a PDF is not downloaded.
  f = stubFetch(() => new Response(new Uint8Array([1]), { status: 202, headers: { "content-type": "application/pdf" } }));
  await assert.rejects(callBlob("/x", {}), (e: ApiError) => e.code === "unexpected_download");
  f.restore();
});

test("every report action sends the LOCAL report id, never Plaid's", async () => {
  const report: AssetReportView = {
    id: "local-6f1c",
    ownerUserId: 1,
    itemId: "item-1",
    reportId: "plaid-asset-report-abc",
    parentId: null,
    state: "ready",
    createdAt: 1,
    updatedAt: 1,
  };
  const f = stubFetch((url) =>
    url.endsWith("assets_download")
      ? new Response(new Uint8Array([0x25]), { status: 200, headers: { "content-type": "application/pdf" } })
      : json({ ok: true, action: "assets_check", state: "ready", data: {}, fetchedAt: 1 }),
  );
  try {
    await api.productAction("item-1", "assets_check", reportParams(report));
    await api.productDownload("item-1", "assets_download", reportParams(report));
    await api.productAction("item-1", "assets_refresh", reportParams(report, { daysRequested: 30 }));
    await api.productAction("item-1", "assets_remove", reportParams(report));
  } finally {
    f.restore();
  }
  assert.deepEqual(
    f.calls.map((c) => [c.url.split("/").pop(), c.body]),
    [
      ["assets_check", { reportId: "local-6f1c", confirmCost: true }],
      ["assets_download", { reportId: "local-6f1c", confirmCost: true }],
      ["assets_refresh", { reportId: "local-6f1c", daysRequested: 30, confirmCost: true }],
      ["assets_remove", { reportId: "local-6f1c", confirmCost: true }],
    ],
  );
  assert.ok(!JSON.stringify(f.calls).includes("plaid-asset-report-abc"));
  // And the component never builds report params from Plaid's id.
  const src = readFileSync(new URL("./components/ProductData.tsx", import.meta.url), "utf8");
  assert.ok(!/reportId:\s*r\.reportId|:\$\{r\.reportId\}/.test(src));
});

test("uncertain, busy and report answers re-read the local ledger; fresh reads don't", () => {
  const ok = (state: "ready" | "requested" | "unconfirmed") => ({ ok: true as const, action: "balance_get" as const, state, data: null, fetchedAt: 1 });
  assert.equal(needsLedgerRefresh("balance_get", { kind: "fresh", res: ok("ready") }), false);
  assert.equal(needsLedgerRefresh("balance_get", { kind: "unconfirmed", res: ok("unconfirmed") }), true);
  assert.equal(needsLedgerRefresh("balance_get", { kind: "failure", failure: { kind: "unconfirmed", code: "unconfirmed_action" } }), true);
  assert.equal(needsLedgerRefresh("balance_get", { kind: "failure", failure: { kind: "busy", code: "product_action_busy" } }), true);
  assert.equal(needsLedgerRefresh("balance_get", { kind: "failure", failure: { kind: "error", code: "upstream_error" } }), false);
  assert.equal(needsLedgerRefresh("assets_check", { kind: "pending", res: ok("requested") }), true);
});

test("cleanup-only banks: flagged or removed", () => {
  assert.ok(isCleanupOnly({ status: "removed" }));
  assert.ok(isCleanupOnly({ status: "active", cleanupOnly: true }));
  assert.ok(!isCleanupOnly({ status: "requires_relink" }));
});

test("a disconnect that leaves reports at Plaid is warned about (camelCase)", () => {
  assert.deepEqual(removalWarning({ ok: true, remainingReportIds: ["r1", "r2"] }), { count: 2 });
  assert.equal(removalWarning({ ok: true, remainingReportIds: [] }), null);
  assert.equal(removalWarning(null), null);
});

test("skipped banks show their reason, distinct from throttling, never as synced", () => {
  assert.equal(skipMessage({ itemId: "a", name: "A", reason: "product_disabled" }).key, "sync.skip.productDisabled");
  assert.equal(skipMessage({ itemId: "a", name: "A", reason: "busy" }).key, "sync.skip.busy");
  assert.equal(skipMessage({ itemId: "a", name: "A", reason: "unconfirmed_action" }).key, "sync.skip.unconfirmed");
  assert.deepEqual(skipMessage({ itemId: "a", name: "A", reason: "rate_limited", retryAfterMinutes: 12 }), { tone: "warn", key: "home.connSkipped", vars: { minutes: 12 } });
  assert.equal(skipMessage({ itemId: "a", name: "A", reason: "rate_limited" }).key, "sync.skip.rateLimited");
  // Legacy shape: no reason means the sync limit.
  assert.equal(skipMessage({ itemId: "a", name: "A", retryAfterMinutes: 3 }).key, "home.connSkipped");
  const notes = syncNotes({ synced: [{ itemId: "a", imported: 0, lastSyncedAt: null }, { itemId: "b", imported: 4, lastSyncedAt: 1 }], skipped: [{ itemId: "a", name: "A", reason: "product_disabled" }] });
  assert.deepEqual(notes.a!.map((n) => n.key), ["sync.skip.productDisabled"]);
  assert.deepEqual(notes.b, [{ tone: "ok", key: "home.connImported", vars: { count: 4 } }]);
});

test("statements: 24 UTC calendar months, leap day clamped to month end", () => {
  assert.equal(addUtcMonths("2024-02-29", 24), "2026-02-28");
  assert.equal(addUtcMonths("2024-02-29", 48), "2028-02-29");
  assert.equal(addUtcMonths("2025-01-31", 1), "2025-02-28");
  assert.equal(addUtcMonths("2024-11-30", 14), "2026-01-30");
  const today = "2026-12-02";
  assert.equal(rangeProblem("2024-02-29", "2026-02-28", { maxMonths: 24 }, today), null);
  assert.equal(rangeProblem("2024-02-29", "2026-03-01", { maxMonths: 24 }, today), "products.range.tooLongMonths");
  // Preview and investment ranges never reach into the future.
  assert.equal(rangeProblem("2026-11-01", "2026-12-03", { maxDays: 365 }, today), "products.range.future");
});

test("saveBlob revokes its object URL promptly, even if the click throws", () => {
  const log: string[] = [];
  const env = {
    createUrl: () => (log.push("create"), "blob:1"),
    revokeUrl: (u: string) => void log.push(`revoke ${u}`),
    click: () => {
      log.push("click");
      throw new Error("blocked");
    },
    later: (fn: () => void) => fn(),
  };
  assert.throws(() => saveBlob(new Blob(["x"]), "a.pdf", env));
  assert.deepEqual(log, ["create", "click", "revoke blob:1"]);
});

// ── Link flow context and completion ──────────────────────────────────────

const ctxOf = (kind: FlowContext["kind"], now = 1_000_000): FlowContext =>
  flowContext({ link_token: "link-sandbox-x", flow_id: `flow-${kind}`, flow_kind: kind }, kind === "new" ? {} : { itemId: "item-1" }, now);

test("token and flow context are stored together and read back; missing or stale is refused", () => {
  const store = memoryStore();
  const ctx = ctxOf("reauth");
  saveFlow(store, "link-sandbox-x", ctx);
  assert.equal(store.map.get(TOKEN_KEY), "link-sandbox-x");
  assert.deepEqual(readFlow(store, ctx.startedAt + 1000), { ok: true, token: "link-sandbox-x", ctx });
  assert.deepEqual(readFlow(store, ctx.startedAt + FLOW_TTL_MS + 1), { ok: false, reason: "expired" });
  // A token without its flow is never resumed as a new link.
  store.map.delete(FLOW_KEY);
  assert.deepEqual(readFlow(store, ctx.startedAt), { ok: false, reason: "missing" });
  store.map.set(FLOW_KEY, JSON.stringify({ ...ctx, kind: "exchange" }));
  assert.deepEqual(readFlow(store, ctx.startedAt), { ok: false, reason: "missing" });
  clearFlow(store);
  assert.equal(store.map.size, 0);
  assert.deepEqual(readFlow(null), { ok: false, reason: "missing" });
});

test("all four flow kinds complete through their own flow; only new sends the public token", () => {
  for (const kind of ["new", "reauth", "account_selection", "consent"] as const) {
    const req = completionRequest(ctxOf(kind), "public-sandbox-1");
    assert.equal(req.flowId, `flow-${kind}`);
    assert.deepEqual(req.body, kind === "new" ? { public_token: "public-sandbox-1" } : {});
  }
  assert.throws(() => completionRequest(ctxOf("new"), null), /public_token_required/);
  assert.deepEqual(completionRequest(ctxOf("consent"), null).body, {});
});

test("OAuth completion of an update flow never exchanges as new, and forgets the flow", async () => {
  for (const kind of ["reauth", "account_selection", "consent", "new"] as const) {
    const store = memoryStore();
    const ctx = ctxOf(kind);
    saveFlow(store, "link-sandbox-x", ctx);
    const f = stubFetch(() => json({ ok: true }));
    try {
      await completeFlow(ctx, "public-sandbox-1", store);
    } finally {
      f.restore();
    }
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0]!.url, `/link/flows/flow-${kind}/complete`);
    assert.ok(!f.calls.some((c) => c.url.includes("/link/exchange")));
    assert.equal(store.map.size, 0, `${kind} cleared`);
  }
});

test("a failed completion still clears the stored flow (no replay)", async () => {
  const store = memoryStore();
  const ctx = ctxOf("consent");
  saveFlow(store, "t", ctx);
  const f = stubFetch(() => json({ error: "link_flow_expired" }, 410));
  try {
    await assert.rejects(completeFlow(ctx, null, store), (e: ApiError) => e.code === "link_flow_expired");
  } finally {
    f.restore();
  }
  assert.equal(store.map.size, 0);
});

test("token endpoints and consent use the new shapes", async () => {
  const f = stubFetch(() => json({ link_token: "l", flow_id: "f", flow_kind: "consent" }));
  try {
    const r = await api.consentToken("item-1", { product: "statements", statements: { startDate: "2026-01-01", endDate: "2026-06-01" }, confirmCost: true });
    assert.deepEqual(r, { link_token: "l", flow_id: "f", flow_kind: "consent" });
    await api.linkToken(linkTokenBody(planLink("transactions", [], legacyFlags()), { costAcknowledged: false }));
  } finally {
    f.restore();
  }
  assert.equal(f.calls[0]!.url, "/link/items/item-1/consent-token");
  assert.deepEqual(f.calls[0]!.body, { product: "statements", statements: { startDate: "2026-01-01", endDate: "2026-06-01" }, confirmCost: true });
  assert.deepEqual(f.calls[1]!.body, { primaryProduct: "transactions", enabled: legacyFlags() });
});

// ── stale answers and no automatic paid calls ────────────────────────────

test("the request guard drops answers that arrive after the connection changed", () => {
  const g = createRequestGuard();
  const first = g.begin();
  assert.ok(g.isCurrent(first));
  g.invalidate();
  assert.ok(!g.isCurrent(first));
  const second = g.begin();
  assert.ok(g.isCurrent(second));
});

test("no paid product call is reachable from an effect, timer or loop", () => {
  const data = readFileSync(new URL("./components/ProductData.tsx", import.meta.url), "utf8");
  const controls = readFileSync(new URL("./components/ProductControls.tsx", import.meta.url), "utf8");
  assert.ok(!/useEffect/.test(data), "ProductData has no effects");
  assert.ok(!/setInterval/.test(data + controls), "nothing polls");
  // The only effects in the controls load and reset local state.
  const effects = controls.split("useEffect(").slice(1).map((s) => s.slice(0, 200));
  for (const e of effects) assert.ok(!/productAction|productDownload|consentToken|linkToken|acknowledgeAttempt/.test(e), e);
  // The only timer defers the object URL revoke.
  assert.equal((data.match(/setTimeout/g) ?? []).length, 1);
});

// ── read-only tables ──────────────────────────────────────────────────────

test("the transaction preview keeps every provider row with ids, raw amount and expected cents", () => {
  const data = {
    accounts: [{ account_id: "acc1", name: "PayPal", mask: "1234", balances: {} }],
    transactions: [
      { transaction_id: "t1", account_id: "acc1", date: "2026-11-02", authorized_date: null, name: "Coffee", merchant_name: null, amount: 4.5, iso_currency_code: "USD", pending: false, actualAmountCents: -450 },
      { transaction_id: "t2", account_id: "acc1", date: "2026-11-02", authorized_date: "2026-11-01", name: "Refund", merchant_name: "Shop", amount: -10, iso_currency_code: "USD", pending: true, actualAmountCents: 1000 },
      { transaction_id: "t2", account_id: "acc1", date: "2026-11-02", authorized_date: null, name: "Refund", merchant_name: "Shop", amount: -10, iso_currency_code: "USD", pending: true, actualAmountCents: 1000 },
    ],
    totalTransactions: 3,
  };
  const rows = previewRows(data);
  assert.equal(rows.length, 3, "duplicates are shown, not merged");
  assert.deepEqual(rows[0], { transactionId: "t1", accountId: "acc1", account: "PayPal ····1234", date: "2026-11-02", authorizedDate: null, name: "Coffee", pending: false, plaidAmount: 4.5, actualCents: -450, currency: "USD" });
  assert.equal(rows[1]!.name, "Shop");
});

test("tables tolerate partial data and keep unknowns as null", () => {
  assert.deepEqual(balanceRows({ accounts: [{ account_id: "a", name: "Chk", mask: null, balances: { current: 10, available: null, limit: null, iso_currency_code: null, unofficial_currency_code: null } }] }), [
    { account: "Chk", current: 10, available: null, limit: null, currency: null },
  ]);
  assert.deepEqual(balanceRows(null), []);
  const l = liabilityRows({
    accounts: [{ account_id: "c", name: "Card", balances: { iso_currency_code: "USD" } }],
    liabilities: {
      credit: [{ account_id: "c", aprs: [{ apr_type: "purchase_apr", apr_percentage: 24.9, interest_charge_amount: 12.5 }], minimum_payment_amount: 35, next_payment_due_date: "2026-12-20", last_statement_balance: 900 }],
      mortgage: null,
      student: null,
    },
  });
  assert.deepEqual(l, [{ account: "Card", kind: "credit", apr: 24.9, minimumPayment: 35, interest: 12.5, nextDue: "2026-12-20", lastStatementBalance: 900, currency: "USD" }]);
  const r = recurringRows({ inflow_streams: [{ stream_id: "s", description: "Pay", frequency: "BIWEEKLY", is_active: true, average_amount: { amount: -2000, iso_currency_code: "USD" }, predicted_next_date: "2026-12-12" }], outflow_streams: [] });
  assert.equal(r[0]!.frequency, "BIWEEKLY");
  assert.equal(r[0]!.next, "2026-12-12");
  assert.deepEqual(statementRows({ accounts: [{ account_id: "a", account_name: "Card", account_mask: "9", statements: [{ statement_id: "st1", month: 3, year: 2026 }] }] }), [
    { statementId: "st1", account: "Card ····9", period: "2026-03", posted: null },
  ]);
});
