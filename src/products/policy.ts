/**
 * Pure product-policy helpers. Nothing here touches the DB, config, or the
 * Plaid SDK — these functions only transform/validate flags and describe the
 * intended Link consent selection. Keeping them pure makes the gate logic
 * unit-testable and keeps the SDK mapping out of this layer.
 *
 * The important distinction from the start: a product "enabled" flag is LOCAL
 * DESIRED STATE. Whether Plaid actually granted consent for that product on an
 * item is a separate fact (the link-token request may have asked, and the item
 * response is the provider's answer). This layer never treats a local flag as
 * proof of provider consent.
 */

import {
  CORE_PRODUCTS,
  isCoreProduct,
  LINK_ADDITIONAL_CONSENT_CORES,
  PRODUCT_CATALOG,
  PRODUCT_IDS,
  recognizeLegacyProduct,
  type CoreProduct,
  type ProductFlags,
} from "./catalog.js";

/** A fully-off flag set (nothing enabled). */
export function emptyFlags(): ProductFlags {
  const flags = {} as ProductFlags;
  for (const id of PRODUCT_IDS) flags[id] = false;
  return flags;
}

/**
 * The legacy/fallback default: only `transactions` enabled. Used for legacy
 * items that carry no stored product preference, so they keep working exactly
 * as before and never silently gain a new feature.
 */
export function defaultFlags(): ProductFlags {
  const flags = emptyFlags();
  flags.transactions = true;
  return flags;
}

/**
 * Strict check that a value is a complete, well-formed `ProductFlags` object:
 * every capability id must be present and a boolean. Anything else is rejected
 * so a corrupt settings row or hand-edited JSON never silently enables a
 * feature or crashes the read path.
 */
export function isValidFlags(value: unknown): value is ProductFlags {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  for (const id of PRODUCT_IDS) {
    if (typeof record[id] !== "boolean") return false;
  }
  return true;
}

/** Rebuild a full flag set from a partial one, defaulting absent ids to false. */
export function normalizeFlags(partial: Partial<ProductFlags> | undefined): ProductFlags {
  const flags = emptyFlags();
  if (partial !== undefined) {
    for (const id of PRODUCT_IDS) {
      const v = partial[id];
      if (typeof v === "boolean") flags[id] = v;
    }
  }
  return flags;
}

/**
 * Parse and validate stored JSON flags. Returns undefined for a missing or
 * malformed payload, so callers can fall back to their own default rather than
 * propagating a raw parse error.
 */
export function parseFlags(json: string | undefined): ProductFlags | undefined {
  if (json === undefined || json === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  return isValidFlags(parsed) ? parsed : undefined;
}

/**
 * Dependency enforcement: a product is only effective when every product it
 * depends on is also effective. Because the dependency graph is a DAG whose
 * leaves (transactions, investments) have no dependencies, this converges
 * immediately; the loop is kept for safety against any future deeper chain.
 */
export function applyDependencies(flags: ProductFlags): ProductFlags {
  const out: ProductFlags = { ...flags };
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of PRODUCT_IDS) {
      if (!out[id]) continue;
      for (const dep of PRODUCT_CATALOG[id].dependencies) {
        if (!out[dep]) {
          out[id] = false;
          changed = true;
        }
      }
    }
  }
  return out;
}

/**
 * Dependency-aware effective flags for an item: the global gate ANDed with the
 * item's own desired flags, then dependencies enforced. This is the single
 * source of truth for "is product X actually usable on item Y" — local desired
 * state, not provider consent.
 */
export function effectiveFlags(global: ProductFlags, item: ProductFlags): ProductFlags {
  const combined = emptyFlags();
  for (const id of PRODUCT_IDS) {
    combined[id] = global[id] && item[id];
  }
  return applyDependencies(combined);
}

/**
 * Translate a legacy `PLAID_PRODUCTS` string list into a validated flag set.
 * Core names and known aliases are recognized; unknown strings are ignored
 * (never silently enabled). If nothing is recognized the fallback enables only
 * `transactions`.
 */
export function recognizedFlagsFromLegacy(legacy: readonly string[]): ProductFlags {
  const flags = emptyFlags();
  let recognized = 0;
  for (const raw of legacy) {
    const id = recognizeLegacyProduct(raw);
    if (id !== undefined) {
      flags[id] = true;
      recognized++;
    }
  }
  if (recognized === 0) flags.transactions = true;
  return flags;
}

export type InitialLinkSelection = {
  /** The validated primary the Link flow is anchored on. */
  primary: CoreProduct;
  /**
   * Core products to request consent for in an initial Link token. Always
   * includes the primary; never includes `balance`, `statements`, or `assets`
   * unless one of those is the primary itself.
   */
  products: readonly CoreProduct[];
  /**
   * Enabled co-consentable cores (transactions/liabilities/investments) that
   * differ from the primary. `statements` and `assets` are never co-consented
   * here.
   */
  additionalConsent: readonly CoreProduct[];
  /**
   * When the primary is `statements`, the downstream caller must carry its
   * date range through to the provider request.
   */
  carriesDates: boolean;
  /**
   * When the primary is `statements` (credit), consent must be granted via a
   * separate update-mode flow rather than the initial products array.
   */
  requiresSeparateConsent: boolean;
};

/**
 * Build the intended initial Link consent selection from a desired primary and
 * the local enabled flags.
 *
 * - The primary must be a valid standalone core product, otherwise a TypeError
 *   is thrown (callers surface it as validation, never as a raw DB error).
 * - Additional consent is limited to core transaction/liability/investment
 *   products that differ from the primary, and only for products that are
 *   locally enabled.
 * - Statements as primary means the caller carries dates downstream and must
 *   obtain extra credit consent through a separate update flow.
 *
 * The returned selection is desired state, not provider consent proof: it only
 * says what to ask for.
 */
export function buildInitialLinkSelection(
  primary: CoreProduct,
  enabled: ProductFlags,
): InitialLinkSelection {
  if (!isCoreProduct(primary)) {
    throw new TypeError(`invalid Link primary product: ${String(primary)}`);
  }

  const additionalConsent = LINK_ADDITIONAL_CONSENT_CORES.filter(
    (p) => p !== primary && enabled[p],
  );
  const products: CoreProduct[] = [primary, ...additionalConsent];
  const isStatements = primary === "statements";

  return {
    primary,
    products,
    additionalConsent,
    carriesDates: isStatements,
    requiresSeparateConsent: isStatements,
  };
}

/** Convenience: true if the product is a valid standalone Link primary. */
export function isLinkPrimary(product: string | undefined): product is CoreProduct {
  return product !== undefined && isCoreProduct(product);
}

/** Convenience: the set of standalone primaries, as a readonly array. */
export function linkPrimaryProducts(): readonly CoreProduct[] {
  return CORE_PRODUCTS;
}
