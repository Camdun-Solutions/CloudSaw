// PR #87 — Small site-themed footer that hosts both the bug-report
// flag and the version label so they no longer float as separate
// fixed-position chips that page content can scroll under.
//
// Layout: full-width fixed bar pinned to the bottom of the viewport.
// Same surface colors as the sticky route headers (`bg-saw-white` /
// `dark:bg-saw-grey-dark`) so the footer reads as part of the same
// chrome. Top border + small vertical padding match the original
// `bottom-2` offset of the standalone components, so the visual
// weight is the same as before the wrap — just contained inside a
// band that page content can't overlap.
//
// The old standalone `<VersionFooter>` and `<ReportBugFlag>` mounts
// in App.tsx are gone — both render inline inside this footer now.

import { useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";

import { Button, Modal } from "@/components";
import { useT } from "@/hooks/useT";
import { ipc } from "@/lib/ipc";

const GITHUB_ISSUES_URL = "https://github.com/Camdun-Solutions/CloudSaw/issues/new";
const SECURITY_MAILTO = "mailto:security@cloud-saw.com";

export default function AppFooter() {
  const t = useT();
  const [version, setVersion] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    ipc
      .appVersion()
      .then((v) => {
        if (!cancelled) setVersion(v);
      })
      .catch(() => {
        if (!cancelled) setVersion(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function openExternal(url: string) {
    setOpenError(null);
    try {
      await openUrl(url);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setOpenError(msg || "unknown");
    }
  }

  return (
    <>
      <footer
        // Fixed bottom bar spanning the viewport. z-30 sits below
        // the TopNav (z-40) and any modal (z-50) but above page
        // content so the footer band is always visible without
        // page content scrolling under it.
        className="fixed inset-x-0 bottom-0 z-30 border-t border-saw-grey-200 dark:border-saw-grey-700 bg-saw-white dark:bg-saw-grey-dark px-3 py-1.5"
        data-testid="app-footer"
      >
        <div className="flex items-center justify-start gap-3">
          <button
            type="button"
            onClick={() => {
              setOpenError(null);
              setOpen(true);
            }}
            aria-label={t("report_bug.flag_label")}
            className="group relative inline-flex items-center rounded px-1.5 py-0.5 text-xs text-saw-grey-600 hover:text-saw-grey-900 dark:text-saw-grey-300 dark:hover:text-saw-beige focus:outline-none focus-visible:ring-2 focus-visible:ring-saw-red"
            data-testid="report-bug-flag-button"
          >
            <span aria-hidden="true" className="text-base leading-none">⚑</span>
            {/* Hover/focus tooltip. Absolutely positioned ABOVE the
                flag (the footer is pinned to the viewport bottom) and
                out of flow, so revealing it never widens the button or
                pushes the version label sideways. `pointer-events-none`
                keeps it from intercepting the click. */}
            <span
              role="tooltip"
              className="pointer-events-none absolute bottom-full left-0 z-[1000] mb-1 whitespace-nowrap rounded bg-saw-grey-800 dark:bg-saw-grey-700 px-2 py-0.5 text-xs text-saw-white opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100"
              data-testid="report-bug-flag-label"
            >
              {t("report_bug.flag_label")}
            </span>
          </button>
          {version ? (
            <span
              className="text-xs text-saw-grey-500 dark:text-saw-grey-400"
              data-testid="version-footer"
              aria-label={`${t("app.version_label")} ${version}`}
            >
              {t("app.version_label")} {version}
            </span>
          ) : null}
        </div>
      </footer>

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={t("report_bug.modal_title")}
        footer={
          <Button variant="ghost" onClick={() => setOpen(false)}>
            {t("common.cancel")}
          </Button>
        }
      >
        <div className="flex flex-col gap-3 text-small text-saw-grey-800 dark:text-saw-beige">
          <p>{t("report_bug.modal_body")}</p>
          <div className="flex flex-col gap-2">
            <Button
              variant="primary"
              onClick={() => void openExternal(GITHUB_ISSUES_URL)}
              data-testid="report-bug-github"
            >
              {t("report_bug.github_cta")}
            </Button>
            <Button
              variant="secondary"
              onClick={() => void openExternal(SECURITY_MAILTO)}
              data-testid="report-bug-security"
            >
              {t("report_bug.email_cta")}
            </Button>
          </div>
          {openError ? (
            <p
              role="alert"
              className="rounded-card bg-saw-grey-100 dark:bg-saw-grey-800 px-3 py-2 text-small text-saw-red"
              data-testid="report-bug-error"
            >
              {t("report_bug.open_failed").replace("{detail}", openError)}
            </p>
          ) : null}
        </div>
      </Modal>
    </>
  );
}
