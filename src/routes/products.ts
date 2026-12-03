/**
 * Authenticated, owner-scoped product API.
 *
 * Every route answers only through `productService` (an injectable dependency so
 * tests never hit a live Plaid connection) and never leaks a Plaid access token
 * or an asset-report token. All state-changing requests (PUT/POST) are guarded
 * by `requireSameOrigin`; GET requests rely on the global auth pre-handler.
 * Sensitive JSON and PDF responses carry `Cache-Control: no-store` so a
 * credential-bearing payload is never reused across users.
 */

import type { FastifyInstance, FastifyReply } from "fastify";

import { requireAdmin, requireUserId } from "../auth/middleware.js";
import { requireSameOrigin } from "../auth/sameOrigin.js";
import { safePlaidError } from "../plaid/errors.js";
import { PRODUCT_IDS, type ProductFlags } from "../products/catalog.js";
import {
  productService,
  ProductServiceError,
  type ProductService,
} from "../products/service.js";

const PDF_FILENAME_FALLBACK = "file.pdf";

/**
 * Strict parse of a `{ enabled: ProductFlags }` request envelope. Only exactly
 * the nine catalog product ids are accepted, each as a boolean; any extra key,
 * missing key or non-boolean value is rejected before a provider call.
 */
function parseEnabledBody(
  body: unknown,
): { ok: true; flags: ProductFlags } | { ok: false } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false };
  }
  const record = body as Record<string, unknown>;
  const enabled = record.enabled;
  if (typeof enabled !== "object" || enabled === null || Array.isArray(enabled)) {
    return { ok: false };
  }
  const flags = enabled as Record<string, unknown>;

  const keys = Object.keys(flags).sort();
  const expected = [...PRODUCT_IDS].sort();
  if (keys.length !== expected.length) return { ok: false };
  for (let i = 0; i < expected.length; i++) {
    if (keys[i] !== expected[i]) return { ok: false };
  }
  for (const id of PRODUCT_IDS) {
    if (typeof flags[id] !== "boolean") return { ok: false };
  }
  return { ok: true, flags: flags as ProductFlags };
}

/** Map typed service errors to HTTP; re-throws unknown errors for the caller. */
function sendServiceError(reply: FastifyReply, err: unknown): FastifyReply | undefined {
  if (err instanceof ProductServiceError) {
    const body: Record<string, unknown> = { error: err.code };
    if (err.requestId !== undefined) body.requestId = err.requestId;
    if (err.hint !== undefined) body.hint = err.hint;
    if (err.retryAfter !== undefined) reply.header("retry-after", String(err.retryAfter));
    return reply.code(err.statusCode).send(body);
  }
  throw err;
}

export function registerProductRoutes(
  app: FastifyInstance,
  deps: { service?: ProductService } = {},
): void {
  const service = deps.service ?? productService;

  app.get("/api/products/config", async (_req, reply) => {
    const userId = requireUserId(_req, reply);
    if (userId === undefined) return;
    reply.header("cache-control", "no-store");
    reply.header("pragma", "no-cache");
    return reply.send(service.getConfig());
  });

  app.put("/api/products/config", async (req, reply) => {
    if (!requireSameOrigin(req, reply)) return;
    if (!requireAdmin(req, reply)) return;

    const parsed = parseEnabledBody(req.body);
    if (!parsed.ok) {
      return reply.code(400).send({ error: "invalid_product_flags" });
    }
    reply.header("cache-control", "no-store");
    reply.header("pragma", "no-cache");
    try {
      return reply.send(service.updateConfig(parsed.flags));
    } catch (err) {
      const sent = sendServiceError(reply, err);
      if (sent) return sent;
      app.log.error({ plaid: safePlaidError(err) }, "product_config_update_failed");
      return reply.code(500).send({ error: "product_config_failed" });
    }
  });

  app.get<{ Params: { itemId: string } }>(
    "/api/products/items/:itemId",
    async (req, reply) => {
      const userId = requireUserId(req, reply);
      if (userId === undefined) return;
      reply.header("cache-control", "no-store");
      reply.header("pragma", "no-cache");
      try {
        return reply.send(service.getItemView(req.params.itemId, userId));
      } catch (err) {
        const sent = sendServiceError(reply, err);
        if (sent) return sent;
        app.log.error(
          { plaid: safePlaidError(err), itemId: req.params.itemId },
          "product_item_get_failed",
        );
        return reply.code(500).send({ error: "product_item_failed" });
      }
    },
  );

  app.put<{ Params: { itemId: string } }>(
    "/api/products/items/:itemId",
    async (req, reply) => {
      if (!requireSameOrigin(req, reply)) return;
      const userId = requireUserId(req, reply);
      if (userId === undefined) return;

      const parsed = parseEnabledBody(req.body);
      if (!parsed.ok) {
        return reply.code(400).send({ error: "invalid_product_flags" });
      }
      reply.header("cache-control", "no-store");
      reply.header("pragma", "no-cache");
      try {
        return reply.send(
          service.updateItemPolicy(req.params.itemId, userId, parsed.flags),
        );
      } catch (err) {
        const sent = sendServiceError(reply, err);
        if (sent) return sent;
        app.log.error(
          { plaid: safePlaidError(err), itemId: req.params.itemId },
          "product_item_update_failed",
        );
        return reply.code(500).send({ error: "product_item_failed" });
      }
    },
  );

  app.post<{ Params: { itemId: string; action: string } }>(
    "/api/products/items/:itemId/actions/:action",
    async (req, reply) => {
      if (!requireSameOrigin(req, reply)) return;
      const userId = requireUserId(req, reply);
      if (userId === undefined) return;

      reply.header("cache-control", "no-store");
      reply.header("pragma", "no-cache");
      const result = await service.runAction(
        req.params.action,
        req.params.itemId,
        userId,
        req.body,
      );

      if (result.pdf !== undefined) {
        reply.header("content-type", "application/pdf");
        reply.header(
          "content-disposition",
          `attachment; filename="${result.pdfFilename ?? PDF_FILENAME_FALLBACK}"`,
        );
        return reply.code(result.statusCode).send(result.pdf);
      }

      if (result.retryAfter !== undefined) {
        reply.header("retry-after", String(result.retryAfter));
      }
      return reply.code(result.statusCode).send(result.body ?? {});
    },
  );

  app.post<{ Params: { itemId: string; attemptId: string } }>(
    "/api/products/items/:itemId/attempts/:attemptId/acknowledge",
    async (req, reply) => {
      if (!requireSameOrigin(req, reply)) return;
      const userId = requireUserId(req, reply);
      if (userId === undefined) return;

      reply.header("cache-control", "no-store");
      reply.header("pragma", "no-cache");
      try {
        const result = service.acknowledgeAttempt(
          req.params.attemptId,
          req.params.itemId,
          userId,
          req.body,
        );
        return reply.send(result);
      } catch (err) {
        const sent = sendServiceError(reply, err);
        if (sent) return sent;
        app.log.error(
          { plaid: safePlaidError(err), attemptId: req.params.attemptId },
          "product_acknowledge_failed",
        );
        return reply.code(500).send({ error: "product_acknowledge_failed" });
      }
    },
  );
}

/** Convenience export so server.ts can register with the default service. */
export const __parseEnabledBody = parseEnabledBody;
