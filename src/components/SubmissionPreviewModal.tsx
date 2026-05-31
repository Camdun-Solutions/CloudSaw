// Shared "review before submitting" modal used by both the error
// reporting flow (Contract 12A) and the per-finding ticket flow
// (Contract 12B). Contract 12 §Constraints + §Acceptance Criteria:
// before any direct API submission we display the EXACT content
// (title + body + labels + bundle) and proceed only on explicit
// user action. The browser fallback is always available as a
// per-report choice — including when a token is configured.

import { useEffect, useState } from "react";

import Button from "./Button";
import Modal from "./Modal";
import { useT } from "@/hooks/useT";
import { useIpcError } from "@/hooks/useIpcError";
import { ipc, type BrowserSubmission, type IssueCreated, type IssuePreview } from "@/lib/ipc";

type Props = {
  preview: IssuePreview | null;
  onClose: () => void;
  /** Direct API submit. Pass the same `preview` so what the user saw
   * is what gets submitted. Implementations either call
   * `ipc.githubSubmitErrorReport` or `ipc.githubSubmitFindingTicket`. */
  onSubmitApi: (preview: IssuePreview) => Promise<IssueCreated | { repo: { owner: string; name: string }; issue_number: number; issue_url: string }>;
  /** Browser-fallback URL builder. Always rendered as an option even
   * when a token is configured. */
  onBrowserFallback: (preview: IssuePreview) => Promise<BrowserSubmission>;
  /** True when the user has a configured PAT. Controls the primary CTA
   * label (Submit via API vs. Open in browser). */
  tokenConfigured: boolean;
};

