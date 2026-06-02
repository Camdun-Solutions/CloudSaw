// Maps a thrown IPC error onto a localized, user-safe string.
//
// The backend returns `{ code, message }`. We translate well-known codes
// through the locale dictionary so the UI shows consistent copy and never
// leaks raw Rust messages. Unknown codes fall back to the generic error key.
//
// Critically, the *same* localized string is used for "password rejected" and
// for any other unlock failure mode so the UI cannot accidentally distinguish
// a near-miss password from a totally wrong one (Contract 02 constraint).

import { useCallback } from "react";

import type { IpcError } from "@/lib/ipc";
import { useT } from "./useT";

function isIpcError(x: unknown): x is IpcError {
  return (
    typeof x === "object" &&
    x !== null &&
    "code" in x &&
    typeof (x as { code: unknown }).code === "string"
  );
}

const KNOWN_CODES: Record<string, string> = {
  // `invalid_input` is a GENERIC code emitted by many modules
  // (findings, github, ai, accounts, scanner…), so it must NOT map to
  // the app-lock-specific "Password is not valid." message — that
  // misled users on e.g. a finding that couldn't load. Generic copy
  // here; the app-lock setup surface relies on its own client-side
  // password validation for specifics.
  invalid_input: "common.error_generic",
  password_rejected: "applock.error.unlock_failed",
  hash_error: "applock.error.generic",
  locked: "applock.error.generic",
  not_configured: "applock.error.not_configured",
  already_configured: "applock.error.already_configured",
  biometric_error: "applock.error.unlock_failed",
  biometric_unavailable: "applock.error.biometric_unavailable",
  identity_verification_error: "applock.error.identity_failed",
  identity_verification_unavailable: "applock.error.identity_unavailable",
  db_error: "applock.error.generic",
  io_error: "applock.error.generic",
  migration_error: "applock.error.generic",
  config_error: "applock.error.generic",
  path_error: "applock.error.generic",
  internal_error: "applock.error.generic",
  // AWS auth (Contract 03). Mapped to the dedicated `aws.error.*` keys so
  // the messaging is distinct from the app-lock surface.
  aws_config_unreadable: "aws.error.config_unreadable",
  profile_not_found: "aws.error.profile_not_found",
  aws_timeout: "aws.error.timeout",
  aws_connectivity: "aws.error.connectivity",
  aws_sso_expired: "aws.error.sso_expired",
  aws_permission_denied: "aws.error.permission_denied",
  // PR #66 — `auth_create_profile` error codes.
  aws_profile_already_exists: "accounts.cli_profiles.add_error_duplicate",
  aws_config_write_failed: "accounts.cli_profiles.add_error_write_failed",
  // Multi-account (Contract 04). Distinct keys so the Accounts page can
  // localize each failure mode precisely.
  account_not_found: "accounts.error.not_found",
  duplicate_aws_account_id: "accounts.error.duplicate_aws_account_id",
  duplicate_label: "accounts.error.duplicate_label",
  aws_account_id_mismatch: "accounts.error.aws_account_id_mismatch",
  // Scanner-role connect flow (Phase 2 — replaces the deleted Terraform
  // Contract 05 error codes). Each variant maps to a distinct localized
  // message so the UI can guide the user to the specific misconfiguration
  // (wrong external_id, wrong account, malformed ARN, etc.).
  scanner_role_assume_denied: "scanner_role.error.assume_denied",
  scanner_role_not_found: "scanner_role.error.not_found",
  scanner_role_assume_failed: "scanner_role.error.assume_failed",
  scanner_role_account_mismatch: "scanner_role.error.account_mismatch",
  scanner_role_caller_account_mismatch:
    "scanner_role.error.caller_account_mismatch",
  scanner_role_invalid_arn: "scanner_role.error.invalid_arn",
  // Scanner orchestrator (Contract 06). Each scanner_* code maps to a
  // dedicated `scanner.failure.*` key so the UI can guide remediation
  // (reinstall vs. re-provision vs. re-run).
  scanner_not_bundled: "scanner.failure.scanner_not_bundled",
  scanner_integrity_failed: "scanner.failure.scanner_integrity_failed",
  scanner_role_not_provisioned: "scanner.failure.scanner_role_not_provisioned",
  scan_already_running: "scanner.failure.scan_already_running",
  scan_not_found: "scanner.failure.scan_not_found",
  scanner_assume_role_failed: "scanner.failure.scanner_assume_role_failed",
  scanner_spawn_failed: "scanner.failure.scanner_spawn_failed",
  scanner_process_lost: "scanner.failure.scanner_process_lost",
  scanner_process_failed: "scanner.failure.scanner_process_failed",
  scanner_output_missing: "scanner.failure.scanner_output_missing",
  // Event log, retention, hard delete & panic (Contract 11).
  confirmation_rejected: "eventlog.error.confirmation_rejected",
  schedule_not_found: "eventlog.error.generic",
  // GitHub integration (Contract 12).
  github_no_token: "github.error.no_token",
  github_token_invalid: "github.error.token_invalid",
  github_rate_limited: "github.error.rate_limited",
  github_network: "github.error.network",
  github_server_error: "github.error.server",
  // PR #87 — github_provider_error carries GitHub's literal error
  // message ("Validation Failed: Assignees must contain a valid
  // login (foo)", "Resource not accessible by personal access
  // token", "Issues are disabled for this repo", ...). Special-cased
  // below so the user sees the real cause instead of a generic
  // "unexpected error" string.
  github_provider_error: "github.error.provider_error",
  github_no_findings_repo: "github.error.no_findings_repo",
  github_duplicate_ticket: "github.error.duplicate_ticket",
  // AI Suggestion Layer (Contract 13).
  ai_no_provider_key: "ai.error.no_provider_key",
  ai_no_provider: "ai.error.no_provider",
  ai_key_invalid: "ai.error.key_invalid",
  ai_rate_limited: "ai.error.rate_limited",
  ai_network: "ai.error.network",
  ai_server_error: "ai.error.server",
  // PR #84 — ai_provider_error carries the literal provider message
  // ("Your credit balance is too low", "Per-minute token limit
  // exceeded", "Model not available to your tier", ...). The hook
  // special-cases it below so the user sees the real cause instead
  // of a localized stand-in.
  ai_provider_error: "ai.error.provider_error",
  // Report exporter (Contract 15).
  report_output_write: "report.error.output_write",
  report_pdf_render: "report.error.pdf_render",
  report_auto_export_copy: "report.error.auto_export_copy",
};

