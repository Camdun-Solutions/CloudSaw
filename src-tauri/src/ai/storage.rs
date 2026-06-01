// PR #85 — AI suggestion persistence (Contract 13 extension).
//
// Stores the LAST suggestion returned by the provider for each
// `finding_id`. Reused by the FindingDetailPanel so navigating away
// from a finding (or restarting the app) doesn't lose the answer
// the user just received. The user explicitly clears via the
// "Clear" / "Regenerate" buttons in the UI; otherwise the row
// persists for the lifetime of the finding.
//
// What this module DOES NOT store:
//   * Anything from the request side (system prompt, user message,
//     digest, context flags). The provider already saw that;
//     mirroring it locally would be CLAUDE.md §5 noise.
//   * Provider keys. Those live in the OS keychain (`super::key`).
//   * Any per-account or per-resource identifier — the suggestion
//     is keyed by `finding_id` (a SHA-256 of the finding), which is
//     itself category-level. No raw resource paths land here.

use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension};

use super::error::AiError;
use super::types::{AiSuggestion, Provider};
use crate::db::paths::app_data_dir;

fn db_path() -> Result<std::path::PathBuf, AiError> {
    Ok(app_data_dir()
        .map_err(|e| AiError::Io(e.to_string()))?
        .join("db")
        .join("cloudsaw.db"))
}

fn open() -> Result<Connection, AiError> {
    Connection::open(db_path()?).map_err(AiError::from)
}

/// Insert-or-replace the persisted suggestion for `finding_id`.
/// Replacing on collision matches the "Regenerate" UX — the latest
/// answer wins, the previous one is gone.
pub fn upsert(finding_id: &str, suggestion: &AiSuggestion) -> Result<(), AiError> {
    let conn = open()?;
    conn.execute(
        "INSERT INTO ai_suggestions (
            finding_id,
            provider,
            model,
            suggestion_markdown,
            usage_input_tokens,
            usage_output_tokens,
            generated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
        ON CONFLICT(finding_id) DO UPDATE SET
            provider = excluded.provider,
            model = excluded.model,
            suggestion_markdown = excluded.suggestion_markdown,
            usage_input_tokens = excluded.usage_input_tokens,
            usage_output_tokens = excluded.usage_output_tokens,
            generated_at = excluded.generated_at",
        params![
            finding_id,
            provider_str(suggestion.provider),
            suggestion.model,
            suggestion.suggestion_markdown,
            suggestion.usage_input_tokens,
            suggestion.usage_output_tokens,
            suggestion.generated_at.to_rfc3339(),
        ],
    )?;
    Ok(())
}

/// Read the persisted suggestion for `finding_id`, if any.
pub fn get(finding_id: &str) -> Result<Option<AiSuggestion>, AiError> {
    let conn = open()?;
    let row = conn
        .query_row(
            "SELECT provider, model, suggestion_markdown, usage_input_tokens,
                    usage_output_tokens, generated_at
             FROM ai_suggestions
             WHERE finding_id = ?1",
            params![finding_id],
            |r| {
                let provider: String = r.get(0)?;
                let model: String = r.get(1)?;
                let suggestion_markdown: String = r.get(2)?;
                let usage_input_tokens: Option<u32> = r.get(3)?;
                let usage_output_tokens: Option<u32> = r.get(4)?;
                let generated_at: String = r.get(5)?;
                Ok((
                    provider,
                    model,
                    suggestion_markdown,
                    usage_input_tokens,
                    usage_output_tokens,
                    generated_at,
                ))
            },
        )
        .optional()?;
    match row {
        None => Ok(None),
        Some((provider, model, suggestion_markdown, input, output, generated_at_str)) => {
            let provider = provider_from_str(&provider)
                .ok_or_else(|| AiError::Db(format!("unknown provider stored: {provider}")))?;
            let generated_at: DateTime<Utc> = generated_at_str
                .parse::<DateTime<Utc>>()
                .map_err(|e| AiError::Db(format!("bad generated_at in db: {e}")))?;
            Ok(Some(AiSuggestion {
                provider,
                model,
                generated_at,
                suggestion_markdown,
                usage_input_tokens: input,
                usage_output_tokens: output,
            }))
        }
    }
}

/// Drop the persisted suggestion for `finding_id`. Used by the
/// "Clear recommendation" button. No-op if no row exists.
pub fn clear(finding_id: &str) -> Result<(), AiError> {
    let conn = open()?;
    conn.execute(
        "DELETE FROM ai_suggestions WHERE finding_id = ?1",
        params![finding_id],
    )?;
    Ok(())
}

// --- Helpers ------------------------------------------------------------

fn provider_str(p: Provider) -> &'static str {
    match p {
        Provider::Anthropic => "anthropic",
        Provider::Openai => "openai",
        Provider::Gemini => "gemini",
        Provider::OpenRouter => "openrouter",
    }
}

fn provider_from_str(s: &str) -> Option<Provider> {
    match s {
        "anthropic" => Some(Provider::Anthropic),
        "openai" => Some(Provider::Openai),
        "gemini" => Some(Provider::Gemini),
        "openrouter" => Some(Provider::OpenRouter),
        _ => None,
    }
}
