// Integration tests for the app-lock module (Contract 02 + 02-QA).
//
// These exercise the *real* public surface of `applock` against a real
// SQLite database in a temp directory. They cover every Happy Path,
// Error State, and State Transition item from C02-app-lock-QA.md that can
// be verified without a live OS biometric or identity prompt.
//
// Tests are serialized through a module-level mutex because they share the
// `CLOUDSAW_DATA_DIR_OVERRIDE` env var — running them in parallel would race.
// Each test claims the mutex, points the override at a fresh tempdir,
// initializes the schema, and tears down on drop.

use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rusqlite::Connection;
use zeroize::Zeroizing;

use cloudsaw_lib::applock::{
    self, LockPeriod, LockSettings, SecurityQuestionVerdict, SessionState, MAX_SECURITY_ATTEMPTS,
};
use cloudsaw_lib::db::migrations;
use cloudsaw_lib::errors::AppError;

fn env_lock() -> &'static Mutex<()> {
    static L: OnceLock<Mutex<()>> = OnceLock::new();
    L.get_or_init(|| Mutex::new(()))
}

struct Sandbox {
    _guard: std::sync::MutexGuard<'static, ()>,
    dir: PathBuf,
}

impl Sandbox {
    fn new(label: &str) -> Self {
        // Poisoning is fine — a panicking test in another iteration shouldn't
        // stop subsequent tests from claiming the env var.
        let guard = env_lock().lock().unwrap_or_else(|p| p.into_inner());
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("cloudsaw-applock-{label}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        fs::create_dir_all(dir.join("db")).unwrap();
        std::env::set_var("CLOUDSAW_DATA_DIR_OVERRIDE", &dir);
        // Apply migrations so app_lock exists.
        migrations::run(&dir.join("db").join("cloudsaw.db")).unwrap();
        Self { _guard: guard, dir }
    }

    fn db_path(&self) -> PathBuf {
        self.dir.join("db").join("cloudsaw.db")
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        std::env::remove_var("CLOUDSAW_DATA_DIR_OVERRIDE");
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn pw(s: &str) -> Zeroizing<String> {
    Zeroizing::new(s.to_string())
}

// --- Happy Path ----------------------------------------------------------

#[test]
fn first_run_set_password_unlocks_and_persists() {
    let sb = Sandbox::new("firstrun");
    let session = SessionState::new();

    let state = applock::get_state(&session).unwrap();
    assert!(state.first_run, "fresh DB must report first_run = true");
    assert!(
        !state.locked,
        "first_run takes priority over locked in the gate logic"
    );

    applock::set_master_password(&session, pw("correctpassword")).unwrap();
    assert!(session.is_unlocked());

    let state = applock::get_state(&session).unwrap();
    assert!(!state.first_run);
    assert!(!state.locked);

    // The PHC string is stored, and it is in fact Argon2id (not plaintext).
    let conn = Connection::open(sb.db_path()).unwrap();
    let stored: String = conn
        .query_row("SELECT password_hash FROM app_lock WHERE id = 1", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert!(
        stored.starts_with("$argon2id$"),
        "stored value must be a PHC argon2id string, got: {stored}"
    );
    assert!(
        !stored.contains("correctpassword"),
        "plaintext password must never appear in the stored hash"
    );
}

#[test]
fn correct_password_unlocks_and_wrong_does_not() {
    let _sb = Sandbox::new("unlock");
    let session = SessionState::new();
    applock::set_master_password(&session, pw("correctpassword")).unwrap();

    // Simulate "app restart" by minting a new SessionState. Storage outlives
    // the process; SessionState does not.
    let session = SessionState::new();
    assert!(applock::is_locked(&session));

    // Wrong password.
    let err = applock::unlock(&session, pw("wrongpassword")).unwrap_err();
    assert!(matches!(err, AppError::PasswordRejected));
    assert!(applock::is_locked(&session));

    // Correct password.
    applock::unlock(&session, pw("correctpassword")).unwrap();
    assert!(!applock::is_locked(&session));
}

#[test]
fn timed_period_keeps_session_unlocked_across_app_restarts() {
    let _sb = Sandbox::new("timed");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("correctpassword")).unwrap();
    // Default period is 7 days; an immediate "restart" should bootstrap to
    // unlocked because last_unlocked_at was just written.
    let restored = applock::bootstrap_session().unwrap();
    assert!(!applock::is_locked(&restored));
}

#[test]
fn immediate_on_close_relocks_on_every_launch() {
    let _sb = Sandbox::new("immediate");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("correctpassword")).unwrap();
    applock::set_lock_settings(LockSettings {
        lock_period: LockPeriod::Immediate,
        biometric_enabled: false,
    })
    .unwrap();
    let restored = applock::bootstrap_session().unwrap();
    assert!(
        applock::is_locked(&restored),
        "immediate-on-close MUST re-prompt on next launch"
    );
}

#[test]
fn never_relock_stays_unlocked_after_first_unlock() {
    let _sb = Sandbox::new("never");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("correctpassword")).unwrap();
    applock::set_lock_settings(LockSettings {
        lock_period: LockPeriod::Never,
        biometric_enabled: false,
    })
    .unwrap();
    let restored = applock::bootstrap_session().unwrap();
    assert!(
        !applock::is_locked(&restored),
        "never-relock should not re-prompt once the user has unlocked"
    );
}

#[test]
fn lock_settings_round_trip() {
    let _sb = Sandbox::new("settings");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("correctpassword")).unwrap();

