import type { Transaction } from "plaid";

import { connectionForProfile, withActual, type ActualApi } from "../actual/client.js";
import { importBatch } from "../actual/import.js";
import { decrypt, encrypt } from "../crypto/tokens.js";
import { db } from "../db/client.js";
import {
  plaidAccounts,
  plaidItems,
  plaidTxnEvents,
  profileAccountMappings,
  profileItemDelivery,
  profiles,
  syncAccountResults,
  syncOrphanDeletes,
  syncRuns,
  type PlaidItemRow,
  type ProfileRow,
} from "../db/queries.js";
import { classifyPlaidError, syncItem, type ItemDelta } from "../plaid/sync.js";
import {
  itemProductPolicies,
  productActionAttempts,
} from "../products/store.js";
import {
  bucketDelta,
  buildImportedIdMap,
  processPromotions,
  processRemovals,
  type ImportedIdEntry,
  type PendingPromotion,
  type PendingRemoval,
  type RunLogger,
} from "./lifecycle.js";

/** Thrown by a sync gatehook when an item's product policy turns off
 *  transactions mid-pull, so the remaining pages are abandoned (fail-closed). */
export class TransactionsSyncDisabledError extends Error {
  constructor() {
    super("transactions disabled");
    this.name = "TransactionsSyncDisabledError";
  }
}

/** Thrown when the transactions_sync lease is no longer `running` (it expired
 *  and was reconciled to `unconfirmed`, or was finalized by another writer), so
 *  the in-flight pull must not advance cursor/journal. Records an
 *  `unconfirmed_action` skip and leaves the uncertain lease untouched. */
class TransactionsSyncLeaseLostError extends Error {
  constructor() {
    super("transactions sync lease lost");
    this.name = "TransactionsSyncLeaseLostError";
  }
}

export type Scope = "all" | "selected";
export type TriggeredBy = "manual" | "scheduled";

export type RunSyncArgs = {
  triggeredBy: TriggeredBy;
  scope: Scope;
  ownerUserId: number;
  plaidAccountIds?: string[];
  logger?: RunLogger;
  /** Injected Actual API for tests. When omitted, the real isolated SDK worker
   *  path is used; when supplied, it is threaded to `withActual` so a test can
   *  drive the call sequence without spawning worker threads. */
  actualApi?: ActualApi | undefined;
};

export type RunSyncResult = {
  runId: number;
  status: "success" | "failure";
  totalImported: number;
  /**
   * Items that sat out this run. Legacy consumers that never read this field
   * are unaffected; new callers use it to report why a connection was skipped
   * (product_disabled / busy / rate_limited / unconfirmed_action) instead of
   * silently omitting it.
   */
  skippedItems: SkippedSyncItem[];
};

/** Why an item was deliberately skipped this run. */
export type SkippedSyncItem = {
  itemId: string;
  reason:
    | "product_disabled"
    | "busy"
    | "rate_limited"
    | "unconfirmed_action";
  /** Seconds until a retry is likely to succeed (rate limits only). */
  retryAfter?: number;
};

const NOOP_LOGGER: RunLogger = { warn: () => {}, info: () => {} };

/**
 * Which pulled connections still need a 0-import marker result row so the rate
 * limiter counts the pull: every targeted connection that was pulled
 * successfully (not in `erroredItemIds`) but produced no `sync_account_results`
 * row this run (not in `itemsWithResults`).
 */
export function pulledItemsNeedingMarker(
  targetItemIds: Iterable<string>,
  erroredItemIds: Set<string>,
  itemsWithResults: Set<string>,
): string[] {
  const out: string[] = [];
  for (const itemId of targetItemIds) {
    if (erroredItemIds.has(itemId)) continue;
    if (itemsWithResults.has(itemId)) continue;
    out.push(itemId);
  }
  return out;
}

/** Map an action-reservation failure code to the canonical skip reason. */
function reserveSkipReason(
  code: string,
): SkippedSyncItem["reason"] {
  if (code === "unconfirmed_action") return "unconfirmed_action";
  if (code === "rate_limited") return "rate_limited";
  // `busy` and any unexpected code: the item is simply blocked this run.
  return "busy";
}

