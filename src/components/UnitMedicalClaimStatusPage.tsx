import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Building2,
  Calendar,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Eye,
  FileText,
  Hourglass,
  IndianRupee,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Users,
  X,
  XCircle,
} from 'lucide-react';
import {
  CoyMedicalClaimDetailItem,
  CoyPersonnelClaimStatus,
  CoyPersonnelClaimSummaryRow,
  ToastType,
  UnitMedicalClaimStatusResponse,
  User,
} from '../types/cghs';
import { inr } from '../utils/calculations';
import { extractSafeApiError, safeParseJsonResponse } from '../utils/safeJson';

interface UnitMedicalClaimStatusPageProps {
  currentUser: User;
  supabaseEnabled: boolean;
  sbFetch: (url: string, init?: RequestInit) => Promise<Response>;
  onToast: (msg: string, type?: ToastType) => void;
}

const PAGE_SIZE = 25;

function roundTwo(val: number): number {
  return Math.round((val + Number.EPSILON) * 100) / 100;
}

function PersonnelStatusBadge({ status }: { status: CoyPersonnelClaimStatus }) {
  if (status === 'Passed') {
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200 whitespace-nowrap">
        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
        <span>Passed</span>
      </span>
    );
  }
  if (status === 'Pending') {
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold bg-orange-50 text-orange-800 border border-orange-200 whitespace-nowrap">
        <Clock className="w-3.5 h-3.5 text-orange-700 shrink-0" />
        <span>Pending</span>
      </span>
    );
  }
  if (status === 'Under Review') {
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold bg-blue-50 text-blue-800 border border-blue-200 whitespace-nowrap">
        <Hourglass className="w-3.5 h-3.5 text-blue-700 shrink-0" />
        <span>Under Review</span>
      </span>
    );
  }
  if (status === 'Returned') {
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold bg-red-50 text-red-800 border border-red-200 whitespace-nowrap">
        <XCircle className="w-3.5 h-3.5 text-red-700 shrink-0" />
        <span>Returned</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center px-2.5 py-1 rounded-md text-xs font-semibold bg-slate-100 text-slate-700 border border-slate-300 whitespace-nowrap">
      <span>No Claims</span>
    </span>
  );
}

function ClaimDetailStatusBadge({ status }: { status: CoyMedicalClaimDetailItem['status'] }) {
  if (status === 'Passed') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200 whitespace-nowrap">
        <CheckCircle2 className="w-3 h-3 text-emerald-700" />
        <span>Passed</span>
      </span>
    );
  }
  if (status === 'Under Review') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold bg-blue-50 text-blue-800 border border-blue-200 whitespace-nowrap">
        <Hourglass className="w-3 h-3 text-blue-700" />
        <span>Under Review</span>
      </span>
    );
  }
  if (status === 'Returned') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold bg-red-50 text-red-800 border border-red-200 whitespace-nowrap">
        <XCircle className="w-3 h-3 text-red-700" />
        <span>Returned</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold bg-orange-50 text-orange-800 border border-orange-200 whitespace-nowrap">
      <Clock className="w-3 h-3 text-orange-700" />
      <span>Pending</span>
    </span>
  );
}

