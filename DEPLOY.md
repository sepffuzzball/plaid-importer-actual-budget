# Running plaid-importer in production

This covers running the app from its prebuilt container image. You need a
container host, an [Actual Budget](https://actualbudget.org/) server, and your
own Plaid **production** credentials.

## HTTPS is expected (Plaid OAuth)

Plaid's OAuth banks redirect back to a **callback URL that must be HTTPS**
(`PLAID_REDIRECT_URI`, normally `${APP_URL}/link/oauth-return`, registered in
your Plaid dashboard). So serve the app over HTTPS.

If the app is **not** reachable over HTTPS, OAuth institutions (most large US
banks: Chase, Bank of America, Wells Fargo, Capital One, etc.) cannot be linked.
Only **non-OAuth** institutions still work: those Plaid links via direct
credential entry (you type the bank username/password into Plaid Link) rather
than redirecting to the bank. Many smaller banks and credit unions fall here.

## Image

```bash
docker pull ghcr.io/sepffuzzball/plaid-importer-actual-budget:feat-actual-api-key
```

This fork publishes its image to GitHub Container Registry at
`ghcr.io/sepffuzzball/plaid-importer-actual-budget`. The `Container` workflow
(`.github/workflows/container.yml`) builds, smoke-tests, and pushes it on every
push to `main` or `feat/**`, on `v*` tags, and is also triggered by pull
requests (build + test only, no publish).

### Image tags

| Tag                  | When it exists                                                                     |
|----------------------|------------------------------------------------------------------------------------|
| `feat-actual-api-key`| Branch tag for the current `feat/actual-api-key` work. Slashes in branch names become dashes (`feat/foo` → `feat-foo`). |
| `sha-<7char>`        | Immutable tag for a specific commit — preferred for reproducibly pinning a release. |
| `latest`             | Only on `main` / stable; never published from a feature branch.                     |
| `3.1.0`, `3.1`       | Semver tags from `v*` tag pushes (e.g. a `v3.1.0` tag yields `3.1.0` and `3.1`).     |

The immutable `sha-<7char>` tag is the safest thing to pin. `latest` is only
guaranteed to move on `main` / stable releases, never from a feature branch.

> **First-publish caveat:** a brand-new GHCR package is created **private** by
> default. Until the owner makes it public (or you configure a Kubernetes / host
> `imagePullSecret` for `ghcr.io`), a bare `docker pull` may fail with a
> registry auth error. Don't assume anonymous pull works out of the box for a
> freshly created package.

The app's runtime contract is unchanged from the upstream image: it serves on
container port `8080`, stores data under `/app/data`, and reads all
configuration (including the `APP_USER` / `APP_PASSWORD` / `SESSION_SECRET` /
`TOKEN_ENCRYPTION_KEY` / `PLAID_*` / `ACTUAL_*` secrets) from environment
variables. No extra runtime env vars or volume mounts are needed beyond what the
Run section below already documents. The image is versioned identically (via
the repo-root `VERSION` file → `ARG VERSION` → `APP_VERSION`), so version
reporting is unchanged.

### Building the image

```bash
# Build locally (linux/amd64) and load into the local Docker engine.
docker buildx build --platform linux/amd64 -t plaid-importer:local --load .

# Run the CI smoke build only (no push):
#   checkout, setup-buildx, build with load:true, run, wait for /healthz.
```

### Version reporting

The running app shows its version beside the title in the top bar. That value
comes from the image, not from `.env`:

`VERSION` (repo root) → `deploy.sh --build-arg VERSION` → `ARG VERSION` in the
`Dockerfile` → `APP_VERSION` env var → the top bar.

`APP_VERSION` is a build-time value and deliberately absent from `.env.example` —
don't set it per deployment, or the app will report something other than the
image it is running. An image built without the build arg reports `dev`, and
local `npm run dev` falls back to reading the `VERSION` file directly.

## Configure

Copy `.env.example` to `.env` and fill it in (see the env table in
[README.md](README.md)). At minimum: `APP_URL` (your public HTTPS URL),
`PLAID_*`, `APP_USER` / `APP_PASSWORD`, `SESSION_SECRET`, `TOKEN_ENCRYPTION_KEY`.

## Products

Product capabilities are controlled in the app, not by env vars. Migration 0014
backfills existing connections with a persisted Transactions-only policy so they
keep exactly their old behavior. After that, a missing or malformed per-connection
policy fails closed (all products off) - there is no Transactions fallback. Only
a missing GLOBAL policy seeds the recognized legacy `PLAID_PRODUCTS` env var
(Transactions-only by default); a malformed stored global policy fails closed (all
off) rather than falling back. See [PRODUCTS.md](PRODUCTS.md) for the full
nine-capability matrix and what each one does (and does not do).

- **Two levels of gate**: a **global** admin policy (Settings) and
  **per-connection** toggles (Connections). A capability is effective only when
  both allow it, then dependencies are enforced. A new Investments-only
  connection does **not** require Transactions.
- **New products are manual/on-demand** (no automatic scheduled fetches).
  Existing **Transactions schedules are unchanged** but still pass through the
  per-connection gates.

Operational warnings:

- **Disabling a gate stops calls/sync but does not cancel Plaid subscription
  charges.** You stop *using* the product; you do not stop being billed for it.
- **Removing an item ends the Plaid item** and all access through that connection
  is lost; re-link to get it back.
- **Paid requests require explicit confirmation**, are subject to per-action
  cooldowns/rate limits, and an uncertain (timed-out) request becomes
  `unconfirmed` and must be acknowledged - never auto-retried.
- **Production approval, institution/account support, and cost are contract- and
  institution-specific.** The app surfaces these; it does not guarantee them.
- **This feature is current work, not yet published.** It is live in a
  deployment only after a commit, a container-image build, and a deploy happen
  separately.

## Run

```bash
docker run -d --name plaid-importer \
  -p 8080:8080 \
  -v "$PWD/data:/app/data" \
  --env-file .env \
  --restart unless-stopped \
  ghcr.io/sepffuzzball/plaid-importer-actual-budget:feat-actual-api-key
```

- `/app/data` holds the SQLite DB and the Actual cache; keep it on a persistent
  volume.
- The container runs schema migrations on boot, then serves on `:8080`. The
  healthcheck (`GET /healthz`) returns 200 once it's up.
- First boot creates the admin from `APP_USER` / `APP_PASSWORD`; open the app,
  sign in, link a bank, create a profile, map accounts, sync.

### On Unraid

**Docker → Add Container**:

| Field                         | Value                                                                       |
|-------------------------------|-----------------------------------------------------------------------------|
| Name                          | `plaid-importer`                                                            |
| Repository                    | `ghcr.io/sepffuzzball/plaid-importer-actual-budget:feat-actual-api-key`     |
| Network Type                  | `bridge` (or `br0` with a dedicated IP)                                     |
| Port                          | host `8080` → container `8080`                                              |
| Path                          | host `/mnt/user/appdata/plaid-importer` → container `/app/data`             |
| Env `NODE_ENV`                | `production`                                                                |
| Env `APP_URL`                 | your public HTTPS URL, e.g. `https://plaid-importer.proxy.com`              |
| Env `APP_USER`                | initial admin username                                                      |
| Env `APP_PASSWORD`            | a strong password                                                          |
| Env `SESSION_SECRET`          | `run command: openssl rand -hex 32`                                                      |
| Env `TOKEN_ENCRYPTION_KEY`    | `run command: openssl rand -base64 32`                                                   |
| Env `PLAID_CLIENT_ID`         | from Plaid dashboard                                                        |
| Env `PLAID_SECRET`            | from Plaid dashboard (production secret)                                    |
| Env `PLAID_ENV`               | `production`                                                                |
| Env `PLAID_REDIRECT_URI`      | `${APP_URL}/link/oauth-return`, must match the Plaid dashboard exactly      |
| Env `ACTUAL_SERVER_URL`       | optional; default Actual server URL the New-profile form pre-fills          |
| Env `ACTUAL_SERVER_PASSWORD`  | optional; default server password used when the form field is left blank     |
| Env `ACTUAL_SERVER_API_KEY`   | optional; default API key (API-key mode only) used when left blank and the form's server URL matches `ACTUAL_SERVER_URL` |
| Env `LOG_LEVEL`               | `info` (or `debug` while shaking it out)                                    |
| Restart policy                | `Unless stopped`                                                            |

## Reverse proxy

Put a TLS-terminating reverse proxy (Caddy, Nginx Proxy Manager, Traefik, etc.)
in front so the public `APP_URL` is HTTPS. Configuring that is up to you.

## Security notes

- **`SESSION_SECRET`** signs session cookies. Rotating it logs everyone out.
- **`TOKEN_ENCRYPTION_KEY`** encrypts Plaid access tokens and profile secrets at
  rest. Rotating it makes existing secrets unreadable (you'd re-link banks and
  re-enter profile passwords). Treat it as long-lived.
- **`POST /login`** and **`POST /register`** are rate-limited per IP (default 5
  per minute; tune `LOGIN_RATELIMIT_MAX` / `LOGIN_RATELIMIT_WINDOW_MS`).
- Session cookies are `HttpOnly` + `SameSite=Lax`, plus `Secure` when
  `NODE_ENV=production`. Don't run prod with `NODE_ENV=development`.
- `BLOCK_PRIVATE_ACTUAL_HOSTS=true` rejects profiles pointing at private/loopback
  hosts (off by default, since a self-hosted Actual server is usually on a LAN).
- Don't ship `NODE_TLS_REJECT_UNAUTHORIZED=0`; fix the cert chain or use
  `NODE_EXTRA_CA_CERTS` if your Actual server has a custom CA.

## Actual credentials: password vs. API key

Each profile authenticates to its Actual server using one of two modes, recorded
on the profile in the database. Whichever credential you use is **stored
encrypted** with `TOKEN_ENCRYPTION_KEY`, so at rest on the persistent volume it is
never readable as plaintext (the same key also protects Plaid access tokens).

This is encryption **at rest**, not a pass-through: to authenticate to Actual the
backend necessarily **decrypts** the stored credential and sends the plaintext
password or API key outbound over the HTTPS link to the Actual server. The
credential is never echoed back to the page (the edit form sends blank and the
backend keeps the stored value) and never appears in API responses; sync/API
failures are recorded or logged as fixed operation reasons
(`actual_unreachable`, `actual_import_failed`, `delete_failed`, `update_failed`)
rather than raw SDK messages. Synchronized logs run the Actual SDK with
`verbose: false`, which suppresses the SDK's per-call diagnostic output so the
plaintext credential is not printed to stdout/stderr during a sync.

- **Server-password mode** is the original behaviour. The form's password field
  is used as-is, or falls back to `ACTUAL_SERVER_PASSWORD` when blank.
- **API-key mode** uses a key from Actual (Actual Settings > General > Security >
  API keys), scoped to the target budget. The form's API-key field is used
  as-is, and `ACTUAL_SERVER_API_KEY` is used as a fallback only when blank **and**
  the requested server URL matches `ACTUAL_SERVER_URL` (same origin + normalized
  path). A key configured for one server is never silently substituted for a
  different server, and `ACTUAL_SERVER_API_KEY` never affects a profile that stays
  in password mode.

Rules enforced on save:

- Leaving the current mode's credential blank on edit keeps the stored encrypted
  value.
- Switching modes (password ↔ API key) always requires entering the new
  credential — previously stored secrets and environment defaults are not reused.
- A non-blank credential that belongs to the other mode (e.g. a password field
  used on an API-key profile) is rejected rather than silently switching modes.

End-to-end encryption of a budget is independent of server auth: the profile's
encryption password still decrypts the budget after it is downloaded. If you use
OIDC/SSO enforcement on the Actual server, API-key mode still works — Actual 26.12+
accepts API keys even with OIDC enforcement. Account routing to Actual budgets
(account mapping) is unaffected.

## Troubleshooting

- **Exits with EACCES on `/app/data`**: the entrypoint chowns `/app/data` at
  boot only when it runs as root; restore the image's default user if you
  overrode it.
- **Healthcheck stuck "starting"**: usually a missing required env var; check
  `docker logs plaid-importer`.
- **Plaid OAuth redirect errors**: `PLAID_REDIRECT_URI` must match the Plaid
  dashboard exactly (scheme, host, path) and be HTTPS.
- **"network-failure" from Actual**: the Actual server isn't reachable from the
  container; from inside it, `wget -O- $ACTUAL_SERVER_URL/account/needs-bootstrap`
  should return 200.
