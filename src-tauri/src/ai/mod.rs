// AI Suggestion Layer — Contract 13.
//
// Fully OPT-IN: the layer is DORMANT until the user connects their own
// provider API key. With no key configured, no AI code path makes any
// network call. The provider relationship is entirely the user's —
// CloudSaw supplies no provider account.
//
// Every call follows the same shape:
//
//   1. `prepare_request(provider, finding_id)` builds the EXACT
//      payload that would be transmitted. The body is built by
//      construction from the finding TYPE (rule key + service +
//      severity + category) plus the structured business context —
//      never from raw ARNs, bucket names, account IDs, or any
//      user-chosen identifier.
//   2. The UI MUST display the resulting `AiRequestPreview` to the
//      user. Submission proceeds only on explicit user action.
//   3. `send_request(preview)` re-uses the same preview the user
//      reviewed — there is no last-mile rewriting in the client.
//
// Where a placeholder is needed (e.g. "block public access on
// [REDACTED-BUCKET-NAME]"), the builder uses a CONSTANT placeholder
// string. No real-value↔placeholder map exists; placeholders the
// model echoes stay as placeholders in the response. CLAUDE.md §5
// hard-DO-NOT.

pub mod builder;
pub mod client;
pub mod context;
pub mod error;
pub mod key;
pub mod providers;
pub mod storage;
pub mod types;

pub use error::AiError;
pub use providers::ProviderRecord;
pub use types::{
    AiRequestPreview, AiSettings, AiSuggestion, BusinessContext, ContextFlags, EnvironmentType,
    FindingDigest, Provider, RiskTolerance, TeamSize,
};

use crate::eventlog::{self, EventInput, EventKind};
use zeroize::Zeroizing;

/// Read everything Settings needs in one round-trip.
///
/// PR #74 — multi-provider model. `provider` + `key_connected`
/// describe the currently-active provider. The frontend reads the
/// full connected list via `list_providers()`; this helper exists for
/// the request-preview gate and the dashboard's "AI is configured"
/// badge.
pub fn get_settings() -> Result<AiSettings, AiError> {
    let active = providers::active()?;
    let ctx = context::read_context()?;
    let flags = context::flag_fields(&ctx);
    let (provider, key_connected) = match &active {
        Some(rec) => (Some(rec.provider_type), key::has_for_id(&rec.provider_id)?),
        None => (None, false),
    };
    Ok(AiSettings {
        provider,
        key_connected,
        context: ctx,
        flags,
    })
}

/// PR #74 — list every connected provider. Used by the Settings
/// "Connected Providers" list and the AI-target picker.
pub fn list_providers() -> Result<Vec<ProviderRecord>, AiError> {
    providers::list()
}

pub fn add_provider(
    provider_type: Provider,
    nickname: String,
    key: String,
) -> Result<ProviderRecord, AiError> {
    let rec = providers::add(provider_type, nickname.clone(), Zeroizing::new(key))?;
    eventlog::record_event(EventInput::new(
        EventKind::SettingsChanged,
        format!(
            "AI provider connected ({}, nickname \"{}\").",
            rec.provider_type.as_str(),
            rec.nickname
        ),
    ));
    Ok(rec)
}

pub fn update_provider(
    provider_id: String,
    nickname: Option<String>,
    new_key: Option<String>,
) -> Result<ProviderRecord, AiError> {
    let rotated_key = new_key.is_some();
    let rec = providers::update(&provider_id, nickname.clone(), new_key.map(Zeroizing::new))?;
    let summary = match (nickname.as_deref(), rotated_key) {
        (Some(_), true) => format!(
            "AI provider updated (nickname + key rotated, {}).",
            rec.provider_type.as_str()
        ),
        (Some(_), false) => format!(
            "AI provider nickname updated ({}).",
            rec.provider_type.as_str()
        ),
        (None, true) => format!("AI provider key rotated ({}).", rec.provider_type.as_str()),
        (None, false) => format!("AI provider unchanged ({}).", rec.provider_type.as_str()),
    };
    eventlog::record_event(EventInput::new(EventKind::SettingsChanged, summary));
    Ok(rec)
}

pub fn delete_provider(provider_id: String) -> Result<(), AiError> {
    let existing = providers::get(&provider_id)?.ok_or(AiError::NoProvider)?;
    providers::delete(&provider_id)?;
    eventlog::record_event(EventInput::new(
        EventKind::SettingsChanged,
        format!(
            "AI provider removed ({}, nickname \"{}\").",
            existing.provider_type.as_str(),
            existing.nickname
        ),
    ));
    Ok(())
}

