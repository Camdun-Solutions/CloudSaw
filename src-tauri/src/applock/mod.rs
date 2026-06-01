// App-lock module — Contract 02.
//
// The master password is a **UI lock only**, not an encryption key. It gates
// access to the app window; it does NOT encrypt anything at rest. See
// Contract C02-app-lock.md and CLAUDE.md §5.
//
// Public surface (mirrors the contract's "Expected Output"):
//
//     set_master_password(password)              first-run only
//     verify_password(password) -> bool          read-only check
//     change_password(old, new)                  atomic swap
//     is_locked() -> bool                        in-memory session state
//     unlock(password)                           password unlock
//     unlock_with_biometric()                    biometric unlock
//     lock()                                     manual lock
//     recovery_unlock(new_password)              after OS identity verify
//     get_lock_settings() -> LockSettings
//     set_lock_settings(LockSettings)
//     get_security_question() -> Option<String>
//     set_security_question(question, answer)
//     clear_security_question()
//     verify_security_answer(answer) -> SecurityQuestionVerdict
//
// All private helpers (storage layout, hashing parameters, session-state
// shape) are deliberately not re-exported — the contract specifies behavior
// and public shape, not internals.

use std::sync::Arc;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::errors::AppError;

pub mod biometric;
mod hashing;
pub mod identity;
mod session;
mod storage;

pub use session::SessionState;

// --- Public types --------------------------------------------------------

/// Re-lock cadence. Encoded uniformly across SQLite, IPC, and the UI so we
/// don't have three almost-equivalent shapes to keep in sync.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind", content = "seconds")]
pub enum LockPeriod {
    /// Lock immediately when the last window closes; next launch always
    /// re-prompts.
    Immediate,
    /// Re-prompt after `n` seconds of inactivity.
    After(u64),
    /// Don't re-prompt until the user manually locks.
    Never,
}

impl LockPeriod {
    fn to_storage(self) -> Option<i64> {
        match self {
            LockPeriod::Immediate => Some(0),
            LockPeriod::After(s) => Some(s as i64),
            LockPeriod::Never => None,
        }
    }

