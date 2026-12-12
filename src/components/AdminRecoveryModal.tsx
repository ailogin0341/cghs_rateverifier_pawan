import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  Mail,
  RefreshCw,
  Shield,
  ShieldCheck,
  Unlock,
  X,
} from 'lucide-react';
import { AdminRecoveryResetOutcomes } from '../types/cghs';
import { isValidEmailFormat } from '../utils/authz';
import { evaluateAdminRecoveryPassword } from '../utils/crypto';

export interface AdminRecoveryOtpRequestResult {
  ok: boolean;
  challengeId?: string;
  maskedEmail?: string;
  otpExpiresAt?: string;
  resendAvailableAt?: string;
  otpTtlSeconds?: number;
  resendCooldownSeconds?: number;
  message?: string;
  error?: string;
  code?: string;
  locked?: boolean;
  lockedUntil?: string | null;
  retryAfterSec?: number;
}

export interface AdminRecoveryStatusResult {
  ok: boolean;
  locked: boolean;
  lockedUntil?: string | null;
  retryAfterSec?: number;
  unlocked?: boolean;
  autoUnlocked?: boolean;
  error?: string;
}

export interface AdminRecoveryVerifyOtpResult {
  ok: boolean;
  challengeId?: string;
  recoveryAuthToken?: string;
  authExpiresAt?: string;
  message?: string;
  error?: string;
  code?: string;
  locked?: boolean;
  lockedUntil?: string | null;
  retryAfterSec?: number;
  remainingAttempts?: number;
}

export interface AdminRecoveryResetPasswordResult {
  ok: boolean;
  message?: string;
  error?: string;
  code?: string;
  outcomes?: AdminRecoveryResetOutcomes;
}

interface AdminRecoveryModalProps {
  open: boolean;
  onClose: () => void;
  onRequestOtp: (email: string) => Promise<AdminRecoveryOtpRequestResult>;
  onCheckStatus: (email: string) => Promise<AdminRecoveryStatusResult>;
  onInvalidateChallenge: (challengeId: string) => Promise<void>;
  onVerifyOtp: (payload: {
    email: string;
    otp: string;
    challengeId: string;
  }) => Promise<AdminRecoveryVerifyOtpResult>;
  onResetPassword: (payload: {
    challengeId: string;
    recoveryAuthToken: string;
    newPassword: string;
  }) => Promise<AdminRecoveryResetPasswordResult>;
}

type RecoveryView = 'email' | 'otp' | 'locked' | 'password' | 'success';