pub fn set_active_provider(provider_id: String) -> Result<(), AiError> {
    providers::set_active(&provider_id)?;
    if provider_id.is_empty() {
        eventlog::record_event(EventInput::new(
            EventKind::SettingsChanged,
            "AI active provider cleared.",
        ));
    } else if let Some(rec) = providers::get(&provider_id)? {
        eventlog::record_event(EventInput::new(
            EventKind::SettingsChanged,
            format!(
                "AI active provider set to \"{}\" ({}).",
                rec.nickname,
                rec.provider_type.as_str()
            ),
        ));
    }
    Ok(())
}

/// Legacy single-provider shim. PR #74 supersedes this with the
/// multi-provider model — `set_active_provider(provider_id)`. Kept so
/// integration tests and the (now-replaced) single-provider settings
/// page keep compiling.
///
/// Semantics (matching the pre-#74 contract):
///   * `None` → clear the active selection (layer becomes dormant);
///     existing connected-provider rows are NOT touched (callers use
///     `clear_provider_key` or `delete_provider` for that).
///   * `Some(p)` with a matching row → set that row active.
///   * `Some(p)` with no matching row → create an *empty* placeholder
///     row of type `p` (no key, no last4) and promote it to active.
///     The follow-up `set_provider_key(p, k)` then rotates the key
///     in place. This preserves the legacy "pick provider, THEN
///     connect key, THEN get `NoProviderKey` until both happen"
///     state machine that QA contracts assert on.
#[deprecated(note = "Use set_active_provider(provider_id) — see PR #74 multi-provider model")]
pub fn set_provider(provider: Option<Provider>) -> Result<(), AiError> {
    match provider {
        None => set_active_provider(String::new()),
        Some(p) => {
            if let Some(rec) = providers::list()?
                .into_iter()
                .find(|r| r.provider_type == p)
            {
                set_active_provider(rec.provider_id)
            } else {
                // Create an empty placeholder row + auto-promote. The
                // row has no keychain entry yet, so `prepare_request`
                // correctly returns `NoProviderKey` until a key is
                // connected.
                let default_nick = match p {
                    Provider::Anthropic => "Anthropic".to_string(),
                    Provider::Openai => "OpenAI".to_string(),
                    Provider::Gemini => "Gemini".to_string(),
                    Provider::OpenRouter => "OpenRouter".to_string(),
                };
                providers::add_empty(p, default_nick).map(|_| ())
            }
        }
    }
}

/// Legacy single-provider shim. Upserts: if a row of the given type
/// already exists, rotates its key in place; otherwise adds a new
/// row with the provider's display name as the nickname. PR #74
/// supersedes with `add_provider` (explicit nickname) +
/// `update_provider` (explicit rotation).
///
/// The upsert keeps the legacy test pattern stable — repeated
/// `set_provider_key(provider, k)` calls don't accumulate
/// duplicate rows the way a straight `add_provider` would.
#[deprecated(note = "Use add_provider(provider_type, nickname, key) — see PR #74")]
pub fn set_provider_key(provider: Provider, value: String) -> Result<(), AiError> {
    let existing = providers::list()?
        .into_iter()
        .find(|r| r.provider_type == provider);
    if let Some(rec) = existing {
        update_provider(rec.provider_id, None, Some(value)).map(|_| ())
    } else {
        let default_nick = match provider {
            Provider::Anthropic => "Anthropic".to_string(),
            Provider::Openai => "OpenAI".to_string(),
            Provider::Gemini => "Gemini".to_string(),
            Provider::OpenRouter => "OpenRouter".to_string(),
        };
        add_provider(provider, default_nick, value).map(|_| ())
    }
}

/// Legacy single-provider shim. Per the pre-#74 contract, "clear key"
/// removes the credential but does NOT discard the user's provider
/// selection. The row therefore stays in place with its
/// `key_last4` blanked; the OS keychain entry is wiped so
/// `key::has_for_id` returns false and `prepare_request` returns
/// `NoProviderKey` until the user connects a new key.
///
/// PR #74's full row-deletion path is `delete_provider(provider_id)`.
#[deprecated(note = "Use delete_provider(provider_id) — see PR #74")]
pub fn clear_provider_key(provider: Provider) -> Result<(), AiError> {
    let matching: Vec<String> = providers::list()?
        .into_iter()
        .filter(|r| r.provider_type == provider)
        .map(|r| r.provider_id)
        .collect();
    for id in &matching {
        providers::clear_key_for_row(id)?;
    }
    if !matching.is_empty() {
        eventlog::record_event(EventInput::new(
            EventKind::SettingsChanged,
            format!("AI provider key cleared ({}).", provider.as_str()),
        ));
    }
    Ok(())
}

