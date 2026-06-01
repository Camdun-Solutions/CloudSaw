// SQLite-backed read/write for the single `app_lock` row.
//
// Every function here opens its own connection and closes it on return.
// SQLite handles concurrency for us; app-lock operations are infrequent
// (first-run, unlock, settings change) so pooling isn't worth the complexity.
//
// CLAUDE.md §4.5: SQL is parameterized everywhere. No string interpolation.

use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension};

use crate::db::paths::app_data_dir;
use crate::errors::AppError;

/// Snapshot of the persisted lock state. Hashes never cross IPC; the
/// question itself is safe to surface (it's user-authored prompt text, not
/// a secret).
#[derive(Debug, Clone)]
pub struct AppLockRow {
    pub password_hash: Option<String>,
    pub biometric_enabled: bool,
    /// `None` encodes "never re-lock"; `Some(0)` encodes "lock on close";
    /// `Some(n>0)` is the timed period in seconds.
    pub lock_period_seconds: Option<i64>,
    pub last_unlocked_at: Option<DateTime<Utc>>,
    /// PR #101 — optional security-question recovery (Contract 02 addendum).
    /// Both `security_question` and `security_answer_hash` are set or cleared
    /// together; neither half ever exists alone.
    pub security_question: Option<String>,
    pub security_answer_hash: Option<String>,
    pub security_attempts: i64,
}

fn db_path() -> Result<std::path::PathBuf, AppError> {
    Ok(app_data_dir()?.join("db").join("cloudsaw.db"))
}

fn open() -> Result<Connection, AppError> {
    let path = db_path()?;
    Connection::open(&path).map_err(|e| AppError::Db(format!("open {}: {e}", path.display())))
}

pub fn read() -> Result<AppLockRow, AppError> {
    let conn = open()?;
    read_with(&conn)
}

