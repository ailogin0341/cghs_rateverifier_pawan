import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Eye,
  EyeOff,
  FileText,
  Hourglass,
  Lock,
  LogOut,
  RefreshCw,
  Search,
  Send,
  Shield,
  X,
  XCircle,
} from 'lucide-react';
import {
  ClaimPersonnelInfo,
  MedicalClaimItem,
  MedicalClaimStatus,
  MedicalClaimSummary,
  PendingBillStatus,
} from '../types/cghs';
import {
  normalizeClaimItemForClient,
  summarizeNormalizedClaims,
} from '../utils/claimStatus';
import { extractSafeApiError, safeParseJsonResponse } from '../utils/safeJson';

interface ClaimStatusPortalPageProps {
  onBackToLogin: () => void;
}

function formatInr(amount: number): string {
  return `₹${(Number(amount) || 0).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatClientLockoutDuration(retryAfterSeconds: number): string {
  const secs = Math.max(1, Math.ceil(Number(retryAfterSeconds) || 0));
  if (secs < 60) {
    return `${secs} second${secs === 1 ? '' : 's'}`;
  }
  const totalMinutes = Math.ceil(secs / 60);
  if (totalMinutes >= 60) {
    const hours = Math.floor(totalMinutes / 60);
    const remMinutes = totalMinutes % 60;
    if (remMinutes === 0) {
      return `${hours} hour${hours === 1 ? '' : 's'}`;
    }
    return `${hours} hour${hours === 1 ? '' : 's'} ${remMinutes} minute${
      remMinutes === 1 ? '' : 's'
    }`;
  }
  return `${totalMinutes} minute${totalMinutes === 1 ? '' : 's'}`;
}

function buildClientLockoutMsg(retryAfterSeconds: number): string {
  return `Too many unsuccessful attempts. Your claim status verification has been temporarily blocked. Please try again after ${formatClientLockoutDuration(
    retryAfterSeconds
  )}.`;
}

function ClaimStatusIndicator({ status }: { status: MedicalClaimStatus }) {
  if (status === 'Passed') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200 whitespace-nowrap">
        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
        <span>Passed</span>
      </span>
    );
  }
  if (status === 'Partially Passed') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200 whitespace-nowrap">
        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
        <span>Partially Passed</span>
      </span>
    );
  }
  if (status === 'Accepted by Unit') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200 whitespace-nowrap">
        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
        <span>Accepted by Unit</span>
      </span>
    );
  }
  if (status === 'Forwarded') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-blue-50 text-blue-800 border border-blue-200 whitespace-nowrap">
        <Send className="w-3.5 h-3.5 text-blue-700 shrink-0" />
        <span>Forwarded</span>
      </span>
    );
  }
  if (status === 'Pending Verification') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-orange-50 text-orange-800 border border-orange-200 whitespace-nowrap">
        <Clock className="w-3.5 h-3.5 text-orange-700 shrink-0" />
        <span>Pending Verification</span>
      </span>
    );
  }
  if (status === 'Under Process') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-slate-100 text-slate-800 border border-slate-300 whitespace-nowrap">
        <Hourglass className="w-3.5 h-3.5 text-slate-700 shrink-0" />
        <span>Under Process</span>
      </span>
    );
  }
  if (status === 'Rejected') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-red-50 text-red-800 border border-red-200 whitespace-nowrap">
        <XCircle className="w-3.5 h-3.5 text-red-700 shrink-0" />
        <span>Rejected</span>
      </span>
    );
  }
  if (status === 'Returned') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-red-50 text-red-800 border border-red-200 whitespace-nowrap">
        <XCircle className="w-3.5 h-3.5 text-red-700 shrink-0" />
        <span>Returned</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-amber-50 text-amber-900 border border-amber-200 whitespace-nowrap">
      <Clock className="w-3.5 h-3.5 text-amber-700 shrink-0" />
      <span>Pending</span>
    </span>
  );
}

function PendingStatusBadge({ status }: { status: PendingBillStatus }) {
  if (status === 'Not-Passed') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-orange-50 text-orange-900 border border-orange-200 whitespace-nowrap">
        <AlertCircle className="w-3.5 h-3.5 text-orange-700 shrink-0" />
        <span>Not Passed</span>
      </span>
    );
  }
  if (status === 'Passed') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200 whitespace-nowrap">
        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
        <span>Passed</span>
      </span>
    );
  }
  if (status === 'Accepted by Unit') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200 whitespace-nowrap">
        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
        <span>Accepted by Unit</span>
      </span>
    );
  }
  if (status === 'Forwarded') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-blue-50 text-blue-800 border border-blue-200 whitespace-nowrap">
        <Send className="w-3.5 h-3.5 text-blue-700 shrink-0" />
        <span>Forwarded</span>
      </span>
    );
  }
  if (status === 'Pending Verification') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-orange-50 text-orange-800 border border-orange-200 whitespace-nowrap">
        <Clock className="w-3.5 h-3.5 text-orange-700 shrink-0" />
        <span>Pending Verification</span>
      </span>
    );
  }
  if (status === 'Under Process') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-slate-100 text-slate-800 border border-slate-300 whitespace-nowrap">
        <Hourglass className="w-3.5 h-3.5 text-slate-700 shrink-0" />
        <span>Under Process</span>
      </span>
    );
  }
  if (status === 'Rejected') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-red-50 text-red-800 border border-red-200 whitespace-nowrap">
        <XCircle className="w-3.5 h-3.5 text-red-700 shrink-0" />
        <span>Rejected</span>
      </span>
    );
  }
  if (status === 'Returned') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-red-50 text-red-800 border border-red-200 whitespace-nowrap">
        <XCircle className="w-3.5 h-3.5 text-red-700 shrink-0" />
        <span>Returned</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-amber-50 text-amber-900 border border-amber-200 whitespace-nowrap">
      <Clock className="w-3.5 h-3.5 text-amber-700 shrink-0" />
      <span>Pending</span>
    </span>
  );
}

function getClaimDisplayDetails(bill: MedicalClaimItem): {
  status: MedicalClaimStatus;
  remainingAmount: number;
  remarks: string;
} {
  const claimed = Math.round(Math.max(0, Number(bill.amountClaimed) || 0) * 100) / 100;
  const existingRemarks = (bill.remarks || '').trim();

  if (bill.sourceType === 'writer') {
    const isReturned =
      bill.claimStatus === 'Returned' || bill.writerStatus === 'Returned';
    return {
      status: bill.claimStatus,
      remainingAmount: isReturned ? 0 : claimed,
      remarks: existingRemarks || '-',
    };
  }

  const passed = Math.round(Math.max(0, Number(bill.amountPassed) || 0) * 100) / 100;
  const remaining = Math.round(Math.max(0, claimed - passed) * 100) / 100;

  if (passed > 0 && remaining === 0) {
    const remarks =
      !existingRemarks || /^passed$/i.test(existingRemarks)
        ? 'Passed'
        : `Passed — ${existingRemarks}`;
    return {
      status: 'Passed',
      remainingAmount: 0,
      remarks,
    };
  }

  if (passed > 0 && passed < claimed) {
    return {
      status: 'Partially Passed',
      remainingAmount: remaining,
      remarks: existingRemarks || '-',
    };
  }

  return {
    status: bill.claimStatus,
    remainingAmount: bill.pendingOrNotPassedAmount,
    remarks: existingRemarks || '-',
  };
}

export function ClaimStatusPortalPage({ onBackToLogin }: ClaimStatusPortalPageProps) {
  const [cisfNo, setCisfNo] = useState('');
  const [accountNo, setAccountNo] = useState('');
  const [showAccount, setShowAccount] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [cisfValidationErr, setCisfValidationErr] = useState<string | null>(null);
  const [accountValidationErr, setAccountValidationErr] = useState<string | null>(null);
  const [lockedCisfNo, setLockedCisfNo] = useState('');
  const [lockoutRemainingSec, setLockoutRemainingSec] = useState(0);
  const [lockoutPrefix, setLockoutPrefix] = useState('');

  const isCurrentCisfLocked = Boolean(
    lockedCisfNo && lockedCisfNo === cisfNo && lockoutRemainingSec > 0
  );

  // Verification session is kept strictly in React memory (never localStorage or URL)
  const [sessionToken, setSessionToken] = useState('');
  const [expiresAt, setExpiresAt] = useState(0);
  const [remainingSec, setRemainingSec] = useState(0);

  const [personnel, setPersonnel] = useState<ClaimPersonnelInfo | null>(null);
  const [summary, setSummary] = useState<MedicalClaimSummary | null>(null);
  const [claims, setClaims] = useState<MedicalClaimItem[]>([]);

  const [selectedClaim, setSelectedClaim] = useState<MedicalClaimItem | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [showPendingSection, setShowPendingSection] = useState(false);

  const clearSession = (reason?: string) => {
    setSessionToken('');
    setExpiresAt(0);
    setRemainingSec(0);
    setPersonnel(null);
    setSummary(null);
    setClaims([]);
    setSelectedClaim(null);
    setShowPendingSection(false);
    setAccountNo('');
    setCisfValidationErr(null);
    setAccountValidationErr(null);
    if (reason) setErrorMsg(reason);
  };

  useEffect(() => {
    if (sessionToken || !/^\d{9}$/.test(cisfNo)) return;
    let cancelled = false;
    const syncLockoutStatus = async () => {
      try {
        const resp = await fetch(
          `/api/claims/verify-status?cisfNo=${encodeURIComponent(cisfNo)}`,
          { cache: 'no-store' }
        );
        const { data, isJson } = await safeParseJsonResponse<{
          ok?: boolean;
          locked?: boolean;
          retryAfterSeconds?: number;
          error?: string;
        }>(resp);
        if (cancelled || !resp.ok || !isJson || !data) return;
        const retrySec = Math.max(0, Number(data.retryAfterSeconds) || 0);
        if (data.locked && retrySec > 0) {
          setLockedCisfNo(cisfNo);
          setLockoutPrefix('');
          setLockoutRemainingSec(retrySec);
          setErrorMsg(data.error || buildClientLockoutMsg(retrySec));
        } else {
          setLockedCisfNo('');
          setLockoutPrefix('');
          setLockoutRemainingSec(0);
        }
      } catch {
        // Ignore transient status precheck errors
      }
    };
    void syncLockoutStatus();
    return () => {
      cancelled = true;
    };
  }, [sessionToken, cisfNo]);

  useEffect(() => {
    if (sessionToken || lockoutRemainingSec <= 0) return;
    const timer = window.setInterval(() => {
      setLockoutRemainingSec((prev) => {
        if (prev <= 1) {
          setLockedCisfNo('');
          setLockoutPrefix('');
          setErrorMsg(null);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [sessionToken, lockoutRemainingSec]);

  useEffect(() => {
    if (!sessionToken || !expiresAt) {
      setRemainingSec(0);
      return;
    }

    const updateTick = () => {
      const diff = Math.max(0, expiresAt - Math.floor(Date.now() / 1000));
      setRemainingSec(diff);
      if (diff <= 0) {
        clearSession('Your verification session expired. Please verify your details again.');
      }
    };

    updateTick();
    const timer = window.setInterval(updateTick, 1000);
    return () => window.clearInterval(timer);
  }, [sessionToken, expiresAt]);

  const handleCisfChange = (rawValue: string) => {
    const digitsOnly = rawValue.replace(/\D/g, '').slice(0, 9);
    if (digitsOnly !== cisfNo) {
      if (lockedCisfNo && digitsOnly !== lockedCisfNo) {
        setLockedCisfNo('');
        setLockoutRemainingSec(0);
        setLockoutPrefix('');
      }
      setErrorMsg(null);
    }
    setCisfNo(digitsOnly);
    if (digitsOnly.length === 9) {
      setCisfValidationErr(null);
    }
  };

  const handleAccountChange = (rawValue: string) => {
    const digitsOnly = rawValue.replace(/\D/g, '').slice(0, 4);
    setAccountNo(digitsOnly);
    if (digitsOnly.length === 4) {
      setAccountValidationErr(null);
    }
  };

  const handleVerifySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isCurrentCisfLocked) {
      setErrorMsg(`${lockoutPrefix}${buildClientLockoutMsg(lockoutRemainingSec)}`);
      return;
    }

    setErrorMsg(null);
    const isCisfValid = /^\d{9}$/.test(cisfNo);
    const isAccountValid = /^\d{4}$/.test(accountNo);

    setCisfValidationErr(isCisfValid ? null : 'CISF Number must contain exactly 9 digits.');
    setAccountValidationErr(
      isAccountValid
        ? null
        : 'Last 4 Digits of Bank Account No. must contain exactly 4 numeric digits.'
    );

    if (!isCisfValid || !isAccountValid) {
      return;
    }

    setVerifying(true);
    try {
      const resp = await fetch('/api/claims/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cisfNo,
          accountLast4: accountNo,
        }),
      });

      const { data: parsedData, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        error?: string;
        locked?: boolean;
        attemptsUsed?: number;
        maxAttempts?: number;
        retryAfterSeconds?: number;
        sessionToken?: string;
        expiresAt?: number;
        personnel?: ClaimPersonnelInfo;
        summary?: MedicalClaimSummary;
        claims?: MedicalClaimItem[];
      }>(resp);
      const data = parsedData ?? {};

      if (!resp.ok || !isJson || !data.ok || !data.sessionToken) {
        const retrySec = Math.max(0, Number(data.retryAfterSeconds) || 0);
        if (resp.status === 429 && retrySec > 0) {
          const prefix =
            typeof data.attemptsUsed === 'number' && typeof data.maxAttempts === 'number'
              ? `Invalid CISF Number or Bank Account last 4 digits combination. (${data.attemptsUsed}/${data.maxAttempts} attempts used.) `
              : '';
          setLockedCisfNo(cisfNo);
          setLockoutPrefix(prefix);
          setLockoutRemainingSec(retrySec);
          setErrorMsg(data.error || `${prefix}${buildClientLockoutMsg(retrySec)}`);
        } else {
          setErrorMsg(
            extractSafeApiError(
              resp,
              data,
              rawText,
              'Invalid CISF Number or Bank Account last 4 digits combination.'
            )
          );
        }
        return;
      }

      // Immediately wipe raw Account No. input from component state once verified
      const normalizedClaims = (Array.isArray(data.claims) ? data.claims : []).map(
        normalizeClaimItemForClient
      );
      setLockedCisfNo('');
      setLockoutRemainingSec(0);
      setLockoutPrefix('');
      setErrorMsg(null);
      setCisfValidationErr(null);
      setAccountValidationErr(null);
      setAccountNo('');
      setShowAccount(false);
      setShowPendingSection(false);
      setSessionToken(data.sessionToken);
      setExpiresAt(Number(data.expiresAt) || 0);
      setPersonnel(data.personnel || null);
      setSummary(summarizeNormalizedClaims(normalizedClaims));
      setClaims(normalizedClaims);
    } catch {
      setErrorMsg('Unable to reach the verification service. Please try again.');
    } finally {
      setVerifying(false);
    }
  };

  const handleRefreshClaims = useCallback(
    async (silent = false) => {
      if (!sessionToken) return;
      if (!silent) {
        setRefreshing(true);
        setErrorMsg(null);
      }
      try {
        const resp = await fetch('/api/claims/me', {
          headers: { Authorization: `Bearer ${sessionToken}` },
          cache: 'no-store',
        });
        const { data: parsedData, rawText, isJson } = await safeParseJsonResponse<{
          ok?: boolean;
          error?: string;
          expiresAt?: number;
          personnel?: ClaimPersonnelInfo;
          summary?: MedicalClaimSummary;
          claims?: MedicalClaimItem[];
        }>(resp);
        const data = parsedData ?? {};
        if (resp.status === 401) {
          clearSession(data.error || 'Session expired. Please verify again.');
          return;
        }
        if (!resp.ok || !isJson || !data.ok) {
          if (!silent) {
            setErrorMsg(
              extractSafeApiError(resp, data, rawText, 'Unable to refresh claim status.')
            );
          }
          return;
        }
        if (data.expiresAt) setExpiresAt(data.expiresAt);
        const normalizedClaims = (Array.isArray(data.claims) ? data.claims : []).map(
          normalizeClaimItemForClient
        );
        setPersonnel(data.personnel || null);
        setSummary(summarizeNormalizedClaims(normalizedClaims));
        setClaims(normalizedClaims);
        setSelectedClaim((prev) => {
          if (!prev) return null;
          const updated = normalizedClaims.find((c) => c.id && c.id === prev.id);
          return updated || prev;
        });
      } catch {
        if (!silent) {
          setErrorMsg('Unable to refresh claim status.');
        }
      } finally {
        if (!silent) {
          setRefreshing(false);
        }
      }
    },
    [sessionToken]
  );

  useEffect(() => {
    if (!sessionToken) return;
    const onRegisterUpdated = () => {
      void handleRefreshClaims(true);
    };
    window.addEventListener('cisf-claims-register-updated', onRegisterUpdated);
    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel('cisf-claims-analytics-sync');
        channel.onmessage = onRegisterUpdated;
      } catch {
        channel = null;
      }
    }
    return () => {
      window.removeEventListener('cisf-claims-register-updated', onRegisterUpdated);
      if (channel) {
        try {
          channel.close();
        } catch {
          // ignore close error
        }
      }
    };
  }, [sessionToken, handleRefreshClaims]);

  const handleSelectClaim = async (claim: MedicalClaimItem) => {
    setSelectedClaim(normalizeClaimItemForClient(claim));
    if (!sessionToken || !claim.id) return;

    setDetailLoading(true);
    try {
      const resp = await fetch(`/api/claims/me/${encodeURIComponent(claim.id)}`, {
        headers: { Authorization: `Bearer ${sessionToken}` },
      });
      if (resp.status === 401) {
        clearSession('Session expired. Please verify again.');
        return;
      }
      if (resp.ok) {
        const { data, isJson } = await safeParseJsonResponse<{
          ok?: boolean;
          claim?: MedicalClaimItem;
        }>(resp);
        if (isJson && data?.ok && data.claim) {
          setSelectedClaim(normalizeClaimItemForClient(data.claim));
        }
      }
    } catch {
      // Keep already-verified claim item visible on transient fetch error
    } finally {
      setDetailLoading(false);
    }
  };

  const countdownLabel = `${String(Math.floor(remainingSec / 60)).padStart(2, '0')}:${String(
    remainingSec % 60
  ).padStart(2, '0')}`;

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col">
      {/* Top Institutional Header */}
      <header className="bg-slate-900 text-white border-b border-slate-800 px-4 sm:px-6 py-3.5">
        <div className="max-w-5xl mx-auto flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 bg-blue-700 rounded-lg flex items-center justify-center shrink-0">
              <Shield className="w-5 h-5 text-white" />
            </div>
            <div className="min-w-0">
              <h1 className="font-display font-bold text-base sm:text-lg text-white truncate">
                Check Your Medical Claim Status
              </h1>
              <p className="text-xs text-slate-300 truncate">
                CISF Unit ASG Nagpur — Personnel Medical Claim Verification Portal
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {sessionToken && (
              <button
                type="button"
                onClick={() => clearSession()}
                className="border border-slate-700 bg-slate-800 hover:bg-red-700 text-slate-100 px-3 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap transition-colors"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Clear &amp; Exit</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                clearSession();
                onBackToLogin();
              }}
              className="border border-slate-700 bg-slate-800 hover:bg-slate-700 text-white px-3 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap transition-colors"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Staff Sign In</span>
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 px-4 sm:px-6 py-8">
        <div className="max-w-5xl mx-auto">
          {!sessionToken ? (
            /* Verification Card */
            <div className="max-w-lg mx-auto bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
              <div className="bg-slate-900 px-6 py-5 text-white border-b border-slate-800">
                <div className="flex items-center gap-2 text-blue-300 text-xs font-semibold mb-1">
                  <Lock className="w-3.5 h-3.5" />
                  <span>Secure Personnel Verification</span>
                </div>
                <h2 className="font-display text-xl font-bold text-white">
                  Check Your Medical Claim Status
                </h2>
                <p className="text-xs text-slate-300 mt-1 leading-relaxed">
                  No user account is required. Verify your identity using your CISF Number and the last 4 digits of your registered Bank Account Number.
                </p>
              </div>

              <form onSubmit={handleVerifySubmit} noValidate className="p-6 space-y-4">
                <div>
                  <label
                    htmlFor="claimCisfNo"
                    className="block text-sm font-medium text-slate-700 mb-1.5"
                  >
                    CISF No.
                  </label>
                  <input
                    id="claimCisfNo"
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    maxLength={9}
                    value={cisfNo}
                    onChange={(e) => handleCisfChange(e.target.value)}
                    placeholder="Enter 9-digit CISF Number"
                    autoComplete="off"
                    aria-invalid={Boolean(cisfValidationErr)}
                    className={`w-full px-3.5 py-2.5 text-sm border rounded-lg focus:ring-2 focus:ring-blue-600 focus:border-blue-600 outline-none text-slate-900 font-mono ${
                      cisfValidationErr ? 'border-red-400' : 'border-slate-300'
                    }`}
                  />
                  {cisfValidationErr && (
                    <p className="text-xs text-red-700 font-medium mt-1" role="alert">
                      {cisfValidationErr}
                    </p>
                  )}
                </div>

                <div>
                  <label
                    htmlFor="claimAccountNo"
                    className="block text-sm font-medium text-slate-700 mb-1.5"
                  >
                    Last 4 Digits of Bank Account No.
                  </label>
                  <div
                    className={`relative flex items-center border rounded-lg overflow-hidden focus-within:ring-2 focus-within:ring-blue-600 focus-within:border-blue-600 ${
                      accountValidationErr ? 'border-red-400' : 'border-slate-300'
                    } ${isCurrentCisfLocked ? 'bg-slate-100' : 'bg-white'}`}
                  >
                    <span
                      aria-hidden="true"
                      className="px-3.5 py-2.5 bg-slate-100 border-r border-slate-200 text-sm font-mono font-semibold text-slate-500 tracking-wider select-none shrink-0"
                    >
                      XXXXXXX
                    </span>
                    <input
                      id="claimAccountNo"
                      type={showAccount ? 'text' : 'password'}
                      inputMode="numeric"
                      pattern="[0-9]*"
                      maxLength={4}
                      value={accountNo}
                      onChange={(e) => handleAccountChange(e.target.value)}
                      disabled={isCurrentCisfLocked}
                      placeholder="Last 4 digits"
                      autoComplete="off"
                      aria-invalid={Boolean(accountValidationErr)}
                      className="w-full pl-3 pr-11 py-2.5 text-sm bg-transparent outline-none text-slate-900 font-mono tracking-widest disabled:bg-slate-100 disabled:text-slate-500"
                    />
                    <button
                      type="button"
                      onClick={() => setShowAccount((prev) => !prev)}
                      aria-label={showAccount ? 'Hide Last 4 Digits' : 'Show Last 4 Digits'}
                      className="absolute right-3 top-2.5 p-1 text-slate-400 hover:text-slate-600"
                    >
                      {showAccount ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                  {accountValidationErr && (
                    <p className="text-xs text-red-700 font-medium mt-1" role="alert">
                      {accountValidationErr}
                    </p>
                  )}
                  <p className="text-xs text-slate-500 mt-1">
                    Enter your 9-digit CISF No. and the last 4 digits of your registered Bank Account No. Details are used solely for identity verification, verified securely on the server and never saved in browser storage.
                  </p>
                </div>

                {(isCurrentCisfLocked || errorMsg) && (
                  <div
                    role="alert"
                    className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-800 text-sm p-3 rounded-lg"
                  >
                    <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                    <span>
                      {isCurrentCisfLocked
                        ? `${lockoutPrefix}${buildClientLockoutMsg(lockoutRemainingSec)}`
                        : errorMsg}
                    </span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={verifying || isCurrentCisfLocked}
                  className="w-full bg-blue-700 hover:bg-blue-800 disabled:opacity-60 disabled:cursor-not-allowed text-white py-2.5 px-4 rounded-lg text-sm font-semibold transition-colors flex items-center justify-center gap-2 whitespace-nowrap"
                >
                  <Search className="w-4 h-4" />
                  <span>
                    {verifying
                      ? 'Verifying Details...'
                      : isCurrentCisfLocked
                        ? 'Verification Temporarily Blocked'
                        : 'Check Claim Status'}
                  </span>
                </button>
              </form>
            </div>
          ) : (
            /* Authenticated Personnel Dashboard */
            <div className="space-y-6">
              {errorMsg && (
                <div
                  role="alert"
                  className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-800 text-sm p-3 rounded-lg"
                >
                  <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                  <span>{errorMsg}</span>
                </div>
              )}

              {/* Personnel Identity Header */}
              <div className="bg-white rounded-xl border border-slate-200 p-5 flex items-center justify-between flex-wrap gap-4">
                <div className="space-y-1">
                  <div className="text-xs font-semibold text-blue-700">
                    Verified Personnel Record
                  </div>
                  <h2 className="font-display text-xl font-bold text-slate-900">
                    {personnel?.name || 'CISF Personnel'}
                  </h2>
                  <div className="flex items-center flex-wrap gap-x-5 gap-y-1 text-sm text-slate-600">
                    <span>
                      CISF No.:{' '}
                      <strong className="font-mono text-slate-900">{personnel?.cisfNo || '-'}</strong>
                    </span>
                    <span>
                      Rank: <strong className="text-slate-900">{personnel?.rank || '-'}</strong>
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-3 flex-wrap">
                  <div className="text-xs text-slate-600 bg-slate-100 border border-slate-200 px-3 py-1.5 rounded-lg font-mono tabular-nums whitespace-nowrap">
                    Session: {countdownLabel}
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleRefreshClaims(false)}
                    disabled={refreshing}
                    className="border border-slate-300 hover:bg-slate-50 text-slate-700 px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                    <span>Refresh</span>
                  </button>
                </div>
              </div>

              {/* 4 Backend-Calculated Summary Cards */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="bg-white rounded-xl border border-slate-200 p-5">
                  <div className="text-xs font-medium text-slate-500">
                    Total Number of Medical Claims
                  </div>
                  <div className="mt-2 font-display text-2xl font-bold text-slate-900 tabular-nums">
                    {summary?.totalClaims ?? 0}
                  </div>
                  <div className="text-[11px] font-medium text-slate-600 mt-1 tabular-nums">
                    Master: {summary?.masterClaimsCount ?? 0} | Writer:{' '}
                    {summary?.writerClaimsCount ?? 0}
                  </div>
                </div>

                <div className="bg-white rounded-xl border border-slate-200 p-5">
                  <div className="text-xs font-medium text-slate-500">Total Amount Claimed</div>
                  <div className="mt-2 font-display text-2xl font-bold text-slate-900 tabular-nums">
                    {formatInr(summary?.totalClaimed ?? 0)}
                  </div>
                </div>

                <div className="bg-white rounded-xl border border-slate-200 p-5">
                  <div className="text-xs font-medium text-slate-500">Total Amount Passed</div>
                  <div className="mt-2 font-display text-2xl font-bold text-emerald-700 tabular-nums">
                    {formatInr(summary?.totalPassed ?? 0)}
                  </div>
                </div>

                <div className="bg-white rounded-xl border border-slate-200 p-5">
                  <div className="text-xs font-medium text-slate-500">
                    Total Amount Pending
                  </div>
                  <div className="mt-2 font-display text-2xl font-bold text-amber-700 tabular-nums">
                    {formatInr(summary?.totalPending ?? 0)}
                  </div>
                  <div className="text-[11px] text-slate-600 mt-1">
                    Claimed &minus; Passed
                  </div>
                </div>
              </div>

              {/* Dedicated Full-Width Medical Claim Details & Status Action Section */}
              <div className="bg-gradient-to-b from-blue-50/90 to-sky-50/70 rounded-xl border border-blue-300/90 px-5 py-5 sm:px-6 shadow-sm">
                <div className="flex flex-col items-center">
                  <div className="flex items-start sm:items-center gap-4 w-full sm:w-auto">
                    <div className="w-12 h-12 rounded-xl bg-blue-100/90 border border-blue-200/80 flex items-center justify-center shrink-0">
                      <FileText className="w-6 h-6 text-blue-700" />
                    </div>
                    <div className="hidden sm:block w-px h-11 bg-blue-200/90 shrink-0" aria-hidden="true" />
                    <div className="min-w-0">
                      <h3 className="font-display text-lg sm:text-xl font-bold text-slate-900 leading-snug">
                        Medical Claim Details &amp; Status
                      </h3>
                      <p className="text-sm text-slate-600 mt-0.5">
                        Click below to view your medical claims, pending amounts and processing status.
                      </p>
                    </div>
                  </div>

                  <div className="mt-4 w-full sm:w-auto flex justify-center">
                    <button
                      type="button"
                      onClick={() => setShowPendingSection((prev) => !prev)}
                      aria-expanded={showPendingSection}
                      aria-controls="pending-claims-breakdown-section"
                      className="w-full sm:w-auto bg-blue-700 hover:bg-blue-800 active:bg-blue-900 text-white px-6 py-2.5 rounded-lg text-sm font-semibold shadow-sm transition-colors inline-flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap"
                    >
                      <span>
                        {showPendingSection
                          ? 'Hide Medical Claim Details'
                          : 'View Medical Claim Details'}
                      </span>
                      {showPendingSection ? (
                        <ChevronUp className="w-4 h-4 shrink-0" />
                      ) : (
                        <ChevronDown className="w-4 h-4 shrink-0" />
                      )}
                    </button>
                  </div>
                </div>
              </div>

              {/* Clickable Complete Medical Claims Breakdown Section */}
              {showPendingSection && (
                <div
                  id="pending-claims-breakdown-section"
                  className="bg-white rounded-xl border border-amber-300 overflow-hidden shadow-sm"
                >
                  <div className="px-5 py-4 bg-amber-50/70 border-b border-amber-200 flex items-center justify-between flex-wrap gap-3">
                    <div>
                      <h3 className="font-display font-bold text-slate-900 text-base">
                        Medical Claims &ndash; Complete Status Breakdown
                      </h3>
                    </div>
                    <div className="flex items-center gap-4 flex-wrap">
                      <div className="flex items-center gap-3 flex-wrap text-[11px] font-medium text-slate-700">
                        <span className="inline-flex items-center gap-1.5">
                          <span className="w-3 h-3 rounded-xs bg-sky-100 border border-sky-300 inline-block" />
                          <span>Master Register (in Medical List)</span>
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                          <span className="w-3 h-3 rounded-xs bg-violet-100 border border-violet-300 inline-block" />
                          <span>Writer Application (Not yet in Medical List)</span>
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowPendingSection(false)}
                        className="border border-amber-300 bg-white hover:bg-amber-50 text-slate-700 px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap"
                      >
                        Close
                      </button>
                    </div>
                  </div>

                  <div className="overflow-x-auto">
                    <table className="w-full text-sm text-left border-collapse">
                      <thead className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-700">
                        <tr>
                          <th scope="col" className="px-4 py-3 whitespace-nowrap">
                            Sub-Bill No.
                          </th>
                          <th scope="col" className="px-4 py-3 min-w-[180px]">
                            Name of Hospital/Laboratory
                          </th>
                          <th scope="col" className="px-4 py-3 min-w-[160px]">
                            Patient Name &amp; Relation
                          </th>
                          <th scope="col" className="px-4 py-3 text-right whitespace-nowrap">
                            Amount Claimed
                          </th>
                          <th scope="col" className="px-4 py-3 text-right whitespace-nowrap">
                            Amount Passed
                          </th>
                          <th scope="col" className="px-4 py-3 text-right whitespace-nowrap">
                            Remaining Amount
                          </th>
                          <th scope="col" className="px-4 py-3 whitespace-nowrap">
                            Status
                          </th>
                          <th scope="col" className="px-4 py-3 min-w-[190px]">
                            Remarks
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200/70">
                        {claims.map((bill) => {
                          const display = getClaimDisplayDetails(bill);
                          const isWriterRow = bill.sourceType === 'writer';
                          const isReturnedRow = display.status === 'Returned';
                          return (
                            <tr
                              key={`claim-${bill.id || bill.srNo}-${bill.srNo}`}
                              onClick={() => void handleSelectClaim(bill)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  void handleSelectClaim(bill);
                                }
                              }}
                              tabIndex={0}
                              role="button"
                              aria-label={`View details for ${isWriterRow ? 'writer claim' : `sub-bill ${bill.subBillNo || bill.srNo}`}`}
                              className={`${
                                isWriterRow
                                  ? 'bg-violet-50/85 hover:bg-violet-100/80 focus:bg-violet-100'
                                  : 'bg-sky-50/80 hover:bg-sky-100/80 focus:bg-sky-100'
                              } focus:outline-none cursor-pointer transition-colors`}
                            >
                              <td className="px-4 py-3 font-mono font-semibold text-slate-900 whitespace-nowrap">
                                {isWriterRow ? '' : bill.subBillNo || '-'}
                              </td>
                              <td className="px-4 py-3 text-slate-800">
                                {bill.hospitalName ? bill.hospitalName : ''}
                              </td>
                              <td className="px-4 py-3 text-slate-800">
                                {bill.patientRelation || '-'}
                              </td>
                              <td className="px-4 py-3 text-right font-medium text-slate-900 tabular-nums whitespace-nowrap">
                                {formatInr(bill.amountClaimed)}
                              </td>
                              <td className="px-4 py-3 text-right font-semibold text-emerald-700 tabular-nums whitespace-nowrap">
                                {formatInr(bill.amountPassed)}
                              </td>
                              <td className="px-4 py-3 text-right tabular-nums whitespace-nowrap">
                                <div className="font-bold text-slate-900">
                                  {formatInr(display.remainingAmount)}
                                </div>
                                {bill.amountClassification !== 'None' && (
                                  <div
                                    className={`text-[11px] font-semibold ${
                                      bill.amountClassification === 'Not-Passed'
                                        ? 'text-orange-700'
                                        : bill.amountClassification === 'Returned'
                                          ? 'text-red-700'
                                          : 'text-amber-700'
                                    }`}
                                  >
                                    {bill.amountClassification === 'Not-Passed'
                                      ? 'Not Passed'
                                      : bill.amountClassification}
                                  </div>
                                )}
                              </td>
                              <td className="px-4 py-3">
                                <ClaimStatusIndicator status={display.status} />
                              </td>
                              <td
                                className={`px-4 py-3 text-xs max-w-xs ${
                                  isReturnedRow
                                    ? 'text-red-700 font-medium'
                                    : 'text-slate-700'
                                }`}
                              >
                                {display.remarks}
                              </td>
                            </tr>
                          );
                        })}
                        {claims.length === 0 && (
                          <tr>
                            <td
                              colSpan={8}
                              className="px-4 py-8 text-center text-sm text-slate-500"
                            >
                              No medical claims found in Master Register or Writer Applications.
                            </td>
                          </tr>
                        )}
                      </tbody>
                      {claims.length > 0 && (
                        <tfoot className="border-t-2 border-slate-200 text-xs">
                          <tr className="bg-sky-50/90 font-semibold text-slate-900">
                            <td colSpan={3} className="px-4 py-2.5">
                              Official Master Register Totals ({summary?.masterClaimsCount ?? 0} claim
                              {(summary?.masterClaimsCount ?? 0) === 1 ? '' : 's'})
                            </td>
                            <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap">
                              {formatInr(summary?.totalClaimed ?? 0)}
                            </td>
                            <td className="px-4 py-2.5 text-right text-emerald-700 tabular-nums whitespace-nowrap">
                              {formatInr(summary?.totalPassed ?? 0)}
                            </td>
                            <td className="px-4 py-2.5 text-right text-amber-800 tabular-nums whitespace-nowrap">
                              {formatInr(summary?.totalPending ?? 0)}
                            </td>
                            <td colSpan={2} className="px-4 py-2.5 text-[11px] font-normal text-slate-600">
                              Official Master Register calculations (returned claims excluded)
                            </td>
                          </tr>
                          {(summary?.writerClaimsCount ?? 0) > 0 && (
                            <tr className="bg-violet-50/90 font-semibold text-violet-950 border-t border-violet-200/80">
                              <td colSpan={3} className="px-4 py-2.5">
                                Writer-Forwarded Active Amounts ({summary?.writerPendingCount ?? 0} active
                                {(summary?.writerReturnedCount ?? 0) > 0
                                  ? `, ${summary?.writerReturnedCount} returned excluded`
                                  : ''}
                                )
                              </td>
                              <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap">
                                {formatInr(summary?.writerPendingAmount ?? 0)}
                              </td>
                              <td className="px-4 py-2.5 text-right text-slate-600 tabular-nums whitespace-nowrap">
                                {formatInr(0)}
                              </td>
                              <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap">
                                {formatInr(summary?.writerPendingAmount ?? 0)}
                              </td>
                              <td colSpan={2} className="px-4 py-2.5 text-[11px] font-normal text-violet-800">
                                Not yet in Master Register (kept separate from official totals)
                              </td>
                            </tr>
                          )}
                        </tfoot>
                      )}
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </main>

      {/* Individual Claim Details Modal */}
      {selectedClaim && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4"
          onClick={() => setSelectedClaim(null)}
        >
          <div
            className="bg-white rounded-xl border border-slate-200 shadow-xl max-w-lg w-full overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 bg-slate-900 text-white flex items-center justify-between">
              <div className="flex items-center gap-2">
                <FileText className="w-4 h-4 text-blue-300" />
                <h3 className="font-display font-bold text-base">
                  Claim #{selectedClaim.srNo} Details
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSelectedClaim(null)}
                aria-label="Close claim details"
                className="p-1 text-slate-300 hover:text-white rounded"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              {detailLoading && (
                <div className="text-xs text-blue-700 font-medium">
                  Refreshing latest claim details...
                </div>
              )}

              {(() => {
                const selectedDisplay = getClaimDisplayDetails(selectedClaim);
                return (
                  <>
                    <div className="flex items-center justify-between gap-3 pb-3 border-b border-slate-100">
                      <div>
                        <div className="text-xs text-slate-500">Personnel</div>
                        <div className="font-semibold text-slate-900 text-sm">
                          {selectedClaim.personnelName}
                        </div>
                        <div className="text-xs text-slate-600">
                          {selectedClaim.rank} &middot; CISF No.{' '}
                          <span className="font-mono">{selectedClaim.cisfNo}</span>
                        </div>
                      </div>
                      <ClaimStatusIndicator status={selectedDisplay.status} />
                    </div>

                    <div className="grid grid-cols-3 gap-3">
                      <div className="bg-slate-50 border border-slate-200 rounded-lg p-3">
                        <div className="text-[11px] text-slate-500">Amount Claimed</div>
                        <div className="font-bold text-slate-900 text-sm mt-1 tabular-nums">
                          {formatInr(selectedClaim.amountClaimed)}
                        </div>
                      </div>
                      <div className="bg-emerald-50/60 border border-emerald-200 rounded-lg p-3">
                        <div className="text-[11px] text-emerald-700">Amount Passed</div>
                        <div className="font-bold text-emerald-800 text-sm mt-1 tabular-nums">
                          {formatInr(selectedClaim.amountPassed)}
                        </div>
                      </div>
                      <div className="bg-amber-50/60 border border-amber-200 rounded-lg p-3">
                        <div className="text-[11px] text-amber-800">
                          Remaining Amount
                        </div>
                        <div className="font-bold text-amber-900 text-sm mt-1 tabular-nums">
                          {formatInr(selectedDisplay.remainingAmount)}
                        </div>
                        {selectedClaim.amountClassification !== 'None' && (
                          <div
                            className={`text-[10px] font-semibold mt-0.5 ${
                              selectedClaim.amountClassification === 'Not-Passed'
                                ? 'text-orange-700'
                                : selectedClaim.amountClassification === 'Returned'
                                  ? 'text-red-700'
                                  : 'text-amber-700'
                            }`}
                          >
                            {selectedClaim.amountClassification === 'Not-Passed'
                              ? 'Not Passed'
                              : selectedClaim.amountClassification}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg text-xs">
                      <div className="flex justify-between gap-4 px-3.5 py-2.5">
                        <span className="text-slate-500">Sub-Bill No. (R/NO)</span>
                        <span className="font-medium text-slate-900 font-mono">
                          {selectedClaim.sourceType === 'writer'
                            ? ''
                            : selectedClaim.subBillNo || '-'}
                        </span>
                      </div>
                      <div className="flex justify-between gap-4 px-3.5 py-2.5">
                        <span className="text-slate-500">Patient Name &amp; Relation</span>
                        <span className="font-medium text-slate-900 text-right">
                          {selectedClaim.patientRelation || '-'}
                        </span>
                      </div>
                      <div className="flex justify-between gap-4 px-3.5 py-2.5 items-center">
                        <span className="text-slate-500">Remaining Amount Status</span>
                        <PendingStatusBadge status={selectedClaim.pendingStatus} />
                      </div>
                      <div className="flex justify-between gap-4 px-3.5 py-2.5">
                        <span className="text-slate-500">Claim Reference</span>
                        <span className="font-medium text-slate-900 font-mono">
                          {selectedClaim.sourceType === 'writer'
                            ? selectedClaim.claimRef || `Coy Forwarded (${selectedClaim.writerCoy || 'Unit'})`
                            : selectedClaim.claimRef || `Register Row #${selectedClaim.sourceRow}`}
                        </span>
                      </div>
                      {selectedClaim.hospitalName && (
                        <div className="flex justify-between gap-4 px-3.5 py-2.5">
                          <span className="text-slate-500">Hospital / Facility</span>
                          <span className="font-medium text-slate-900 text-right">
                            {selectedClaim.hospitalName}
                          </span>
                        </div>
                      )}
                      <div className="flex justify-between gap-4 px-3.5 py-2.5">
                        <span className="text-slate-500">Remarks</span>
                        <span
                          className={`font-medium text-right ${
                            selectedDisplay.status === 'Returned'
                              ? 'text-red-700'
                              : 'text-slate-900'
                          }`}
                        >
                          {selectedDisplay.remarks}
                        </span>
                      </div>
                <div className="flex justify-between gap-4 px-3.5 py-2.5">
                  <span className="text-slate-500">Last Updated</span>
                  <span className="font-medium text-slate-700 tabular-nums">
                    {selectedClaim.updatedAt
                      ? new Date(selectedClaim.updatedAt).toLocaleString('en-IN')
                      : '-'}
                  </span>
                </div>
              </div>
                  </>
                );
              })()}

              <div className="flex justify-end pt-1">
                <button
                  type="button"
                  onClick={() => setSelectedClaim(null)}
                  className="bg-slate-900 hover:bg-slate-800 text-white px-4 py-2 rounded-lg text-xs font-semibold whitespace-nowrap"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