export default function SubmissionPreviewModal({
  preview,
  onClose,
  onSubmitApi,
  onBrowserFallback,
  tokenConfigured,
}: Props) {
  const t = useT();
  const formatError = useIpcError();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [created, setCreated] = useState<IssueCreated | null>(null);
  // PR #85 — assignee selection state. Loaded from GitHub on modal
  // open via `ipc.githubListAssignees`; `null` means we haven't
  // fetched yet (or the repo doesn't yield assignees), in which case
  // the dropdown is hidden. `selectedAssignee` is the username the
  // user picked, or empty for "no assignee".
  const [assignees, setAssignees] = useState<string[] | null>(null);
  const [assigneeError, setAssigneeError] = useState<string | null>(null);
  const [selectedAssignee, setSelectedAssignee] = useState<string>("");

  // Fetch the assignable users for this repo when the modal opens.
  // The PAT must already be configured for the API call to succeed;
  // the permission requirement is "Metadata: Read" (or any classic
  // `repo` scope). Errors surface inline next to the dropdown.
  useEffect(() => {
    if (!preview) return;
    if (!tokenConfigured) {
      setAssignees(null);
      return;
    }
    let cancelled = false;
    setAssigneeError(null);
    setSelectedAssignee("");
    ipc.githubListAssignees(preview.repo)
      .then((list) => {
        if (cancelled) return;
        setAssignees(list);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setAssigneeError(formatError(e));
        setAssignees([]);
      });
    return () => {
      cancelled = true;
    };
  }, [preview, tokenConfigured, formatError]);

  if (!preview) return null;

  // PR #85 — Inject the user's assignee pick into the preview the
  // submit handler receives. Mutating `preview` would break the
  // "what the user reviewed IS what gets sent" contract because the
  // user-visible body is `preview.body` not `previewWithAssignees`;
  // here the only thing we mutate is `assignees`, which the user
  // explicitly selected via the dropdown — so the contract holds.
  function previewWithAssignees(): IssuePreview {
    if (!preview) throw new Error("preview is null");
    return selectedAssignee
      ? { ...preview, assignees: [selectedAssignee] }
      : preview;
  }

  async function submitApi() {
    if (!preview) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await onSubmitApi(previewWithAssignees());
      setCreated(r as IssueCreated);
    } catch (e) {
      setErr(formatError(e));
    } finally {
      setBusy(false);
    }
  }

  async function openInBrowser() {
    if (!preview) return;
    try {
      const r = await onBrowserFallback(previewWithAssignees());
      window.open(r.url, "_blank", "noopener,noreferrer");
      // Also copy the body to the clipboard so the user can paste it
      // into the prefilled new-issue form even if the URL was truncated
      // by GitHub's title/body length limits.
      void navigator.clipboard?.writeText(preview.body).catch(() => undefined);
    } catch (e) {
      setErr(formatError(e));
    }
  }

  if (created) {
    return (
      <Modal
        open={true}
        onClose={onClose}
        title={t("submitpreview.success.title")}
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              {t("submitpreview.success.close")}
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                window.open(created.issue_url, "_blank", "noopener,noreferrer");
              }}
              data-testid="submitpreview-view-issue"
            >
              {t("submitpreview.success.view")}
            </Button>
          </>
        }
      >
        <p>
          {t("submitpreview.success.body")
            .replace("{repo}", `${created.repo.owner}/${created.repo.name}`)
            .replace("{n}", String(created.issue_number))}
        </p>
      </Modal>
    );
  }

  return (
    <Modal
      open={true}
      onClose={onClose}
      title={t("submitpreview.title")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t("submitpreview.back")}
          </Button>
          <Button
            variant="secondary"
            onClick={() => void openInBrowser()}
            disabled={busy}
            data-testid="submitpreview-browser"
          >
            {t("submitpreview.submit_browser")}
          </Button>
          <Button
            variant="primary"
            onClick={() => void submitApi()}
            disabled={busy || !tokenConfigured}
            data-testid="submitpreview-submit"
          >
            {busy ? t("submitpreview.submitting") : t("submitpreview.submit_api")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-small text-saw-grey-800 dark:text-saw-beige">
        <p>{t("submitpreview.subtitle")}</p>
        <div>
          <div className="font-medium text-saw-grey-900 dark:text-saw-beige">
            {t("submitpreview.repo_label")}
          </div>
          <div className="font-mono text-saw-grey-700 dark:text-saw-grey-300">
            {preview.repo.owner}/{preview.repo.name}
          </div>
        </div>
        <div>
          <div className="font-medium text-saw-grey-900 dark:text-saw-beige">
            {t("submitpreview.issue_title")}
          </div>
          <div className="font-mono text-saw-grey-700 dark:text-saw-grey-300">{preview.title}</div>
        </div>
        <div>
          <div className="font-medium text-saw-grey-900 dark:text-saw-beige">
            {t("submitpreview.labels")}
          </div>
          <div className="flex flex-wrap gap-1">
            {preview.labels.map((l) => (
              <span
                key={l}
                className="rounded-full bg-saw-grey-100 dark:bg-saw-grey-800 px-2 py-0.5 text-xs text-saw-grey-700 dark:text-saw-grey-300"
              >
                {l}
              </span>
            ))}
          </div>
        </div>
        {/* PR #85 — Assignee dropdown. Only renders when a token is
            configured AND the API returned a non-empty user list.
            The user can leave it on "no assignee" (the default,
            empty string) to file unassigned. */}
        {tokenConfigured && assignees && assignees.length > 0 ? (
          <div>
            <label className="font-medium text-saw-grey-900 dark:text-saw-beige">
              {t("submitpreview.assignee")}
            </label>
            <select
              value={selectedAssignee}
              onChange={(e) => setSelectedAssignee(e.target.value)}
              className="mt-1 block w-full rounded-card border border-saw-grey-200 dark:border-saw-grey-700 bg-saw-white dark:bg-saw-grey-dark px-3 py-1.5 text-body text-saw-grey-900 dark:text-saw-beige"
              data-testid="submitpreview-assignee"
            >
              <option value="">{t("submitpreview.assignee_none")}</option>
              {assignees.map((u) => (
                <option key={u} value={u}>
                  {u}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        {assigneeError ? (
          <p
            className="rounded-card bg-saw-grey-100 dark:bg-saw-grey-800 px-3 py-2 text-small text-saw-grey-700 dark:text-saw-beige"
            data-testid="submitpreview-assignee-error"
          >
            {t("submitpreview.assignee_unavailable").replace("{message}", assigneeError)}
          </p>
        ) : null}
        <div>
          <div className="font-medium text-saw-grey-900 dark:text-saw-beige">
            {t("submitpreview.issue_body")}
          </div>
          <pre
            className="mt-1 max-h-72 overflow-auto whitespace-pre-wrap rounded-card border border-saw-grey-200 dark:border-saw-grey-700 bg-saw-grey-50 dark:bg-saw-black p-2 font-mono text-xs text-saw-grey-800 dark:text-saw-beige"
            data-testid="submitpreview-body"
          >
            {preview.body}
          </pre>
        </div>
        {err ? (
          <p
            role="alert"
            className="rounded-card bg-saw-grey-100 dark:bg-saw-grey-800 px-3 py-2 text-small text-saw-red"
            data-testid="submitpreview-error"
          >
            {err}
          </p>
        ) : null}
      </div>
    </Modal>
  );
}
