import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { requireUserId } from "../auth/middleware.js";
import { plaidAccounts, plaidItems, syncAccountResults, syncRuns } from "../db/queries.js";
import { itemProductPolicies } from "../products/store.js";
import { effectiveSyncLimit, retryAfterMinutes } from "../sync/ratelimit.js";
import { runSync, type RunSyncResult } from "../sync/run.js";

const bodySchema = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("all") }),
  z.object({
    scope: z.literal("selected"),
    plaidAccountIds: z.array(z.string().min(1)).min(1),
  }),
]);

type SkipReason =
  | "rate_limited"
  | "product_disabled"
  | "busy"
  | "unconfirmed_action";

type Skipped = {
  itemId: string;
  name: string;
  reason: SkipReason;
  retryAfterMinutes?: number;
};

type SyncedConnection = { itemId: string; imported: number; lastSyncedAt: number | null };

// The pull-ceiling skip is a distinct rate-limit source from the engine's
// per-item action rate limit: both surface as reason `rate_limited`, but they
// come from different mechanisms and must not be conflated.
function engineReason(
  reason: RunSyncResult["skippedItems"][number]["reason"],
): SkipReason {
  return reason as SkipReason;
}

export function registerSyncRoutes(app: FastifyInstance): void {
  app.post("/sync", async (req, reply) => {
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_scope" });
    }

    const ownerUserId = requireUserId(req, reply);
    if (ownerUserId === undefined) return;

    // Resolve the requested accounts (owned only) and group by connection.
    // Disabled connections are NOT filtered out here: they are collected as
    // requested and reported as `product_disabled` in the skipped breakdown so
    // the UI can say why a connection sat out a sync.
    const owned = plaidAccounts.listByOwner(ownerUserId);
    let requested = owned;
    if (parsed.data.scope === "selected") {
      const ids = new Set(parsed.data.plaidAccountIds);
      requested = owned.filter((a) => ids.has(a.plaid_account_id));
    }

    const limit = effectiveSyncLimit();
    const items = new Map(plaidItems.listByOwner(ownerUserId).map((i) => [i.id, i]));
    const nameOf = (itemId: string) => items.get(itemId)?.institution_name ?? itemId;

    // Per-connection pull ceiling (skip over-limit connections, sync the rest).
    // Disabled connections are classified FIRST as `product_disabled` (never
    // rate-limited at the ceiling); the ceiling is applied ONLY to the remaining
    // enabled connections.
    const ceilingSkipped: Skipped[] = [];
    const skippedItemIds = new Set<string>();

    for (const itemId of new Set(requested.map((a) => a.item_id))) {
      if (!itemProductPolicies.transactionsEnabled(itemId)) {
        skippedItemIds.add(itemId);
        ceilingSkipped.push({ itemId, name: nameOf(itemId), reason: "product_disabled" });
      }
    }
    let allowed = requested.filter((a) => !skippedItemIds.has(a.item_id));

    if (limit) {
      const now = Date.now();
      const since = now - limit.windowHours * 3600_000;
      for (const itemId of new Set(allowed.map((a) => a.item_id))) {
        if (syncRuns.countPullsForItemSince(itemId, since) >= limit.max) {
          skippedItemIds.add(itemId);
          const oldest = syncRuns.oldestPullForItemSince(itemId, since) ?? now;
          ceilingSkipped.push({
            itemId,
            name: nameOf(itemId),
            reason: "rate_limited",
            retryAfterMinutes: retryAfterMinutes(oldest, limit.windowHours, now),
          });
        }
      }
      allowed = allowed.filter((a) => !skippedItemIds.has(a.item_id));
    }

    const mergedSkipped: Skipped[] = [...ceilingSkipped];

    if (allowed.length === 0) {
      // Everything was throttled (or no accounts requested) — nothing to run.
      return reply.send({
        status: "success",
        totalImported: 0,
        runId: null,
        synced: [],
        skipped: mergedSkipped,
      });
    }

    try {
      const result = await runSync({
        triggeredBy: "manual",
        scope: "selected",
        ownerUserId,
        plaidAccountIds: allowed.map((a) => a.plaid_account_id),
        logger: req.log,
      });

      // Merge the engine's per-item skips (product_disabled / busy /
      // rate_limited / unconfirmed_action) into the response breakdown.
      for (const skipped of result.skippedItems) {
        mergedSkipped.push({
          itemId: skipped.itemId,
          name: nameOf(skipped.itemId),
          reason: engineReason(skipped.reason),
          ...(skipped.retryAfter !== undefined && skipped.retryAfter > 0
            ? { retryAfterMinutes: Math.max(1, Math.ceil(skipped.retryAfter / 60)) }
            : {}),
        });
      }

      // Per-connection breakdown: every actually-attempted (and not skipped)
      // connection gets a line (default 0), with its refreshed last-synced time.
      const skippedIds = new Set(mergedSkipped.map((s) => s.itemId));
      const importedByItem = new Map(
        result.runId === null
          ? []
          : syncAccountResults.importedByItemForRun(result.runId).map((r) => [r.item_id, r.imported]),
      );
      const lastSyncedByItem = new Map(
        plaidItems.listByOwner(ownerUserId).map((i) => [i.id, i.last_synced_at]),
      );
      const synced: SyncedConnection[] = [...new Set(allowed.map((a) => a.item_id))]
        .filter((itemId) => !skippedIds.has(itemId))
        .map((itemId) => ({
          itemId,
          imported: importedByItem.get(itemId) ?? 0,
          lastSyncedAt: lastSyncedByItem.get(itemId) ?? null,
        }));

      return reply.send({ ...result, synced, skipped: mergedSkipped });
    } catch (err) {
      app.log.error({ err }, "sync_run_failed");
      return reply.code(500).send({ error: "sync_failed" });
    }
  });
}
