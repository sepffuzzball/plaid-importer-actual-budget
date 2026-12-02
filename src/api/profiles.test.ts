import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid-importer-api-profiles-test-"));

process.env.APP_URL ??= "http://localhost:8080";
process.env.APP_USER ??= "test";
process.env.APP_PASSWORD ??= "test";
process.env.SESSION_SECRET ??= "x".repeat(32);
process.env.PLAID_CLIENT_ID ??= "test";
process.env.PLAID_SECRET ??= "test";
process.env.ACTUAL_SERVER_URL ??= "https://budget.example.com";
process.env.ACTUAL_SERVER_PASSWORD ??= "";
process.env.ACTUAL_SERVER_API_KEY ??= "";
process.env.TOKEN_ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
process.env.DATABASE_PATH = path.join(tmpDir, "test.db");
process.env.ACTUAL_CACHE_DIR = path.join(tmpDir, "actual-cache");

const { runMigrations } = await import("../db/migrate.js");
const { users, profiles } = await import("../db/queries.js");
const { decrypt, encrypt } = await import("../crypto/tokens.js");
const { config } = await import("../config.js");
const { createProfile, updateProfile, profileFormFor } = await import("./profiles.js");

runMigrations();

const userId = users.create({ username: "owner", passwordHash: "x", role: "admin" });

const base = { name: "Home", serverUrl: "https://budget.example.com", budgetId: "sync-1" };

function decodedCredential(profileId: number): string {
  const p = profiles.getOwned(profileId, userId);
  assert.ok(p, "profile exists");
  return decrypt(p.server_password_enc);
}

test("create: password mode stores an encrypted credential and auth_method password", async () => {
  const res = await createProfile(userId, { ...base, serverPassword: "pw-secret" });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const p = profiles.getOwned(res.id, userId)!;
  assert.equal(p.auth_method, "password");
  assert.notEqual(p.server_password_enc, "pw-secret", "stored ciphertext, not plaintext");
  assert.equal(decodedCredential(res.id), "pw-secret");
});

test("create: API-key mode stores an encrypted key and auth_method apikey", async () => {
  const res = await createProfile(userId, {
    ...base,
    name: "Keyed",
    budgetId: "sync-2",
    authMethod: "apikey",
    serverApiKey: "KEY-SENTINEL",
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const p = profiles.getOwned(res.id, userId)!;
  assert.equal(p.auth_method, "apikey");
  assert.notEqual(p.server_password_enc, "KEY-SENTINEL");
  assert.equal(decodedCredential(res.id), "KEY-SENTINEL");
});

test("create: rejects a non-blank password when API-key mode is selected", async () => {
  const res = await createProfile(userId, {
    ...base,
    name: "Mismatch",
    budgetId: "sync-3",
    authMethod: "apikey",
    serverPassword: "pw",
    serverApiKey: "key",
  });
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.error, "profile.errAuthMethodChange");
});

test("create: rejects a non-blank API key when password mode is selected", async () => {
  const res = await createProfile(userId, {
    ...base,
    name: "Mismatch2",
    budgetId: "sync-4",
    serverPassword: "pw",
    serverApiKey: "key",
  });
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.error, "profile.errAuthMethodChange");
});

test("create: API-key mode with no key and no env default errors errServerApiKey", async () => {
  const res = await createProfile(userId, {
    ...base,
    name: "NoKey",
    budgetId: "sync-5",
    authMethod: "apikey",
  });
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.error, "profile.errServerApiKey");
});

test("create: password mode with no password and no env default errors errServerPw", async () => {
  const res = await createProfile(userId, { ...base, name: "NoPw", budgetId: "sync-6" });
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.error, "profile.errServerPw");
});

test("create: same-mode env default applies, and the other env var is never used", async () => {
  const savedPw = config.ACTUAL_SERVER_PASSWORD;
  const savedKey = config.ACTUAL_SERVER_API_KEY;
  config.ACTUAL_SERVER_PASSWORD = "ENV_PW_FALLBACK";
  config.ACTUAL_SERVER_API_KEY = "ENV_KEY_FALLBACK";
  try {
    // Password-mode create with a blank password may use ACTUAL_SERVER_PASSWORD.
    const pwRes = await createProfile(userId, { ...base, name: "EnvPw", budgetId: "sync-7" });
    assert.equal(pwRes.ok, true);
    if (pwRes.ok) assert.equal(decodedCredential(pwRes.id), "ENV_PW_FALLBACK");

    // API-key-mode create with a blank key may use ACTUAL_SERVER_API_KEY.
    const keyRes = await createProfile(userId, {
      ...base,
      name: "EnvKey",
      budgetId: "sync-8",
      authMethod: "apikey",
    });
    assert.equal(keyRes.ok, true);
    if (keyRes.ok) assert.equal(decodedCredential(keyRes.id), "ENV_KEY_FALLBACK");
  } finally {
    config.ACTUAL_SERVER_PASSWORD = savedPw;
    config.ACTUAL_SERVER_API_KEY = savedKey;
  }
});

