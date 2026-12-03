/**
 * Link flow orchestration for product-aware Plaid Link.
 *
 * A "link flow" is a persisted intent (see `store.ts`) that carries the product
 * selection the Link session was started with. This module:
 *
 *   - creates a flow for each of the four kinds (`new`, `reauth`,
 *     `account_selection`, `consent`) and builds the matching product-aware
 *     `/link/token/create` request (never a bare config-products token);
 *   - completes a flow by dispatching on its PERSISTED kind. Only `new` ever
 *     exchanges a public token; update-mode flows finish on the SAME item. The
 *     flow is claimed once (pending -> completing), and any claim failure
 *     (already completed/failed/completing, expired, wrong owner) terminates
 *     before any SDK call.
 *
 * All provider-specific pieces (the SDK call and the core->Products mapping)
 * stay behind `../plaid/link.js` so this module only reasons about product
 * policy and intent.
 */

import { db } from "../db/client.js";
import { plaidAccounts, plaidItems } from "../db/queries.js";
import { decrypt, encrypt } from "../crypto/tokens.js";
import {
  coreToProducts,
  createLinkTokenForProducts,
  exchangePublicToken,
  fetchAccounts,
  getItemHealth,
  type ProductLinkTokenArgs,
} from "../plaid/link.js";
import { isCoreProduct, type CoreProduct, type ProductFlags } from "./catalog.js";
import {
  buildInitialLinkSelection,
  defaultFlags,
  parseFlags,
} from "./policy.js";
import {
  itemProductPolicies,
  productLinkFlows,
  type LinkFlowKind,
  type ProductLinkFlow,
} from "./store.js";

type Conn = ReturnType<typeof db>;

export type LinkFlowErrorCode =
  | "flow_not_found"
  | "flow_expired"
  | "flow_already_claimed"
  | "item_conflict"
  | "item_not_found"
  | "invalid_primary"
  | "invalid_dates"
  | "public_token_required"
  | "reauth_not_ready";

export class ProductLinkFlowError extends Error {
  readonly code: LinkFlowErrorCode;
  /** The item a completed/replay flow points at, when known (for a 409 body). */
  itemId?: string | null;

  constructor(code: LinkFlowErrorCode, message: string) {
    super(message);
    this.name = "ProductLinkFlowError";
    this.code = code;
  }
}

export type CreateLinkFlowArgs = {
  ownerUserId: number;
  kind: LinkFlowKind;
  /** Required for every kind except `new`. */
  itemId?: string | null;
  /** The anchor product for a `new` flow. Defaults to `transactions`. */
  primaryProduct?: CoreProduct | null;
  /** Desired local flags for a `new` flow. Defaults to transactions-only. */
  enabledFlags?: ProductFlags | null;
  /** Statement date range, required when the anchor is `statements`. */
  startDate?: string | null;
  endDate?: string | null;
  /** Cores to newly grant consent for (`consent` kind only). */
  consentProducts?: readonly CoreProduct[];
};

export type CreateLinkFlowResult = {
  flow: ProductLinkFlow;
  link_token: string;
};

/**
 * Create a link-flow record for the given kind and produce a product-aware
 * provider token for it. Throws `ProductLinkFlowError` on invalid input; the
 * caller (route) turns typed codes into HTTP responses.
 */
export async function createLinkFlow(
  args: CreateLinkFlowArgs,
): Promise<CreateLinkFlowResult> {
  const tokenArgs = await resolveTokenArgs(args);
  const flow = productLinkFlows.create({
    ownerUserId: args.ownerUserId,
    kind: args.kind,
    itemId: args.itemId ?? null,
    targetProduct:
      args.kind === "consent"
        ? (args.consentProducts ?? []).join(",")
        : null,
    primaryProduct:
      args.kind === "consent" ? null : (args.primaryProduct ?? null),
    enabledFlags: args.kind === "consent" ? null : (args.enabledFlags ?? null),
  });

  const { link_token } = await createLinkTokenForProducts(tokenArgs);
  return { flow, link_token };
}

