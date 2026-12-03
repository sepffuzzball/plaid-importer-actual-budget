# Plaid product capabilities

This app exercises nine Plaid product capabilities per connection. This page
documents what each one actually does and, just as importantly, what it does
**not** do.

The honest framing up front: these capabilities are locally controlled, and
whether a given institution supports them and what they cost is between you and
your Plaid contract. This app does not promise provider coverage, and the
feature is not yet published/deployed - it is current work that is live only
after a commit, a container-image build, and a deploy happen separately.

## How capabilities are controlled

- "Enabled" is **local desired state**, never proof of provider consent. Whether
  Plaid actually granted a product on a connection (item) is a separate fact.
  Local flags are only the app's intent; provider consent must come back from
  Plaid.
- There are **two levels of gate**, and a capability is effective only when both
  allow it:
  1. A **global** admin policy (Settings) that applies to every connection.
  2. A **per-connection** set of toggles (Connections) for that item.
  The effective state is `global AND item`, then dependencies are enforced (a
  product cannot be effective if a product it depends on is not).
- **Migration 0014 backfills existing items with a persisted Transactions-only
  policy.** After upgrade, legacy connections keep exactly their old behavior
  (transactions only) because a real policy row is written for each of them -
  not because of any runtime fallback.
- **After migration, a missing or malformed per-item policy fails closed (all
  products off).** There is **no** Transactions fallback for an item with no
  valid stored preference; the default is never silently applied to an item.
- **A missing global setting seeds the recognized legacy `PLAID_PRODUCTS`** (which
  is Transactions-only by default). A **malformed stored global policy fails
  closed (all off)** rather than falling back to the legacy value.
- A **new Investments-only** connection does **not** require Transactions:
  `investments` has no dependency, so it can be effective on its own.
- **Disabling a gate stops calls/sync** for that product but does **not** cancel
  Plaid subscription charges. The app stops *using* the product; Plaid still
  bills per your contract/institution.
- **Removing an item ends the Plaid item.** All access through that connection is
  lost; you re-link to get it back.
- **Paid requests require explicit confirmation** (the caller must affirm cost),
  are subject to **per-action cooldowns/rate limits**, and an **uncertain**
  request (timeout, or a paid call that might have landed) becomes `unconfirmed`
  and must be **acknowledged** - never blindly auto-retried.
- **Production approval, institution/account support, and cost are
  contract/institution-specific.** This app surfaces them; it does not guarantee
  them.
- **New products are manual/on-demand**, not automatic scheduled fetches.
  Existing **Transactions schedules are unchanged** but still pass through the
  per-connection gates.

## The nine capabilities

| ID | Label | Priority | Kind |
| --- | --- | --- | --- |
| `transactions` | Transactions | essential | core |
| `liabilities` | Liabilities | very_high | core |
| `balance` | Balances | high | read |
| `recurring_transactions` | Recurring Transactions | high | addon |
| `investments` | Investments | medium | core |
| `statements` | Statements | medium | read |
| `transactions_refresh` | Transactions Refresh | medium | action |
| `investments_refresh` | Investments Refresh | low | action |
| `assets` | Asset Reports | low | report |

Kinds are descriptive only: `core` may anchor a Link primary; `read` rides along;
`addon` depends on another product; `action` is an explicit paid refresh; `report`
produces a report artifact.

Dependencies:

- `recurring_transactions` -> `transactions`
- `transactions_refresh` -> `transactions`
- `investments_refresh` -> `investments`

## What each capability does (and does not do)

### transactions (Transactions)
The **only** capability that writes to the Actual ledger. The existing
transactions workflow (link, map, sync) is unchanged; use the normal Sync. No
new scheduled fetches are added - this product stays owned by the existing
Actual import path.

### liabilities (Liabilities)
Read-only view of APR, minimum payment, interest-charge aggregate, and due dates.
Not imported into Actual.

### balance (Balances)
A manual Plaid snapshot, read-only. It never automatically adjusts Actual
balances.

### recurring_transactions (Recurring Transactions)
Requires `transactions` to be effective. A manual subscription/bills view. Plaid
recommends ~180 days of transaction history, but the app does **not**
automatically expand older history.

### investments (Investments)
Read-only holdings and investment transactions. **Not** an Actual journal import.

### statements (Statements)
PDF list/download plus an explicit refresh. For an existing item, consent is
obtained through **Link update mode** (an update-mode product), not the initial
products array.

### transactions_refresh (Transactions Refresh)
Sends a refresh request, then you run an explicit normal Sync; it does **not**
produce transaction rows instantly. Depends on `transactions`.

