import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Eye,
  FileSpreadsheet,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Upload,
  Wrench,
  X,
} from 'lucide-react';
import * as XLSX from 'xlsx';
import type {
  AdminReconciliationStatusResponse,
  ExcelReconciliationApplyResponse,
  ExcelReconciliationPreviewResponse,
  ExcelReconciliationRecordDiff,
  ReconciliationDiscrepancyCategory,
  ToastType,
} from '../types/cghs';
import { extractSafeApiError, safeParseJsonResponse } from '../utils/safeJson';
import { notifyClaimsRegisterUpdated } from './MedicalClaimAnalytics';

interface AdminReconciliationPanelProps {
  supabaseEnabled: boolean;
  sbFetch: (url: string, init?: RequestInit) => Promise<Response>;
  refreshSignal: number;
  stagedUploadFile?: { fileName: string; fileBase64: string } | null;
  onLogAudit: (action: string, details: string) => void;
  onToast: (msg: string, type?: ToastType) => void;
  onReconciled: () => Promise<void> | void;
}

const MONTHS = [
  { value: 1, label: 'January' },
  { value: 2, label: 'February' },
  { value: 3, label: 'March' },
  { value: 4, label: 'April' },
  { value: 5, label: 'May' },
  { value: 6, label: 'June' },
  { value: 7, label: 'July' },
  { value: 8, label: 'August' },
  { value: 9, label: 'September' },
  { value: 10, label: 'October' },
  { value: 11, label: 'November' },
  { value: 12, label: 'December' },
];

const DIFF_CATEGORY_LABELS: Record<
  Exclude<ReconciliationDiscrepancyCategory, 'matched'>,
  string
> = {
  missing_in_db: 'Missing in DB',
  duplicate_in_db: 'Duplicate in DB',
  excess_in_db: 'Excess in DB',
  status_mismatch: 'Status Mismatch',
  amount_mismatch: 'Amount Mismatch',
  ipd_opd_mismatch: 'IPD / OPD Mismatch',
  date_period_mismatch: 'Date / Period Mismatch',
  field_mismatch: 'Field Mismatch',
};