    let configured = LockSettings {
        lock_period: LockPeriod::After(86_400),
        biometric_enabled: false,
    };
    applock::set_lock_settings(configured.clone()).unwrap();

    let readback = applock::get_lock_settings().unwrap();
    assert!(matches!(readback.lock_period, LockPeriod::After(86_400)));
    assert!(!readback.biometric_enabled);
}

#[test]
fn change_password_succeeds_with_correct_old() {
    let _sb = Sandbox::new("change_ok");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("originalpw")).unwrap();
    applock::change_password(&s, pw("originalpw"), pw("brandnewpw")).unwrap();
    assert!(applock::verify_password(pw("brandnewpw")).unwrap());
    assert!(!applock::verify_password(pw("originalpw")).unwrap());
}

// --- Error States --------------------------------------------------------

#[test]
fn incorrect_password_gives_binary_failure_no_closeness_hint() {
    let _sb = Sandbox::new("binary");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("correctpassword")).unwrap();

    // "Close" and "totally wrong" must surface as the *same* error variant.
    let close = applock::unlock(&SessionState::new(), pw("correctpasswor")).unwrap_err();
    let far = applock::unlock(&SessionState::new(), pw("zzzzzzzz")).unwrap_err();
    assert!(matches!(close, AppError::PasswordRejected));
    assert!(matches!(far, AppError::PasswordRejected));
    // And the stable code field matches too — that's what the UI keys on.
    assert_eq!(close.code(), far.code());
}

#[test]
fn change_password_with_wrong_old_leaves_old_password_valid() {
    let _sb = Sandbox::new("change_bad");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("originalpw")).unwrap();

    let err = applock::change_password(&s, pw("WRONGOLD"), pw("brandnewpw")).unwrap_err();
    assert!(matches!(err, AppError::PasswordRejected));

    // Critical invariant from Contract 02 edge cases: a failed change leaves
    // the old password still valid.
    assert!(applock::verify_password(pw("originalpw")).unwrap());
    assert!(!applock::verify_password(pw("brandnewpw")).unwrap());
}

#[test]
fn first_run_setup_cannot_be_re_done() {
    let _sb = Sandbox::new("dup");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("originalpw")).unwrap();
    let err = applock::set_master_password(&s, pw("anothernewpw")).unwrap_err();
    assert!(matches!(err, AppError::AlreadyConfigured));
    assert!(applock::verify_password(pw("originalpw")).unwrap());
}

#[test]
fn enabling_biometric_when_unavailable_is_refused() {
    // The platform implementations on macOS/Linux return Unavailable, and the
    // Windows test runner here may or may not have Hello configured. Either
    // way, an Unavailable platform MUST refuse the setting — the test is
    // skipped on a host where biometric actually is Available.
    let _sb = Sandbox::new("bio");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("correctpassword")).unwrap();

    let availability = applock::biometric::availability();
    if matches!(availability, applock::biometric::Availability::Available) {
        eprintln!("skipped: host reports biometric Available, can't exercise refusal");
        return;
    }
    let err = applock::set_lock_settings(LockSettings {
        lock_period: LockPeriod::After(86_400),
        biometric_enabled: true,
    })
    .unwrap_err();
    assert!(matches!(err, AppError::BiometricUnavailable));
}

