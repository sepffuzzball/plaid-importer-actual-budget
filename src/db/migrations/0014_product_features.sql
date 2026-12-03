-- Product capability/persistence foundation for the nine Plaid products.
--
-- Three concerns are added, all purely local state (no provider calls):
--   1. Per-item product policy (primary product + enabled flags).
--   2. Link flows that track the product consent intent of a link session.
--   3. Asset reports and product action attempts (the action ledger).
--
-- Legacy Items are backfilled so they continue to behave exactly as before:
-- primary `transactions`, only `transactions` enabled, with every cursor,
-- mapping, account, and event record preserved untouched. New Items are NOT
-- initialized by this migration; the app initializes them explicitly from the
-- chosen primary/selected flags so an Investments-only item never gains
-- Transactions.

CREATE TABLE item_product_policies (
  item_id TEXT PRIMARY KEY REFERENCES plaid_items(id) ON DELETE CASCADE,
  primary_product TEXT,
  enabled_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Backfill existing Items with the legacy default (transactions only). All
-- existing plaid_items rows are preserved with their cursors and mappings.
INSERT INTO item_product_policies (item_id, primary_product, enabled_json, created_at, updated_at)
SELECT
  id,
  'transactions',
  '{"transactions":true,"liabilities":false,"balance":false,"recurring_transactions":false,"investments":false,"statements":false,"transactions_refresh":false,"investments_refresh":false,"assets":false}',
  created_at,
  updated_at
FROM plaid_items;

CREATE TABLE product_link_flows (
  id TEXT PRIMARY KEY,
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('new', 'reauth', 'account_selection', 'consent')),
  item_id TEXT,
  target_product TEXT,
  primary_product TEXT,
  enabled_json TEXT,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'completing', 'completed', 'failed')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX idx_product_link_flows_owner ON product_link_flows(owner_user_id);

-- Asset reports deliberately do NOT cascade-delete with an item: a report row
-- keeps its encrypted token so cleanup can purge it explicitly. A parent
-- refresh inserts a fresh row and retains the prior one.
CREATE TABLE asset_reports (
  id TEXT PRIMARY KEY,
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  item_id TEXT NOT NULL,
  report_id TEXT NOT NULL,
  token_enc TEXT NOT NULL,
  parent_id TEXT,
  state TEXT NOT NULL DEFAULT 'requested' CHECK (state IN ('requested', 'ready', 'failed', 'unconfirmed')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_asset_reports_owner_item ON asset_reports(owner_user_id, item_id);

CREATE TABLE product_action_attempts (
  id TEXT PRIMARY KEY,
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  item_id TEXT NOT NULL,
  action TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'requested', 'ready', 'failed', 'unconfirmed')),
  request_id TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);

CREATE INDEX idx_product_action_attempts_item_action_stated
  ON product_action_attempts(item_id, action, started_at);
CREATE INDEX idx_product_action_attempts_item_action_state
  ON product_action_attempts(item_id, action, state);
-- Owner-scoped reads/writes (list by item+owner, running-action guard).
CREATE INDEX idx_product_action_attempts_item_owner
  ON product_action_attempts(item_id, owner_user_id);
CREATE INDEX idx_product_action_attempts_owner_state
  ON product_action_attempts(owner_user_id, state);
