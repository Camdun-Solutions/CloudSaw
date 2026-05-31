-- Migration 0015 — Persist AI suggestions per finding (PR #85).
--
-- The AI Suggestion Layer (Contract 13) used to be stateless: a user
-- clicked "AI suggestion", a request went to the provider, the
-- response rendered in the panel, and as soon as the user navigated
-- away the result was discarded. PR #85's spec changes that:
--
--   "Once an AI recommendation is generated, it should persist
--    within the finding and should not be deleted unless the user
--    clicks Regenerate or Clear recommendation."
--
-- This table is the persistence layer. One row per finding, replaced
-- on each successful regenerate. Storage IS still local-only (per
-- CLAUDE.md §5) — only the suggestion text the user already saw is
-- written; nothing about the request body, the provider key, or any
-- identifying context lands here.
--
-- The Panic action (Contract 11) cascades through `finding_id` via
-- the existing wipe-all logic; no separate teardown needed.

CREATE TABLE IF NOT EXISTS ai_suggestions (
    finding_id           TEXT    PRIMARY KEY,
    provider             TEXT    NOT NULL,
    model                TEXT    NOT NULL,
    suggestion_markdown  TEXT    NOT NULL,
    usage_input_tokens   INTEGER,
    usage_output_tokens  INTEGER,
    generated_at         TEXT    NOT NULL
);