test("update: same-mode blank credential preserves the stored encrypted blob", async () => {
  const res = await createProfile(userId, { ...base, name: "Preserve", budgetId: "sync-9", serverPassword: "original" });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const encryptedBefore = profiles.getOwned(res.id, userId)!.server_password_enc;

  const upd = await updateProfile(userId, res.id, {
    ...base,
    name: "Preserve Renamed",
    budgetId: "sync-9",
    serverPassword: "",
  });
  assert.equal(upd.ok, true);
  const p = profiles.getOwned(res.id, userId)!;
  assert.equal(p.server_password_enc, encryptedBefore, "blank credential keeps stored ciphertext");
  assert.equal(p.auth_method, "password");
  assert.equal(decodedCredential(res.id), "original");
});

test("update: same-mode non-blank credential overwrites the stored blob", async () => {
  const res = await createProfile(userId, { ...base, name: "Overwrite", budgetId: "sync-10", serverPassword: "old" });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  await updateProfile(userId, res.id, { ...base, name: "Overwrite", budgetId: "sync-10", serverPassword: "new" });
  assert.equal(decodedCredential(res.id), "new");
});

test("update: switching to API-key requires a fresh key, and a blank key is rejected", async () => {
  const res = await createProfile(userId, { ...base, name: "Switch", budgetId: "sync-11", serverPassword: "old-pw" });
  assert.equal(res.ok, true);
  if (!res.ok) return;

  const missing = await updateProfile(userId, res.id, {
    ...base,
    name: "Switch",
    budgetId: "sync-11",
    authMethod: "apikey",
    serverApiKey: "",
  });
  assert.equal(missing.ok, false);
  if (missing.ok) return;
  assert.equal(missing.error, "profile.errAuthMethodChange");

  const ok = await updateProfile(userId, res.id, {
    ...base,
    name: "Switch",
    budgetId: "sync-11",
    authMethod: "apikey",
    serverApiKey: "NEW_KEY",
  });
  assert.equal(ok.ok, true);
  const p = profiles.getOwned(res.id, userId)!;
  assert.equal(p.auth_method, "apikey");
  assert.equal(decodedCredential(res.id), "NEW_KEY");
});