export function UnitMedicalClaimStatusPage({
  currentUser,
  supabaseEnabled,
  sbFetch,
  onToast,
}: UnitMedicalClaimStatusPageProps) {
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [selectedYear, setSelectedYear] = useState<string>('all');
  const [coyFilter, setCoyFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | CoyPersonnelClaimStatus>('all');
  const [currentPage, setCurrentPage] = useState(1);

  const [dashboardData, setDashboardData] = useState<UnitMedicalClaimStatusResponse | null>(null);
  const [detailPersonnel, setDetailPersonnel] = useState<CoyPersonnelClaimSummaryRow | null>(null);

  const isAuthorizedStaff =
    (currentUser.role === 'admin' || currentUser.role === 'user') &&
    currentUser.status === 'active';

  const loadUnitStatus = useCallback(
    async (silent = false) => {
      if (!supabaseEnabled || !isAuthorizedStaff) {
        setLoading(false);
        return;
      }
      if (!silent) setLoading(true);
      setErrorMsg(null);
      try {
        const resp = await sbFetch(
          `/api/claims/unit-claim-status?year=${encodeURIComponent(selectedYear)}`,
          { cache: 'no-store' }
        );
        const { data, rawText, isJson } =
          await safeParseJsonResponse<UnitMedicalClaimStatusResponse & { error?: string }>(resp);

        if (!resp.ok || !isJson || !data?.ok) {
          const errText = extractSafeApiError(
            resp,
            data,
            rawText,
            'Unable to load Unit medical claim status.'
          );
          if (!silent) {
            setErrorMsg(errText);
            onToast(errText, 'error');
          }
          return;
        }
        setDashboardData(data);
        setDetailPersonnel((prev) => {
          if (!prev) return null;
          return data.personnel.find((p) => p.cisfNo === prev.cisfNo) || null;
        });
      } catch {
        if (!silent) {
          setErrorMsg('Network error while loading Unit medical claim status.');
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [supabaseEnabled, isAuthorizedStaff, selectedYear, sbFetch, onToast]
  );

  useEffect(() => {
    void loadUnitStatus(false);
  }, [loadUnitStatus]);

  // Auto-sync when Unit Nominal Roll, Coy Nominal Roll, or Master Claim Register updates
  useEffect(() => {
    if (!supabaseEnabled || !isAuthorizedStaff) return;

    const refreshSilent = () => {
      void loadUnitStatus(true);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        refreshSilent();
      }
    };

    window.addEventListener('cisf:nominal-roll-updated', refreshSilent);
    window.addEventListener('cisf-claims-register-updated', refreshSilent);
    window.addEventListener('focus', refreshSilent);
    document.addEventListener('visibilitychange', onVisibilityChange);

    let bcNom: BroadcastChannel | null = null;
    let bcClaims: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        bcNom = new BroadcastChannel('cisf-nominal-roll');
        bcNom.onmessage = () => refreshSilent();
      } catch {
        // ignore
      }
      try {
        bcClaims = new BroadcastChannel('cisf-claims-analytics-sync');
        bcClaims.onmessage = () => refreshSilent();
      } catch {
        // ignore
      }
    }

    const pollTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        refreshSilent();
      }
    }, 20000);

    return () => {
      window.clearInterval(pollTimer);
      window.removeEventListener('cisf:nominal-roll-updated', refreshSilent);
      window.removeEventListener('cisf-claims-register-updated', refreshSilent);
      window.removeEventListener('focus', refreshSilent);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (bcNom) bcNom.close();
      if (bcClaims) bcClaims.close();
    };
  }, [supabaseEnabled, isAuthorizedStaff, loadUnitStatus]);

  // Reset Coy filter safely if the selected Coy no longer exists in nominal roll data
  useEffect(() => {
    if (coyFilter === 'all' || !dashboardData) return;
    if (!dashboardData.availableCoys.includes(coyFilter)) {
      setCoyFilter('all');
    }
  }, [coyFilter, dashboardData]);

  const filteredPersonnel = useMemo(() => {
    const rows = dashboardData?.personnel || [];
    const q = searchQuery.trim().toLowerCase();
    return rows.filter((p) => {
      if (coyFilter !== 'all' && p.coy !== coyFilter) return false;
      if (statusFilter !== 'all' && p.status !== statusFilter) return false;
      if (!q) return true;
      return (
        p.cisfNo.toLowerCase().includes(q) ||
        p.rank.toLowerCase().includes(q) ||
        p.fullName.toLowerCase().includes(q)
      );
    });
  }, [dashboardData?.personnel, coyFilter, searchQuery, statusFilter]);

  useEffect(() => {
    setCurrentPage(1);
  }, [coyFilter, searchQuery, statusFilter, selectedYear]);

  const totalPages = Math.max(1, Math.ceil(filteredPersonnel.length / PAGE_SIZE));
  const safePage = Math.min(currentPage, totalPages);
  const paginatedRows = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE;
    return filteredPersonnel.slice(start, start + PAGE_SIZE);
  }, [filteredPersonnel, safePage]);

  // Compute summary cards dynamically from filteredPersonnel so Coy/Year/Status/Search filters stay in exact reconciliation
  const dynamicSummary = useMemo(() => {
    let personnelWithClaims = 0;
    let totalMedicalClaims = 0;
    let totalClaimedAmount = 0;
    let totalPassedAmount = 0;
    let totalPendingAmount = 0;
    let totalReturnedClaims = 0;

    for (const p of filteredPersonnel) {
      if (p.totalClaims > 0) personnelWithClaims += 1;
      totalMedicalClaims += p.totalClaims;
      totalClaimedAmount += p.claimedAmount;
      totalPassedAmount += p.passedAmount;
      totalPendingAmount += p.pendingAmount;
      totalReturnedClaims += p.returnedClaimsCount;
    }

    return {
      totalUnitPersonnel: filteredPersonnel.length,
      personnelWithClaims,
      totalMedicalClaims,
      totalClaimedAmount: roundTwo(totalClaimedAmount),
      totalPassedAmount: roundTwo(totalPassedAmount),
      totalPendingAmount: roundTwo(totalPendingAmount),
      totalReturnedClaims,
    };
  }, [filteredPersonnel]);

  if (!isAuthorizedStaff) {
    return (
      <div className="bg-red-50 border border-red-200 rounded-xl p-6 text-red-900 flex items-start gap-3">
        <AlertCircle className="w-5 h-5 text-red-700 shrink-0 mt-0.5" />
        <div className="text-sm">
          <div className="font-bold">Access Restricted</div>
          <p className="text-xs text-red-800 mt-1">
            Unit Medical Claim Status is restricted to active Administrators and Authorized Users.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Unit Identity & Read-Only Security Banner */}
      <div className="bg-white rounded-xl border border-slate-200 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-lg bg-blue-50 border border-blue-200 flex items-center justify-center shrink-0">
            <Building2 className="w-5 h-5 text-blue-700" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="font-display font-bold text-slate-900 text-base">
                Unit Medical Claim Status Monitoring
              </h3>
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200">
                <ShieldCheck className="w-3 h-3" />
                <span>Read-Only · Unit-Wide</span>
              </span>
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              Synced automatically with Master Medical Claim Register, Unit Nominal Roll &amp; Coy
              Nominal Roll
              {dashboardData?.lastUpdated
                ? ` · Last updated ${new Date(dashboardData.lastUpdated).toLocaleString('en-IN', {
                    day: '2-digit',
                    month: 'short',
                    year: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                    timeZone: 'Asia/Kolkata',
                  })}`
                : ''}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void loadUnitStatus(false)}
          disabled={loading}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-200 rounded-lg self-start sm:self-auto"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {/* 7 Summary Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3">
        <div className="bg-white rounded-xl border border-slate-200 p-3.5">
          <div className="flex items-center justify-between gap-1 text-[11px] font-medium text-slate-500">
            <span>Total Unit Personnel</span>
            <Users className="w-3.5 h-3.5 text-slate-500 shrink-0" />
          </div>
          <div className="mt-1.5 text-xl font-display font-bold text-slate-900 tabular-nums">
            {loading ? '...' : dynamicSummary.totalUnitPersonnel.toLocaleString('en-IN')}
          </div>
        </div>

        <div className="bg-white rounded-xl border border-blue-200 p-3.5">
          <div className="flex items-center justify-between gap-1 text-[11px] font-medium text-blue-800">
            <span>Personnel Having Claims</span>
            <Users className="w-3.5 h-3.5 text-blue-700 shrink-0" />
          </div>
          <div className="mt-1.5 text-xl font-display font-bold text-blue-900 tabular-nums">
            {loading ? '...' : dynamicSummary.personnelWithClaims.toLocaleString('en-IN')}
          </div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-3.5">
          <div className="flex items-center justify-between gap-1 text-[11px] font-medium text-slate-500">
            <span>Total Medical Claims</span>
            <FileText className="w-3.5 h-3.5 text-slate-500 shrink-0" />
          </div>
          <div className="mt-1.5 text-xl font-display font-bold text-slate-900 tabular-nums">
            {loading ? '...' : dynamicSummary.totalMedicalClaims.toLocaleString('en-IN')}
          </div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-3.5">
          <div className="flex items-center justify-between gap-1 text-[11px] font-medium text-slate-500">
            <span>Total Claimed Amount</span>
            <IndianRupee className="w-3.5 h-3.5 text-slate-500 shrink-0" />
          </div>
          <div className="mt-1.5 text-base font-display font-bold text-slate-900 tabular-nums truncate">
            {loading ? '...' : inr(dynamicSummary.totalClaimedAmount)}
          </div>
          <div className="text-[10px] text-slate-400">Excludes Returned</div>
        </div>

        <div className="bg-emerald-50/60 rounded-xl border border-emerald-200 p-3.5">
          <div className="flex items-center justify-between gap-1 text-[11px] font-medium text-emerald-800">
            <span>Total Passed Amount</span>
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
          </div>
          <div className="mt-1.5 text-base font-display font-bold text-emerald-900 tabular-nums truncate">
            {loading ? '...' : inr(dynamicSummary.totalPassedAmount)}
          </div>
        </div>

        <div className="bg-orange-50/70 rounded-xl border border-orange-200 p-3.5">
          <div className="flex items-center justify-between gap-1 text-[11px] font-medium text-orange-800">
            <span>Total Pending Amount</span>
            <Clock className="w-3.5 h-3.5 text-orange-700 shrink-0" />
          </div>
          <div className="mt-1.5 text-base font-display font-bold text-orange-900 tabular-nums truncate">
            {loading ? '...' : inr(dynamicSummary.totalPendingAmount)}
          </div>
          <div className="text-[10px] text-orange-700/80">Excludes Returned</div>
        </div>

        <div className="bg-red-50/70 rounded-xl border border-red-200 p-3.5">
          <div className="flex items-center justify-between gap-1 text-[11px] font-medium text-red-800">
            <span>Total Returned Claims</span>
            <RotateCcw className="w-3.5 h-3.5 text-red-700 shrink-0" />
          </div>
          <div className="mt-1.5 text-xl font-display font-bold text-red-900 tabular-nums">
            {loading ? '...' : dynamicSummary.totalReturnedClaims.toLocaleString('en-IN')}
          </div>
        </div>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="flex items-start gap-2.5 bg-red-50 border border-red-200 text-red-800 text-xs sm:text-sm p-3.5 rounded-lg"
        >
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Search, Coy Filter, Year Filter, Status Filter & Consolidated Unit Table */}
      <section className="bg-white rounded-xl border border-slate-200 overflow-hidden">
        <div className="p-4 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="relative flex-1 min-w-[220px]">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search by CISF No., Rank, or Name..."
              className="w-full pl-9 pr-3 py-2 border border-slate-300 rounded-lg text-xs focus:ring-2 focus:ring-blue-600 outline-none"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex items-center gap-1.5">
              <Building2 className="w-4 h-4 text-slate-500" />
              <select
                aria-label="Filter by Coy"
                value={coyFilter}
                onChange={(e) => setCoyFilter(e.target.value)}
                className="px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white focus:ring-2 focus:ring-blue-600 outline-none"
              >
                <option value="all">All Companies</option>
                {(dashboardData?.availableCoys || []).map((coy) => (
                  <option key={coy} value={coy}>
                    {coy}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex items-center gap-1.5">
              <Calendar className="w-4 h-4 text-slate-500" />
              <select
                aria-label="Filter by Year"
                value={selectedYear}
                onChange={(e) => setSelectedYear(e.target.value)}
                className="px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white focus:ring-2 focus:ring-blue-600 outline-none"
              >
                <option value="all">All Years</option>
                {(dashboardData?.availableYears || []).map((yr) => (
                  <option key={yr} value={String(yr)}>
                    {yr}
                  </option>
                ))}
              </select>
            </div>

            <select
              aria-label="Filter by Status"
              value={statusFilter}
              onChange={(e) =>
                setStatusFilter(e.target.value as 'all' | CoyPersonnelClaimStatus)
              }
              className="px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white focus:ring-2 focus:ring-blue-600 outline-none"
            >
              <option value="all">All Statuses</option>
              <option value="Passed">Passed</option>
              <option value="Pending">Pending</option>
              <option value="Under Review">Under Review</option>
              <option value="Returned">Returned</option>
              <option value="No Claims">No Claims</option>
            </select>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 text-slate-700 font-semibold border-b border-slate-200">
              <tr>
                <th className="px-3 py-2.5 text-left whitespace-nowrap">SL No.</th>
                <th className="px-3 py-2.5 text-left whitespace-nowrap">CISF No.</th>
                <th className="px-3 py-2.5 text-left whitespace-nowrap">Rank</th>
                <th className="px-3 py-2.5 text-left whitespace-nowrap">Name</th>
                <th className="px-3 py-2.5 text-left whitespace-nowrap">Coy</th>
                <th className="px-3 py-2.5 text-right whitespace-nowrap">Total Claims</th>
                <th className="px-3 py-2.5 text-right whitespace-nowrap">Claimed Amount</th>
                <th className="px-3 py-2.5 text-right whitespace-nowrap">Passed Amount</th>
                <th className="px-3 py-2.5 text-right whitespace-nowrap">Pending Amount</th>
                <th className="px-3 py-2.5 text-left whitespace-nowrap">Status</th>
                <th className="px-3 py-2.5 text-center whitespace-nowrap">View Details</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={11} className="px-4 py-8 text-center text-slate-500">
                    Loading Unit medical claim status...
                  </td>
                </tr>
              ) : paginatedRows.length === 0 ? (
                <tr>
                  <td colSpan={11} className="px-4 py-8 text-center text-slate-500">
                    No Unit personnel records match your current search or filter criteria.
                  </td>
                </tr>
              ) : (
                paginatedRows.map((p, idx) => (
                  <tr key={p.cisfNo} className="hover:bg-slate-50">
                    <td className="px-3 py-2.5 font-mono text-slate-500 whitespace-nowrap">
                      {(safePage - 1) * PAGE_SIZE + idx + 1}
                    </td>
                    <td className="px-3 py-2.5 font-mono font-semibold text-slate-900 whitespace-nowrap">
                      {p.cisfNo}
                    </td>
                    <td className="px-3 py-2.5 text-slate-800 whitespace-nowrap">{p.rank}</td>
                    <td className="px-3 py-2.5 font-medium text-slate-900 whitespace-nowrap">
                      <span>{p.fullName}</span>
                      {p.isNewArrival && (
                        <span className="ml-1.5 px-1.5 py-0.5 text-[10px] font-semibold bg-blue-50 text-blue-700 border border-blue-200 rounded">
                          New Arrival
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      {p.coy === 'Unassigned' ? (
                        <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-slate-100 text-slate-600 border border-slate-200">
                          Unassigned
                        </span>
                      ) : (
                        <span className="text-slate-700">{p.coy}</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                      {p.totalClaims}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                      {inr(p.claimedAmount)}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-emerald-800 tabular-nums whitespace-nowrap">
                      {inr(p.passedAmount)}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-orange-800 tabular-nums whitespace-nowrap">
                      {inr(p.pendingAmount)}
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <PersonnelStatusBadge status={p.status} />
                    </td>
                    <td className="px-3 py-2.5 text-center whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => setDetailPersonnel(p)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-md"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        <span>View</span>
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
            {filteredPersonnel.length > 0 && (
              <tfoot className="bg-slate-50 border-t-2 border-slate-200 font-bold text-slate-900">
                <tr>
                  <td colSpan={5} className="px-3 py-2.5 text-xs">
                    Filtered Totals ({filteredPersonnel.length} Personnel)
                  </td>
                  <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                    {dynamicSummary.totalMedicalClaims}
                  </td>
                  <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                    {inr(dynamicSummary.totalClaimedAmount)}
                  </td>
                  <td className="px-3 py-2.5 text-right font-mono text-emerald-800 tabular-nums">
                    {inr(dynamicSummary.totalPassedAmount)}
                  </td>
                  <td className="px-3 py-2.5 text-right font-mono text-orange-800 tabular-nums">
                    {inr(dynamicSummary.totalPendingAmount)}
                  </td>
                  <td colSpan={2} />
                </tr>
              </tfoot>
            )}
          </table>
        </div>

        {/* Pagination */}
        {filteredPersonnel.length > PAGE_SIZE && (
          <div className="px-4 py-3 border-t border-slate-200 flex items-center justify-between gap-3 text-xs text-slate-600 flex-wrap">
            <span>
              Showing {(safePage - 1) * PAGE_SIZE + 1}–
              {Math.min(safePage * PAGE_SIZE, filteredPersonnel.length)} of{' '}
              {filteredPersonnel.length} personnel
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={safePage <= 1}
                onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                className="inline-flex items-center gap-1 px-2.5 py-1 border border-slate-300 rounded-md bg-white hover:bg-slate-50 disabled:opacity-40"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
                <span>Prev</span>
              </button>
              <span className="px-2 font-mono">
                Page {safePage} / {totalPages}
              </span>
              <button
                type="button"
                disabled={safePage >= totalPages}
                onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                className="inline-flex items-center gap-1 px-2.5 py-1 border border-slate-300 rounded-md bg-white hover:bg-slate-50 disabled:opacity-40"
              >
                <span>Next</span>
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Personnel Medical Claim View Details Modal (Zero Account Information) */}
      {detailPersonnel && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-[1px] flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Personnel Medical Claim Details"
        >
          <div className="bg-white rounded-xl border border-slate-200 shadow-2xl w-full max-w-4xl max-h-[88vh] flex flex-col overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-3 bg-slate-50">
              <div>
                <h4 className="font-display font-bold text-slate-900 text-base">
                  {detailPersonnel.rank} {detailPersonnel.fullName} — Claim Details
                </h4>
                <p className="text-xs text-slate-600 mt-0.5 font-mono">
                  CISF No.: {detailPersonnel.cisfNo} · Coy: {detailPersonnel.coy} · Year:{' '}
                  {selectedYear === 'all' ? 'All Years' : selectedYear}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDetailPersonnel(null)}
                aria-label="Close claim details"
                className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-200"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="bg-slate-50 border border-slate-200 rounded-lg p-3">
                  <div className="text-[11px] text-slate-500">Claimed (Active)</div>
                  <div className="text-sm font-bold text-slate-900 tabular-nums mt-0.5">
                    {inr(detailPersonnel.claimedAmount)}
                  </div>
                </div>
                <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-3">
                  <div className="text-[11px] text-emerald-800">Passed</div>
                  <div className="text-sm font-bold text-emerald-900 tabular-nums mt-0.5">
                    {inr(detailPersonnel.passedAmount)}
                  </div>
                </div>
                <div className="bg-orange-50 border border-orange-200 rounded-lg p-3">
                  <div className="text-[11px] text-orange-800">Pending</div>
                  <div className="text-sm font-bold text-orange-900 tabular-nums mt-0.5">
                    {inr(detailPersonnel.pendingAmount)}
                  </div>
                </div>
                <div className="bg-red-50 border border-red-200 rounded-lg p-3">
                  <div className="text-[11px] text-red-800">Returned Claims</div>
                  <div className="text-sm font-bold text-red-900 tabular-nums mt-0.5">
                    {detailPersonnel.returnedClaimsCount}
                  </div>
                </div>
              </div>

              {detailPersonnel.claims.length === 0 ? (
                <div className="p-8 text-center border border-slate-200 rounded-lg text-xs text-slate-500">
                  No medical claim records found for this personnel in the selected year filter.
                </div>
              ) : (
                <div className="overflow-x-auto border border-slate-200 rounded-lg">
                  <table className="w-full text-xs">
                    <thead className="bg-slate-50 text-slate-700 font-semibold border-b border-slate-200">
                      <tr>
                        <th className="px-3 py-2 text-left whitespace-nowrap">SL No.</th>
                        <th className="px-3 py-2 text-left whitespace-nowrap">Sub-Bill No.</th>
                        <th className="px-3 py-2 text-left whitespace-nowrap">
                          Hospital / Laboratory
                        </th>
                        <th className="px-3 py-2 text-left whitespace-nowrap">
                          Patient &amp; Relation
                        </th>
                        <th className="px-3 py-2 text-right whitespace-nowrap">Claimed</th>
                        <th className="px-3 py-2 text-right whitespace-nowrap">Passed</th>
                        <th className="px-3 py-2 text-right whitespace-nowrap">Remaining</th>
                        <th className="px-3 py-2 text-left whitespace-nowrap">Status</th>
                        <th className="px-3 py-2 text-left whitespace-nowrap">Date</th>
                        <th className="px-3 py-2 text-left whitespace-nowrap">Remarks</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {detailPersonnel.claims.map((c, idx) => (
                        <tr
                          key={c.id}
                          className={
                            c.status === 'Returned'
                              ? 'bg-red-50/30'
                              : c.status === 'Passed'
                                ? 'bg-emerald-50/20'
                                : 'bg-white'
                          }
                        >
                          <td className="px-3 py-2 font-mono text-slate-500">{idx + 1}</td>
                          <td className="px-3 py-2 font-mono font-semibold text-slate-900 whitespace-nowrap">
                            {c.subBillNo}
                          </td>
                          <td className="px-3 py-2 text-slate-800">{c.hospitalName}</td>
                          <td className="px-3 py-2 text-slate-700">{c.patientRelation}</td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                            {inr(c.amountClaimed)}
                          </td>
                          <td className="px-3 py-2 text-right font-mono text-emerald-800 tabular-nums whitespace-nowrap">
                            {inr(c.amountPassed)}
                          </td>
                          <td className="px-3 py-2 text-right font-mono text-orange-800 tabular-nums whitespace-nowrap">
                            {inr(c.remainingAmount)}
                          </td>
                          <td className="px-3 py-2 whitespace-nowrap">
                            <ClaimDetailStatusBadge status={c.status} />
                          </td>
                          <td className="px-3 py-2 font-mono text-slate-600 whitespace-nowrap">
                            {c.claimDate}
                          </td>
                          <td className="px-3 py-2 text-slate-700 max-w-xs">{c.remarks}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="px-5 py-3 border-t border-slate-200 bg-slate-50 flex justify-end">
              <button
                type="button"
                onClick={() => setDetailPersonnel(null)}
                className="px-4 py-1.5 bg-slate-800 hover:bg-slate-900 text-white text-xs font-semibold rounded-lg"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
