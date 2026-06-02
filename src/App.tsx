import { useCallback, useEffect, useState } from "react";

import {
  AppFooter,
  ErrorBoundary,
  ErrorReportDialog,
  TopNav,
  UpdateBanner,
  type TopNavRoute,
} from "@/components";
import {
  ScanModalProvider,
  SCAN_FINISHED_EVENT,
  type ScanFinishedDetail,
} from "@/contexts/ScanModalContext";
import { notifyScanComplete } from "@/lib/scanNotifications";
import { useAppearance } from "@/hooks/useAppearance";
import { useT } from "@/hooks/useT";
// PR #46: Accounts is no longer a top-level route — it's an
// embedded section inside Settings. App.tsx doesn't render it
// directly anymore; Settings imports it.
import Dashboard from "@/routes/Dashboard";
import Findings from "@/routes/Findings";
import Home from "@/routes/Home";
import Onboarding from "@/routes/Onboarding";
import Settings, { type SettingsSection } from "@/routes/Settings";
import UnlockScreen from "@/routes/UnlockScreen";
import { ipc, type OnboardingState } from "@/lib/ipc";
import { useLock } from "@/stores/lock";

type Route =
  // "accounts" was a top-level route until PR #46; it's now an
  // embedded section inside `Settings`. The Route union no longer
  // includes it — every former caller (Dashboard, Home, etc.)
  // routes to "settings" instead.
  | "home"
  | "settings"
  | "dashboard"
  // "findings" deep-links into the Dashboard component with
  // `initialTab="findings"`. PR #48 (Findings overhaul) will promote
  // this to its own page and remove the Dashboard sub-tab.
  | "findings";

/** Map the parent `Route` union onto the subset the persistent TopNav
 *  knows about. */
function topNavActive(route: Route): TopNavRoute | null {
  switch (route) {
    case "home":
    case "dashboard":
      return "dashboard";
    case "findings":
      return "findings";
    case "settings":
      return "settings";
  }
}

