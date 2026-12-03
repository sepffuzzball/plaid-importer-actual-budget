/**
 * Persistence layer for product policy and capability state.
 *
 * The global gate lives in the existing `settings` table under a new key, item
 * policy rows are per-item, and the three capability flows (link flows, asset
 * reports, action attempts) each have their own table. All time values are
 * milliseconds (Date.now()). No live Plaid calls happen here.
 *
 * Ownership is enforced at the store boundary: every item-bound read/write
 * validates item existence and owner INSIDE a transaction (never caller-only),
 * so a cross-owner or removed record is never surfaced or mutated.
 */

import crypto from "node:crypto";

import { config } from "../config.js";
import { encrypt, decrypt } from "../crypto/tokens.js";
import { db } from "../db/client.js";
import { settings, type PlaidItemRow } from "../db/queries.js";
import { isCoreProduct, type CoreProduct, type ProductFlags } from "./catalog.js";
import {
  effectiveFlags,
  emptyFlags,
  isValidFlags,
  parseFlags,
  recognizedFlagsFromLegacy,
} from "./policy.js";

const now = () => Date.now();
type Conn = ReturnType<typeof db>;

/** Settings-table key holding the serialized global ProductFlags. */
export const PLAID_PRODUCTS_SETTINGS_KEY = "plaid_products";

/** Default lifetime of an unclaimed link flow. */
export const LINK_FLOW_EXPIRY_MS = 15 * 60 * 1000;

/** A running action older than this is treated as expired and needs an ack. */
export const ACTION_RUNNING_EXPIRY_MS = 120_000;

/**
 * Flip any expired `running` attempt (started_at + ACTION_RUNNING_EXPIRY_MS <=
 * now, strict boundary) to `unconfirmed` and stamp finished_at, so it becomes
 * acknowledgeable before any policy/history read. Optional owner filter. Never
 * touches `requested` (accepted provider history) - only stale `running`
 * leases expire.
 */
function reconcileExpiredAttempts(ownerUserId?: number): void {
  const ts = now();
  const args: unknown[] = [ts, ts - ACTION_RUNNING_EXPIRY_MS];
  let sql =
    "UPDATE product_action_attempts SET state = 'unconfirmed', finished_at = ? WHERE state = 'running' AND started_at <= ?";
  if (ownerUserId !== undefined) {
    sql += " AND owner_user_id = ?";
    args.push(ownerUserId);
  }
  db().prepare(sql).run(...args);
}

// ── Ownership / eligibility helpers ──────────────────────────────────────

/** Item row owned by `ownerUserId`, regardless of status. */
function ownedItem(conn: Conn, itemId: string, ownerUserId: number): PlaidItemRow | undefined {
  return conn
    .prepare<[string, number], PlaidItemRow>(
      "SELECT * FROM plaid_items WHERE id = ? AND owner_user_id = ?",
    )
    .get(itemId, ownerUserId);
}

function requireOwnedItem(conn: Conn, itemId: string, ownerUserId: number): void {
  if (ownedItem(conn, itemId, ownerUserId) === undefined) {
    throw new Error(`item ${itemId} does not exist or is not owned by ${ownerUserId}`);
  }
}

/** Reject removed, missing, or cross-owner items (reauth `requires_relink` is fine). */
function requireEditableItem(conn: Conn, itemId: string, ownerUserId: number): void {
  const item = ownedItem(conn, itemId, ownerUserId);
  if (item === undefined) {
    throw new Error(`item ${itemId} does not exist or is not owned by ${ownerUserId}`);
  }
  if (item.status === "removed") {
    throw new Error(`item ${itemId} is removed`);
  }
}

// ── Global product gate ──────────────────────────────────────────────────

/**
 * Global/default product flags.
 *
 * Fail-closed semantics:
 *  - ABSENT settings row -> fall back to the recognized legacy `PLAID_PRODUCTS`
 *    strings (default `transactions` only). This is the ONLY legacy fallback.
 *  - PRESENT but malformed/invalid -> emptyFlags (everything off), never the
 *    legacy string, so a corrupt override cannot silently enable a feature.
 */
