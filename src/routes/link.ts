import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";

import { requireSameOrigin } from "../auth/sameOrigin.js";
import { requireUserId } from "../auth/middleware.js";
import { decrypt } from "../crypto/tokens.js";
import { plaidItems, plaidAccounts } from "../db/queries.js";
import { fetchAccounts, removeItem } from "../plaid/link.js";
import { classifyPlaidError } from "../plaid/sync.js";
import { safePlaidError } from "../plaid/errors.js";
import {
  PRODUCT_IDS,
  isCoreProduct,
  type CoreProduct,
  type ProductFlags,
} from "../products/catalog.js";
import {
  buildInitialLinkSelection,
  defaultFlags,
  effectiveFlags,
  isValidFlags,
} from "../products/policy.js";
import {
  completeLinkFlow,
  createLinkFlow,
  ProductLinkFlowError,
} from "../products/linkFlows.js";
import {
  ACTION_RUNNING_EXPIRY_MS,
  itemProductPolicies,
  productActionAttempts,
  productLinkFlows,
  productSettings,
} from "../products/store.js";
import { cleanupAssetReportsForDisconnect, ProductServiceError } from "../products/service.js";

const coreProductSchema = z.enum([
  "transactions",
  "liabilities",
  "investments",
  "statements",
  "assets",
]);

// The browser sends a complete nine-key boolean payload for `enabled`; anything
// partial or with an unknown key is rejected rather than silently defaulted.
const fullFlagsSchema = z.strictObject(
  Object.fromEntries(PRODUCT_IDS.map((id) => [id, z.boolean()])) as Record<
    string,
    z.ZodBoolean
  >,
);

const dateRangeSchema = z.strictObject({
  startDate: z.string(),
  endDate: z.string(),
});

// Runtime-strict `/link/token` body: only the documented keys are accepted.
const newLinkBodySchema = z.strictObject({
  primaryProduct: coreProductSchema.optional(),
  enabled: fullFlagsSchema.optional(),
  statements: dateRangeSchema.optional(),
  confirmCost: z.boolean().optional(),
});

const consentBodySchema = z.strictObject({
  product: coreProductSchema,
  statements: dateRangeSchema.optional(),
  confirmCost: z.literal(true),
});

type NewLinkParse =
  | {
      ok: true;
      primaryProduct: CoreProduct;
      enabled: ProductFlags;
      statements?: { startDate: string; endDate: string };
      confirmCost?: boolean;
    }
  | { ok: false; code: "invalid_request" | "invalid_primary" };

