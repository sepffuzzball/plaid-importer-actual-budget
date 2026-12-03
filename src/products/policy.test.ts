import { test } from "node:test";
import assert from "node:assert/strict";

import {
  applyDependencies,
  buildInitialLinkSelection,
  defaultFlags,
  emptyFlags,
  effectiveFlags,
  isValidFlags,
  normalizeFlags,
  parseFlags,
  recognizedFlagsFromLegacy,
} from "./policy.js";

function flagsWith(overrides: Partial<Record<string, boolean>>) {
  const flags = emptyFlags();
  for (const [k, v] of Object.entries(overrides)) {
    (flags as Record<string, boolean>)[k] = v;
  }
  return flags;
}

test("emptyFlags and defaultFlags", () => {
  const empty = emptyFlags();
  for (const v of Object.values(empty)) assert.equal(v, false);

  const def = defaultFlags();
  assert.equal(def.transactions, true);
  for (const [k, v] of Object.entries(def)) {
    if (k !== "transactions") assert.equal(v, false, `${k} should be off by default`);
  }
});

test("isValidFlags rejects malformed values", () => {
  assert.equal(isValidFlags(defaultFlags()), true);
  assert.equal(isValidFlags(emptyFlags()), true);
  assert.equal(isValidFlags({ transactions: true }), false);
  assert.equal(isValidFlags({ ...defaultFlags(), liabilities: "yes" }), false);
  assert.equal(isValidFlags(null), false);
  assert.equal(isValidFlags(undefined), false);
  assert.equal(isValidFlags("transactions"), false);
});

test("normalizeFlags defaults absent ids to false and ignores non-booleans", () => {
  const normalized = normalizeFlags({ transactions: true });
  assert.equal(normalized.transactions, true);
  assert.equal(normalized.balance, false);
  assert.equal(normalized.investments, false);
  assert.equal(normalizeFlags(undefined).transactions, false);
});

test("parseFlags returns undefined for missing or malformed JSON", () => {
  assert.equal(parseFlags(undefined), undefined);
  assert.equal(parseFlags(""), undefined);
  assert.equal(parseFlags("{not json"), undefined);
  assert.equal(parseFlags(JSON.stringify({ transactions: true })), undefined);
  const parsed = parseFlags(JSON.stringify(defaultFlags()));
  assert.ok(parsed);
  assert.equal(parsed.transactions, true);
});

test("applyDependencies disables a product when its dependency is off", () => {
  const flags = flagsWith({
    transactions: false,
    recurring_transactions: true,
    transactions_refresh: true,
    investments_refresh: true,
  });
  flags.investments = true;
  const effective = applyDependencies(flags);
  assert.equal(effective.recurring_transactions, false, "needs transactions");
  assert.equal(effective.transactions_refresh, false, "needs transactions");
  assert.equal(effective.investments_refresh, true, "investments enabled");
});

test("effectiveFlags ANDs the global and item gates then applies dependencies", () => {
  const global = flagsWith({ transactions: true, recurring_transactions: true });
  const item = flagsWith({ transactions: true, recurring_transactions: true });
  const effective = effectiveFlags(global, item);
  assert.equal(effective.transactions, true);
  assert.equal(effective.recurring_transactions, true);

  // Item disables transactions: neither transactions nor its dependents are effective.
  const itemNoTxn = flagsWith({ recurring_transactions: true });
  const eff2 = effectiveFlags(global, itemNoTxn);
  assert.equal(eff2.transactions, false);
  assert.equal(eff2.recurring_transactions, false);

  // Global disables transactions even when the item wants it.
  const globalNoTxn = flagsWith({ recurring_transactions: true });
  const itemYes = flagsWith({ transactions: true, recurring_transactions: true });
  const eff3 = effectiveFlags(globalNoTxn, itemYes);
  assert.equal(eff3.transactions, false);
  assert.equal(eff3.recurring_transactions, false);
});

test("recognizedFlagsFromLegacy: default transactions, unknown ignored, aliases map", () => {
  const onlyTransactions = recognizedFlagsFromLegacy(["transactions"]);
  assert.equal(onlyTransactions.transactions, true);
  assert.equal(onlyTransactions.balance, false);

  const multi = recognizedFlagsFromLegacy(["transactions", " balance ", "bogus", "liabilities"]);
  assert.equal(multi.transactions, true);
  assert.equal(multi.balance, true);
  assert.equal(multi.liabilities, true);
  assert.equal(multi.investments, false);

  const alias = recognizedFlagsFromLegacy(["transactionsRefresh", "inv_refresh"]);
  assert.equal(alias.transactions_refresh, true);
  assert.equal(alias.investments_refresh, true);

  // Nothing recognized -> only transactions enabled.
  assert.deepEqual(Object.values(recognizedFlagsFromLegacy(["foo", "bar"])).every((v) => !v), false);
  const fallback = recognizedFlagsFromLegacy(["foo", "bar"]);
  assert.equal(fallback.transactions, true);
  assert.equal(fallback.balance, false);

  // Object prototype names never enable a product.
  const proto = recognizedFlagsFromLegacy(["constructor", "toString", "__proto__"]);
  assert.equal(proto.transactions, true);
  assert.equal(proto.balance, false);
});

test("buildInitialLinkSelection validates the primary and rejects non-primaries", () => {
  assert.throws(() => buildInitialLinkSelection("balance" as never, defaultFlags()), TypeError);
  assert.throws(() => buildInitialLinkSelection("bogus" as never, defaultFlags()), TypeError);
});

test("buildInitialLinkSelection: additional consent limited to transaction/liability/investment", () => {
  const enabled = flagsWith({
    transactions: true,
    liabilities: true,
    investments: true,
    statements: true,
    assets: true,
  });
  const sel = buildInitialLinkSelection("transactions", enabled);
  assert.deepEqual(sel.products, ["transactions", "liabilities", "investments"]);
  assert.deepEqual(sel.additionalConsent, ["liabilities", "investments"]);
  // Statements and assets never co-consented here.
  assert.ok(!sel.additionalConsent.includes("statements"));
  assert.ok(!sel.additionalConsent.includes("assets"));
  assert.equal(sel.carriesDates, false);
  assert.equal(sel.requiresSeparateConsent, false);

  // Different primary: the primary is dropped from additional consent.
  const sel2 = buildInitialLinkSelection("liabilities", enabled);
  assert.deepEqual(sel2.products, ["liabilities", "transactions", "investments"]);
  assert.deepEqual(sel2.additionalConsent, ["transactions", "investments"]);
});

test("buildInitialLinkSelection: statements primary carries dates and needs separate consent", () => {
  const enabled = flagsWith({ statements: true });
  const sel = buildInitialLinkSelection("statements", enabled);
  assert.equal(sel.primary, "statements");
  assert.deepEqual(sel.products, ["statements"]);
  assert.deepEqual(sel.additionalConsent, []);
  assert.equal(sel.carriesDates, true);
  assert.equal(sel.requiresSeparateConsent, true);
});

test("effectiveFlags never enables a dependent without its dependency (single source of truth)", () => {
  // Even if the global and item both want investments_refresh, without
  // investments effective it stays off.
  const global = flagsWith({ investments_refresh: true });
  const item = flagsWith({ investments_refresh: true });
  const eff = effectiveFlags(global, item);
  assert.equal(eff.investments_refresh, false);

  const global2 = flagsWith({ investments: true, investments_refresh: true });
  const item2 = flagsWith({ investments: true, investments_refresh: true });
  const eff2 = effectiveFlags(global2, item2);
  assert.equal(eff2.investments_refresh, true);
});
