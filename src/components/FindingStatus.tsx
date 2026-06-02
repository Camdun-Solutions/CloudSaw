// Finding GitHub-issue status indicator.
//
// One component, two modes:
//   * Read-only dot + label — used on the findings list rows and the
//     dashboard Top Findings. Grey "Open" when there's no linked issue
//     (or GitHub isn't configured), green "Open" when the issue is open,
//     purple "Closed" when it's closed.
//   * Interactive dropdown — used in the finding drawer header. Same dot
//     + label, plus a menu to flip the linked issue between Open/Closed
//     (which closes/reopens the GitHub issue). Only interactive when an
//     issue is actually linked (`onChange` provided + `state` non-null);
//     otherwise it falls back to the grey read-only dot with a tooltip
//     explaining how to enable it (configure GitHub / create the issue).

import { useState } from "react";

import { useT } from "@/hooks/useT";
import type { IssueState } from "@/lib/ipc";

type Props = {
  /** Linked issue's state, or null when no issue is linked (grey). */
  state: IssueState | null;
  /** Whether GitHub (token + findings repo) is configured — drives the
   *  grey-state tooltip wording. */
  configured: boolean;
  /** When provided AND `state` is non-null, renders the interactive
   *  Open/Closed dropdown. Omit for a read-only dot. */
  onChange?: (next: IssueState) => void;
  busy?: boolean;
};

function dotClass(state: IssueState | null): string {
  if (state === "open") return "bg-saw-green";
  if (state === "closed") return "bg-[#8B5CF6]"; // purple
  return "bg-saw-grey-400"; // no linked issue
}

export function FindingStatus({ state, configured, onChange, busy }: Props) {
  const t = useT();
  const [open, setOpen] = useState(false);

  // "Open" label covers both the grey (no issue) and green (open issue)
  // cases; "Closed" only when the issue is closed.
  const label = state === "closed" ? t("findingstatus.closed") : t("findingstatus.open");
  const interactive = !!onChange && state !== null;

  // Read-only dot (list rows / top findings, or the grey not-yet-enabled
  // state in the drawer).
  if (!interactive) {
    const tooltip =
      state === null
        ? configured
          ? t("findingstatus.tooltip_create_issue")
          : t("findingstatus.tooltip_configure")
        : undefined;
    return (
      <span
        className="group relative inline-flex items-center gap-1.5 rounded-full bg-saw-grey-100 dark:bg-saw-grey-800 px-2.5 py-0.5 text-small font-medium text-saw-grey-700 dark:text-saw-grey-300"
        data-testid="finding-status"
        data-state={state ?? "none"}
      >
        <span
          aria-hidden="true"
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass(state)}`}
        />
        <span>{label}</span>
        {tooltip ? (
          <span
            role="tooltip"
            className="pointer-events-none absolute right-0 top-full z-[1000] mt-1 w-56 whitespace-normal rounded bg-saw-grey-800 dark:bg-saw-grey-700 px-2 py-1 text-xs text-saw-white opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100"
          >
            {tooltip}
          </span>
        ) : null}
      </span>
    );
  }

  // Interactive dropdown (drawer header).
  const options: IssueState[] = ["open", "closed"];
  return (
    <div className="relative" data-testid="finding-status-control">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        disabled={busy}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={t("findingstatus.aria_label")}
        className="inline-flex items-center gap-1.5 rounded-card border border-saw-grey-300 dark:border-saw-grey-700 bg-saw-white dark:bg-saw-grey-dark px-3 py-1.5 text-small font-medium text-saw-grey-800 dark:text-saw-beige hover:bg-saw-grey-50 dark:hover:bg-saw-grey-800 disabled:cursor-not-allowed disabled:opacity-60 focus:outline-none focus-visible:ring-2 focus-visible:ring-saw-orange"
        data-testid="finding-status-trigger"
      >
        <span aria-hidden="true" className={`h-2 w-2 rounded-full ${dotClass(state)}`} />
        <span>{label}</span>
        <svg viewBox="0 0 16 16" className="h-3 w-3 text-saw-grey-500" aria-hidden="true">
          <path d="M4 6l4 4 4-4" stroke="currentColor" strokeWidth="1.5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open ? (
        <>
          {/* click-away backdrop */}
          <button
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            className="fixed inset-0 z-40 cursor-default"
            onClick={() => setOpen(false)}
          />
          <ul
            role="listbox"
            className="absolute right-0 z-50 mt-1 min-w-[9rem] overflow-hidden rounded-card border border-saw-grey-200 dark:border-saw-grey-700 bg-saw-white dark:bg-saw-grey-dark shadow-md"
            data-testid="finding-status-menu"
          >
            {options.map((s) => (
              <li key={s}>
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    if (s !== state) onChange!(s);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-small text-saw-grey-800 dark:text-saw-beige hover:bg-saw-grey-50 dark:hover:bg-saw-grey-800"
                  data-testid={`finding-status-option-${s}`}
                >
                  <span aria-hidden="true" className={`h-2 w-2 rounded-full ${dotClass(s)}`} />
                  <span className="flex-1">
                    {s === "closed" ? t("findingstatus.closed") : t("findingstatus.open")}
                  </span>
                  {s === state ? (
                    <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 text-saw-green" aria-hidden="true">
                      <path d="M3 8.5l3.5 3.5L13 5" stroke="currentColor" strokeWidth="1.75" fill="none" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}

export default FindingStatus;
