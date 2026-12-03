import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CORE_PRODUCTS,
  isCoreProduct,
  isProductId,
  LEGACY_PRODUCT_MAPPING,
  LINK_ADDITIONAL_CONSENT_CORES,
  PRODUCT_CATALOG,
  PRODUCT_IDS,
  recognizeLegacyProduct,
  type ProductId,
} from "./catalog.js";

test("PRODUCT_IDS is the stable, ordered nine-capability tuple", () => {
  assert.deepEqual(PRODUCT_IDS, [
    "transactions",
    "liabilities",
    "balance",
    "recurring_transactions",
    "investments",
    "statements",
    "transactions_refresh",
    "investments_refresh",
    "assets",
  ]);
});

test("every catalog entry is complete and consistent with its id", () => {
  for (const id of PRODUCT_IDS) {
    const entry = PRODUCT_CATALOG[id];
    assert.ok(entry, `expected catalog entry for ${id}`);
    assert.equal(entry.id, id);
    assert.ok(entry.label.length > 0);
    // Dependencies must reference real products and cannot be self-referential.
    for (const dep of entry.dependencies) {
      assert.ok(isProductId(dep), `${id} depends on unknown product ${String(dep)}`);
      assert.notEqual(dep, id);
    }
  }
});

test("kind assignments", () => {
  assert.equal(PRODUCT_CATALOG.transactions.kind, "core");
  assert.equal(PRODUCT_CATALOG.liabilities.kind, "core");
  assert.equal(PRODUCT_CATALOG.investments.kind, "core");
  assert.equal(PRODUCT_CATALOG.balance.kind, "read");
  assert.equal(PRODUCT_CATALOG.statements.kind, "read");
  assert.equal(PRODUCT_CATALOG.recurring_transactions.kind, "addon");
  assert.equal(PRODUCT_CATALOG.transactions_refresh.kind, "action");
  assert.equal(PRODUCT_CATALOG.investments_refresh.kind, "action");
  assert.equal(PRODUCT_CATALOG.assets.kind, "report");
});

test("priority matches the rollout guidance", () => {
  assert.equal(PRODUCT_CATALOG.transactions.priority, "essential");
  assert.equal(PRODUCT_CATALOG.liabilities.priority, "very_high");
  assert.equal(PRODUCT_CATALOG.balance.priority, "high");
  assert.equal(PRODUCT_CATALOG.recurring_transactions.priority, "high");
  assert.equal(PRODUCT_CATALOG.investments.priority, "medium");
  assert.equal(PRODUCT_CATALOG.statements.priority, "medium");
  assert.equal(PRODUCT_CATALOG.transactions_refresh.priority, "medium");
  assert.equal(PRODUCT_CATALOG.investments_refresh.priority, "low");
  assert.equal(PRODUCT_CATALOG.assets.priority, "low");
});

test("dependencies: recurring/transactions_refresh -> transactions, investments_refresh -> investments", () => {
  assert.deepEqual(PRODUCT_CATALOG.recurring_transactions.dependencies, ["transactions"]);
  assert.deepEqual(PRODUCT_CATALOG.transactions_refresh.dependencies, ["transactions"]);
  assert.deepEqual(PRODUCT_CATALOG.investments_refresh.dependencies, ["investments"]);
  assert.deepEqual(PRODUCT_CATALOG.transactions.dependencies, []);
  assert.deepEqual(PRODUCT_CATALOG.investments.dependencies, []);
});

test("CoreProduct set excludes balance and matches the standalone primaries", () => {
  assert.deepEqual(CORE_PRODUCTS, [
    "transactions",
    "liabilities",
    "investments",
    "statements",
    "assets",
  ]);
  assert.equal(CORE_PRODUCTS.includes("balance" as ProductId), false);
});

test("co-consent cores are limited to transactions/liabilities/investments", () => {
  assert.deepEqual(LINK_ADDITIONAL_CONSENT_CORES, [
    "transactions",
    "liabilities",
    "investments",
  ]);
});

test("isProductId and isCoreProduct guards", () => {
  assert.equal(isProductId("transactions"), true);
  assert.equal(isProductId("bogus"), false);
  assert.equal(isProductId(42), false);
  assert.equal(isCoreProduct("transactions"), true);
  assert.equal(isCoreProduct("balance"), false);
  assert.equal(isCoreProduct("assets"), true);
  assert.equal(isCoreProduct(42), false);
});

test("legacy mapping recognizes core names and known aliases, ignores unknown", () => {
  assert.equal(recognizeLegacyProduct("transactions"), "transactions");
  assert.equal(recognizeLegacyProduct(" recurring_transactions "), "recurring_transactions");
  assert.equal(recognizeLegacyProduct("transactionsRefresh"), "transactions_refresh");
  assert.equal(recognizeLegacyProduct("inv_refresh"), "investments_refresh");
  assert.equal(recognizeLegacyProduct("asset_reports"), "assets");
  assert.equal(recognizeLegacyProduct("not-a-product"), undefined);
  // Object prototype names are NOT recognized as products.
  assert.equal(recognizeLegacyProduct("constructor"), undefined);
  assert.equal(recognizeLegacyProduct("toString"), undefined);
  assert.equal(recognizeLegacyProduct("__proto__"), undefined);

  // Every mapping key must resolve to a real product id.
  for (const [legacy, id] of Object.entries(LEGACY_PRODUCT_MAPPING)) {
    assert.ok(isProductId(id), `mapping ${legacy} -> ${id}`);
    assert.equal(recognizeLegacyProduct(legacy), id);
  }
});