// Run-level lock so a scheduled run won't overlap a manual one (and vice versa).
let running = false;
export function isSyncRunning(): boolean {
  return running;
}

export async function runSync(args: RunSyncArgs): Promise<RunSyncResult> {
  if (running) {
    throw new Error("sync_already_running");
  }
  running = true;
  try {
    return await runSyncInner(args);
  } finally {
    running = false;
  }
}

async function runSyncInner(args: RunSyncArgs): Promise<RunSyncResult> {
  const log = args.logger ?? NOOP_LOGGER;
  const runId = syncRuns.start({
    triggeredBy: args.triggeredBy,
    scope: args.scope,
    ownerUserId: args.ownerUserId,
  });

  // ---- Resolve owned target accounts and their items ----
  // Requested accounts are collected regardless of product policy; the engine
  // decides below whether each connection can be pulled. Disabled connections
  // are reported as skipped, never silently dropped.
  const ownedAccounts = plaidAccounts.listByOwner(args.ownerUserId);
  const requested = new Set(args.plaidAccountIds ?? []);
  const targetAccountIds = new Set(
    (args.scope === "all"
      ? ownedAccounts
      : ownedAccounts.filter((a) => requested.has(a.plaid_account_id))
    ).map((a) => a.plaid_account_id),
  );

  if (targetAccountIds.size === 0) {
    syncRuns.finish({ id: runId, status: "success", totalImported: 0 });
    return { runId, status: "success", totalImported: 0, skippedItems: [] };
  }

  const accountById = new Map(ownedAccounts.map((a) => [a.plaid_account_id, a]));
  const itemsById = new Map(plaidItems.listByOwner(args.ownerUserId).map((i) => [i.id, i]));
  const targetItemIds = new Set<string>();
  for (const id of targetAccountIds) {
    const acct = accountById.get(id);
    if (acct && itemsById.has(acct.item_id)) targetItemIds.add(acct.item_id);
  }

  if (targetItemIds.size === 0) {
    syncRuns.finish({ id: runId, status: "success", totalImported: 0 });
    return { runId, status: "success", totalImported: 0, skippedItems: [] };
  }

  // ---- PULL phase: one Plaid pull per eligible item → journal + cursor. ----
  // `pulledItemIds` is the SINGLE eligible set: items successfully pulled AND
  // still Transactions-enabled at the moment the cursor was written. Anything
  // skipped (busy / rate_limited / unconfirmed_action / product_disabled at
  // start or mid-pull) is recorded and excluded from drain/marker/prune so a
  // disabled connection never drains stale journal or advances watermarks.
  const itemErrors = new Map<string, string>();
  const skippedItems: SkippedSyncItem[] = [];
  const skippedItemIds = new Set<string>();
  const pulledItemIds = new Set<string>();

  const recordSkip = (itemId: string, reason: SkippedSyncItem["reason"], retryAfter?: number) => {
    if (skippedItemIds.has(itemId)) return;
    skippedItemIds.add(itemId);
    // Drop the item from the still-eligible pulled set so later profiles, the
    // 0-import marker loop, and the prune step all exclude it.
    pulledItemIds.delete(itemId);
    skippedItems.push(retryAfter !== undefined ? { itemId, reason, retryAfter } : { itemId, reason });
  };

  for (const itemId of targetItemIds) {
    const item = itemsById.get(itemId);
    if (!item) continue;

    // Fail-closed: an item with Transactions off (global/local/dependency) is
    // never pulled. This is a legitimate skip, not a silent no-show.
    if (!itemProductPolicies.transactionsEnabled(itemId)) {
      recordSkip(itemId, "product_disabled");
      continue;
    }

    const reserve = productActionAttempts.reserveAction({
      itemId,
      action: "transactions_sync",
      ownerUserId: args.ownerUserId,
    });
    if (!reserve.ok) {
      recordSkip(
        itemId,
        reserveSkipReason(reserve.code),
        reserve.retryAfter > 0 ? reserve.retryAfter : undefined,
      );
      continue;
    }
    const attemptId = reserve.attempt.id;
    try {
      const accessToken = decrypt(item.access_token_enc);
      const delta = await syncItem({
        accessToken,
        cursor: item.cursor,
        beforeRequest: () => {
          if (!itemProductPolicies.transactionsEnabled(itemId)) {
            throw new TransactionsSyncDisabledError();
          }
          // Fail-closed on a lost lease too: if the transactions_sync lease is no
          // longer `running` (it expired and was reconciled to `unconfirmed`, or
          // was finalized by another writer), abandon the pull BEFORE the next
          // page so no further paid Plaid calls are made.
          if (productActionAttempts.get(attemptId, args.ownerUserId)?.state !== "running") {
            throw new TransactionsSyncLeaseLostError();
          }
        },
      });

      // Commit the cursor + journal, and release the lease, in ONE immediate
      // transaction. A disable, a lost lease, or a failed finalizer rolls it all
      // back so state is never half-advanced.
      const committed = db()
        .transaction((): boolean => {
          if (!itemProductPolicies.transactionsEnabled(itemId)) {
            // Disabled at commit time: release the lease, advance nothing.
            productActionAttempts.setState(attemptId, args.ownerUserId, "ready");
            return false;
          }
          // Read the CURRENT lease (get() reconciles an expired running -> unconfirmed).
          if (productActionAttempts.get(attemptId, args.ownerUserId)?.state !== "running") {
            throw new TransactionsSyncLeaseLostError();
          }
          // Release the lease and require it actually transitioned; if another
          // writer beat us, do not advance cursor/journal for a lease we lost.
          if (productActionAttempts.setState(attemptId, args.ownerUserId, "ready") !== true) {
            throw new TransactionsSyncLeaseLostError();
          }
          plaidTxnEvents.appendDeltaAndAdvanceCursor({
            itemId,
            events: buildJournalEvents(delta),
            nextCursor: delta.nextCursor,
          });
          return true;
        })
        .immediate();

      if (!committed) {
        recordSkip(itemId, "product_disabled");
        continue;
      }
      pulledItemIds.add(itemId);
    } catch (err) {
      if (err instanceof TransactionsSyncLeaseLostError) {
        // The lease was lost (expired -> unconfirmed). Record an
        // `unconfirmed_action` skip, and do NOT touch the lease: it is already
        // `unconfirmed`, so a `failed` finalizer would wrongly overwrite it.
        recordSkip(itemId, "unconfirmed_action");
        continue;
      }
      if (err instanceof TransactionsSyncDisabledError) {
        // Policy turned off mid-pull; no provider failure to record. Release the
        // attempt as ready and skip this item for the rest of the run.
        productActionAttempts.setState(attemptId, args.ownerUserId, "ready");
        recordSkip(itemId, "product_disabled");
        continue;
      }
      productActionAttempts.setState(attemptId, args.ownerUserId, "failed");
      const code = classifyPlaidError(err);
      if (code === "ITEM_LOGIN_REQUIRED") {
        plaidItems.setStatus(itemId, "requires_relink");
        itemErrors.set(itemId, "item_login_required");
      } else {
        itemErrors.set(itemId, code);
      }
    }
  }

  // ---- DRAIN phase: each owned profile connected to a pulled item ----
  let anyFailure = false;
  let totalImported = 0;

  const profilesById = new Map<number, ProfileRow>();
  for (const itemId of pulledItemIds) {
    for (const p of profiles.listConnectedToItem(itemId)) {
      if (p.owner_user_id === args.ownerUserId) profilesById.set(p.id, p);
    }
  }

  for (const profile of profilesById.values()) {
    const res = await drainProfile({
      profile,
      targetItemIds: pulledItemIds,
      targetAccountIds,
      itemErrors,
      runId,
      log,
      actualApi: args.actualApi,
      onSkip: (itemId) => recordSkip(itemId, "product_disabled"),
    });
    totalImported += res.imported;
    if (res.anyFailure) anyFailure = true;
  }

  // Record failures for accounts whose item could not be pulled (relink prompt).
  for (const [itemId, code] of itemErrors) {
    for (const acct of ownedAccounts) {
      if (acct.item_id === itemId && targetAccountIds.has(acct.plaid_account_id)) {
        syncAccountResults.record({
          syncRunId: runId,
          plaidAccountId: acct.plaid_account_id,
          status: "failure",
          txnsImported: 0,
          reason: code,
          profileId: null,
        });
        anyFailure = true;
      }
    }
  }

  // An item disabled between its committed pull and this point (e.g. a later
  // provider response, or no profile was connected to it) is still sitting in
  // `pulledItemIds`. Record the skip and drop it BEFORE the 0-import marker loop
  // so a disabled connection never gets a false success 0-row or is pruned.
  for (const itemId of pulledItemIds) {
    if (!itemProductPolicies.transactionsEnabled(itemId)) {
      recordSkip(itemId, "product_disabled");
    }
  }

  // ---- Count every pull: a successful Plaid pull is the billable event, but
  // drain only records results when a profile delivers transactions. Ensure each
  // pulled connection has at least one result row so the rate limiter (which
  // counts runs via sync_account_results) counts no-op and unmapped pulls too.
  const itemsWithResults = new Set(
    syncAccountResults.importedByItemForRun(runId).map((r) => r.item_id),
  );
  const erroredItemIds = new Set(itemErrors.keys());
  for (const itemId of pulledItemsNeedingMarker(pulledItemIds, erroredItemIds, itemsWithResults)) {
    const rep = ownedAccounts.find(
      (a) => a.item_id === itemId && targetAccountIds.has(a.plaid_account_id),
    );
    if (rep) {
      syncAccountResults.record({
        syncRunId: runId,
        plaidAccountId: rep.plaid_account_id,
        status: "success",
        txnsImported: 0,
        reason: "pulled",
        profileId: null,
      });
    }
  }

  // ---- Prune journal: drop events delivered to all connected profiles ----
  for (const itemId of pulledItemIds) {
    if (itemErrors.has(itemId)) continue;
    // Recheck before prune: a disabled item's journal must be retained so a later
    // resume can re-drain it from its un-advanced watermark. Record it as a skip
    // (defensive: the pre-marker loop usually handles this) rather than silently
    // dropping it, so the reason is never lost.
    if (!itemProductPolicies.transactionsEnabled(itemId)) {
      recordSkip(itemId, "product_disabled");
      continue;
    }
    const minDelivered = profileItemDelivery.minDeliveredForItem(itemId);
    if (minDelivered === null) {
      // No connected profiles consume this item — events are unneeded.
      plaidTxnEvents.pruneForItem(itemId, plaidTxnEvents.maxEventIdForItem(itemId));
    } else if (minDelivered > 0) {
      plaidTxnEvents.pruneForItem(itemId, minDelivered);
    }
  }

  const status: "success" | "failure" = anyFailure ? "failure" : "success";
  syncRuns.finish({ id: runId, status, totalImported });
  return { runId, status, totalImported, skippedItems };
}

