/**
 * Static catalog of the nine Plaid product capabilities this app can exercise.
 *
 * This is a pure data module: no DB access, no config import, no SDK import. It
 * only names and describes the products so policy and store layers can reason
 * about them without guessing. Everything here is stable and intentional — the
 * nine capabilities are a fixed, ordered set that downstream code should never
 * have to extend on its own.
 *
 * Capability kinds (descriptive only):
 *  - "core"     may serve as the Link primary product (an anchor the item is
 *               built around). Note: `assets` is a valid primary but its data
 *               shape is a report, so its kind is "report".
 *  - "read"     a read-only data product that rides along with the item.
 *  - "addon"    an additional data view that depends on another product.
 *  - "action"   an explicit paid refresh/flush action, not a passive stream.
 *  - "report"   produces report artifacts (asset reports).
 */

export const PRODUCT_IDS = [
  "transactions",
  "liabilities",
  "balance",
  "recurring_transactions",
  "investments",
  "statements",
  "transactions_refresh",
  "investments_refresh",
  "assets",
] as const;

export type ProductId = (typeof PRODUCT_IDS)[number];

/** Descriptive category for a capability; not a primary-capability gate. */
export type ProductKind = "core" | "read" | "addon" | "action" | "report";

/** Relative rollout/prominence guidance, highest to lowest. */
export type ProductPriority = "essential" | "very_high" | "high" | "medium" | "low";

/** A set of on/off switches for every capability, in stable order. */
export type ProductFlags = Record<ProductId, boolean>;

/**
 * Products that may be chosen as an item's Link primary. `balance` is
 * deliberately excluded: a balance snapshot is not a primary anchor. The
 * remaining five may be a standalone primary.
 */
export type CoreProduct =
  | "transactions"
  | "liabilities"
  | "investments"
  | "statements"
  | "assets";

export const CORE_PRODUCTS: readonly CoreProduct[] = [
  "transactions",
  "liabilities",
  "investments",
  "statements",
  "assets",
];

/** Ordered subset of CORE_PRODUCTS that may be co-consented during a single
 *  initial Link flow alongside a different primary. `statements`/`assets` are
 *  excluded because they need a separate consent flow. */
export const LINK_ADDITIONAL_CONSENT_CORES: readonly CoreProduct[] = [
  "transactions",
  "liabilities",
  "investments",
];

export type ProductCatalogEntry = {
  id: ProductId;
  label: string;
  kind: ProductKind;
  /** Other products that must be effective before this one can be effective. */
  dependencies: readonly ProductId[];
  /** Human-facing note about potential extra Plaid cost, if any. */
  costWarning: string | undefined;
  priority: ProductPriority;
};

export const PRODUCT_CATALOG: Record<ProductId, ProductCatalogEntry> = {
  transactions: {
    id: "transactions",
    label: "Transactions",
    kind: "core",
    dependencies: [],
    costWarning: undefined,
    priority: "essential",
  },
  liabilities: {
    id: "liabilities",
    label: "Liabilities",
    kind: "core",
    dependencies: [],
    costWarning: "May incur per-item Plaid usage cost.",
    priority: "very_high",
  },
  balance: {
    id: "balance",
    label: "Balances",
    kind: "read",
    dependencies: [],
    costWarning: "Balances are fetched per call and may add usage cost.",
    priority: "high",
  },
  recurring_transactions: {
    id: "recurring_transactions",
    label: "Recurring Transactions",
    kind: "addon",
    dependencies: ["transactions"],
    costWarning: "May incur additional Plaid usage cost.",
    priority: "high",
  },
  investments: {
    id: "investments",
    label: "Investments",
    kind: "core",
    dependencies: [],
    costWarning: "May incur additional Plaid usage cost.",
    priority: "medium",
  },
  statements: {
    id: "statements",
    label: "Statements",
    kind: "read",
    dependencies: [],
    costWarning: "Statement retrieval may incur additional Plaid cost.",
    priority: "medium",
  },
  transactions_refresh: {
    id: "transactions_refresh",
    label: "Transactions Refresh",
    kind: "action",
    dependencies: ["transactions"],
    costWarning: "A paid refresh action; each run may incur cost.",
    priority: "medium",
  },
  investments_refresh: {
    id: "investments_refresh",
    label: "Investments Refresh",
    kind: "action",
    dependencies: ["investments"],
    costWarning: "A paid refresh action; each run may incur cost.",
    priority: "low",
  },
  assets: {
    id: "assets",
    label: "Asset Reports",
    kind: "report",
    dependencies: [],
    costWarning: "Asset report credits may incur cost.",
    priority: "low",
  },
};

/**
 * Migration mapping from legacy `PLAID_PRODUCTS` strings (and well-known
 * aliases) to a catalog `ProductId`. Unknown strings are intentionally absent
 * so they are ignored rather than silently enabling a feature. The raw legacy
 * value is never rewritten; this map is only used to recognize it.
 */
export const LEGACY_PRODUCT_MAPPING: Record<string, ProductId> = {
  // Core names.
  transactions: "transactions",
  liabilities: "liabilities",
  balance: "balance",
  recurring_transactions: "recurring_transactions",
  investments: "investments",
  statements: "statements",
  transactions_refresh: "transactions_refresh",
  investments_refresh: "investments_refresh",
  assets: "assets",
  // Known aliases.
  recurring: "recurring_transactions",
  recurrent_transactions: "recurring_transactions",
  investment: "investments",
  statement: "statements",
  transactionsRefresh: "transactions_refresh",
  trans_refresh: "transactions_refresh",
  investmentsRefresh: "investments_refresh",
  inv_refresh: "investments_refresh",
  asset_reports: "assets",
  asset_report: "assets",
};

export function isProductId(value: unknown): value is ProductId {
  return typeof value === "string" && (PRODUCT_IDS as readonly string[]).includes(value);
}

export function isCoreProduct(value: unknown): value is CoreProduct {
  return typeof value === "string" && (CORE_PRODUCTS as readonly string[]).includes(value);
}

/** Resolve a legacy string through the alias map; undefined when unknown. */
export function recognizeLegacyProduct(raw: string): ProductId | undefined {
  const trimmed = raw.trim();
  return legacyLookup(trimmed) ?? legacyLookup(trimmed.toLowerCase());
}

/**
 * Own-property lookup so inherited Object prototype names (`constructor`,
 * `toString`, `__proto__`, ...) are never mistaken for product ids.
 */
function legacyLookup(key: string): ProductId | undefined {
  return Object.hasOwn(LEGACY_PRODUCT_MAPPING, key)
    ? LEGACY_PRODUCT_MAPPING[key]
    : undefined;
}

export function productEntry(id: ProductId): ProductCatalogEntry {
  return PRODUCT_CATALOG[id];
}
