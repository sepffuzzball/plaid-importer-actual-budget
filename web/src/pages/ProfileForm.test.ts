import { test } from "node:test";
import assert from "node:assert/strict";

import { serverAuth } from "../api";
import { errorText } from "../errors";
import {
  afterMethodSwitch,
  canonicalServerUrl,
  credentialProblem,
  credentialRequired,
  initialAuthMethod,
  isCurrentRequest,
  profileBody,
  resetDiscovery,
  typedCredential,
  type StoredAuth,
} from "./ProfileForm";

const URL_A = "https://budget.example.com";
const URL_B = "https://other.example.com";
const fields = { name: "Home", serverUrl: URL_A, budgetId: "sync-123", encryptionPassword: "" };
const noDefaults = { serverUrl: "", hasServerPassword: false, hasServerApiKey: false };
const allDefaults = { serverUrl: URL_A, hasServerPassword: true, hasServerApiKey: true };
const pwProfile: StoredAuth = { authMethod: "password", serverUrl: URL_A };
const keyProfile: StoredAuth = { authMethod: "apikey", serverUrl: URL_A };

test("afterMethodSwitch: a typed secret and fetched budgets never carry over", () => {
  for (const next of ["password", "apikey"] as const) {
    const reset = afterMethodSwitch(next);
    assert.equal(reset.secret, "");
    assert.equal(reset.budgets, null);
    assert.equal(reset.budgetStatus, "idle");
  }
  // API-key mode opens on manual Sync ID entry; discovery stays optional.
  assert.equal(afterMethodSwitch("apikey").manual, true);
  assert.equal(afterMethodSwitch("password").manual, false);
});

test("resetDiscovery: clears the list and status but keeps the Sync ID, manual mode and inputs", () => {
  const before = {
    generation: 4,
    budgets: [{ syncId: "old-sync", name: "Old server budget" }],
    budgetStatus: "error" as const,
    budgetError: "api_key_required",
    budgetId: "typed-sync-id",
    manual: true,
    secret: "typed-key",
    serverUrl: URL_B,
  };
  const after = resetDiscovery(before);
  assert.equal(after.generation, 5);
  assert.equal(after.budgets, null);
  assert.equal(after.budgetStatus, "idle");
  assert.equal(after.budgetError, null);
  assert.equal(after.budgetId, "typed-sync-id");
  assert.equal(after.manual, true);
  assert.equal(after.secret, "typed-key");
  assert.equal(after.serverUrl, URL_B);
  // Pure: the old state object is untouched.
  assert.equal(before.generation, 4);
});

test("a discovery request started before a URL or credential edit can't apply after it", () => {
  let state = { generation: 0, budgets: null, budgetStatus: "idle" as "idle" | "loading" | "error", budgetError: null as string | null };
  // loadBudgets: a request takes the next generation.
  const request = ++state.generation;
  assert.equal(isCurrentRequest(request, state), true);
  // The user edits the server URL (or credential) while it's in flight.
  state = resetDiscovery(state);
  assert.equal(isCurrentRequest(request, state), false);
  // Each further edit keeps it stale; a fresh load is current again.
  state = resetDiscovery(state);
  assert.equal(isCurrentRequest(request, state), false);
  const fresh = ++state.generation;
  assert.equal(isCurrentRequest(fresh, state), true);
});

test("profileBody: API-key mode sends only serverApiKey", () => {
  const body = profileBody(fields, "apikey", "key-abc");
  assert.equal(body.authMethod, "apikey");
  assert.equal("serverApiKey" in body && body.serverApiKey, "key-abc");
  assert.equal("serverPassword" in body, false);
});

test("profileBody: password mode sends only serverPassword", () => {
  const body = profileBody(fields, "password", "pw");
  assert.equal(body.authMethod, "password");
  assert.equal("serverPassword" in body && body.serverPassword, "pw");
  assert.equal("serverApiKey" in body, false);
});

test("serverAuth: discovery requests never mix credential kinds", () => {
  assert.deepEqual(serverAuth("apikey", "k"), { authMethod: "apikey", serverApiKey: "k" });
  assert.deepEqual(serverAuth("password", "p"), { authMethod: "password", serverPassword: "p" });
  assert.deepEqual(serverAuth("apikey", ""), { authMethod: "apikey", serverApiKey: "" });
});

test("API keys are trimmed; passwords keep their whitespace", () => {
  assert.equal(typedCredential("apikey", "  key  "), "key");
  assert.equal(typedCredential("apikey", " \t "), "");
  assert.equal(typedCredential("password", "  pw  "), "  pw  ");
  assert.deepEqual(serverAuth("apikey", "  key \n"), { authMethod: "apikey", serverApiKey: "key" });
  assert.deepEqual(serverAuth("password", " pw "), { authMethod: "password", serverPassword: " pw " });
});

