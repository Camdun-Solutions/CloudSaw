// General settings — name + contact email (PR #88).
//
// Two non-secret free-form fields stored in the existing `settings`
// table (migration 0016). They drive:
//
//   * The dashboard greeting ("Welcome back, {name}!").
//   * The Account Info card on the dashboard.
//   * The default From / signature on outbound integrations (future
//     PR — exposed now so the data is there when those land).
//
// The values are read by the frontend on every dashboard mount, so
// the read path is cheap: one query, two rows.

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::db::paths::app_data_dir;
use crate::errors::AppError;
use crate::eventlog::{self, EventInput, EventKind};

const KEY_NAME: &str = "general_name";
const KEY_CONTACT_EMAIL: &str = "general_contact_email";

/// Max characters accepted by `set_settings`. Generous enough for a
/// long display name + a full email, but cuts off a runaway paste so
/// the row doesn't blow up.
pub const NAME_MAX_LEN: usize = 120;
pub const EMAIL_MAX_LEN: usize = 254;

/// IPC-facing shape. Both fields are user-supplied strings; the
/// frontend trims before display, but the storage layer ALSO trims
/// on save so a stored value never carries trailing whitespace.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GeneralSettings {
    pub name: String,
    pub contact_email: String,
}

#[derive(Debug, Error)]
pub enum GeneralError {
    #[error("invalid input: {0}")]
    InvalidInput(&'static str),

    #[error("db: {0}")]
    Db(String),

    #[error("io: {0}")]
    Io(String),
}

impl From<rusqlite::Error> for GeneralError {
    fn from(e: rusqlite::Error) -> Self {
        GeneralError::Db(e.to_string())
    }
}

impl From<GeneralError> for AppError {
    fn from(e: GeneralError) -> Self {
        match e {
            GeneralError::InvalidInput(f) => AppError::InvalidInput(f.into()),
            GeneralError::Db(m) => AppError::Db(m),
            GeneralError::Io(m) => AppError::Io(m),
        }
    }
}

fn db_path() -> Result<std::path::PathBuf, GeneralError> {
    Ok(app_data_dir()
        .map_err(|e| GeneralError::Io(e.to_string()))?
        .join("db")
        .join("cloudsaw.db"))
}

fn open() -> Result<Connection, GeneralError> {
    Connection::open(db_path()?).map_err(GeneralError::from)
}

fn read_value(conn: &Connection, key: &str) -> Result<String, GeneralError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![key],
            |r| r.get(0),
        )
        .optional()?;
    Ok(raw.unwrap_or_default())
}

fn write_value(key: &str, value: &str) -> Result<(), GeneralError> {
    let conn = open()?;
    let now = chrono::Utc::now().to_rfc3339();
    conn.execute(
        "INSERT INTO settings (key, value, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value,
                                       updated_at = excluded.updated_at",
        params![key, value, now],
    )?;
    Ok(())
}

/// Read both fields. Returns empty strings for unset values so the UI
/// doesn't have to special-case "row missing" vs "row is empty" — the
/// migration seeded both keys at empty.
pub fn get_settings() -> Result<GeneralSettings, GeneralError> {
    let conn = open()?;
    Ok(GeneralSettings {
        name: read_value(&conn, KEY_NAME)?,
        contact_email: read_value(&conn, KEY_CONTACT_EMAIL)?,
    })
}

/// Save both fields. Trims and length-caps each value before write.
/// Empty strings are accepted (= cleared); the row stays, the value
/// becomes empty.
///
/// Does NOT validate the email shape — the frontend's HTML input
/// already filters obviously-broken values, and we don't want to
/// reject a literal address the user actually uses just because our
/// regex is wrong.
pub fn set_settings(input: GeneralSettings) -> Result<(), GeneralError> {
    let trimmed_name = input.name.trim();
    let trimmed_email = input.contact_email.trim();
    if trimmed_name.chars().count() > NAME_MAX_LEN {
        return Err(GeneralError::InvalidInput("general_name"));
    }
    if trimmed_email.chars().count() > EMAIL_MAX_LEN {
        return Err(GeneralError::InvalidInput("general_contact_email"));
    }
    write_value(KEY_NAME, trimmed_name)?;
    write_value(KEY_CONTACT_EMAIL, trimmed_email)?;
    eventlog::record_event(EventInput::new(
        EventKind::SettingsChanged,
        "General settings updated.",
    ));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn name_max_len_is_120() {
        // Sanity: the cap matches the frontend's textarea `maxLength`.
        assert_eq!(NAME_MAX_LEN, 120);
    }
}
