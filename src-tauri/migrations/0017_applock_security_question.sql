-- Migration 0017 — security-question recovery for the app lock.
--
-- Adds an optional knowledge-factor recovery path that runs alongside (not
-- in place of) the biometric/OS-identity recovery shipped in Contract 02.
--
-- Design notes (CLAUDE.md §4.3 + Contract 02 constraints):
--   * `security_question` is a free-text user-authored prompt. It is NOT a
--     secret, but it IS user content — surfaced only in the Forgot-Password
--     dialog on the unlock screen, never logged, never sent over the network.
--   * `security_answer_hash` holds an Argon2id PHC string for the *answer*.
--     Same rationale as `password_hash`: irreversible by construction, so
--     storing it in SQLite is acceptable. Plaintext of the answer is never
--     written anywhere.
--   * `security_attempts` counts WRONG answers across attempts. It exists so
--     the UI's 3-strikes-then-Reset flow is enforced server-side, not just in
--     the frontend (a hostile IPC client could otherwise spam attempts). The
--     counter resets to 0 on a correct answer or when the user clears the
--     question.
--   * Three NULLs (question/hash/attempts NULL) is the "never configured"
--     state. Setting and clearing are atomic: both columns flip together.
--   * No column is added for the answer plaintext — the contract forbids it.

ALTER TABLE app_lock ADD COLUMN security_question TEXT;
ALTER TABLE app_lock ADD COLUMN security_answer_hash TEXT;
ALTER TABLE app_lock ADD COLUMN security_attempts INTEGER NOT NULL DEFAULT 0;