type DrainArgs = {
  profile: ProfileRow;
  targetItemIds: Set<string>;
  targetAccountIds: Set<string>;
  itemErrors: Map<string, string>;
  runId: number;
  log: RunLogger;
  /** Injected Actual API for tests; threaded to `withActual`. When omitted the
   *  real isolated-worker SDK path is used. */
  actualApi?: ActualApi | undefined;
  /** Called when an item is deliberately skipped (e.g. Transactions disabled)
   *  so the caller can record the reason and drop it from future work. */
  onSkip: (itemId: string) => void;
};

type ItemPlan = {
  itemId: string;
  maxEventId: number;
  accountIds: Set<string>;
  delta: { added: Transaction[]; modified: Transaction[]; removed: Array<{ transaction_id: string; account_id: string }> };
  targetByPlaidAcct: Map<string, { mapping: { pending_visible: number; actual_account_id: string } }>;
};

/**
 * Drain a profile one eligible item at a time instead of aggregating every
 * plan into a single Actual session. Running one item per session means a
 * mid-drain disable (or mutation abort) affects only that item: the rest of
 * the profile's items keep draining in their own sessions, and the disabled
 * item is reported as skipped with its watermark untouched. Each per-bank
 * session is an acceptable trade-off for this correctness (no extra Plaid
 * calls are made).
 */
