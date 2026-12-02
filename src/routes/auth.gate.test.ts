import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid-importer-auth-gate-test-"));

// The module imports the config singleton (validates env) and the DB client.
process.env.APP_URL ??= "http://localhost:8080";
process.env.APP_USER ??= "test";
process.env.APP_PASSWORD ??= "test";
process.env.SESSION_SECRET ??= "x".repeat(32);
process.env.PLAID_CLIENT_ID ??= "test";
process.env.PLAID_SECRET ??= "test";
process.env.TOKEN_ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
process.env.DATABASE_PATH = path.join(tmpDir, "test.db");
process.env.ACTUAL_CACHE_DIR = path.join(tmpDir, "actual-cache");

const { decideRegistration } = await import("./auth.js");

const base = {
  username: "alice",
  password: "pw",
  submittedSecret: "",
  expectedSecret: undefined as string | undefined,
  usernameTaken: false,
};

test("first-user bootstrap: open registration, first user is admin", () => {
  const d = decideRegistration({ ...base, usersExist: false });
  assert.deepEqual(d, { ok: true, role: "admin" });
});

test("gated: once users exist, missing/wrong secret is rejected with 403", () => {
  assert.deepEqual(
    decideRegistration({ ...base, usersExist: true, expectedSecret: "letmein", submittedSecret: "" }),
    { ok: false, status: 403, error: "register.errSecret" },
  );
  assert.deepEqual(
    decideRegistration({ ...base, usersExist: true, expectedSecret: "letmein", submittedSecret: "nope" }),
    { ok: false, status: 403, error: "register.errSecret" },
  );
});

test("gated: no secret configured means nobody can register", () => {
  const d = decideRegistration({ ...base, usersExist: true, expectedSecret: undefined, submittedSecret: "anything" });
  assert.equal(d.ok, false);
  assert.equal(d.ok === false && d.status, 403);
});

test("gated: correct secret creates a member", () => {
  const d = decideRegistration({
    ...base,
    usersExist: true,
    expectedSecret: "letmein",
    submittedSecret: "letmein",
  });
  assert.deepEqual(d, { ok: true, role: "member" });
});

test("missing username or password is a 400", () => {
  assert.equal(decideRegistration({ ...base, usersExist: false, username: "" }).ok, false);
  assert.equal(decideRegistration({ ...base, usersExist: false, password: "" }).ok, false);
});

test("duplicate username is a 409 (even with a valid secret)", () => {
  const d = decideRegistration({
    ...base,
    usersExist: true,
    expectedSecret: "letmein",
    submittedSecret: "letmein",
    usernameTaken: true,
  });
  assert.deepEqual(d, { ok: false, status: 409, error: "register.errTaken" });
});
