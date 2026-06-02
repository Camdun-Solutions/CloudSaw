// Background scan watcher — keeps a scan tracked to its terminal state
// AFTER the ScanProgress modal closes ("Continue in background").
//
// The modal runs its own 1s poll loop, but that loop is torn down when
// the modal unmounts (the effect cleanup calls stopPolling). So before
// this module, backgrounding a scan meant nothing ever detected its
// completion: no dashboard refresh and — the reported bug — no desktop
// notification, success or failure. The scan itself keeps running in the
// Rust orchestrator; only the frontend stopped watching.
//
// This module owns a process-lifetime poll loop per backgrounded
// scan_id and, on terminal, routes through `finalizeScan()` — the
// single, deduped dispatch point for the global SCAN_FINISHED_EVENT.
// Both the foreground modal and this watcher call `finalizeScan`, so the
// event fires exactly once per scan regardless of which path observes
// the terminal state first.

import {
  ipc,
  isTerminalScanStatus,
  type ScanRecord,
  type ScanStatus,
} from "@/lib/ipc";

/** Global event dispatched on `document` when a scan reaches a terminal
 *  state. Defined here (rather than in ScanModalContext) so this module
 *  has no dependency on React context; ScanModalContext re-exports it so
 *  existing `import { SCAN_FINISHED_EVENT } from "@/contexts/ScanModalContext"`
 *  call sites keep working. */
export const SCAN_FINISHED_EVENT = "cloudsaw:scan-finished";

/** Dispatched the moment a scan is handed to the background watcher
 *  (the user clicked "Continue in background"). Surfaces that list
 *  scans — the Dashboard scan history — listen for this so the running
 *  scan row appears immediately instead of only after it finishes. */
export const SCAN_STARTED_EVENT = "cloudsaw:scan-started";

/** Detail payload carried by SCAN_FINISHED_EVENT. `status` lets listeners
 *  (e.g. the desktop-notification handler in App.tsx) tailor their
 *  response to success vs failure. Optional on read because legacy
 *  dispatchers may omit it. */
export type ScanFinishedDetail = { status: ScanStatus };

const BACKGROUND_POLL_INTERVAL_MS = 2000;

// scan_ids currently being polled in the background.
const watching = new Set<string>();
// scan_ids already finalized — guards against the foreground modal AND
// the background watcher both firing for the same scan during a handoff.
const finalized = new Set<string>();

/** Single, deduped dispatch point for scan completion. Fires the global
 *  SCAN_FINISHED_EVENT carrying the terminal status. Safe to call from
 *  both the foreground modal and the background watcher — only the first
 *  call per scan_id dispatches. */
export function finalizeScan(record: ScanRecord): void {
  if (finalized.has(record.scan_id)) return;
  finalized.add(record.scan_id);
  watching.delete(record.scan_id);
  document.dispatchEvent(
    new CustomEvent<ScanFinishedDetail>(SCAN_FINISHED_EVENT, {
      detail: { status: record.status },
    }),
  );
}

/** Begin polling `scanId` to its terminal state in the background, after
 *  the user clicks "Continue in background". Idempotent: a scan that's
 *  already being watched or already finalized is ignored. */
export function watchScanInBackground(scanId: string): void {
  if (watching.has(scanId) || finalized.has(scanId)) return;
  watching.add(scanId);

  // Tell scan-history surfaces to refresh NOW so the still-running scan
  // shows up immediately rather than after it completes.
  document.dispatchEvent(new CustomEvent(SCAN_STARTED_EVENT));

  const poll = async () => {
    // Another path may have finalized this scan in the meantime.
    if (!watching.has(scanId)) return;
    try {
      const record = await ipc.scannerScanStatus(scanId);
      if (isTerminalScanStatus(record.status)) {
        finalizeScan(record);
        return;
      }
    } catch {
      // Transient poll failure (e.g. SQLite busy). The scan is still
      // running in the backend — keep trying rather than giving up.
    }
    if (watching.has(scanId)) {
      window.setTimeout(() => void poll(), BACKGROUND_POLL_INTERVAL_MS);
    }
  };

  window.setTimeout(() => void poll(), BACKGROUND_POLL_INTERVAL_MS);
}
