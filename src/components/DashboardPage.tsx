import React, { useEffect, useState } from 'react';
import {
  ArrowRight,
  ClipboardList,
  Clock,
  Cog,
  Database,
  FileCheck2,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  IdCard,
  IndianRupee,
  LogIn,
  MinusCircle,
  Send,
  ShieldCheck,
  Stethoscope,
  UserCheck,
  Users,
} from 'lucide-react';
import {
  AppPage,
  BillRecord,
  User,
  UserStatus,
  WriterClaimSubmission,
} from '../types/cghs';
import { inr } from '../utils/calculations';
import { safeParseJsonResponse } from '../utils/safeJson';
import { ConsolidatedStatusFilter } from './ConsolidatedForwardedClaimsTable';
import { ClaimRegisterReconciliationAlert } from './ClaimRegisterReconciliationAlert';
import { readLocalNominalRoll } from './NominalRollUploadPage';

interface DashboardPageProps {
  currentUser: User;
  bills: BillRecord[];
  masterCount: number;
  users?: User[];
  forwardedClaims?: WriterClaimSubmission[];
  auditLogCount?: number;
  loginHistoryCount?: number;
  supabaseEnabled?: boolean;
  sbFetch?: (url: string, init?: RequestInit) => Promise<Response>;
  onNavigate: (page: AppPage) => void;
  onOpenForwardedWithFilter?: (statusFilter: ConsolidatedStatusFilter) => void;
  onOpenUserMgmtWithFilter?: (statusFilter: 'all' | UserStatus) => void;
}