#[test]
fn unlock_before_setup_returns_not_configured() {
    let _sb = Sandbox::new("notcfg");
    let s = SessionState::new();
    let err = applock::unlock(&s, pw("anything1")).unwrap_err();
    assert!(matches!(err, AppError::NotConfigured));
}

#[test]
fn rapid_failed_attempts_arm_backoff_and_never_lock_out_permanently() {
    let _sb = Sandbox::new("backoff");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("correctpassword")).unwrap();
    let s = SessionState::new();

    // First three wrong attempts return PasswordRejected without backoff.
    for _ in 0..3 {
        let e = applock::unlock(&s, pw("wrongone")).unwrap_err();
        assert!(matches!(e, AppError::PasswordRejected));
    }
    // From the 4th, backoff arms. Subsequent attempts return RateLimited
    // with a bounded delay.
    let mut saw_rate_limit = false;
    let mut max_delay_seen = 0u64;
    for _ in 0..20 {
        match applock::unlock(&s, pw("wrongtwo")) {
            Err(AppError::RateLimited(d)) => {
                saw_rate_limit = true;
                max_delay_seen = max_delay_seen.max(d);
                assert!(d <= 60, "backoff must cap at 60s, saw {d}");
            }
            Err(AppError::PasswordRejected) => {}
            other => panic!("unexpected unlock result during backoff probe: {other:?}"),
        }
    }
    assert!(saw_rate_limit, "backoff MUST eventually fire");
    assert!(
        max_delay_seen > 0,
        "backoff delay should be positive once armed"
    );

    // "Never permanent" — the rate limit MUST be a finite wait, not a flag.
    // We can't sleep the full backoff in a unit test, so verify the property
    // structurally: the session API exposes no "permanently locked" sink, and
    // we just confirmed every error variant we saw was Rejected or
    // RateLimited(finite seconds).
}

#[test]
fn rate_limited_unlock_does_not_succeed_until_wait_elapses() {
    let _sb = Sandbox::new("waitbackoff");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("correctpassword")).unwrap();
    let s = SessionState::new();

    // Burn enough wrong attempts to arm a 1s window.
    let mut wait_secs = 0u64;
    for _ in 0..8 {
        if let Err(AppError::RateLimited(d)) = applock::unlock(&s, pw("wrongthree")) {
            wait_secs = d;
            break;
        }
    }
    assert!(wait_secs >= 1, "expected at least 1s wait, got {wait_secs}");

    // Right now, even the *correct* password must be rate-limited.
    let immediate = applock::unlock(&s, pw("correctpassword"));
    assert!(matches!(immediate, Err(AppError::RateLimited(_))));

    // Sleep just past the smallest backoff window and try again.
    let started = Instant::now();
    std::thread::sleep(Duration::from_millis(1100));
    assert!(started.elapsed() >= Duration::from_secs(1));
    applock::unlock(&s, pw("correctpassword")).unwrap();
    assert!(!applock::is_locked(&s));
}

#[test]
fn successful_unlock_clears_backoff() {
    let _sb = Sandbox::new("clearbo");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("correctpassword")).unwrap();
    let s = SessionState::new();

    // Try a few wrong ones, then one right one, then another wrong one.
    for _ in 0..3 {
        let _ = applock::unlock(&s, pw("wrongfour"));
    }
    applock::unlock(&s, pw("correctpassword")).unwrap();
    // Lock manually and try one wrong; we should be back at attempt-count 1,
    // i.e. PasswordRejected, not RateLimited.
    applock::lock(&s);
    let err = applock::unlock(&s, pw("wrongfive")).unwrap_err();
    assert!(matches!(err, AppError::PasswordRejected));
}

// --- State Transitions ---------------------------------------------------

#[test]
fn manual_lock_then_unlock_round_trip() {
    let _sb = Sandbox::new("manual");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("correctpassword")).unwrap();
    assert!(!applock::is_locked(&s));
    applock::lock(&s);
    assert!(applock::is_locked(&s));
    applock::unlock(&s, pw("correctpassword")).unwrap();
    assert!(!applock::is_locked(&s));
}

