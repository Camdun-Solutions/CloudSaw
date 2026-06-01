// PR #85 — App-wide toast notifications.
//
// Usage:
//
//   import { useToast } from "@/contexts/ToastContext";
//   const toast = useToast();
//   toast.success("Settings saved!");
//
// Toasts stack at the top-right of the viewport, auto-dismiss after
// ~5s, and carry an X button so the user can close them sooner. The
// success variant uses the saw-green palette with a darker green
// border per the 2026-05-30 spec. Multiple concurrent toasts stack
// vertically; the oldest renders highest.
//
// Why not a third-party lib: the toast model is small (one component
// + one hook + one provider) and the existing app patterns prefer
// hand-rolled primitives over dependencies for surface-level UI.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

type ToastVariant = "success" | "error" | "info";

type Toast = {
  id: number;
  variant: ToastVariant;
  message: string;
};

type ToastContextValue = {
  success: (message: string) => void;
  error: (message: string) => void;
  info: (message: string) => void;
  dismiss: (id: number) => void;
};

const ToastContext = createContext<ToastContextValue | null>(null);

/** Hook for any component to push a toast. */
export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error(
      "useToast() called outside <ToastProvider>. Wrap the app root.",
    );
  }
  return ctx;
}

/** Provider — mount once at the app root (App.tsx). Renders the
 *  stacked toast container as a fixed overlay so toasts float above
 *  every page surface. Auto-dismiss is ~5 seconds; each toast
 *  carries its own X to dismiss sooner. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(1);
  const timers = useRef<Map<number, number>>(new Map());

  const dismiss = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
    const handle = timers.current.get(id);
    if (handle !== undefined) {
      window.clearTimeout(handle);
      timers.current.delete(id);
    }
  }, []);

  const push = useCallback(
    (variant: ToastVariant, message: string) => {
      const id = nextId.current++;
      setToasts((prev) => [...prev, { id, variant, message }]);
      const handle = window.setTimeout(() => {
        dismiss(id);
      }, 5000);
      timers.current.set(id, handle);
    },
    [dismiss],
  );

  // Cleanup on unmount — clear every pending timer so React doesn't
  // try to setState after the provider is gone.
  useEffect(() => {
    const handles = timers.current;
    return () => {
      handles.forEach((h) => window.clearTimeout(h));
      handles.clear();
    };
  }, []);

  const value = useMemo<ToastContextValue>(
    () => ({
      success: (m) => push("success", m),
      error: (m) => push("error", m),
      info: (m) => push("info", m),
      dismiss,
    }),
    [push, dismiss],
  );

  return (
    <ToastContext.Provider value={value}>
      {children}
      {/* Toast container. Fixed top-right; z-50 above modals'
          z-40 backdrop so save-followed-by-modal-close still
          surfaces. `aria-live=polite` so screen readers announce
          new toasts without interrupting. */}
      <div
        className="pointer-events-none fixed inset-x-0 top-4 z-50 flex flex-col items-center gap-2 px-4"
        aria-live="polite"
        aria-atomic="false"
        data-testid="toast-container"
      >
        {toasts.map((t) => (
          <ToastItem key={t.id} toast={t} onDismiss={() => dismiss(t.id)} />
        ))}
      </div>
    </ToastContext.Provider>
  );
}

function ToastItem({
  toast,
  onDismiss,
}: {
  toast: Toast;
  onDismiss: () => void;
}) {
  // Per-variant color palette. The success variant per the 2026-05-30
  // spec is "green toast box at the top of the window that has a
  // darker green border and an X on the far-right".
  //
  // The fill MUST be fully opaque: an alpha tint (`bg-saw-green/15`)
  // let page content show THROUGH the toast, which the spec calls out
  // as a bug. We keep the green/red identity via a solid tinted
  // surface (light + dark) plus the darker `border-saw-*` accent.
  // Border alpha is fine — only the fill caused the bleed-through.
  const variantClass =
    toast.variant === "success"
      ? "border-saw-green/60 bg-[#E6F4EC] dark:bg-[#13251C] text-saw-grey-900 dark:text-saw-beige"
      : toast.variant === "error"
        ? "border-saw-red/60 bg-[#FCEBEC] dark:bg-[#2A1416] text-saw-grey-900 dark:text-saw-beige"
        : "border-saw-grey-400 bg-saw-grey-100 dark:bg-saw-grey-800 text-saw-grey-900 dark:text-saw-beige";

  return (
    <div
      role="status"
      className={[
        "pointer-events-auto flex w-full max-w-md items-start gap-3",
        "rounded-card border-2 px-4 py-3 shadow-md",
        "motion-safe:animate-[fadein_0.15s_ease-out]",
        variantClass,
      ].join(" ")}
      data-testid={`toast-${toast.variant}`}
    >
      <span className="flex-1 break-words text-small font-medium">
        {toast.message}
      </span>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss notification"
        className="-mr-1 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-saw-grey-700 hover:bg-saw-grey-200/40 dark:text-saw-grey-300 dark:hover:bg-saw-grey-700/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-saw-orange"
        data-testid="toast-dismiss"
      >
        <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" aria-hidden="true">
          <path
            d="M3 3l10 10M13 3L3 13"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            fill="none"
          />
        </svg>
      </button>
    </div>
  );
}
