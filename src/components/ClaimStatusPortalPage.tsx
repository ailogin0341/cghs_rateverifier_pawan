import React, { useEffect, useState } from 'react';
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

interface ClaimStatusPortalPageProps {
  onBackToLogin: () => void;
}

function formatInr(amount: number): string {
  return `₹${(Number(amount) || 0).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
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
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-blue-50 text-blue-800 border border-blue-200 whitespace-nowrap">
        <Clock className="w-3.5 h-3.5 text-blue-700 shrink-0" />
        <span>Partially Passed</span>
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
        <span>Not-Passed</span>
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
  return (
    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-amber-50 text-amber-900 border border-amber-200 whitespace-nowrap">
      <Clock className="w-3.5 h-3.5 text-amber-700 shrink-0" />
      <span>Pending</span>
    </span>
  );
}

export function ClaimStatusPortalPage({ onBackToLogin }: ClaimStatusPortalPageProps) {
  const [cisfNo, setCisfNo] = useState('');
  const [accountNo, setAccountNo] = useState('');
  const [showAccount, setShowAccount] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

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
    if (reason) setErrorMsg(reason);
  };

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

  const handleVerifySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const cleanCisf = cisfNo.trim();
    const cleanAccount = accountNo.trim();
    if (!/^\d{9}$/.test(cleanCisf) || !/^\d{11}$/.test(cleanAccount)) {
      setErrorMsg('Invalid CISF No. or Account No.');
      return;
    }

    setVerifying(true);
    try {
      const resp = await fetch('/api/claims/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cisfNo: cleanCisf,
          accountNo: cleanAccount,
        }),
      });

      const data = (await resp.json()) as {
        ok?: boolean;
        error?: string;
        sessionToken?: string;
        expiresAt?: number;
        personnel?: ClaimPersonnelInfo;
        summary?: MedicalClaimSummary;
        claims?: MedicalClaimItem[];
      };

      if (!resp.ok || !data.ok || !data.sessionToken) {
        setErrorMsg(
          data.error || 'Record Not Found. Please Contact Your Unit Administrator.'
        );
        return;
      }

      // Immediately wipe raw Account No. input from component state once verified
      setAccountNo('');
      setShowAccount(false);
      setShowPendingSection(false);
      setSessionToken(data.sessionToken);
      setExpiresAt(Number(data.expiresAt) || 0);
      setPersonnel(data.personnel || null);
      setSummary(data.summary || null);
      setClaims(Array.isArray(data.claims) ? data.claims : []);
    } catch {
      setErrorMsg('Unable to reach the verification service. Please try again.');
    } finally {
      setVerifying(false);
    }
  };

  const handleRefreshClaims = async () => {
    if (!sessionToken) return;
    setRefreshing(true);
    setErrorMsg(null);
    try {
      const resp = await fetch('/api/claims/me', {
        headers: { Authorization: `Bearer ${sessionToken}` },
      });
      const data = (await resp.json()) as {
        ok?: boolean;
        error?: string;
        expiresAt?: number;
        personnel?: ClaimPersonnelInfo;
        summary?: MedicalClaimSummary;
        claims?: MedicalClaimItem[];
      };
      if (resp.status === 401) {
        clearSession(data.error || 'Session expired. Please verify again.');
        return;
      }
      if (!resp.ok || !data.ok) {
        setErrorMsg(data.error || 'Unable to refresh claim status.');
        return;
      }
      if (data.expiresAt) setExpiresAt(data.expiresAt);
      setPersonnel(data.personnel || null);
      setSummary(data.summary || null);
      setClaims(Array.isArray(data.claims) ? data.claims : []);
    } catch {
      setErrorMsg('Unable to refresh claim status.');
    } finally {
      setRefreshing(false);
    }
  };

  const handleSelectClaim = async (claim: MedicalClaimItem) => {
    setSelectedClaim(claim);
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
        const data = (await resp.json()) as { ok?: boolean; claim?: MedicalClaimItem };
        if (data.ok && data.claim) {
          setSelectedClaim(data.claim);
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
                  No user account is required. Verify your identity using your CISF Number and bank Account Number.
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
                    value={cisfNo}
                    onChange={(e) => setCisfNo(e.target.value)}
                    placeholder="Enter 9-digit CISF Number"
                    autoComplete="off"
                    className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 focus:border-blue-600 outline-none text-slate-900 font-mono"
                  />
                </div>

                <div>
                  <label
                    htmlFor="claimAccountNo"
                    className="block text-sm font-medium text-slate-700 mb-1.5"
                  >
                    Account No.
                  </label>
                  <div className="relative">
                    <input
                      id="claimAccountNo"
                      type={showAccount ? 'text' : 'password'}
                      inputMode="numeric"
                      value={accountNo}
                      onChange={(e) => setAccountNo(e.target.value)}
                      placeholder="Enter 11-digit Bank Account Number"
                      autoComplete="off"
                      className="w-full pl-3.5 pr-11 py-2.5 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 focus:border-blue-600 outline-none text-slate-900 font-mono"
                    />
                    <button
                      type="button"
                      onClick={() => setShowAccount((prev) => !prev)}
                      aria-label={showAccount ? 'Hide Account Number' : 'Show Account Number'}
                      className="absolute right-3 top-2.5 p-1 text-slate-400 hover:text-slate-600"
                    >
                      {showAccount ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                  <p className="text-xs text-slate-500 mt-1">
                    Enter exact 9-digit CISF No. and 11-digit Account No. (leading zeros preserved). Verified on the server and never saved in browser storage.
                  </p>
                </div>

                {errorMsg && (
                  <div
                    role="alert"
                    className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-800 text-sm p-3 rounded-lg"
                  >
                    <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                    <span>{errorMsg}</span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={verifying}
                  className="w-full bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white py-2.5 px-4 rounded-lg text-sm font-semibold transition-colors flex items-center justify-center gap-2 whitespace-nowrap"
                >
                  <Search className="w-4 h-4" />
                  <span>{verifying ? 'Verifying Details...' : 'Check Claim Status'}</span>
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
                    onClick={handleRefreshClaims}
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

                <button
                  type="button"
                  onClick={() => setShowPendingSection((prev) => !prev)}
                  aria-expanded={showPendingSection}
                  className={`text-left rounded-xl border p-5 transition-all cursor-pointer ${
                    showPendingSection
                      ? 'bg-amber-50/70 border-amber-400 ring-2 ring-amber-200'
                      : 'bg-white border-slate-200 hover:border-amber-400 hover:bg-amber-50/30'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-slate-600">
                      Total Amount Pending
                    </span>
                    <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-800">
                      {showPendingSection ? (
                        <>
                          <span>Hide</span>
                          <ChevronUp className="w-3.5 h-3.5" />
                        </>
                      ) : (
                        <>
                          <span>View Details</span>
                          <ChevronDown className="w-3.5 h-3.5" />
                        </>
                      )}
                    </span>
                  </div>
                  <div className="mt-2 font-display text-2xl font-bold text-amber-700 tabular-nums">
                    {formatInr(summary?.totalPending ?? 0)}
                  </div>
                  <div className="text-[11px] text-slate-600 mt-1">
                    Claimed &minus; Passed &middot; Click for Pending / Not-Passed breakup
                  </div>
                </button>
              </div>

              {/* Clickable Pending & Not-Passed Claim-Wise Breakdown Section */}
              {showPendingSection && (() => {
                const pendingBills = claims.filter((c) => c.includeInPendingSection);
                const pendingOnlyCount =
                  summary?.pendingOnlyCount ??
                  pendingBills.filter((c) => c.amountClassification === 'Pending').length;
                const notPassedOnlyCount =
                  summary?.notPassedOnlyCount ??
                  pendingBills.filter((c) => c.amountClassification === 'Not-Passed').length;
                const pendingOnlyAmount =
                  summary?.pendingOnlyAmount ??
                  pendingBills
                    .filter((c) => c.amountClassification === 'Pending')
                    .reduce((acc, c) => acc + c.pendingOrNotPassedAmount, 0);
                const notPassedOnlyAmount =
                  summary?.notPassedOnlyAmount ??
                  pendingBills
                    .filter((c) => c.amountClassification === 'Not-Passed')
                    .reduce((acc, c) => acc + c.pendingOrNotPassedAmount, 0);

                return (
                  <div className="bg-white rounded-xl border border-amber-300 overflow-hidden shadow-sm">
                    <div className="px-5 py-4 bg-amber-50/70 border-b border-amber-200 flex items-center justify-between flex-wrap gap-3">
                      <div>
                        <h3 className="font-display font-bold text-slate-900 text-base">
                          Pending &amp; Not-Passed Claims Breakdown
                        </h3>
                        <p className="text-xs text-slate-600 mt-0.5">
                          Bill-wise Pending ({pendingOnlyCount}:{' '}
                          <strong className="text-amber-900 tabular-nums">
                            {formatInr(pendingOnlyAmount)}
                          </strong>
                          ) &amp; Not-Passed ({notPassedOnlyCount}:{' '}
                          <strong className="text-orange-900 tabular-nums">
                            {formatInr(notPassedOnlyAmount)}
                          </strong>
                          ) claims. Fully passed and rejected bills are excluded.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowPendingSection(false)}
                        className="border border-amber-300 bg-white hover:bg-amber-50 text-slate-700 px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap"
                      >
                        Close
                      </button>
                    </div>

                    <div className="overflow-x-auto">
                      <table className="w-full text-sm text-left border-collapse">
                        <thead className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-700">
                          <tr>
                            <th scope="col" className="px-4 py-3">
                              Sub-Bill No.
                            </th>
                            <th scope="col" className="px-4 py-3">
                              Patient Name &amp; Relation
                            </th>
                            <th scope="col" className="px-4 py-3 text-right">
                              Amount Claimed
                            </th>
                            <th scope="col" className="px-4 py-3 text-right">
                              Amount Passed
                            </th>
                            <th scope="col" className="px-4 py-3 text-right">
                              Pending / Not-Passed Amount
                            </th>
                            <th scope="col" className="px-4 py-3">
                              Status
                            </th>
                            <th scope="col" className="px-4 py-3">
                              Remarks
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {pendingBills.map((bill) => (
                            <tr
                              key={`pending-${bill.id || bill.srNo}`}
                              onClick={() => void handleSelectClaim(bill)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  void handleSelectClaim(bill);
                                }
                              }}
                              tabIndex={0}
                              role="button"
                              aria-label={`View details for sub-bill ${bill.subBillNo || bill.srNo}`}
                              className="hover:bg-amber-50/50 focus:bg-amber-50 focus:outline-none cursor-pointer transition-colors"
                            >
                              <td className="px-4 py-3 font-mono font-semibold text-slate-900 whitespace-nowrap">
                                {bill.subBillNo || '-'}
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
                                  {formatInr(bill.pendingOrNotPassedAmount)}
                                </div>
                                <div
                                  className={`text-[11px] font-semibold ${
                                    bill.amountClassification === 'Not-Passed'
                                      ? 'text-orange-700'
                                      : 'text-amber-700'
                                  }`}
                                >
                                  {bill.amountClassification}
                                </div>
                              </td>
                              <td className="px-4 py-3">
                                <PendingStatusBadge status={bill.pendingStatus} />
                              </td>
                              <td className="px-4 py-3 text-xs text-slate-600 max-w-xs">
                                {bill.remarks || '-'}
                              </td>
                            </tr>
                          ))}
                          {pendingBills.length === 0 && (
                            <tr>
                              <td
                                colSpan={7}
                                className="px-4 py-8 text-center text-sm text-slate-500"
                              >
                                No pending or not-passed amounts remaining.
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                );
              })()}

              {/* Individual Medical Claims Table (Strictly 4 Required Columns) */}
              <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between flex-wrap gap-2">
                  <div>
                    <h3 className="font-display font-bold text-slate-900 text-base">
                      Individual Medical Claims
                    </h3>
                    <p className="text-xs text-slate-500">
                      Showing all {claims.length} claim{claims.length === 1 ? '' : 's'} separately. Click any row to view its details.
                    </p>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-sm text-left border-collapse">
                    <thead className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-700">
                      <tr>
                        <th scope="col" className="px-5 py-3 w-24">
                          Sr. No.
                        </th>
                        <th scope="col" className="px-5 py-3 text-right">
                          Amount Claimed
                        </th>
                        <th scope="col" className="px-5 py-3 text-right">
                          Amount Passed
                        </th>
                        <th scope="col" className="px-5 py-3">
                          Claim Status
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {claims.map((claim) => (
                        <tr
                          key={claim.id || claim.srNo}
                          onClick={() => void handleSelectClaim(claim)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              void handleSelectClaim(claim);
                            }
                          }}
                          tabIndex={0}
                          role="button"
                          aria-label={`View details for claim number ${claim.srNo}`}
                          className="hover:bg-blue-50/60 focus:bg-blue-50 focus:outline-none cursor-pointer transition-colors"
                        >
                          <td className="px-5 py-3.5 font-semibold text-slate-900 tabular-nums">
                            {claim.srNo}
                          </td>
                          <td className="px-5 py-3.5 text-right font-medium text-slate-900 tabular-nums">
                            {formatInr(claim.amountClaimed)}
                          </td>
                          <td className="px-5 py-3.5 text-right font-semibold text-emerald-700 tabular-nums">
                            {formatInr(claim.amountPassed)}
                          </td>
                          <td className="px-5 py-3.5">
                            <ClaimStatusIndicator status={claim.claimStatus} />
                          </td>
                        </tr>
                      ))}
                      {claims.length === 0 && (
                        <tr>
                          <td colSpan={4} className="px-5 py-8 text-center text-sm text-slate-500">
                            No individual claims available.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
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
                <ClaimStatusIndicator status={selectedClaim.claimStatus} />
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
                    {selectedClaim.amountClassification === 'Not-Passed'
                      ? 'Not-Passed Amount'
                      : 'Pending Amount'}
                  </div>
                  <div className="font-bold text-amber-900 text-sm mt-1 tabular-nums">
                    {selectedClaim.includeInPendingSection
                      ? formatInr(selectedClaim.pendingOrNotPassedAmount)
                      : formatInr(0)}
                  </div>
                </div>
              </div>

              <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg text-xs">
                <div className="flex justify-between gap-4 px-3.5 py-2.5">
                  <span className="text-slate-500">Sub-Bill No. (R/NO)</span>
                  <span className="font-medium text-slate-900 font-mono">
                    {selectedClaim.subBillNo || '-'}
                  </span>
                </div>
                <div className="flex justify-between gap-4 px-3.5 py-2.5">
                  <span className="text-slate-500">Patient Name &amp; Relation</span>
                  <span className="font-medium text-slate-900 text-right">
                    {selectedClaim.patientRelation || '-'}
                  </span>
                </div>
                <div className="flex justify-between gap-4 px-3.5 py-2.5 items-center">
                  <span className="text-slate-500">Pending / Not-Passed Status</span>
                  <PendingStatusBadge status={selectedClaim.pendingStatus} />
                </div>
                <div className="flex justify-between gap-4 px-3.5 py-2.5">
                  <span className="text-slate-500">Claim Reference</span>
                  <span className="font-medium text-slate-900 font-mono">
                    {selectedClaim.claimRef || `Register Row #${selectedClaim.sourceRow}`}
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
                  <span className="font-medium text-slate-900 text-right">
                    {selectedClaim.remarks || '-'}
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