#[test]
fn password_change_keeps_session_unlocked_with_new_password() {
    let _sb = Sandbox::new("changekeep");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("originalpw")).unwrap();
    applock::change_password(&s, pw("originalpw"), pw("brandnewpw")).unwrap();
    assert!(
        !applock::is_locked(&s),
        "change-password should keep the session unlocked"
    );
    // The new password is now the one that works on a future unlock.
    applock::lock(&s);
    applock::unlock(&s, pw("brandnewpw")).unwrap();
}

// --- PR #101 — security-question recovery -------------------------------

#[test]
fn security_question_not_configured_by_default() {
    let _sb = Sandbox::new("sq_default");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("originalpw")).unwrap();
    let state = applock::get_state(&s).unwrap();
    assert!(
        !state.security_question_set,
        "fresh app must report security_question_set = false"
    );
    assert_eq!(applock::get_security_question().unwrap(), None);
}

#[test]
fn security_question_set_and_clear_round_trip() {
    let _sb = Sandbox::new("sq_round_trip");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("originalpw")).unwrap();

    applock::set_security_question(
        "Mother's maiden name?".to_string(),
        Zeroizing::new("Smith".to_string()),
    )
    .unwrap();
    assert_eq!(
        applock::get_security_question().unwrap(),
        Some("Mother's maiden name?".to_string())
    );
    assert!(applock::get_state(&s).unwrap().security_question_set);

    applock::clear_security_question().unwrap();
    assert_eq!(applock::get_security_question().unwrap(), None);
    assert!(!applock::get_state(&s).unwrap().security_question_set);
}

#[test]
fn security_answer_verification_is_case_and_whitespace_insensitive() {
    let _sb = Sandbox::new("sq_case");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("originalpw")).unwrap();
    applock::set_security_question(
        "What's the magic word?".to_string(),
        Zeroizing::new("Acorn".to_string()),
    )
    .unwrap();

    // Case + whitespace differences must still verify.
    let v = applock::verify_security_answer(Zeroizing::new("  acorn  ".to_string())).unwrap();
    assert!(matches!(v, SecurityQuestionVerdict::Verified));

    // Truly different answer fails.
    let v = applock::verify_security_answer(Zeroizing::new("wrong".to_string())).unwrap();
    assert!(matches!(v, SecurityQuestionVerdict::Wrong { .. }));
}

#[test]
fn security_answer_three_strikes_blocks_even_correct_answer() {
    let _sb = Sandbox::new("sq_three_strikes");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("originalpw")).unwrap();
    applock::set_security_question("Pet name?".to_string(), Zeroizing::new("Acorn".to_string()))
        .unwrap();

    // Burn through `MAX_SECURITY_ATTEMPTS` wrong answers.
    for i in 0..MAX_SECURITY_ATTEMPTS {
        let v = applock::verify_security_answer(Zeroizing::new(format!("wrong{i}"))).unwrap();
        if i + 1 < MAX_SECURITY_ATTEMPTS {
            assert!(matches!(v, SecurityQuestionVerdict::Wrong { .. }));
        } else {
            assert_eq!(v, SecurityQuestionVerdict::TooManyAttempts);
        }
    }

    // Even with a correct answer, we must stay locked out — the server-side
    // gate is the source of truth and would otherwise be bypassable by
    // a hostile IPC client that races attempts.
    let v = applock::verify_security_answer(Zeroizing::new("Acorn".to_string())).unwrap();
    assert_eq!(v, SecurityQuestionVerdict::TooManyAttempts);

    // Clearing the question resets the counter.
    applock::clear_security_question().unwrap();
    applock::set_security_question("Pet name?".to_string(), Zeroizing::new("Acorn".to_string()))
        .unwrap();
    let v = applock::verify_security_answer(Zeroizing::new("Acorn".to_string())).unwrap();
    assert!(matches!(v, SecurityQuestionVerdict::Verified));
}

