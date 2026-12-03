// Turns a server error code into words. Codes that are catalog keys translate
// directly; the Plaid and network codes map to their messages; anything else
// gets a generic message that still names the code.

import type { I18n } from "./i18n";

const CODES: Record<string, string> = {
  network: "errors.network",
  plaid_link_token_failed: "home.linkTokenError",
  plaid_exchange_failed: "errors.exchange",
  plaid_refresh_accounts_failed: "errors.refreshAccounts",
  plaid_item_remove_failed: "home.removeFailed",
  account_not_deselected: "home.accountRemoveFailed",
  actual_unreachable: "home.actualUnreachable",
  actual_account_not_found: "home.mappingSaveError",
  sync_failed: "errors.sync",
  unreachable: "profile.budgetsError",
  password_required: "profile.errServerPw",
  api_key_required: "profile.errServerApiKey",
  invalid_url: "profile.errServerUrl",
  not_found: "errors.notFound",
  forbidden: "errors.forbidden",
  // Plaid products and Link flows: the server's generic codes only. Readable
  // `hint`/`detail` text from the server is never shown.
  product_policy_busy: "errors.productPolicyBusy",
  product_action_busy: "products.result.busy",
  unconfirmed_action: "products.result.unconfirmed",
  rate_limited: "products.result.rateLimited",
  product_disabled: "errors.productDisabled",
  confirm_cost_required: "errors.costConfirmation",
  invalid_request: "errors.invalidRequest",
  invalid_action: "errors.invalidRequest",
  invalid_account_ids: "errors.invalidRequest",
  invalid_product_flags: "errors.invalidRequest",
  invalid_primary: "errors.invalidRequest",
  invalid_dates: "errors.invalidRange",
  use_transaction_sync: "errors.invalidRequest",
  product_unavailable: "errors.productUnavailable",
  institution_unavailable: "errors.institutionUnavailable",
  upstream_error: "errors.productFailed",
  asset_report_persist_failed: "errors.productFailed",
  item_removed: "errors.connectionRemoved",
  item_not_found: "errors.notFound",
  attempt_not_found: "errors.notFound",
  attempt_item_mismatch: "errors.notFound",
  report_not_found: "errors.reportUnavailable",
  report_item_mismatch: "errors.reportUnavailable",
  report_token_missing: "errors.reportUnavailable",
  statement_not_found: "errors.notFound",
  unexpected_download: "errors.download",
  flow_not_found: "errors.linkFlow",
  flow_expired: "errors.linkFlow",
  flow_already_claimed: "errors.linkFlow",
  item_conflict: "errors.linkFlow",
  flow_complete_failed: "errors.linkFlow",
};

export function errorText(t: I18n["t"], code: string, vars: Record<string, string | number> = {}): string {
  const key = CODES[code] ?? code;
  const text = t(key, vars);
  return text === key ? t("errors.generic", { code }) : text;
}