export function registerLinkRoutes(app: FastifyInstance): void {
  app.post<{ Body: unknown }>("/link/token", async (req, reply) => {
    if (!requireSameOrigin(req, reply)) return;
    const userId = requireUserId(req, reply);
    if (userId === undefined) return;

    const parsed = parseNewLinkBody(req.body ?? {});
    if (!parsed.ok) {
      return reply.code(400).send({ error: parsed.code });
    }
    const body = req.body;
    const confirmCostTrue =
      typeof body === "object" && body !== null
        ? (body as Record<string, unknown>).confirmCost === true
        : false;

    // Global gate AND the requested local flags/dependencies must allow the new
    // primary and every co-consented core. A disabled anchor is a 403 before any
    // provider call.
    const effective = effectiveFlags(productSettings.getGlobal(), parsed.enabled);
    if (!effective[parsed.primaryProduct]) {
      return reply.code(403).send({ error: "product_disabled" });
    }
    const selection = buildInitialLinkSelection(parsed.primaryProduct, parsed.enabled);
    for (const core of selection.additionalConsent) {
      if (!effective[core]) {
        return reply.code(403).send({ error: "product_disabled" });
      }
    }

    // Selecting ANY new non-Transactions feature must carry the literal cost
    // acknowledgement before the provider is called.
    const needsCost = PRODUCT_IDS.some((id) => id !== "transactions" && parsed.enabled[id]);
    if (needsCost && !confirmCostTrue) {
      return reply.code(400).send({ error: "confirm_cost_required" });
    }

    try {
      const { flow, link_token } = await createLinkFlow({
        ownerUserId: userId,
        kind: "new",
        primaryProduct: parsed.primaryProduct,
        enabledFlags: parsed.enabled,
        startDate: parsed.statements?.startDate ?? null,
        endDate: parsed.statements?.endDate ?? null,
      });
      return reply.send({ link_token, flow_id: flow.id, flow_kind: flow.kind });
    } catch (err) {
      if (err instanceof ProductLinkFlowError) {
        return sendFlowError(reply, err);
      }
      app.log.error({ plaid: safePlaidError(err) }, "link_token_create_failed");
      return reply.code(502).send({ error: "plaid_link_token_failed" });
    }
  });

  app.post<{ Body: unknown }>("/link/exchange", async (req, reply) => {
    if (!requireSameOrigin(req, reply)) return;
    const userId = requireUserId(req, reply);
    if (userId === undefined) return;

    const body = (req.body ?? {}) as Record<string, unknown>;
    const publicToken = body.public_token;
    const flowId = body.flow_id;
    if (typeof publicToken !== "string" || publicToken.length === 0) {
      return reply.code(400).send({ error: "public_token required" });
    }
    if (typeof flowId !== "string" || flowId.length === 0) {
      return reply.code(400).send({ error: "flow_id required" });
    }

    const flow = productLinkFlows.getOwned(flowId, userId);
    if (flow === undefined) {
      return reply
        .code(404)
        .send({ error: "flow_not_found" });
    }
    // The legacy exchange path only makes sense for a NEW link; any other kind
    // must not fall through to an exchange the flow's own dispatcher never does.
    if (flow.kind !== "new") {
      return reply.code(400).send({ error: "invalid_flow_kind" });
    }

    try {
      const { itemId } = await completeLinkFlow({
        ownerUserId: userId,
        flowId,
        publicToken,
      });
      return reply.send({ ok: true, item_id: itemId });
    } catch (err) {
      if (err instanceof ProductLinkFlowError) {
        return sendFlowError(reply, err);
      }
      app.log.error({ plaid: safePlaidError(err) }, "link_exchange_failed");
      return reply.code(502).send({ error: "plaid_exchange_failed" });
    }
  });

  app.post<{ Params: { flowId: string }; Body: unknown }>(
    "/link/flows/:flowId/complete",
    async (req, reply) => {
      if (!requireSameOrigin(req, reply)) return;
      const userId = requireUserId(req, reply);
      if (userId === undefined) return;

      const body = (req.body ?? {}) as Record<string, unknown>;
      const publicToken: string | null =
        typeof body.public_token === "string" ? body.public_token : null;

      try {
        const { itemId } = await completeLinkFlow({
          ownerUserId: userId,
          flowId: req.params.flowId,
          publicToken,
        });
        return reply.send({ ok: true, item_id: itemId });
      } catch (err) {
        if (err instanceof ProductLinkFlowError) {
          return sendFlowError(reply, err);
        }
        app.log.error({ err }, "flow_complete_failed");
        return reply.code(502).send({ error: "flow_complete_failed" });
      }
    },
  );

  app.post<{ Params: { itemId: string } }>(
    "/link/items/:itemId/update-token",
    async (req, reply) => {
      if (!requireSameOrigin(req, reply)) return;
      const userId = requireUserId(req, reply);
      if (userId === undefined) return;
      const item = plaidItems.getOwned(req.params.itemId, userId);
      if (!item) {
        return reply.code(404).send({ error: "item_not_found" });
      }
      try {
        const { flow, link_token } = await createLinkFlow({
          ownerUserId: userId,
          kind: "reauth",
          itemId: item.id,
        });
        return reply.send({ link_token, flow_id: flow.id, flow_kind: flow.kind });
      } catch (err) {
        if (err instanceof ProductLinkFlowError) {
          return sendFlowError(reply, err);
        }
        app.log.error({ plaid: safePlaidError(err), itemId: item.id }, "update_link_token_failed");
        return reply.code(502).send({ error: "plaid_link_token_failed" });
      }
    },
  );

  app.post<{ Params: { itemId: string }; Body: unknown }>(
    "/link/items/:itemId/consent-token",
    async (req, reply) => {
      if (!requireSameOrigin(req, reply)) return;
      const userId = requireUserId(req, reply);
      if (userId === undefined) return;
      const item = plaidItems.getOwned(req.params.itemId, userId);
      if (!item) {
        return reply.code(404).send({ error: "item_not_found" });
      }

      const body = req.body ?? {};
      const parsed = consentBodySchema.safeParse(body);
      if (!parsed.success) {
        const obj = (typeof body === "object" && body !== null ? body : {}) as Record<
          string,
          unknown
        >;
        if (obj.confirmCost !== true) {
          return reply.code(400).send({ error: "confirm_cost_required" });
        }
        if (obj.product !== undefined && !isCoreProduct(obj.product)) {
          return reply.code(400).send({ error: "invalid_primary" });
        }
        return reply.code(400).send({ error: "invalid_request" });
      }
      const target = parsed.data.product;

      // Consent target must be effective (global AND item). A disabled target
      // never reaches the provider.
      const effective = itemProductPolicies.effectiveProducts(item.id);
      if (!effective[target]) {
        return reply.code(403).send({ error: "product_disabled" });
      }

      try {
        const { flow, link_token } = await createLinkFlow({
          ownerUserId: userId,
          kind: "consent",
          itemId: item.id,
          consentProducts: [target],
          startDate: parsed.data.statements?.startDate ?? null,
          endDate: parsed.data.statements?.endDate ?? null,
        });
        return reply.send({ link_token, flow_id: flow.id, flow_kind: flow.kind });
      } catch (err) {
        if (err instanceof ProductLinkFlowError) {
          return sendFlowError(reply, err);
        }
        app.log.error({ plaid: safePlaidError(err), itemId: item.id }, "consent_token_failed");
        return reply.code(502).send({ error: "plaid_link_token_failed" });
      }
    },
  );

  app.post<{ Params: { itemId: string } }>(
    "/link/items/:itemId/account-select-token",
    async (req, reply) => {
      if (!requireSameOrigin(req, reply)) return;
      const userId = requireUserId(req, reply);
      if (userId === undefined) return;
      const item = plaidItems.getOwned(req.params.itemId, userId);
      if (!item) return reply.code(404).send({ error: "item_not_found" });
      try {
        const { flow, link_token } = await createLinkFlow({
          ownerUserId: userId,
          kind: "account_selection",
          itemId: item.id,
        });
        return reply.send({ link_token, flow_id: flow.id, flow_kind: flow.kind });
      } catch (err) {
        if (err instanceof ProductLinkFlowError) {
          return sendFlowError(reply, err);
        }
        app.log.error({ plaid: safePlaidError(err), itemId: item.id }, "account_select_token_failed");
        return reply.code(502).send({ error: "plaid_link_token_failed" });
      }
    },
  );

  app.post<{ Params: { itemId: string } }>(
    "/link/items/:itemId/refresh-accounts",
    async (req, reply) => {
      if (!requireSameOrigin(req, reply)) return;
      const userId = requireUserId(req, reply);
      if (userId === undefined) return;
      const item = plaidItems.getOwned(req.params.itemId, userId);
      if (!item) return reply.code(404).send({ error: "item_not_found" });
      try {
        const accessToken = decrypt(item.access_token_enc);
        const accounts = await fetchAccounts(accessToken);
        for (const acct of accounts) {
          plaidAccounts.upsertReconciled({
            itemId: item.id,
            plaidAccountId: acct.account_id,
            name: acct.name,
            officialName: acct.official_name ?? null,
            mask: acct.mask ?? null,
            type: acct.type ?? null,
            subtype: acct.subtype ?? null,
            persistentAccountId: acct.persistent_account_id ?? null,
          });
        }
        plaidAccounts.deselectMissing(item.id, accounts.map((a) => a.account_id));
        return reply.send({ ok: true });
      } catch (err) {
        app.log.error({ plaid: safePlaidError(err), itemId: item.id }, "refresh_accounts_failed");
        return reply.code(502).send({ error: "plaid_refresh_accounts_failed" });
      }
    },
  );

  app.delete<{ Params: { itemId: string; plaidAccountId: string } }>(
    "/link/items/:itemId/accounts/:plaidAccountId",
    async (req, reply) => {
      if (!requireSameOrigin(req, reply)) return;
      const userId = requireUserId(req, reply);
      if (userId === undefined) return;
      const item = plaidItems.getOwned(req.params.itemId, userId);
      if (!item) return reply.code(404).send({ error: "item_not_found" });
      const account = plaidAccounts.getByPlaidIdOwned(req.params.plaidAccountId, userId);
      if (!account || account.item_id !== item.id) {
        return reply.code(404).send({ error: "account_not_found" });
      }
      // Only deselected (not-syncing) accounts may be removed; an active account
      // would simply reappear on the next account refresh.
      if (account.access_status !== "deselected") {
        return reply.code(409).send({ error: "account_not_deselected" });
      }
      plaidAccounts.deleteByPlaidId(account.plaid_account_id);
      return reply.code(204).send();
    },
  );

  app.delete<{ Params: { itemId: string } }>(
    "/link/items/:itemId",
    async (req, reply) => {
      if (!requireSameOrigin(req, reply)) return;
      const userId = requireUserId(req, reply);
      if (userId === undefined) return;
      const item = plaidItems.getOwned(req.params.itemId, userId);
      if (!item) {
        return reply.code(404).send({ error: "item_not_found" });
      }
      if (item.status === "removed") {
        return reply.code(204).send();
      }

      // Reserve ONE canonical `assets_remove` cleanup slot as the shared per-item
      // lock BEFORE any token/report/item work, and hold it through report
      // cleanup AND the Plaid itemRemove. Released exactly once.
      const reserve = productActionAttempts.reserveAction({
        itemId: item.id,
        action: "assets_remove",
        ownerUserId: userId,
      });
      if (!reserve.ok) {
        const retryAfter = reserve.retryAfter > 0 ? reserve.retryAfter : undefined;
        return reply.code(429).send({ error: "product_action_busy", retryAfter });
      }
      const attemptId = reserve.attempt.id;

      const unconfirmed = () =>
        reply.code(409).send({ error: "unconfirmed_action", attemptId });

      let released = false;
      const release = (state: "ready" | "failed" | "unconfirmed") => {
        if (released) return;
        released = true;
        productActionAttempts.setState(attemptId, userId, state);
      };

      let remainingReportIds: string[] = [];
      try {
        // Decrypt the token FIRST, before any report/SDK work. A bad ciphertext
        // fails here with zero SDK calls; the finally releases the lease.
        const accessToken = decrypt(item.access_token_enc);

        // Best-effort purge of provider asset-report rows before the item itself
        // is removed. The service bounds this (max 60s) and holds our reserved
        // lease untouched, returning only the retained local ids.
        ({ remainingReportIds } = await cleanupAssetReportsForDisconnect(
          userId,
          item.id,
          { heldAttemptId: attemptId },
        ));

        // Re-check the lease AFTER cleanup. If it was lost (expired/finalized),
        // stop now: don't touch the SDK or persist a removal.
        const lease = productActionAttempts.get(attemptId, userId);
        if (lease === undefined || lease.state !== "running") {
          release("unconfirmed");
          return unconfirmed();
        }
        const remainingLease =
          lease.startedAt + ACTION_RUNNING_EXPIRY_MS - Date.now() - 1000;
        if (remainingLease <= 0) {
          release("unconfirmed");
          return unconfirmed();
        }

        const controller = new AbortController();
        const budget = Math.min(30_000, remainingLease);
        const timer = setTimeout(() => controller.abort(), budget);
        try {
          await removeItem(accessToken, {
            signal: controller.signal,
            timeoutMs: budget,
          });
        } finally {
          clearTimeout(timer);
          controller.abort();
        }

        // A late SDK response must not mark the item removed if the lease was
        // finalized/expired while the call was in flight.
        const post = productActionAttempts.get(attemptId, userId);
        if (post === undefined || post.state !== "running") {
          release("unconfirmed");
          return unconfirmed();
        }
        plaidItems.setStatus(item.id, "removed");
        release("ready");
        return reply.send({ ok: true, remainingReportIds });
      } catch (err) {
        if (err instanceof ProductServiceError && err.statusCode === 409) {
          // Cleanup rejected our held lease: it was already finalized. Stop with
          // a fixed unconfirmed 409 and no local state write.
          release("unconfirmed");
          return unconfirmed();
        }
        const code = classifyPlaidError(err);
        if (code === "ITEM_NOT_FOUND" || code === "INVALID_ACCESS_TOKEN") {
          // Provider item is already gone; treat this disconnect as success, but
          // still confirm the lease is running before writing the removal.
          const confirm = productActionAttempts.get(attemptId, userId);
          if (confirm === undefined || confirm.state !== "running") {
            release("unconfirmed");
            return unconfirmed();
          }
          plaidItems.setStatus(item.id, "removed");
          release("ready");
          return reply.send({ ok: true, remainingReportIds });
        }
        if (isAmbiguousRemoveError(err)) {
          // Abort/timeout/5xx after dispatch: provider state is uncertain. Do not
          // fail the item; mark the action unconfirmed and surface a fixed 409.
          release("unconfirmed");
          return unconfirmed();
        }
        // Definitive failure: retain the item and fail the lease so a retry runs.
        release("failed");
        app.log.error({ plaid: safePlaidError(err), itemId: item.id }, "item_remove_failed");
        return reply.code(502).send({ error: "plaid_item_remove_failed", code });
      } finally {
        release("failed");
      }
    },
  );
}

