import React, { useState } from 'react';
import { Edit2, Eye, FileDown, Search, Trash2 } from 'lucide-react';
import { BillRecord, User } from '../types/cghs';
import { exportBillPdf, inr } from '../utils/calculations';
import { getAuditReconciliationReadiness, resolveCghsOmReference } from '../utils/medicineAudit';

interface BillHistoryPageProps {
  mode: 'mine' | 'all';
  currentUser: User;
  bills: BillRecord[];
  onLoadBillForEdit: (billId: string) => void;
  onDeleteBill: (billId: string) => void;
  onLogAudit: (action: string, details: string) => void;
  onToast: (msg: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
}

export function BillHistoryPage({
  mode,
  currentUser,
  bills,
  onLoadBillForEdit,
  onDeleteBill,
  onLogAudit,
  onToast,
}: BillHistoryPageProps) {
  const [search, setSearch] = useState('');
  const [userFilter, setUserFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'Finalized' | 'Draft'>('all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');

  const isOwner = (b: BillRecord) =>
    b.userId && currentUser.id
      ? b.userId === currentUser.id
      : b.auditedBy === currentUser.username;

  const filtered = bills
    .filter((b) => {
      if (mode === 'mine' && currentUser.role !== 'admin' && !isOwner(b)) {
        return false;
      }
      if (
        search &&
        !`${b.empName} ${b.cisfNo} ${b.hospital} ${b.billRef}`
          .toLowerCase()
          .includes(search.toLowerCase())
      ) {
        return false;
      }
      if (
        mode === 'all' &&
        userFilter &&
        !String(b.auditedBy || '').toLowerCase().includes(userFilter.toLowerCase())
      ) {
        return false;
      }
      if (statusFilter !== 'all' && b.status !== statusFilter) return false;
      const auditDatePrefix = String(b.auditDate || '').slice(0, 10);
      if (dateFrom && auditDatePrefix < dateFrom) return false;
      if (dateTo && auditDatePrefix > dateTo) return false;
      return true;
    })
    .slice()
    .sort(
      (a, b) =>
        new Date(b.updatedAt || b.auditDate).getTime() -
        new Date(a.updatedAt || a.auditDate).getTime()
    );

  const handleExportPdf = (bill: BillRecord) => {
    const readiness = getAuditReconciliationReadiness(bill.entries);
    const isDraft = !readiness.canExportFinalPdf;
    exportBillPdf(bill.entries, {
      billRef: bill.billRef,
      empName: bill.empName,
      empRank: bill.empRank,
      cisfNo: bill.cisfNo,
      patientName: bill.patientName,
      patientRelationship: bill.patientRelationship,
      hospital: bill.hospital,
      hospitalBillNo: bill.hospitalBillNo,
      hospitalBillDate: bill.hospitalBillDate,
      treatmentPeriod: bill.treatmentPeriod,
      claimType: bill.claimType,
      ward: bill.ward,
      tier: bill.tier,
      facility: bill.facility,
      city: bill.city,
      cghsRateEffectiveDate:
        bill.cghsRateEffectiveDate ||
        resolveCghsOmReference(bill.treatmentPeriod, bill.hospitalBillDate, bill.entries),
      auditedBy: bill.auditedBy,
      isDraft,
    });
    onLogAudit(
      isDraft ? 'EXPORT_DRAFT_PDF' : 'EXPORT_FINAL_PDF',
      `Exported ${isDraft ? 'Draft' : 'Final'} PDF for bill ${bill.billRef}`
    );
    onToast(
      isDraft
        ? `Exported Provisional Draft PDF (${readiness.blockers[0] || 'unresolved checks remain'}).`
        : 'Final Scrutiny Sheet PDF exported.',
      isDraft ? 'info' : 'success'
    );
  };

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-xl border border-slate-200 p-4">
        <div
          className={`grid gap-3 ${
            mode === 'all' ? 'md:grid-cols-5' : 'md:grid-cols-4'
          }`}
        >
          <div className="relative">
            <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search ref, employee, hospital..."
              className="w-full pl-9 pr-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
            />
          </div>
          {mode === 'all' && (
            <input
              type="text"
              value={userFilter}
              onChange={(e) => setUserFilter(e.target.value)}
              placeholder="Filter by auditor username..."
              className="px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
            />
          )}
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'all' | 'Finalized' | 'Draft')}
            aria-label="Filter by status"
            className="px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
          >
            <option value="all">All Statuses</option>
            <option value="Finalized">Finalized</option>
            <option value="Draft">Draft</option>
          </select>
          <input
            type="date"
            value={dateFrom}
            onChange={(e) => setDateFrom(e.target.value)}
            aria-label="From date"
            className="px-3 py-2 text-sm border border-slate-300 rounded-lg"
          />
          <input
            type="date"
            value={dateTo}
            onChange={(e) => setDateTo(e.target.value)}
            aria-label="To date"
            className="px-3 py-2 text-sm border border-slate-300 rounded-lg"
          />
        </div>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-slate-600 text-xs font-semibold border-b border-slate-200">
              <tr>
                <th className="px-4 py-3 text-left">Date</th>
                <th className="px-4 py-3 text-left">Bill Ref</th>
                <th className="px-4 py-3 text-left">Employee</th>
                {mode === 'all' && <th className="px-4 py-3 text-left">Audited By</th>}
                <th className="px-4 py-3 text-left">Hospital</th>
                <th className="px-4 py-3 text-left">Ward</th>
                <th className="px-4 py-3 text-right">Billed</th>
                <th className="px-4 py-3 text-right">Admissible</th>
                <th className="px-4 py-3 text-right">Deduction</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filtered.length === 0 ? (
                <tr>
                  <td
                    colSpan={mode === 'all' ? 10 : 9}
                    className="px-4 py-10 text-center text-slate-400 text-sm"
                  >
                    No matching bill records found.
                  </td>
                </tr>
              ) : (
                filtered.map((b) => (
                  <tr key={b.id} className="hover:bg-slate-50">
                    <td className="px-4 py-3 text-xs tabular-nums text-slate-600">
                      {new Date(b.auditDate).toLocaleDateString('en-IN')}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-slate-800">
                      <div>{b.billRef}</div>
                      {(b.documents?.length || 0) > 0 && (
                        <div className="text-[11px] font-sans text-blue-700 mt-0.5">
                          {b.documents?.length} doc(s) attached
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 font-medium text-slate-900">{b.empName}</td>
                    {mode === 'all' && (
                      <td className="px-4 py-3 font-mono text-xs text-slate-600">
                        {b.auditedBy}
                      </td>
                    )}
                    <td className="px-4 py-3 text-slate-700">{b.hospital}</td>
                    <td className="px-4 py-3 text-xs text-slate-600">{b.ward}</td>
                    <td className="px-4 py-3 text-right tabular-nums">
                      {inr(b.totalBilled)}
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums font-semibold text-emerald-700">
                      <div>{inr(b.totalPayable)}</div>
                      {(b.medicineAllowedAmount || 0) > 0 && (
                        <div className="text-[10px] font-normal text-slate-500">
                          CGHS {inr(b.cghsMatchedAmount || 0)} + Med{' '}
                          {inr(b.medicineAllowedAmount)}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums text-amber-700">
                      {inr(b.totalDeduction)}
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => onLoadBillForEdit(b.id)}
                          title={mode === 'all' ? 'View / Edit' : 'Edit'}
                          className="p-1.5 text-blue-700 hover:bg-blue-50 rounded"
                        >
                          {mode === 'all' ? (
                            <Eye className="w-4 h-4" />
                          ) : (
                            <Edit2 className="w-4 h-4" />
                          )}
                        </button>
                        {(() => {
                          const billReadiness = getAuditReconciliationReadiness(b.entries);
                          return (
                            <button
                              type="button"
                              onClick={() => handleExportPdf(b)}
                              title={
                                billReadiness.canExportFinalPdf
                                  ? 'Export Final Scrutiny Sheet PDF'
                                  : `Export Provisional Draft PDF (${billReadiness.blockers.join(' | ')})`
                              }
                              className={`p-1.5 rounded ${
                                billReadiness.canExportFinalPdf
                                  ? 'text-emerald-700 hover:bg-emerald-50'
                                  : 'text-amber-700 hover:bg-amber-50'
                              }`}
                            >
                              <FileDown className="w-4 h-4" />
                            </button>
                          );
                        })()}
                        <button
                          type="button"
                          onClick={() => onDeleteBill(b.id)}
                          title="Delete"
                          className="p-1.5 text-red-600 hover:bg-red-50 rounded"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
