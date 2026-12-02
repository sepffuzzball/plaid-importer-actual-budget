import { test } from "node:test";
import assert from "node:assert/strict";

import { canonicalServerUrl, sameActualServerUrl, resolveApiKey } from "./serverUrl.js";

test("canonicalServerUrl: keeps only origin + path, strips trailing slashes and query", () => {
  assert.equal(canonicalServerUrl("https://x.example"), "https://x.example");
  assert.equal(canonicalServerUrl("https://x.example/"), "https://x.example");
  assert.equal(canonicalServerUrl("https://x.example/base/"), "https://x.example/base");
  assert.equal(canonicalServerUrl("https://x.example/base/thing"), "https://x.example/base/thing");
  // Query strings and fragments are ignored for comparison.
  assert.equal(canonicalServerUrl("https://x.example/base?q=1#frag"), "https://x.example/base");
  // Whitespace is trimmed.
  assert.equal(canonicalServerUrl("  https://x.example/base  "), "https://x.example/base");
  // A raw-prefix lookalike keeps its own host.
  assert.equal(canonicalServerUrl("https://x.example.evil"), "https://x.example.evil");
  // Unparseable input is returned as-is (trailing slashes stripped).
  assert.equal(canonicalServerUrl("not a url/"), "not a url");
});

test("sameActualServerUrl: matches only the exact origin + normalized path", () => {
  assert.equal(sameActualServerUrl("https://x.example", "https://x.example"), true);
  assert.equal(sameActualServerUrl("https://x.example", "https://x.example/"), true);
  assert.equal(sameActualServerUrl("https://x.example/base", "https://x.example/base/"), true);
  assert.equal(sameActualServerUrl("https://x.example/base", "https://x.example/base?q=1"), true);
  assert.equal(sameActualServerUrl("https://x.example", "https://x.example.evil"), false);
  assert.equal(sameActualServerUrl("https://x.example", "https://y.example"), false);
  assert.equal(sameActualServerUrl("https://x.example/base", "https://x.example/base2"), false);
});

test("resolveApiKey: a wrong-mode credential is rejected before anything else", () => {
  assert.deepEqual(
    resolveApiKey({
      requestKey: "key",
      serverUrl: "https://x.example",
      envKey: "env",
      envUrl: "https://x.example",
      wrongMode: true,
    }),
    { ok: false, reason: "wrong_mode" },
  );
});

test("resolveApiKey: an explicit nonblank key always wins, for any validated server", () => {
  assert.deepEqual(
    resolveApiKey({
      requestKey: "  EXPLICIT  ",
      serverUrl: "https://anything.example",
      envKey: "env",
      envUrl: "https://other.example",
      wrongMode: false,
    }),
    { ok: true, key: "EXPLICIT" },
  );
});

test("resolveApiKey: env key is used only when the requested server matches the env URL", () => {
  // Match: canonicalized (trailing slash / query ignored).
  assert.deepEqual(
    resolveApiKey({
      requestKey: "",
      serverUrl: "https://x.example/base",
      envKey: "  ENV_KEY  ",
      envUrl: "https://x.example/base?q=1",
      wrongMode: false,
    }),
    { ok: true, key: "ENV_KEY" },
  );
  // Mismatch: same prefix, different host.
  assert.deepEqual(
    resolveApiKey({
      requestKey: "",
      serverUrl: "https://x.example.evil",
      envKey: "ENV_KEY",
      envUrl: "https://x.example",
      wrongMode: false,
    }),
    { ok: false, reason: "key_required" },
  );
});

test("resolveApiKey: a blank or whitespace-only key never falls back silently", () => {
  assert.deepEqual(
    resolveApiKey({
      requestKey: "   ",
      serverUrl: "https://x.example",
      envKey: "",
      envUrl: "https://x.example",
      wrongMode: false,
    }),
    { ok: false, reason: "key_required" },
  );
});