/**
 * True for a provider error whose outcome is genuinely uncertain: a client
 * abort/timeout, or a 5xx response. Such an error must not fail the disconnect -
 * the action is left `unconfirmed` so an exact owner ack can resolve it.
 */
function isAmbiguousRemoveError(err: unknown): boolean {
  if (err !== null && typeof err === "object") {
    const e = err as { name?: string; code?: string };
    if (
      e.name === "AbortError" ||
      e.code === "ABORT_ERR" ||
      e.code === "ECONNABORTED" ||
      e.code === "ETIMEDOUT" ||
      e.code === "ERR_CANCELED" ||
      e.code === "ECONNRESET" ||
      e.code === "EPIPE" ||
      e.code === "ERR_NETWORK"
    ) {
      return true;
    }
  }
  const safe = safePlaidError(err);
  return safe.status !== undefined && safe.status >= 500;
}

function sendFlowError(reply: FastifyReply, err: ProductLinkFlowError): FastifyReply {
  switch (err.code) {
    case "flow_not_found":
      return reply.code(404).send({ error: "flow_not_found" });
    case "flow_expired":
      return reply.code(410).send({ error: "flow_expired" });
    case "flow_already_claimed":
      return reply.code(409).send(
        err.itemId !== undefined && err.itemId !== null
          ? { error: "flow_already_claimed", item_id: err.itemId }
          : { error: "flow_already_claimed" },
      );
    case "item_conflict":
      return reply.code(409).send({ error: "item_conflict" });
    case "item_not_found":
      return reply.code(404).send({ error: "item_not_found" });
    case "reauth_not_ready":
      return reply.code(409).send({ error: "reauth_not_ready" });
    case "invalid_primary":
      return reply.code(400).send({ error: "invalid_primary" });
    case "invalid_dates":
      return reply.code(400).send({ error: "invalid_dates" });
    case "public_token_required":
      return reply.code(400).send({ error: "public_token_required" });
  }
}