export default function App() {
  const t = useT();
  // PR #57: keep `<html class="dark">` in sync with the user's
  // Settings → Appearance choice + the OS prefers-color-scheme media
  // query when in "system" mode. The hook itself does not return any
  // render-affecting state at the root; Settings reads it via its own
  // `useAppearance()` invocation to drive the radio control.
  useAppearance();
  const { status, state, error, refresh } = useLock();
  const [route, setRoute] = useState<Route>("home");
  // PR #63: when a deep-link to a specific Settings left-nav section
  // is requested (e.g., scan modal → "Go to Settings → Accounts"),
  // store both the target section AND a monotonically increasing
  // counter so Settings' useEffect fires even on a repeat tap of the
  // same section. The counter is what makes the prop value change
  // every time; the section is what Settings reads.
  const [settingsTarget, setSettingsTarget] = useState<{
    section: SettingsSection;
    nonce: number;
  } | null>(null);
  const goToSettingsSection = useCallback((section: SettingsSection) => {
    setSettingsTarget((prev) => ({
      section,
      nonce: (prev?.nonce ?? 0) + 1,
    }));
    setRoute("settings");
  }, []);

  // PR #81 — deep-link target for the Findings route. The Home page's
  // Top Findings rows fire this with the row's finding_id (plus the
  // account + scan that produced it), and Findings.tsx applies the
  // selection on mount: pre-selects account & scan, force-opens the
  // service-group containing the finding, and opens the drawer for
  // that finding. Nonce mirrors the `goToSettingsSection` pattern so
  // a repeat-tap of the same finding still re-triggers the effect.
  const [findingsTarget, setFindingsTarget] = useState<{
    accountId: string;
    scanId: string;
    findingId: string;
    service: string;
    nonce: number;
  } | null>(null);
  const goToFinding = useCallback(
    (target: {
      accountId: string;
      scanId: string;
      findingId: string;
      service: string;
    }) => {
      setFindingsTarget((prev) => ({
        ...target,
        nonce: (prev?.nonce ?? 0) + 1,
      }));
      setRoute("findings");
    },
    [],
  );
  // Manual-open path for the error dialog. Wired into the lock-load
  // error fallback below and into the ErrorBoundary, so any failure
  // path can reach the bug-report flow.
  const [errorDialogOpen, setErrorDialogOpen] = useState(false);
  const [errorDialogNotes, setErrorDialogNotes] = useState<string | undefined>(
    undefined,
  );

  // Onboarding state — Contract 14. The wizard is the only entry point
  // until `completed = true`. We hydrate once at mount and refresh
  // after the wizard finishes so the App re-renders into the main app.
  const [onboarding, setOnboarding] = useState<OnboardingState | null>(null);
  const [onboardingLoading, setOnboardingLoading] = useState(true);

  const refreshOnboarding = useCallback(async () => {
    try {
      setOnboarding(await ipc.onboardingGetState());
    } catch {
      // Fail-open: a stalled IPC must not strand the user behind the
      // wizard. The error path below renders the bug-report affordance.
      setOnboarding(null);
    } finally {
      setOnboardingLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshOnboarding();
  }, [refreshOnboarding]);

  // PR #54 — desktop notification on scan completion. Listens for
  // the global SCAN_FINISHED_EVENT (fired by ScanModalProvider on
  // scan-modal completions, plus Accounts.tsx for legacy callsites
  // — see PR #54 for the dispatch wiring). The helper itself gates
  // on the user's Settings → Notifications opt-in toggle, so this
  // listener is harmless when the user hasn't enabled.
  useEffect(() => {
    const handler = (e: Event) => {
      const status = (e as CustomEvent<ScanFinishedDetail | undefined>).detail
        ?.status;
      // A user-canceled scan isn't a completion the user needs to be
      // pinged about — they were right here clicking Cancel. Notify for
      // every other terminal state (success, warnings, or failure) so the
      // user learns the outcome whether the scan was foregrounded or
      // backgrounded.
      if (status === "canceled") return;
      const failed = status === "failed";
      void notifyScanComplete({
        title: failed
          ? t("notifications.scan_failed.title")
          : t("notifications.scan_complete.title"),
        body: failed
          ? t("notifications.scan_failed.body")
          : t("notifications.scan_complete.body"),
      });
    };
    document.addEventListener(SCAN_FINISHED_EVENT, handler);
    return () => document.removeEventListener(SCAN_FINISHED_EVENT, handler);
  }, [t]);

  // PR #64 — DEV-ONLY: expose `seedDemoFindings` on the
  // `__cloudsaw_dev` console namespace so a developer running
  // `npm run tauri dev` against a fresh data root can populate the
  // Findings UI without a real AWS scan / a vendored ScoutSuite
  // binary. The Rust handler gates its body on `cfg(debug_assertions)`
  // and the entire useEffect is dead-code-eliminated from release
  // bundles by Vite via the `import.meta.env.DEV` check. Merges
  // into any existing `__cloudsaw_dev` (e.g. the locale hook's
  // entries) so neither overwrites the other.
  //
  // Usage in the browser DevTools console:
  //   await __cloudsaw_dev.seedDemoFindings()            // active account
  //   await __cloudsaw_dev.seedDemoFindings("123456789012")
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const w = window as unknown as { __cloudsaw_dev?: Record<string, unknown> };
    w.__cloudsaw_dev = {
      ...w.__cloudsaw_dev,
      seedDemoFindings: async (awsAccountId?: string) => {
        let target = awsAccountId;
        if (!target) {
          const active = await ipc.accountsGetActive();
          if (!active) {
            throw new Error(
              "No active account — pass an awsAccountId or set one via Settings → Accounts",
            );
          }
          target = active;
        }
        return ipc.devSeedDemoFindings(target);
      },
    };
  }, []);

  function openReport(notes?: string) {
    setErrorDialogNotes(notes);
    setErrorDialogOpen(true);
  }

  if (status === "loading" || onboardingLoading) {
    return (
      <main className="min-h-full bg-saw-grey-50 dark:bg-saw-black flex items-center justify-center">
        <p className="text-body text-saw-grey-600 dark:text-saw-grey-400">{t("common.loading")}</p>
      </main>
    );
  }

  if (status === "error" || !state) {
    return (
      <>
        <main className="min-h-full bg-saw-grey-50 dark:bg-saw-black flex items-center justify-center px-6 py-12">
          <div className="max-w-md text-center">
            <p
              role="alert"
              className="rounded-card bg-saw-white dark:bg-saw-grey-dark border border-saw-grey-200 dark:border-saw-grey-700 px-4 py-3 text-body text-saw-red"
            >
              {error ?? t("common.error_generic")}
            </p>
            <div className="mt-4 flex items-center justify-center gap-4">
              <button
                type="button"
                onClick={() => void refresh()}
                className="text-small text-saw-grey-700 dark:text-saw-grey-300 underline underline-offset-2"
              >
                {t("common.confirm")}
              </button>
              <button
                type="button"
                onClick={() => openReport(error ?? undefined)}
                className="text-small text-saw-grey-700 dark:text-saw-grey-300 underline underline-offset-2"
                data-testid="lock-error-report"
              >
                {t("errordialog.file_bug")}
              </button>
            </div>
          </div>
        </main>
        <ErrorReportDialog
          open={errorDialogOpen}
          initialNotes={errorDialogNotes}
          onClose={() => setErrorDialogOpen(false)}
          onConfigureToken={() => {
            setErrorDialogOpen(false);
            // Can't navigate into Settings from the locked-error fallback
            // because the app isn't loaded — the user retries first.
          }}
        />
      </>
    );
  }

  // The onboarding wizard subsumes the original first-run gate from
  // Contract 02 — its password step is the same flow FirstRunSetup
  // used to drive. With the wizard in place there is no longer a
  // standalone first-run screen.
  //
  // Lock screen only when the password IS set AND the session is
  // locked. With no password set, the wizard handles step 2.
  if (state.locked) return <UnlockScreen />;

  if (!onboarding?.completed) {
    return (
      // PR #52: ScanModalProvider also wraps onboarding so the
      // FirstScanStep's `useScanModal()` hook + the global
      // SCAN_FINISHED_EVENT listener work inside the wizard.
      // Two separate provider instances (one here, one in the
      // post-onboarding branch below) is fine — they're never
      // active simultaneously.
      <ScanModalProvider>
        <Onboarding
          onCompleted={(landingRoute) => {
            // PR #52: if the wizard requested a specific landing
            // page (e.g. FirstScanStep → "findings" after the
            // bootstrap scan completes), flip the route BEFORE
            // re-hydrating onboarding state so the user lands
            // there immediately rather than briefly seeing the
            // default Dashboard.
            if (landingRoute) setRoute(landingRoute);
            void refreshOnboarding();
          }}
        />
      </ScanModalProvider>
    );
  }

  return (
    <>
      {/* Auto-updater banner (Contract 16C). Renders only when a
        verified update is available. The component is dynamic-import
        gated so the browser preview (no Tauri runtime) doesn't crash
        on the plugin import. */}
      <UpdateBanner />
      <ErrorBoundary
        fallback={({ errorMessage, clear }) => (
        <>
          <main className="min-h-full bg-saw-grey-50 dark:bg-saw-black flex items-center justify-center px-6 py-12">
            <div className="max-w-md text-center">
              <p
                role="alert"
                className="rounded-card bg-saw-white dark:bg-saw-grey-dark border border-saw-grey-200 dark:border-saw-grey-700 px-4 py-3 text-body text-saw-red"
                data-testid="render-error-message"
              >
                {errorMessage}
              </p>
              <div className="mt-4 flex items-center justify-center gap-4">
                <button
                  type="button"
                  onClick={clear}
                  className="text-small text-saw-grey-700 dark:text-saw-grey-300 underline underline-offset-2"
                >
                  {t("errordialog.dismiss")}
                </button>
                <button
                  type="button"
                  onClick={() => openReport(errorMessage)}
                  className="text-small text-saw-grey-700 dark:text-saw-grey-300 underline underline-offset-2"
                  data-testid="render-error-report"
                >
                  {t("errordialog.file_bug")}
                </button>
              </div>
            </div>
          </main>
          <ErrorReportDialog
            open={errorDialogOpen}
            initialNotes={errorDialogNotes}
            onClose={() => setErrorDialogOpen(false)}
            onConfigureToken={() => {
              setErrorDialogOpen(false);
              clear();
              setRoute("settings");
            }}
          />
        </>
      )}
    >
      <ScanModalProvider onGoToAccounts={() => goToSettingsSection("accounts")}>
        {/* Persistent top-right menu — Dashboard / Findings /
            Settings. Fixed-positioned so it overlays whatever route
            renders below. PR #41 introduces it; PR #42 will add the
            lock icon to the right side, PR #44 will remove the
            duplicate per-route nav buttons in Home/Dashboard/etc.
            once this nav is verified. */}
        <TopNav
          active={topNavActive(route)}
          onNavigate={(target) => {
            // PR #50: "Dashboard" in the TopNav lands on the new
            // Welcome content rendered by Home.tsx. The "dashboard"
            // Route value still exists in the union for backward
            // compat with the legacy Dashboard.tsx (scans / drift /
            // trends tabs) that's still reachable via the
            // "findings" route's initialTab seam — but no UI
            // surface routes there directly anymore.
            setRoute(target === "dashboard" ? "home" : target);
          }}
          onLock={() => {
            // PR #66 fix: the previous fire-and-forget approach left
            // the UI on whatever screen it was on because the useLock
            // store has no event listener — it only re-reads state
            // when something calls refresh() explicitly. Settings's
            // own "Lock now" button always worked because it awaits
            // applockLock() then calls refresh(); the TopNav button
            // did not. We mirror that pattern here.
            void (async () => {
              try {
                await ipc.applockLock();
              } finally {
                // Run refresh() even if the IPC rejects so the user
                // isn't stranded on a half-locked screen.
                await refresh();
              }
            })();
          }}
        />
        {/* PR #87 — `VersionFooter` and `ReportBugFlag` used to render
            as separate fixed-position chips at the bottom-left. Page
            content scrolled UNDER them on dense routes. They're now
            both contained inside a single site-themed fixed-bottom
            bar (`<AppFooter>`); page content reserves space via the
            global pb-12 rule in index.css so it never overlaps. */}
        <AppFooter />
        <AppShell
          route={route}
          setRoute={setRoute}
          settingsTarget={settingsTarget}
          findingsTarget={findingsTarget}
          onFindingsTargetConsumed={() => setFindingsTarget(null)}
          onOpenFinding={goToFinding}
          onOpenReport={openReport}
        />
        <ErrorReportDialog
          open={errorDialogOpen}
          initialNotes={errorDialogNotes}
          onClose={() => setErrorDialogOpen(false)}
          onConfigureToken={() => {
            setErrorDialogOpen(false);
            setRoute("settings");
          }}
        />
      </ScanModalProvider>
      </ErrorBoundary>
    </>
  );
}

