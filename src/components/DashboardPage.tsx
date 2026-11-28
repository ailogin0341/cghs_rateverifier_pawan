import React, { useState } from 'react';
import {
  Calculator,
  Check,
  Clock,
  Database,
  FileCheck2,
  FileSpreadsheet,
  FileText,
  IndianRupee,
  MinusCircle,
  Plus,
  UserCheck,
  X,
} from 'lucide-react';
import { AppPage, BillRecord, SystemConfig, User } from '../types/cghs';
import { computeWard, inr } from '../utils/calculations';

interface DashboardPageProps {
  currentUser: User;
  bills: BillRecord[];
  masterCount: number;
  config: SystemConfig;
  users?: User[];
  onApproveUser?: (username: string) => Promise<boolean>;
  onRejectUser?: (username: string) => Promise<boolean>;
  onNavigate: (page: AppPage) => void;
  onLoadBillForEdit: (billId: string) => void;
  onLogAudit: (action: string, details: string) => void;
}

export function DashboardPage({
  currentUser,
  bills,
  masterCount,
  config,
  users = [],
  onApproveUser,
  onRejectUser,
  onNavigate,
  onLoadBillForEdit,
  onLogAudit,
}: DashboardPageProps) {
  const [basicPay, setBasicPay] = useState('');
  const [cityClass, setCityClass] = useState('Y');
  const [tier, setTier] = useState('TIER II');
  const [facility, setFacility] = useState('NABH');
  const [wardOverride, setWardOverride] = useState('');
  const [processingUsername, setProcessingUsername] = useState<string | null>(null);

  const pendingUsers =
    currentUser.role === 'admin'
      ? users
          .filter((u) => u.status === 'pending')
          .slice()
          .sort(
            (a, b) =>
              new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
          )
      : [];

  const handleReviewUser = async (username: string, decision: 'approve' | 'reject') => {
    const handler = decision === 'approve' ? onApproveUser : onRejectUser;
    if (!handler || processingUsername) return;
    setProcessingUsername(username);
    try {
      await handler(username);
    } finally {
      setProcessingUsername(null);
    }
  };

  const autoWard = computeWard(basicPay, config);
  const activeWardDisplay = wardOverride
    ? `${wardOverride} (Manual Override)`
    : autoWard || '—';

  const handleOverrideChange = (val: string) => {
    setWardOverride(val);
    if (val) {
      onLogAudit('WARD_OVERRIDE', `Dashboard ward calculator override to ${val}`);
    }
  };

  const visibleBills =
    currentUser.role === 'admin'
      ? bills
      : bills.filter((b) =>
          b.userId && currentUser.id
            ? b.userId === currentUser.id
            : b.auditedBy === currentUser.username
        );

  const totalPayable = visibleBills.reduce((s, b) => s + (b.totalPayable || 0), 0);
  const totalDeduction = visibleBills.reduce((s, b) => s + (b.totalDeduction || 0), 0);
  const recentBills = visibleBills
    .slice()
    .sort(
      (a, b) =>
        new Date(b.updatedAt || b.auditDate).getTime() -
        new Date(a.updatedAt || a.auditDate).getTime()
    )
    .slice(0, 10);

  return (
    <div className="space-y-6">
      {/* Admin Pending Registration Requests */}
      {currentUser.role === 'admin' && (
        <section className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-4 flex-wrap">
            <div className="flex items-center gap-2.5">
              <UserCheck className="w-4 h-4 text-amber-700" />
              <h3 className="font-display font-bold text-slate-900 text-base">
                Pending User Registration Requests
              </h3>
              <span className="text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded tabular-nums">
                {pendingUsers.length} Pending
              </span>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('userMgmt')}
              className="text-xs font-medium text-blue-700 hover:underline whitespace-nowrap"
            >
              Manage All Users
            </button>
          </div>

          {pendingUsers.length === 0 ? (
            <div className="px-5 py-6 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
              <Clock className="w-4 h-4 text-slate-400" />
              <span>No pending user registration requests right now.</span>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-slate-600 text-xs font-semibold border-b border-slate-200">
                  <tr>
                    <th className="px-4 py-3 text-left">Applicant</th>
                    <th className="px-4 py-3 text-left">Username</th>
                    <th className="px-4 py-3 text-left">Email & Mobile</th>
                    <th className="px-4 py-3 text-left">Requested On</th>
                    <th className="px-4 py-3 text-left">Status</th>
                    <th className="px-4 py-3 text-right">Decision</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {pendingUsers.map((u) => {
                    const isBusy = processingUsername === u.username;
                    return (
                      <tr key={u.username} className="hover:bg-slate-50">
                        <td className="px-4 py-3 font-medium text-slate-900">{u.fullName}</td>
                        <td className="px-4 py-3 font-mono text-xs text-slate-800">{u.username}</td>
                        <td className="px-4 py-3 text-xs text-slate-600">
                          <div>{u.email || '—'}</div>
                          {u.mobile && (
                            <div className="font-mono text-[11px] text-slate-500">{u.mobile}</div>
                          )}
                        </td>
                        <td className="px-4 py-3 text-xs tabular-nums text-slate-500">
                          {u.createdAt ? new Date(u.createdAt).toLocaleString('en-IN') : '—'}
                        </td>
                        <td className="px-4 py-3 text-xs font-semibold text-amber-700">
                          Pending Approval
                        </td>
                        <td className="px-4 py-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-2">
                            <button
                              type="button"
                              disabled={Boolean(processingUsername)}
                              onClick={() => void handleReviewUser(u.username, 'approve')}
                              className="px-3 py-1.5 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 rounded-lg inline-flex items-center gap-1"
                            >
                              <Check className="w-3.5 h-3.5" />
                              <span>{isBusy ? 'Processing...' : 'Approve'}</span>
                            </button>
                            <button
                              type="button"
                              disabled={Boolean(processingUsername)}
                              onClick={() => void handleReviewUser(u.username, 'reject')}
                              className="px-3 py-1.5 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 rounded-lg inline-flex items-center gap-1"
                            >
                              <X className="w-3.5 h-3.5" />
                              <span>Reject</span>
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* Quick Ward Entitlement Calculator */}
      <section className="bg-white rounded-xl border border-slate-200 p-5">
        <div className="flex items-center justify-between gap-4 mb-4 flex-wrap">
          <h3 className="font-display font-bold text-slate-900 flex items-center gap-2 text-base">
            <Calculator className="w-4 h-4 text-blue-700" />
            <span>Quick Ward Entitlement Calculator</span>
          </h3>
          <span className="text-xs text-slate-500 tabular-nums">
            General ≤ {inr(config.slab1)} · Semi-Private ≤ {inr(config.slab2)} · Private &gt; {inr(config.slab2)}
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div>
            <label className="text-xs font-medium text-slate-600 mb-1 block">
              Basic Pay (₹)
            </label>
            <input
              type="number"
              value={basicPay}
              onChange={(e) => setBasicPay(e.target.value)}
              placeholder="e.g., 55000"
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none tabular-nums"
            />
          </div>
          <div>
            <label className="text-xs font-medium text-slate-600 mb-1 block">
              City Classification
            </label>
            <select
              value={cityClass}
              onChange={(e) => setCityClass(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
            >
              <option value="X">X-City</option>
              <option value="Y">Y-City</option>
              <option value="Z">Z-City</option>
            </select>
          </div>
          <div>
            <label className="text-xs font-medium text-slate-600 mb-1 block">
              CGHS Tier
            </label>
            <select
              value={tier}
              onChange={(e) => setTier(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
            >
              <option value="TIER I">Tier I</option>
              <option value="TIER II">Tier II</option>
              <option value="TIER III">Tier III</option>
            </select>
          </div>
          <div>
            <label className="text-xs font-medium text-slate-600 mb-1 block">
              Hospital Accreditation
            </label>
            <select
              value={facility}
              onChange={(e) => setFacility(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
            >
              <option value="NABH">NABH</option>
              <option value="NON-NABH">Non-NABH</option>
            </select>
          </div>
        </div>

        <div className="mt-4 pt-4 border-t border-slate-200 flex items-center justify-between flex-wrap gap-3">
          <div>
            <div className="text-xs text-slate-500">Computed Ward Entitlement</div>
            <div
              className={`font-display font-bold text-lg ${
                wardOverride ? 'text-amber-700' : 'text-blue-800'
              }`}
            >
              {activeWardDisplay}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <label className="text-xs font-medium text-slate-600 whitespace-nowrap">
              Manual Override:
            </label>
            <select
              value={wardOverride}
              onChange={(e) => handleOverrideChange(e.target.value)}
              className="px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
            >
              <option value="">Use Auto</option>
              <option value="GENERAL WARD">General Ward</option>
              <option value="SEMI PRIVATE WARD">Semi-Private Ward</option>
              <option value="PRIVATE WARD">Private Ward</option>
            </select>
          </div>
        </div>
      </section>

      {/* KPI Metric Strip */}
      <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white rounded-xl border border-slate-200 p-5">
          <div className="flex items-center justify-between text-slate-500 text-xs font-medium mb-2">
            <span>Bills Audited</span>
            <FileText className="w-4 h-4 text-blue-700" />
          </div>
          <div className="font-display text-2xl font-bold text-slate-900 tabular-nums">
            {visibleBills.length}
          </div>
          <div className="text-xs text-slate-500 mt-1">
            {currentUser.role === 'admin' ? 'Across all auditors' : 'Your audited bills'}
          </div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-5">
          <div className="flex items-center justify-between text-slate-500 text-xs font-medium mb-2">
            <span>Net Admissible</span>
            <IndianRupee className="w-4 h-4 text-emerald-700" />
          </div>
          <div className="font-display text-2xl font-bold text-emerald-700 tabular-nums">
            {inr(totalPayable)}
          </div>
          <div className="text-xs text-slate-500 mt-1">Approved CGHS payable</div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-5">
          <div className="flex items-center justify-between text-slate-500 text-xs font-medium mb-2">
            <span>Total Disallowed</span>
            <MinusCircle className="w-4 h-4 text-amber-700" />
          </div>
          <div className="font-display text-2xl font-bold text-amber-700 tabular-nums">
            {inr(totalDeduction)}
          </div>
          <div className="text-xs text-slate-500 mt-1">Deductions above ceiling</div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-5">
          <div className="flex items-center justify-between text-slate-500 text-xs font-medium mb-2">
            <span>CGHS Rates Loaded</span>
            <Database className="w-4 h-4 text-slate-700" />
          </div>
          <div className="font-display text-2xl font-bold text-slate-900 tabular-nums">
            {masterCount.toLocaleString('en-IN')}
          </div>
          <div className="text-xs text-slate-500 mt-1">
            {masterCount > 0 ? 'Active rate master' : 'Import Excel master list'}
          </div>
        </div>
      </section>

      {/* Workspace Quick Actions: Claim Register Upload & New Bill Audit */}
      <section className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="bg-white rounded-xl border border-slate-200 p-5 flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h3 className="font-display font-bold text-slate-900 text-sm flex items-center gap-2">
              <FileCheck2 className="w-4 h-4 text-blue-700 shrink-0" />
              <span>Claim Register Upload (.xlsx / .xls)</span>
            </h3>
            <p className="text-xs text-slate-600 mt-1">
              {currentUser.role === 'admin'
                ? 'Upload, preview, and update/replace portal medical claim Excel registers.'
                : 'Upload your Excel claim registers and view your own upload history and claim totals.'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('claimUpload')}
            className="px-3.5 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg whitespace-nowrap shrink-0"
          >
            Upload Claim Register
          </button>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-5 flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h3 className="font-display font-bold text-slate-900 text-sm flex items-center gap-2">
              <StethoscopeIconFallback />
              <span>CGHS Medical Bill Audit</span>
            </h3>
            <p className="text-xs text-slate-600 mt-1">
              Extract line items from medical bills and verify payable rates against CGHS master slabs.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('newAudit')}
            className="px-3.5 py-2 text-xs font-semibold text-slate-800 border border-slate-300 hover:bg-slate-50 rounded-lg whitespace-nowrap shrink-0"
          >
            Start Bill Audit
          </button>
        </div>
      </section>

      {/* Recent Audits Table */}
      <section className="bg-white rounded-xl border border-slate-200 overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
          <h3 className="font-display font-bold text-slate-900 text-base">
            Recent Medical Bill Audits
          </h3>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => onNavigate('billHistory')}
              className="text-xs font-medium text-blue-700 hover:underline whitespace-nowrap"
            >
              View All History
            </button>
            <button
              type="button"
              onClick={() => onNavigate('newAudit')}
              className="px-3 py-1.5 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg flex items-center gap-1.5 whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New Audit</span>
            </button>
          </div>
        </div>

        {recentBills.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <FileSpreadsheet className="w-8 h-8 text-slate-300 mx-auto mb-2" />
            <p className="text-sm font-medium text-slate-700">No bills audited yet</p>
            <p className="text-xs text-slate-500 mt-1 mb-4">
              Start a new bill audit to extract line items and verify against CGHS ceiling rates.
            </p>
            <button
              type="button"
              onClick={() => onNavigate('newAudit')}
              className="px-4 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg inline-flex items-center gap-1.5"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Start First Bill Audit</span>
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-slate-600 text-xs font-semibold border-b border-slate-200">
                <tr>
                  <th className="px-4 py-3 text-left">Bill Ref</th>
                  <th className="px-4 py-3 text-left">Employee</th>
                  <th className="px-4 py-3 text-left">Hospital</th>
                  <th className="px-4 py-3 text-right">Billed</th>
                  <th className="px-4 py-3 text-right">Admissible</th>
                  <th className="px-4 py-3 text-right">Deduction</th>
                  <th className="px-4 py-3 text-left">Status</th>
                  <th className="px-4 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {recentBills.map((b) => (
                  <tr key={b.id} className="hover:bg-slate-50">
                    <td className="px-4 py-2.5 font-mono text-xs text-slate-800">
                      {b.billRef}
                    </td>
                    <td className="px-4 py-2.5 text-slate-900 font-medium">{b.empName}</td>
                    <td className="px-4 py-2.5 text-slate-600">{b.hospital}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums text-slate-800">
                      {inr(b.totalBilled)}
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums font-semibold text-emerald-700">
                      {inr(b.totalPayable)}
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums text-amber-700">
                      {inr(b.totalDeduction)}
                    </td>
                    <td className="px-4 py-2.5 text-xs font-medium text-emerald-700">
                      {b.status}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() => onLoadBillForEdit(b.id)}
                        className="text-xs font-medium text-blue-700 hover:underline"
                      >
                        Open
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function StethoscopeIconFallback() {
  return <FileText className="w-4 h-4 text-emerald-700 shrink-0" />;
}