pub fn read_with(conn: &Connection) -> Result<AppLockRow, AppError> {
    let row = conn
        .query_row(
            "SELECT password_hash, biometric_enabled, lock_period_seconds, last_unlocked_at,
                    security_question, security_answer_hash, security_attempts
             FROM app_lock WHERE id = 1",
            [],
            |r| {
                let password_hash: Option<String> = r.get(0)?;
                let biometric_enabled: i64 = r.get(1)?;
                let lock_period_seconds: Option<i64> = r.get(2)?;
                let last_unlocked_at: Option<String> = r.get(3)?;
                let security_question: Option<String> = r.get(4)?;
                let security_answer_hash: Option<String> = r.get(5)?;
                let security_attempts: i64 = r.get(6)?;
                Ok((
                    password_hash,
                    biometric_enabled != 0,
                    lock_period_seconds,
                    last_unlocked_at,
                    security_question,
                    security_answer_hash,
                    security_attempts,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| AppError::Db("app_lock row missing — migration not applied?".into()))?;

    let last_unlocked_at = match row.3 {
        Some(s) => Some(
            DateTime::parse_from_rfc3339(&s)
                .map_err(|e| AppError::Db(format!("bad last_unlocked_at: {e}")))?
                .with_timezone(&Utc),
        ),
        None => None,
    };

    Ok(AppLockRow {
        password_hash: row.0,
        biometric_enabled: row.1,
        lock_period_seconds: row.2,
        last_unlocked_at,
        security_question: row.4,
        security_answer_hash: row.5,
        security_attempts: row.6,
    })
}

/// Write the password hash. Used by first-run setup, change-password, and
/// recovery flows. Pass `None` to clear (not currently exposed via IPC; kept
/// for tests).
pub fn set_password_hash(hash: Option<&str>) -> Result<(), AppError> {
    let conn = open()?;
    conn.execute(
        "UPDATE app_lock SET password_hash = ?1, updated_at = ?2 WHERE id = 1",
        params![hash, Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

pub fn set_biometric_enabled(enabled: bool) -> Result<(), AppError> {
    let conn = open()?;
    conn.execute(
        "UPDATE app_lock SET biometric_enabled = ?1, updated_at = ?2 WHERE id = 1",
        params![enabled as i64, Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

pub fn set_lock_period_seconds(period: Option<i64>) -> Result<(), AppError> {
    let conn = open()?;
    conn.execute(
        "UPDATE app_lock SET lock_period_seconds = ?1, updated_at = ?2 WHERE id = 1",
        params![period, Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

pub fn record_unlock(now: DateTime<Utc>) -> Result<(), AppError> {
    let conn = open()?;
    conn.execute(
        "UPDATE app_lock SET last_unlocked_at = ?1, updated_at = ?2 WHERE id = 1",
        params![now.to_rfc3339(), now.to_rfc3339()],
    )?;
    Ok(())
}

/// Atomic change-password: verify the OLD hash, then write the NEW hash, in a
/// single transaction so a failure leaves the original password valid
/// (Contract 02 edge case).
pub fn replace_password_hash_atomic(
    expected_old_hash_check: impl FnOnce(&str) -> Result<bool, AppError>,
    new_hash: &str,
) -> Result<(), AppError> {
    let mut conn = open()?;
    let tx = conn.transaction()?;
    let current: Option<String> = tx
        .query_row("SELECT password_hash FROM app_lock WHERE id = 1", [], |r| {
            r.get(0)
        })
        .optional()?
        .ok_or_else(|| AppError::Db("app_lock row missing".into()))?;
    let current = current.ok_or(AppError::NotConfigured)?;

    if !expected_old_hash_check(&current)? {
        return Err(AppError::PasswordRejected);
    }

    tx.execute(
        "UPDATE app_lock SET password_hash = ?1, updated_at = ?2 WHERE id = 1",
        params![new_hash, Utc::now().to_rfc3339()],
    )?;
    tx.commit()?;
    Ok(())
}

/// Set or replace the security question + Argon2id answer hash. Stored as a
/// pair so the row never has one half without the other. The attempt counter
/// resets to zero — a freshly-set question starts from a clean slate.
pub fn set_security_question(question: &str, answer_phc: &str) -> Result<(), AppError> {
    let conn = open()?;
    conn.execute(
        "UPDATE app_lock
            SET security_question = ?1,
                security_answer_hash = ?2,
                security_attempts = 0,
                updated_at = ?3
          WHERE id = 1",
        params![question, answer_phc, Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

/// Clear the security question, its answer hash, and the attempt counter in
/// one shot. Used by both an explicit "remove" action and by the Reset flow.
pub fn clear_security_question() -> Result<(), AppError> {
    let conn = open()?;
    conn.execute(
        "UPDATE app_lock
            SET security_question = NULL,
                security_answer_hash = NULL,
                security_attempts = 0,
                updated_at = ?1
          WHERE id = 1",
        params![Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

/// Increment the wrong-answer counter and return the new value. The 3-strikes
/// gate is enforced in Rust so a hostile IPC client can't bypass it by
/// short-circuiting the frontend.
pub fn bump_security_attempts() -> Result<i64, AppError> {
    let mut conn = open()?;
    let tx = conn.transaction()?;
    tx.execute(
        "UPDATE app_lock
            SET security_attempts = security_attempts + 1,
                updated_at = ?1
          WHERE id = 1",
        params![Utc::now().to_rfc3339()],
    )?;
    let next: i64 = tx.query_row(
        "SELECT security_attempts FROM app_lock WHERE id = 1",
        [],
        |r| r.get(0),
    )?;
    tx.commit()?;
    Ok(next)
}

/// Reset the wrong-answer counter to zero (called after a correct answer).
pub fn reset_security_attempts() -> Result<(), AppError> {
    let conn = open()?;
    conn.execute(
        "UPDATE app_lock SET security_attempts = 0, updated_at = ?1 WHERE id = 1",
        params![Utc::now().to_rfc3339()],
    )?;
    Ok(())
}
