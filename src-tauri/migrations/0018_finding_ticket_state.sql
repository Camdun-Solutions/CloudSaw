-- 0018: cache each linked GitHub issue's open/closed state.
--
-- CloudSaw mirrors a finding's GitHub issue state so the findings UI can
-- show a status dot (green = open issue, purple = closed) without a
-- GitHub API round-trip per finding row. The value is refreshed from
-- GitHub when a finding is opened (pull-sync) and updated immediately
-- when the user changes it in-app (push). Existing/new tickets default
-- to 'open' — the state of a freshly-filed issue.
ALTER TABLE finding_tickets ADD COLUMN state TEXT NOT NULL DEFAULT 'open';