### investments_refresh (Investments Refresh)
Request acknowledgment then an explicit fetch; it does **not** guarantee fresh
holdings. Depends on `investments`.

### assets (Asset Reports)
Manual create / check / download / refresh / remove. Report tokens are stored
encrypted; there is **no PDF retention** (downloads are streamed). For an
existing item, consent is via **Link update mode**.

## Link consent

Products that may anchor a Link primary (standalone core): `transactions`,
`liabilities`, `investments`, `statements`, `assets`.

`balance`, `recurring_transactions`, `transactions_refresh`, and
`investments_refresh` are **not** Link primary products.

On an initial Link flow, the co-consentable cores are `transactions`,
`liabilities`, and `investments`. `statements` and `assets` are excluded because
they need a separate consent flow (Link update mode). When the primary is
`statements`, the caller also carries the date range through to the provider.

Metadata note: when Plaid reports a product as `null`/unknown, treat that as
**unknown**, not **denied**.

## PayPal Credit diagnostics

Interest/adjustment rows on a credit line (for example PayPal Credit) must be
preserved. Using the screenshot fixtures, the Actual cents are the exact inverse
of the Plaid amount (`Math.round(amount * 100) * -1`):

| Plaid row | Plaid amount | Actual cents |
| --- | --- | --- |
| Interest | 131.36 | -13136 |
| Interest | 0.75 | -75 |
| Payment | -202 | +20200 |
| Adjustment | -15 | +1500 |

- Those ledger rows are preserved **only if Plaid returns them**. Plaid may
  render some of these with `merchant_name` absent/null and no `category`; the
  mapper falls back to `name` and does not fabricate a category.
- The rows are kept for the full actual-import path: same payee/date interest
  rows are **not** deduped away, every row keeps a distinct source
  `transaction_id`, and re-syncs produce a stable payload so Actual can dedup.
- `/transactions/get` **preview** shows provider availability **now** for the
  selected account and date window. It does not reset a cursor, does not import,
  and is not a promise of an extra rescue feed. It is **not** proof of what the
  original Sync received: Sync is a **cursor delta** run at a different time, so
  absence from the preview does **not** prove the Sync never contained the row.
- The preview returns **both pending and posted** rows (it does not hide pending
  based on `pending_visible`) and does not filter by any import-mapping flag, so
  it may show rows the Sync would not have imported. Do **not** claim that pending
  status is the most likely cause of a difference.
- To investigate a "missing" row, compare account ID, pending status, initial
  history depth, mapping/watermark/history, and the Plaid request IDs (Item
  Debugger / request IDs). Only escalate to delete/re-link as a **later** step,
  and never promise bank coverage as the cause.
- The mapper and bucket tests retain the four fixtures, but that is **not** proof
  of live coverage - the upstream bank may simply not return these rows.
- **Liabilities `interest_charge_amount` is an aggregate**, not individual
  transaction history. Do **not** fabricate individual rows from APR / balance /
  statement metadata.
- A **manual Actual entry or CSV fallback** may be necessary when the upstream
  omits the rows entirely.

## Credentials logging fix

Plaid/Axios errors used to be logged raw, and their `config` / `request` /
`response` / `headers` fields could carry the production `PLAID-SECRET` /
`PLAID-CLIENT-ID` (and access tokens). Error handling now extracts only the safe,
bounded, primitive fields - HTTP `status`, `error_code`, `error_type`, and
`request_id` - and drops everything else. Raw Axios objects never reach the log.

Because this is a **security fix that prevents new leaks** but does **not**
erase old ones:

- Rotate the production Plaid secret in the Plaid dashboard.
- On a credentials/static secret you control, update it (e.g. in SOPS) and
  restart the pod so the app picks it up.
- Restrict or purge **existing** logs that may already contain the old secret.

Never include real credentials or user export data in these docs.

## Legacy PLAID_PRODUCTS

- The `PLAID_PRODUCTS` env var **seeds the initial global policy only**, read only
  when no global policy has been saved; once an admin saves a policy in Settings
  the stored policy wins.
- Recognized names/aliases are normalized to catalog IDs; unknown strings are
  ignored (never silently enabled). If nothing is recognized, the seed falls
  back to Transactions-only. This applies to the **global seed**, not to any
  per-item policy.
- An **invalid/corrupt stored global policy fails closed** (everything off),
  rather than silently enabling a feature or falling back to the legacy value.
- This env var is legacy; the per-product controls now live in Settings/Connections.
