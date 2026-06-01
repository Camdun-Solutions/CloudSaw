-- Migration 0016 — General settings (PR #88).
--
-- Adds two free-form fields to the existing key/value settings
-- table that drive the new "General" Settings tab + the Account
-- Info card on the Dashboard:
--
--   * `general_name`           — the display name surfaced as
--                                "Welcome back, {name}!" on the
--                                dashboard. Empty by default; the
--                                onboarding flow asks for it early.
--   * `general_contact_email`  — the account-owner contact email.
--                                Used as the default From address
--                                on outbound integrations + shown
--                                on the Dashboard's Account Info
--                                card so the user can confirm the
--                                value at a glance.
--
-- Both are NON-secret. They live in the same `settings` table the
-- AI-context fields already use (added in migration 0010). The
-- empty-string default mirrors that pattern.

INSERT INTO settings (key, value, updated_at) VALUES
    ('general_name',          '', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    ('general_contact_email', '', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