export const productSettings = {
  getGlobal(): ProductFlags {
    const raw = settings.get(PLAID_PRODUCTS_SETTINGS_KEY);
    if (raw === undefined) return recognizedFlagsFromLegacy(config.products);
    return parseFlags(raw) ?? emptyFlags();
  },

  /** Persist the global gate. Only an explicit admin action calls this. */
  setGlobal(flags: ProductFlags): void {
    if (!isValidFlags(flags)) throw new TypeError("invalid global product flags");
    settings.set(PLAID_PRODUCTS_SETTINGS_KEY, JSON.stringify(flags));
  },
};

// ── Item product policy ──────────────────────────────────────────────────

type ItemPolicyRow = {
  item_id: string;
  primary_product: string | null;
  enabled_json: string;
  created_at: number;
  updated_at: number;
};

export type ItemProductPolicy = {
  primaryProduct: CoreProduct | null;
  enabled: ProductFlags;
};

function validatePrimary(primary: CoreProduct | null): void {
  if (primary !== null && !isCoreProduct(primary)) {
    throw new TypeError(`invalid primary product: ${String(primary)}`);
  }
}

export const itemProductPolicies = {
  /**
   * Fail-closed read: a missing row OR a malformed enabled_json yields
   * `primaryProduct: null` and `enabled: emptyFlags()`. The migration 0014
   * backfills existing Items with the legacy default; new Items are
   * initialized explicitly by the integration flow (no production fallback
   * here), so a freshly-created Item never silently gains Transactions.
   */
  get(itemId: string): ItemProductPolicy {
    const row = db()
      .prepare<[string], ItemPolicyRow>(
        "SELECT * FROM item_product_policies WHERE item_id = ?",
      )
      .get(itemId);
    if (row === undefined) return { primaryProduct: null, enabled: emptyFlags() };
    return {
      primaryProduct:
        row.primary_product !== null && isCoreProduct(row.primary_product)
          ? row.primary_product
          : null,
      enabled: parseFlags(row.enabled_json) ?? emptyFlags(),
    };
  },

  /** Validate item ownership inside the transaction, then upsert. */
  set(
    itemId: string,
    policy: { primaryProduct: CoreProduct | null; enabled: ProductFlags; ownerUserId: number },
  ): void {
    validatePrimary(policy.primaryProduct);
    if (!isValidFlags(policy.enabled)) throw new TypeError("invalid item product flags");
    const conn = db();
    const tx = conn.transaction(() => {
      requireEditableItem(conn, itemId, policy.ownerUserId);
      const ts = now();
      conn
        .prepare(
          `INSERT INTO item_product_policies
             (item_id, primary_product, enabled_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(item_id) DO UPDATE SET
             primary_product = excluded.primary_product,
             enabled_json = excluded.enabled_json,
             updated_at = excluded.updated_at`,
        )
        .run(itemId, policy.primaryProduct, JSON.stringify(policy.enabled), ts, ts);
    });
    tx.immediate();
  },

  /**
   * Initialize a NEW item's policy from the chosen primary and flags. On
   * re-auth the item already has a policy row, so this is a no-op and preserves
   * the existing selection (DO NOTHING). An Investments-only item therefore
   * never inherits Transactions. Validates item ownership inside the txn.
   */
  initializeNew(
    itemId: string,
    primary: CoreProduct,
    enabled: ProductFlags,
    ownerUserId: number,
  ): void {
    validatePrimary(primary);
    if (!isValidFlags(enabled)) throw new TypeError("invalid item product flags");
    const conn = db();
    const tx = conn.transaction(() => {
      requireEditableItem(conn, itemId, ownerUserId);
      const ts = now();
      conn
        .prepare(
          `INSERT INTO item_product_policies
             (item_id, primary_product, enabled_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(item_id) DO NOTHING`,
        )
        .run(itemId, primary, JSON.stringify(enabled), ts, ts);
    });
    tx.immediate();
  },

  /** Local desired state ANDed with the global gate, then dependencies applied. */
  effectiveProducts(itemId: string): ProductFlags {
    const item = itemProductPolicies.get(itemId);
    return effectiveFlags(productSettings.getGlobal(), item.enabled);
  },

  transactionsEnabled(itemId: string): boolean {
    return itemProductPolicies.effectiveProducts(itemId).transactions;
  },
};

