// Dashboard / Welcome page — PR #50.
//
// Repurposed from the original Home.tsx (nav-buttons-only landing).
// The persistent TopNav "Dashboard" button routes here. Surfaces:
//
//   1. Scan Now CTA (top, prominent) — opens the global ScanModal
//      (PR #39's <ScanModalProvider>) without leaving this page.
//   2. Recent activity card — last 5 scans across all configured
//      accounts, newest first.
//   3. Top findings card — top 5 highest-severity findings from
//      the most recent terminal scan across all accounts.
//
// Empty states cover both first-run ("no accounts configured —
// go to Settings → Accounts") and post-onboarding-but-pre-scan
// ("no scans yet — click Scan Now to get started").
//
// All data flows through existing IPC (no new commands):
//   - `ipc.accountsList()` — once on mount
//   - `ipc.scannerListRecent(awsAccountId, 5)` — per account, parallel
//   - `ipc.findingsList(scanId)` — once for the latest terminal scan
//
// Subscribes to `SCAN_FINISHED_EVENT` from the ScanModalProvider so
// the data refreshes immediately after a scan completes (without
// requiring the user to leave and return).

import { useCallback, useEffect, useMemo, useState } from "react";

import {
  Badge,
  Button,
  EmptyState,
  FindingStatus,
  LineChart,
  Logo,
  MeatballMenu,
  Modal,
  Select,
  SeverityBadge,
} from "@/components";
import type { Series as ChartSeries } from "@/components/LineChart";
import { useToast } from "@/contexts/ToastContext";
import { useT } from "@/hooks/useT";
import { useIpcError } from "@/hooks/useIpcError";
import {
  findingTitle,
  ipc,
  isTerminalScanStatus,
  maskAccountId,
  SEVERITY_ORDER,
  type Account,
  type AiSettings as AiSettingsT,
  type Finding,
  type GeneralSettings,
  type GithubSettings,
  type IssueState,
  type ProviderRecord,
  type ScanRecord,
  type ScanSeverityHistory,
  type Severity,
} from "@/lib/ipc";
import { AiQuickSetupModal } from "@/routes/dashboard/FindingsView";
import { ScanRecordSection } from "@/routes/ScanProgress";
import {
  SCAN_FINISHED_EVENT,
  SCAN_STARTED_EVENT,
  useScanModal,
} from "@/contexts/ScanModalContext";

type Props = {
  /** Navigate to Settings (used by empty-state CTAs when the user
   *  needs to configure an account). The persistent TopNav already
   *  has a Settings button — these CTAs are convenience shortcuts
   *  for the in-content empty states. */
  onOpenSettings: () => void;
  /** PR #81 — navigate to Findings with a specific finding selected.
   *  The Findings route picks up `accountId` / `scanId` / `findingId`
   *  / `service` from App's `findingsTarget` and pre-opens the right
   *  service group + drawer on mount. Wired into the Top Findings
   *  card so each row becomes a deep link to its detail panel. */
  onOpenFinding: (target: {
    accountId: string;
    scanId: string;
    findingId: string;
    service: string;
  }) => void;
};

// PR #86 — Scan history table replaces the 5-row recent activity
// card; bumped to 20 so the table actually shows history rather than
// just the last handful of runs.
// PR #87 — bumped again to 200 so the new pagination controls have
// something to page through. 200 is a generous ceiling for a
// single account's lifetime scan history.
const SCAN_HISTORY_LIMIT = 200;
const TOP_FINDINGS_LIMIT = 5;

// PR #87 — Page-size choices for the scan history table.
// Pagination controls appear when the visible row count exceeds the
// smallest option (10), so a brand-new install with two scans never
// sees the chrome.
const SCAN_HISTORY_PAGE_SIZES = [10, 25, 50] as const;
type ScanHistoryPageSize = (typeof SCAN_HISTORY_PAGE_SIZES)[number];

// PR #86 — Findings-over-time chart fetches up to this many scans
// per account. Caller can narrow further via the time-period filter
// on the chart toolbar.
const HISTORY_CHART_LIMIT = 30;

// PR #86 — Time-period filter for the trend chart. Filters scans
// in `started_at` by absolute time window. "All" returns every
// scan in the fetched history window (up to HISTORY_CHART_LIMIT).
type TimeRange = "7d" | "30d" | "90d" | "365d" | "all";