function formatMmSs(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function AdminRecoveryModal({
  open,
  onClose,
  onRequestOtp,
  onCheckStatus,
  onInvalidateChallenge,
  onVerifyOtp,
  onResetPassword,
}: AdminRecoveryModalProps) {
  const [view, setView] = useState<RecoveryView>('email');
  const [email, setEmail] = useState('');
  const [maskedEmail, setMaskedEmail] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [recoveryAuthToken, setRecoveryAuthToken] = useState('');

  const [otpLength, setOtpLength] = useState<6 | 8>(6);
  const [otpDigits, setOtpDigits] = useState<string[]>(() => Array(6).fill(''));
  const otpInputsRef = useRef<Array<HTMLInputElement | null>>([]);

  const [otpExpiresAt, setOtpExpiresAt] = useState<string | null>(null);
  const [resendAvailableAt, setResendAvailableAt] = useState<string | null>(null);
  const [lockedUntil, setLockedUntil] = useState<string | null>(null);
  const [lockTotalSeconds, setLockTotalSeconds] = useState<number>(900);
  const [autoUnlockedBanner, setAutoUnlockedBanner] = useState(false);

  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [outcomes, setOutcomes] = useState<AdminRecoveryResetOutcomes | null>(null);
  const [saving, setSaving] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const inFlightRef = useRef(false);
  const autoUnlockCheckedRef = useRef<string | null>(null);

  const resetAllState = useCallback(() => {
    setView('email');
    setEmail('');
    setMaskedEmail('');
    setChallengeId('');
    setRecoveryAuthToken('');
    setOtpLength(6);
    setOtpDigits(Array(6).fill(''));
    setOtpExpiresAt(null);
    setResendAvailableAt(null);
    setLockedUntil(null);
    setLockTotalSeconds(900);
    setAutoUnlockedBanner(false);
    setNewPassword('');
    setConfirmPassword('');
    setShowNewPassword(false);
    setShowConfirmPassword(false);
    setError(null);
    setInfoMsg(null);
    setOutcomes(null);
    setSaving(false);
    inFlightRef.current = false;
    autoUnlockCheckedRef.current = null;
  }, []);

  const handleClose = useCallback(() => {
    if (challengeId && view !== 'success') {
      void onInvalidateChallenge(challengeId);
    }
    resetAllState();
    onClose();
  }, [challengeId, onClose, onInvalidateChallenge, resetAllState, view]);

  // Real-time 1s clock tick while modal is open for synced OTP, resend & lockout timers
  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [open]);

  // Cleanup sensitive tokens on unmount
  useEffect(() => {
    return () => {
      setRecoveryAuthToken('');
      setNewPassword('');
      setConfirmPassword('');
    };
  }, []);

  const otpRemainingSec = useMemo(() => {
    if (!otpExpiresAt) return 0;
    const ms = Date.parse(otpExpiresAt);
    return Number.isFinite(ms) ? Math.max(0, Math.ceil((ms - nowMs) / 1000)) : 0;
  }, [otpExpiresAt, nowMs]);

  const resendRemainingSec = useMemo(() => {
    if (!resendAvailableAt) return 0;
    const ms = Date.parse(resendAvailableAt);
    return Number.isFinite(ms) ? Math.max(0, Math.ceil((ms - nowMs) / 1000)) : 0;
  }, [resendAvailableAt, nowMs]);

  const lockRemainingSec = useMemo(() => {
    if (!lockedUntil) return 0;
    const ms = Date.parse(lockedUntil);
    return Number.isFinite(ms) ? Math.max(0, Math.ceil((ms - nowMs) / 1000)) : 0;
  }, [lockedUntil, nowMs]);

  // Automatic unlock sync when 15-minute lockout countdown finishes
  useEffect(() => {
    if (!open || view !== 'locked' || !lockedUntil) return;
    if (lockRemainingSec > 0) return;
    if (autoUnlockCheckedRef.current === lockedUntil) return;

    autoUnlockCheckedRef.current = lockedUntil;
    let active = true;

    void (async () => {
      const status = await onCheckStatus(email.trim().toLowerCase());
      if (!active) return;
      if (status.locked && status.lockedUntil) {
        setLockedUntil(status.lockedUntil);
        autoUnlockCheckedRef.current = null;
      } else {
        setAutoUnlockedBanner(true);
        setError(null);
      }
    })();

    return () => {
      active = false;
    };
  }, [email, lockRemainingSec, lockedUntil, onCheckStatus, open, view]);

  const applyLockedState = useCallback(
    (until?: string | null, retryAfterSec?: number) => {
      const sec = Math.max(1, Number(retryAfterSec) || 900);
      const effectiveUntil = until || new Date(Date.now() + sec * 1000).toISOString();
      const computedSec = Math.max(1, Math.ceil((Date.parse(effectiveUntil) - Date.now()) / 1000));
      setLockedUntil(effectiveUntil);
      setLockTotalSeconds(Math.max(900, computedSec));
      setAutoUnlockedBanner(false);
      autoUnlockCheckedRef.current = null;
      setRecoveryAuthToken('');
      setChallengeId('');
      setOtpDigits(Array(otpLength).fill(''));
      setError(null);
      setInfoMsg(null);
      setView('locked');
    },
    [otpLength]
  );

  const runOtpRequest = useCallback(
    async (targetEmail: string, isResend: boolean) => {
      if (inFlightRef.current) return;
      const cleanEmail = targetEmail.trim().toLowerCase();
      if (!isValidEmailFormat(cleanEmail)) {
        setError('Enter a valid registered Administrator email address.');
        return;
      }

      inFlightRef.current = true;
      setSaving(true);
      setError(null);

      try {
        const res = await onRequestOtp(cleanEmail);
        if (res.locked) {
          applyLockedState(res.lockedUntil, res.retryAfterSec);
          return;
        }
        if (!res.ok) {
          if (res.code === 'RESEND_COOLDOWN' && res.resendAvailableAt) {
            setResendAvailableAt(res.resendAvailableAt);
          }
          setError(res.error || 'Unable to process recovery OTP request.');
          return;
        }

        const nextExpires =
          res.otpExpiresAt || new Date(Date.now() + (res.otpTtlSeconds || 300) * 1000).toISOString();
        const nextResend =
          res.resendAvailableAt ||
          new Date(Date.now() + (res.resendCooldownSeconds || 60) * 1000).toISOString();

        setEmail(cleanEmail);
        setMaskedEmail(res.maskedEmail || cleanEmail);
        setChallengeId(res.challengeId || '');
        setOtpExpiresAt(nextExpires);
        setResendAvailableAt(nextResend);
        setLockedUntil(null);
        setAutoUnlockedBanner(false);
        setOtpDigits(Array(otpLength).fill(''));
        setRecoveryAuthToken('');
        setInfoMsg(
          isResend
            ? 'A new verification OTP has been dispatched.'
            : res.message ||
                'If this email is registered to an active Administrator account, a verification OTP has been sent.'
        );
        setView('otp');
        window.setTimeout(() => {
          otpInputsRef.current[0]?.focus();
        }, 60);
      } finally {
        setSaving(false);
        inFlightRef.current = false;
      }
    },
    [applyLockedState, onRequestOtp, otpLength]
  );

  const handleStep1Submit = (e: React.FormEvent) => {
    e.preventDefault();
    void runOtpRequest(email, false);
  };

  const handleOtpLengthToggle = (nextLen: 6 | 8) => {
    setOtpLength(nextLen);
    setOtpDigits((prev) => {
      const next = Array(nextLen).fill('');
      for (let i = 0; i < Math.min(prev.length, nextLen); i++) {
        next[i] = prev[i];
      }
      return next;
    });
    setError(null);
    window.setTimeout(() => {
      otpInputsRef.current[0]?.focus();
    }, 30);
  };

  const handleOtpDigitChange = (index: number, rawValue: string) => {
    const cleaned = rawValue.replace(/\D/g, '');
    setError(null);

    if (!cleaned) {
      setOtpDigits((prev) => {
        const next = [...prev];
        next[index] = '';
        return next;
      });
      return;
    }

    // Handle autofill or multi-character input pasted into a single box
    if (cleaned.length > 1) {
      const targetLen: 6 | 8 = cleaned.length > 6 ? 8 : otpLength;
      if (targetLen !== otpLength) setOtpLength(targetLen);
      const nextDigits = Array(targetLen).fill('');
      const startIdx = cleaned.length >= targetLen ? 0 : index;
      for (let i = 0; i < cleaned.length && startIdx + i < targetLen; i++) {
        nextDigits[startIdx + i] = cleaned[i];
      }
      if (startIdx > 0) {
        for (let j = 0; j < startIdx; j++) {
          nextDigits[j] = otpDigits[j] || '';
        }
      }
      setOtpDigits(nextDigits);
      const focusIdx = Math.min(targetLen - 1, startIdx + cleaned.length - 1);
      window.setTimeout(() => otpInputsRef.current[focusIdx]?.focus(), 10);
      return;
    }

    setOtpDigits((prev) => {
      const next = [...prev];
      next[index] = cleaned;
      return next;
    });

    if (index < otpLength - 1) {
      otpInputsRef.current[index + 1]?.focus();
    }
  };

  const handleOtpKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace') {
      if (otpDigits[index]) {
        setOtpDigits((prev) => {
          const next = [...prev];
          next[index] = '';
          return next;
        });
      } else if (index > 0) {
        setOtpDigits((prev) => {
          const next = [...prev];
          next[index - 1] = '';
          return next;
        });
        otpInputsRef.current[index - 1]?.focus();
      }
      e.preventDefault();
      return;
    }
    if (e.key === 'ArrowLeft' && index > 0) {
      otpInputsRef.current[index - 1]?.focus();
      e.preventDefault();
      return;
    }
    if (e.key === 'ArrowRight' && index < otpLength - 1) {
      otpInputsRef.current[index + 1]?.focus();
      e.preventDefault();
    }
  };

  const handleOtpPaste = (index: number, e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData('text').replace(/\D/g, '');
    if (!pasted) return;
    e.preventDefault();
    const targetLen: 6 | 8 = pasted.length > 6 ? 8 : otpLength;
    if (targetLen !== otpLength) setOtpLength(targetLen);
    const startIdx = pasted.length >= targetLen ? 0 : index;
    const nextDigits = Array(targetLen).fill('');
    if (startIdx > 0) {
      for (let j = 0; j < startIdx; j++) {
        nextDigits[j] = otpDigits[j] || '';
      }
    }
    for (let i = 0; i < pasted.length && startIdx + i < targetLen; i++) {
      nextDigits[startIdx + i] = pasted[i];
    }
    setOtpDigits(nextDigits);
    setError(null);
    const focusIdx = Math.min(targetLen - 1, startIdx + pasted.length - 1);
    window.setTimeout(() => otpInputsRef.current[focusIdx]?.focus(), 10);
  };

  const otpJoined = otpDigits.join('');
  const isOtpReady =
    otpJoined.length === otpLength &&
    /^\d+$/.test(otpJoined) &&
    otpRemainingSec > 0 &&
    Boolean(challengeId);

  const handleStep2Submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (inFlightRef.current || saving) return;

    if (!challengeId) {
      setError('Recovery session expired. Please request a fresh OTP.');
      return;
    }
    if (otpRemainingSec <= 0) {
      setError('This Email OTP has expired. Please request a new OTP.');
      return;
    }
    if (otpJoined.length < 6 || !/^\d{6,8}$/.test(otpJoined)) {
      setError(`Enter the complete ${otpLength}-digit Email OTP.`);
      return;
    }

    inFlightRef.current = true;
    setSaving(true);
    setError(null);

    try {
      const res = await onVerifyOtp({
        email: email.trim().toLowerCase(),
        otp: otpJoined,
        challengeId,
      });

      if (res.locked) {
        applyLockedState(res.lockedUntil, res.retryAfterSec);
        return;
      }

      if (!res.ok || !res.recoveryAuthToken) {
        if (res.code === 'CHALLENGE_INACTIVE' || res.code === 'OTP_EXPIRED') {
          setError(res.error || 'OTP expired or superseded. Please request a new OTP.');
        } else {
          setError(res.error || 'Incorrect OTP. Please verify the code sent to your email.');
        }
        return;
      }

      setRecoveryAuthToken(res.recoveryAuthToken);
      setNewPassword('');
      setConfirmPassword('');
      setError(null);
      setInfoMsg(null);
      setView('password');
    } finally {
      setSaving(false);
      inFlightRef.current = false;
    }
  };

  const handleChangeEmail = () => {
    if (challengeId) {
      void onInvalidateChallenge(challengeId);
    }
    setChallengeId('');
    setRecoveryAuthToken('');
    setOtpDigits(Array(otpLength).fill(''));
    setOtpExpiresAt(null);
    setResendAvailableAt(null);
    setError(null);
    setInfoMsg(null);
    setView('email');
  };

  const passwordEval = useMemo(
    () => evaluateAdminRecoveryPassword(newPassword),
    [newPassword]
  );
  const passwordsMatch =
    newPassword.length > 0 && confirmPassword.length > 0 && newPassword === confirmPassword;
  const canSubmitPasswordReset =
    Boolean(challengeId) &&
    Boolean(recoveryAuthToken) &&
    passwordEval.mandatoryPassed &&
    passwordsMatch &&
    !saving;

  const handleStep3Submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (inFlightRef.current || !canSubmitPasswordReset) return;

    inFlightRef.current = true;
    setSaving(true);
    setError(null);

    try {
      const res = await onResetPassword({
        challengeId,
        recoveryAuthToken,
        newPassword,
      });

      if (!res.ok) {
        setError(res.error || 'Failed to update administrator password.');
        if (res.code === 'RECOVERY_AUTH_EXPIRED' || res.code === 'INVALID_RECOVERY_AUTH') {
          setRecoveryAuthToken('');
        }
        return;
      }

      setRecoveryAuthToken('');
      setNewPassword('');
      setConfirmPassword('');
      setChallengeId('');
      setOutcomes(
        res.outcomes || {
          emailVerified: true,
          passwordUpdated: true,
          sessionsRevoked: true,
          securityNotificationSent: false,
        }
      );
      setView('success');
    } finally {
      setSaving(false);
      inFlightRef.current = false;
    }
  };

  if (!open) return null;

  const activeStepNumber =
    view === 'email'
      ? 1
      : view === 'otp' || view === 'locked'
        ? 2
        : view === 'password'
          ? 3
          : 4; // success -> all 3 steps completed

  const steps = [
    { num: 1, title: 'Step 1 — Email', short: 'Email' },
    { num: 2, title: 'Step 2 — Verify OTP', short: 'Verify OTP' },
    { num: 3, title: 'Step 3 — Reset Password', short: 'Reset Password' },
  ];

  const lockProgressPct =
    lockTotalSeconds > 0
      ? Math.max(0, Math.min(100, Math.round((lockRemainingSec / lockTotalSeconds) * 100)))
      : 0;

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/65 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="admin-recovery-title"
    >
      <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-[440px] w-full overflow-hidden max-h-[94vh] flex flex-col">
        {/* Compact Navy Government Header */}
        <div className="bg-gradient-to-r from-[#071D3E] via-[#0B2A5A] to-[#0D3573] text-white px-5 py-4 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-blue-500/20 border border-blue-300/30 flex items-center justify-center shrink-0">
              <Shield className="w-5 h-5 text-blue-200" />
            </div>
            <div className="min-w-0">
              <h3
                id="admin-recovery-title"
                className="font-display text-base font-bold leading-tight text-white truncate"
              >
                Administrator Recovery
              </h3>
              <p className="text-[11px] text-blue-200 font-medium tracking-wide">
                Secure Identity Verification
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close Administrator Recovery"
            className="text-blue-200 hover:text-white hover:bg-white/10 rounded-lg p-1.5 transition-colors shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Horizontal 3-Step Progress Stepper */}
        <div className="bg-slate-50 border-b border-slate-200 px-4 py-3 shrink-0">
          <div className="flex items-center justify-between gap-1.5">
            {steps.map((s, idx) => {
              const completed = view === 'success' || s.num < activeStepNumber;
              const active = view !== 'success' && s.num === activeStepNumber;
              return (
                <React.Fragment key={s.num}>
                  <div className="flex flex-col items-center text-center min-w-0 flex-1">
                    <div
                      className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold transition-all ${
                        completed
                          ? 'bg-emerald-600 text-white shadow-xs'
                          : active
                            ? 'bg-blue-700 text-white ring-4 ring-blue-100'
                            : 'bg-slate-200 text-slate-600'
                      }`}
                    >
                      {completed ? <Check className="w-3.5 h-3.5 stroke-[2.7]" /> : s.num}
                    </div>
                    <span
                      className={`mt-1.5 text-[10px] sm:text-[11px] leading-tight truncate max-w-full ${
                        completed
                          ? 'text-emerald-700 font-semibold'
                          : active
                            ? 'text-blue-800 font-bold'
                            : 'text-slate-500 font-medium'
                      }`}
                    >
                      <span className="hidden sm:inline">{s.title}</span>
                      <span className="sm:hidden">
                        {s.num}. {s.short}
                      </span>
                    </span>
                  </div>
                  {idx < steps.length - 1 && (
                    <div
                      className={`h-0.5 w-6 sm:w-8 shrink-0 rounded-full -mt-4 transition-colors ${
                        view === 'success' || s.num < activeStepNumber
                          ? 'bg-emerald-500'
                          : 'bg-slate-200'
                      }`}
                    />
                  )}
                </React.Fragment>
              );
            })}
          </div>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-4">
          {/* STEP 1 — REGISTERED EMAIL VERIFICATION */}
          {view === 'email' && (
            <form onSubmit={handleStep1Submit} className="space-y-4">
              <div className="bg-blue-50/80 border border-blue-200 rounded-xl p-3 text-xs text-blue-900 flex items-start gap-2.5">
                <Mail className="w-4 h-4 text-blue-700 shrink-0 mt-0.5" />
                <span>
                  Enter your registered Administrator email address. A one-time verification code will be sent only to an active authorized administrator account.
                </span>
              </div>

              <div>
                <label
                  htmlFor="adminRecoveryEmailInput"
                  className="text-xs font-semibold text-slate-700 mb-1.5 block"
                >
                  Registered Administrator Email <span className="text-red-600">*</span>
                </label>
                <input
                  id="adminRecoveryEmailInput"
                  type="email"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    if (error) setError(null);
                  }}
                  required
                  autoFocus
                  autoComplete="email"
                  placeholder="Enter registered administrator email"
                  className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-xl focus:ring-2 focus:ring-blue-600 focus:border-blue-600 outline-none bg-white"
                />
              </div>

              {error && (
                <div className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-800 text-xs p-3 rounded-xl">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
                  <span>{error}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={saving}
                className="w-full bg-[#0B4D9B] hover:bg-[#083B78] disabled:opacity-60 text-white py-2.5 px-4 rounded-xl text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors shadow-xs"
              >
                {saving ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Sending Recovery Email OTP...</span>
                  </>
                ) : (
                  <span>Send Recovery Email OTP</span>
                )}
              </button>

              <div className="pt-1 flex items-center justify-center gap-1.5 text-[11px] text-slate-500">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-700" />
                <span>Protected by Secure Email Authentication</span>
              </div>
            </form>
          )}

          {/* STEP 2 — OTP VERIFICATION ONLY (ZERO PASSWORD FIELDS) */}
          {view === 'otp' && (
            <form onSubmit={handleStep2Submit} className="space-y-4">
              <div className="text-center space-y-1">
                <h4 className="font-display text-base font-bold text-slate-900">
                  Verify Your Identity
                </h4>
                <p className="text-xs text-slate-600">
                  {infoMsg || 'Enter the verification OTP sent to your registered email:'}
                </p>
                <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-slate-100 border border-slate-200 text-xs font-semibold text-slate-800 mt-1">
                  <Mail className="w-3.5 h-3.5 text-blue-700" />
                  <span>{maskedEmail || email}</span>
                </div>
              </div>

              {/* Smart OTP Digit Boxes */}
              <div className="space-y-2">
                <div className="flex items-center justify-between text-[11px] text-slate-500">
                  <span className="font-medium text-slate-700">
                    Enter {otpLength}-Digit Email OTP
                  </span>
                  <button
                    type="button"
                    onClick={() => handleOtpLengthToggle(otpLength === 6 ? 8 : 6)}
                    className="text-blue-700 hover:underline font-medium"
                  >
                    {otpLength === 6 ? 'Received 8 digits?' : 'Use 6-digit layout'}
                  </button>
                </div>

                <div
                  className={`grid gap-1.5 sm:gap-2 ${
                    otpLength === 8 ? 'grid-cols-8' : 'grid-cols-6'
                  }`}
                >
                  {otpDigits.map((digit, idx) => (
                    <input
                      key={idx}
                      ref={(el) => {
                        otpInputsRef.current[idx] = el;
                      }}
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      autoComplete={idx === 0 ? 'one-time-code' : 'off'}
                      aria-label={`OTP digit ${idx + 1} of ${otpLength}`}
                      value={digit}
                      onChange={(e) => handleOtpDigitChange(idx, e.target.value)}
                      onKeyDown={(e) => handleOtpKeyDown(idx, e)}
                      onPaste={(e) => handleOtpPaste(idx, e)}
                      disabled={saving}
                      className={`h-11 sm:h-12 w-full text-center font-mono font-bold border rounded-xl outline-none transition-all bg-white ${
                        otpLength === 8 ? 'text-base sm:text-lg' : 'text-lg sm:text-xl'
                      } ${
                        digit
                          ? 'border-blue-600 ring-2 ring-blue-100 text-slate-900'
                          : 'border-slate-300 text-slate-900 focus:border-blue-600 focus:ring-2 focus:ring-blue-100'
                      }`}
                    />
                  ))}
                </div>
              </div>

              {/* Live OTP Validity & Resend Countdown Bar */}
              <div className="bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-1.5">
                  <Clock
                    className={`w-3.5 h-3.5 ${
                      otpRemainingSec <= 0
                        ? 'text-red-600'
                        : otpRemainingSec <= 60
                          ? 'text-amber-600'
                          : 'text-emerald-700'
                    }`}
                  />
                  {otpRemainingSec > 0 ? (
                    <span className="text-slate-700">
                      Expires in{' '}
                      <strong className="font-mono tabular-nums text-slate-900">
                        {formatMmSs(otpRemainingSec)}
                      </strong>
                    </span>
                  ) : (
                    <span className="text-red-700 font-semibold">OTP expired</span>
                  )}
                </div>

                <button
                  type="button"
                  disabled={saving || resendRemainingSec > 0}
                  onClick={() => void runOtpRequest(email, true)}
                  className="font-semibold text-blue-700 hover:underline disabled:text-slate-400 disabled:no-underline inline-flex items-center gap-1"
                >
                  <RefreshCw className="w-3 h-3" />
                  <span>
                    {resendRemainingSec > 0
                      ? `Resend OTP in ${resendRemainingSec}s`
                      : 'Resend OTP'}
                  </span>
                </button>
              </div>

              {error && (
                <div className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-800 text-xs p-3 rounded-xl">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
                  <span>{error}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={saving || !isOtpReady}
                className="w-full bg-[#0B4D9B] hover:bg-[#083B78] disabled:opacity-50 text-white py-2.5 px-4 rounded-xl text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors shadow-xs"
              >
                {saving ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Verifying OTP...</span>
                  </>
                ) : (
                  <span>Verify & Continue</span>
                )}
              </button>

              <div className="flex items-center justify-between pt-1">
                <button
                  type="button"
                  onClick={handleChangeEmail}
                  disabled={saving}
                  className="text-xs font-medium text-slate-600 hover:text-slate-900 hover:underline"
                >
                  Change Email
                </button>
                <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-700" />
                  <span>Protected by Secure Email Authentication</span>
                </div>
              </div>
            </form>
          )}

          {/* LOCKOUT VIEW (3 FAILED ATTEMPTS / 15-MIN PERSISTENT LOCKOUT) */}
          {view === 'locked' && (
            <div className="space-y-4 text-center">
              <div className="mx-auto w-14 h-14 rounded-2xl bg-orange-50 border border-orange-200 flex items-center justify-center">
                <Lock className="w-7 h-7 text-orange-600" />
              </div>

              <div className="space-y-1.5">
                <h4 className="font-display text-base font-bold text-slate-900">
                  Recovery Temporarily Locked
                </h4>
                <p className="text-xs text-slate-600 leading-relaxed">
                  You have entered an incorrect OTP 3 times. For your account security, password recovery has been temporarily locked.
                </p>
              </div>

              {autoUnlockedBanner ? (
                <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3.5 text-xs text-emerald-900 flex items-center justify-center gap-2 font-semibold">
                  <Unlock className="w-4 h-4 text-emerald-700 shrink-0" />
                  <span>Recovery Unlocked. You may now request a new OTP.</span>
                </div>
              ) : (
                <div className="bg-orange-50/70 border border-orange-200 rounded-xl p-4 space-y-2.5">
                  <div className="text-[11px] uppercase tracking-wider font-semibold text-orange-800">
                    Lockout Countdown
                  </div>
                  <div className="font-mono text-2xl font-bold text-orange-700 tabular-nums">
                    {formatMmSs(lockRemainingSec)}
                  </div>
                  <div className="h-2 w-full bg-orange-100 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-orange-500 transition-all duration-1000"
                      style={{ width: `${lockProgressPct}%` }}
                    />
                  </div>
                  <p className="text-[11px] text-orange-900">
                    You can request a new OTP after the countdown ends.
                  </p>
                </div>
              )}

              {error && (
                <div className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-800 text-xs p-3 rounded-xl text-left">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
                  <span>{error}</span>
                </div>
              )}

              <div className="space-y-2 pt-1">
                <button
                  type="button"
                  disabled={saving || lockRemainingSec > 0}
                  onClick={() => void runOtpRequest(email, false)}
                  className="w-full bg-[#0B4D9B] hover:bg-[#083B78] disabled:bg-slate-200 disabled:text-slate-500 text-white py-2.5 px-4 rounded-xl text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors"
                >
                  {saving ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Sending New OTP...</span>
                    </>
                  ) : (
                    <span>Request New OTP</span>
                  )}
                </button>

                <button
                  type="button"
                  onClick={handleClose}
                  className="w-full border border-slate-300 hover:bg-slate-50 text-slate-700 py-2 px-4 rounded-xl text-xs font-semibold transition-colors"
                >
                  Return to Admin Login
                </button>
              </div>
            </div>
          )}

          {/* STEP 3 — CREATE NEW PASSWORD (ONLY AFTER OTP VERIFIED) */}
          {view === 'password' && challengeId && recoveryAuthToken && (
            <form onSubmit={handleStep3Submit} className="space-y-4">
              <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3 text-xs text-emerald-900 flex items-center gap-2 font-semibold">
                <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                <span>Email OTP Verified Successfully</span>
              </div>

              <div>
                <label
                  htmlFor="adminRecoveryNewPassword"
                  className="text-xs font-semibold text-slate-700 mb-1.5 block"
                >
                  New Password <span className="text-red-600">*</span>
                </label>
                <div className="relative">
                  <input
                    id="adminRecoveryNewPassword"
                    type={showNewPassword ? 'text' : 'password'}
                    value={newPassword}
                    onChange={(e) => {
                      setNewPassword(e.target.value);
                      if (error) setError(null);
                    }}
                    required
                    autoFocus
                    autoComplete="new-password"
                    placeholder="Create a strong administrator password"
                    className="w-full px-3.5 py-2.5 pr-10 text-sm border border-slate-300 rounded-xl focus:ring-2 focus:ring-blue-600 focus:border-blue-600 outline-none bg-white"
                  />
                  <button
                    type="button"
                    onClick={() => setShowNewPassword((s) => !s)}
                    aria-label={showNewPassword ? 'Hide new password' : 'Show new password'}
                    className="absolute right-3 top-2.5 text-slate-400 hover:text-slate-700 p-0.5"
                  >
                    {showNewPassword ? (
                      <EyeOff className="w-4 h-4" />
                    ) : (
                      <Eye className="w-4 h-4" />
                    )}
                  </button>
                </div>
              </div>

              {/* Real-Time 3-Level Password Strength Meter & 5-Rule Checklist */}
              <div className="space-y-2.5">
                {newPassword.length > 0 && (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-600 font-medium">Password Strength</span>
                      <span className={`font-bold ${passwordEval.textClass}`}>
                        {passwordEval.strength}
                      </span>
                    </div>
                    <div className="h-1.5 w-full bg-slate-200 rounded-full overflow-hidden">
                      <div
                        className={`h-full transition-all duration-300 ${passwordEval.barClass}`}
                        style={{ width: `${passwordEval.widthPct}%` }}
                      />
                    </div>
                    <p className="text-[11px] text-slate-500">{passwordEval.hint}</p>
                  </div>
                )}

                <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-xs">
                  {[
                    { label: 'Minimum 8 characters', ok: passwordEval.checks.minLength },
                    { label: 'At least 1 uppercase letter', ok: passwordEval.checks.upper },
                    { label: 'At least 1 lowercase letter', ok: passwordEval.checks.lower },
                    { label: 'At least 1 number', ok: passwordEval.checks.digit },
                    { label: 'At least 1 special character', ok: passwordEval.checks.special },
                  ].map((rule) => (
                    <div
                      key={rule.label}
                      className={`flex items-center gap-1.5 ${
                        rule.ok ? 'text-emerald-700 font-semibold' : 'text-slate-500'
                      }`}
                    >
                      <Check
                        className={`w-3.5 h-3.5 shrink-0 ${
                          rule.ok ? 'text-emerald-600 opacity-100' : 'opacity-30'
                        }`}
                      />
                      <span>{rule.label}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div>
                <label
                  htmlFor="adminRecoveryConfirmPassword"
                  className="text-xs font-semibold text-slate-700 mb-1.5 block"
                >
                  Confirm Password <span className="text-red-600">*</span>
                </label>
                <div className="relative">
                  <input
                    id="adminRecoveryConfirmPassword"
                    type={showConfirmPassword ? 'text' : 'password'}
                    value={confirmPassword}
                    onChange={(e) => {
                      setConfirmPassword(e.target.value);
                      if (error) setError(null);
                    }}
                    required
                    autoComplete="new-password"
                    placeholder="Re-enter your new password"
                    className="w-full px-3.5 py-2.5 pr-10 text-sm border border-slate-300 rounded-xl focus:ring-2 focus:ring-blue-600 focus:border-blue-600 outline-none bg-white"
                  />
                  <button
                    type="button"
                    onClick={() => setShowConfirmPassword((s) => !s)}
                    aria-label={
                      showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'
                    }
                    className="absolute right-3 top-2.5 text-slate-400 hover:text-slate-700 p-0.5"
                  >
                    {showConfirmPassword ? (
                      <EyeOff className="w-4 h-4" />
                    ) : (
                      <Eye className="w-4 h-4" />
                    )}
                  </button>
                </div>

                {confirmPassword.length > 0 && (
                  <div
                    className={`mt-1.5 text-xs font-medium flex items-center gap-1.5 ${
                      passwordsMatch ? 'text-emerald-700' : 'text-red-700'
                    }`}
                  >
                    {passwordsMatch ? (
                      <>
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>Passwords match</span>
                      </>
                    ) : (
                      <>
                        <AlertCircle className="w-3.5 h-3.5" />
                        <span>Passwords do not match</span>
                      </>
                    )}
                  </div>
                )}
              </div>

              {error && (
                <div className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-800 text-xs p-3 rounded-xl">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
                  <span>{error}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={!canSubmitPasswordReset}
                className="w-full bg-emerald-700 hover:bg-emerald-800 disabled:bg-slate-200 disabled:text-slate-500 text-white py-2.5 px-4 rounded-xl text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors shadow-xs"
              >
                {saving ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Updating Administrator Password...</span>
                  </>
                ) : (
                  <span>Reset Password</span>
                )}
              </button>
            </form>
          )}

          {/* SUCCESS SCREEN (STRICTLY REFLECTS REAL SERVER OUTCOMES) */}
          {view === 'success' && (
            <div className="space-y-4 text-center">
              <div className="mx-auto w-16 h-16 rounded-full bg-emerald-100 border-2 border-emerald-200 flex items-center justify-center">
                <CheckCircle2 className="w-9 h-9 text-emerald-700" />
              </div>

              <div className="space-y-1">
                <h4 className="font-display text-lg font-bold text-slate-900">
                  Password Reset Successful!
                </h4>
                <p className="text-xs text-slate-600">
                  Your administrator password has been securely updated.
                </p>
              </div>

              <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-2 text-left text-xs">
                <div
                  className={`flex items-center gap-2 ${
                    outcomes?.emailVerified ? 'text-emerald-800 font-medium' : 'text-slate-500'
                  }`}
                >
                  <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
                  <span>Email identity verified</span>
                </div>

                <div
                  className={`flex items-center gap-2 ${
                    outcomes?.passwordUpdated ? 'text-emerald-800 font-medium' : 'text-slate-500'
                  }`}
                >
                  <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
                  <span>New password updated</span>
                </div>

                <div
                  className={`flex items-center gap-2 ${
                    outcomes?.sessionsRevoked ? 'text-emerald-800 font-medium' : 'text-amber-800'
                  }`}
                >
                  {outcomes?.sessionsRevoked ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 shrink-0 text-amber-600" />
                  )}
                  <span>
                    {outcomes?.sessionsRevoked
                      ? 'Previous sessions revoked'
                      : 'Session revocation status pending verification'}
                  </span>
                </div>

                <div
                  className={`flex items-start gap-2 ${
                    outcomes?.securityNotificationSent
                      ? 'text-emerald-800 font-medium'
                      : 'text-amber-800'
                  }`}
                >
                  {outcomes?.securityNotificationSent ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600 mt-0.5" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 shrink-0 text-amber-600 mt-0.5" />
                  )}
                  <span>
                    {outcomes?.securityNotificationSent
                      ? `Security notification sent${outcomes.notificationProvider ? ` (${outcomes.notificationProvider})` : ''}`
                      : outcomes?.notificationDetail ||
                        'Security alert email not dispatched (transactional email provider not configured).'}
                  </span>
                </div>
              </div>

              <button
                type="button"
                onClick={handleClose}
                className="w-full bg-[#0B4D9B] hover:bg-[#083B78] text-white py-2.5 px-4 rounded-xl text-sm font-semibold transition-colors shadow-xs"
              >
                Return to Admin Login
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