    fn from_storage(v: Option<i64>) -> LockPeriod {
        match v {
            None => LockPeriod::Never,
            Some(0) => LockPeriod::Immediate,
            Some(n) if n > 0 => LockPeriod::After(n as u64),
            // Negative would be a corrupted row; treat conservatively.
            Some(_) => LockPeriod::Immediate,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LockSettings {
    pub lock_period: LockPeriod,
    pub biometric_enabled: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct LockState {
    /// True until a password has been set.
    pub first_run: bool,
    /// True if the current process needs the user to authenticate before the
    /// main UI is shown.
    pub locked: bool,
    pub settings: LockSettings,
    pub biometric_availability: biometric::Availability,
    pub recovery_available: bool,
    /// PR #101 — true iff a security-question / answer pair has been set.
    /// Drives the "Forgot password?" link on the unlock screen and the
    /// state of the App Lock → Security Question subsection in Settings.
    /// The question text itself is NEVER bundled in LockState — surfacing
    /// it from a global state poll would leak it onto the locked screen
    /// before the user clicks Forgot password. The UI fetches it on demand.
    pub security_question_set: bool,
}

/// Result of `verify_security_answer`. The wrong-answer count is enforced
/// server-side so a hostile IPC client can't bypass the 3-strikes gate by
/// short-circuiting the frontend; `TooManyAttempts` is the terminal state
/// after the gate trips, and remains terminal until the question is cleared
/// or the user runs Reset Application.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum SecurityQuestionVerdict {
    /// Answer matched the stored hash. Counter has been reset to zero.
    Verified,
    /// Answer did not match. The frontend should display the new count
    /// and the maximum allowed attempts.
    Wrong { attempts: u32, max: u32 },
    /// The 3-strikes ceiling has been hit. The frontend should hide the
    /// answer field and offer Reset Application instead.
    TooManyAttempts,
}

/// Maximum wrong-answer attempts before the security-question path locks
/// out and the frontend offers Reset Application. Kept in lock-step with
/// the i18n strings that say "after 3 wrong answers".
pub const MAX_SECURITY_ATTEMPTS: i64 = 3;
const MIN_QUESTION_LEN: usize = 4;
const MAX_QUESTION_LEN: usize = 200;
const MIN_ANSWER_LEN: usize = 1;
const MAX_ANSWER_LEN: usize = 200;

// --- Bootstrap (called from lib::run) ------------------------------------

/// Decide the initial in-process lock state at app launch. Consumes the
/// stored `last_unlocked_at` and the configured period to produce a verdict.
pub fn bootstrap_session() -> Result<Arc<SessionState>, AppError> {
    let state = Arc::new(SessionState::new());
    let row = storage::read()?;
    let period = LockPeriod::from_storage(row.lock_period_seconds);
    let initially_unlocked = match (row.password_hash.as_deref(), period, row.last_unlocked_at) {
        // No password yet → not locked; the first-run UI takes over.
        (None, _, _) => false,
        // immediate-on-close: every launch re-prompts.
        (Some(_), LockPeriod::Immediate, _) => false,
        // never-relock: unlocked iff we've ever unlocked before.
        (Some(_), LockPeriod::Never, Some(_)) => true,
        (Some(_), LockPeriod::Never, None) => false,
        // timed: unlocked iff still within the window.
        (Some(_), LockPeriod::After(secs), Some(last)) => {
            let elapsed = Utc::now().signed_duration_since(last);
            elapsed.num_seconds() >= 0 && (elapsed.num_seconds() as u64) < secs
        }
        (Some(_), LockPeriod::After(_), None) => false,
    };
    if initially_unlocked {
        state.mark_unlocked();
    }
    Ok(state)
}

// --- Validation helpers --------------------------------------------------

const MIN_PASSWORD_LEN: usize = 8;
const MAX_PASSWORD_LEN: usize = 1024;

fn validate_new_password(pw: &str) -> Result<(), AppError> {
    let len = pw.chars().count();
    if len < MIN_PASSWORD_LEN {
        return Err(AppError::InvalidInput("password too short".into()));
    }
    if len > MAX_PASSWORD_LEN {
        return Err(AppError::InvalidInput("password too long".into()));
    }
    Ok(())
}

// --- Public API ---------------------------------------------------------

pub fn get_state(session: &SessionState) -> Result<LockState, AppError> {
    let row = storage::read()?;
    let first_run = row.password_hash.is_none();
    let settings = LockSettings {
        lock_period: LockPeriod::from_storage(row.lock_period_seconds),
        biometric_enabled: row.biometric_enabled,
    };
    let locked = !first_run && !session.is_unlocked();
    let security_question_set =
        row.security_question.is_some() && row.security_answer_hash.is_some();
    Ok(LockState {
        first_run,
        locked,
        settings,
        biometric_availability: biometric::availability(),
        recovery_available: identity::is_available(),
        security_question_set,
    })
}

pub fn get_lock_settings() -> Result<LockSettings, AppError> {
    let row = storage::read()?;
    Ok(LockSettings {
        lock_period: LockPeriod::from_storage(row.lock_period_seconds),
        biometric_enabled: row.biometric_enabled,
    })
}

/// First-run setup. Refuses if a password is already configured — the change
/// flow is the only path to overwrite an existing hash.
pub fn set_master_password(
    session: &SessionState,
    password: Zeroizing<String>,
) -> Result<(), AppError> {
    validate_new_password(&password)?;
    let row = storage::read()?;
    if row.password_hash.is_some() {
        return Err(AppError::AlreadyConfigured);
    }
    let phc = hashing::hash_password(&password)?;
    storage::set_password_hash(Some(&phc))?;
    let now = Utc::now();
    storage::record_unlock(now)?;
    session.mark_unlocked();
    Ok(())
}

/// Read-only verification. Does NOT mutate session state and does NOT touch
/// the rate limiter. Useful for re-confirming the password inside protected
/// flows (e.g. enabling biometric).
pub fn verify_password(password: Zeroizing<String>) -> Result<bool, AppError> {
    let row = storage::read()?;
    let phc = row.password_hash.ok_or(AppError::NotConfigured)?;
    hashing::verify_password(&phc, &password)
}

pub fn change_password(
    session: &SessionState,
    old: Zeroizing<String>,
    new: Zeroizing<String>,
) -> Result<(), AppError> {
    validate_new_password(&new)?;
    // Re-hash up front so a hash failure doesn't leave us between two states.
    let new_phc = hashing::hash_password(&new)?;
    storage::replace_password_hash_atomic(
        |stored| hashing::verify_password(stored, &old),
        &new_phc,
    )?;
    // Treat a successful change as a fresh unlock — it just proved presence.
    let now = Utc::now();
    storage::record_unlock(now)?;
    session.mark_unlocked();
    // Event log: master-password change. NEVER includes the password
    // itself or any portion of it (CLAUDE.md §4.4 redaction).
    crate::eventlog::record_simple(
        crate::eventlog::EventKind::MasterPasswordChanged,
        "Master password changed.",
    );
    Ok(())
}

pub fn is_locked(session: &SessionState) -> bool {
    !session.is_unlocked()
}

pub fn lock(session: &SessionState) {
    session.mark_locked();
}

/// Password unlock. Returns `Ok(())` on success; `PasswordRejected` on
/// mismatch; `RateLimited(seconds)` if the user is currently in backoff.
/// All three failure paths reveal the same amount of information — the
/// caller cannot tell a "close" password from a totally wrong one.
pub fn unlock(session: &SessionState, password: Zeroizing<String>) -> Result<(), AppError> {
    if let Some(remaining) = session.check_backoff() {
        return Err(session::backoff_to_error(remaining));
    }
    let row = storage::read()?;
    let phc = row.password_hash.ok_or(AppError::NotConfigured)?;
    match hashing::verify_password(&phc, &password)? {
        true => {
            storage::record_unlock(Utc::now())?;
            session.mark_unlocked();
            Ok(())
        }
        false => {
            let delay = session.record_failure();
            if delay.is_zero() {
                Err(AppError::PasswordRejected)
            } else {
                Err(session::backoff_to_error(delay))
            }
        }
    }
}

/// Biometric unlock. Only succeeds when:
///   * biometric is enabled in settings,
///   * the platform reports biometric available,
///   * the user passes the OS biometric prompt.
pub fn unlock_with_biometric(session: &SessionState, reason: &str) -> Result<(), AppError> {
    if let Some(remaining) = session.check_backoff() {
        return Err(session::backoff_to_error(remaining));
    }
    let row = storage::read()?;
    if row.password_hash.is_none() {
        return Err(AppError::NotConfigured);
    }
    if !row.biometric_enabled {
        return Err(AppError::BiometricUnavailable);
    }
    match biometric::prompt(reason)? {
        biometric::Verdict::Verified => {
            storage::record_unlock(Utc::now())?;
            session.mark_unlocked();
            Ok(())
        }
        biometric::Verdict::Declined => {
            // A declined biometric prompt is a presence failure, not a wrong
            // password — count it for backoff so a hostile user can't spam
            // the prompt either.
            let delay = session.record_failure();
            if delay.is_zero() {
                Err(AppError::PasswordRejected)
            } else {
                Err(session::backoff_to_error(delay))
            }
        }
    }
}

/// Recovery flow. The caller MUST have already passed the OS identity prompt
/// (we re-check here so a malicious IPC client can't skip it). On success,
/// installs `new_password` as the master password and unlocks the session.
///
/// Recovery never reveals or returns the old password (Contract 02 constraint).
pub fn recovery_unlock(
    session: &SessionState,
    new_password: Zeroizing<String>,
    reason: &str,
) -> Result<(), AppError> {
    validate_new_password(&new_password)?;
    let row = storage::read()?;
    if row.password_hash.is_none() {
        // Recovery before first-run is undefined — fall back to first-run
        // setup rather than silently treating recovery as setup.
        return Err(AppError::NotConfigured);
    }
    match identity::prompt(reason)? {
        identity::Verdict::Verified => {
            let phc = hashing::hash_password(&new_password)?;
            storage::set_password_hash(Some(&phc))?;
            storage::record_unlock(Utc::now())?;
            session.mark_unlocked();
            crate::eventlog::record_simple(
                crate::eventlog::EventKind::MasterPasswordReset,
                "Master password reset via OS identity prompt.",
            );
            Ok(())
        }
        identity::Verdict::Declined => {
            // Failed identity check counts toward backoff for the same
            // reason as a declined biometric.
            let delay = session.record_failure();
            if delay.is_zero() {
                Err(AppError::PasswordRejected)
            } else {
                Err(session::backoff_to_error(delay))
            }
        }
    }
}

pub fn set_lock_settings(settings: LockSettings) -> Result<(), AppError> {
    // Refuse to enable biometric on a platform that doesn't expose it.
    if settings.biometric_enabled
        && !matches!(
            biometric::availability(),
            biometric::Availability::Available
        )
    {
        return Err(AppError::BiometricUnavailable);
    }
    storage::set_lock_period_seconds(settings.lock_period.to_storage())?;
    storage::set_biometric_enabled(settings.biometric_enabled)?;
    Ok(())
}

// --- Security-question recovery (Contract 02 addendum) -------------------
//
// Knowledge-factor alternative to the biometric/OS-identity recovery path.
// Designed to be additive: a user can configure the question, the biometric,
// both, or neither. The two paths never interact — clearing one does not
// touch the other.
//
// Answer hashing uses the same Argon2id parameters as the master password.
// The answer is normalized (trim + lowercase) before hashing so a user typing
// "Acorn" can verify against a stored "acorn" — matching universal "case-
// insensitive" expectations of every other product that ships this feature.
// The plaintext answer never crosses any boundary that persists it.

fn validate_question(q: &str) -> Result<(), AppError> {
    let len = q.chars().count();
    if len < MIN_QUESTION_LEN {
        return Err(AppError::InvalidInput("question too short".into()));
    }
    if len > MAX_QUESTION_LEN {
        return Err(AppError::InvalidInput("question too long".into()));
    }
    Ok(())
}

fn validate_answer(a: &str) -> Result<(), AppError> {
    // Normalize-then-measure, because trailing whitespace should not count
    // toward the minimum length.
    let normalized = normalize_answer(a);
    let len = normalized.chars().count();
    if len < MIN_ANSWER_LEN {
        return Err(AppError::InvalidInput("answer too short".into()));
    }
    if len > MAX_ANSWER_LEN {
        return Err(AppError::InvalidInput("answer too long".into()));
    }
    Ok(())
}

fn normalize_answer(a: &str) -> String {
    a.trim().to_lowercase()
}

/// Return the configured security question text, or `None` if none set. The
/// question is user-authored prompt content (e.g. "Mother's maiden name") —
/// not a secret — but the UI fetches it on demand rather than embedding it
/// in `LockState` to avoid surfacing the prompt before the user has clicked
/// Forgot password.
pub fn get_security_question() -> Result<Option<String>, AppError> {
    let row = storage::read()?;
    Ok(row.security_question)
}

/// Set or replace the security question + answer. Resets the wrong-answer
/// counter to zero. Refuses if no master password has been configured —
/// adding a recovery factor before a password exists is undefined.
pub fn set_security_question(question: String, answer: Zeroizing<String>) -> Result<(), AppError> {
    // Check the master-password gate BEFORE input validation — if no
    // password is set, that's the actionable error the user needs,
    // and a "your question is too short" message would be misleading.
    let row = storage::read()?;
    if row.password_hash.is_none() {
        return Err(AppError::NotConfigured);
    }
    validate_question(&question)?;
    validate_answer(&answer)?;
    let normalized = Zeroizing::new(normalize_answer(&answer));
    let phc = hashing::hash_password(&normalized)?;
    storage::set_security_question(question.trim(), &phc)?;
    Ok(())
}

/// Remove the security question + answer. Idempotent — clearing when nothing
/// is set is a no-op.
pub fn clear_security_question() -> Result<(), AppError> {
    storage::clear_security_question()?;
    Ok(())
}

/// Verify a user-supplied answer against the stored hash. The 3-strikes gate
/// is enforced here rather than in the UI: once `MAX_SECURITY_ATTEMPTS` is
/// reached, this function returns `TooManyAttempts` on every subsequent call
/// (including with a correct answer) until the question is cleared.
///
/// On `Verified`, this does NOT unlock the session — the caller is expected
/// to flow into the existing recovery_unlock path (which sets a new password
/// and unlocks atomically). The success here just proves the knowledge factor.
pub fn verify_security_answer(
    answer: Zeroizing<String>,
) -> Result<SecurityQuestionVerdict, AppError> {
    let row = storage::read()?;
    let stored_phc = row
        .security_answer_hash
        .ok_or_else(|| AppError::InvalidInput("security question not configured".into()))?;

    // Server-side gate: once we're past the ceiling, ALL future calls are
    // `TooManyAttempts` — even ones that would otherwise verify. This
    // prevents a hostile IPC client from sneaking past the limit by, e.g.,
    // racing a `set_security_question` reset between calls.
    if row.security_attempts >= MAX_SECURITY_ATTEMPTS {
        return Ok(SecurityQuestionVerdict::TooManyAttempts);
    }

    let normalized = Zeroizing::new(normalize_answer(&answer));
    let matches = hashing::verify_password(&stored_phc, &normalized)?;
    if matches {
        storage::reset_security_attempts()?;
        Ok(SecurityQuestionVerdict::Verified)
    } else {
        let next = storage::bump_security_attempts()?;
        if next >= MAX_SECURITY_ATTEMPTS {
            Ok(SecurityQuestionVerdict::TooManyAttempts)
        } else {
            Ok(SecurityQuestionVerdict::Wrong {
                attempts: next as u32,
                max: MAX_SECURITY_ATTEMPTS as u32,
            })
        }
    }
}

/// Atomic recovery via security question: re-verify the answer (so a hostile
/// IPC client can't skip the gate) and, on success, replace the master
/// password with `new_password` and unlock the session.
///
/// The verdict mirrors `verify_security_answer` — the only success path is
/// `Verified`, in which case the password has been replaced and the session
/// is now unlocked. `Wrong` and `TooManyAttempts` leave the password
/// unchanged; the caller (or the user) can choose to retry or to escalate
/// to a full Reset Application.
///
/// Mirrors `recovery_unlock` (the biometric/OS-identity path): never reveals
/// or returns the old password, and records a `MasterPasswordReset` event.
pub fn recovery_unlock_via_question(
    session: &SessionState,
    answer: Zeroizing<String>,
    new_password: Zeroizing<String>,
) -> Result<SecurityQuestionVerdict, AppError> {
    validate_new_password(&new_password)?;
    let row = storage::read()?;
    if row.password_hash.is_none() {
        return Err(AppError::NotConfigured);
    }
    let stored_phc = row
        .security_answer_hash
        .ok_or_else(|| AppError::InvalidInput("security question not configured".into()))?;

    if row.security_attempts >= MAX_SECURITY_ATTEMPTS {
        return Ok(SecurityQuestionVerdict::TooManyAttempts);
    }

    let normalized = Zeroizing::new(normalize_answer(&answer));
    let matches = hashing::verify_password(&stored_phc, &normalized)?;
    if !matches {
        let next = storage::bump_security_attempts()?;
        return Ok(if next >= MAX_SECURITY_ATTEMPTS {
            SecurityQuestionVerdict::TooManyAttempts
        } else {
            SecurityQuestionVerdict::Wrong {
                attempts: next as u32,
                max: MAX_SECURITY_ATTEMPTS as u32,
            }
        });
    }

    // Answer verified. Install the new password, reset the counter, and
    // unlock. Each storage call is its own SQL statement — a failure mid-way
    // leaves the OLD password valid (the answer hash is still in place), so
    // the user can retry.
    let new_phc = hashing::hash_password(&new_password)?;
    storage::set_password_hash(Some(&new_phc))?;
    storage::reset_security_attempts()?;
    storage::record_unlock(Utc::now())?;
    session.mark_unlocked();
    crate::eventlog::record_simple(
        crate::eventlog::EventKind::MasterPasswordReset,
        "Master password reset via security question.",
    );
    Ok(SecurityQuestionVerdict::Verified)
}