export default function Home({ onOpenSettings, onOpenFinding }: Props) {
  const t = useT();
  const formatError = useIpcError();
  const { open: openScanModal } = useScanModal();

  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [recentScans, setRecentScans] = useState<ScanRecord[] | null>(null);
  const [topFindings, setTopFindings] = useState<Finding[] | null>(null);
  // PR #88 — General settings (display name + contact email) drives
  // the page greeting AND seeds the Account Info card so the user
  // can verify their account-level info at a glance.
  const [general, setGeneral] = useState<GeneralSettings | null>(null);
  const [latestScan, setLatestScan] = useState<ScanRecord | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // PR #86 — Dashboard now scopes the trend chart + scan history to
  // a single account so the time axis stays meaningful (cross-account
  // mixing would put unrelated scan lineages on the same X axis).
  // Defaults to the active account if set; falls back to the first
  // account. Picker lets the user switch.
  const [chartAccountId, setChartAccountId] = useState<string | null>(null);
  const [history, setHistory] = useState<ScanSeverityHistory[] | null>(null);
  const [timeRange, setTimeRange] = useState<TimeRange>("90d");

  const reload = useCallback(async () => {
    setLoadError(null);
    try {
      // 1. Accounts. If none, both downstream queries become empty.
      const [acctList, activeAcctId, gen] = await Promise.all([
        ipc.accountsList(),
        ipc.accountsGetActive(),
        ipc.generalGetSettings(),
      ]);
      setAccounts(acctList);
      setGeneral(gen);

      if (acctList.length === 0) {
        setRecentScans([]);
        setTopFindings([]);
        setLatestScan(null);
        setHistory([]);
        setChartAccountId(null);
        return;
      }

      // PR #86 — pick the chart's scoped account. Honor user's
      // previous pick when still valid; otherwise default to active
      // → first account.
      setChartAccountId((prev) => {
        if (prev && acctList.some((a) => a.aws_account_id === prev)) {
          return prev;
        }
        if (activeAcctId && acctList.some((a) => a.aws_account_id === activeAcctId)) {
          return activeAcctId;
        }
        return acctList[0].aws_account_id;
      });

      // 2. Scan history across all accounts — parallel fetch then
      //    merge + sort by started_at (newest first), take top N.
      //    PR #86: bumped limit to 20 since the table replaces the
      //    old "last 5" recent-activity card.
      const perAccount = await Promise.all(
        acctList.map((a) =>
          ipc.scannerListRecent(a.aws_account_id, SCAN_HISTORY_LIMIT),
        ),
      );
      const merged = perAccount.flat().sort((a, b) => {
        return (
          new Date(b.started_at).getTime() - new Date(a.started_at).getTime()
        );
      });
      setRecentScans(merged.slice(0, SCAN_HISTORY_LIMIT));

      // 3. Top findings — pick the most recent scan that reached a
      //    terminal state with output (complete / complete_with_warnings)
      //    and fetch its findings.
      const terminal = merged.find(
        (s) =>
          (s.status === "complete" ||
            s.status === "complete_with_warnings") &&
          s.raw_output_path !== null,
      );
      setLatestScan(terminal ?? null);
      if (terminal) {
        const findings = await ipc.findingsList(terminal.scan_id);
        // Sort by severity (critical first). SEVERITY_ORDER is the
        // canonical worst→best ranking.
        const ranked = [...findings].sort((a, b) => {
          return (
            SEVERITY_ORDER.indexOf(a.severity) -
            SEVERITY_ORDER.indexOf(b.severity)
          );
        });
        setTopFindings(ranked.slice(0, TOP_FINDINGS_LIMIT));
      } else {
        setTopFindings([]);
      }
    } catch (err) {
      setLoadError(formatError(err));
      // Don't clobber whatever loaded successfully so partial data
      // stays visible; just surface the error banner.
    }
  }, [formatError]);

  // PR #86 — Reload the trend chart whenever the scoped account
  // changes (or the surrounding reload bumps a new account into
  // focus). Separate effect so the heavy chart fetch doesn't block
  // the table / top-findings paint.
  useEffect(() => {
    if (!chartAccountId) return;
    let cancelled = false;
    setHistory(null);
    ipc.findingsHistoryBySeverity(chartAccountId, HISTORY_CHART_LIMIT)
      .then((rows) => {
        if (!cancelled) setHistory(rows);
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadError(formatError(err));
        setHistory([]);
      });
    return () => {
      cancelled = true;
    };
  }, [chartAccountId, formatError]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Refresh when a scan STARTS in the background (so the running row
  // shows up immediately) and when any scan reaches a terminal state.
  useEffect(() => {
    const handler = () => void reload();
    document.addEventListener(SCAN_STARTED_EVENT, handler);
    document.addEventListener(SCAN_FINISHED_EVENT, handler);
    return () => {
      document.removeEventListener(SCAN_STARTED_EVENT, handler);
      document.removeEventListener(SCAN_FINISHED_EVENT, handler);
    };
  }, [reload]);

  const hasAccounts = accounts !== null && accounts.length > 0;
  const isLoading = accounts === null;

  return (
    <main className="min-h-full bg-saw-grey-50 dark:bg-saw-black text-saw-grey-900 dark:text-saw-beige">
      {/* PR #75: sticky-top page header so the title bar stays
          visible while body content scrolls underneath. z-20 sits
          below the floating TopNav chip (z-30). */}
      <header
        style={{ top: "var(--cloudsaw-banner-h)" }}
        className="sticky z-20 border-b border-saw-grey-200 dark:border-saw-grey-700 bg-saw-white dark:bg-saw-grey-dark px-8 py-5"
      >
        <div className="flex items-center gap-3">
          <Logo size="sm" />
          <div className="flex flex-col">
            <h1 className="text-h2 font-semibold tracking-tight">
              {/* PR #88 — Greet the user by name when General →
                  Display name is set; fall back to the generic
                  "Welcome to CloudSaw" otherwise so brand-new users
                  see a friendly title before they configure anything. */}
              {general?.name?.trim()
                ? t("dashboard.welcome.title_named").replace(
                    "{name}",
                    general.name.trim(),
                  )
                : t("dashboard.welcome.title")}
            </h1>
            <p className="text-small text-saw-grey-500 dark:text-saw-grey-400">{t("app.tagline")}</p>
          </div>
        </div>
      </header>

      <section className="mx-auto max-w-7xl px-8 py-10">
        {/* Scan Now CTA — the primary action on the page. Opens
            the global ScanModal which contains its own account
            picker (PR #39) so the user can scan from here without
            navigating to Accounts/Settings first. */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-h2 font-semibold tracking-tight">
              {t("dashboard.welcome.scan_heading")}
            </h2>
            <p className="mt-1 text-small text-saw-grey-600 dark:text-saw-grey-400">
              {t("dashboard.welcome.scan_subtitle")}
            </p>
          </div>
          <Button
            variant="primary"
            onClick={() => openScanModal()}
            disabled={!hasAccounts}
            data-testid="dashboard-scan-now"
          >
            {t("dashboard.welcome.scan_now")}
          </Button>
        </div>

        {loadError ? (
          <p
            role="alert"
            className="mt-6 rounded-card border border-saw-red/40 bg-saw-red/5 px-4 py-3 text-body text-saw-grey-900 dark:text-saw-beige"
            data-testid="dashboard-error"
          >
            {loadError}
          </p>
        ) : null}

        {/* First-run empty state: no accounts configured at all. */}
        {!isLoading && !hasAccounts ? (
          <div className="mt-8">
            <EmptyState
              title={t("dashboard.welcome.no_accounts.title")}
              body={t("dashboard.welcome.no_accounts.body")}
              action={
                <Button
                  variant="primary"
                  onClick={onOpenSettings}
                  data-testid="dashboard-open-settings"
                >
                  {t("dashboard.welcome.no_accounts.cta")}
                </Button>
              }
            />
          </div>
        ) : null}

        {hasAccounts ? (
          <>
            {/* PR #86 — Findings-over-time chart pinned at the top of
                the dashboard so the user sees the trend before the
                detail cards. Scoped to one account so the X axis stays
                semantically clean (mixing scan lineages would make the
                remediated delta meaningless). */}
            <div className="mt-8">
              <FindingsTrendChart
                accounts={accounts ?? []}
                history={history}
                accountId={chartAccountId}
                onAccountChange={setChartAccountId}
                timeRange={timeRange}
                onTimeRangeChange={setTimeRange}
              />
            </div>

            {/* PR #71 + PR #87 — Top findings on the left, Account
                Info on the right. Stacks to one column under lg. */}
            <div className="mt-6 grid gap-6 lg:grid-cols-[1.6fr_1fr]">
              <TopFindingsCard
                findings={topFindings}
                latestScan={latestScan}
                onOpenFinding={onOpenFinding}
              />
              <AccountInfoCard
                accounts={accounts ?? []}
                onAccountsChanged={() => void reload()}
                onOpenSettings={onOpenSettings}
              />
            </div>

            {/* PR #86 — Scan history table replaces the old
                "Recent activity" card. Same data, richer affordances
                (re-run + delete via meatball menu). */}
            <div className="mt-6">
              <ScanHistoryTable
                scans={recentScans}
                accounts={accounts ?? []}
                onScansChanged={() => void reload()}
              />
            </div>
          </>
        ) : null}
      </section>
    </main>
  );
}

// PR #86 — Findings-over-time chart. Lives at the top of the
// dashboard. X axis: each completed scan in the time-range window
// (oldest left → newest right). Y axis: count of findings per
// severity bucket. Five series:
//   * High (+ Critical) — saw-red
//   * Medium             — saw-orange
//   * Low                — saw-grey-400
//   * Informational      — saw-grey-300
//   * Remediated         — saw-green (delta to previous scan)
//
// The first scan in the window has no "remediated" point — there is
// no previous scan to compare against. The series is rendered with
// that point dropped so the area fill doesn't anchor at zero
// (which would imply "0 remediated" rather than "no data yet").
function FindingsTrendChart({
  accounts,
  history,
  accountId,
  onAccountChange,
  timeRange,
  onTimeRangeChange,
}: {
  accounts: Account[];
  history: ScanSeverityHistory[] | null;
  accountId: string | null;
  onAccountChange: (id: string) => void;
  timeRange: TimeRange;
  onTimeRangeChange: (r: TimeRange) => void;
}) {
  const t = useT();

  // PR #87 — Series visibility filter. Defaults from spec: High,
  // Medium, Remediated visible; Low + Informational hidden. The
  // legend inside `<LineChart>` is the toggle UI; clicking a
  // series chip flips its membership in this set.
  const [hiddenSeriesIds, setHiddenSeriesIds] = useState<ReadonlySet<string>>(
    () => new Set(["low", "informational"]),
  );
  const toggleSeries = (id: string) => {
    setHiddenSeriesIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // Filter by time range. "all" returns everything in the fetched
  // window. Other windows compute cutoff = now - N days.
  const filtered = useMemo(() => {
    if (!history) return null;
    if (timeRange === "all") return history;
    const days =
      timeRange === "7d"
        ? 7
        : timeRange === "30d"
          ? 30
          : timeRange === "90d"
            ? 90
            : 365;
    const cutoff = Date.now() - days * 86400 * 1000;
    return history.filter((h) => new Date(h.started_at).getTime() >= cutoff);
  }, [history, timeRange]);

  const series: ChartSeries[] = useMemo(() => {
    if (!filtered) return [];
    // X coord = scan index (0, 1, 2, …) so the line spacing reads
    // as "one tick per scan" regardless of how clustered the
    // timestamps are. Tooltip / label carries the formatted date.
    const mkPoint = (h: ScanSeverityHistory, i: number, y: number) => ({
      x: i,
      y,
      label: formatTimestamp(h.started_at),
    });
    return [
      {
        id: "high",
        label: t("dashboard.chart.series.high"),
        color: "#E63946", // saw-red — high + critical merged per spec.
        points: filtered.map((h, i) => mkPoint(h, i, h.high + h.critical)),
      },
      {
        id: "medium",
        label: t("dashboard.chart.series.medium"),
        color: "#F77F1F", // saw-orange
        points: filtered.map((h, i) => mkPoint(h, i, h.medium)),
      },
      {
        id: "low",
        label: t("dashboard.chart.series.low"),
        // PR #87 — saw-yellow (was saw-grey-400) per the cross-app
        // severity recolor.
        color: "#E2C200",
        points: filtered.map((h, i) => mkPoint(h, i, h.low)),
      },
      {
        id: "informational",
        label: t("dashboard.chart.series.informational"),
        // PR #87 — saw-navy (was saw-grey-300) per the cross-app
        // severity recolor.
        color: "#1F4E8A",
        points: filtered.map((h, i) => mkPoint(h, i, h.informational)),
      },
      {
        id: "remediated",
        label: t("dashboard.chart.series.remediated"),
        color: "#22A06B", // saw-green
        // Drop the first scan's remediated point — it has no
        // previous scan to delta against.
        points: filtered
          .map((h, i) =>
            h.remediated === null ? null : mkPoint(h, i, h.remediated),
          )
          .filter((p): p is NonNullable<typeof p> => p !== null),
      },
    ];
  }, [filtered, t]);

  const accountOptions = accounts.map((a) => ({
    value: a.aws_account_id,
    label: `${a.label} (${maskAccountId(a.aws_account_id)})`,
  }));
  const rangeOptions: { value: TimeRange; label: string }[] = [
    { value: "7d", label: t("dashboard.chart.range.7d") },
    { value: "30d", label: t("dashboard.chart.range.30d") },
    { value: "90d", label: t("dashboard.chart.range.90d") },
    { value: "365d", label: t("dashboard.chart.range.365d") },
    { value: "all", label: t("dashboard.chart.range.all") },
  ];

  return (
    <div
      className="rounded-card border border-saw-grey-200 dark:border-saw-grey-700 bg-saw-white dark:bg-saw-grey-dark p-6"
      data-testid="dashboard-trend-chart"
    >
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h3 className="text-h3 font-semibold text-saw-grey-900 dark:text-saw-beige">
            {t("dashboard.chart.title")}
          </h3>
          <p className="mt-1 text-small text-saw-grey-700 dark:text-saw-beige">
            {t("dashboard.chart.subtitle")}
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          {accounts.length > 1 ? (
            <Select<string>
              label={t("dashboard.chart.account_label")}
              value={accountId ?? ""}
              options={accountOptions}
              onChange={(v) => onAccountChange(v)}
              data-testid="dashboard-trend-account"
            />
          ) : null}
          <Select<TimeRange>
            label={t("dashboard.chart.range_label")}
            value={timeRange}
            options={rangeOptions}
            onChange={onTimeRangeChange}
            data-testid="dashboard-trend-range"
          />
        </div>
      </div>
      <div className="mt-4">
        {history === null ? (
          <p className="text-small text-saw-grey-600 dark:text-saw-grey-400">
            {t("common.loading")}
          </p>
        ) : filtered && filtered.length === 0 ? (
          <p
            className="text-small text-saw-grey-600 dark:text-saw-grey-400"
            data-testid="dashboard-trend-empty"
          >
            {t("dashboard.chart.empty")}
          </p>
        ) : (
          // PR #87 — Single legend lives inside `<LineChart>` (was
          // duplicated outside). LineChart's legend doubles as the
          // visibility toggle UI when `onSeriesToggle` is set.
          <LineChart
            series={series}
            ariaTitle={t("dashboard.chart.aria_title")}
            xLabel={t("dashboard.chart.x_label")}
            yLabel={t("dashboard.chart.y_label")}
            width={780}
            height={260}
            hiddenSeriesIds={hiddenSeriesIds}
            onSeriesToggle={toggleSeries}
          />
        )}
      </div>
    </div>
  );
}

// PR #86 — Scan history table. Replaces the old "Recent activity"
// card per the user's spec: "renamed Scan history and shown in a
// table at the bottom of the page with the scanned environment
// name, the status, the date of completion, the profile used, and a
// meatball menu to re-run that same scan, or an option to delete."
function ScanHistoryTable({
  scans,
  accounts,
  onScansChanged,
}: {
  scans: ScanRecord[] | null;
  accounts: Account[];
  onScansChanged: () => void;
}) {
  const t = useT();
  const formatError = useIpcError();
  const toast = useToast();
  const { open: openScanModal } = useScanModal();
  const [pendingDelete, setPendingDelete] = useState<ScanRecord | null>(null);
  // PR: scan-history row → details modal. Holds the scan whose details
  // are being viewed (status, timing, and — for failures — the error
  // code + "Show scan files" link, same as the live scan modal).
  const [detailScan, setDetailScan] = useState<ScanRecord | null>(null);

  // PR #87 — Pagination. Page index is 0-based; size is one of the
  // canonical `SCAN_HISTORY_PAGE_SIZES` choices. Pagination chrome
  // only renders when the visible row count exceeds the smallest
  // page-size option (10) so small accounts don't see noise.
  const [pageSize, setPageSize] = useState<ScanHistoryPageSize>(
    SCAN_HISTORY_PAGE_SIZES[0],
  );
  const [pageIndex, setPageIndex] = useState(0);

  const total = scans?.length ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  // If the user shrinks the page size after navigating deep, the
  // current page index may exceed the new last page — snap it back
  // so the user sees data instead of an empty pane.
  useEffect(() => {
    if (pageIndex > totalPages - 1) setPageIndex(Math.max(0, totalPages - 1));
  }, [pageIndex, totalPages]);

  const showPagination = total > SCAN_HISTORY_PAGE_SIZES[0];
  const start = pageIndex * pageSize;
  const visible = scans
    ? scans.slice(start, start + pageSize)
    : null;

  function rerun(scan: ScanRecord) {
    const acct = accounts.find((a) => a.aws_account_id === scan.aws_account_id);
    if (!acct) {
      toast.error(t("dashboard.scan_history.rerun_account_missing"));
      return;
    }
    // Reuse the global scan modal so the user sees progress + the
    // modal handles all the auth / scanner-bundle gating.
    openScanModal({ account: acct, onScanFinished: onScansChanged });
  }

  async function performDelete(scan: ScanRecord) {
    try {
      const impact = await ipc.findingsDeleteScan(scan.scan_id);
      setPendingDelete(null);
      toast.success(
        t("dashboard.scan_history.delete_success").replace(
          "{count}",
          String(impact.findings_removed),
        ),
      );
      onScansChanged();
    } catch (e) {
      toast.error(formatError(e));
    }
  }

  return (
    <div
      className="rounded-card border border-saw-grey-200 dark:border-saw-grey-700 bg-saw-white dark:bg-saw-grey-dark p-6"
      data-testid="dashboard-scan-history"
    >
      <h3 className="text-h3 font-semibold text-saw-grey-900 dark:text-saw-beige">
        {t("dashboard.scan_history.title")}
      </h3>
      {scans === null ? (
        <p className="mt-3 text-small text-saw-grey-600 dark:text-saw-grey-400">
          {t("common.loading")}
        </p>
      ) : scans.length === 0 ? (
        <p
          className="mt-3 text-small text-saw-grey-600 dark:text-saw-grey-400"
          data-testid="dashboard-scan-history-empty"
        >
          {t("dashboard.scan_history.empty")}
        </p>
      ) : (
        <div className="mt-4 overflow-x-auto">
          <table className="min-w-full text-small" data-testid="dashboard-scan-history-table">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-saw-grey-500 dark:text-saw-grey-400">
                <th className="pb-2 pr-4 font-medium">
                  {t("dashboard.scan_history.col.environment")}
                </th>
                <th className="pb-2 pr-4 font-medium">
                  {t("dashboard.scan_history.col.status")}
                </th>
                <th className="pb-2 pr-4 font-medium">
                  {t("dashboard.scan_history.col.completed_at")}
                </th>
                <th className="pb-2 pr-4 font-medium">
                  {t("dashboard.scan_history.col.profile")}
                </th>
                <th className="pb-2 font-medium text-right">
                  {t("dashboard.scan_history.col.actions")}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-saw-grey-100 dark:divide-saw-grey-800">
              {(visible ?? []).map((s) => {
                const acct = accounts.find(
                  (a) => a.aws_account_id === s.aws_account_id,
                );
                const label = acct?.label ?? maskAccountId(s.aws_account_id);
                const profile = acct?.profile_name ?? "—";
                const completedAt = s.finished_at ?? s.started_at;
                return (
                  <tr
                    key={s.scan_id}
                    onClick={() => setDetailScan(s)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setDetailScan(s);
                      }
                    }}
                    tabIndex={0}
                    role="button"
                    aria-label={t("dashboard.scan_history.view_details_aria").replace(
                      "{environment}",
                      label,
                    )}
                    className="cursor-pointer text-saw-grey-900 dark:text-saw-beige transition hover:bg-saw-grey-50 dark:hover:bg-saw-grey-800 focus:outline-none focus-visible:bg-saw-grey-50 dark:focus-visible:bg-saw-grey-800"
                    data-testid="dashboard-scan-history-row"
                  >
                    <td className="py-3 pr-4">
                      <div className="font-medium">{label}</div>
                      <div className="text-xs text-saw-grey-500 dark:text-saw-grey-400">
                        {maskAccountId(s.aws_account_id)}
                      </div>
                    </td>
                    <td className="py-3 pr-4">
                      <ScanStatusBadge status={s.status} />
                    </td>
                    <td className="py-3 pr-4">{formatTimestamp(completedAt)}</td>
                    <td className="py-3 pr-4 font-mono text-xs text-saw-grey-700 dark:text-saw-grey-300">
                      {profile}
                    </td>
                    <td
                      className="py-3 text-right"
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => e.stopPropagation()}
                    >
                      <MeatballMenu
                        triggerTestId={`scan-history-menu-${s.scan_id}`}
                        items={[
                          {
                            label: t("dashboard.scan_history.action.rerun"),
                            onClick: () => rerun(s),
                            testId: "rerun",
                          },
                          {
                            label: t("dashboard.scan_history.action.delete"),
                            onClick: () => setPendingDelete(s),
                            danger: true,
                            testId: "delete",
                          },
                        ]}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {showPagination ? (
            <div
              className="mt-4 flex flex-wrap items-center justify-between gap-3 text-xs text-saw-grey-700 dark:text-saw-grey-300"
              data-testid="dashboard-scan-history-pagination"
            >
              <div className="flex items-center gap-2">
                <label className="flex items-center gap-2">
                  <span>{t("dashboard.scan_history.page.size_label")}</span>
                  <select
                    value={pageSize}
                    onChange={(e) => {
                      setPageSize(
                        Number(e.target.value) as ScanHistoryPageSize,
                      );
                      setPageIndex(0);
                    }}
                    className="rounded-card border border-saw-grey-200 dark:border-saw-grey-700 bg-saw-white dark:bg-saw-grey-dark px-2 py-1 text-xs text-saw-grey-900 dark:text-saw-beige"
                    data-testid="scan-history-page-size"
                  >
                    {SCAN_HISTORY_PAGE_SIZES.map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </select>
                </label>
                <span data-testid="scan-history-range">
                  {t("dashboard.scan_history.page.range")
                    .replace("{from}", String(total === 0 ? 0 : start + 1))
                    .replace(
                      "{to}",
                      String(Math.min(start + pageSize, total)),
                    )
                    .replace("{total}", String(total))}
                </span>
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  className="rounded-card border border-saw-grey-200 dark:border-saw-grey-700 bg-saw-white dark:bg-saw-grey-dark px-2 py-1 text-xs disabled:cursor-not-allowed disabled:opacity-50 hover:bg-saw-grey-50 dark:hover:bg-saw-grey-800"
                  disabled={pageIndex === 0}
                  onClick={() => setPageIndex(0)}
                  aria-label={t("dashboard.scan_history.page.first_aria")}
                  data-testid="scan-history-page-first"
                >
                  «
                </button>
                <button
                  type="button"
                  className="rounded-card border border-saw-grey-200 dark:border-saw-grey-700 bg-saw-white dark:bg-saw-grey-dark px-2 py-1 text-xs disabled:cursor-not-allowed disabled:opacity-50 hover:bg-saw-grey-50 dark:hover:bg-saw-grey-800"
                  disabled={pageIndex === 0}
                  onClick={() => setPageIndex((p) => Math.max(0, p - 1))}
                  aria-label={t("dashboard.scan_history.page.prev_aria")}
                  data-testid="scan-history-page-prev"
                >
                  ‹
                </button>
                <span
                  className="px-2"
                  data-testid="scan-history-page-indicator"
                >
                  {t("dashboard.scan_history.page.indicator")
                    .replace("{page}", String(pageIndex + 1))
                    .replace("{total}", String(totalPages))}
                </span>
                <button
                  type="button"
                  className="rounded-card border border-saw-grey-200 dark:border-saw-grey-700 bg-saw-white dark:bg-saw-grey-dark px-2 py-1 text-xs disabled:cursor-not-allowed disabled:opacity-50 hover:bg-saw-grey-50 dark:hover:bg-saw-grey-800"
                  disabled={pageIndex >= totalPages - 1}
                  onClick={() =>
                    setPageIndex((p) => Math.min(totalPages - 1, p + 1))
                  }
                  aria-label={t("dashboard.scan_history.page.next_aria")}
                  data-testid="scan-history-page-next"
                >
                  ›
                </button>
                <button
                  type="button"
                  className="rounded-card border border-saw-grey-200 dark:border-saw-grey-700 bg-saw-white dark:bg-saw-grey-dark px-2 py-1 text-xs disabled:cursor-not-allowed disabled:opacity-50 hover:bg-saw-grey-50 dark:hover:bg-saw-grey-800"
                  disabled={pageIndex >= totalPages - 1}
                  onClick={() => setPageIndex(totalPages - 1)}
                  aria-label={t("dashboard.scan_history.page.last_aria")}
                  data-testid="scan-history-page-last"
                >
                  »
                </button>
              </div>
            </div>
          ) : null}
        </div>
      )}
      <DeleteScanConfirmModal
        scan={pendingDelete}
        accounts={accounts}
        onClose={() => setPendingDelete(null)}
        onConfirm={performDelete}
      />
      <ScanDetailsModal
        scan={detailScan}
        accounts={accounts}
        onClose={() => setDetailScan(null)}
      />
    </div>
  );
}

// PR: read-only details modal for a scan-history row. Reuses
// `ScanRecordSection` from the live scan flow so a failed scan shows the
// identical failure code + "Show scan files" (reveal raw output + error
// log) affordance the user saw while the scan-now modal was open.
function ScanDetailsModal({
  scan,
  accounts,
  onClose,
}: {
  scan: ScanRecord | null;
  accounts: Account[];
  onClose: () => void;
}) {
  const t = useT();
  if (!scan) return null;
  const acct = accounts.find((a) => a.aws_account_id === scan.aws_account_id);
  const label = acct?.label ?? maskAccountId(scan.aws_account_id);
  return (
    <Modal
      open
      onClose={onClose}
      title={t("dashboard.scan_history.details_title")}
      footer={
        <Button
          variant="primary"
          onClick={onClose}
          data-testid="scan-details-close"
        >
          {t("common.close")}
        </Button>
      }
    >
      <div className="flex flex-col gap-4" data-testid="scan-details-body">
        <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 rounded-card bg-saw-grey-50 dark:bg-saw-black px-4 py-3 text-small">
          <dt className="text-saw-grey-500 dark:text-saw-grey-400">
            {t("dashboard.scan_history.col.environment")}
          </dt>
          <dd className="font-medium">{label}</dd>
          <dt className="text-saw-grey-500 dark:text-saw-grey-400">
            {t("dashboard.account_info.aws_profile.label")}
          </dt>
          <dd className="font-mono text-xs">
            {acct?.profile_name ?? "—"} · {maskAccountId(scan.aws_account_id)}
          </dd>
        </dl>
        <ScanRecordSection record={scan} includeFinishedAt hideHandoff />
      </div>
    </Modal>
  );
}

// PR #86 — Type-to-confirm modal for scan deletion. The user must
// type the literal string "confirm" before the Delete button enables
// (case-insensitive trim). Matches the explicit-typed-confirmation
// pattern used elsewhere for destructive actions (e.g. the panic
// wipe in Settings).
function DeleteScanConfirmModal({
  scan,
  accounts,
  onClose,
  onConfirm,
}: {
  scan: ScanRecord | null;
  accounts: Account[];
  onClose: () => void;
  onConfirm: (scan: ScanRecord) => Promise<void> | void;
}) {
  const t = useT();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (scan) {
      setText("");
      setBusy(false);
    }
  }, [scan]);

  if (!scan) return null;

  const ready = text.trim().toLowerCase() === "confirm";
  const acct = accounts.find((a) => a.aws_account_id === scan.aws_account_id);
  const label = acct?.label ?? maskAccountId(scan.aws_account_id);

  async function go() {
    if (!ready || !scan) return;
    setBusy(true);
    try {
      await onConfirm(scan);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={true}
      onClose={onClose}
      title={t("dashboard.scan_history.delete_modal.title")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy} data-testid="delete-scan-cancel">
            {t("common.cancel")}
          </Button>
          <Button
            variant="primary"
            onClick={() => void go()}
            disabled={!ready || busy}
            data-testid="delete-scan-confirm"
          >
            {busy
              ? t("dashboard.scan_history.delete_modal.deleting")
              : t("dashboard.scan_history.delete_modal.delete")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-small text-saw-grey-800 dark:text-saw-beige">
        <p>
          {t("dashboard.scan_history.delete_modal.body")
            .replace("{environment}", label)
            .replace("{date}", formatTimestamp(scan.finished_at ?? scan.started_at))}
        </p>
        <p className="font-medium text-saw-red">
          {t("dashboard.scan_history.delete_modal.warning")}
        </p>
        <label className="flex flex-col gap-1">
          <span>{t("dashboard.scan_history.delete_modal.confirm_label")}</span>
          <input
            type="text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="confirm"
            autoComplete="off"
            className="rounded-card border border-saw-grey-200 dark:border-saw-grey-700 bg-saw-white dark:bg-saw-grey-dark px-3 py-1.5 text-body text-saw-grey-900 dark:text-saw-beige font-mono"
            data-testid="delete-scan-confirm-input"
          />
        </label>
      </div>
    </Modal>
  );
}

function TopFindingsCard({
  findings,
  latestScan,
  onOpenFinding,
}: {
  findings: Finding[] | null;
  latestScan: ScanRecord | null;
  onOpenFinding: (target: {
    accountId: string;
    scanId: string;
    findingId: string;
    service: string;
  }) => void;
}) {
  const t = useT();
  // GitHub issue status per top finding (for the status pills).
  const [ticketStates, setTicketStates] = useState<Map<string, IssueState>>(
    new Map(),
  );
  const [githubConfigured, setGithubConfigured] = useState(false);
  useEffect(() => {
    if (!latestScan || !findings || findings.length === 0) {
      setTicketStates(new Map());
      return;
    }
    const account = latestScan.aws_account_id;
    let cancelled = false;
    (async () => {
      try {
        const [gh, tickets] = await Promise.all([
          ipc.githubGetSettings(),
          ipc.githubListFindingTickets(account),
        ]);
        if (cancelled) return;
        setGithubConfigured(!!gh.findings_repo);
        const m = new Map<string, IssueState>();
        tickets.forEach((tk) => m.set(tk.finding_id, tk.state));
        setTicketStates(m);
      } catch {
        // Non-fatal — pills fall back to grey "Open".
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [latestScan, findings]);

  return (
    <div
      className="rounded-card border border-saw-grey-200 dark:border-saw-grey-700 bg-saw-white dark:bg-saw-grey-dark p-6"
      data-testid="dashboard-top-findings"
    >
      <h3 className="text-h3 font-semibold text-saw-grey-900 dark:text-saw-beige">
        {t("dashboard.top_findings.title")}
      </h3>
      {latestScan ? (
        <p className="mt-1 text-xs text-saw-grey-500 dark:text-saw-grey-400">
          {t("dashboard.top_findings.from_scan").replace(
            "{timestamp}",
            formatTimestamp(latestScan.started_at),
          )}
        </p>
      ) : null}

      {findings === null ? (
        <p className="mt-3 text-small text-saw-grey-600 dark:text-saw-grey-400">
          {t("common.loading")}
        </p>
      ) : findings.length === 0 ? (
        <p
          className="mt-3 text-small text-saw-grey-600"
          data-testid="dashboard-top-findings-empty"
        >
          {t("dashboard.top_findings.empty")}
        </p>
      ) : (
        <ul className="mt-3 flex flex-col divide-y divide-saw-grey-100 dark:divide-saw-grey-800">
          {findings.map((f) => (
            <li key={f.finding_id} data-testid="dashboard-top-findings-row">
              {/* PR #81 — rows are clickable. Each navigates to the
                  Findings page with this finding's drawer open and its
                  service-group force-expanded. `latestScan` is non-null
                  here because the card only renders when there's a
                  latest scan to read findings from. */}
              <button
                type="button"
                disabled={!latestScan}
                onClick={() =>
                  latestScan &&
                  onOpenFinding({
                    accountId: latestScan.aws_account_id,
                    scanId: latestScan.scan_id,
                    findingId: f.finding_id,
                    service: f.service,
                  })
                }
                className="flex w-full items-start gap-3 py-3 text-left hover:bg-saw-grey-50 dark:hover:bg-saw-grey-800 -mx-2 px-2 rounded-card focus:outline-none focus-visible:ring-2 focus-visible:ring-saw-orange"
                data-testid={`dashboard-top-finding-${f.finding_id}`}
              >
                <SeverityBadge severity={f.severity} />
                <div className="flex min-w-0 flex-col">
                  <span className="text-small font-medium text-saw-grey-900 dark:text-saw-beige truncate">
                    {findingTitle(f)}
                  </span>
                  <span className="text-xs text-saw-grey-500 dark:text-saw-grey-400">
                    {f.service}
                  </span>
                  {/* PR #87 — Description on each row so the user
                      can prioritize at a glance without opening the
                      drawer. Two-line clamp keeps the card from
                      blowing up vertically; the full description
                      is still available in the drawer. */}
                  {f.description ? (
                    <span
                      className="mt-1 text-xs text-saw-grey-700 dark:text-saw-grey-300 line-clamp-2"
                      data-testid="dashboard-top-finding-description"
                    >
                      {f.description}
                    </span>
                  ) : null}
                </div>
                <div className="ml-auto shrink-0 pl-2">
                  <FindingStatus
                    state={ticketStates.get(f.finding_id) ?? null}
                    configured={githubConfigured}
                  />
                </div>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// PR #87 — Account Info sidebar card. Three rows:
//   * Active AWS CLI profile (from `accountsGetActive` + the
//     matching `Account.profile_name`)
//   * Default GitHub account (token + repo via githubGetSettings)
//   * Default AI provider (active provider via aiListProviders +
//     aiGetSettings)
//
// Each row shows the configured value OR "Not configured" + a
// Configure button. Configure opens an inline modal where
// practical (GitHub, AI quick setup) or routes to Settings for
// flows that need multi-step UX (Accounts add-account).
function AccountInfoCard({
  accounts,
  onAccountsChanged,
  onOpenSettings,
}: {
  accounts: Account[];
  onAccountsChanged: () => void;
  onOpenSettings: () => void;
}) {
  const t = useT();
  const formatError = useIpcError();
  const toast = useToast();

  // Active-account lookup. We fetch the id (string) and resolve to
  // the Account row locally so the displayed profile_name stays
  // consistent with the rest of the dashboard's account list.
  const [activeAccountId, setActiveAccountId] = useState<string | null>(null);
  const [github, setGithub] = useState<GithubSettings | null>(null);
  const [aiSettings, setAiSettings] = useState<AiSettingsT | null>(null);
  const [providers, setProviders] = useState<ProviderRecord[]>([]);
  // PR #88 — General settings (name + contact email) drive the three
  // new rows at the top of the card. Compliance pills come from the
  // existing BusinessContext, NOT the General section, because they
  // affect the AI request payload + the per-finding compliance map.
  const [general, setGeneral] = useState<GeneralSettings | null>(null);

  // Modal flags. Only one opens at a time.
  const [ghOpen, setGhOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);

  const reload = useCallback(async () => {
    try {
      const [active, gh, ai, plist, gen] = await Promise.all([
        ipc.accountsGetActive(),
        ipc.githubGetSettings(),
        ipc.aiGetSettings(),
        ipc.aiListProviders(),
        ipc.generalGetSettings(),
      ]);
      setActiveAccountId(active);
      setGithub(gh);
      setAiSettings(ai);
      setProviders(plist);
      setGeneral(gen);
    } catch (e) {
      toast.error(formatError(e));
    }
  }, [formatError, toast]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const activeAccount = activeAccountId
    ? accounts.find((a) => a.aws_account_id === activeAccountId)
    : null;
  const activeProfile = activeAccount?.profile_name ?? null;
  const githubTokenConfigured = github?.token.configured ?? false;
  const githubTokenLast4 = github?.token.last4 ?? null;
  const githubRepo = github?.findings_repo;
  const activeAiProvider = providers.find((p) => p.is_active) ?? null;
  const aiKeyConnected = aiSettings?.key_connected ?? false;

  return (
    <div
      className="rounded-card border border-saw-grey-200 dark:border-saw-grey-700 bg-saw-white dark:bg-saw-grey-dark p-6"
      data-testid="dashboard-account-info"
    >
      <h3 className="text-h3 font-semibold text-saw-grey-900 dark:text-saw-beige">
        {t("dashboard.account_info.title")}
      </h3>
      <ul className="mt-4 flex flex-col divide-y divide-saw-grey-100 dark:divide-saw-grey-800">
        {/* PR #88 — Name + contact email + compliance pills sit
            above the AWS profile row per the user spec. Name +
            email are configured in Settings → General; the
            compliance list is in Settings → AI → Business Context
            (we DO NOT duplicate that authoring surface here). */}
        <AccountInfoRow
          label={t("dashboard.account_info.name.label")}
          value={general?.name?.trim() ? general.name.trim() : null}
          notConfiguredText={t("dashboard.account_info.name.not_configured")}
          configureLabel={t("dashboard.account_info.configure")}
          onConfigure={onOpenSettings}
          testId="name"
        />
        <AccountInfoRow
          label={t("dashboard.account_info.contact_email.label")}
          value={
            general?.contact_email?.trim()
              ? general.contact_email.trim()
              : null
          }
          notConfiguredText={t(
            "dashboard.account_info.contact_email.not_configured",
          )}
          configureLabel={t("dashboard.account_info.configure")}
          onConfigure={onOpenSettings}
          testId="contact-email"
        />
        <AccountInfoRow
          label={t("dashboard.account_info.compliance.label")}
          value={
            (aiSettings?.context.compliance.length ?? 0) > 0
              ? aiSettings!.context.compliance.join(" · ")
              : null
          }
          notConfiguredText={t(
            "dashboard.account_info.compliance.not_configured",
          )}
          configureLabel={t("dashboard.account_info.configure")}
          onConfigure={onOpenSettings}
          testId="compliance"
        />
        {/* AWS profile */}
        <AccountInfoRow
          label={t("dashboard.account_info.aws_profile.label")}
          value={
            activeProfile
              ? `${activeAccount?.label ?? ""} · ${activeProfile}`
              : null
          }
          notConfiguredText={
            accounts.length === 0
              ? t("dashboard.account_info.aws_profile.no_accounts")
              : t("dashboard.account_info.aws_profile.no_active")
          }
          configureLabel={t("dashboard.account_info.configure")}
          onConfigure={() => {
            if (accounts.length === 0) {
              onOpenSettings();
            } else {
              setPickerOpen(true);
            }
          }}
          testId="aws-profile"
        />
        {/* GitHub */}
        <AccountInfoRow
          label={t("dashboard.account_info.github.label")}
          value={
            githubTokenConfigured
              ? githubRepo
                ? `${githubRepo.owner}/${githubRepo.name} · ••••${githubTokenLast4 ?? "XXXX"}`
                : t("dashboard.account_info.github.token_only").replace(
                    "{last4}",
                    githubTokenLast4 ?? "XXXX",
                  )
              : null
          }
          notConfiguredText={t("dashboard.account_info.github.not_configured")}
          configureLabel={t("dashboard.account_info.configure")}
          onConfigure={() => setGhOpen(true)}
          testId="github"
        />
        {/* AI */}
        <AccountInfoRow
          label={t("dashboard.account_info.ai.label")}
          value={
            aiKeyConnected && activeAiProvider
              ? `${activeAiProvider.nickname} · ${activeAiProvider.provider_type}`
              : null
          }
          notConfiguredText={t("dashboard.account_info.ai.not_configured")}
          configureLabel={t("dashboard.account_info.configure")}
          onConfigure={() => setAiOpen(true)}
          testId="ai"
        />
      </ul>

      <ActiveAccountPickerModal
        open={pickerOpen}
        accounts={accounts}
        activeAccountId={activeAccountId}
        onClose={() => setPickerOpen(false)}
        onPicked={async (id) => {
          try {
            await ipc.accountsSetActive(id);
            setPickerOpen(false);
            toast.success(t("dashboard.account_info.aws_profile.saved"));
            await reload();
            onAccountsChanged();
          } catch (e) {
            toast.error(formatError(e));
          }
        }}
      />
      <GithubConfigureModal
        open={ghOpen}
        initial={github}
        onClose={() => setGhOpen(false)}
        onSaved={async () => {
          setGhOpen(false);
          toast.success(t("dashboard.account_info.github.saved"));
          await reload();
        }}
      />
      <AiQuickSetupModal
        open={aiOpen}
        onClose={() => setAiOpen(false)}
        onSaved={async () => {
          setAiOpen(false);
          toast.success(t("dashboard.account_info.ai.saved"));
          await reload();
        }}
      />
    </div>
  );
}

function AccountInfoRow({
  label,
  value,
  notConfiguredText,
  configureLabel,
  onConfigure,
  testId,
}: {
  label: string;
  value: string | null;
  notConfiguredText: string;
  configureLabel: string;
  onConfigure: () => void;
  testId: string;
}) {
  return (
    <li
      className="flex items-start justify-between gap-3 py-3"
      data-testid={`account-info-row-${testId}`}
    >
      <div className="flex min-w-0 flex-col">
        <span className="text-xs uppercase tracking-wide text-saw-grey-500 dark:text-saw-grey-400">
          {label}
        </span>
        {value ? (
          <span
            className="mt-0.5 text-small font-medium text-saw-grey-900 dark:text-saw-beige break-words"
            data-testid={`account-info-row-${testId}-value`}
          >
            {value}
          </span>
        ) : (
          <span
            className="mt-0.5 text-small text-saw-grey-700 dark:text-saw-grey-300"
            data-testid={`account-info-row-${testId}-empty`}
          >
            {notConfiguredText}
          </span>
        )}
      </div>
      {!value ? (
        <Button
          variant="secondary"
          size="sm"
          onClick={onConfigure}
          data-testid={`account-info-row-${testId}-configure`}
        >
          {configureLabel}
        </Button>
      ) : null}
    </li>
  );
}

// PR #87 — Quick "pick which configured account is active" modal.
// Used when the user has accounts in Settings → Accounts but none
// is currently marked active. Re-uses `accountsSetActive` so the
// selection routes through the same storage path as the full
// Accounts UI.
function ActiveAccountPickerModal({
  open,
  accounts,
  activeAccountId,
  onClose,
  onPicked,
}: {
  open: boolean;
  accounts: Account[];
  activeAccountId: string | null;
  onClose: () => void;
  onPicked: (id: string) => Promise<void> | void;
}) {
  const t = useT();
  const [pick, setPick] = useState<string>("");

  useEffect(() => {
    if (open) {
      setPick(activeAccountId ?? accounts[0]?.aws_account_id ?? "");
    }
  }, [open, activeAccountId, accounts]);

  if (!open) return null;
  return (
    <Modal
      open
      onClose={onClose}
      title={t("dashboard.account_info.aws_profile.modal_title")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="primary"
            onClick={() => void onPicked(pick)}
            disabled={!pick}
          >
            {t("common.save")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-small text-saw-grey-800 dark:text-saw-beige">
        <p>{t("dashboard.account_info.aws_profile.modal_body")}</p>
        <Select<string>
          label={t("dashboard.account_info.aws_profile.label")}
          value={pick}
          options={accounts.map((a) => ({
            value: a.aws_account_id,
            label: `${a.label} · ${a.profile_name} (${maskAccountId(a.aws_account_id)})`,
          }))}
          onChange={setPick}
        />
      </div>
    </Modal>
  );
}

// PR #87 — Minimal GitHub config modal. Two fields: token + repo
// (owner/name). Routes through the existing `githubSetToken` +
// `githubSetFindingsRepo` IPCs so the saved values land in the
// same storage Settings → GitHub reads from.
//
// We deliberately keep this simpler than the full Settings → GitHub
// section: no "Generate token" link, no token-status pill, no
// clear-token affordance. The dashboard surface is "get me up and
// running"; deeper management still lives in Settings.
function GithubConfigureModal({
  open,
  initial,
  onClose,
  onSaved,
}: {
  open: boolean;
  initial: GithubSettings | null;
  onClose: () => void;
  onSaved: () => Promise<void> | void;
}) {
  const t = useT();
  const formatError = useIpcError();
  const [token, setToken] = useState("");
  const [repo, setRepo] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [showToken, setShowToken] = useState(false);

  useEffect(() => {
    if (open) {
      setToken("");
      setRepo(
        initial?.findings_repo
          ? `${initial.findings_repo.owner}/${initial.findings_repo.name}`
          : "",
      );
      setShowToken(false);
      setBusy(false);
      setErr(null);
    }
  }, [open, initial]);

  async function submit() {
    setErr(null);
    const trimmedToken = token.trim();
    const trimmedRepo = repo.trim();
    if (!trimmedToken && !initial?.token.configured) {
      setErr(t("dashboard.account_info.github.error.no_token"));
      return;
    }
    if (trimmedRepo) {
      const parts = trimmedRepo.split("/");
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        setErr(t("dashboard.account_info.github.error.bad_repo"));
        return;
      }
    }
    setBusy(true);
    try {
      if (trimmedToken) {
        await ipc.githubSetToken(trimmedToken);
      }
      if (trimmedRepo) {
        const [owner, name] = trimmedRepo.split("/");
        await ipc.githubSetFindingsRepo({ owner, name });
      }
      await onSaved();
    } catch (e) {
      setErr(formatError(e));
    } finally {
      setBusy(false);
    }
  }

  if (!open) return null;
  return (
    <Modal
      open
      onClose={onClose}
      title={t("dashboard.account_info.github.modal_title")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="primary"
            onClick={() => void submit()}
            disabled={busy}
            data-testid="github-configure-save"
          >
            {busy ? t("github.token.saving") : t("common.save")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 text-small text-saw-grey-800 dark:text-saw-beige">
        <p>{t("dashboard.account_info.github.modal_body")}</p>
        <label className="flex flex-col gap-1">
          <span>{t("github.token.label")}</span>
          <div className="relative">
            <input
              type={showToken ? "text" : "password"}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder={
                initial?.token.last4
                  ? `••••••••••••${initial.token.last4}`
                  : t("github.token.placeholder")
              }
              autoComplete="off"
              className="w-full rounded-card border border-saw-grey-200 dark:border-saw-grey-700 bg-saw-white dark:bg-saw-grey-dark px-3 py-1.5 pr-20 text-body text-saw-grey-900 dark:text-saw-beige font-mono"
              data-testid="github-configure-token"
            />
            <button
              type="button"
              onClick={() => setShowToken((v) => !v)}
              aria-pressed={showToken}
              className="absolute inset-y-0 right-0 flex items-center px-3 text-xs font-medium text-saw-grey-700 dark:text-saw-grey-300 hover:text-saw-grey-900 dark:hover:text-saw-beige focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-saw-orange rounded-r-card"
            >
              {showToken ? t("ai.key.hide") : t("ai.key.show")}
            </button>
          </div>
          <span className="text-xs text-saw-grey-500 dark:text-saw-grey-400">
            {t("github.token.hint")}
          </span>
        </label>
        <label className="flex flex-col gap-1">
          <span>{t("dashboard.account_info.github.repo_label")}</span>
          <input
            type="text"
            value={repo}
            onChange={(e) => setRepo(e.target.value)}
            placeholder="acme/cloud-infra"
            autoComplete="off"
            className="rounded-card border border-saw-grey-200 dark:border-saw-grey-700 bg-saw-white dark:bg-saw-grey-dark px-3 py-1.5 text-body text-saw-grey-900 dark:text-saw-beige font-mono"
            data-testid="github-configure-repo"
          />
        </label>
        {err ? (
          <p role="alert" className="text-small text-saw-red">
            {err}
          </p>
        ) : null}
      </div>
    </Modal>
  );
}

/** Compact status indicator for the recent-activity rows.
 *  Maps each ScanStatus to an existing Badge tone — no new
 *  semantic vocabulary. Could be promoted to a shared component
 *  later if other surfaces want the same mapping. */
function ScanStatusBadge({ status }: { status: ScanRecord["status"] }) {
  const t = useT();
  // In-progress (non-terminal) scans get a pulsing "Scanning…" pill so a
  // backgrounded scan reads as live the moment its row appears.
  if (!isTerminalScanStatus(status)) {
    return (
      <span
        className="inline-flex items-center gap-1.5 rounded-card bg-saw-grey-100 dark:bg-saw-grey-800 px-2 py-0.5 text-xs font-medium text-saw-grey-700 dark:text-saw-grey-300"
        data-testid="scan-status-running"
      >
        <span
          aria-hidden="true"
          className="h-1.5 w-1.5 rounded-full bg-saw-orange motion-safe:animate-pulse"
        />
        {t(`scanner.status.${status}`)}
      </span>
    );
  }
  const tone: "success" | "info" | "danger" | "neutral" = (() => {
    switch (status) {
      case "complete":
        return "success";
      case "complete_with_warnings":
        return "info";
      case "failed":
        return "danger";
      case "canceled":
        return "neutral";
      default:
        return "info";
    }
  })();
  return <Badge tone={tone}>{t(`scanner.status.${status}`)}</Badge>;
}

function formatTimestamp(iso: string): string {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

// `Severity` is imported only for its type — the SEVERITY_ORDER
// constant carries the value. Exported just to keep the type
// import line tidy; not used externally.
export type _SeverityForLint = Severity;