function formatInr(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return '—';
  return `₹${amount.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatDateTimeIst(iso: string | null | undefined): string {
  if (!iso) return 'Not yet recorded';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return 'Not yet recorded';
  return dt.toLocaleString('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

async function readFileToBase64(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function AdminReconciliationPanel({
  supabaseEnabled,
  sbFetch,
  refreshSignal,
  stagedUploadFile,
  onLogAudit,
  onToast,
  onReconciled,
}: AdminReconciliationPanelProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [statusData, setStatusData] = useState<AdminReconciliationStatusResponse | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);

  const [reconFileName, setReconFileName] = useState('');
  const [reconFileBase64, setReconFileBase64] = useState('');
  const [scopeYear, setScopeYear] = useState<string>('all');
  const [scopeMonth, setScopeMonth] = useState<string>('all');

  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewData, setPreviewData] = useState<ExcelReconciliationPreviewResponse | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [diffModalOpen, setDiffModalOpen] = useState(false);
  const [diffFilter, setDiffFilter] = useState<
    'all' | Exclude<ReconciliationDiscrepancyCategory, 'matched'>
  >('all');
  const [diffQuery, setDiffQuery] = useState('');

  const [applyModalOpen, setApplyModalOpen] = useState(false);
  const [applyLoading, setApplyLoading] = useState(false);
  const [confirmApplyCheckbox, setConfirmApplyCheckbox] = useState(false);
  const [applyCategories, setApplyCategories] = useState({
    insertMissing: true,
    updateMismatched: true,
    deduplicateDb: true,
    removeExcessDb: true,
  });
  const [lastApplyResult, setLastApplyResult] = useState<ExcelReconciliationApplyResponse | null>(
    null
  );

  // If the admin just picked a file in the Uploader above and no reconciliation file is chosen yet, stage its reference
  useEffect(() => {
    if (stagedUploadFile?.fileBase64 && stagedUploadFile?.fileName && !reconFileBase64) {
      setReconFileName(stagedUploadFile.fileName);
      setReconFileBase64(stagedUploadFile.fileBase64);
    }
  }, [stagedUploadFile, reconFileBase64]);

  const loadStatus = useCallback(async () => {
    if (!supabaseEnabled) return;
    setStatusLoading(true);
    setStatusError(null);
    try {
      const resp = await sbFetch('/api/admin/claims/reconciliation/status', { cache: 'no-store' });
      const { data, rawText, isJson } = await safeParseJsonResponse<
        AdminReconciliationStatusResponse & { error?: string }
      >(resp);
      if (!resp.ok || !isJson || !data?.ok) {
        setStatusError(
          extractSafeApiError(resp, data, rawText, 'Unable to load reconciliation status.')
        );
        return;
      }
      setStatusData(data);
    } catch {
      setStatusError('Unable to reach admin reconciliation service.');
    } finally {
      setStatusLoading(false);
    }
  }, [supabaseEnabled, sbFetch]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus, refreshSignal]);

  const runExcelPreview = useCallback(
    async (
      fileName: string,
      fileBase64: string,
      yearVal: string = scopeYear,
      monthVal: string = scopeMonth
    ) => {
      if (!fileName || !fileBase64) return;
      setPreviewLoading(true);
      setPreviewError(null);
      try {
        const parsedYear = yearVal !== 'all' && /^\d{4}$/.test(yearVal) ? Number(yearVal) : 'all';
        const parsedMonth =
          monthVal !== 'all' && /^\d{1,2}$/.test(monthVal) ? Number(monthVal) : 'all';
        const resp = await sbFetch('/api/admin/claims/reconcile/preview', {
          method: 'POST',
          body: JSON.stringify({
            fileName,
            fileBase64,
            scopeYear: parsedYear,
            scopeMonth: parsedMonth,
          }),
        });
        const { data, rawText, isJson } = await safeParseJsonResponse<
          ExcelReconciliationPreviewResponse & { error?: string }
        >(resp);
        if (!resp.ok || !isJson || !data?.ok) {
          setPreviewData(null);
          setPreviewError(
            extractSafeApiError(resp, data, rawText, 'Failed to compare Excel with database.')
          );
          return;
        }
        setPreviewData(data);
        setLastApplyResult(null);
        await loadStatus();
      } catch (err) {
        setPreviewData(null);
        setPreviewError(err instanceof Error ? err.message : 'Unable to preview reconciliation.');
      } finally {
        setPreviewLoading(false);
      }
    },
    [sbFetch, scopeYear, scopeMonth, loadStatus]
  );

  const handleSelectVerifiedExcel = async (file: File) => {
    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.xlsx') && !lower.endsWith('.xls')) {
      setPreviewError('Only .xlsx and .xls Excel files are supported for verification.');
      return;
    }
    try {
      const b64 = await readFileToBase64(file);
      setReconFileName(file.name);
      setReconFileBase64(b64);
      await runExcelPreview(file.name, b64, scopeYear, scopeMonth);
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : 'Failed to read verified Excel file.');
    }
  };

  const handleRecheck = async () => {
    await loadStatus();
    if (reconFileName && reconFileBase64) {
      await runExcelPreview(reconFileName, reconFileBase64, scopeYear, scopeMonth);
    }
    onToast('Reconciliation integrity check refreshed.', 'info');
  };

  const handleApplyReconciliation = async () => {
    if (!reconFileName || !reconFileBase64 || !confirmApplyCheckbox) return;
    setApplyLoading(true);
    setPreviewError(null);
    try {
      const parsedYear = scopeYear !== 'all' && /^\d{4}$/.test(scopeYear) ? Number(scopeYear) : 'all';
      const parsedMonth =
        scopeMonth !== 'all' && /^\d{1,2}$/.test(scopeMonth) ? Number(scopeMonth) : 'all';

      const resp = await sbFetch('/api/admin/claims/reconcile/apply', {
        method: 'POST',
        body: JSON.stringify({
          fileName: reconFileName,
          fileBase64: reconFileBase64,
          scopeYear: parsedYear,
          scopeMonth: parsedMonth,
          confirmReconciliation: true,
          applyCategories,
        }),
      });
      const { data, rawText, isJson } = await safeParseJsonResponse<
        ExcelReconciliationApplyResponse & { error?: string }
      >(resp);
      if (!resp.ok || !isJson || !data?.ok) {
        const msg = extractSafeApiError(
          resp,
          data,
          rawText,
          'Reconciliation apply failed. Existing database records remain unchanged.'
        );
        setPreviewError(msg);
        onToast(msg, 'error');
        return;
      }

      setLastApplyResult(data);
      setApplyModalOpen(false);
      setConfirmApplyCheckbox(false);
      onLogAudit('CLAIM_DATA_RECONCILED', data.message);
      onToast(
        data.isExactMatchAfter
          ? 'Data Reconciled Successfully — Excel and Portal Records Matched.'
          : `Applied ${data.appliedCount} reconciliation change(s). Backup ID: ${data.backupId}`,
        data.isExactMatchAfter ? 'success' : 'info'
      );

      await loadStatus();
      await runExcelPreview(reconFileName, reconFileBase64, scopeYear, scopeMonth);
      await onReconciled();
      notifyClaimsRegisterUpdated();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to apply reconciliation.';
      setPreviewError(msg);
      onToast(msg, 'error');
    } finally {
      setApplyLoading(false);
    }
  };

  const downloadReconciliationReport = () => {
    const wb = XLSX.utils.book_new();
    const summaryRows: Array<Record<string, unknown>> = [];

    if (previewData) {
      const s = previewData.summary;
      summaryRows.push(
        { Metric: 'Verified Excel File', Value: previewData.fileName },
        {
          Metric: 'Reporting Scope',
          Value:
            previewData.scope.year === 'all' && previewData.scope.month === 'all'
              ? 'All Periods'
              : `Year: ${previewData.scope.year}, Month: ${previewData.scope.month}`,
        },
        { Metric: 'Reconciliation Status', Value: previewData.reconciliationMessage },
        { Metric: 'Excel Claim Count', Value: s.excelClaimCount },
        { Metric: 'Database Claim Count', Value: s.dbClaimCount },
        { Metric: 'Count Difference (DB - Excel)', Value: s.countDiff },
        { Metric: 'Excel Gross Amount (INR)', Value: s.excelGrossAmount },
        { Metric: 'Database Gross Amount (INR)', Value: s.dbGrossAmount },
        { Metric: 'Gross Amount Difference (DB - Excel)', Value: s.grossAmountDiff },
        { Metric: 'Excel Eligible Claimed (INR)', Value: s.excelEligibleClaimed },
        { Metric: 'Database Eligible Claimed (INR)', Value: s.dbEligibleClaimed },
        { Metric: 'Excel Passed Amount (INR)', Value: s.excelPassedAmount },
        { Metric: 'Database Passed Amount (INR)', Value: s.dbPassedAmount },
        { Metric: 'Excel Pending Amount (INR)', Value: s.excelPendingAmount },
        { Metric: 'Database Pending Amount (INR)', Value: s.dbPendingAmount },
        { Metric: 'Matched Records', Value: s.matchedCount },
        { Metric: 'Duplicate Records Detected', Value: s.duplicateRecordsCount },
        { Metric: 'Missing Records (In Excel Only)', Value: s.missingInDbCount },
        { Metric: 'Excess Records (In DB Only)', Value: s.excessInDbCount },
        { Metric: 'Status Mismatches', Value: s.statusMismatchCount },
        { Metric: 'Amount Mismatches', Value: s.amountMismatchCount },
        { Metric: 'IPD/OPD Classification Mismatches', Value: s.ipdOpdMismatchCount },
        { Metric: 'Date/Period Mismatches', Value: s.datePeriodMismatchCount },
        { Metric: 'Unimported Excel Rows', Value: s.unimportedExcelRowsCount ?? 0 },
        { Metric: 'Unimported Excel Amount (INR)', Value: s.unimportedExcelAmount ?? 0 }
      );
    } else if (statusData) {
      summaryRows.push(
        { Metric: 'Reconciliation Status', Value: statusData.integrityCheck.reconciliationMessage },
        { Metric: 'Database Total Claims', Value: statusData.liveStats.totalClaims },
        {
          Metric: 'Database Gross Claimed (INR)',
          Value: statusData.liveStats.grossClaimed ?? statusData.liveStats.totalClaimed,
        },
        { Metric: 'Database Eligible Claimed (INR)', Value: statusData.liveStats.totalClaimed },
        { Metric: 'Database Passed (INR)', Value: statusData.liveStats.totalPassed },
        { Metric: 'Database Pending (INR)', Value: statusData.liveStats.totalPending },
        {
          Metric: 'Duplicate Key Count',
          Value: statusData.integrityCheck.duplicateKeyCount,
        },
        {
          Metric: 'Potential Duplicate Count',
          Value: statusData.integrityCheck.potentialDuplicateCount,
        }
      );
    }

    const checks = (
      previewData?.integrityCheck?.checks ||
      statusData?.integrityCheck?.checks ||
      []
    ).map((c) => ({
      Check: c.label,
      Status: c.passed ? 'PASS' : 'FAIL',
      Expected: c.expected || '',
      Actual: c.actual || '',
      Detail: c.detail,
    }));

    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summaryRows), 'Summary');

    if (previewData?.categoryComparison?.length) {
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(
          previewData.categoryComparison.map((row) => ({
            Category: row.label,
            'Excel Count': row.excelCount,
            'DB Count': row.dbCount,
            'Count Diff (DB - Excel)': row.countDiff,
            'Excel Claimed (INR)': row.excelAmountClaimed,
            'DB Claimed (INR)': row.dbAmountClaimed,
            'Amount Diff (DB - Excel)': row.amountClaimedDiff,
            'Excel Passed (INR)': row.excelAmountPassed,
            'DB Passed (INR)': row.dbAmountPassed,
            'Excel Pending (INR)': row.excelAmountPending,
            'DB Pending (INR)': row.dbAmountPending,
          }))
        ),
        'Category Comparison'
      );
    }

    if (checks.length > 0) {
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(checks), 'Integrity Checks');
    }

    if (previewData?.differences?.length) {
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(
          previewData.differences.map((d) => ({
            Category: d.categoryLabel,
            Severity: d.severity.toUpperCase(),
            'CISF No.': d.excelRecord?.cisfNo || d.databaseRecord?.cisfNo || '',
            'Sub-Bill No.': d.excelRecord?.subBillNo || d.databaseRecord?.subBillNo || '',
            Name: d.excelRecord?.personnelName || d.databaseRecord?.personnelName || '',
            'Masked Account':
              d.excelRecord?.maskedAccount || d.databaseRecord?.maskedAccount || '',
            'Excel Status': d.excelRecord?.statusLabel || '—',
            'DB Status': d.databaseRecord?.statusLabel || '—',
            'Excel Claimed (INR)': d.excelRecord?.amountClaimed ?? '',
            'DB Claimed (INR)': d.databaseRecord?.amountClaimed ?? '',
            'Excel Passed (INR)': d.excelRecord?.amountPassed ?? '',
            'DB Passed (INR)': d.databaseRecord?.amountPassed ?? '',
            'Changed Fields': d.changedFields.join(', '),
            'Proposed Action': d.proposedAction.toUpperCase(),
            'Proposed Correction': d.proposedCorrectionSummary,
          }))
        ),
        'Itemized Differences'
      );
    }

    const cleanBase = (reconFileName || 'claim_register').replace(/\.[^.]+$/, '');
    XLSX.writeFile(wb, `${cleanBase}_reconciliation_report.xlsx`);
  };

  const filteredDifferences = useMemo(() => {
    const all = previewData?.differences || [];
    const q = diffQuery.trim().toLowerCase();
    return all.filter((d) => {
      if (diffFilter !== 'all' && d.category !== diffFilter) return false;
      if (!q) return true;
      const hay = [
        d.categoryLabel,
        d.excelRecord?.cisfNo,
        d.databaseRecord?.cisfNo,
        d.excelRecord?.subBillNo,
        d.databaseRecord?.subBillNo,
        d.excelRecord?.personnelName,
        d.databaseRecord?.personnelName,
        d.proposedCorrectionSummary,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [previewData?.differences, diffFilter, diffQuery]);

  const effectiveRequiresReconciliation = previewData
    ? !previewData.isExactMatch || Boolean(previewData.integrityCheck?.requiresReconciliation)
    : Boolean(
        statusData?.integrityCheck?.requiresReconciliation ||
          statusData?.lastState?.requiresReconciliation
      );

  const bannerMessage = effectiveRequiresReconciliation
    ? (previewData?.reconciliationMessage ||
        statusData?.integrityCheck?.reconciliationMessage ||
        statusData?.lastState?.reconciliationMessage ||
        'RECONCILIATION FAILED — DIFFERENCE DETECTED')
    : (previewData?.reconciliationMessage ||
        statusData?.integrityCheck?.reconciliationMessage ||
        statusData?.lastState?.reconciliationMessage ||
        'Data Reconciled Successfully — Excel and Portal Records Matched.');

  const summary = previewData?.summary;
  const lastState = statusData?.lastState;

  const excelClaimCountDisplay = summary
    ? summary.excelClaimCount.toLocaleString('en-IN')
    : lastState?.excelClaimCount !== null && lastState?.excelClaimCount !== undefined
      ? lastState.excelClaimCount.toLocaleString('en-IN')
      : 'Select Verified Excel';

  const dbClaimCountDisplay = summary
    ? summary.dbClaimCount.toLocaleString('en-IN')
    : (statusData?.liveStats.totalClaims ?? lastState?.dbClaimCount ?? 0).toLocaleString('en-IN');

  const excelAmountDisplay = summary
    ? formatInr(summary.excelGrossAmount)
    : lastState?.excelGrossAmount !== null && lastState?.excelGrossAmount !== undefined
      ? formatInr(lastState.excelGrossAmount)
      : 'Select Verified Excel';

  const dbAmountDisplay = summary
    ? formatInr(summary.dbGrossAmount)
    : formatInr(
        statusData?.liveStats.grossClaimed ??
          statusData?.liveStats.totalClaimed ??
          lastState?.dbGrossAmount
      );

  const countDiffValue = summary
    ? summary.countDiff
    : lastState?.excelClaimCount !== null && lastState?.excelClaimCount !== undefined
      ? (statusData?.liveStats.totalClaims ?? lastState.dbClaimCount) - lastState.excelClaimCount
      : null;

  const amountDiffValue = summary
    ? summary.grossAmountDiff
    : lastState?.excelGrossAmount !== null && lastState?.excelGrossAmount !== undefined
      ? Math.round(
          ((statusData?.liveStats.grossClaimed ??
            statusData?.liveStats.totalClaimed ??
            lastState.dbGrossAmount) -
            lastState.excelGrossAmount) *
            100
        ) / 100
      : null;

  const checksToShow =
    previewData?.integrityCheck?.checks || statusData?.integrityCheck?.checks || [];

  const applicableDiffCounts = useMemo(() => {
    const diffs = previewData?.differences || [];
    return {
      insert: diffs.filter((d) => d.proposedAction === 'insert').length,
      update: diffs.filter((d) => d.proposedAction === 'update').length,
      deduplicate: diffs.filter((d) => d.proposedAction === 'deduplicate').length,
      removeExcess: diffs.filter((d) => d.proposedAction === 'remove_excess').length,
    };
  }, [previewData?.differences]);

  const selectedToApplyCount =
    (applyCategories.insertMissing ? applicableDiffCounts.insert : 0) +
    (applyCategories.updateMismatched ? applicableDiffCounts.update : 0) +
    (applyCategories.deduplicateDb ? applicableDiffCounts.deduplicate : 0) +
    (applyCategories.removeExcessDb ? applicableDiffCounts.removeExcess : 0);

  if (!supabaseEnabled) return null;

  return (
    <section
      aria-label="Admin Data Reconciliation and Audit Summary"
      className="bg-white rounded-xl border border-slate-200 overflow-hidden"
    >
      {/* Header */}
      <div className="px-6 py-4 bg-[#F8FBFF] border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <h3 className="font-display font-bold text-slate-900 text-base flex items-center gap-2">
            {effectiveRequiresReconciliation ? (
              <ShieldAlert className="w-5 h-5 text-red-600 shrink-0" />
            ) : (
              <ShieldCheck className="w-5 h-5 text-emerald-700 shrink-0" />
            )}
            <span>Admin Data Reconciliation &amp; Audit Summary</span>
          </h3>
          <p className="text-xs text-slate-600 mt-0.5">
            Compare the physically verified Medical Register Excel against live Supabase database records without modifying data until explicitly confirmed.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void handleRecheck()}
            disabled={statusLoading || previewLoading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold cursor-pointer disabled:opacity-60"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${statusLoading || previewLoading ? 'animate-spin' : ''}`}
            />
            <span>Recheck Data</span>
          </button>

          {previewData && previewData.differences.length > 0 && (
            <button
              type="button"
              onClick={() => setDiffModalOpen(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 text-blue-900 text-xs font-semibold cursor-pointer"
            >
              <Eye className="w-3.5 h-3.5" />
              <span>View Differences ({previewData.totalDifferencesCount})</span>
            </button>
          )}

          {(previewData || statusData) && (
            <button
              type="button"
              onClick={downloadReconciliationReport}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download Reconciliation Report</span>
            </button>
          )}

          {previewData && !previewData.isExactMatch && reconFileBase64 && (
            <button
              type="button"
              onClick={() => {
                setConfirmApplyCheckbox(false);
                setApplyModalOpen(true);
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold cursor-pointer shadow-xs"
            >
              <Wrench className="w-3.5 h-3.5" />
              <span>Review &amp; Apply Corrections</span>
            </button>
          )}
        </div>
      </div>

      <div className="p-6 space-y-5">
        {/* Status Banner */}
        <div
          role="status"
          className={`rounded-xl border px-4 py-3 flex items-start justify-between gap-3 flex-wrap ${
            effectiveRequiresReconciliation
              ? 'bg-red-50 border-red-300 text-red-950'
              : 'bg-emerald-50 border-emerald-200 text-emerald-950'
          }`}
        >
          <div className="flex items-start gap-2.5 min-w-0">
            {effectiveRequiresReconciliation ? (
              <ShieldAlert className="w-5 h-5 text-red-700 shrink-0 mt-0.5" />
            ) : (
              <CheckCircle2 className="w-5 h-5 text-emerald-700 shrink-0 mt-0.5" />
            )}
            <div className="min-w-0">
              <div className="text-sm font-bold">{bannerMessage}</div>
              <div className="text-xs opacity-90 mt-0.5">
                Last Successful Reconciliation:{' '}
                <strong>{formatDateTimeIst(lastState?.lastReconciledAt)}</strong>
                {lastState?.lastReconciledBy ? ` by ${lastState.lastReconciledBy}` : ''}
                {lastState?.fileName ? ` • File: ${lastState.fileName}` : ''}
              </div>
            </div>
          </div>
          {lastApplyResult && (
            <div className="text-xs font-semibold bg-white/80 border border-emerald-300 text-emerald-900 rounded-lg px-3 py-1.5">
              Backup Saved: <span className="font-mono">{lastApplyResult.backupId}</span> (
              {lastApplyResult.backupRecordCount} records)
            </div>
          )}
        </div>

        {(statusError || previewError) && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-xs text-red-800">
            {previewError || statusError}
          </div>
        )}

        {/* Excel Selector + Scope Filter */}
        <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-blue-100 border border-blue-200 text-blue-700 flex items-center justify-center shrink-0">
              <FileSpreadsheet className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="text-xs font-bold text-slate-900 truncate">
                {reconFileName
                  ? `Verified Excel Selected: ${reconFileName}`
                  : 'Select Physically Verified Medical Register Excel (.xlsx / .xls)'}
              </div>
              <div className="text-[11px] text-slate-600">
                Runs read-only Excel-to-Supabase comparison across Claim Counts, Categories, IPD/OPD split, Period, and Paise-exact Amounts.
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <select
              aria-label="Reconciliation Calendar Year"
              value={scopeYear}
              onChange={(e) => {
                const next = e.target.value;
                setScopeYear(next);
                if (reconFileName && reconFileBase64) {
                  void runExcelPreview(reconFileName, reconFileBase64, next, scopeMonth);
                }
              }}
              className="min-h-[34px] rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-800"
            >
              <option value="all">Scope: All Years</option>
              {(statusData?.availableYears || []).map((yr) => (
                <option key={yr} value={String(yr)}>
                  Year: {yr}
                </option>
              ))}
            </select>

            <select
              aria-label="Reconciliation Month"
              value={scopeMonth}
              onChange={(e) => {
                const next = e.target.value;
                setScopeMonth(next);
                if (reconFileName && reconFileBase64) {
                  void runExcelPreview(reconFileName, reconFileBase64, scopeYear, next);
                }
              }}
              className="min-h-[34px] rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-800"
            >
              <option value="all">All Months</option>
              {MONTHS.map((m) => (
                <option key={m.value} value={String(m.value)}>
                  {m.label}
                </option>
              ))}
            </select>

            <input
              ref={fileInputRef}
              type="file"
              accept=".xlsx,.xls"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void handleSelectVerifiedExcel(f);
                e.target.value = '';
              }}
            />

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={previewLoading}
              className="min-h-[34px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0759C7] hover:bg-[#0546A0] text-white text-xs font-semibold cursor-pointer disabled:opacity-60"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>{reconFileName ? 'Change Verified Excel' : 'Verify Against Excel'}</span>
            </button>

            {reconFileName && reconFileBase64 && (
              <button
                type="button"
                onClick={() =>
                  void runExcelPreview(reconFileName, reconFileBase64, scopeYear, scopeMonth)
                }
                disabled={previewLoading}
                className="min-h-[34px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-blue-200 bg-white hover:bg-blue-50 text-[#0759C7] text-xs font-semibold cursor-pointer disabled:opacity-60"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${previewLoading ? 'animate-spin' : ''}`} />
                <span>Compare Now</span>
              </button>
            )}
          </div>
        </div>

        {/* Reconciliation Metrics Grid */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs tabular-nums">
          <div className="rounded-lg border border-slate-200 bg-slate-50/50 p-3">
            <div className="text-[11px] text-slate-500 font-medium">Excel Claim Count</div>
            <div className="mt-1 font-bold text-slate-900 text-sm">{excelClaimCountDisplay}</div>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50/50 p-3">
            <div className="text-[11px] text-slate-500 font-medium">Database Claim Count</div>
            <div className="mt-1 font-bold text-slate-900 text-sm">{dbClaimCountDisplay}</div>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50/50 p-3">
            <div className="text-[11px] text-slate-500 font-medium">Count Difference</div>
            <div
              className={`mt-1 font-bold text-sm ${
                countDiffValue === null || countDiffValue === 0
                  ? 'text-emerald-700'
                  : 'text-red-700'
              }`}
            >
              {countDiffValue === null
                ? '—'
                : `${countDiffValue > 0 ? '+' : ''}${countDiffValue.toLocaleString('en-IN')}`}
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50/50 p-3">
            <div className="text-[11px] text-slate-500 font-medium">Excel Total Amount</div>
            <div className="mt-1 font-bold text-slate-900 text-sm">{excelAmountDisplay}</div>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50/50 p-3">
            <div className="text-[11px] text-slate-500 font-medium">Database Total Amount</div>
            <div className="mt-1 font-bold text-slate-900 text-sm">{dbAmountDisplay}</div>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50/50 p-3">
            <div className="text-[11px] text-slate-500 font-medium">Amount Difference</div>
            <div
              className={`mt-1 font-bold text-sm ${
                amountDiffValue === null || amountDiffValue === 0
                  ? 'text-emerald-700'
                  : 'text-red-700'
              }`}
            >
              {amountDiffValue === null
                ? '—'
                : `${amountDiffValue > 0 ? '+' : ''}${formatInr(amountDiffValue)}`}
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white p-3">
            <div className="text-[11px] text-slate-500 font-medium">Duplicate Records</div>
            <div
              className={`mt-1 font-bold text-sm ${
                (summary?.duplicateRecordsCount ??
                  statusData?.integrityCheck.duplicateKeyCount ??
                  0) > 0
                  ? 'text-red-700'
                  : 'text-emerald-700'
              }`}
            >
              {(
                summary?.duplicateRecordsCount ??
                statusData?.integrityCheck.duplicateKeyCount ??
                0
              ).toLocaleString('en-IN')}
            </div>
          </div>
          <div className="rounded-lg border border-slate-200 bg-white p-3">
            <div className="text-[11px] text-slate-500 font-medium">Missing Records</div>
            <div
              className={`mt-1 font-bold text-sm ${
                (summary?.missingInDbCount ?? lastState?.missingCount ?? 0) > 0
                  ? 'text-red-700'
                  : 'text-emerald-700'
              }`}
            >
              {(summary?.missingInDbCount ?? lastState?.missingCount ?? 0).toLocaleString('en-IN')}
            </div>
          </div>
          <div className="rounded-lg border border-slate-200 bg-white p-3">
            <div className="text-[11px] text-slate-500 font-medium">Excess DB Records</div>
            <div
              className={`mt-1 font-bold text-sm ${
                (summary?.excessInDbCount ?? lastState?.excessCount ?? 0) > 0
                  ? 'text-red-700'
                  : 'text-emerald-700'
              }`}
            >
              {(summary?.excessInDbCount ?? lastState?.excessCount ?? 0).toLocaleString('en-IN')}
            </div>
          </div>
          <div className="rounded-lg border border-slate-200 bg-white p-3">
            <div className="text-[11px] text-slate-500 font-medium">Status Mismatches</div>
            <div
              className={`mt-1 font-bold text-sm ${
                (summary?.statusMismatchCount ?? lastState?.statusMismatchCount ?? 0) > 0
                  ? 'text-red-700'
                  : 'text-emerald-700'
              }`}
            >
              {(summary?.statusMismatchCount ?? lastState?.statusMismatchCount ?? 0).toLocaleString(
                'en-IN'
              )}
            </div>
          </div>
          <div className="rounded-lg border border-slate-200 bg-white p-3">
            <div className="text-[11px] text-slate-500 font-medium">Amount Mismatches</div>
            <div
              className={`mt-1 font-bold text-sm ${
                (summary?.amountMismatchCount ?? lastState?.amountMismatchCount ?? 0) > 0
                  ? 'text-red-700'
                  : 'text-emerald-700'
              }`}
            >
              {(summary?.amountMismatchCount ?? lastState?.amountMismatchCount ?? 0).toLocaleString(
                'en-IN'
              )}
            </div>
          </div>
          <div className="rounded-lg border border-slate-200 bg-white p-3">
            <div className="text-[11px] text-slate-500 font-medium">
              IPD / OPD &amp; Period Diffs
            </div>
            <div
              className={`mt-1 font-bold text-sm ${
                summary && summary.ipdOpdMismatchCount + summary.datePeriodMismatchCount > 0
                  ? 'text-red-700'
                  : 'text-emerald-700'
              }`}
            >
              {summary
                ? (
                    summary.ipdOpdMismatchCount + summary.datePeriodMismatchCount
                  ).toLocaleString('en-IN')
                : '0'}
            </div>
          </div>
        </div>

        {(summary?.unimportedExcelRowsCount ?? 0) > 0 && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-xs text-red-900 flex items-center justify-between flex-wrap gap-2">
            <span>
              <strong>{summary?.unimportedExcelRowsCount?.toLocaleString('en-IN')}</strong> Excel row(s)
              {(summary?.unimportedExcelAmount ?? 0) > 0
                ? ` (${formatInr(summary?.unimportedExcelAmount ?? 0)})`
                : ''}{' '}
              could not be parsed into the comparison set and require correction in Upload / Recovery.
            </span>
          </div>
        )}

        {/* Category Comparison Table */}
        {previewData && previewData.categoryComparison.length > 0 && (
          <div className="border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-2 flex-wrap">
              <span className="text-xs font-bold text-slate-900">
                Category-Wise Excel vs Database Reconciliation
              </span>
              <span className="text-[11px] text-slate-600 tabular-nums">
                Matched Exact: <strong>{previewData.summary.matchedCount}</strong> &middot;
                Total Differences: <strong>{previewData.totalDifferencesCount}</strong>
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left border-collapse">
                <thead className="bg-slate-50/70 border-b border-slate-200 text-slate-700">
                  <tr>
                    <th className="px-3.5 py-2">Category</th>
                    <th className="px-3 py-2 text-right">Excel Count</th>
                    <th className="px-3 py-2 text-right">DB Count</th>
                    <th className="px-3 py-2 text-right">Count Diff</th>
                    <th className="px-3 py-2 text-right">Excel Amount (₹)</th>
                    <th className="px-3 py-2 text-right">DB Amount (₹)</th>
                    <th className="px-3 py-2 text-right">Amount Diff</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 tabular-nums">
                  {previewData.categoryComparison.map((row) => {
                    const isSub = row.key === 'ipd' || row.key === 'opd';
                    const isGrand = row.key === 'grand_total';
                    return (
                      <tr
                        key={row.key}
                        className={
                          isGrand
                            ? 'bg-blue-50/70 font-bold text-slate-900'
                            : isSub
                              ? 'bg-slate-50/50 text-slate-700'
                              : 'hover:bg-slate-50 text-slate-800'
                        }
                      >
                        <td className={`px-3.5 py-2 ${isSub ? 'pl-7 text-[11px]' : 'font-semibold'}`}>
                          {isSub ? `↳ ${row.label}` : row.label}
                        </td>
                        <td className="px-3 py-2 text-right">{row.excelCount.toLocaleString('en-IN')}</td>
                        <td className="px-3 py-2 text-right">{row.dbCount.toLocaleString('en-IN')}</td>
                        <td
                          className={`px-3 py-2 text-right font-semibold ${
                            row.countDiff === 0 ? 'text-emerald-700' : 'text-red-700'
                          }`}
                        >
                          {row.countDiff > 0 ? `+${row.countDiff}` : row.countDiff}
                        </td>
                        <td className="px-3 py-2 text-right">{formatInr(row.excelAmountClaimed)}</td>
                        <td className="px-3 py-2 text-right">{formatInr(row.dbAmountClaimed)}</td>
                        <td
                          className={`px-3 py-2 text-right font-semibold ${
                            row.amountClaimedDiff === 0 ? 'text-emerald-700' : 'text-red-700'
                          }`}
                        >
                          {row.amountClaimedDiff > 0
                            ? `+${formatInr(row.amountClaimedDiff)}`
                            : formatInr(row.amountClaimedDiff)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Automated Integrity Checks */}
        {checksToShow.length > 0 && (
          <div className="space-y-2">
            <div className="text-xs font-bold text-slate-800">
              Automated Mathematical &amp; Integrity Verification
            </div>
            <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
              {checksToShow.map((chk) => (
                <div
                  key={chk.id}
                  className={`rounded-lg border p-3 text-xs ${
                    chk.passed
                      ? 'border-emerald-200 bg-emerald-50/50 text-emerald-950'
                      : 'border-amber-300 bg-amber-50 text-amber-950'
                  }`}
                >
                  <div className="flex items-center gap-1.5 font-bold">
                    {chk.passed ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                    ) : (
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-700 shrink-0" />
                    )}
                    <span>{chk.label}</span>
                  </div>
                  <p className="text-[11px] opacity-90 mt-1 leading-relaxed">{chk.detail}</p>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Itemized Differences Modal */}
      {diffModalOpen && previewData && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-6xl w-full border border-slate-200 shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
            <div className="px-6 py-4 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-3 shrink-0">
              <div>
                <h4 className="font-display font-bold text-slate-900 text-base">
                  Excel vs Database Itemized Differences ({previewData.totalDifferencesCount})
                </h4>
                <p className="text-xs text-slate-600 mt-0.5">
                  Sensitive bank account numbers remain strictly masked. Inspect discrepancies before applying any corrections.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDiffModalOpen(false)}
                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg"
                aria-label="Close differences dialog"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 border-b border-slate-200 bg-white flex flex-wrap items-center justify-between gap-2 shrink-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setDiffFilter('all')}
                  className={`px-2.5 py-1 rounded-md text-xs font-semibold border cursor-pointer ${
                    diffFilter === 'all'
                      ? 'bg-[#082653] text-white border-[#082653]'
                      : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                  }`}
                >
                  All ({previewData.differences.length})
                </button>
                {(
                  Object.keys(DIFF_CATEGORY_LABELS) as Array<
                    Exclude<ReconciliationDiscrepancyCategory, 'matched'>
                  >
                ).map((cat) => {
                  const cnt = previewData.differences.filter((d) => d.category === cat).length;
                  if (cnt === 0) return null;
                  return (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setDiffFilter(cat)}
                      className={`px-2.5 py-1 rounded-md text-xs font-semibold border cursor-pointer ${
                        diffFilter === cat
                          ? 'bg-[#0759C7] text-white border-[#0759C7]'
                          : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                      }`}
                    >
                      {DIFF_CATEGORY_LABELS[cat]} ({cnt})
                    </button>
                  );
                })}
              </div>

              <input
                type="search"
                value={diffQuery}
                onChange={(e) => setDiffQuery(e.target.value)}
                placeholder="Filter by CISF No, Sub-Bill, Name..."
                className="min-w-[220px] rounded-lg border border-slate-300 px-3 py-1.5 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>

            <div className="overflow-auto flex-1">
              <table className="w-full text-xs text-left border-collapse">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-700 sticky top-0">
                  <tr>
                    <th className="px-3 py-2.5">Type</th>
                    <th className="px-3 py-2.5">CISF / Sub-Bill</th>
                    <th className="px-3 py-2.5">Personnel</th>
                    <th className="px-3 py-2.5">Excel Record</th>
                    <th className="px-3 py-2.5">Database Record</th>
                    <th className="px-3 py-2.5">Proposed Correction</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredDifferences.map((d: ExcelReconciliationRecordDiff) => {
                    const cisf = d.excelRecord?.cisfNo || d.databaseRecord?.cisfNo || '-';
                    const sub = d.excelRecord?.subBillNo || d.databaseRecord?.subBillNo || '-';
                    const name =
                      d.excelRecord?.personnelName || d.databaseRecord?.personnelName || '-';
                    const maskedAcc =
                      d.excelRecord?.maskedAccount || d.databaseRecord?.maskedAccount || '—';

                    return (
                      <tr key={d.diffId} className="hover:bg-slate-50/70 align-top">
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <span
                            className={`inline-block px-2 py-0.5 rounded text-[11px] font-bold ${
                              d.severity === 'high'
                                ? 'bg-red-100 text-red-800'
                                : d.severity === 'medium'
                                  ? 'bg-amber-100 text-amber-800'
                                  : 'bg-blue-100 text-blue-800'
                            }`}
                          >
                            {d.categoryLabel}
                          </span>
                          <div className="text-[10px] text-slate-500 mt-1">{d.matchConfidence}</div>
                        </td>
                        <td className="px-3 py-2.5 font-mono whitespace-nowrap">
                          <div className="font-bold text-slate-900">{cisf}</div>
                          <div className="text-[11px] text-slate-600">Sub: {sub}</div>
                        </td>
                        <td className="px-3 py-2.5">
                          <div className="font-semibold text-slate-900">{name}</div>
                          <div className="text-[11px] text-slate-500 font-mono">
                            Acct: {maskedAcc}
                          </div>
                        </td>
                        <td className="px-3 py-2.5 tabular-nums">
                          {d.excelRecord ? (
                            <div className="space-y-0.5">
                              <div className="font-semibold text-slate-800">
                                {d.excelRecord.statusLabel}
                                {d.excelRecord.managementType
                                  ? ` (${d.excelRecord.managementType.toUpperCase()})`
                                  : ''}
                              </div>
                              <div>Claimed: {formatInr(d.excelRecord.amountClaimed)}</div>
                              <div>Passed: {formatInr(d.excelRecord.amountPassed)}</div>
                              <div className="text-[10px] text-slate-500">
                                Row #{d.excelRecord.sourceRow ?? '—'}
                              </div>
                            </div>
                          ) : (
                            <span className="text-slate-400 italic">Not in Excel</span>
                          )}
                        </td>
                        <td className="px-3 py-2.5 tabular-nums">
                          {d.databaseRecord ? (
                            <div className="space-y-0.5">
                              <div className="font-semibold text-slate-800">
                                {d.databaseRecord.statusLabel}
                                {d.databaseRecord.managementType
                                  ? ` (${d.databaseRecord.managementType.toUpperCase()})`
                                  : ''}
                              </div>
                              <div>Claimed: {formatInr(d.databaseRecord.amountClaimed)}</div>
                              <div>Passed: {formatInr(d.databaseRecord.amountPassed)}</div>
                              <div className="text-[10px] text-slate-500 font-mono">
                                Key: {d.databaseRecord.claimKey?.slice(0, 12) || '—'}
                              </div>
                            </div>
                          ) : (
                            <span className="text-slate-400 italic">Not in DB</span>
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-slate-800 max-w-xs">
                          <div className="font-semibold text-[#082653] uppercase text-[11px]">
                            {d.proposedAction.replace('_', ' ')}
                          </div>
                          <div className="text-[11px] text-slate-600 mt-0.5">
                            {d.proposedCorrectionSummary}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {filteredDifferences.length === 0 && (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                        No differences match the current filter.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            <div className="px-6 py-3 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-2 shrink-0">
              <button
                type="button"
                onClick={downloadReconciliationReport}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-800 text-xs font-semibold cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Download Full Report (.xlsx)</span>
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setDiffModalOpen(false)}
                  className="px-3.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 text-xs font-semibold cursor-pointer"
                >
                  Close
                </button>
                {!previewData.isExactMatch && reconFileBase64 && (
                  <button
                    type="button"
                    onClick={() => {
                      setDiffModalOpen(false);
                      setConfirmApplyCheckbox(false);
                      setApplyModalOpen(true);
                    }}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold cursor-pointer"
                  >
                    <Wrench className="w-3.5 h-3.5" />
                    <span>Review &amp; Apply Corrections</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Explicit Confirmation Modal for Applying Reconciliation */}
      {applyModalOpen && previewData && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-xl w-full border border-slate-200 shadow-2xl overflow-hidden">
            <div className="px-6 py-4 bg-amber-50 border-b border-amber-200 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-amber-950">
                <ShieldAlert className="w-5 h-5 text-amber-700 shrink-0" />
                <h4 className="font-display font-bold text-sm">
                  Confirm Data Reconciliation &amp; Pre-Change Backup
                </h4>
              </div>
              <button
                type="button"
                disabled={applyLoading}
                onClick={() => setApplyModalOpen(false)}
                className="p-1 text-slate-500 hover:text-slate-800 rounded"
                aria-label="Close confirmation dialog"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-6 space-y-4 text-xs text-slate-700">
              <p className="leading-relaxed">
                Select which verified Excel corrections to apply to Supabase for{' '}
                <strong className="text-slate-900">{previewData.fileName}</strong>. A complete
                pre-change database snapshot will be stored automatically in{' '}
                <code className="bg-slate-100 px-1 py-0.5 rounded">
                  claim_reconciliation_backups
                </code>{' '}
                before any row is updated or deleted.
              </p>

              <div className="space-y-2 border border-slate-200 rounded-lg p-3 bg-slate-50/70">
                <label className="flex items-center justify-between gap-2 cursor-pointer">
                  <span className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={applyCategories.insertMissing}
                      disabled={applyLoading || applicableDiffCounts.insert === 0}
                      onChange={(e) =>
                        setApplyCategories((p) => ({ ...p, insertMissing: e.target.checked }))
                      }
                    />
                    <span className="font-semibold text-slate-800">
                      Insert missing verified Excel claims
                    </span>
                  </span>
                  <span className="font-mono font-bold text-slate-900">
                    {applicableDiffCounts.insert}
                  </span>
                </label>

                <label className="flex items-center justify-between gap-2 cursor-pointer">
                  <span className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={applyCategories.updateMismatched}
                      disabled={applyLoading || applicableDiffCounts.update === 0}
                      onChange={(e) =>
                        setApplyCategories((p) => ({ ...p, updateMismatched: e.target.checked }))
                      }
                    />
                    <span className="font-semibold text-slate-800">
                      Update mismatched status, IPD/OPD, period, or amount fields
                    </span>
                  </span>
                  <span className="font-mono font-bold text-slate-900">
                    {applicableDiffCounts.update}
                  </span>
                </label>

                <label className="flex items-center justify-between gap-2 cursor-pointer">
                  <span className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={applyCategories.deduplicateDb}
                      disabled={applyLoading || applicableDiffCounts.deduplicate === 0}
                      onChange={(e) =>
                        setApplyCategories((p) => ({ ...p, deduplicateDb: e.target.checked }))
                      }
                    />
                    <span className="font-semibold text-slate-800">
                      Remove duplicate database records
                    </span>
                  </span>
                  <span className="font-mono font-bold text-red-700">
                    {applicableDiffCounts.deduplicate}
                  </span>
                </label>

                <label className="flex items-center justify-between gap-2 cursor-pointer">
                  <span className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={applyCategories.removeExcessDb}
                      disabled={applyLoading || applicableDiffCounts.removeExcess === 0}
                      onChange={(e) =>
                        setApplyCategories((p) => ({ ...p, removeExcessDb: e.target.checked }))
                      }
                    />
                    <span className="font-semibold text-slate-800">
                      Remove excess database records absent from verified Excel
                    </span>
                  </span>
                  <span className="font-mono font-bold text-red-700">
                    {applicableDiffCounts.removeExcess}
                  </span>
                </label>
              </div>

              <label className="flex items-start gap-2.5 bg-amber-50 border border-amber-200 rounded-lg p-3 text-amber-950 cursor-pointer">
                <input
                  type="checkbox"
                  checked={confirmApplyCheckbox}
                  disabled={applyLoading}
                  onChange={(e) => setConfirmApplyCheckbox(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  <strong>Explicit Administrator Confirmation:</strong> I have inspected the Excel vs
                  Database differences and confirm creating a pre-change backup and applying the{' '}
                  <strong>{selectedToApplyCount}</strong> selected reconciliation correction(s).
                </span>
              </label>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  disabled={applyLoading}
                  onClick={() => setApplyModalOpen(false)}
                  className="px-3.5 py-2 rounded-lg border border-slate-300 hover:bg-slate-50 text-slate-700 text-xs font-semibold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={applyLoading || !confirmApplyCheckbox || selectedToApplyCount === 0}
                  onClick={() => void handleApplyReconciliation()}
                  className="px-4 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  <span>
                    {applyLoading
                      ? 'Backing Up & Reconciling...'
                      : `Confirm & Apply (${selectedToApplyCount})`}
                  </span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