test("update: switching to password requires a fresh password, never reuses the old encrypted secret", async () => {
  const res = await createProfile(userId, {
    ...base,
    name: "SwitchBack",
    budgetId: "sync-12",
    authMethod: "apikey",
    serverApiKey: "OLD_KEY",
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const ok = await updateProfile(userId, res.id, {
    ...base,
    name: "SwitchBack",
    budgetId: "sync-12",
    authMethod: "password",
    serverPassword: "FRESH_PW",
  });
  assert.equal(ok.ok, true);
  const p = profiles.getOwned(res.id, userId)!;
  assert.equal(p.auth_method, "password");
  assert.equal(decodedCredential(res.id), "FRESH_PW");
});

test("update: omitted method on an API-key profile rejects a stray password, preserves the key", async () => {
  const res = await createProfile(userId, {
    ...base,
    name: "OmitMode",
    budgetId: "sync-13",
    serverPassword: "",
    authMethod: "apikey",
    serverApiKey: "KEEP_KEY",
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;

  // Omitted authMethod resolves to the stored 'apikey'; a non-blank password is
  // the wrong mode and must be rejected rather than switching/overwriting.
  const reject = await updateProfile(userId, res.id, {
    ...base,
    name: "OmitMode",
    budgetId: "sync-13",
    serverPassword: "stray-pw",
  });
  assert.equal(reject.ok, false);
  if (reject.ok) return;
  assert.equal(reject.error, "profile.errAuthMethodChange");

  // Omitted method + blank credentials keeps the key unchanged.
  const keep = await updateProfile(userId, res.id, {
    ...base,
    name: "OmitMode",
    budgetId: "sync-13",
    serverPassword: "",
    serverApiKey: "",
  });
  assert.equal(keep.ok, true);
  assert.equal(decodedCredential(res.id), "KEEP_KEY");
});

test("profileFormFor: never exposes plaintext or an encrypted secret", async () => {
  const res = await createProfile(userId, { ...base, name: "NoLeak", budgetId: "sync-14", serverPassword: "visible?" });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const form = profileFormFor(userId, res.id)!;
  assert.deepEqual(Object.keys(form.profile!).sort(), ["authMethod", "budgetId", "id", "name", "serverUrl"]);
  assert.equal(form.profile!.authMethod, "password");
  assert.equal("serverPassword" in form.profile!, false);
  assert.equal("server_password_enc" in form.profile!, false);
  assert.deepEqual(Object.keys(form.defaults).sort(), ["hasServerApiKey", "hasServerPassword", "serverUrl"]);
});

test("create: env API-key fallback is applied only when the server matches ACTUAL_SERVER_URL", async () => {
  const savedUrl = config.ACTUAL_SERVER_URL;
  const savedKey = config.ACTUAL_SERVER_API_KEY;
  config.ACTUAL_SERVER_URL = "https://expected.example";
  config.ACTUAL_SERVER_API_KEY = "ENV_KEY_ONLY";
  try {
    // Matching server (canonicalized: trailing slash and path are normalized).
    const ok = await createProfile(userId, {
      ...base,
      name: "MatchEnv",
      budgetId: "sync-15",
      serverUrl: "https://expected.example/",
      authMethod: "apikey",
    });
    assert.equal(ok.ok, true);
    if (ok.ok) assert.equal(decodedCredential(ok.id), "ENV_KEY_ONLY");

    // Different server, no explicit key → key-required, never the env key.
    const mismatch = await createProfile(userId, {
      ...base,
      name: "MismatchEnv",
      budgetId: "sync-16",
      serverUrl: "https://other.example",
      authMethod: "apikey",
    });
    assert.equal(mismatch.ok, false);
    if (mismatch.ok) return;
    assert.equal(mismatch.error, "profile.errServerApiKey");

    // A raw-prefix lookalike must NOT match: origin differs.
    const lookalike = await createProfile(userId, {
      ...base,
      name: "Lookalike",
      budgetId: "sync-17",
      serverUrl: "https://expected.example.evil",
      authMethod: "apikey",
    });
    assert.equal(lookalike.ok, false);
    if (lookalike.ok) return;
    assert.equal(lookalike.error, "profile.errServerApiKey");
  } finally {
    config.ACTUAL_SERVER_URL = savedUrl;
    config.ACTUAL_SERVER_API_KEY = savedKey;
  }
});

test("create: a whitespace-only API key counts as blank (never silently accepted)", async () => {
  // No env key configured here, so a whitespace-only key must fail.
  const res = await createProfile(userId, {
    ...base,
    name: "BlankKey",
    budgetId: "sync-18",
    authMethod: "apikey",
    serverApiKey: "   ",
  });
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.error, "profile.errServerApiKey");
});

test("update: same-mode whitespace-only API-key edit keeps the stored ciphertext", async () => {
  const res = await createProfile(userId, {
    ...base,
    name: "KeepWhitespace",
    budgetId: "sync-19",
    authMethod: "apikey",
    serverApiKey: "STORED_KEY",
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const encryptedBefore = profiles.getOwned(res.id, userId)!.server_password_enc;

  const upd = await updateProfile(userId, res.id, {
    ...base,
    name: "KeepWhitespace",
    budgetId: "sync-19",
    authMethod: "apikey",
    serverApiKey: " \t ",
  });
  assert.equal(upd.ok, true);
  assert.equal(profiles.getOwned(res.id, userId)!.server_password_enc, encryptedBefore);
  assert.equal(decodedCredential(res.id), "STORED_KEY");
});

test("update: switching to API-key with a whitespace-only key fails even when an env default exists", async () => {
  const savedUrl = config.ACTUAL_SERVER_URL;
  const savedKey = config.ACTUAL_SERVER_API_KEY;
  config.ACTUAL_SERVER_URL = "https://budget.example.com";
  config.ACTUAL_SERVER_API_KEY = "ENV_KEY_FALLBACK";
  try {
    const res = await createProfile(userId, { ...base, name: "SwitchWs", budgetId: "sync-20", serverPassword: "pw" });
    assert.equal(res.ok, true);
    if (!res.ok) return;

    const missing = await updateProfile(userId, res.id, {
      ...base,
      name: "SwitchWs",
      budgetId: "sync-20",
      authMethod: "apikey",
      serverApiKey: "  ",
    });
    assert.equal(missing.ok, false);
    if (missing.ok) return;
    // A fresh key is required to switch; the env default is not used.
    assert.equal(missing.error, "profile.errAuthMethodChange");
  } finally {
    config.ACTUAL_SERVER_URL = savedUrl;
    config.ACTUAL_SERVER_API_KEY = savedKey;
  }
});

test("update: moving an API-key profile to a changed server requires a fresh explicit key", async () => {
  const res = await createProfile(userId, {
    ...base,
    name: "MoveKey",
    budgetId: "sync-21",
    serverUrl: "https://budget.example.com",
    authMethod: "apikey",
    serverApiKey: "OLD_KEY",
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;

  // Same mode, but a different canonical endpoint: the stored key must not be
  // sent to the new server, so a blank key is rejected.
  const blank = await updateProfile(userId, res.id, {
    ...base,
    name: "MoveKey",
    budgetId: "sync-21",
    serverUrl: "https://new.example",
    authMethod: "apikey",
    serverApiKey: "",
  });
  assert.equal(blank.ok, false);
  if (blank.ok) return;
  assert.equal(blank.error, "profile.errServerApiKey");

  // A fresh explicit key against the new endpoint is accepted.
  const fresh = await updateProfile(userId, res.id, {
    ...base,
    name: "MoveKey",
    budgetId: "sync-21",
    serverUrl: "https://new.example",
    authMethod: "apikey",
    serverApiKey: "FRESH_KEY",
  });
  assert.equal(fresh.ok, true);
  assert.equal(decodedCredential(res.id), "FRESH_KEY");
});

test("update: re-reads the row after validation and 404s if it was deleted", async () => {
  const res = await createProfile(userId, { ...base, name: "Gone", budgetId: "sync-22", serverPassword: "pw" });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const id = res.id;

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const validate = async () => {
    await gate;
  };

  const pending = updateProfile(userId, id, { ...base, name: "Gone", budgetId: "sync-22", serverPassword: "pw" }, validate);
  await Promise.resolve();
  // Concurrent deletion after validation started.
  profiles.remove(id);
  release();
  const out = await pending;
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.error, "not_found");
});

test("update: a blank edit does not reinterpret a credential after a concurrent method switch", async () => {
  const res = await createProfile(userId, { ...base, name: "Race", budgetId: "sync-23", serverPassword: "PW_ORIG" });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const id = res.id;

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const validate = async () => {
    await gate;
  };

  // A blank edit, no authMethod: it must derive the current method from the row.
  const pending = updateProfile(
    userId,
    id,
    { ...base, name: "Race", budgetId: "sync-23", serverPassword: "", serverApiKey: "" },
    validate,
  );
  await Promise.resolve();
  // Concurrently the row is switched to API-key mode by another writer.
  profiles.update(id, {
    name: "Race",
    serverUrl: base.serverUrl,
    budgetId: "sync-23",
    authMethod: "apikey",
    serverPasswordEnc: encrypt("KEY_B"),
  });
  release();
  const out = await pending;
  assert.equal(out.ok, true);
  const p = profiles.getOwned(id, userId)!;
  assert.equal(p.auth_method, "apikey", "blank edit must not revert the concurrent switch");
  assert.equal(decodedCredential(id), "KEY_B", "blank edit must keep the newly stored key");
});

test("profileFormFor: a whitespace-only ACTUAL_SERVER_API_KEY does not advertise hasServerApiKey", () => {
  const saved = config.ACTUAL_SERVER_API_KEY;
  try {
    // A real key advertises the API-key default.
    config.ACTUAL_SERVER_API_KEY = "ENV_KEY";
    assert.equal(profileFormFor(userId, null)!.defaults.hasServerApiKey, true);

    // A whitespace-only key is treated as absent.
    config.ACTUAL_SERVER_API_KEY = "   ";
    assert.equal(profileFormFor(userId, null)!.defaults.hasServerApiKey, false);
  } finally {
    config.ACTUAL_SERVER_API_KEY = saved;
  }
});