#[deprecated(note = "Use list_providers().iter().any(|r| r.provider_type == p) — see PR #74")]
pub fn has_provider_key(provider: Provider) -> Result<bool, AiError> {
    // Same semantics as the per-id check: a row alone isn't enough —
    // the keychain has to carry the matching credential too.
    for rec in providers::list()? {
        if rec.provider_type == provider && key::has_for_id(&rec.provider_id)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Read the business context that the request builder reads from.
pub fn get_business_context() -> Result<(BusinessContext, ContextFlags), AiError> {
    let ctx = context::read_context()?;
    let flags = context::flag_fields(&ctx);
    Ok((ctx, flags))
}

pub fn set_business_context(ctx: BusinessContext) -> Result<(), AiError> {
    context::write_context(&ctx)?;
    eventlog::record_event(EventInput::new(
        EventKind::SettingsChanged,
        "AI business context updated.",
    ));
    Ok(())
}

/// Build the preview the UI MUST show before any send. The returned
/// value is the EXACT payload that would be transmitted.
///
/// PR #74 — resolves the currently-active provider (and its
/// `provider_id`) so the request preview the user reviews names the
/// exact connected-provider row whose key will sign the call.
pub fn prepare_request(finding_id: &str) -> Result<AiRequestPreview, AiError> {
    let active = providers::active()?.ok_or(AiError::NoProvider)?;
    if !key::has_for_id(&active.provider_id)? {
        return Err(AiError::NoProviderKey);
    }
    builder::build_preview(active.provider_type, &active.provider_id, finding_id)
}

/// Send the previously-built preview. Records an event-log row noting
/// that a request occurred (NOT the content — Contract 13 §Constraints).
///
/// PR #85 — On success, the suggestion is also persisted to
/// `ai_suggestions` keyed by `finding_id` so the user's view of the
/// finding restores the same answer after navigating away. Persistence
/// failures don't abort the call (the user already got their answer
/// in-memory); they log via the event log as a non-fatal note.
pub fn send_request(preview: AiRequestPreview) -> Result<AiSuggestion, AiError> {
    // Defense in depth: the IPC bridge re-checks the gate here so a
    // direct IPC caller that skipped `prepare_request` can't smuggle
    // an arbitrary payload past the "must have key" rule. The check
    // hits the new per-id slot when populated, falls back to the
    // legacy type-keyed slot otherwise.
    let key_present = if preview.provider_id.is_empty() {
        key::has(preview.provider)?
    } else {
        key::has_for_id(&preview.provider_id)?
    };
    if !key_present {
        return Err(AiError::NoProviderKey);
    }
    let suggestion = client::send_with_provider_key(&preview)?;
    // PR #85 — persist the suggestion under the originating finding.
    // Best-effort: a DB write failure shouldn't lose the suggestion
    // the user just paid tokens for. The legacy `preview.finding_id`
    // may be empty for callers built before PR #85 (the field has
    // `#[serde(default)]`); skip persistence in that case.
    if !preview.finding_id.is_empty() {
        if let Err(e) = storage::upsert(&preview.finding_id, &suggestion) {
            eprintln!(
                "ai::send_request: failed to persist suggestion ({}); user sees in-memory only",
                e
            );
        }
    }
    eventlog::record_event(EventInput::new(
        EventKind::SettingsChanged,
        format!(
            "AI suggestion received from {} (model {}).",
            preview.provider.as_str(),
            preview.model
        ),
    ));
    Ok(suggestion)
}

/// PR #85 — Read the persisted AI suggestion for a finding, if any.
/// Used by the FindingDetailPanel to restore the user's last answer
/// when they reopen the drawer.
pub fn get_suggestion(finding_id: &str) -> Result<Option<AiSuggestion>, AiError> {
    storage::get(finding_id)
}

/// PR #85 — Drop the persisted AI suggestion for a finding. Used by
/// the "Clear recommendation" button. Records an event-log row so the
/// audit trail mirrors the lifecycle of the suggestion.
pub fn clear_suggestion(finding_id: &str) -> Result<(), AiError> {
    storage::clear(finding_id)?;
    eventlog::record_event(EventInput::new(
        EventKind::SettingsChanged,
        "AI suggestion cleared for finding.",
    ));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_round_trips_through_storage_form() {
        assert_eq!(Provider::Anthropic.as_str(), "anthropic");
        assert_eq!(Provider::Openai.as_str(), "openai");
        assert_eq!(
            Provider::from_storage("anthropic"),
            Some(Provider::Anthropic)
        );
        assert_eq!(Provider::from_storage("openai"), Some(Provider::Openai));
        assert_eq!(Provider::from_storage(""), None);
        assert_eq!(Provider::from_storage("garbage"), None);
    }
}