test("whitespace-only API key counts as blank", () => {
  assert.equal(credentialProblem(null, "apikey", URL_A, "   ", noDefaults), "profile.errServerApiKey");
  assert.equal(credentialProblem(pwProfile, "apikey", URL_A, "  ", allDefaults), "profile.errAuthMethodChange");
  assert.equal(credentialProblem(keyProfile, "apikey", URL_B, " ", allDefaults), "profile.errServerApiKey");
  // A whitespace password is still a password.
  assert.equal(credentialProblem(null, "password", URL_A, "   ", noDefaults), null);
});

test("profileBody: a typed Sync ID is kept as-is, no discovery needed", () => {
  const body = profileBody({ ...fields, budgetId: "manual-sync-id" }, "apikey", "key-abc");
  assert.equal(body.budgetId, "manual-sync-id");
  assert.equal(credentialProblem(null, "apikey", URL_A, "key-abc", noDefaults), null);
});

test("initialAuthMethod: new and legacy profiles default to password", () => {
  assert.equal(initialAuthMethod(null), "password");
  assert.equal(initialAuthMethod({}), "password");
  assert.equal(initialAuthMethod({ authMethod: null }), "password");
  assert.equal(initialAuthMethod({ authMethod: "password" }), "password");
  assert.equal(initialAuthMethod({ authMethod: "apikey" }), "apikey");
});

test("canonicalServerUrl: origin + path, trailing slashes dropped", () => {
  assert.equal(canonicalServerUrl("https://Budget.Example.com/"), "https://budget.example.com");
  assert.equal(canonicalServerUrl("https://budget.example.com:443/actual//"), "https://budget.example.com/actual");
  assert.equal(canonicalServerUrl(" https://budget.example.com/actual?x=1#y "), "https://budget.example.com/actual");
  assert.notEqual(canonicalServerUrl("https://budget.example.com/a"), canonicalServerUrl("https://budget.example.com/b"));
  assert.notEqual(canonicalServerUrl("http://budget.example.com"), canonicalServerUrl("https://budget.example.com"));
});

test("same-method edit on the same server keeps the stored credential", () => {
  assert.equal(credentialRequired(pwProfile, "password", URL_A, noDefaults), false);
  assert.equal(credentialRequired(keyProfile, "apikey", URL_A, noDefaults), false);
  assert.equal(credentialRequired(keyProfile, "apikey", `${URL_A}/`, noDefaults), false);
  assert.equal(credentialProblem(keyProfile, "apikey", URL_A, "", noDefaults), null);
});

test("edited API-key profile pointed at a new server needs a fresh key, env default or not", () => {
  assert.equal(credentialRequired(keyProfile, "apikey", URL_B, allDefaults), true);
  assert.equal(credentialRequired(keyProfile, "apikey", `${URL_A}/sub`, allDefaults), true);
  // Even when the new URL is the configured default server.
  const keyOnB: StoredAuth = { authMethod: "apikey", serverUrl: URL_B };
  assert.equal(credentialProblem(keyOnB, "apikey", URL_A, "", allDefaults), "profile.errServerApiKey");
  assert.equal(credentialProblem(keyProfile, "apikey", URL_B, "new-key", allDefaults), null);
  // Password profiles keep their existing behaviour on a URL change.
  assert.equal(credentialRequired(pwProfile, "password", URL_B, noDefaults), false);
});

test("switching method needs a fresh credential, even with env defaults", () => {
  assert.equal(credentialRequired(pwProfile, "apikey", URL_A, allDefaults), true);
  assert.equal(credentialRequired(keyProfile, "password", URL_A, allDefaults), true);
  assert.equal(credentialProblem(pwProfile, "apikey", URL_A, "", allDefaults), "profile.errAuthMethodChange");
  assert.equal(credentialProblem(keyProfile, "password", URL_A, "", allDefaults), "profile.errAuthMethodChange");
  assert.equal(credentialProblem(pwProfile, "apikey", URL_A, "key", allDefaults), null);
});

test("new profile: env API key only covers the configured server", () => {
  assert.equal(credentialRequired(null, "apikey", URL_A, allDefaults), false);
  assert.equal(credentialRequired(null, "apikey", `${URL_A}/`, allDefaults), false);
  assert.equal(credentialRequired(null, "apikey", URL_B, allDefaults), true);
  assert.equal(credentialProblem(null, "apikey", URL_B, "", allDefaults), "profile.errServerApiKey");
  // No configured server URL: the env key can't apply anywhere.
  assert.equal(credentialRequired(null, "apikey", URL_A, { ...allDefaults, serverUrl: "" }), true);
  // Password defaults are unchanged (any URL).
  assert.equal(credentialRequired(null, "password", URL_B, allDefaults), false);
  assert.equal(credentialProblem(null, "password", URL_A, "", noDefaults), "profile.errServerPw");
});

test("errorText: api_key_required maps to the API-key message", () => {
  const t = (key: string) => (key === "profile.errServerApiKey" ? "Server API key is required." : key);
  assert.equal(errorText(t, "api_key_required"), "Server API key is required.");
});
