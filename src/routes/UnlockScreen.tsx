// The unlock gate. Shown when the app is locked but a password has been set.
//
// Recovery paths (PR #101 adds the security-question option):
//   * Password input — always available.
//   * Biometric button — visible only when biometrics is enabled AND the
//     platform reports availability.
//   * "Forgot password?" — opens the recovery dialog. Two sub-paths inside
//     the dialog, both end with the user setting a new password and the
//     session being unlocked:
//       (a) Security question. The user answers a previously-configured
//           question. After three wrong answers, the modal pivots to a
//           "Reset Application" button (same wipe as Settings → Reset).
//       (b) OS identity (Windows Hello / device PIN / passkey). Shown
//           when biometrics/identity is available on the device.
//     If neither path is available, the link is disabled and the tooltip
//     explains the user must remember their password or reinstall.

import { useEffect, useMemo, useState, type FormEvent } from "react";

import { Button, Logo, Modal, PasswordField } from "@/components";
import { useT } from "@/hooks/useT";
import { useIpcError } from "@/hooks/useIpcError";
import { ipc, type SecurityQuestionVerdict } from "@/lib/ipc";
import { useLock } from "@/stores/lock";

const MIN_PASSWORD_LEN = 8;

export default function UnlockScreen() {
  const t = useT();
  const formatError = useIpcError();
  const { state, refresh } = useLock();

  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [biometricBusy, setBiometricBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [recoveryOpen, setRecoveryOpen] = useState(false);

  const biometricVisible =
    !!state?.settings.biometric_enabled &&
    state?.biometric_availability === "Available";

  const osRecoveryAvailable = !!state?.recovery_available;
  const securityQuestionSet = !!state?.security_question_set;
  // The Forgot Password link is now enabled whenever EITHER recovery path
  // is configured. The modal itself picks which sub-flow to show based on
  // what's available.
  const recoveryAvailable = osRecoveryAvailable || securityQuestionSet;

  // Auto-trigger biometric on mount when it's the user's primary path. We
  // gate behind a one-shot flag so a denied prompt doesn't re-trigger in a
  // loop.
  const [autoBioTried, setAutoBioTried] = useState(false);
  useEffect(() => {
    if (!biometricVisible || autoBioTried) return;
    setAutoBioTried(true);
    void onBiometric();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [biometricVisible, autoBioTried]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (submitting || password.length === 0) return;
    setSubmitting(true);
    setError(null);
    try {
      await ipc.applockUnlock(password);
      setPassword("");
      await refresh();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function onBiometric() {
    if (biometricBusy) return;
    setBiometricBusy(true);
    setError(null);
    try {
      await ipc.applockUnlockWithBiometric(t("applock.biometric.reason"));
      await refresh();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBiometricBusy(false);
    }
  }

  return (
    <main className="min-h-full bg-saw-grey-50 dark:bg-saw-black flex items-center justify-center px-6 py-12">
      <div className="w-full max-w-md rounded-card bg-saw-white dark:bg-saw-grey-dark p-8 shadow-sm border border-saw-grey-200 dark:border-saw-grey-700">
        <div className="flex items-center gap-3">
          <Logo size="sm" />
          <h1 className="text-h2 font-semibold text-saw-grey-900 dark:text-saw-beige">
            {t("applock.unlock.title")}
          </h1>
        </div>
        <p className="mt-4 text-body text-saw-grey-700 dark:text-saw-grey-300">
          {t("applock.unlock.subtitle")}
        </p>

        <form className="mt-6 flex flex-col gap-4" onSubmit={onSubmit}>
          <PasswordField
            label={t("applock.field.password")}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            autoFocus
            showLabel={t("applock.field.show")}
            hideLabel={t("applock.field.hide")}
            data-testid="unlock-password"
          />
          {error ? (
            <p
              role="alert"
              className="rounded-card bg-saw-grey-100 dark:bg-saw-grey-800 px-3 py-2 text-small text-saw-red"
              data-testid="unlock-error"
            >
              {error}
            </p>
          ) : null}
          <Button
            type="submit"
            variant="primary"
            disabled={submitting || password.length === 0}
            data-testid="unlock-submit"
          >
            {submitting
              ? t("applock.unlock.submitting")
              : t("applock.unlock.submit")}
          </Button>

          {biometricVisible ? (
            <Button
              type="button"
              variant="secondary"
              disabled={biometricBusy}
              onClick={onBiometric}
              data-testid="unlock-biometric"
            >
              {biometricBusy
                ? t("applock.biometric.busy")
                : t("applock.biometric.use")}
            </Button>
          ) : null}
        </form>

        <div className="mt-6 flex items-center justify-between text-small">
          <button
            type="button"
            className="text-saw-grey-600 dark:text-saw-grey-400 hover:text-saw-grey-900 dark:hover:text-saw-beige underline decoration-saw-grey-400 underline-offset-2 disabled:no-underline disabled:text-saw-grey-400 disabled:cursor-not-allowed"
            onClick={() => setRecoveryOpen(true)}
            disabled={!recoveryAvailable}
            title={
              recoveryAvailable
                ? undefined
                : securityQuestionSet || osRecoveryAvailable
                ? undefined
                : t("applock.forgot.unavailable_no_question_no_biometric")
            }
            data-testid="unlock-forgot"
          >
            {t("applock.unlock.forgot")}
          </button>
        </div>
      </div>

      <RecoveryDialog
        open={recoveryOpen}
        onClose={() => setRecoveryOpen(false)}
        onUnlocked={async () => {
          setRecoveryOpen(false);
          await refresh();
        }}
        securityQuestionSet={securityQuestionSet}
        osRecoveryAvailable={osRecoveryAvailable}
      />
    </main>
  );
}

type RecoveryTab = "question" | "os_identity";

function RecoveryDialog({
  open,
  onClose,
  onUnlocked,
  securityQuestionSet,
  osRecoveryAvailable,
}: {
  open: boolean;
  onClose: () => void;
  onUnlocked: () => Promise<void>;
  securityQuestionSet: boolean;
  osRecoveryAvailable: boolean;
}) {
  const t = useT();

  // Pick the default tab based on what's available. Prefer the
  // security-question path when both are configured — it's the
  // user-authored recovery factor and works offline / on machines
  // without biometric hardware.
  const defaultTab: RecoveryTab = useMemo(
    () => (securityQuestionSet ? "question" : "os_identity"),
    [securityQuestionSet],
  );
  const [tab, setTab] = useState<RecoveryTab>(defaultTab);

  useEffect(() => {
    if (open) setTab(defaultTab);
  }, [open, defaultTab]);

  const showTabs = securityQuestionSet && osRecoveryAvailable;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={
        tab === "question"
          ? t("applock.forgot.modal.title")
          : t("applock.recovery.title")
      }
    >
      {showTabs ? (
        <div className="mb-4 flex gap-2 border-b border-saw-grey-200 dark:border-saw-grey-700">
          <button
            type="button"
            onClick={() => setTab("question")}
            className={
              tab === "question"
                ? "border-b-2 border-saw-red px-3 py-2 text-small font-medium text-saw-red"
                : "px-3 py-2 text-small text-saw-grey-600 dark:text-saw-grey-400 hover:text-saw-grey-900 dark:hover:text-saw-beige"
            }
            data-testid="recovery-tab-question"
          >
            {t("applock.security_question.section.title")}
          </button>
          <button
            type="button"
            onClick={() => setTab("os_identity")}
            className={
              tab === "os_identity"
                ? "border-b-2 border-saw-red px-3 py-2 text-small font-medium text-saw-red"
                : "px-3 py-2 text-small text-saw-grey-600 dark:text-saw-grey-400 hover:text-saw-grey-900 dark:hover:text-saw-beige"
            }
            data-testid="recovery-tab-os"
          >
            {t("applock.recovery.title")}
          </button>
        </div>
      ) : null}

      {tab === "question" && securityQuestionSet ? (
        <SecurityQuestionRecoveryPanel
          onUnlocked={onUnlocked}
          onClose={onClose}
        />
      ) : tab === "os_identity" && osRecoveryAvailable ? (
        <OsIdentityRecoveryPanel onUnlocked={onUnlocked} onClose={onClose} />
      ) : (
        // Defensive: tab points at a path that became unavailable (e.g.
        // the question was cleared from another window). Show a static
        // hint rather than rendering an empty panel.
        <p className="text-small text-saw-grey-600 dark:text-saw-grey-400">
          {t("applock.forgot.modal.not_configured")}
        </p>
      )}
    </Modal>
  );
}

/** Security-question recovery flow (PR #101).
 *
 *  Two stages inside the same panel:
 *   1. Load the configured question from the backend, ask the user for
 *      the answer + a new password, submit the atomic
 *      `applock_recovery_unlock_via_question` IPC.
 *   2. On `too_many_attempts`, swap the body for a Reset Application
 *      prompt — three strikes blocks the question path until cleared.
 */
function SecurityQuestionRecoveryPanel({
  onUnlocked,
  onClose,
}: {
  onUnlocked: () => Promise<void>;
  onClose: () => void;
}) {
  const t = useT();
  const formatError = useIpcError();
  const [question, setQuestion] = useState<string | null>(null);
  const [questionErr, setQuestionErr] = useState<string | null>(null);
  const [answer, setAnswer] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [verdict, setVerdict] = useState<SecurityQuestionVerdict | null>(null);
  const [resetBusy, setResetBusy] = useState(false);
  // Two-step flow: verify the security answer FIRST, then (only on
  // success) collect the new password. Previously both were on one
  // screen and submitted together, so a wrong answer made the user
  // re-type the password too — three times before learning they'd
  // simply forgotten the answer. `applockVerifySecurityAnswer` lets
  // us gate the password step behind a confirmed-correct answer.
  const [stage, setStage] = useState<"answer" | "password">("answer");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const q = await ipc.applockGetSecurityQuestion();
        if (!cancelled) setQuestion(q);
      } catch (e) {
        if (!cancelled) setQuestionErr(formatError(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [formatError]);

  const tooShort =
    newPassword.length > 0 && newPassword.length < MIN_PASSWORD_LEN;
  const mismatch =
    newPassword.length > 0 && confirm.length > 0 && newPassword !== confirm;
  const lockedOut = verdict?.kind === "too_many_attempts";
  const canVerifyAnswer = !busy && !lockedOut && answer.trim().length >= 1;
  const canResetPassword =
    !busy &&
    !lockedOut &&
    newPassword.length >= MIN_PASSWORD_LEN &&
    newPassword === confirm;

  // Stage 1 — verify the answer only. On success advance to the
  // password step; on a wrong answer the user re-tries WITHOUT having
  // touched a password field. The server-side 3-strikes counter is
  // bumped here (and reset on a correct answer), so attempts aren't
  // wasted on password typos.
  async function onVerifyAnswer() {
    if (!canVerifyAnswer) return;
    setBusy(true);
    setError(null);
    try {
      const v = await ipc.applockVerifySecurityAnswer(answer.trim());
      setVerdict(v);
      if (v.kind === "verified") setStage("password");
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  }

  // Stage 2 — the answer is already confirmed correct; set the new
  // master password and unlock. If the answer somehow stopped matching
  // between the two calls (counter advanced from another window), bounce
  // back to the answer step rather than silently failing.
  async function onResetPassword() {
    if (!canResetPassword) return;
    setBusy(true);
    setError(null);
    try {
      const v = await ipc.applockRecoveryUnlockViaQuestion(
        answer.trim(),
        newPassword,
      );
      setVerdict(v);
      if (v.kind === "verified") {
        setAnswer("");
        setNewPassword("");
        setConfirm("");
        await onUnlocked();
      } else {
        setStage("answer");
      }
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  }

  async function onReset() {
    setResetBusy(true);
    try {
      // Same wipe + restart as Settings → Reset. The Promise never
      // resolves in the happy path because the app restarts.
      await ipc.systemResetApplication("RESET");
    } catch (err) {
      setError(formatError(err));
      setResetBusy(false);
    }
  }

  if (questionErr) {
    return (
      <div>
        <p
          role="alert"
          className="rounded-card bg-saw-grey-100 dark:bg-saw-grey-800 px-3 py-2 text-small text-saw-red"
        >
          {questionErr}
        </p>
        <div className="mt-4 flex justify-end">
          <Button variant="ghost" onClick={onClose}>
            {t("common.close")}
          </Button>
        </div>
      </div>
    );
  }

  if (question === null) {
    return (
      <p className="text-small text-saw-grey-600 dark:text-saw-grey-400">
        {t("common.loading")}
      </p>
    );
  }

  if (lockedOut) {
    // Three-strikes state: hide the form entirely and offer Reset
    // Application as the only path forward.
    return (
      <div className="flex flex-col gap-4">
        <p className="rounded-card bg-saw-grey-100 dark:bg-saw-grey-800 px-3 py-2 text-small text-saw-red">
          {t("applock.forgot.modal.too_many_attempts")}
        </p>
        {error ? (
          <p
            role="alert"
            className="rounded-card bg-saw-grey-100 dark:bg-saw-grey-800 px-3 py-2 text-small text-saw-red"
          >
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-3">
          <Button variant="ghost" onClick={onClose} disabled={resetBusy}>
            {t("applock.forgot.modal.cancel")}
          </Button>
          <Button
            variant="primary"
            onClick={onReset}
            disabled={resetBusy}
            data-testid="forgot-reset-app"
          >
            {resetBusy
              ? t("common.loading")
              : t("applock.forgot.modal.reset_button")}
          </Button>
        </div>
      </div>
    );
  }

  const wrongMessage =
    verdict?.kind === "wrong"
      ? t("applock.forgot.modal.wrong_answer")
          .replace("{remaining}", String(Math.max(0, verdict.max - verdict.attempts)))
          .replace("{max}", String(verdict.max))
      : null;

  return (
    <div className="flex flex-col gap-4">
      <p>
        {stage === "answer"
          ? t("applock.forgot.modal.explainer")
          : t("applock.forgot.modal.answer_verified")}
      </p>

      <div className="rounded-card bg-saw-grey-50 dark:bg-saw-grey-800 px-3 py-2">
        <p className="text-small text-saw-grey-600 dark:text-saw-grey-400">
          {t("applock.security_question.field.question")}
        </p>
        <p
          className="mt-1 text-body text-saw-grey-900 dark:text-saw-beige"
          data-testid="forgot-question-text"
        >
          {question}
        </p>
      </div>

      {stage === "answer" ? (
        <>
          <label className="flex flex-col gap-1 text-small text-saw-grey-700 dark:text-saw-grey-300">
            <span>{t("applock.forgot.modal.answer_label")}</span>
            <input
              type="text"
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void onVerifyAnswer();
              }}
              autoComplete="off"
              spellCheck={false}
              autoFocus
              maxLength={200}
              className="rounded-card border border-saw-grey-200 dark:border-saw-grey-700 bg-saw-white dark:bg-saw-grey-dark px-3 py-1.5 text-body text-saw-grey-900 dark:text-saw-beige"
              data-testid="forgot-answer-input"
            />
          </label>

          {wrongMessage ? (
            <p
              role="alert"
              className="rounded-card bg-saw-grey-100 dark:bg-saw-grey-800 px-3 py-2 text-small text-saw-red"
              data-testid="forgot-wrong-answer"
            >
              {wrongMessage}
            </p>
          ) : null}
        </>
      ) : (
        <>
          <PasswordField
            label={t("applock.forgot.modal.new_password_label")}
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            autoComplete="new-password"
            autoFocus
            hint={t("applock.setup.password_hint").replace(
              "{min}",
              String(MIN_PASSWORD_LEN),
            )}
            error={tooShort ? t("applock.error.too_short") : null}
            showLabel={t("applock.field.show")}
            hideLabel={t("applock.field.hide")}
          />
          <PasswordField
            label={t("applock.forgot.modal.confirm_password_label")}
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            autoComplete="new-password"
            error={mismatch ? t("applock.error.mismatch") : null}
            showLabel={t("applock.field.show")}
            hideLabel={t("applock.field.hide")}
          />
        </>
      )}

      {error ? (
        <p
          role="alert"
          className="rounded-card bg-saw-grey-100 dark:bg-saw-grey-800 px-3 py-2 text-small text-saw-red"
        >
          {error}
        </p>
      ) : null}

      <div className="flex justify-end gap-3">
        <Button variant="ghost" onClick={onClose} disabled={busy}>
          {t("applock.forgot.modal.cancel")}
        </Button>
        {stage === "answer" ? (
          <Button
            variant="primary"
            onClick={onVerifyAnswer}
            disabled={!canVerifyAnswer}
            data-testid="forgot-verify-answer"
          >
            {busy
              ? t("applock.forgot.modal.submitting")
              : t("applock.forgot.modal.verify_cta")}
          </Button>
        ) : (
          <Button
            variant="primary"
            onClick={onResetPassword}
            disabled={!canResetPassword}
            data-testid="forgot-submit"
          >
            {busy
              ? t("applock.forgot.modal.submitting")
              : t("applock.forgot.modal.submit")}
          </Button>
        )}
      </div>
    </div>
  );
}

/** OS-identity recovery flow (Contract 02 original recovery path).
 *
 *  Unchanged behavior from PR #100 and earlier — extracted into its own
 *  sub-component now so it can sit alongside the security-question panel
 *  inside the same Forgot Password modal. */
function OsIdentityRecoveryPanel({
  onUnlocked,
  onClose,
}: {
  onUnlocked: () => Promise<void>;
  onClose: () => void;
}) {
  const t = useT();
  const formatError = useIpcError();
  const [newPassword, setNewPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const tooShort =
    newPassword.length > 0 && newPassword.length < MIN_PASSWORD_LEN;
  const mismatch =
    newPassword.length > 0 && confirm.length > 0 && newPassword !== confirm;
  const canSubmit =
    !busy && newPassword.length >= MIN_PASSWORD_LEN && newPassword === confirm;

  async function onSubmit() {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      await ipc.applockRecoveryUnlock(newPassword, t("applock.recovery.reason"));
      setNewPassword("");
      setConfirm("");
      await onUnlocked();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <p>{t("applock.recovery.explainer")}</p>
      <PasswordField
        label={t("applock.field.new_password")}
        value={newPassword}
        onChange={(e) => setNewPassword(e.target.value)}
        autoComplete="new-password"
        hint={t("applock.setup.password_hint").replace(
          "{min}",
          String(MIN_PASSWORD_LEN),
        )}
        error={tooShort ? t("applock.error.too_short") : null}
        showLabel={t("applock.field.show")}
        hideLabel={t("applock.field.hide")}
      />
      <PasswordField
        label={t("applock.field.confirm_password")}
        value={confirm}
        onChange={(e) => setConfirm(e.target.value)}
        autoComplete="new-password"
        error={mismatch ? t("applock.error.mismatch") : null}
        showLabel={t("applock.field.show")}
        hideLabel={t("applock.field.hide")}
      />
      {error ? (
        <p
          role="alert"
          className="rounded-card bg-saw-grey-100 px-3 py-2 text-small text-saw-red"
        >
          {error}
        </p>
      ) : null}
      <div className="flex justify-end gap-3">
        <Button variant="ghost" onClick={onClose} disabled={busy}>
          {t("common.cancel")}
        </Button>
        <Button
          variant="primary"
          onClick={onSubmit}
          disabled={!canSubmit}
          data-testid="recovery-submit"
        >
          {busy ? t("applock.recovery.busy") : t("applock.recovery.submit")}
        </Button>
      </div>
    </div>
  );
}
