// Findings — PR #51. Promotes findings from a Dashboard sub-tab to
// a first-class top-level route. The TopNav "Findings" button lands
// here directly (App.tsx route handler).
//
// Surface vs the legacy FindingsView.tsx (Dashboard sub-tab):
//   - Account auto-pick (active account, falling back to first
//     configured) with an inline selector so the user can switch
//     without leaving the page.
//   - Scan selector dropdown — defaults to the latest scan;
//     listed in date-desc order via `ipc.scannerListRecent`.
//   - Per-service collapsible <details> groups instead of the
//     split-pane flat list. Each finding row inside a group
//     carries a severity-colored left border (critical/high →
//     saw-red, medium → saw-gold, low/info → saw-grey-400,
//     resolved → saw-green per PR #51's new tailwind token).
//   - Click a finding to expand inline: renders the existing
//     FindingDetailPanel (re-used as-is) below the row — no
//     separate right pane. AI suggestion lives in that panel
//     and remains modal-flow for now (a focused follow-up PR
//     can flatten the AI hop if the user requests).
//   - Filters: severity / service / status / search query.
//     Search matches dashboard_name + rule_key + description
//     case-insensitively.
//
// What this PR DEFERS to follow-ups:
//   - Inline (non-modal) AI suggestion confirm flow.
//   - Remediation variant tabs (Terraform / AWS CLI /
//     CloudFormation). The data is in KB articles already.
//
// FindingsView.tsx (the legacy Dashboard sub-tab) is kept
// intact so any pre-existing UI surface that still routes to
// Dashboard.tsx with initialTab="findings" continues to work.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  Badge,
  Button,
  Drawer,
  EmptyState,
  FindingGitHubAction,
  FindingStatus,
  Logo,
  Select,
  SeverityBadge,
} from "@/components";
import { useScanModal } from "@/contexts/ScanModalContext";
import { useT } from "@/hooks/useT";
import { useIpcError } from "@/hooks/useIpcError";
import {
  findingTitle,
  ipc,
  maskAccountId,
  SEVERITY_ORDER,
  type Account,
  type Finding,
  type FindingStatus as FindingStatusValue,
  type IssueState,
  type ScanRecord,
  type Severity,
} from "@/lib/ipc";
// Re-uses the existing detail panel (KB articles, AI suggestion,
// GitHub ticket linking, resources, control mappings) verbatim so
// PR #51 doesn't fork that surface. It's defined inline in
// FindingsView.tsx today — exported there for this consumer.
import { FindingDetailPanel } from "@/routes/dashboard/FindingsView";

type Props = {
  /** PR #81 — Optional deep-link target from elsewhere in the app
   *  (currently: Home's Top Findings card). When set, the route
   *  pre-selects the account + scan, expands the row's service
   *  group, and opens the drawer for the finding. The `nonce` field
   *  changes on every navigation so re-targeting the same finding
   *  still triggers the effect. */
  initialTarget?: {
    accountId: string;
    scanId: string;
    findingId: string;
    service: string;
    nonce: number;
  } | null;
  /** Fired once the deep-link `initialTarget` has been applied (drawer
   *  opened for it). The parent clears its stored target so the
   *  one-shot doesn't re-fire — without this, navigating away from
   *  Findings and back re-mounts this route, the mount effect re-reads
   *  the still-set target, and the drawer the user had closed pops
   *  open again. */
  onTargetConsumed?: () => void;
};

type SevFilter = "any" | Severity;
type StatusFilter = "any" | FindingStatusValue;

/** Border color for the severity-coded finding-row left edge.
 *  Resolved findings win regardless of severity — they get the
 *  "well-configured" green border. Open findings get the
 *  severity-ranked colors per PR #51's spec. */
/** PR #101 — return the literal hex for the severity border so the
 *  rendered `<li>` can drive `style={{ borderLeftColor: … }}`
 *  directly. Earlier rev returned a Tailwind class
 *  (`border-l-saw-yellow` etc.) but JIT purging — and apparently
 *  some live build caches — were generating the bordered output
 *  for only the pre-existing colors (saw-red, saw-gold, saw-green),
 *  so low + informational rows came out with no visible border.
 *  Inline style sidesteps purging entirely. The hex values mirror
 *  the saw-* tokens in tailwind.config.ts. */
