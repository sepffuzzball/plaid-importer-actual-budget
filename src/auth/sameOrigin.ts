import type { FastifyReply, FastifyRequest } from "fastify";

import { config } from "../config.js";

/**
 * Same-origin guard for Link state-changing requests.
 *
 * Cross-site (POST/DELETE) requests to the Link API must originate from the
 * configured APP_URL origin. A browser sends an `Origin` header on such
 * requests; when it is absent (some non-browser clients) the `Referer` header
 * is accepted instead. A request with neither header, or with a header that
 * does not match the APP_URL origin, is rejected with 403 before any upstream
 * provider call or DB write.
 *
 * Returns `true` when the request is allowed, otherwise answers 403 and
 * returns `false` so the caller can stop immediately.
 */
export function requireSameOrigin(req: FastifyRequest, reply: FastifyReply): boolean {
  const allowed = new URL(config.APP_URL).origin;
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin.length > 0) {
    if (origin === allowed) return true;
    reply.code(403).send({ error: "cross_origin" });
    return false;
  }
  const referer = req.headers.referer;
  if (typeof referer === "string" && referer.length > 0) {
    let refererOrigin: string;
    try {
      refererOrigin = new URL(referer).origin;
    } catch {
      reply.code(403).send({ error: "cross_origin" });
      return false;
    }
    if (refererOrigin === allowed) return true;
  }
  reply.code(403).send({ error: "cross_origin" });
  return false;
}
