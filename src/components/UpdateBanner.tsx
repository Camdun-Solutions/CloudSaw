// Update banner — Contract 16C (notify-only auto-updater).
//
// On mount the component runs `check()` from the Tauri updater
// plugin. The plugin fetches the configured `latest.json` manifest,
// verifies its Ed25519 signature against the public key in
// `tauri.conf.json`, and returns either an update descriptor or
// null. If null we render nothing — the app proceeds normally. If
// an update is available we surface a small banner with an
// "Install update" button; clicking it calls
// `downloadAndInstall()`, which the plugin runs only after the
// user's explicit action (notify-only — never silently applied).
//
// An update whose signature does not verify is rejected by the
// underlying plugin before this component ever sees it (the
// `check()` call returns null or errors with a verification
// failure code). The banner stays hidden in that case.
//
// The user can silence the auto-check via Settings → Updates. When
// that preference is off this component still mounts (so a flip back
// to ON takes effect on next launch) but skips the on-mount check
// and renders nothing.

import { useEffect, useState } from "react";

import { useT } from "@/hooks/useT";
import { getAutoCheckEnabled } from "@/lib/updatePrefs";

/** Toggle the document-level `.has-update-banner` flag so the layout
 *  (TopNav offset, sticky page-header offset, #root top padding —
 *  all in index.css) shifts down by the banner's height while it's
 *  on screen, and snaps back when it's gone. Centralized here so the
 *  banner's visibility is the single source of truth. */
function useBannerLayoutFlag(visible: boolean) {
  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("has-update-banner", visible);
    return () => {
      // On unmount the banner is no longer on screen — never leave the
      // layout offset stuck on.
      root.classList.remove("has-update-banner");
    };
  }, [visible]);
}

type UpdateState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "none" }
  | { kind: "available"; version: string; date: string | null; notes: string | null }
  | { kind: "downloading"; version: string }
  | { kind: "ready"; version: string }
  | { kind: "error"; message: string };

export default function UpdateBanner() {
  const t = useT();
  const [state, setState] = useState<UpdateState>({ kind: "idle" });

  useEffect(() => {
    if (!getAutoCheckEnabled()) {
      // Auto-check silenced via Settings → Updates. The component still
      // renders nothing; the Settings page's manual "Check for updates"
      // button is the only path that surfaces a new version while the
      // preference is off.
      setState({ kind: "none" });
      return;
    }
    let cancelled = false;
    const check = async () => {
      setState({ kind: "checking" });
      try {
        // Dynamically import the plugin so the browser preview (which
        // can't reach the Tauri runtime) doesn't crash the React
        // render tree on the import side.
        const { check: doCheck } = await import("@tauri-apps/plugin-updater");
        const update = await doCheck();
        if (cancelled) return;
        if (!update) {
          setState({ kind: "none" });
          return;
        }
        setState({
          kind: "available",
          version: update.version,
          date: update.date ?? null,
          notes: update.body ?? null,
        });
      } catch (e) {
        if (cancelled) return;
        const msg = e instanceof Error ? e.message : "Update check failed.";
        setState({ kind: "error", message: msg });
      }
    };
    void check();
    return () => {
      cancelled = true;
    };
  }, []);

  async function install() {
    if (state.kind !== "available") return;
    setState({ kind: "downloading", version: state.version });
    try {
      const { check: doCheck } = await import("@tauri-apps/plugin-updater");
      const update = await doCheck();
      if (!update) {
        setState({ kind: "none" });
        return;
      }
      // The download-and-install method handles streaming, signature
      // verification, and applying the update. It runs ONLY because
      // the user clicked the button — notify-only is the rule.
      await update.downloadAndInstall();
      setState({ kind: "ready", version: state.version });
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Update install failed.";
      setState({ kind: "error", message: msg });
    }
  }

  // A "visible" banner is anything that renders chrome (error /
  // available / downloading / ready). The layout flag must be toggled
  // unconditionally — before any early return — to respect the Rules
  // of Hooks; the hidden states (idle/checking/none) resolve it false.
  const visible = !(
    state.kind === "idle" ||
    state.kind === "checking" ||
    state.kind === "none"
  );
  useBannerLayoutFlag(visible);

  // Shared chrome for the fixed top bar. Pinned full-width to the very
  // top of the viewport at `z-40` — ABOVE the floating TopNav (`z-30`)
  // so the nav can never overlap the update header. `h-9` matches the
  // `--cloudsaw-banner-h` offset in index.css that pushes the TopNav +
  // page headers down into the band below this bar.
  const barBase =
    "fixed top-0 inset-x-0 z-40 h-9 flex items-center gap-3 px-4 " +
    "border-b border-saw-grey-200 dark:border-saw-grey-700 " +
    "bg-saw-grey-100 dark:bg-saw-grey-dark text-small";

  if (!visible) {
    return null;
  }
  if (state.kind === "error") {
    // Errors include the signature-rejection path. We render a
    // dismissable strip rather than blocking the UI.
    return (
      <div
        role="status"
        className={`${barBase} text-saw-grey-700 dark:text-saw-grey-300`}
        data-testid="update-banner-error"
      >
        <span className="truncate">
          {t("updater.check_failed")}: {state.message}
        </span>
      </div>
    );
  }

  return (
    <div
      role="status"
      className={`${barBase} justify-between text-saw-grey-900 dark:text-saw-beige`}
      data-testid="update-banner"
    >
      <div>
        <span className="font-medium">{t("updater.available_title")}</span>{" "}
        <span className="text-saw-grey-700">v{state.version}</span>
        {state.kind === "available" && state.date ? (
          <span className="text-saw-grey-500"> · {state.date}</span>
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        {state.kind === "downloading" ? (
          <span className="text-saw-grey-700">{t("updater.installing")}</span>
        ) : state.kind === "ready" ? (
          <span className="text-saw-grey-700">{t("updater.installed")}</span>
        ) : (
          <button
            type="button"
            onClick={() => void install()}
            className="rounded-card bg-saw-red text-saw-white px-3 py-1 text-xs font-medium"
            data-testid="update-banner-install"
          >
            {t("updater.install_cta")}
          </button>
        )}
      </div>
    </div>
  );
}