function severityBorderColor(sev: Severity, status: FindingStatusValue): string {
  if (status === "resolved") return "#22A06B"; // saw-green
  switch (sev) {
    case "critical":
    case "high":
      return "#E63946"; // saw-red
    case "medium":
      return "#F2B705"; // saw-gold (orange-amber)
    case "low":
      // PR #87 — Low used to share the grey-400 border with
      // informational. Yellow distinguishes it as its own
      // severity band instead of "secondary informational".
      return "#E2C200"; // saw-yellow
    case "informational":
      // PR #87 — Informational moves from grey to navy so it stops
      // collapsing visually into chrome-grey (the row separator,
      // version footer, etc. are all grey-400/500).
      return "#1F4E8A"; // saw-navy
  }
}

/** Worst-severity-first ordering for the per-service group
 *  header badges and for picking a service group's "open by
 *  default" gating (groups containing a critical/high finding
 *  open automatically; others default closed). */
function rankSeverity(s: Severity): number {
  return SEVERITY_ORDER.indexOf(s);
}

export default function Findings({ initialTarget, onTargetConsumed }: Props) {
  const t = useT();
  const formatError = useIpcError();
  // PR #67: empty-state "Scan now" CTA opens the global scan modal,
  // which already routes to Settings → Accounts when no accounts or
  // role are configured (PR #63).
  const scanModal = useScanModal();

  // Scan selection. Per the 2026-06 batch the Account filter is gone —
  // the Scan dropdown now spans ALL accounts and each entry names the
  // account it ran for. `accounts` is still loaded to label scans.
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [scans, setScans] = useState<ScanRecord[] | null>(null);
  const [scanId, setScanId] = useState<string | null>(null);

  // Findings + filter state.
  const [findings, setFindings] = useState<Finding[] | null>(null);
  // GitHub issue status per finding (cached open/closed), keyed by
  // finding_id — drives the status dot on each row. `githubConfigured`
  // tunes the grey "Open" tooltip (configure vs create-issue).
  const [ticketStates, setTicketStates] = useState<Map<string, IssueState>>(
    new Map(),
  );
  const [githubConfigured, setGithubConfigured] = useState(false);
  const [sev, setSev] = useState<SevFilter>("any");
  const [service, setService] = useState<string>("any");
  const [status, setStatus] = useState<StatusFilter>("any");
  const [query, setQuery] = useState("");
  // PR #80: clicking a finding row used to expand a detail panel
  // INLINE beneath the row (`expandedId`). Switched to a right-side
  // drawer so the user's per-service browse list stays intact while
  // they read the detail. State semantics changed: `selectedFinding`
  // is null when the drawer is closed, otherwise carries the row's
  // id (and we look up the service tag from `findings` so the drawer
  // header can name the parent context).
  const [selectedFindingId, setSelectedFindingId] = useState<string | null>(
    null,
  );
  // PR #81 — service name the deep-link target wants force-expanded.
  // ServiceGroup honors this in its `openByDefault` prop. Mirrors the
  // selectedFindingId nonce-style lifecycle: cleared the moment the
  // user navigates away (or toggles a different service open).
  const [targetService, setTargetService] = useState<string | null>(null);

  // PR #81 — `pendingTargetRef` holds the finding_id we're trying to
  // route to. The existing account/scan-change effects clear
  // `selectedFindingId` as part of resetting the page; this ref
  // carries the target across those clears so a third effect can
  // re-apply the selection once `findings` finishes loading.
  const pendingTargetRef = useRef<{
    findingId: string;
    nonce: number;
  } | null>(null);

  const [error, setError] = useState<string | null>(null);

  // PR #81 — apply the deep-link target on mount / re-target. Order:
  //   1. Stash the target finding id + nonce in the ref (carries
  //      across the account/scan-change clears that follow).
  //   2. Override `accountId`. Effect 2 fires, clears scans/scanId,
  //      then picks scans. Once scans land, the snap-effect below
  //      sets `scanId` to the target.
  //   3. Effect 3 fires on scanId change, fetches findings. Final
  //      re-apply effect notices the pending ref and opens the
  //      drawer.
  // The nonce in `initialTarget` is what makes the effect re-run for
  // a repeat-tap of the same finding.
  useEffect(() => {
    if (!initialTarget) return;
    pendingTargetRef.current = {
      findingId: initialTarget.findingId,
      nonce: initialTarget.nonce,
    };
    setTargetService(initialTarget.service);
    // Reset any filters so the row isn't hidden by a stale severity /
    // service filter the user left set.
    setSev("any");
    setService("any");
    setStatus("any");
    setQuery("");
  }, [initialTarget]);

  // PR #81 — once the scans-for-account list lands, snap to the
  // target scan if it's in the list. Falls back to whatever the
  // pickup effect chose (latest terminal) if the target scan is
  // already pruned from history.
  useEffect(() => {
    if (!initialTarget) return;
    if (!scans) return;
    if (scans.some((s) => s.scan_id === initialTarget.scanId)) {
      setScanId(initialTarget.scanId);
    }
  }, [scans, initialTarget]);

  // PR #81 — once findings load, open the drawer for the pending
  // target. Runs after the account/scan-change clears in effects 2
  // and 3 because it depends on `findings`.
  useEffect(() => {
    const pending = pendingTargetRef.current;
    if (!pending) return;
    if (!findings) return;
    if (findings.some((f) => f.finding_id === pending.findingId)) {
      setSelectedFindingId(pending.findingId);
      pendingTargetRef.current = null;
      // Tell the parent the deep-link target is spent so it clears its
      // stored target — otherwise a later remount of this route would
      // re-open the drawer the user has since closed.
      onTargetConsumed?.();
    }
  }, [findings, onTargetConsumed]);

  // 1. Bootstrap: load the account list (used to label scans).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const list = await ipc.accountsList();
        if (!cancelled) setAccounts(list);
      } catch (err) {
        if (!cancelled) setError(formatError(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [formatError]);

  // 2. Once accounts load, fetch recent scans across ALL of them,
  //    merge newest-first, and auto-pick the latest terminal scan with
  //    output. The Account filter is gone — the Scan dropdown spans
  //    accounts and names each one.
  useEffect(() => {
    if (!accounts) return;
    if (accounts.length === 0) {
      setScans([]);
      setScanId(null);
      return;
    }
    let cancelled = false;
    setScans(null);
    setScanId(null);
    setFindings(null);
    setSelectedFindingId(null);
    (async () => {
      try {
        const perAccount = await Promise.all(
          accounts.map((a) => ipc.scannerListRecent(a.aws_account_id, 20)),
        );
        if (cancelled) return;
        const merged = perAccount.flat().sort((a, b) => {
          return (
            new Date(b.started_at).getTime() -
            new Date(a.started_at).getTime()
          );
        });
        setScans(merged);
        const latest = merged.find(
          (s) =>
            (s.status === "complete" ||
              s.status === "complete_with_warnings") &&
            s.raw_output_path !== null,
        );
        setScanId(latest?.scan_id ?? merged[0]?.scan_id ?? null);
      } catch (err) {
        if (!cancelled) setError(formatError(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [accounts, formatError]);

  // 3. When scan changes, fetch its findings.
  useEffect(() => {
    if (!scanId) {
      setFindings([]);
      return;
    }
    let cancelled = false;
    setFindings(null);
    setSelectedFindingId(null);
    (async () => {
      try {
        const list = await ipc.findingsList(scanId);
        if (!cancelled) setFindings(list);
      } catch (err) {
        if (!cancelled) {
          setError(formatError(err));
          setFindings([]);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [scanId, formatError]);

  // Load the GitHub issue status for the loaded findings' account in one
  // batch (the scan belongs to a single account). Refreshed whenever the
  // findings set changes.
  useEffect(() => {
    if (!findings || findings.length === 0) {
      setTicketStates(new Map());
      return;
    }
    const account = findings[0].aws_account_id;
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
        // Non-fatal — the dots just fall back to grey "Open".
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [findings]);

  // Apply a known issue state for one finding to the row-pill map.
  // Called when the drawer learns the linked issue's state (on open via
  // the live GitHub sync, or after the user flips Open/Closed) so the
  // list row reflects the change immediately rather than after a reload.
  const handleTicketState = useCallback(
    (id: string, state: IssueState | null) => {
      setTicketStates((prev) => {
        const next = new Map(prev);
        if (state === null) next.delete(id);
        else next.set(id, state);
        return next;
      });
    },
    [],
  );

  // --- Derived state -----------------------------------------------------

  const filtered = useMemo(() => {
    if (!findings) return [] as Finding[];
    const q = query.trim().toLowerCase();
    return findings.filter((f) => {
      if (sev !== "any" && f.severity !== sev) return false;
      if (status !== "any" && f.status !== status) return false;
      if (service !== "any" && f.service !== service) return false;
      if (q) {
        const hay = `${f.dashboard_name ?? ""} ${f.rule_key} ${f.description}`
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [findings, sev, service, status, query]);

  /** Group filtered findings by service, sorted alphabetically.
   *  Each group carries its worst severity (used to render the
   *  group header badge + decide default-open state). */
  const grouped = useMemo(() => {
    type Group = {
      service: string;
      worst: Severity;
      openByDefault: boolean;
      items: Finding[];
    };
    const map = new Map<string, Group>();
    filtered.forEach((f) => {
      const key = f.service || "other";
      const existing = map.get(key);
      if (!existing) {
        map.set(key, {
          service: key,
          worst: f.severity,
          openByDefault:
            f.severity === "critical" || f.severity === "high",
          items: [f],
        });
      } else {
        existing.items.push(f);
        if (rankSeverity(f.severity) < rankSeverity(existing.worst)) {
          existing.worst = f.severity;
        }
        if (f.severity === "critical" || f.severity === "high") {
          existing.openByDefault = true;
        }
      }
    });
    return Array.from(map.values()).sort((a, b) => {
      // Worst-severity groups first; within same severity, alpha by service.
      const sevDiff = rankSeverity(a.worst) - rankSeverity(b.worst);
      return sevDiff !== 0 ? sevDiff : a.service.localeCompare(b.service);
    });
  }, [filtered]);

  const serviceOptions = useMemo(() => {
    const set = new Set<string>();
    (findings ?? []).forEach((f) => set.add(f.service || "other"));
    const list = Array.from(set).sort((a, b) => a.localeCompare(b));
    return [
      { value: "any", label: t("dashboard.findings.filter.all") },
      ...list.map((s) => ({ value: s, label: s })),
    ];
  }, [findings, t]);

  const sevOptions: { value: SevFilter; label: string }[] = [
    { value: "any", label: t("dashboard.findings.filter.all") },
    { value: "critical", label: t("dashboard.severity.critical") },
    { value: "high", label: t("dashboard.severity.high") },
    { value: "medium", label: t("dashboard.severity.medium") },
    { value: "low", label: t("dashboard.severity.low") },
    {
      value: "informational",
      label: t("dashboard.severity.informational"),
    },
  ];

  const statusOptions: { value: StatusFilter; label: string }[] = [
    { value: "any", label: t("dashboard.findings.filter.all") },
    { value: "open", label: t("dashboard.status.open") },
    { value: "resolved", label: t("dashboard.status.resolved") },
  ];

  // Scan options span every account; each entry leads with the account
  // name + masked id (last 4 of the account number), then the scan
  // time, then its completion status.
  const accountById = useMemo(() => {
    const m = new Map<string, Account>();
    (accounts ?? []).forEach((a) => m.set(a.aws_account_id, a));
    return m;
  }, [accounts]);

  const scanOptions = (scans ?? []).map((s) => {
    const acct = accountById.get(s.aws_account_id);
    const name = acct?.label ?? maskAccountId(s.aws_account_id);
    return {
      value: s.scan_id,
      label: `${name} (${maskAccountId(s.aws_account_id)}) · ${formatScanTimestamp(
        s.started_at,
      )} · ${t(`scanner.status.${s.status}`)}`,
    };
  });

  // --- Render ------------------------------------------------------------

  return (
    <main className="min-h-full bg-saw-grey-50 dark:bg-saw-black text-saw-grey-900 dark:text-saw-beige">
      {/* PR #75: sticky-top page header so the title bar stays
          visible while body content scrolls underneath. z-20 sits
          below the floating TopNav chip (z-30). */}
      <header
        style={{ top: "var(--cloudsaw-banner-h)" }}
        className="sticky z-20 border-b border-saw-grey-200 dark:border-saw-grey-700 bg-saw-white dark:bg-saw-grey-dark px-8 py-5"
      >
        {/* PR #66: BackBreadcrumb removed — TopNav already exposes
            Dashboard/Findings/Settings buttons, so the per-page back
            arrow was redundant. */}
        <div className="flex items-center gap-3">
          <Logo size="sm" />
          <div className="flex flex-col">
            <h1 className="text-h2 font-semibold tracking-tight">
              {t("findings.page.title")}
            </h1>
            <p className="text-small text-saw-grey-500 dark:text-saw-grey-400">
              {t("findings.page.subtitle")}
            </p>
          </div>
        </div>
      </header>

      <section className="mx-auto max-w-7xl px-8 py-8">
        {(() => {
          // PR #67: Findings empty-state restructure.
          // PR #86: split the "no findings on this scan" case out of
          // the universe-empty bucket. Picking a failed scan used to
          // collapse the whole page to the universe-empty card, which
          // hid the scan picker the user needed to switch to another
          // scan. Now only no-accounts / no-scans-anywhere fall into
          // the universe-empty card; "this scan has zero findings"
          // renders inside the list area with the pickers + filters
          // still visible.
          //
          // While the initial loads are in flight (accounts === null,
          // or scans still null after accounts arrived) the page
          // renders silently — only the actual findings-fetch step
          // shows a "Loading…" inline indicator.
          const isInitialLoading =
            accounts === null || (accounts.length > 0 && scans === null);
          const universeEmpty =
            !isInitialLoading &&
            (accounts!.length === 0 ||
              (scans !== null && scans.length === 0));

          if (isInitialLoading) {
            // Silent — only show a message when we're truly waiting
            // on findings, not on the initial accounts/scans round-
            // trip.
            return null;
          }

          if (universeEmpty) {
            return (
              <EmptyState
                title={t("findings.empty.run_scan.title")}
                body={t("findings.empty.run_scan.body")}
                action={
                  <Button
                    variant="primary"
                    onClick={() => scanModal.open()}
                    data-testid="findings-empty-scan-cta"
                  >
                    {t("scanner.scan.cta")}
                  </Button>
                }
              />
            );
          }

          return (
            <>
              {/* Search (top-left-most field) + Scan picker. The Scan
                  dropdown now spans all accounts and names each one, so
                  the separate Account filter was removed. */}
              <div className="grid gap-3 lg:grid-cols-2">
                <label className="flex flex-col gap-1 text-small text-saw-grey-700 dark:text-saw-grey-300">
                  <span>{t("findings.filter.search")}</span>
                  <input
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={t("findings.filter.search_placeholder")}
                    className="rounded-card border border-saw-grey-200 dark:border-saw-grey-700 bg-saw-white dark:bg-saw-grey-dark px-3 py-1.5 text-body text-saw-grey-900 dark:text-saw-beige"
                    data-testid="findings-filter-search"
                  />
                </label>
                <Select<string>
                  label={t("findings.scan_label")}
                  value={scanId ?? ""}
                  options={scanOptions}
                  onChange={(v) => setScanId(v || null)}
                  data-testid="findings-scan-select"
                />
              </div>

              {/* Severity / service / status filters. */}
              <div className="mt-4 grid gap-3 lg:grid-cols-3">
                <Select<SevFilter>
                  label={t("dashboard.findings.filter.severity")}
                  value={sev}
                  options={sevOptions}
                  onChange={setSev}
                  data-testid="findings-filter-sev"
                />
                <Select<string>
                  label={t("dashboard.findings.filter.service")}
                  value={service}
                  options={serviceOptions}
                  onChange={setService}
                  data-testid="findings-filter-service"
                />
                <Select<StatusFilter>
                  label={t("dashboard.findings.filter.status")}
                  value={status}
                  options={statusOptions}
                  onChange={setStatus}
                  data-testid="findings-filter-status"
                />
              </div>

              {error ? (
                <p
                  role="alert"
                  className="mt-4 rounded-card border border-saw-red/40 bg-saw-red/5 px-4 py-3 text-body text-saw-grey-900 dark:text-saw-beige"
                  data-testid="findings-error"
                >
                  {error}
                </p>
              ) : null}

              {/* Per-service collapsible groups. PR #86 — when the
                  selected scan returned zero findings (failed run, or
                  a healthy environment) render a contained "no
                  findings available for this scan" box inside the
                  list area instead of replacing the whole page. The
                  scan picker above stays interactive so the user can
                  switch to another scan without losing context.
                  When the filter set narrows away every finding from
                  a scan that DID produce findings, show the existing
                  "matches your filters" empty state. */}
              <div className="mt-6 flex flex-col gap-3" data-testid="findings-groups">
                {findings === null ? (
                  <p className="text-body text-saw-grey-600">
                    {t("common.loading")}
                  </p>
                ) : findings.length === 0 ? (
                  <div
                    className="rounded-card border border-dashed border-saw-grey-300 dark:border-saw-grey-700 bg-saw-white dark:bg-saw-grey-dark px-6 py-8 text-center"
                    data-testid="findings-scan-empty"
                  >
                    <p className="text-body font-medium text-saw-grey-900 dark:text-saw-beige">
                      {t("findings.empty.scan_no_findings.title")}
                    </p>
                    <p className="mt-1 text-small text-saw-grey-600 dark:text-saw-grey-400">
                      {t("findings.empty.scan_no_findings.body")}
                    </p>
                  </div>
                ) : grouped.length === 0 ? (
                  <EmptyState
                    title={t("findings.empty.no_findings.title")}
                    body={t("findings.empty.no_findings.body")}
                  />
                ) : (
                  grouped.map((g) => (
                    <ServiceGroup
                      key={g.service}
                      service={g.service}
                      worst={g.worst}
                      items={g.items}
                      openByDefault={
                        g.openByDefault || g.service === targetService
                      }
                      selectedFindingId={selectedFindingId}
                      onSelectFinding={setSelectedFindingId}
                      ticketStates={ticketStates}
                      githubConfigured={githubConfigured}
                    />
                  ))
                )}
              </div>
            </>
          );
        })()}
      </section>

      {/* PR #80 — right-side drawer carries the detail panel for the
          finding the user clicked. The drawer mounts once at the
          route root so navigation back to it (via the service-group
          tab list) re-uses the same instance and doesn't re-fire
          the IPC fetches in `FindingDetailPanel`. */}
      <FindingDrawer
        findingId={selectedFindingId}
        findings={findings ?? []}
        onClose={() => setSelectedFindingId(null)}
        onTicketStateChange={handleTicketState}
      />
    </main>
  );
}

// --- Subcomponents -----------------------------------------------------

// PR #80 — severity tabs inside an expanded service group. The
// previous layout dumped every finding for the service into a flat
// `<ul>` ordered by severity. With a hundred findings per service
// (common on AWS) the user had to scroll past every critical to
// reach a high. Tabs let them jump straight to the band they care
// about; the default is the worst band present, so a service whose
// top severity is high doesn't render a useless Critical tab.
const TAB_SEVERITIES: Severity[] = [
  "critical",
  "high",
  "medium",
  "low",
  "informational",
];

function ServiceGroup({
  service,
  worst,
  items,
  openByDefault,
  selectedFindingId,
  onSelectFinding,
  ticketStates,
  githubConfigured,
}: {
  service: string;
  worst: Severity;
  items: Finding[];
  openByDefault: boolean;
  selectedFindingId: string | null;
  onSelectFinding: (id: string) => void;
  ticketStates: Map<string, IssueState>;
  githubConfigured: boolean;
}) {
  const t = useT();

  // Bucket items by severity once per render — the tab strip and
  // the row list both read from this.
  const buckets = useMemo(() => {
    const out: Record<Severity, Finding[]> = {
      critical: [],
      high: [],
      medium: [],
      low: [],
      informational: [],
    };
    for (const f of items) out[f.severity].push(f);
    return out;
  }, [items]);

  // Only render tabs for severities that actually have findings in
  // this service. The first non-empty bucket (in severity order) is
  // the default — that's also `worst` by construction, but
  // computing locally keeps the component self-contained.
  const presentTabs = TAB_SEVERITIES.filter((s) => buckets[s].length > 0);
  const [active, setActive] = useState<Severity>(worst);

  // If the active tab no longer has items (e.g. an external filter
  // narrowed the set), snap to the worst remaining tab. Re-runs
  // whenever the bucket shape changes.
  useEffect(() => {
    if (presentTabs.length === 0) return;
    if (!presentTabs.includes(active)) {
      setActive(presentTabs[0]);
    }
  }, [presentTabs, active]);

  return (
    <details
      open={openByDefault}
      className="rounded-card border border-saw-grey-200 dark:border-saw-grey-700 bg-saw-white dark:bg-saw-grey-dark overflow-hidden"
      data-testid="findings-service-group"
    >
      <summary className="flex cursor-pointer items-center gap-3 px-4 py-3 hover:bg-saw-grey-50 dark:hover:bg-saw-grey-800">
        <span className="text-h3 font-semibold text-saw-grey-900 dark:text-saw-beige">
          {service}
        </span>
        <Badge tone="neutral">
          {t("findings.group.count").replace("{count}", String(items.length))}
        </Badge>
        <SeverityBadge severity={worst} />
      </summary>

      {/* Severity tab strip. Each tab is labeled with its severity
          word + count. Only present-tabs render so the strip never
          shows an empty Critical chip for a service whose worst is
          high. */}
      <div
        role="tablist"
        aria-label={t("findings.group.severity_tabs_aria")}
        data-testid="findings-severity-tabs"
        className="flex flex-wrap gap-1 border-b border-saw-grey-100 dark:border-saw-grey-800 bg-saw-grey-50 dark:bg-saw-black px-3 py-2"
      >
        {presentTabs.map((s) => {
          const isActive = s === active;
          return (
            <button
              key={s}
              type="button"
              role="tab"
              aria-selected={isActive}
              onClick={() => setActive(s)}
              data-testid={`findings-severity-tab-${s}`}
              className={[
                "inline-flex items-center gap-2 rounded-full px-3 py-1 text-small font-medium transition-colors",
                isActive
                  ? "bg-saw-white dark:bg-saw-grey-dark text-saw-grey-900 dark:text-saw-beige shadow-sm ring-1 ring-saw-grey-200 dark:ring-saw-grey-700"
                  : "text-saw-grey-600 dark:text-saw-grey-300 hover:bg-saw-white/60 dark:hover:bg-saw-grey-800",
                "focus:outline-none focus-visible:ring-2 focus-visible:ring-saw-orange",
              ].join(" ")}
            >
              <SeverityBadge severity={s} iconOnly />
              <span>{t(`dashboard.severity.${s}`)}</span>
              <span className="text-xs text-saw-grey-500 dark:text-saw-grey-400">
                {buckets[s].length}
              </span>
            </button>
          );
        })}
      </div>

      <ul
        role="tabpanel"
        aria-labelledby={`findings-severity-tab-${active}`}
        className="divide-y divide-saw-grey-100 dark:divide-saw-grey-800"
      >
        {buckets[active].map((f) => (
          <FindingRow
            key={f.finding_id}
            finding={f}
            selected={f.finding_id === selectedFindingId}
            onSelect={() => onSelectFinding(f.finding_id)}
            issueState={ticketStates.get(f.finding_id) ?? null}
            githubConfigured={githubConfigured}
          />
        ))}
      </ul>
    </details>
  );
}

function FindingRow({
  finding,
  selected,
  onSelect,
  issueState,
  githubConfigured,
}: {
  finding: Finding;
  selected: boolean;
  onSelect: () => void;
  issueState: IssueState | null;
  githubConfigured: boolean;
}) {
  const t = useT();
  // PR #88 — The severity-coded left border used to paint on every
  // row. The user found that visually noisy and asked that it only
  // appear on the currently-selected (drawer-open) row. Unselected
  // rows still get a flat 4px left spacer (transparent border) so
  // clicking between selections doesn't shift row content
  // horizontally as the border appears and disappears.
  //
  // PR #101 — Switched from Tailwind class (`border-l-saw-yellow`,
  // `border-l-saw-navy`) to inline `style` color because some live
  // builds only ever generated CSS for the pre-#87 colors (red,
  // gold, green), leaving low + informational rows with a
  // class-but-no-CSS state. The user observed this as "the border
  // only shows on the topmost row" because the topmost row in a
  // mixed list is usually high (saw-red, which DID have CSS), while
  // low/informational rows further down silently no-op'd. Inline
  // hex bypasses the purge cycle entirely.
  const borderColor = selected
    ? severityBorderColor(finding.severity, finding.status)
    : "transparent";
  // PR #85 — When the drawer is open for this row, paint it with
  // the same surface the row uses on hover so the user can see at a
  // glance which finding the drawer is showing. The non-modal
  // drawer pattern means the list stays clickable behind the
  // drawer, so without this it's easy to lose track of which row
  // sourced the panel content.
  const rowBg = selected
    ? "bg-saw-grey-50 dark:bg-saw-grey-800"
    : "bg-saw-white dark:bg-saw-grey-dark";
  return (
    <li
      className={`border-l-4 ${rowBg}`}
      style={{ borderLeftColor: borderColor }}
      data-testid="finding-row"
      aria-selected={selected}
    >
      <button
        type="button"
        onClick={onSelect}
        className="flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-saw-grey-50 dark:hover:bg-saw-grey-800"
      >
        <SeverityBadge severity={finding.severity} />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="text-small font-medium text-saw-grey-900 dark:text-saw-beige truncate">
            {findingTitle(finding)}
          </span>
          <span className="text-xs text-saw-grey-500 dark:text-saw-grey-400">
            {finding.flagged_items}/{finding.checked_items}{" "}
            {t("findings.row.affected_label")}
          </span>
        </div>
        <FindingStatus state={issueState} configured={githubConfigured} />
      </button>
    </li>
  );
}

/** PR #80 — drawer host. Pulls the selected finding's name +
 *  service out of `findings` so the header can name the parent
 *  context; the actual content is the shared `FindingDetailPanel`
 *  that the legacy inline-expand layout used. */
function FindingDrawer({
  findingId,
  findings,
  onClose,
  onTicketStateChange,
}: {
  findingId: string | null;
  findings: Finding[];
  onClose: () => void;
  onTicketStateChange: (id: string, state: IssueState | null) => void;
}) {
  const t = useT();
  const selected = findingId
    ? findings.find((f) => f.finding_id === findingId)
    : null;
  return (
    <Drawer
      open={!!findingId}
      onClose={onClose}
      title={selected ? findingTitle(selected) : t("findings.drawer.empty_title")}
      subtitle={selected?.service}
      size="lg"
      data-testid="findings-drawer"
      headerAction={
        findingId ? (
          <FindingGitHubAction
            findingId={findingId}
            onTicketStateChange={(state) =>
              onTicketStateChange(findingId, state)
            }
          />
        ) : null
      }
    >
      {findingId ? <FindingDetailPanel findingId={findingId} /> : null}
    </Drawer>
  );
}

function formatScanTimestamp(iso: string): string {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}