export function DashboardPage({
  currentUser,
  bills,
  masterCount,
  users = [],
  forwardedClaims = [],
  auditLogCount = 0,
  loginHistoryCount = 0,
  supabaseEnabled = false,
  sbFetch,
  onNavigate,
  onOpenForwardedWithFilter,
  onOpenUserMgmtWithFilter,
}: DashboardPageProps) {
  const [nominalRollTotal, setNominalRollTotal] = useState<number | null>(null);
  const [nominalRollLoading, setNominalRollLoading] = useState<boolean>(false);

  useEffect(() => {
    let cancelled = false;

    const loadNominalRollStats = async () => {
      if (!supabaseEnabled || !sbFetch) {
        const localCount = Object.keys(readLocalNominalRoll()).length;
        if (!cancelled) {
          setNominalRollTotal(localCount);
          setNominalRollLoading(false);
        }
        return;
      }

      setNominalRollLoading(true);
      try {
        const resp = await sbFetch('/api/nominal-roll/stats', { cache: 'no-store' });
        const { data, isJson } = await safeParseJsonResponse<{
          ok?: boolean;
          totalRecords?: number;
        }>(resp);
        if (!cancelled && resp.ok && isJson && data?.ok) {
          setNominalRollTotal(Number(data.totalRecords) || 0);
        }
      } catch {
        // leave nominalRollTotal untouched on transient error
      } finally {
        if (!cancelled) setNominalRollLoading(false);
      }
    };

    void loadNominalRollStats();
    return () => {
      cancelled = true;
    };
  }, [supabaseEnabled, sbFetch]);

  const totalPayable = bills.reduce((s, b) => s + (b.totalPayable || 0), 0);
  const totalDeduction = bills.reduce((s, b) => s + (b.totalDeduction || 0), 0);

  const registeredUsers = users.filter((u) => u.role === 'user');
  const activeUsersCount = registeredUsers.filter((u) => u.status === 'active').length;
  const registeredWriters = users.filter((u) => u.role === 'writer');
  const activeWritersCount = registeredWriters.filter((u) => u.status === 'active').length;

  const pendingRegistrationsCount = users.filter(
    (u) =>
      u.status === 'pending' &&
      u.username.toLowerCase() !== currentUser.username.toLowerCase()
  ).length;

  const newlyForwardedCount = forwardedClaims.filter((c) => c.status === 'Forwarded').length;
  const underReviewCount = forwardedClaims.filter((c) => c.status === 'Under Review').length;

  const openForwardedStatus = (filter: ConsolidatedStatusFilter) => {
    if (onOpenForwardedWithFilter) {
      onOpenForwardedWithFilter(filter);
    } else {
      onNavigate('forwardedApplications');
    }
  };

  const openUserManagement = (filter: 'all' | UserStatus) => {
    if (onOpenUserMgmtWithFilter) {
      onOpenUserMgmtWithFilter(filter);
    } else {
      onNavigate('userMgmt');
    }
  };

  return (
    <div className="space-y-6">
      <ClaimRegisterReconciliationAlert
        supabaseEnabled={supabaseEnabled}
        sbFetch={sbFetch}
        onNavigate={onNavigate}
      />

      {/* A. Overall Audit Statistics */}
      <section aria-labelledby="admin-audit-stats-heading" className="space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <h3
            id="admin-audit-stats-heading"
            className="font-display text-sm font-bold text-slate-800"
          >
            Overall Audit Statistics
          </h3>
          <span className="text-xs text-slate-500">
            Administration &amp; Monitoring Control Panel
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <div className="flex items-center justify-between text-slate-500 text-xs font-medium mb-1.5">
              <span>Total Bills Audited</span>
              <FileText className="w-4 h-4 text-blue-700 shrink-0" />
            </div>
            <div className="font-display text-2xl font-bold text-slate-900 tabular-nums">
              {bills.length.toLocaleString('en-IN')}
            </div>
            <div className="text-xs text-slate-500 mt-1">Across all unit auditors</div>
          </div>

          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <div className="flex items-center justify-between text-slate-500 text-xs font-medium mb-1.5">
              <span>Total Net Admissible Amount</span>
              <IndianRupee className="w-4 h-4 text-emerald-700 shrink-0" />
            </div>
            <div className="font-display text-2xl font-bold text-emerald-700 tabular-nums">
              {inr(totalPayable)}
            </div>
            <div className="text-xs text-slate-500 mt-1">Approved CGHS payable</div>
          </div>

          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <div className="flex items-center justify-between text-slate-500 text-xs font-medium mb-1.5">
              <span>Total Disallowed Amount</span>
              <MinusCircle className="w-4 h-4 text-amber-700 shrink-0" />
            </div>
            <div className="font-display text-2xl font-bold text-amber-700 tabular-nums">
              {inr(totalDeduction)}
            </div>
            <div className="text-xs text-slate-500 mt-1">Deductions above ceiling</div>
          </div>

          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <div className="flex items-center justify-between text-slate-500 text-xs font-medium mb-1.5">
              <span>Total CGHS Rates Loaded</span>
              <Database className="w-4 h-4 text-slate-700 shrink-0" />
            </div>
            <div className="font-display text-2xl font-bold text-slate-900 tabular-nums">
              {masterCount.toLocaleString('en-IN')}
            </div>
            <div className="text-xs text-slate-500 mt-1">
              {masterCount > 0 ? 'Active CGHS master rates' : 'No master rates loaded'}
            </div>
          </div>
        </div>
      </section>

      {/* B. User & Personnel Overview */}
      <section aria-labelledby="admin-personnel-overview-heading" className="space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <h3
            id="admin-personnel-overview-heading"
            className="font-display text-sm font-bold text-slate-800"
          >
            User &amp; Personnel Overview
          </h3>
          <span className="text-xs text-slate-500">Live account and nominal roll counts</span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <div className="flex items-center justify-between text-slate-500 text-xs font-medium mb-1.5">
              <span>Total Registered Users</span>
              <Users className="w-4 h-4 text-blue-700 shrink-0" />
            </div>
            <div className="font-display text-2xl font-bold text-slate-900 tabular-nums">
              {registeredUsers.length.toLocaleString('en-IN')}
            </div>
            <div className="text-xs text-slate-500 mt-1 tabular-nums">
              {activeUsersCount} active auditor account{activeUsersCount === 1 ? '' : 's'}
            </div>
          </div>

          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <div className="flex items-center justify-between text-slate-500 text-xs font-medium mb-1.5">
              <span>Total Registered Writers</span>
              <ShieldCheck className="w-4 h-4 text-indigo-700 shrink-0" />
            </div>
            <div className="font-display text-2xl font-bold text-slate-900 tabular-nums">
              {registeredWriters.length.toLocaleString('en-IN')}
            </div>
            <div className="text-xs text-slate-500 mt-1 tabular-nums">
              {activeWritersCount} active Company Writer{activeWritersCount === 1 ? '' : 's'}
            </div>
          </div>

          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <div className="flex items-center justify-between text-slate-500 text-xs font-medium mb-1.5">
              <span>Pending Registration Requests</span>
              <UserCheck className="w-4 h-4 text-amber-700 shrink-0" />
            </div>
            <div
              className={`font-display text-2xl font-bold tabular-nums ${
                pendingRegistrationsCount > 0 ? 'text-amber-700' : 'text-slate-900'
              }`}
            >
              {pendingRegistrationsCount.toLocaleString('en-IN')}
            </div>
            <div className="text-xs text-slate-500 mt-1">
              Awaiting administrator review
            </div>
          </div>

          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <div className="flex items-center justify-between text-slate-500 text-xs font-medium mb-1.5">
              <span>Total Unique Nominal Roll Personnel</span>
              <IdCard className="w-4 h-4 text-emerald-700 shrink-0" />
            </div>
            <div className="font-display text-2xl font-bold text-slate-900 tabular-nums">
              {nominalRollLoading && nominalRollTotal === null
                ? '—'
                : (nominalRollTotal ?? 0).toLocaleString('en-IN')}
            </div>
            <div className="text-xs text-slate-500 mt-1">Verified CISF personnel records</div>
          </div>
        </div>
      </section>

      {/* C. Administrative Attention */}
      <section aria-labelledby="admin-attention-heading" className="space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <h3
            id="admin-attention-heading"
            className="font-display text-sm font-bold text-slate-800"
          >
            Administrative Attention
          </h3>
          <span className="text-xs text-slate-500">
            Click any card to open its filtered queue
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <button
            type="button"
            onClick={() => openUserManagement('pending')}
            className="bg-white rounded-xl border border-slate-200 hover:border-amber-300 hover:bg-amber-50/30 p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 group"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="w-9 h-9 rounded-lg bg-amber-50 border border-amber-200 flex items-center justify-center shrink-0">
                <UserCheck className="w-4 h-4 text-amber-700" />
              </div>
              <span className="font-display text-2xl font-bold tabular-nums text-amber-700">
                {pendingRegistrationsCount}
              </span>
            </div>
            <div className="mt-3 flex items-center justify-between gap-2">
              <div>
                <div className="text-sm font-semibold text-slate-900">
                  Pending User/Writer Registration Requests
                </div>
                <div className="text-xs text-slate-500 mt-0.5">
                  Open pending account approval queue
                </div>
              </div>
              <ArrowRight className="w-4 h-4 text-slate-400 group-hover:text-amber-700 shrink-0 transition-colors" />
            </div>
          </button>

          <button
            type="button"
            onClick={() => openForwardedStatus('Forwarded')}
            className="bg-white rounded-xl border border-slate-200 hover:border-orange-300 hover:bg-orange-50/30 p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 group"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="w-9 h-9 rounded-lg bg-orange-50 border border-orange-200 flex items-center justify-center shrink-0">
                <Send className="w-4 h-4 text-orange-700" />
              </div>
              <span className="font-display text-2xl font-bold tabular-nums text-orange-700">
                {newlyForwardedCount}
              </span>
            </div>
            <div className="mt-3 flex items-center justify-between gap-2">
              <div>
                <div className="text-sm font-semibold text-slate-900">
                  Newly Forwarded Applications
                </div>
                <div className="text-xs text-slate-500 mt-0.5">
                  Submitted by Coy Writers for intake
                </div>
              </div>
              <ArrowRight className="w-4 h-4 text-slate-400 group-hover:text-orange-700 shrink-0 transition-colors" />
            </div>
          </button>

          <button
            type="button"
            onClick={() => openForwardedStatus('Under Review')}
            className="bg-white rounded-xl border border-slate-200 hover:border-blue-300 hover:bg-blue-50/30 p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 group"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="w-9 h-9 rounded-lg bg-blue-50 border border-blue-200 flex items-center justify-center shrink-0">
                <Clock className="w-4 h-4 text-blue-700" />
              </div>
              <span className="font-display text-2xl font-bold tabular-nums text-blue-700">
                {underReviewCount}
              </span>
            </div>
            <div className="mt-3 flex items-center justify-between gap-2">
              <div>
                <div className="text-sm font-semibold text-slate-900">
                  Claims Under Review
                </div>
                <div className="text-xs text-slate-500 mt-0.5">
                  Awaiting Accept or Return decision
                </div>
              </div>
              <ArrowRight className="w-4 h-4 text-slate-400 group-hover:text-blue-700 shrink-0 transition-colors" />
            </div>
          </button>
        </div>
      </section>

      {/* D. Quick Actions */}
      <section aria-labelledby="admin-quick-actions-heading" className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3
            id="admin-quick-actions-heading"
            className="font-display text-sm font-bold text-slate-800"
          >
            Quick Actions
          </h3>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3.5">
          <button
            type="button"
            onClick={() => onNavigate('newAudit')}
            className="bg-white rounded-xl border border-slate-200 hover:border-blue-300 hover:bg-slate-50 p-4 text-left transition-colors flex items-center gap-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            <div className="w-9 h-9 rounded-lg bg-[#0B2347] text-white flex items-center justify-center shrink-0">
              <Stethoscope className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-slate-900 truncate">New Bill Audit</div>
              <div className="text-xs text-slate-500 truncate">
                Audit medical bills against CGHS ceiling
              </div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => openUserManagement('all')}
            className="bg-white rounded-xl border border-slate-200 hover:border-blue-300 hover:bg-slate-50 p-4 text-left transition-colors flex items-center gap-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            <div className="w-9 h-9 rounded-lg bg-blue-50 border border-blue-200 text-blue-700 flex items-center justify-center shrink-0">
              <Users className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-slate-900 truncate">User Management</div>
              <div className="text-xs text-slate-500 truncate">
                Manage users, writers, roles &amp; approvals
              </div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('claimUpload')}
            className="bg-white rounded-xl border border-slate-200 hover:border-blue-300 hover:bg-slate-50 p-4 text-left transition-colors flex items-center gap-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            <div className="w-9 h-9 rounded-lg bg-blue-50 border border-blue-200 text-blue-700 flex items-center justify-center shrink-0">
              <FileCheck2 className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-slate-900 truncate">
                Claim Register Upload
              </div>
              <div className="text-xs text-slate-500 truncate">
                Import Master Excel claim register
              </div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('allBills')}
            className="bg-white rounded-xl border border-slate-200 hover:border-blue-300 hover:bg-slate-50 p-4 text-left transition-colors flex items-center gap-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            <div className="w-9 h-9 rounded-lg bg-blue-50 border border-blue-200 text-blue-700 flex items-center justify-center shrink-0">
              <FolderOpen className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-slate-900 truncate">
                All Audit Records
              </div>
              <div className="text-xs text-slate-500 truncate">
                Review audited bills across all users
              </div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('masterImport')}
            className="bg-white rounded-xl border border-slate-200 hover:border-blue-300 hover:bg-slate-50 p-4 text-left transition-colors flex items-center gap-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            <div className="w-9 h-9 rounded-lg bg-blue-50 border border-blue-200 text-blue-700 flex items-center justify-center shrink-0">
              <FileSpreadsheet className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-slate-900 truncate">Import Master</div>
              <div className="text-xs text-slate-500 truncate">
                Update CGHS rate schedule via Excel
              </div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('adminSettings')}
            className="bg-white rounded-xl border border-slate-200 hover:border-blue-300 hover:bg-slate-50 p-4 text-left transition-colors flex items-center gap-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            <div className="w-9 h-9 rounded-lg bg-blue-50 border border-blue-200 text-blue-700 flex items-center justify-center shrink-0">
              <Cog className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-slate-900 truncate">Admin Settings</div>
              <div className="text-xs text-slate-500 truncate">
                Configure APIs, slabs &amp; security policies
              </div>
            </div>
          </button>
        </div>
      </section>

      {/* E. Audit & Security */}
      <section aria-labelledby="admin-audit-security-heading" className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3
            id="admin-audit-security-heading"
            className="font-display text-sm font-bold text-slate-800"
          >
            Audit &amp; Security
          </h3>
          <span className="text-xs text-slate-500">System activity and authentication logs</span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <button
            type="button"
            onClick={() => onNavigate('auditLog')}
            className="bg-white rounded-xl border border-slate-200 hover:border-blue-300 hover:bg-slate-50 p-4 text-left transition-colors flex items-center justify-between gap-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 group"
          >
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-9 h-9 rounded-lg bg-slate-100 border border-slate-200 text-slate-700 flex items-center justify-center shrink-0">
                <ClipboardList className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <div className="text-sm font-semibold text-slate-900">Audit Log</div>
                <div className="text-xs text-slate-500 truncate tabular-nums">
                  {auditLogCount > 0
                    ? `${auditLogCount.toLocaleString('en-IN')} recorded system event${auditLogCount === 1 ? '' : 's'}`
                    : 'View complete administrative and audit trail'}
                </div>
              </div>
            </div>
            <ArrowRight className="w-4 h-4 text-slate-400 group-hover:text-blue-700 shrink-0 transition-colors" />
          </button>

          <button
            type="button"
            onClick={() => onNavigate('loginHistory')}
            className="bg-white rounded-xl border border-slate-200 hover:border-blue-300 hover:bg-slate-50 p-4 text-left transition-colors flex items-center justify-between gap-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 group"
          >
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-9 h-9 rounded-lg bg-slate-100 border border-slate-200 text-slate-700 flex items-center justify-center shrink-0">
                <LogIn className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <div className="text-sm font-semibold text-slate-900">Login History</div>
                <div className="text-xs text-slate-500 truncate tabular-nums">
                  {loginHistoryCount > 0
                    ? `${loginHistoryCount.toLocaleString('en-IN')} authentication record${loginHistoryCount === 1 ? '' : 's'}`
                    : 'Inspect user and writer sign-in activity'}
                </div>
              </div>
            </div>
            <ArrowRight className="w-4 h-4 text-slate-400 group-hover:text-blue-700 shrink-0 transition-colors" />
          </button>
        </div>
      </section>
    </div>
  );
}