function AppShell({
  route,
  setRoute,
  onOpenReport,
  settingsTarget,
  findingsTarget,
  onFindingsTargetConsumed,
  onOpenFinding,
}: {
  route: Route;
  setRoute: (r: Route) => void;
  onOpenReport: (notes?: string) => void;
  /** Optional deep-link target for Settings, forwarded from App's
   *  `goToSettingsSection` helper. Settings uses `initialSectionNonce`
   *  to detect repeat taps even when the section value is unchanged. */
  settingsTarget: { section: SettingsSection; nonce: number } | null;
  /** PR #81 — deep-link target for Findings, set by Home's Top
   *  Findings click handler. Pre-selects account/scan, force-opens
   *  the row's service group, and opens the drawer. */
  findingsTarget: {
    accountId: string;
    scanId: string;
    findingId: string;
    service: string;
    nonce: number;
  } | null;
  /** Clears `findingsTarget` once Findings has applied it, so the
   *  one-shot deep-link doesn't re-open the drawer on a later remount. */
  onFindingsTargetConsumed: () => void;
  onOpenFinding: (target: {
    accountId: string;
    scanId: string;
    findingId: string;
    service: string;
  }) => void;
}) {
  if (route === "settings") {
    return (
      <Settings
        initialSection={settingsTarget?.section}
        initialSectionNonce={settingsTarget?.nonce}
      />
    );
  }
  if (route === "dashboard") {
    return (
      <Dashboard
        onClose={() => setRoute("home")}
        onOpenAccounts={() => setRoute("settings")}
        onOpenReport={onOpenReport}
      />
    );
  }
  if (route === "findings") {
    // PR #51: Findings promoted to a first-class top-level page.
    // The legacy Dashboard.tsx still has a findings tab and is
    // still reachable via the "dashboard" route, but the TopNav
    // Findings button now lands on the new page.
    return (
      <Findings
        initialTarget={findingsTarget}
        onTargetConsumed={onFindingsTargetConsumed}
      />
    );
  }
  return (
    <Home
      onOpenSettings={() => setRoute("settings")}
      onOpenFinding={onOpenFinding}
    />
  );
}