// ── Product link flows ───────────────────────────────────────────────────

export type LinkFlowKind = "new" | "reauth" | "account_selection" | "consent";
export type LinkFlowState = "pending" | "completing" | "completed" | "failed";

export type ProductLinkFlow = {
  id: string;
  ownerUserId: number;
  kind: LinkFlowKind;
  itemId: string | null;
  targetProduct: string | null;
  primaryProduct: string | null;
  enabledJson: string | null;
  state: LinkFlowState;
  createdAt: number;
  expiresAt: number;
};

type LinkFlowRow = {
  id: string;
  owner_user_id: number;
  kind: LinkFlowKind;
  item_id: string | null;
  target_product: string | null;
  primary_product: string | null;
  enabled_json: string | null;
  state: LinkFlowState;
  created_at: number;
  expires_at: number;
};

function toFlow(row: LinkFlowRow): ProductLinkFlow {
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    kind: row.kind,
    itemId: row.item_id,
    targetProduct: row.target_product,
    primaryProduct: row.primary_product,
    enabledJson: row.enabled_json,
    state: row.state,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

export type LinkFlowClaimResult =
  | { ok: true; flow: ProductLinkFlow }
  | {
      ok: false;
      code: "not_found" | "expired" | "already_claimed";
      expiresAt?: number;
      state?: LinkFlowState;
    };

export const productLinkFlows = {
  /**
   * Create a link-intent flow. `new` carries no itemId; every other kind must
   * reference an existing, owned, non-removed item (reauth `requires_relink`
   * is allowed). Validated inside the txn; throws on invalid item.
   */
  create(args: {
    ownerUserId: number;
    kind: LinkFlowKind;
    itemId?: string | null;
    targetProduct?: string | null;
    primaryProduct?: string | null;
    enabledFlags?: ProductFlags | null;
  }): ProductLinkFlow {
    const itemId = args.kind === "new" ? null : (args.itemId ?? null);
    const id = crypto.randomUUID();
    const ts = now();
    const enabledJson = args.enabledFlags == null ? null : JSON.stringify(args.enabledFlags);
    const targetProduct = args.targetProduct ?? null;
    const primaryProduct = args.primaryProduct ?? null;
    const expiresAt = ts + LINK_FLOW_EXPIRY_MS;

    const conn = db();
    const tx = conn.transaction(() => {
      if (itemId !== null) requireEditableItem(conn, itemId, args.ownerUserId);
      conn
        .prepare(
          `INSERT INTO product_link_flows
             (id, owner_user_id, kind, item_id, target_product, primary_product, enabled_json, state, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .run(id, args.ownerUserId, args.kind, itemId, targetProduct, primaryProduct, enabledJson, ts, expiresAt);
    });
    tx.immediate();

    return {
      id,
      ownerUserId: args.ownerUserId,
      kind: args.kind,
      itemId,
      targetProduct,
      primaryProduct,
      enabledJson,
      state: "pending",
      createdAt: ts,
      expiresAt,
    };
  },

  /** Never returns another user's flow. */
  getOwned(id: string, ownerUserId: number): ProductLinkFlow | undefined {
    const row = db()
      .prepare<[string, number], LinkFlowRow>(
        "SELECT * FROM product_link_flows WHERE id = ? AND owner_user_id = ?",
      )
      .get(id, ownerUserId);
    return row === undefined ? undefined : toFlow(row);
  },

  /**
   * Atomically claim a flow: pending -> completing, once, and only while owned,
   * unexpired (`expires_at > now`, strict) and still pending. Uses an IMMEDIATE
   * transaction (write-first) so a concurrent claim cannot interleave a read
   * with a write and both win. Returns typed codes, never an uncaught busy.
   */
  claim(id: string, ownerUserId: number): LinkFlowClaimResult {
    const conn = db();
    const tx = conn.transaction((): LinkFlowClaimResult => {
      const flow = productLinkFlows.getOwned(id, ownerUserId);
      if (flow === undefined) return { ok: false, code: "not_found" };
      if (flow.expiresAt <= now()) {
        return { ok: false, code: "expired", expiresAt: flow.expiresAt };
      }
      if (flow.state !== "pending") {
        return { ok: false, code: "already_claimed", state: flow.state };
      }
      const info = conn
        .prepare(
          `UPDATE product_link_flows SET state = 'completing'
            WHERE id = ? AND owner_user_id = ? AND state = 'pending' AND expires_at > ?`,
        )
        .run(id, ownerUserId, now());
      if (info.changes === 0) {
        return { ok: false, code: "already_claimed", state: "completing" };
      }
      return { ok: true, flow: productLinkFlows.getOwned(id, ownerUserId)! };
    });
    return tx.immediate();
  },

  /** Complete only a claimed (completing) flow. Replay is a no-op. */
  complete(id: string, ownerUserId: number): boolean {
    const info = db()
      .prepare(
        "UPDATE product_link_flows SET state = 'completed' WHERE id = ? AND owner_user_id = ? AND state = 'completing'",
      )
      .run(id, ownerUserId);
    return info.changes > 0;
  },

  fail(id: string, ownerUserId: number): boolean {
    const info = db()
      .prepare(
        "UPDATE product_link_flows SET state = 'failed' WHERE id = ? AND owner_user_id = ? AND state IN ('pending','completing')",
      )
      .run(id, ownerUserId);
    return info.changes > 0;
  },
};

// ── Asset reports ────────────────────────────────────────────────────────

export type AssetReportState = "requested" | "ready" | "failed" | "unconfirmed";

type AssetReportRow = {
  id: string;
  owner_user_id: number;
  item_id: string;
  report_id: string;
  token_enc: string;
  parent_id: string | null;
  state: AssetReportState;
  created_at: number;
  updated_at: number;
};

/** Public DTO: never contains the (encrypted) provider token. */
export type AssetReportDto = {
  id: string;
  ownerUserId: number;
  itemId: string;
  reportId: string;
  parentId: string | null;
  state: AssetReportState;
  createdAt: number;
  updatedAt: number;
};

function toReportDto(row: AssetReportRow): AssetReportDto {
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    itemId: row.item_id,
    reportId: row.report_id,
    parentId: row.parent_id,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export const assetReports = {
  /**
   * Encrypt the provider token before it is stored. Validates the item exists,
   * is owned and non-removed, and that `parentId` (when present) belongs to the
   * same owner and item. Reports are never cascade-deleted with an item, so a
   * removed item's reports/tokens survive until an explicit provider cleanup.
   */
  insert(args: {
    ownerUserId: number;
    itemId: string;
    reportId: string;
    token: string;
    parentId?: string | null;
    state?: AssetReportState;
  }): AssetReportDto {
    const id = crypto.randomUUID();
    const ts = now();
    const tokenEnc = encrypt(args.token);
    const parentId = args.parentId ?? null;
    const state = args.state ?? "requested";
    const conn = db();
    const tx = conn.transaction(() => {
      requireEditableItem(conn, args.itemId, args.ownerUserId);
      if (parentId !== null) {
        const parent = conn
          .prepare<[string, number, string], { id: string }>(
            "SELECT id FROM asset_reports WHERE id = ? AND owner_user_id = ? AND item_id = ?",
          )
          .get(parentId, args.ownerUserId, args.itemId);
        if (parent === undefined) {
          throw new Error(`parent report ${parentId} is not owned or is for a different item`);
        }
      }
      conn
        .prepare(
          `INSERT INTO asset_reports
             (id, owner_user_id, item_id, report_id, token_enc, parent_id, state, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, args.ownerUserId, args.itemId, args.reportId, tokenEnc, parentId, state, ts, ts);
    });
    tx.immediate();

    return {
      id,
      ownerUserId: args.ownerUserId,
      itemId: args.itemId,
      reportId: args.reportId,
      parentId,
      state,
      createdAt: ts,
      updatedAt: ts,
    };
  },

  /** Public DTO without the token; never returns another user's report. */
  getOwned(id: string, ownerUserId: number): AssetReportDto | undefined {
    const row = db()
      .prepare<[string, number], AssetReportRow>(
        "SELECT * FROM asset_reports WHERE id = ? AND owner_user_id = ?",
      )
      .get(id, ownerUserId);
    return row === undefined ? undefined : toReportDto(row);
  },

  listByOwnedItem(ownerUserId: number, itemId: string): AssetReportDto[] {
    const rows = db()
      .prepare<[number, string], AssetReportRow>(
        "SELECT * FROM asset_reports WHERE owner_user_id = ? AND item_id = ? ORDER BY created_at ASC",
      )
      .all(ownerUserId, itemId);
    return rows.map(toReportDto);
  },

  updateState(id: string, ownerUserId: number, state: AssetReportState): boolean {
    const info = db()
      .prepare(
        "UPDATE asset_reports SET state = ?, updated_at = ? WHERE id = ? AND owner_user_id = ?",
      )
      .run(state, now(), id, ownerUserId);
    return info.changes > 0;
  },

  delete(id: string, ownerUserId: number): boolean {
    const info = db()
      .prepare("DELETE FROM asset_reports WHERE id = ? AND owner_user_id = ?")
      .run(id, ownerUserId);
    return info.changes > 0;
  },

  /** Decrypt the stored provider token for a report this caller owns. */
  getToken(id: string, ownerUserId: number): string | undefined {
    const row = db()
      .prepare<[string, number], { token_enc: string }>(
        "SELECT token_enc FROM asset_reports WHERE id = ? AND owner_user_id = ?",
      )
      .get(id, ownerUserId);
    return row === undefined ? undefined : decrypt(row.token_enc);
  },
};

// ── Product actions ──────────────────────────────────────────────────────

/** Canonical action names consumed by the action ledger. */
export const PRODUCT_ACTIONS = [
  "transactions_sync",
  "transactions_preview",
  "liabilities_get",
  "balance_get",
  "recurring_get",
  "investments_holdings_get",
  "investments_transactions_get",
  "transactions_refresh",
  "investments_refresh",
  "statements_list",
  "statements_refresh",
  "statements_download",
  "assets_create",
  "assets_check",
  "assets_download",
  "assets_refresh",
  "assets_remove",
  "consent_check",
] as const;

export type ProductAction = (typeof PRODUCT_ACTIONS)[number];

export function isProductAction(value: unknown): value is ProductAction {
  return typeof value === "string" && (PRODUCT_ACTIONS as readonly string[]).includes(value);
}

/** Cleanup/removal actions bypass the uncertain (unconfirmed) barrier. */
const CLEANUP_ACTIONS: ReadonlySet<string> = new Set(["assets_remove"]);

export type ActionState = "running" | "requested" | "ready" | "failed" | "unconfirmed";

export type ActionAttempt = {
  id: string;
  ownerUserId: number;
  itemId: string;
  action: ProductAction;
  state: ActionState;
  requestId: string | null;
  startedAt: number;
  finishedAt: number | null;
};

type ActionAttemptRow = {
  id: string;
  owner_user_id: number;
  item_id: string;
  action: ProductAction;
  state: ActionState;
  request_id: string | null;
  started_at: number;
  finished_at: number | null;
};

function toAttempt(row: ActionAttemptRow): ActionAttempt {
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    itemId: row.item_id,
    action: row.action,
    state: row.state,
    requestId: row.request_id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

type RateRule = {
  minIntervalMs: number;
  hourly?: number;
  daily?: number;
};

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * Conservative, persisted rate limits keyed EXACTLY by canonical action name.
 * There is no fallback bucket: a name not present here is invalid and rejected.
 * Unknown runtime names surface as `invalid_action`, never silently matching.
 */
const PRODUCT_ACTION_RATE: Record<ProductAction, RateRule> = {
  transactions_sync: { minIntervalMs: 5_000 },
  // Read-only date-ranged /transactions/get diagnostic under the Transactions
  // flag; shares the serialized item/action lock, never resets cursor/imports.
  transactions_preview: { minIntervalMs: 5_000 },
  liabilities_get: { minIntervalMs: 5_000 },
  balance_get: { minIntervalMs: 60_000, hourly: 30 },
  recurring_get: { minIntervalMs: 5_000 },
  investments_holdings_get: { minIntervalMs: 5_000 },
  investments_transactions_get: { minIntervalMs: 5_000 },
  transactions_refresh: { minIntervalMs: 60_000, hourly: 120 },
  investments_refresh: { minIntervalMs: 60_000, hourly: 10, daily: 20 },
  statements_list: { minIntervalMs: 5_000 },
  statements_refresh: { minIntervalMs: 60_000 },
  statements_download: { minIntervalMs: 5_000 },
  assets_create: { minIntervalMs: 60_000 },
  assets_check: { minIntervalMs: 5_000 },
  assets_download: { minIntervalMs: 5_000 },
  assets_refresh: { minIntervalMs: 60_000 },
  assets_remove: { minIntervalMs: 5_000 },
  consent_check: { minIntervalMs: 5_000 },
};

function rateRuleFor(action: ProductAction): RateRule {
  const rule = PRODUCT_ACTION_RATE[action];
  if (rule === undefined) throw new Error(`no rate rule for action ${action}`);
  return rule;
}

function ageOutRetryAfter(rows: ActionAttemptRow[], windowMs: number, ts: number): number {
  let oldest = ts;
  for (const r of rows) if (r.started_at < oldest) oldest = r.started_at;
  return Math.max(1, Math.ceil((oldest + windowMs - ts) / 1000));
}

function checkRateLimit(
  conn: Conn,
  itemId: string,
  action: ProductAction,
  rule: RateRule,
  ts: number,
): { limited: boolean; retryAfter: number } {
  const window = Math.max(
    rule.minIntervalMs,
    rule.hourly !== undefined ? HOUR_MS : 0,
    rule.daily !== undefined ? DAY_MS : 0,
  );
  const rows = conn
    .prepare<[string, string, number], ActionAttemptRow>(
      `SELECT * FROM product_action_attempts
        WHERE item_id = ? AND action = ? AND started_at >= ?`,
    )
    .all(itemId, action, ts - window);
  if (rows.length === 0) return { limited: false, retryAfter: 0 };

  if (rule.minIntervalMs > 0) {
    let latest = 0;
    for (const r of rows) if (r.started_at > latest) latest = r.started_at;
    if (ts - latest < rule.minIntervalMs) {
      return { limited: true, retryAfter: Math.ceil((rule.minIntervalMs - (ts - latest)) / 1000) };
    }
  }

  if (rule.hourly !== undefined) {
    const hourRows = rows.filter((r) => r.started_at >= ts - HOUR_MS);
    if (hourRows.length >= rule.hourly) {
      return { limited: true, retryAfter: ageOutRetryAfter(hourRows, HOUR_MS, ts) };
    }
  }
  if (rule.daily !== undefined) {
    const dayRows = rows.filter((r) => r.started_at >= ts - DAY_MS);
    if (dayRows.length >= rule.daily) {
      return { limited: true, retryAfter: ageOutRetryAfter(dayRows, DAY_MS, ts) };
    }
  }
  return { limited: false, retryAfter: 0 };
}

export type ReserveActionResult =
  | { ok: true; retryAfter: 0; attempt: ActionAttempt }
  | {
      ok: false;
      code: "busy" | "rate_limited" | "unconfirmed_action" | "invalid_action";
      retryAfter: number;
      attempt?: ActionAttempt;
    };

export const productActionAttempts = {
  /**
   * Atomically reserve an action slot for an item.
   *
   * A single per-item running lock exists across ALL actions for an owned item:
   * while one attempt is `running`, every other action on that item reports
   * busy. Every call also re-checks ALL persisted `unconfirmed` attempts for
   * the item before a new paid call, not just on lease expiry. Only a `running`
   * attempt expires (120s -> unconfirmed, strict boundary), so it becomes
   * uncertain and blocks the item until an exact owner ack. A `requested`
   * attempt is accepted provider history, NOT a lease: it does not hold the
   * per-item lock, does not expire, and reserving a new action after the
   * cooldown with an explicit new confirmation is allowed (no auto-refresh).
   * Cleanup actions (assets_remove) may pass the uncertain barrier. Returns
   * typed errors, never throws a raw DB exception; invalid action names yield
   * `invalid_action`.
   */
  reserveAction(args: {
    itemId: string;
    action: ProductAction;
    ownerUserId: number;
  }): ReserveActionResult {
    if (!isProductAction(args.action)) {
      return { ok: false, code: "invalid_action", retryAfter: 0 };
    }
    const conn = db();
    const rule = rateRuleFor(args.action);
    const ts = now();
    const tx = conn.transaction((): ReserveActionResult => {
      // Any status is allowed here so cleanup/removal can still run for an
      // item that is being torn down; ownership must still hold.
      requireOwnedItem(conn, args.itemId, args.ownerUserId);

      // Expire stale running leases first (strict boundary), so an expired
      // attempt is already `unconfirmed` and acknowledgeable before we check
      // the barrier. `requested` records are left untouched.
      reconcileExpiredAttempts(args.ownerUserId);

      // 1. Uncertain barrier: any unconfirmed attempt on this item blocks a new
      //    paid call (regardless of which action is uncertain) until an exact
      //    owner ack. Cleanup actions may bypass the barrier.
      if (!CLEANUP_ACTIONS.has(args.action)) {
        const unconfirmed = conn
          .prepare<[string, number], ActionAttemptRow>(
            `SELECT * FROM product_action_attempts
              WHERE item_id = ? AND owner_user_id = ? AND state = 'unconfirmed'
              ORDER BY started_at DESC LIMIT 1`,
          )
          .get(args.itemId, args.ownerUserId);
        if (unconfirmed !== undefined) {
          return { ok: false, code: "unconfirmed_action", retryAfter: 0, attempt: toAttempt(unconfirmed) };
        }
      }

      // 2. In-flight attempt for this item/owner (ANY action): the per-item
      //    running lock serializes all actions on one item, not just the same
      //    action.
      const active = conn
        .prepare<[string, number], ActionAttemptRow>(
          `SELECT * FROM product_action_attempts
            WHERE item_id = ? AND owner_user_id = ? AND state = 'running'
            ORDER BY started_at DESC LIMIT 1`,
        )
        .get(args.itemId, args.ownerUserId);
      if (active !== undefined) {
        // Expired running lease -> unconfirmed (strict boundary: exactly at the
        // expiry bound is expired).
        if (active.started_at + ACTION_RUNNING_EXPIRY_MS <= ts) {
          conn
            .prepare(
              "UPDATE product_action_attempts SET state = 'unconfirmed', finished_at = ? WHERE id = ?",
            )
            .run(ts, active.id);
          return {
            ok: false,
            code: "unconfirmed_action",
            retryAfter: 0,
            attempt: { ...toAttempt(active), state: "unconfirmed", finishedAt: ts },
          };
        }
        return { ok: false, code: "busy", retryAfter: 0, attempt: toAttempt(active) };
      }

      // 3. Conservative persisted rate check (failed attempts count too).
      const rate = checkRateLimit(conn, args.itemId, args.action, rule, ts);
      if (rate.limited) {
        return { ok: false, code: "rate_limited", retryAfter: rate.retryAfter };
      }

      // 4. Reserve a new running attempt.
      const id = crypto.randomUUID();
      conn
        .prepare(
          `INSERT INTO product_action_attempts
             (id, owner_user_id, item_id, action, state, request_id, started_at, finished_at)
           VALUES (?, ?, ?, ?, 'running', NULL, ?, NULL)`,
        )
        .run(id, args.ownerUserId, args.itemId, args.action, ts);
      return {
        ok: true,
        retryAfter: 0,
        attempt: {
          id,
          ownerUserId: args.ownerUserId,
          itemId: args.itemId,
          action: args.action,
          state: "running",
          requestId: null,
          startedAt: ts,
          finishedAt: null,
        },
      };
    });
    return tx.immediate();
  },

  /** Never returns another user's attempt. */
  get(id: string, ownerUserId: number): ActionAttempt | undefined {
    reconcileExpiredAttempts(ownerUserId);
    const row = db()
      .prepare<[string, number], ActionAttemptRow>(
        "SELECT * FROM product_action_attempts WHERE id = ? AND owner_user_id = ?",
      )
      .get(id, ownerUserId);
    return row === undefined ? undefined : toAttempt(row);
  },

  /** Owner-scoped: never lists another user's attempts. */
  list(itemId: string, ownerUserId: number): ActionAttempt[] {
    reconcileExpiredAttempts(ownerUserId);
    const rows = db()
      .prepare<[string, number], ActionAttemptRow>(
        "SELECT * FROM product_action_attempts WHERE item_id = ? AND owner_user_id = ? ORDER BY started_at ASC",
      )
      .all(itemId, ownerUserId);
    return rows.map(toAttempt);
  },

  /**
   * Finalize a `running` lease into a terminal state. Only a running attempt is
   * mutated (`WHERE id = ? AND owner_user_id = ? AND state = 'running'`), so a
   * late finalizer cannot overwrite an `unconfirmed`/`failed`/`ready`/`requested`
   * state. `running` is created only by reserveAction, so setState to `running`
   * is a no-op (cannot acquire/reacquire a lease). Returns whether a row changed.
   */
  setState(
    id: string,
    ownerUserId: number,
    state: ActionState,
    opts?: { finishedAt?: number; requestId?: string | null },
  ): boolean {
    reconcileExpiredAttempts(ownerUserId);

    if (state === "running") return false;

    const sets = ["state = ?"];
    const args: unknown[] = [state];
    if (opts?.finishedAt !== undefined) {
      sets.push("finished_at = ?");
      args.push(opts.finishedAt);
    } else {
      sets.push("finished_at = ?");
      args.push(now());
    }
    if (opts?.requestId !== undefined) {
      sets.push("request_id = ?");
      args.push(opts.requestId);
    }
    args.push(id, ownerUserId);
    const info = db()
      .prepare(
        `UPDATE product_action_attempts SET ${sets.join(", ")} WHERE id = ? AND owner_user_id = ? AND state = 'running'`,
      )
      .run(...args);
    return info.changes > 0;
  },

  /** Ack an exact attempt (id + owner); never a broad item/action ack. */
  acknowledgeUnconfirmed(attemptId: string, ownerUserId: number): boolean {
    const info = db()
      .prepare(
        `UPDATE product_action_attempts SET state = 'failed', finished_at = ?
          WHERE id = ? AND owner_user_id = ? AND state = 'unconfirmed'`,
      )
      .run(now(), attemptId, ownerUserId);
    return info.changes > 0;
  },

  /**
   * True only when a per-item running lease exists (state = 'running').
   * `requested` and `unconfirmed` are NOT leases: a requested attempt is
   * accepted provider history, so reserving a new action after the cooldown with
   * a new explicit confirmation is allowed (no auto-refresh). Optional owner
   * filter. Used as a guard before a global product-policy edit; no data.
   */
  hasRunningActions(ownerUserId?: number): boolean {
    reconcileExpiredAttempts(ownerUserId);
    if (ownerUserId === undefined) {
      const row = db()
        .prepare<[], { c: number }>(
          "SELECT COUNT(*) AS c FROM product_action_attempts WHERE state = 'running'",
        )
        .get();
      return (row?.c ?? 0) > 0;
    }
    const row = db()
      .prepare<[number], { c: number }>(
        "SELECT COUNT(*) AS c FROM product_action_attempts WHERE owner_user_id = ? AND state = 'running'",
      )
      .get(ownerUserId);
    return (row?.c ?? 0) > 0;
  },
};