export function useIpcError() {
  const t = useT();
  return useCallback(
    (err: unknown): string => {
      if (!isIpcError(err)) return t("common.error_generic");
      if (err.code === "rate_limited") {
        // Pull the wait seconds out of the backend message ("rate limited:
        // retry in 5s"). If we can't parse it, fall back to a generic.
        const match = err.message.match(/(\d+)\s*s/);
        const secs = match ? match[1] : "";
        return t("applock.error.rate_limited").replace("{seconds}", secs);
      }
      if (err.code === "github_provider_error") {
        // PR #87 — backend `message` is the literal AppError display
        // (`"github: error (422): Validation Failed: assignees: …"`).
        // Strip the leading prefix so the user sees GitHub's words.
        const m = err.message.match(/^github: error \(\d+\): (.+)$/);
        const providerMessage = m ? m[1] : err.message;
        return t("github.error.provider_error").replace(
          "{message}",
          providerMessage,
        );
      }
      if (err.code === "ai_provider_error") {
        // PR #84 — backend `message` is the literal provider error
        // (`"ai: provider error (429): Your credit balance is too low"`).
        // Strip the leading status-prefix the AppError display tacked
        // on so the user just sees the provider's text.
        const m = err.message.match(/^ai: provider error \(\d+\): (.+)$/);
        const providerMessage = m ? m[1] : err.message;
        return t("ai.error.provider_error").replace(
          "{message}",
          providerMessage,
        );
      }
      const key = KNOWN_CODES[err.code];
      return key ? t(key) : t("common.error_generic");
    },
    [t],
  );
}