#[test]
fn security_answer_correct_resets_attempt_counter() {
    let _sb = Sandbox::new("sq_reset_counter");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("originalpw")).unwrap();
    applock::set_security_question("Pet name?".to_string(), Zeroizing::new("Acorn".to_string()))
        .unwrap();

    // Two wrong answers — counter at 2, still below ceiling.
    let _ = applock::verify_security_answer(Zeroizing::new("x".to_string())).unwrap();
    let _ = applock::verify_security_answer(Zeroizing::new("y".to_string())).unwrap();

    // Correct answer — counter resets to 0.
    let v = applock::verify_security_answer(Zeroizing::new("acorn".to_string())).unwrap();
    assert!(matches!(v, SecurityQuestionVerdict::Verified));

    // Now we should be able to absorb another MAX_SECURITY_ATTEMPTS wrong
    // answers before the gate trips, proving the counter really reset.
    for _ in 0..(MAX_SECURITY_ATTEMPTS - 1) {
        let v = applock::verify_security_answer(Zeroizing::new("nope".to_string())).unwrap();
        assert!(matches!(v, SecurityQuestionVerdict::Wrong { .. }));
    }
}

#[test]
fn recovery_unlock_via_question_installs_new_password() {
    let _sb = Sandbox::new("sq_recovery");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("originalpw")).unwrap();
    applock::set_security_question("Pet name?".to_string(), Zeroizing::new("Acorn".to_string()))
        .unwrap();
    // Lock the session to mirror the unlock-screen flow.
    applock::lock(&s);

    let v = applock::recovery_unlock_via_question(
        &s,
        Zeroizing::new("Acorn".to_string()),
        Zeroizing::new("newpassword123".to_string()),
    )
    .unwrap();
    assert_eq!(v, SecurityQuestionVerdict::Verified);
    assert!(!applock::is_locked(&s), "recovery must unlock the session");

    // The new password works; the old one no longer does.
    applock::lock(&s);
    let err = applock::unlock(&s, pw("originalpw")).unwrap_err();
    assert!(matches!(err, AppError::PasswordRejected));
    applock::unlock(&s, pw("newpassword123")).unwrap();
}

#[test]
fn recovery_unlock_via_question_with_wrong_answer_does_not_change_password() {
    let _sb = Sandbox::new("sq_recovery_wrong");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("originalpw")).unwrap();
    applock::set_security_question("Pet name?".to_string(), Zeroizing::new("Acorn".to_string()))
        .unwrap();
    applock::lock(&s);

    let v = applock::recovery_unlock_via_question(
        &s,
        Zeroizing::new("wrong".to_string()),
        Zeroizing::new("newpassword123".to_string()),
    )
    .unwrap();
    assert!(matches!(v, SecurityQuestionVerdict::Wrong { .. }));
    assert!(
        applock::is_locked(&s),
        "wrong answer must leave session locked"
    );

    // Original password must still work.
    applock::unlock(&s, pw("originalpw")).unwrap();
}

#[test]
fn security_question_refused_without_master_password() {
    let _sb = Sandbox::new("sq_no_master");
    // Don't call set_master_password — we're in first-run state.
    let err = applock::set_security_question(
        "Pet name?".to_string(),
        Zeroizing::new("Acorn".to_string()),
    )
    .unwrap_err();
    assert!(matches!(err, AppError::NotConfigured));
}

#[test]
fn security_question_validates_input_lengths() {
    let _sb = Sandbox::new("sq_validation");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("originalpw")).unwrap();

    // Too-short question (< 4 chars).
    let err = applock::set_security_question("ab".to_string(), Zeroizing::new("Acorn".to_string()))
        .unwrap_err();
    assert!(matches!(err, AppError::InvalidInput(_)));

    // Whitespace-only answer normalizes to empty.
    let err =
        applock::set_security_question("Question?".to_string(), Zeroizing::new("   ".to_string()))
            .unwrap_err();
    assert!(matches!(err, AppError::InvalidInput(_)));
}

#[test]
fn security_question_answer_hash_is_argon2_not_plaintext() {
    let sb = Sandbox::new("sq_hash_shape");
    let s = SessionState::new();
    applock::set_master_password(&s, pw("originalpw")).unwrap();
    applock::set_security_question("Pet name?".to_string(), Zeroizing::new("Acorn".to_string()))
        .unwrap();

    let conn = Connection::open(sb.db_path()).unwrap();
    let stored: String = conn
        .query_row(
            "SELECT security_answer_hash FROM app_lock WHERE id = 1",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(
        stored.starts_with("$argon2id$"),
        "answer hash must be a PHC argon2id string, got: {stored}"
    );
    assert!(
        !stored.to_lowercase().contains("acorn"),
        "plaintext answer must never appear in the stored hash"
    );
}
