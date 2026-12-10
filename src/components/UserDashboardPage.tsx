import React from 'react';
import {
  ArrowRight,
  Calculator,
  Clock,
  Database,
  FileCheck2,
  FileText,
  Inbox,
  IndianRupee,
  MinusCircle,
  Send,
  Stethoscope,
  UserCheck,
} from 'lucide-react';
import {
  AppPage,
  BillRecord,
  User,
  WriterClaimSubmission,
} from '../types/cghs';
import { inr } from '../utils/calculations';
import { ConsolidatedStatusFilter } from './ConsolidatedForwardedClaimsTable';
import { ClaimRegisterReconciliationAlert } from './ClaimRegisterReconciliationAlert';

interface UserDashboardPageProps {
  currentUser: User;
  bills: BillRecord[];
  masterCount: number;
  users: User[];
  forwardedClaims: WriterClaimSubmission[];
  supabaseEnabled?: boolean;
  sbFetch?: (url: string, init?: RequestInit) => Promise<Response>;
  onNavigate: (page: AppPage) => void;
  onOpenForwardedWithFilter?: (statusFilter: ConsolidatedStatusFilter) => void;
}

export function UserDashboardPage({
  currentUser,
  bills,
  masterCount,
  users,
  forwardedClaims,
  supabaseEnabled = false,
  sbFetch,
  onNavigate,
  onOpenForwardedWithFilter,
}: UserDashboardPageProps) {
  const userBills = bills.filter((b) =>
    b.userId && currentUser.id
      ? b.userId === currentUser.id
      : b.auditedBy === currentUser.username
  );

  const totalPayable = userBills.reduce((s, b) => s + (b.totalPayable || 0), 0);
  const totalDeduction = userBills.reduce((s, b) => s + (b.totalDeduction || 0), 0);

  const newlyForwardedCount = forwardedClaims.filter((c) => c.status === 'Forwarded').length;
  const underReviewCount = forwardedClaims.filter((c) => c.status === 'Under Review').length;
  const pendingWriterCount = users.filter(
    (u) =>
      u.role === 'writer' &&
      u.status === 'pending' &&
      u.username.toLowerCase() !== currentUser.username.toLowerCase()
  ).length;

  const openForwardedStatus = (filter: ConsolidatedStatusFilter) => {
    if (onOpenForwardedWithFilter) {
      onOpenForwardedWithFilter(filter);
    } else {
      onNavigate('forwardedApplications');
    }
  };

  return (
    <div className="space-y-6">
      <ClaimRegisterReconciliationAlert
        supabaseEnabled={supabaseEnabled}
        sbFetch={sbFetch}
        onNavigate={onNavigate}
      />

      {/* A. Audit Overview */}
      <section aria-labelledby="audit-overview-heading" className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3
            id="audit-overview-heading"
            className="font-display text-sm font-bold text-slate-800"
          >
            Audit Overview
          </h3>
          <span className="text-xs text-slate-500">
            Medical Reimbursement &amp; Audit Control Panel
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <div className="flex items-center justify-between text-slate-500 text-xs font-medium mb-1.5">
              <span>Bills Audited</span>
              <FileText className="w-4 h-4 text-blue-700 shrink-0" />
            </div>
            <div className="font-display text-2xl font-bold text-slate-900 tabular-nums">
              {userBills.length}
            </div>
            <div className="text-xs text-slate-500 mt-1">Your audited medical bills</div>
          </div>

          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <div className="flex items-center justify-between text-slate-500 text-xs font-medium mb-1.5">
              <span>Net Admissible Amount</span>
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
              <span>CGHS Rates Loaded</span>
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

      {/* B. Requires Your Attention */}
      <section aria-labelledby="requires-attention-heading" className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3
            id="requires-attention-heading"
            className="font-display text-sm font-bold text-slate-800"
          >
            Requires Your Attention
          </h3>
          <span className="text-xs text-slate-500">Click any item to open its workspace</span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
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

          <button
            type="button"
            onClick={() => onNavigate('userMgmt')}
            className="bg-white rounded-xl border border-slate-200 hover:border-amber-300 hover:bg-amber-50/30 p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 group"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="w-9 h-9 rounded-lg bg-amber-50 border border-amber-200 flex items-center justify-center shrink-0">
                <UserCheck className="w-4 h-4 text-amber-700" />
              </div>
              <span className="font-display text-2xl font-bold tabular-nums text-amber-700">
                {pendingWriterCount}
              </span>
            </div>
            <div className="mt-3 flex items-center justify-between gap-2">
              <div>
                <div className="text-sm font-semibold text-slate-900">
                  Pending Writer Registration Requests
                </div>
                <div className="text-xs text-slate-500 mt-0.5">
                  Review and approve Company Writers
                </div>
              </div>
              <ArrowRight className="w-4 h-4 text-slate-400 group-hover:text-amber-700 shrink-0 transition-colors" />
            </div>
          </button>
        </div>
      </section>

      {/* C. Quick Actions */}
      <section aria-labelledby="quick-actions-heading" className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3
            id="quick-actions-heading"
            className="font-display text-sm font-bold text-slate-800"
          >
            Quick Actions
          </h3>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3.5">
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
              <div className="text-xs text-slate-500 truncate">Verify rates &amp; prepare bill</div>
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
                Import Master Excel register
              </div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('wardCalculator')}
            className="bg-white rounded-xl border border-slate-200 hover:border-blue-300 hover:bg-slate-50 p-4 text-left transition-colors flex items-center gap-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            <div className="w-9 h-9 rounded-lg bg-blue-50 border border-blue-200 text-blue-700 flex items-center justify-center shrink-0">
              <Calculator className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-slate-900 truncate">
                Ward Entitlement Calculator
              </div>
              <div className="text-xs text-slate-500 truncate">
                Check Pay Matrix ward slab
              </div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => openForwardedStatus('All')}
            className="bg-white rounded-xl border border-slate-200 hover:border-blue-300 hover:bg-slate-50 p-4 text-left transition-colors flex items-center gap-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            <div className="w-9 h-9 rounded-lg bg-blue-50 border border-blue-200 text-blue-700 flex items-center justify-center shrink-0">
              <Inbox className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-slate-900 truncate">
                Forwarded Applications
              </div>
              <div className="text-xs text-slate-500 truncate">
                Review &amp; export Writer claims
              </div>
            </div>
          </button>
        </div>
      </section>
    </div>
  );
}