/**
 * Parse the runtime-strict `/link/token` body. Absent/empty body is the legacy
 * Transactions-only default; an unknown product, malformed flags, unknown keys
 * or a bad date range are caller errors surfaced as 400s.
 */
function parseNewLinkBody(raw: unknown): NewLinkParse {
  const source = raw === undefined || raw === null ? {} : raw;
  if (typeof source !== "object" || Array.isArray(source)) {
    return { ok: false, code: "invalid_request" };
  }
  const parsed = newLinkBodySchema.safeParse(source);
  if (!parsed.success) {
    const obj = source as Record<string, unknown>;
    if (obj.primaryProduct !== undefined && !isCoreProduct(obj.primaryProduct)) {
      return { ok: false, code: "invalid_primary" };
    }
    return { ok: false, code: "invalid_request" };
  }
  const data = parsed.data;
  const primaryProduct = data.primaryProduct ?? "transactions";
  const enabled = data.enabled ?? defaultFlags();
  if (!isValidFlags(enabled)) {
    return { ok: false, code: "invalid_request" };
  }
  const result: NewLinkParse = {
    ok: true,
    primaryProduct,
    enabled,
  };
  if (data.statements !== undefined) result.statements = data.statements;
  if (data.confirmCost !== undefined) result.confirmCost = data.confirmCost;
  return result;
}
