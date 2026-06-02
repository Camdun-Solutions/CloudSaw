// App-wide ScanModal opener — any component can pop the scanner modal
// without having to thread an `account` + `setScanTarget` state pair
// through props.
//
// Usage:
//
//   import { useScanModal } from "@/contexts/ScanModalContext";
//   const { open } = useScanModal();
//   // No account → user picks one inside the modal:
//   open();
//   // Pre-bound account (existing Accounts.tsx pattern):
//   open(account);
//
// Wired into App.tsx so the modal mounts at the root and survives
// route changes. Existing direct uses of <ScanProgressModal>
// (Accounts.tsx) are NOT affected — those continue to render the
// modal locally with their own onScanFinished callback. The global
// instance fires `scanModalRefreshBus` on completion so any view
// that wants to react can subscribe via a simple event listener.
// PR #48 (Dashboard) + PR #49 (Onboarding) will lean on this.

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import ScanProgressModal from "@/routes/ScanProgress";
import type { Account, ScanRecord } from "@/lib/ipc";
import {
  finalizeScan,
  watchScanInBackground,
} from "@/lib/backgroundScanWatch";

type OpenOpts = {
  /** Optional. If provided, the modal skips its account picker and
   *  jumps straight to detection for this account. */
  account?: Account;
  /** Optional. Called once when the scan reaches a terminal state.
   *  The provider always also dispatches the global `scan-finished`
   *  DOM event so views that aren't the caller can refresh. */
  onScanFinished?: () => Promise<void> | void;
};

type ScanModalContextValue = {
  /** Open the scan modal. Either pre-bound (legacy) or pickless. */
  open: (opts?: OpenOpts) => void;
  /** Close programmatically. The modal also closes on Escape /
   *  backdrop click via the underlying Modal component. */
  close: () => void;
  /** Whether the modal is currently mounted + visible. */
  isOpen: boolean;
};

const ScanModalContext = createContext<ScanModalContextValue | null>(null);

/** Hook for consumers to open/close the global scan modal. */
export function useScanModal(): ScanModalContextValue {
  const ctx = useContext(ScanModalContext);
  if (!ctx) {
    throw new Error(
      "useScanModal must be used inside <ScanModalProvider>",
    );
  }
  return ctx;
}

/** Global event name dispatched on document when a scan reaches a
 *  terminal state. Components that want to refresh on any scan
 *  completion (Dashboard scan history, Findings list) listen via:
 *    useEffect(() => {
 *      const handler = () => reload();
 *      document.addEventListener(SCAN_FINISHED_EVENT, handler);
 *      return () => document.removeEventListener(SCAN_FINISHED_EVENT, handler);
 *    }, []);
 *
 *  The constant + its deduped dispatch (`finalizeScan`) now live in
 *  `@/lib/backgroundScanWatch` so they work without the React context —
 *  the background watcher (post-"Continue in background") fires the same
 *  event. Re-exported here so existing import sites keep working. */
export {
  SCAN_FINISHED_EVENT,
  SCAN_STARTED_EVENT,
  type ScanFinishedDetail,
} from "@/lib/backgroundScanWatch";

type ProviderState = {
  open: boolean;
  prebound: Account | null;
  onScanFinished: (() => Promise<void> | void) | undefined;
};

export function ScanModalProvider({
  children,
  onGoToAccounts,
}: {
  children: ReactNode;
  /** Optional. When provided, the scan modal's AccountPicker shows
   *  "Go to Settings → Accounts" / "Set up scanner role" CTAs in its
   *  no-accounts and role-not-provisioned states (PR #63). Omit it
   *  to disable the affordance — the onboarding provider does this
   *  because the wizard's own UI handles those flows. */
  onGoToAccounts?: () => void;
}) {
  const [state, setState] = useState<ProviderState>({
    open: false,
    prebound: null,
    onScanFinished: undefined,
  });

  const open = useCallback((opts?: OpenOpts) => {
    setState({
      open: true,
      prebound: opts?.account ?? null,
      onScanFinished: opts?.onScanFinished,
    });
  }, []);

  const close = useCallback(() => {
    setState({ open: false, prebound: null, onScanFinished: undefined });
  }, []);

  const onScanFinished = useCallback(
    async (record: ScanRecord) => {
      // Caller-specific hook first (if any) so its data refresh
      // resolves before the global broadcast lands. `finalizeScan`
      // dispatches SCAN_FINISHED_EVENT (carrying the terminal status)
      // exactly once per scan — deduped against the background watcher.
      if (state.onScanFinished) {
        await state.onScanFinished();
      }
      finalizeScan(record);
    },
    [state.onScanFinished],
  );

  const value = useMemo(
    () => ({ open, close, isOpen: state.open }),
    [open, close, state.open],
  );

  return (
    <ScanModalContext.Provider value={value}>
      {children}
      {state.open ? (
        <ScanProgressModal
          account={state.prebound}
          onClose={close}
          onScanFinished={onScanFinished}
          // "Continue in background" hands the running scan to the
          // process-lifetime watcher so its completion is still detected
          // (notification + dashboard refresh) after this modal unmounts.
          onRunInBackground={watchScanInBackground}
          onGoToAccounts={
            onGoToAccounts
              ? () => {
                  close();
                  onGoToAccounts();
                }
              : undefined
          }
        />
      ) : null}
    </ScanModalContext.Provider>
  );
}