async function drainProfile(args: DrainArgs): Promise<{ imported: number; anyFailure: boolean }> {
  let imported = 0;
  let anyFailure = false;
  for (const itemId of args.targetItemIds) {
    if (args.itemErrors.has(itemId)) continue;
    if (!itemProductPolicies.transactionsEnabled(itemId)) { args.onSkip(itemId); continue; }
    const result = await drainSingleItemProfile({ ...args, targetItemIds: new Set([itemId]) });
    imported += result.imported;
    anyFailure ||= result.anyFailure;
  }
  return { imported, anyFailure };
}

async function drainSingleItemProfile(args: DrainArgs): Promise<{ imported: number; anyFailure: boolean }> {
  const { profile, targetItemIds, targetAccountIds, itemErrors, runId, log, actualApi } = args;

  // Build this profile's per-item journal slices.
  const plans: ItemPlan[] = [];
  for (const itemId of targetItemIds) {
    if (itemErrors.has(itemId)) continue;
    // Recheck the flag before building a plan: an item turned off since the pull
    // must not drain stale journal or advance its watermark this run.
    if (!itemProductPolicies.transactionsEnabled(itemId)) {
      args.onSkip(itemId);
      continue;
    }
    const mappings = profileAccountMappings
      .listForProfileAndItem(profile.id, itemId)
      .filter((m) => targetAccountIds.has(m.plaid_account_id));
    if (mappings.length === 0) continue;

    const watermark = profileItemDelivery.getWatermark(profile.id, itemId);
    const events = plaidTxnEvents.listForItemSince(itemId, watermark);
    if (events.length === 0) continue;

    const acctSet = new Set(mappings.map((m) => m.plaid_account_id));
    const added: Transaction[] = [];
    const modified: Transaction[] = [];
    const removed: Array<{ transaction_id: string; account_id: string }> = [];
    for (const ev of events) {
      if (!acctSet.has(ev.plaid_account_id)) continue;
      if (ev.event_type === "removed") {
        removed.push({ transaction_id: ev.plaid_txn_id, account_id: ev.plaid_account_id });
      } else if (ev.payload_enc) {
        const txn = JSON.parse(decrypt(ev.payload_enc)) as Transaction;
        if (ev.event_type === "added") added.push(txn);
        else modified.push(txn);
      }
    }

    plans.push({
      itemId,
      maxEventId: events[events.length - 1]!.id,
      accountIds: acctSet,
      delta: { added, modified, removed },
      targetByPlaidAcct: new Map(
        mappings.map((m) => [
          m.plaid_account_id,
          { mapping: { pending_visible: m.pending_visible, actual_account_id: m.actual_account_id } },
        ]),
      ),
    });
  }

  if (plans.length === 0) return { imported: 0, anyFailure: false };

  // Bucket each item's delta and aggregate for this profile's single budget session.
  const pulled = new Map<string, Transaction[]>();
  const promotionsByActualAccount = new Map<string, PendingPromotion[]>();
  const promotionPlaidTxnByPostedId = new Map<string, Transaction>();
  const removalsByActualAccount = new Map<string, PendingRemoval[]>();
  const plaidAccountToItem = new Map<string, string>();

  for (const plan of plans) {
    for (const acctId of plan.accountIds) plaidAccountToItem.set(acctId, plan.itemId);
    const buckets = bucketDelta<Transaction, { mapping: { pending_visible: number; actual_account_id: string } }>({
      delta: plan.delta,
      targetByPlaidAcct: plan.targetByPlaidAcct,
      plaidItemId: plan.itemId,
    });
    for (const [k, v] of buckets.importsByPlaidAccount) {
      pulled.set(k, [...(pulled.get(k) ?? []), ...v]);
    }
    for (const [k, v] of buckets.promotionsByActualAccount) {
      promotionsByActualAccount.set(k, [...(promotionsByActualAccount.get(k) ?? []), ...v]);
    }
    for (const [k, v] of buckets.promotionPlaidTxnByPostedId) promotionPlaidTxnByPostedId.set(k, v);
    for (const [k, v] of buckets.removalsByActualAccount) {
      removalsByActualAccount.set(k, [...(removalsByActualAccount.get(k) ?? []), ...v]);
    }
  }

  // Per-account outcome and per-item failure tracking.
  const outcomeByAccount = new Map<string, { status: "success" | "failure"; imported: number; reason: string | null }>();
  const itemFailed = new Set<string>();
  const markFail = (plaidAccountId: string, reason: string) => {
    outcomeByAccount.set(plaidAccountId, { status: "failure", imported: 0, reason });
    const itemId = plaidAccountToItem.get(plaidAccountId);
    if (itemId) itemFailed.add(itemId);
  };

  let imported = 0;
  let mutationAborted = false;
  // Aborts the whole mutation phase if ANY plan's item is disabled mid-drain, so
  // a partial disabled plan never advances its watermark. The exception is
  // deliberately NOT swallowed by the inner mutation helpers.
  const assertNothingDisabled = () => {
    for (const plan of plans) {
      if (!itemProductPolicies.transactionsEnabled(plan.itemId)) {
        throw new TransactionsSyncDisabledError();
      }
    }
  };

  try {
    await withActual(connectionForProfile(profile), async (api) => {
      const accountIdsNeedingMap = new Set<string>([        ...promotionsByActualAccount.keys(),
        ...removalsByActualAccount.keys(),
      ]);
      const mapsByActualAccount = new Map<string, Map<string, ImportedIdEntry>>();
      for (const acctId of accountIdsNeedingMap) {
        try {
          mapsByActualAccount.set(acctId, await buildImportedIdMap(api, acctId));
        } catch {
          const removals = removalsByActualAccount.get(acctId) ?? [];
          for (const r of removals) {
            syncOrphanDeletes.insert({
              syncRunId: runId,
              plaidAccountId: r.plaidAccountId,
              plaidTransactionId: r.plaidTransactionId,
              payeeName: null,
              amountCents: null,
              date: null,
              errorReason: "lookup_failed",
            });
          }
          removalsByActualAccount.delete(acctId);
          mapsByActualAccount.set(acctId, new Map());
        }
      }

      const promotionSuccessByPlaidAccount = new Map<string, number>();
      for (const [acctId, promotions] of promotionsByActualAccount) {
        const map = mapsByActualAccount.get(acctId) ?? new Map();
        const { updated, fellThrough } = await processPromotions(api, runId, acctId, promotions, map, log, assertNothingDisabled);
        for (const u of updated) {
          promotionSuccessByPlaidAccount.set(
            u.plaidAccountId,
            (promotionSuccessByPlaidAccount.get(u.plaidAccountId) ?? 0) + 1,
          );
        }
        for (const fp of fellThrough) {
          const plaidTxn = promotionPlaidTxnByPostedId.get(fp.plaidPostedTransactionId);
          if (!plaidTxn) continue;
          pulled.set(fp.plaidAccountId, [...(pulled.get(fp.plaidAccountId) ?? []), plaidTxn]);
        }
      }

      // Imports per mapped account in this profile.
      for (const plan of plans) {
        for (const [plaidAccountId, t] of plan.targetByPlaidAcct) {
          const txns = pulled.get(plaidAccountId) ?? [];
          const promo = promotionSuccessByPlaidAccount.get(plaidAccountId) ?? 0;
          try {
            const result = await importBatch(api, t.mapping.actual_account_id, txns, assertNothingDisabled);
            const count = result.added.length + promo;
            imported += count;
            const prev = outcomeByAccount.get(plaidAccountId);
            outcomeByAccount.set(plaidAccountId, {
              status: prev?.status === "failure" ? "failure" : "success",
              imported: (prev?.imported ?? 0) + count,
              reason: prev?.reason ?? null,
            });
          } catch (err) {
            if (err instanceof TransactionsSyncDisabledError) throw err;
            markFail(plaidAccountId, "actual_import_failed");
          }
        }
      }

      for (const [actualAccountId, removals] of removalsByActualAccount) {
        const map = mapsByActualAccount.get(actualAccountId) ?? new Map();
        await processRemovals(api, runId, actualAccountId, removals, map, log, assertNothingDisabled);
      }
    }, actualApi, assertNothingDisabled);
  } catch (err) {
    if (err instanceof TransactionsSyncDisabledError) {
      // A product policy turn-off mid-drain: not a provider failure. The run can
      // still succeed; any disabled item's watermark is not advanced so a later
      // resume re-drains its journal (stable IDs keep it idempotent).
      mutationAborted = true;
    } else {
      // Budget unreachable / init or download failed — fail the whole profile,
      // advance no watermarks so it retries from the journal next run.
      for (const plan of plans) {
        for (const plaidAccountId of plan.accountIds) {
          markFail(plaidAccountId, "actual_unreachable");
        }
      }
    }
  }

  // A disable that landed during the mutation phase or the FINAL Actual sync
  // (the `beforeSync` guard cannot run after it) must not advance this item's
  // watermark or record a success 0-row. Report it as skipped and return zero so
  // the wrapper keeps draining other enabled items; Stable IDs make a later
  // resume idempotent even though the in-flight remote operation is done.
  if (mutationAborted || plans.some((plan) => !itemProductPolicies.transactionsEnabled(plan.itemId))) {
    for (const plan of plans) args.onSkip(plan.itemId);
    return { imported: 0, anyFailure: false };
  }

  // Record per (profile, account) results.
  let anyFailure = false;
  for (const plan of plans) {
    for (const plaidAccountId of plan.accountIds) {
      const o = outcomeByAccount.get(plaidAccountId) ?? { status: "success" as const, imported: 0, reason: null };
      if (o.status === "failure") anyFailure = true;
      syncAccountResults.record({
        syncRunId: runId,
        plaidAccountId,
        status: o.status,
        txnsImported: o.imported,
        reason: o.reason,
        profileId: profile.id,
      });
    }
  }

  // Advance watermark only for items that fully succeeded for this profile. A
  // mid-drain disable aborts the plan: no watermark advance for the disabled
  // item (or any plan) so the journal is re-drained next run.
  for (const plan of plans) {
    if (mutationAborted) continue;
    if (!itemFailed.has(plan.itemId)) {
      profileItemDelivery.setWatermark(profile.id, plan.itemId, plan.maxEventId);
    }
  }

  return { imported, anyFailure };
}

function buildJournalEvents(delta: ItemDelta): Array<{
  plaidAccountId: string;
  eventType: "added" | "modified" | "removed";
  plaidTxnId: string;
  payloadEnc: string | null;
}> {
  const events: Array<{
    plaidAccountId: string;
    eventType: "added" | "modified" | "removed";
    plaidTxnId: string;
    payloadEnc: string | null;
  }> = [];
  for (const t of delta.added) {
    events.push({ plaidAccountId: t.account_id, eventType: "added", plaidTxnId: t.transaction_id, payloadEnc: encrypt(JSON.stringify(t)) });
  }
  for (const t of delta.modified) {
    events.push({ plaidAccountId: t.account_id, eventType: "modified", plaidTxnId: t.transaction_id, payloadEnc: encrypt(JSON.stringify(t)) });
  }
  for (const r of delta.removed) {
    events.push({ plaidAccountId: r.account_id ?? "", eventType: "removed", plaidTxnId: r.transaction_id ?? "", payloadEnc: null });
  }
  return events;
}