export type CompleteLinkFlowArgs = {
  ownerUserId: number;
  flowId: string;
  /** Only ever passed for a `new` flow; update-mode flows omit it. */
  publicToken?: string | null;
};

/**
 * Complete a link flow, dispatching on its persisted kind. Claims the flow
 * exactly once; a claim failure (completed/failed/completing/expired/wrong
 * owner) terminates before any SDK call and surfaces as a typed replay.
 */
export async function completeLinkFlow(
  args: CompleteLinkFlowArgs,
): Promise<{ itemId: string }> {
  const flow = productLinkFlows.getOwned(args.flowId, args.ownerUserId);
  if (flow === undefined) {
    throw new ProductLinkFlowError("flow_not_found", `flow ${args.flowId} not found`);
  }
  if (flow.expiresAt <= Date.now()) {
    throw new ProductLinkFlowError("flow_expired", `flow ${args.flowId} expired`);
  }

  const claim = productLinkFlows.claim(args.flowId, args.ownerUserId);
  if (!claim.ok) {
    if (claim.code === "not_found") {
      throw new ProductLinkFlowError("flow_not_found", `flow ${args.flowId} not found`);
    }
    if (claim.code === "expired") {
      throw new ProductLinkFlowError("flow_expired", `flow ${args.flowId} expired`);
    }
    // already_claimed: completed, failed, or a concurrent `completing`. No SDK
    // call, no idempotent re-exchange - surface a replay so the client can stop.
    const current = productLinkFlows.getOwned(args.flowId, args.ownerUserId)!;
    const replay = new ProductLinkFlowError(
      "flow_already_claimed",
      `flow ${args.flowId} was already claimed`,
    );
    if (current.itemId !== null) replay.itemId = current.itemId;
    throw replay;
  }

  try {
    return await completeByKind(args, claim.flow);
  } catch (err) {
    if (err instanceof ProductLinkFlowError && err.code === "flow_already_claimed") {
      // The terminal conditional UPDATE conflicted: a concurrent exchanger
      // already finalized this flow. Re-read whatever item it recorded.
      const current = productLinkFlows.getOwned(args.flowId, args.ownerUserId)!;
      if (current.itemId !== null) err.itemId = current.itemId;
      throw err;
    }
    // Any interrupt/exchange/upsert failure marks the flow failed so a replay
    // does not silently re-run it; the user starts a fresh flow to retry.
    productLinkFlows.fail(args.flowId, args.ownerUserId);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Completion, dispatching on the persisted kind
// ---------------------------------------------------------------------------

async function completeByKind(
  args: CompleteLinkFlowArgs,
  flow: ProductLinkFlow,
): Promise<{ itemId: string }> {
  switch (flow.kind) {
    case "new":
      return completeNewFlow(args, flow);
    case "reauth":
      return completeReauthFlow(args, flow);
    case "account_selection":
      return completeAccountSelectionFlow(args, flow);
    case "consent":
      return completeConsentFlow(args, flow);
  }
}

async function completeNewFlow(
  args: CompleteLinkFlowArgs,
  flow: ProductLinkFlow,
): Promise<{ itemId: string }> {
  const publicToken = args.publicToken;
  if (publicToken === undefined || publicToken === null || publicToken.length === 0) {
    throw new ProductLinkFlowError(
      "public_token_required",
      `new flow ${flow.id} needs a non-empty public token`,
    );
  }

  const result = await exchangePublicToken(publicToken);

  const existing = plaidItems.get(result.itemId);
  if (
    existing !== undefined &&
    existing.owner_user_id !== null &&
    existing.owner_user_id !== args.ownerUserId
  ) {
    throw new ProductLinkFlowError(
      "item_conflict",
      `item ${result.itemId} already belongs to another user`,
    );
  }

  // ONE immediate transaction: item + accounts + new-item policy + the terminal
  // flow update. If the flow is no longer `completing`, every write rolls back.
  const conn = db();
  const tx = conn.transaction(() => {
    // Re-verify ownership INSIDE the lock: a cross-connection writerace to the
    // same Plaid item id must not let us claim an item another user just claimed
    // between the outside check and this write.
    const nowExisting = plaidItems.get(result.itemId);
    if (
      nowExisting !== undefined &&
      nowExisting.owner_user_id !== null &&
      nowExisting.owner_user_id !== args.ownerUserId
    ) {
      throw new ProductLinkFlowError(
        "item_conflict",
        `item ${result.itemId} already belongs to another user`,
      );
    }

    plaidItems.upsert({
      id: result.itemId,
      institutionId: result.institutionId,
      institutionName: result.institutionName,
      accessTokenEnc: encrypt(result.accessToken),
      ownerUserId: args.ownerUserId,
    });

    for (const acct of result.accounts) {
      plaidAccounts.upsert({
        itemId: result.itemId,
        plaidAccountId: acct.account_id,
        name: acct.name,
        officialName: acct.official_name ?? null,
        mask: acct.mask ?? null,
        type: acct.type ?? null,
        subtype: acct.subtype ?? null,
        persistentAccountId: acct.persistent_account_id ?? null,
      });
    }

    itemProductPolicies.initializeNew(
      result.itemId,
      primaryForFlow(flow),
      enabledForFlow(flow),
      args.ownerUserId,
    );

    completeFlowTerminal(conn, flow.id, args.ownerUserId, result.itemId);
  });
  tx.immediate();

  return { itemId: result.itemId };
}

async function completeReauthFlow(
  args: CompleteLinkFlowArgs,
  flow: ProductLinkFlow,
): Promise<{ itemId: string }> {
  const itemId = sameItemOrThrow(flow, args.ownerUserId);
  const item = plaidItems.getOwned(itemId, args.ownerUserId)!;
  const health = await getItemHealth(decrypt(item.access_token_enc));

  // Reauthentication is only ready when the provider confirms the item we expect
  // is healthy. A mismatch or a surfaced error must NOT complete the flow (the
  // outer failure handler fails the claim); surface a fixed 409.
  if (health.itemId !== itemId || health.error !== null) {
    throw new ProductLinkFlowError(
      "reauth_not_ready",
      "Reauthentication is not ready",
    );
  }

  const conn = db();
  const tx = conn.transaction(() => {
    // Re-check ownership/removal INSIDE the lock before any status write: a
    // disconnect that landed while the flow awaited must not reactivate it.
    sameItemOrThrow(flow, args.ownerUserId);
    plaidItems.setStatus(itemId, "active");
    completeFlowTerminal(conn, flow.id, args.ownerUserId, itemId);
  });
  tx.immediate();
  return { itemId };
}

async function completeAccountSelectionFlow(
  args: CompleteLinkFlowArgs,
  flow: ProductLinkFlow,
): Promise<{ itemId: string }> {
  const itemId = sameItemOrThrow(flow, args.ownerUserId);
  const item = plaidItems.getOwned(itemId, args.ownerUserId)!;
  const accounts = await fetchAccounts(decrypt(item.access_token_enc));

  const conn = db();
  const tx = conn.transaction(() => {
    // Re-check ownership/removal INSIDE the lock before any account write: a
    // disconnect that landed while the flow awaited must not rewrite accounts.
    sameItemOrThrow(flow, args.ownerUserId);
    for (const acct of accounts) {
      plaidAccounts.upsertReconciled({
        itemId,
        plaidAccountId: acct.account_id,
        name: acct.name,
        officialName: acct.official_name ?? null,
        mask: acct.mask ?? null,
        type: acct.type ?? null,
        subtype: acct.subtype ?? null,
        persistentAccountId: acct.persistent_account_id ?? null,
      });
    }
    plaidAccounts.deselectMissing(itemId, accounts.map((a) => a.account_id));
    completeFlowTerminal(conn, flow.id, args.ownerUserId, itemId);
  });
  tx.immediate();
  return { itemId };
}

async function completeConsentFlow(
  args: CompleteLinkFlowArgs,
  flow: ProductLinkFlow,
): Promise<{ itemId: string }> {
  const itemId = sameItemOrThrow(flow, args.ownerUserId);
  const item = plaidItems.getOwned(itemId, args.ownerUserId)!;
  // Best-effort item health; an unknown consent status is tolerated - the flow
  // completes on the SAME item without asserting provider consent/granting.
  try {
    await getItemHealth(decrypt(item.access_token_enc));
  } catch {
    // Provider unreachable; the consent itself was local intent.
  }

  const conn = db();
  const tx = conn.transaction(() => {
    // Re-check ownership/removal INSIDE the lock for consistency; the provider's
    // consent metadata is still unknown/tolerated.
    sameItemOrThrow(flow, args.ownerUserId);
    completeFlowTerminal(conn, flow.id, args.ownerUserId, itemId);
  });
  tx.immediate();
  return { itemId };
}

/**
 * Atomically finalize a claimed flow. Only succeeds while the flow is still
 * `completing` and owned; any other state is a fixed conflict so the enclosing
 * transaction rolls back (item/account writes must not silently win).
 */
function completeFlowTerminal(
  conn: Conn,
  flowId: string,
  ownerUserId: number,
  newItemId: string,
): void {
  const info = conn
    .prepare(
      `UPDATE product_link_flows
        SET state = 'completed', item_id = ?
        WHERE id = ? AND owner_user_id = ? AND state = 'completing'`,
    )
    .run(newItemId, flowId, ownerUserId);
  if (info.changes !== 1) {
    const err = new ProductLinkFlowError(
      "flow_already_claimed",
      `flow ${flowId} was finalized by a concurrent exchanger`,
    );
    err.itemId = newItemId;
    throw err;
  }
}

function sameItemOrThrow(
  flow: ProductLinkFlow,
  ownerUserId: number,
): string {
  const itemId = flow.itemId;
  if (itemId === null) {
    throw new ProductLinkFlowError("item_not_found", `flow ${flow.id} has no item`);
  }
  const item = plaidItems.getOwned(itemId, ownerUserId);
  if (item === undefined || item.status === "removed") {
    throw new ProductLinkFlowError(
      "item_not_found",
      `item ${itemId} not found, not owned, or removed`,
    );
  }
  return itemId;
}

// ---------------------------------------------------------------------------
// Token request resolution
// ---------------------------------------------------------------------------

function resolveTokenArgs(args: CreateLinkFlowArgs): Promise<ProductLinkTokenArgs> {
  switch (args.kind) {
    case "new":
      return Promise.resolve(newTokenArgs(args));
    case "consent":
      return Promise.resolve(consentTokenArgs(args));
    case "reauth":
      return accessTokenFor(args).then((accessToken) => ({
        accessToken,
      }));
    case "account_selection":
      return accessTokenFor(args).then((accessToken) => ({
        accessToken,
        accountSelectionEnabled: true,
      }));
  }
}

function newTokenArgs(args: CreateLinkFlowArgs): ProductLinkTokenArgs {
  const primary = args.primaryProduct ?? "transactions";
  if (!isCoreProduct(primary)) {
    throw new ProductLinkFlowError("invalid_primary", `invalid primary product ${String(primary)}`);
  }
  const enabled = args.enabledFlags ?? defaultFlags();
  const selection = buildInitialLinkSelection(primary, enabled);

  const tokenArgs: ProductLinkTokenArgs = {
    products: [coreToProducts(selection.primary)],
    additionalConsentedProducts: selection.additionalConsent.map(coreToProducts),
  };
  if (selection.carriesDates) {
    tokenArgs.statements = statementDates(args.startDate, args.endDate);
  }
  return tokenArgs;
}

function consentTokenArgs(args: CreateLinkFlowArgs): Promise<ProductLinkTokenArgs> {
  const requested = args.consentProducts ?? [];
  const standalone: CoreProduct[] = [];
  const additional: CoreProduct[] = [];
  for (const p of requested) {
    if (!isCoreProduct(p)) {
      throw new ProductLinkFlowError("invalid_primary", `invalid consent product ${String(p)}`);
    }
    if (p === "assets" || p === "statements") standalone.push(p);
    else additional.push(p);
  }

  let statements: { startDate: string; endDate: string } | undefined;
  if (requested.includes("statements")) {
    statements = statementDates(args.startDate, args.endDate);
  }

  return accessTokenFor(args).then((accessToken) => {
    const tokenArgs: ProductLinkTokenArgs = {
      accessToken,
      products: standalone.map(coreToProducts),
      additionalConsentedProducts: additional.map(coreToProducts),
    };
    if (statements !== undefined) tokenArgs.statements = statements;
    return tokenArgs;
  });
}

/**
 * Statement (`statements` primary, or consenting to `statements`) requires a
 * strict YYYY-MM-DD, start <= end, non-future date range at most 24 months.
 * Anything else is a caller error.
 */
function statementDates(
  startDate: string | null | undefined,
  endDate: string | null | undefined,
): { startDate: string; endDate: string } {
  const start = startDate ?? "";
  const end = endDate ?? "";
  if (!isStrictDate(start) || !isStrictDate(end)) {
    throw new ProductLinkFlowError(
      "invalid_dates",
      "statements require startDate and endDate in YYYY-MM-DD format",
    );
  }
  if (start > end) {
    throw new ProductLinkFlowError("invalid_dates", "startDate must not be after endDate");
  }
  if (end > localTodayIso()) {
    throw new ProductLinkFlowError("invalid_dates", "endDate must not be in the future");
  }
  if (end > addMonthsCap(start, 24)) {
    throw new ProductLinkFlowError(
      "invalid_dates",
      "statements range must be at most 24 months",
    );
  }
  return { startDate: start, endDate: end };
}

function isStrictDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/** The calendar date `months` after `iso` (YYYY-MM-DD), clamping the day. */
function addMonthsCap(iso: string, months: number): string {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  const cap = new Date(Date.UTC(y, m - 1 + months, d));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${cap.getUTCFullYear()}-${pad(cap.getUTCMonth() + 1)}-${pad(cap.getUTCDate())}`;
}

function localTodayIso(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

async function accessTokenFor(args: CreateLinkFlowArgs): Promise<string> {
  const itemId = args.itemId;
  if (itemId === null || itemId === undefined) {
    throw new ProductLinkFlowError("item_not_found", "existing-item flow requires itemId");
  }
  const item = plaidItems.getOwned(itemId, args.ownerUserId);
  if (item === undefined) {
    throw new ProductLinkFlowError("item_not_found", `item ${itemId} not found or not owned`);
  }
  return decrypt(item.access_token_enc);
}

// ---------------------------------------------------------------------------
// Policy fallbacks for a completed flow
// ---------------------------------------------------------------------------

function primaryForFlow(flow: ProductLinkFlow): CoreProduct {
  if (isCoreProduct(flow.primaryProduct)) return flow.primaryProduct;
  // An existing item's policy is never touched by initializeNew (DO NOTHING),
  // so the fallback only matters for a brand-new item, where transactions is
  // the safe legacy default.
  return "transactions";
}

function enabledForFlow(flow: ProductLinkFlow) {
  if (flow.enabledJson !== null) {
    const parsed = parseFlags(flow.enabledJson);
    if (parsed !== undefined) return parsed;
  }
  return defaultFlags();
}
