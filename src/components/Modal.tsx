import { useEffect, useRef, type ReactNode } from "react";

/** PR #53 — pinned set of modal widths so call sites can request
 *  a wider modal for content-heavy flows (ConnectScannerRoleForm,
 *  AddAccount, etc.) without inlining arbitrary max-w-* classes.
 *  Defaults to "md" (the legacy max-w-lg width). */
type ModalSize = "sm" | "md" | "lg" | "xl";

const SIZE_CLASSES: Record<ModalSize, string> = {
  sm: "max-w-md",
  md: "max-w-lg", // unchanged default
  lg: "max-w-2xl",
  xl: "max-w-4xl",
};

type ModalProps = {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  size?: ModalSize;
};

export default function Modal({
  open,
  onClose,
  title,
  children,
  footer,
  size = "md",
}: ModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);

  // Escape-to-close listener. Re-subscribes whenever `onClose`'s
  // identity changes (call sites pass inline closures), which is
  // harmless for an event listener.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  // Move focus into the dialog ONCE per open, so keyboard users land
  // inside it. This MUST NOT depend on `onClose`: call sites pass a
  // fresh inline closure every render, so folding the focus call into
  // the Escape effect above (its old home) re-ran `focus()` on every
  // parent re-render — including the re-render each keystroke triggers
  // in a controlled input. That yanked the caret out of text fields
  // after every character (the "RESET field exits input after every
  // letter" bug). Keying solely on `open` runs it only on the
  // open transition.
  useEffect(() => {
    if (!open) return;
    // Don't steal focus from an element that already grabbed it inside
    // the dialog (e.g. an `autoFocus` confirm input) — only pull focus
    // in when it's still outside, so keyboard users land in the dialog
    // without overriding an intentional inner autofocus.
    const dialog = dialogRef.current;
    if (dialog && !dialog.contains(document.activeElement)) {
      dialog.focus();
    }
  }, [open]);

  // NOTE: the page behind a modal is intentionally left SCROLLABLE per
  // user request. An earlier revision (QA FINDING-004) locked
  // `document.body` overflow while a modal was open to prevent
  // scroll-jacking, but the user prefers the underlying page to remain
  // scrollable, so that lock has been removed.

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-saw-black/40 p-4"
      role="presentation"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="modal-title"
        tabIndex={-1}
        // PR #53: max-h + flex column lets the card cap at the
        // viewport and the body scroll independently of the
        // header/footer (which stay pinned). Fixes the
        // ConnectScannerRoleForm modal that previously overflowed
        // the viewport on shorter windows.
        className={`flex w-full ${SIZE_CLASSES[size]} max-h-[calc(100vh-2rem)] flex-col rounded-card bg-saw-white dark:bg-saw-grey-dark shadow-xl outline-none`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* PR #69: the explicit "X" close affordance was removed per
            user spec. Every modal still closes on Escape and on
            backdrop click; callers are expected to provide an
            explicit Cancel / Close action in the footer. */}
        <div className="border-b border-saw-grey-200 dark:border-saw-grey-700 px-5 py-3">
          <h2
            id="modal-title"
            className="text-h3 font-semibold text-saw-grey-900 dark:text-saw-beige"
          >
            {title}
          </h2>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-4 text-body text-saw-grey-800 dark:text-saw-beige">
          {children}
        </div>
        {footer ? (
          <div className="flex justify-end gap-2 border-t border-saw-grey-200 dark:border-saw-grey-700 px-5 py-3">
            {footer}
          </div>
        ) : null}
      </div>
    </div>
  );
}
