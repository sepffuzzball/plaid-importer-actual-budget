import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import Fastify from "fastify";

process.env.APP_URL ??= "http://localhost:8080";
process.env.APP_USER ??= "test";
process.env.APP_PASSWORD ??= "test";
process.env.SESSION_SECRET ??= "x".repeat(32);
process.env.PLAID_CLIENT_ID ??= "test";
process.env.PLAID_SECRET ??= "test";
process.env.TOKEN_ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
process.env.ACTUAL_SERVER_URL ??= "https://budget.example.com";
process.env.ACTUAL_SERVER_PASSWORD ??= "pw";

const { requireSameOrigin } = await import("./sameOrigin.js");

function testApp() {
  const app = Fastify();
  app.post("/guard", async (req, reply) => {
    if (!requireSameOrigin(req, reply)) return;
    return reply.send({ ok: true });
  });
  return app;
}

test("same-origin: matching Origin is allowed", async () => {
  const app = testApp();
  const res = await app.inject({
    method: "POST",
    url: "/guard",
    headers: { origin: "http://localhost:8080" },
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true });
  await app.close();
});

test("same-origin: matching Referer is accepted when Origin is absent", async () => {
  const app = testApp();
  const res = await app.inject({
    method: "POST",
    url: "/guard",
    headers: { referer: "http://localhost:8080/some/path" },
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true });
  await app.close();
});

test("same-origin: cross-site Origin is rejected with 403", async () => {
  const app = testApp();
  const res = await app.inject({
    method: "POST",
    url: "/guard",
    headers: { origin: "https://evil.example" },
  });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json(), { error: "cross_origin" });
  await app.close();
});

test("same-origin: no Origin and no Referer is rejected with 403", async () => {
  const app = testApp();
  const res = await app.inject({ method: "POST", url: "/guard" });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json(), { error: "cross_origin" });
  await app.close();
});

test("same-origin: malformed Referer is rejected with 403", async () => {
  const app = testApp();
  const res = await app.inject({
    method: "POST",
    url: "/guard",
    headers: { referer: "not a url ://" },
  });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json(), { error: "cross_origin" });
  await app.close();
});

test("same-origin: blank Origin falls back to a valid Referer", async () => {
  const app = testApp();
  const res = await app.inject({
    method: "POST",
    url: "/guard",
    headers: { origin: "", referer: "http://localhost:8080/x" },
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true });
  await app.close();
});
