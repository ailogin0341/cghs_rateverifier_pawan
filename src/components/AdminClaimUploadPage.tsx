import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Database,
  Download,
  FileSpreadsheet,
  History,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import * as XLSX from 'xlsx';
import {
  ClaimImportHistoryItem,
  ClaimImportMode,
  ClaimImportResponse,
  ClaimPortalStats,
  ClaimPreviewResponse,
  ClaimRejectedDecision,
  ClaimRejectedRow,
  ToastType,
} from '../types/cghs';
import { extractSafeApiError, safeParseJsonResponse } from '../utils/safeJson';
import { notifyClaimsRegisterUpdated } from './MedicalClaimAnalytics';

interface AdminClaimUploadPageProps {
  portalRole?: 'admin' | 'user';
  supabaseEnabled: boolean;
  sbFetch: (url: string, init?: RequestInit) => Promise<Response>;
  onLogAudit: (action: string, details: string) => void;
  onToast: (msg: string, type?: ToastType) => void;
}

function formatInr(amount: number): string {
  return `₹${(Number(amount) || 0).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

async function readFileAsBase64(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function AdminClaimUploadPage({
  portalRole = 'admin',
  supabaseEnabled,
  sbFetch,
  onLogAudit,
  onToast,
}: AdminClaimUploadPageProps) {
  const apiBase = portalRole === 'user' ? '/api/claims/register' : '/api/admin/claims';
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [importMode, setImportMode] = useState<ClaimImportMode>('update');
  const [selectedFileName, setSelectedFileName] = useState('');
  const [stagedBase64, setStagedBase64] = useState('');

  const [previewLoading, setPreviewLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [preview, setPreview] = useState<ClaimPreviewResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lastImportResult, setLastImportResult] = useState<{
    fileName: string;
    mode: ClaimImportMode;
    totalRows: number;
    importedCount: number;
    updatedCount: number;
    rejectedCount: number;
    duplicateCount: number;
    rejectedNotImportedCount: number;
    requiresCorrectionCount: number;
    remainingUnprocessedCount: number;
    rejectedAttemptedCount: number;
    rejectedImportedCount: number;
    storageSaved: boolean;
    rejectedRows: ClaimRejectedRow[];
  } | null>(null);

  // Two-Stage Admin Approval Dialog State
  const [approvalModalOpen, setApprovalModalOpen] = useState(false);
  const [approvalStep, setApprovalStep] = useState<'choose' | 'review_rejected'>('choose');
  const [selectedRejectedRowNums, setSelectedRejectedRowNums] = useState<number[]>([]);
  const [confirmRejectedCheckbox, setConfirmRejectedCheckbox] = useState(false);

  const [historyLoading, setHistoryLoading] = useState(false);
  const [history, setHistory] = useState<ClaimImportHistoryItem[]>([]);
  const [stats, setStats] = useState<ClaimPortalStats>({
    totalClaims: 0,
    uniquePersonnel: 0,
    totalClaimed: 0,
    totalPassed: 0,
    totalPending: 0,
  });
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [confirmDeleteBatchId, setConfirmDeleteBatchId] = useState<string | null>(null);
  const [lastFileDeleteTarget, setLastFileDeleteTarget] = useState<ClaimImportHistoryItem | null>(null);
  const [deletingBatchId, setDeletingBatchId] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      setStagedBase64('');
    };
  }, []);

  const fetchHistoryAndStats = useCallback(async () => {
    if (!supabaseEnabled) return;
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const resp = await sbFetch(`${apiBase}/history`, { cache: 'no-store' });
      const { data: parsedData, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        error?: string;
        history?: ClaimImportHistoryItem[];
        stats?: ClaimPortalStats;
      }>(resp);
      const data = parsedData ?? {};
      if (!resp.ok || !isJson || !data.ok) {
        setHistoryError(
          extractSafeApiError(resp, data, rawText, 'Unable to fetch claim import history.')
        );
        return;
      }
      setHistory(Array.isArray(data.history) ? data.history : []);
      if (data.stats) setStats(data.stats);
    } catch {
      setHistoryError('Unable to reach backend claim history service.');
    } finally {
      setHistoryLoading(false);
    }
  }, [supabaseEnabled, sbFetch, apiBase]);

  useEffect(() => {
    void fetchHistoryAndStats();
  }, [fetchHistoryAndStats]);

  const runPreview = useCallback(
    async (fileName: string, fileBase64: string, mode: ClaimImportMode) => {
      setErrorMsg(null);
      setPreviewLoading(true);
      try {
        const resp = await sbFetch(`${apiBase}/preview`, {
          method: 'POST',
          body: JSON.stringify({ fileName, fileBase64, mode }),
        });
        const { data: parsedData, rawText, isJson } = await safeParseJsonResponse<
          ClaimPreviewResponse & { error?: string }
        >(resp);
        if (!resp.ok || !isJson || !parsedData || !parsedData.ok) {
          setPreview(null);
          setErrorMsg(
            extractSafeApiError(resp, parsedData, rawText, 'Failed to validate Excel file.')
          );
          return;
        }
        setPreview(parsedData);
      } catch (err) {
        setPreview(null);
        setErrorMsg(
          err instanceof Error ? err.message : 'Unable to preview Excel file.'
        );
      } finally {
        setPreviewLoading(false);
      }
    },
    [sbFetch, apiBase]
  );

  const handleFileSelected = async (file: File) => {
    setErrorMsg(null);
    setLastImportResult(null);
    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.xlsx') && !lower.endsWith('.xls')) {
      setErrorMsg('Only .xlsx and .xls Excel files are supported.');
      return;
    }

    try {
      const b64 = await readFileAsBase64(file);
      setSelectedFileName(file.name);
      setStagedBase64(b64);
      await runPreview(file.name, b64, importMode);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to read selected file.');
    }
  };

  const handleModeChange = async (nextMode: ClaimImportMode) => {
    setImportMode(nextMode);
    if (selectedFileName && stagedBase64) {
      await runPreview(selectedFileName, stagedBase64, nextMode);
    }
  };

  const downloadRejectedExcel = (rows: ClaimRejectedRow[], baseFileName: string) => {
    if (!rows || rows.length === 0) return;
    const sheetData = rows.map((r) => ({
      'Excel Row No.': r.rowNumber,
      'Sub-Bill No. (Col B)': r.subBillNo || '-',
      'CISF No. (Col C)': r.cisfNo || '-',
      'Rank (Col D)': r.rank || '-',
      'Name (Col E)': r.name || '-',
      'Patient Name & Relation (Col G)': r.patientRelation || '-',
      'Amount Claimed (Col H)': r.amountClaimed ?? '',
      'Amount Passed (Col M)': r.amountPassed ?? '',
      Remarks: r.remarks || '',
      Category: r.rejectionCategory || 'missing_or_invalid',
      'Rejection Reason': r.reason,
      'Action Required': r.requiresCorrection
        ? 'Correct in source Excel file'
        : r.rejectionCategory === 'duplicate'
          ? 'Duplicate (use Update with modified fields or Replace mode)'
          : 'Review for approved safe import',
    }));
    const ws = XLSX.utils.json_to_sheet(sheetData);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Rejected Records');
    const cleanBase = (baseFileName || 'claim_register').replace(/\.[^.]+$/, '');
    XLSX.writeFile(wb, `${cleanBase}_rejected_records.xlsx`);
  };

  const executeImport = async (
    decision: ClaimRejectedDecision,
    approvedRejectedRows?: number[] | 'all',
    confirmRejectedImport = false
  ) => {
    if (!selectedFileName || !stagedBase64 || !preview) return;

    if (decision === 'cancel') {
      resetSelection();
      onToast('Excel upload cancelled. No database records were modified.', 'info');
      return;
    }

    setImporting(true);
    setErrorMsg(null);
    try {
      const resp = await sbFetch(`${apiBase}/import`, {
        method: 'POST',
        body: JSON.stringify({
          fileName: selectedFileName,
          fileBase64: stagedBase64,
          mode: importMode,
          rejectedDecision: decision,
          approvedRejectedRows,
          confirmRejectedImport,
        }),
      });
      const { data: parsedData, rawText, isJson } =
        await safeParseJsonResponse<ClaimImportResponse>(resp);
      const data = parsedData ?? ({} as ClaimImportResponse);

      if (!resp.ok || !isJson || !data.ok) {
        const msg = extractSafeApiError(
          resp,
          data,
          rawText,
          'Import failed. Existing records remain safe.'
        );
        setErrorMsg(msg);
        if (Array.isArray(data.rejectedRows) && data.rejectedRows.length > 0) {
          setLastImportResult({
            fileName: selectedFileName,
            mode: importMode,
            totalRows: data.totalRows ?? preview.totalRows,
            importedCount: 0,
            updatedCount: 0,
            rejectedCount: data.rejectedCount ?? data.rejectedRows.length,
            duplicateCount: data.duplicateCount ?? 0,
            rejectedNotImportedCount:
              data.rejectedNotImportedCount ?? data.rejectedRows.length,
            requiresCorrectionCount:
              data.requiresCorrectionCount ??
              data.rejectedRows.filter((r) => r.requiresCorrection).length,
            remainingUnprocessedCount:
              data.remainingUnprocessedCount ?? data.rejectedRows.length,
            rejectedAttemptedCount: data.rejectedAttemptedCount ?? 0,
            rejectedImportedCount: data.rejectedImportedCount ?? 0,
            storageSaved: false,
            rejectedRows: data.rejectedRows,
          });
        }
        setApprovalModalOpen(false);
        onToast(msg, 'error');
        return;
      }

      setLastImportResult({
        fileName: data.fileName || selectedFileName,
        mode: data.mode || importMode,
        totalRows: data.totalRows ?? preview.totalRows,
        importedCount: data.importedCount ?? 0,
        updatedCount: data.updatedCount ?? 0,
        rejectedCount: data.rejectedCount ?? 0,
        duplicateCount: data.duplicateCount ?? 0,
        rejectedNotImportedCount:
          data.rejectedNotImportedCount ?? (Array.isArray(data.rejectedRows) ? data.rejectedRows.length : 0),
        requiresCorrectionCount:
          data.requiresCorrectionCount ??
          (Array.isArray(data.rejectedRows)
            ? data.rejectedRows.filter((r) => r.requiresCorrection).length
            : 0),
        remainingUnprocessedCount:
          data.remainingUnprocessedCount ??
          (Array.isArray(data.rejectedRows) ? data.rejectedRows.length : 0),
        rejectedAttemptedCount: data.rejectedAttemptedCount ?? 0,
        rejectedImportedCount: data.rejectedImportedCount ?? 0,
        storageSaved: Boolean(data.storageSaved),
        rejectedRows: Array.isArray(data.rejectedRows) ? data.rejectedRows : [],
      });

      setApprovalModalOpen(false);
      setConfirmRejectedCheckbox(false);
      setSelectedRejectedRowNums([]);
      setSelectedFileName('');
      setStagedBase64('');
      setPreview(null);

      onLogAudit(
        'CLAIM_EXCEL_IMPORT',
        `Imported ${data.fileName || selectedFileName} (${importMode}, decision=${decision}): ${data.importedCount ?? 0} inserted, ${data.updatedCount ?? 0} updated, ${data.rejectedCount ?? 0} rejected`
      );
      const skippedDup = data.duplicateCount ?? 0;
      onToast(
        skippedDup > 0
          ? `Claim register processed (${data.importedCount ?? 0} added, ${data.updatedCount ?? 0} updated, ${skippedDup} duplicates skipped).`
          : `Claim register imported (${data.importedCount ?? 0} added, ${data.updatedCount ?? 0} updated).`,
        'success'
      );

      await fetchHistoryAndStats();
      notifyClaimsRegisterUpdated();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to import medical claim register.'
      );
      onToast('Claim Excel import failed.', 'error');
    } finally {
      setImporting(false);
    }
  };

  const handleConfirmImport = async () => {
    if (!selectedFileName || !stagedBase64 || !preview) return;
    if (preview.rejectedCount > 0 || preview.rejectedRows.length > 0) {
      setApprovalStep('choose');
      setConfirmRejectedCheckbox(false);
      setSelectedRejectedRowNums(preview.rejectedRows.map((r) => r.rowNumber));
      setApprovalModalOpen(true);
      return;
    }
    if (preview.validCount === 0) return;
    await executeImport('valid_only');
  };

  const resetSelection = () => {
    setSelectedFileName('');
    setStagedBase64('');
    setPreview(null);
    setApprovalModalOpen(false);
    setApprovalStep('choose');
    setSelectedRejectedRowNums([]);
    setConfirmRejectedCheckbox(false);
    setErrorMsg(null);
  };

  const handleDeleteBatch = async (item: ClaimImportHistoryItem) => {
    if (portalRole !== 'admin' || deletingBatchId) return;
    setDeletingBatchId(item.id);
    try {
      const resp = await sbFetch(`/api/admin/claims/history/${encodeURIComponent(item.id)}`, {
        method: 'DELETE',
        cache: 'no-store',
      });
      const { data: parsedData, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        error?: string;
        remainingHistoryCount?: number;
        registerCleared?: boolean;
        stats?: ClaimPortalStats;
      }>(resp);
      const data = parsedData ?? {};
      if (!resp.ok || !isJson || !data.ok) {
        onToast(
          extractSafeApiError(resp, data, rawText, 'Failed to delete claim upload batch.'),
          'error'
        );
        return;
      }
      setConfirmDeleteBatchId(null);
      setLastFileDeleteTarget(null);
      setHistory((prev) => prev.filter((h) => h.id !== item.id));
      if (data.stats) {
        setStats(data.stats);
      }
      if (data.registerCleared || data.remainingHistoryCount === 0) {
        setLastImportResult(null);
      }
      onLogAudit(
        'CLAIM_BATCH_DELETED',
        `Deleted upload batch ${item.fileName} (${item.id}) uploaded by ${item.importedBy || 'unknown'}`
      );
      onToast(`Removed upload batch: ${item.fileName}`, 'success');
      await fetchHistoryAndStats();
      notifyClaimsRegisterUpdated();
    } catch {
      onToast('Unable to delete claim upload batch.', 'error');
    } finally {
      setDeletingBatchId(null);
    }
  };

  if (!supabaseEnabled) {
    return (
      <div className="bg-amber-50 border border-amber-200 rounded-xl p-6 text-amber-900 text-sm">
        Supabase backend must be configured to upload and store Medical Claim Status registers.
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Top Grid: Upload & Mode + Database Summary */}
      <div className="grid lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 bg-white rounded-xl border border-slate-200 p-6 space-y-5">
          <div className="flex items-start justify-between gap-4 flex-wrap">
            <div>
              <h3 className="font-display font-bold text-slate-900 text-base flex items-center gap-2">
                <FileSpreadsheet className="w-5 h-5 text-blue-700" />
                <span>Upload Medical Claim Register (.xlsx / .xls)</span>
              </h3>
              <p className="text-xs text-slate-600 mt-1">
                Strictly reads <strong>Col B</strong> (R/NO / Sub-Bill No.),{' '}
                <strong>Col C</strong> (CISF No.), <strong>Col D</strong> (Rank),{' '}
                <strong>Col E</strong> (Name), <strong>Col G</strong> (Patient Name &amp; Relation),{' '}
                <strong>Col H</strong> (Amount Claimed), <strong>Col M</strong> (Amount Passed),{' '}
                <strong>Col N</strong> (Account No.), and the existing <strong>Remarks</strong> column.
              </p>
            </div>
          </div>

          {/* Import Mode Selector */}
          <div className="grid sm:grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => void handleModeChange('update')}
              className={`p-3.5 rounded-lg border text-left transition-colors ${
                importMode === 'update'
                  ? 'border-blue-600 bg-blue-50/70'
                  : 'border-slate-200 hover:bg-slate-50'
              }`}
            >
              <div className="font-semibold text-sm text-slate-900">
                Update &amp; Merge (Recommended)
              </div>
              <div className="text-xs text-slate-600 mt-0.5">
                Updates matching existing claims and adds new claims without losing or duplicating valid records.
              </div>
            </button>

            <button
              type="button"
              onClick={() => void handleModeChange('replace')}
              className={`p-3.5 rounded-lg border text-left transition-colors ${
                importMode === 'replace'
                  ? 'border-amber-600 bg-amber-50/70'
                  : 'border-slate-200 hover:bg-slate-50'
              }`}
            >
              <div className="font-semibold text-sm text-slate-900">
                Replace All Records
              </div>
              <div className="text-xs text-slate-600 mt-0.5">
                Atomically replaces active claims with the uploaded file. Existing data stays intact if validation fails.
              </div>
            </button>
          </div>

          {/* Dropzone */}
          <div
            onClick={() => fileInputRef.current?.click()}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              const file = e.dataTransfer.files?.[0];
              if (file) void handleFileSelected(file);
            }}
            className={`border-2 border-dashed rounded-xl p-7 text-center cursor-pointer transition-colors ${
              dragOver
                ? 'border-blue-600 bg-blue-50'
                : 'border-slate-300 hover:border-slate-400 bg-slate-50/50'
            }`}
          >
            <Upload className="w-9 h-9 text-blue-700 mx-auto mb-2.5" />
            <div className="font-semibold text-sm text-slate-800">
              {selectedFileName
                ? `Selected: ${selectedFileName}`
                : 'Drop Medical Claim Excel here or click to browse'}
            </div>
            <div className="text-xs text-slate-500 mt-1">
              Supports .xlsx and .xls up to 20 MB &middot; Preview runs before database commit
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept=".xlsx,.xls"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleFileSelected(file);
                e.target.value = '';
              }}
            />
          </div>

          {previewLoading && (
            <div className="bg-blue-50 border border-blue-200 text-blue-800 text-xs p-3 rounded-lg font-medium">
              Parsing and validating Excel columns B, C, D, E, G, H, M, N and Remarks...
            </div>
          )}

          {errorMsg && (
            <div
              role="alert"
              className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-800 text-xs p-3 rounded-lg"
            >
              <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {lastImportResult && (
            <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-4 space-y-3">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <div className="flex items-center gap-2 text-emerald-900 font-semibold text-sm">
                  <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                  <span>
                    Final Import Summary: {lastImportResult.fileName} ({lastImportResult.mode.toUpperCase()})
                  </span>
                </div>
                {lastImportResult.rejectedRows.length > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      downloadRejectedExcel(lastImportResult.rejectedRows, lastImportResult.fileName)
                    }
                    className="inline-flex items-center gap-1.5 bg-white hover:bg-red-50 text-red-800 border border-red-300 px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download Rejected Records (.xlsx)</span>
                  </button>
                )}
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs text-emerald-950 tabular-nums">
                <div className="bg-white/80 border border-emerald-200 rounded px-2.5 py-1.5">
                  <div className="text-[11px] text-slate-600">Total Detected</div>
                  <div className="font-bold text-slate-900">{lastImportResult.totalRows}</div>
                </div>
                <div className="bg-white/80 border border-emerald-200 rounded px-2.5 py-1.5">
                  <div className="text-[11px] text-slate-600">Inserted</div>
                  <div className="font-bold text-emerald-700">{lastImportResult.importedCount}</div>
                </div>
                <div className="bg-white/80 border border-emerald-200 rounded px-2.5 py-1.5">
                  <div className="text-[11px] text-slate-600">Updated</div>
                  <div className="font-bold text-blue-700">{lastImportResult.updatedCount}</div>
                </div>
                <div className="bg-white/80 border border-emerald-200 rounded px-2.5 py-1.5">
                  <div className="text-[11px] text-slate-600">Duplicates Skipped</div>
                  <div className="font-bold text-amber-700">{lastImportResult.duplicateCount}</div>
                </div>
                <div className="bg-white/80 border border-emerald-200 rounded px-2.5 py-1.5">
                  <div className="text-[11px] text-slate-600">Rejected Not Imported</div>
                  <div className="font-bold text-red-700">
                    {lastImportResult.rejectedNotImportedCount}
                  </div>
                </div>
                <div className="bg-white/80 border border-emerald-200 rounded px-2.5 py-1.5">
                  <div className="text-[11px] text-slate-600">Requiring Correction</div>
                  <div className="font-bold text-red-700">
                    {lastImportResult.requiresCorrectionCount}
                  </div>
                </div>
                <div className="bg-white/80 border border-emerald-200 rounded px-2.5 py-1.5">
                  <div className="text-[11px] text-slate-600">Remaining Unprocessed</div>
                  <div className="font-bold text-slate-800">
                    {lastImportResult.remainingUnprocessedCount}
                  </div>
                </div>
                {lastImportResult.rejectedAttemptedCount > 0 && (
                  <div className="bg-white/80 border border-emerald-200 rounded px-2.5 py-1.5">
                    <div className="text-[11px] text-slate-600">Rejected Rescued</div>
                    <div className="font-bold text-emerald-800">
                      {lastImportResult.rejectedImportedCount} /{' '}
                      {lastImportResult.rejectedAttemptedCount}
                    </div>
                  </div>
                )}
              </div>

              {lastImportResult.storageSaved && (
                <div className="text-xs text-emerald-800">
                  Original Excel file archived in private Supabase Storage.
                </div>
              )}

              {lastImportResult.rejectedRows.length > 0 && (
                <div className="bg-white border border-red-200 rounded-lg overflow-hidden">
                  <div className="px-3 py-2 bg-red-50 border-b border-red-200 text-xs font-semibold text-red-900">
                    Rejected / Unimported Records ({lastImportResult.rejectedRows.length})
                  </div>
                  <div className="overflow-x-auto max-h-56">
                    <table className="w-full text-xs text-left border-collapse">
                      <thead className="bg-slate-50 border-b border-slate-200 text-slate-700 sticky top-0">
                        <tr>
                          <th className="px-3 py-2">Excel Row No.</th>
                          <th className="px-3 py-2">CISF No.</th>
                          <th className="px-3 py-2">Sub-Bill No.</th>
                          <th className="px-3 py-2">Name</th>
                          <th className="px-3 py-2 text-right">Amount Claimed</th>
                          <th className="px-3 py-2 text-right">Amount Passed</th>
                          <th className="px-3 py-2">Rejection Reason</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {lastImportResult.rejectedRows.map((rej, idx) => (
                          <tr key={`final-rej-${rej.rowNumber}-${idx}`} className="hover:bg-red-50/30">
                            <td className="px-3 py-1.5 font-mono tabular-nums text-slate-700">
                              {rej.rowNumber}
                            </td>
                            <td className="px-3 py-1.5 font-mono text-slate-900">{rej.cisfNo}</td>
                            <td className="px-3 py-1.5 font-mono text-slate-700">
                              {rej.subBillNo || '-'}
                            </td>
                            <td className="px-3 py-1.5 text-slate-800">{rej.name}</td>
                            <td className="px-3 py-1.5 text-right tabular-nums text-slate-800">
                              {typeof rej.amountClaimed === 'number'
                                ? formatInr(rej.amountClaimed)
                                : rej.amountClaimed || '-'}
                            </td>
                            <td className="px-3 py-1.5 text-right tabular-nums text-slate-800">
                              {typeof rej.amountPassed === 'number'
                                ? formatInr(rej.amountPassed)
                                : rej.amountPassed || '-'}
                            </td>
                            <td className="px-3 py-1.5 text-red-800">{rej.reason}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Database Status Card */}
        <div className="bg-white rounded-xl border border-slate-200 p-6 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between gap-2 mb-4">
              <h3 className="font-display font-bold text-slate-900 text-base flex items-center gap-2">
                <Database className="w-5 h-5 text-blue-700" />
                <span>Portal Claim Totals</span>
              </h3>
              <button
                type="button"
                onClick={() => void fetchHistoryAndStats()}
                disabled={historyLoading}
                className="p-1.5 text-slate-500 hover:text-slate-800 border border-slate-200 rounded-lg"
                title="Refresh stats"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${historyLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>

            <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg text-sm">
              <div className="flex justify-between px-4 py-2.5">
                <span className="text-slate-600">Total Claim Records</span>
                <span className="font-bold text-slate-900 tabular-nums">
                  {stats.totalClaims.toLocaleString('en-IN')}
                </span>
              </div>
              <div className="flex justify-between px-4 py-2.5">
                <span className="text-slate-600">Unique Personnel</span>
                <span className="font-semibold text-slate-900 tabular-nums">
                  {stats.uniquePersonnel.toLocaleString('en-IN')}
                </span>
              </div>
              <div className="flex justify-between px-4 py-2.5">
                <span className="text-slate-600">Total Claimed</span>
                <span className="font-semibold text-slate-900 tabular-nums">
                  {formatInr(stats.totalClaimed)}
                </span>
              </div>
              <div className="flex justify-between px-4 py-2.5">
                <span className="text-slate-600">Total Passed</span>
                <span className="font-semibold text-emerald-700 tabular-nums">
                  {formatInr(stats.totalPassed)}
                </span>
              </div>
              <div className="flex justify-between px-4 py-2.5">
                <span className="text-slate-600">Total Pending</span>
                <span className="font-semibold text-amber-700 tabular-nums">
                  {formatInr(stats.totalPending)}
                </span>
              </div>
            </div>
          </div>

          <p className="text-xs text-slate-500 mt-4 leading-relaxed">
            Account Numbers are hashed on the backend and never displayed in plain text or exposed to browser storage.
          </p>
        </div>
      </div>

      {/* Preview & Validation Card */}
      {preview && (
        <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between flex-wrap gap-3">
            <div>
              <h3 className="font-display font-bold text-slate-900 text-base">
                Pre-Import Validation &amp; Preview ({preview.fileName})
              </h3>
              <p className="text-xs text-slate-600 mt-0.5 tabular-nums">
                Total Rows: <strong>{preview.totalRows}</strong> &middot; Valid:{' '}
                <strong className="text-emerald-700">{preview.validCount}</strong> &middot; Will Insert:{' '}
                <strong>{preview.willInsertCount}</strong> &middot; Will Update:{' '}
                <strong>{preview.willUpdateCount}</strong>
                {(preview.willSkipDuplicateCount ?? 0) > 0 && (
                  <>
                    {' '}&middot; Duplicates (Skip):{' '}
                    <strong className="text-amber-700">{preview.willSkipDuplicateCount}</strong>
                  </>
                )}
                {(preview.willRemoveCount ?? 0) > 0 && (
                  <>
                    {' '}&middot; Will Remove Stale:{' '}
                    <strong className="text-amber-700">{preview.willRemoveCount}</strong>
                  </>
                )}
                {' '}&middot; Rejected:{' '}
                <strong className="text-red-700">{preview.rejectedCount}</strong>
              </p>
            </div>

            <div className="flex items-center gap-2 shrink-0 flex-wrap">
              {preview.rejectedRows.length > 0 && (
                <button
                  type="button"
                  onClick={() => downloadRejectedExcel(preview.rejectedRows, preview.fileName)}
                  disabled={importing}
                  className="border border-red-200 bg-red-50/70 hover:bg-red-100 text-red-800 px-3 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download Rejected (.xlsx)</span>
                </button>
              )}
              <button
                type="button"
                onClick={resetSelection}
                disabled={importing}
                className="border border-slate-300 hover:bg-slate-50 text-slate-700 px-3 py-2 rounded-lg text-xs font-semibold whitespace-nowrap"
              >
                Cancel Upload
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmImport()}
                disabled={importing || (preview.validCount === 0 && preview.rejectedRows.length === 0)}
                className="bg-blue-700 hover:bg-blue-800 disabled:opacity-50 text-white px-4 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap"
              >
                <CheckCircle2 className="w-4 h-4" />
                <span>
                  {importing
                    ? 'Importing...'
                    : preview.rejectedCount > 0
                      ? `Review & Import (${preview.validCount} Valid, ${preview.rejectedCount} Rejected)`
                      : `Confirm & Import (${preview.validCount} Valid Rows)`}
                </span>
              </button>
            </div>
          </div>

          <div className="px-6 py-2.5 bg-blue-50 border-b border-blue-200 text-xs text-blue-900 font-medium">
            Stage 1 Preview — zero records saved yet. Review the validation breakdown below and click{' '}
            <strong>{preview.rejectedCount > 0 ? 'Review & Import' : 'Confirm & Import'}</strong> to proceed.
          </div>

          {/* Stage 1 Detailed Validation Summary Strip */}
          <div className="px-6 py-3 bg-slate-50 border-b border-slate-200 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 text-xs tabular-nums">
            <div className="bg-white border border-slate-200 rounded-lg px-3 py-2">
              <div className="text-[11px] text-slate-500">Total Excel Records</div>
              <div className="font-bold text-slate-900 text-sm">{preview.totalRows}</div>
            </div>
            <div className="bg-white border border-emerald-200 rounded-lg px-3 py-2">
              <div className="text-[11px] text-emerald-700">Valid Records</div>
              <div className="font-bold text-emerald-800 text-sm">{preview.validCount}</div>
            </div>
            <div className="bg-white border border-red-200 rounded-lg px-3 py-2">
              <div className="text-[11px] text-red-700">Rejected Records</div>
              <div className="font-bold text-red-800 text-sm">{preview.rejectedCount}</div>
            </div>
            <div className="bg-white border border-amber-200 rounded-lg px-3 py-2">
              <div className="text-[11px] text-amber-800">Duplicate Records</div>
              <div className="font-bold text-amber-900 text-sm">{preview.duplicateCount}</div>
            </div>
            <div className="bg-white border border-orange-200 rounded-lg px-3 py-2">
              <div className="text-[11px] text-orange-800">Missing / Invalid Fields</div>
              <div className="font-bold text-orange-900 text-sm">
                {preview.missingOrInvalidCount ?? 0}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-lg px-3 py-2">
              <div className="text-[11px] text-slate-600">DB Constraint Conflicts</div>
              <div className="font-bold text-slate-900 text-sm">{preview.conflictCount ?? 0}</div>
            </div>
          </div>

          {preview.warnings.length > 0 && (
            <div className="px-6 py-3 bg-amber-50 border-b border-amber-200 text-xs text-amber-900 space-y-1">
              {preview.warnings.map((w, i) => (
                <div key={i} className="flex items-start gap-2">
                  <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0 text-amber-700" />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}

          {/* Valid Rows Preview Table */}
          <div className="overflow-x-auto max-h-96">
            <table className="w-full text-xs text-left border-collapse">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-700 sticky top-0">
                <tr>
                  <th className="px-4 py-2.5">Row</th>
                  <th className="px-4 py-2.5">Sub-Bill No.</th>
                  <th className="px-4 py-2.5">CISF No.</th>
                  <th className="px-4 py-2.5">Rank</th>
                  <th className="px-4 py-2.5">Name</th>
                  <th className="px-4 py-2.5">Patient &amp; Relation</th>
                  <th className="px-4 py-2.5 text-right">Claimed</th>
                  <th className="px-4 py-2.5 text-right">Passed</th>
                  <th className="px-4 py-2.5">Account (Masked)</th>
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5">Remarks</th>
                  <th className="px-4 py-2.5">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {preview.previewRows.map((row) => (
                  <tr
                    key={`${row.sourceRow}-${row.cisfNo}-${row.subBillNo || ''}`}
                    className="hover:bg-slate-50"
                  >
                    <td className="px-4 py-2 text-slate-500 tabular-nums">{row.sourceRow}</td>
                    <td className="px-4 py-2 font-mono text-slate-700">
                      {row.subBillNo || '-'}
                    </td>
                    <td className="px-4 py-2 font-mono font-semibold text-slate-900">
                      {row.cisfNo}
                    </td>
                    <td className="px-4 py-2 text-slate-700">{row.rank}</td>
                    <td className="px-4 py-2 text-slate-900 font-medium">{row.name}</td>
                    <td className="px-4 py-2 text-slate-700">
                      {row.patientRelation || '-'}
                    </td>
                    <td className="px-4 py-2 text-right tabular-nums text-slate-900">
                      {formatInr(row.amountClaimed)}
                    </td>
                    <td className="px-4 py-2 text-right tabular-nums text-emerald-700 font-semibold">
                      {formatInr(row.amountPassed)}
                    </td>
                    <td className="px-4 py-2 font-mono text-slate-600">{row.maskedAccount}</td>
                    <td className="px-4 py-2 text-slate-800 font-medium">{row.claimStatus}</td>
                    <td
                      className="px-4 py-2 text-slate-600 max-w-[200px] truncate"
                      title={row.remarks || ''}
                    >
                      {row.remarks || '-'}
                    </td>
                    <td
                      className={`px-4 py-2 font-semibold ${
                        row.action === 'Duplicate (Skip)'
                          ? 'text-amber-700'
                          : row.action === 'Insert'
                            ? 'text-emerald-700'
                            : 'text-blue-700'
                      }`}
                    >
                      {row.action}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {preview.previewTruncated && (
            <div className="px-6 py-2 bg-slate-50 border-t border-slate-200 text-xs text-slate-500">
              Showing first 150 valid rows in preview. All {preview.validCount} valid rows will be imported on confirm.
            </div>
          )}

          {/* Rejected Rows Table */}
          {preview.rejectedRows.length > 0 && (
            <div className="border-t border-slate-200">
              <div className="px-6 py-3 bg-red-50/70 border-b border-red-200 flex items-center justify-between gap-2 text-xs font-semibold text-red-900">
                <div className="flex items-center gap-2">
                  <XCircle className="w-4 h-4 text-red-700 shrink-0" />
                  <span>Rejected / Skipped Rows ({preview.rejectedRows.length})</span>
                </div>
                <span className="text-[11px] font-normal text-red-800">
                  Not discarded — review or approve in Stage 2 before import
                </span>
              </div>
              <div className="overflow-x-auto max-h-72">
                <table className="w-full text-xs text-left border-collapse">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-700 sticky top-0">
                    <tr>
                      <th className="px-4 py-2">Excel Row No.</th>
                      <th className="px-4 py-2">CISF No.</th>
                      <th className="px-4 py-2">Sub-Bill No.</th>
                      <th className="px-4 py-2">Name</th>
                      <th className="px-4 py-2 text-right">Amount Claimed</th>
                      <th className="px-4 py-2 text-right">Amount Passed</th>
                      <th className="px-4 py-2">Rejection Reason</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {preview.rejectedRows.map((rej, idx) => (
                      <tr key={`${rej.rowNumber}-${idx}`} className="bg-red-50/20">
                        <td className="px-4 py-2 font-mono text-slate-700 tabular-nums">
                          {rej.rowNumber}
                        </td>
                        <td className="px-4 py-2 font-mono text-slate-800">{rej.cisfNo}</td>
                        <td className="px-4 py-2 font-mono text-slate-700">
                          {rej.subBillNo || '-'}
                        </td>
                        <td className="px-4 py-2 text-slate-800">{rej.name}</td>
                        <td className="px-4 py-2 text-right tabular-nums text-slate-800">
                          {typeof rej.amountClaimed === 'number'
                            ? formatInr(rej.amountClaimed)
                            : rej.amountClaimed || '-'}
                        </td>
                        <td className="px-4 py-2 text-right tabular-nums text-slate-800">
                          {typeof rej.amountPassed === 'number'
                            ? formatInr(rej.amountPassed)
                            : rej.amountPassed || '-'}
                        </td>
                        <td className="px-4 py-2 text-red-800">{rej.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Stage 2: Custom Admin Approval & Rejected Records Review Modal */}
      {approvalModalOpen && preview && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4"
          onClick={() => {
            if (!importing) setApprovalModalOpen(false);
          }}
        >
          <div
            className={`bg-white rounded-xl border border-slate-200 shadow-2xl w-full overflow-hidden flex flex-col max-h-[90vh] ${
              approvalStep === 'review_rejected' ? 'max-w-5xl' : 'max-w-xl'
            }`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-6 py-4 bg-slate-900 text-white flex items-center justify-between shrink-0">
              <div className="flex items-center gap-2">
                <ShieldAlert className="w-5 h-5 text-amber-400 shrink-0" />
                <div>
                  <h3 className="font-display font-bold text-base">
                    {approvalStep === 'choose'
                      ? 'Stage 2: Import Approval Required'
                      : 'Review & Approve Rejected Records'}
                  </h3>
                  <p className="text-xs text-slate-300">
                    {preview.fileName} &middot; {preview.validCount} Valid &middot;{' '}
                    {preview.rejectedCount} Rejected
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={importing}
                onClick={() => setApprovalModalOpen(false)}
                aria-label="Close approval modal"
                className="p-1 text-slate-300 hover:text-white rounded"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {approvalStep === 'choose' ? (
              <div className="p-6 space-y-5 overflow-y-auto">
                <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 text-xs text-amber-950 space-y-1.5">
                  <div className="font-semibold text-sm text-amber-900">
                    {preview.rejectedCount} record(s) were rejected during Stage 1 validation.
                  </div>
                  <p className="leading-relaxed">
                    Rejection breakdown: <strong>{preview.duplicateCount}</strong> duplicate(s),{' '}
                    <strong>{preview.missingOrInvalidCount ?? 0}</strong> missing or invalid field(s),
                    and <strong>{preview.conflictCount ?? 0}</strong> conflict(s). No records have
                    been saved to Supabase yet.
                  </p>
                </div>

                <div className="space-y-3">
                  {/* Option 1 */}
                  <button
                    type="button"
                    disabled={importing || preview.validCount === 0}
                    onClick={() => void executeImport('valid_only')}
                    className="w-full text-left p-4 rounded-xl border border-emerald-300 bg-emerald-50/60 hover:bg-emerald-100/70 disabled:opacity-50 transition-colors"
                  >
                    <div className="font-semibold text-sm text-emerald-950">
                      Option 1: Import Valid Records Only ({preview.validCount})
                    </div>
                    <div className="text-xs text-emerald-800 mt-1">
                      Imports all valid records, skips rejected records, and keeps rejected records available to review and download.
                    </div>
                  </button>

                  {/* Option 2 */}
                  <button
                    type="button"
                    disabled={importing}
                    onClick={() => {
                      setConfirmRejectedCheckbox(false);
                      setSelectedRejectedRowNums(preview.rejectedRows.map((r) => r.rowNumber));
                      setApprovalStep('review_rejected');
                    }}
                    className="w-full text-left p-4 rounded-xl border border-blue-300 bg-blue-50/60 hover:bg-blue-100/70 disabled:opacity-50 transition-colors"
                  >
                    <div className="font-semibold text-sm text-blue-950">
                      Option 2: Import Valid + Rejected Records (Review &amp; Approve)
                    </div>
                    <div className="text-xs text-blue-800 mt-1">
                      Inspect all rejected records with their exact Excel row numbers and rejection reasons, and confirm safe import without bypassing duplicates or database constraints.
                    </div>
                  </button>

                  {/* Option 3 */}
                  <button
                    type="button"
                    disabled={importing}
                    onClick={() => void executeImport('cancel')}
                    className="w-full text-left p-4 rounded-xl border border-slate-300 bg-white hover:bg-red-50/50 hover:border-red-300 transition-colors"
                  >
                    <div className="font-semibold text-sm text-slate-900">
                      Option 3: Cancel Upload
                    </div>
                    <div className="text-xs text-slate-600 mt-1">
                      Cancels the entire operation. Zero valid or rejected records are inserted, updated, or deleted.
                    </div>
                  </button>
                </div>
              </div>
            ) : (
              <div className="p-6 space-y-4 flex-1 overflow-hidden flex flex-col">
                <div className="flex items-center justify-between flex-wrap gap-2 text-xs">
                  <div className="text-slate-700">
                    Selected <strong>{selectedRejectedRowNums.length}</strong> of{' '}
                    <strong>{preview.rejectedRows.length}</strong> rejected record(s). Duplicates
                    and missing mandatory fields never bypass database constraints.
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedRejectedRowNums(preview.rejectedRows.map((r) => r.rowNumber))
                      }
                      className="px-2.5 py-1 rounded border border-slate-300 hover:bg-slate-50 font-medium text-slate-700"
                    >
                      Select All
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedRejectedRowNums([])}
                      className="px-2.5 py-1 rounded border border-slate-300 hover:bg-slate-50 font-medium text-slate-700"
                    >
                      Clear Selection
                    </button>
                  </div>
                </div>

                <div className="overflow-auto border border-slate-200 rounded-lg flex-1 min-h-[200px]">
                  <table className="w-full text-xs text-left border-collapse">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-700 sticky top-0">
                      <tr>
                        <th className="px-3 py-2.5 w-10">Sel</th>
                        <th className="px-3 py-2.5">Excel Row No.</th>
                        <th className="px-3 py-2.5">CISF No.</th>
                        <th className="px-3 py-2.5">Sub-Bill No.</th>
                        <th className="px-3 py-2.5">Name</th>
                        <th className="px-3 py-2.5 text-right">Amount Claimed</th>
                        <th className="px-3 py-2.5 text-right">Amount Passed</th>
                        <th className="px-3 py-2.5">Rejection Reason</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {preview.rejectedRows.map((rej, idx) => {
                        const checked = selectedRejectedRowNums.includes(rej.rowNumber);
                        return (
                          <tr
                            key={`modal-rej-${rej.rowNumber}-${idx}`}
                            className={checked ? 'bg-blue-50/40' : 'hover:bg-slate-50'}
                          >
                            <td className="px-3 py-2">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() =>
                                  setSelectedRejectedRowNums((prev) =>
                                    prev.includes(rej.rowNumber)
                                      ? prev.filter((n) => n !== rej.rowNumber)
                                      : [...prev, rej.rowNumber]
                                  )
                                }
                                aria-label={`Select Excel row ${rej.rowNumber}`}
                              />
                            </td>
                            <td className="px-3 py-2 font-mono tabular-nums text-slate-700">
                              {rej.rowNumber}
                            </td>
                            <td className="px-3 py-2 font-mono text-slate-900">{rej.cisfNo}</td>
                            <td className="px-3 py-2 font-mono text-slate-700">
                              {rej.subBillNo || '-'}
                            </td>
                            <td className="px-3 py-2 text-slate-800">{rej.name}</td>
                            <td className="px-3 py-2 text-right tabular-nums text-slate-800">
                              {typeof rej.amountClaimed === 'number'
                                ? formatInr(rej.amountClaimed)
                                : rej.amountClaimed || '-'}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums text-slate-800">
                              {typeof rej.amountPassed === 'number'
                                ? formatInr(rej.amountPassed)
                                : rej.amountPassed || '-'}
                            </td>
                            <td className="px-3 py-2 text-red-800">{rej.reason}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                <label className="flex items-start gap-2.5 bg-amber-50 border border-amber-200 rounded-lg p-3 text-xs text-amber-950 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={confirmRejectedCheckbox}
                    onChange={(e) => setConfirmRejectedCheckbox(e.target.checked)}
                    className="mt-0.5"
                  />
                  <span>
                    <strong>Explicit Import Confirmation:</strong> I have reviewed the rejection reasons above and confirm importing all valid records along with safely importable selected rejected records (duplicates and schema-invalid rows will stay rejected without modifying original data).
                  </span>
                </label>

                <div className="flex items-center justify-between flex-wrap gap-2 pt-2 border-t border-slate-200 shrink-0">
                  <button
                    type="button"
                    disabled={importing}
                    onClick={() => setApprovalStep('choose')}
                    className="border border-slate-300 hover:bg-slate-50 text-slate-700 px-3.5 py-2 rounded-lg text-xs font-semibold"
                  >
                    Cancel
                  </button>
                  <div className="flex items-center gap-2 flex-wrap">
                    <button
                      type="button"
                      disabled={
                        importing ||
                        !confirmRejectedCheckbox ||
                        selectedRejectedRowNums.length === 0
                      }
                      onClick={() =>
                        void executeImport(
                          'include_rejected',
                          selectedRejectedRowNums,
                          true
                        )
                      }
                      className="border border-blue-600 text-blue-700 hover:bg-blue-50 disabled:opacity-50 px-3.5 py-2 rounded-lg text-xs font-semibold whitespace-nowrap"
                    >
                      {importing
                        ? 'Processing...'
                        : `Import Selected Rejected Records (${selectedRejectedRowNums.length})`}
                    </button>
                    <button
                      type="button"
                      disabled={importing || !confirmRejectedCheckbox}
                      onClick={() => void executeImport('include_rejected', 'all', true)}
                      className="bg-blue-700 hover:bg-blue-800 disabled:opacity-50 text-white px-4 py-2 rounded-lg text-xs font-semibold whitespace-nowrap"
                    >
                      {importing ? 'Processing...' : 'Import All Rejected Records'}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Upload History Table */}
      <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-2">
          <h3 className="font-display font-bold text-slate-900 text-base flex items-center gap-2">
            <History className="w-5 h-5 text-slate-700" />
            <span>Claim Excel Upload History</span>
          </h3>
        </div>

        {historyError ? (
          <div className="p-6 text-xs text-amber-900 bg-amber-50 border-t border-amber-200">
            {historyError}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left border-collapse">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-700">
                <tr>
                  <th className="px-4 py-3">Date</th>
                  <th className="px-4 py-3">File Name</th>
                  <th className="px-4 py-3">Mode</th>
                  <th className="px-4 py-3 text-right">Inserted</th>
                  <th className="px-4 py-3 text-right">Updated</th>
                  <th className="px-4 py-3 text-right">Rejected</th>
                  <th className="px-4 py-3">Uploaded By</th>
                  <th className="px-4 py-3">Status</th>
                  {portalRole === 'admin' && (
                    <th className="px-4 py-3 text-right">Action</th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {history.map((item) => (
                  <tr key={item.id} className="hover:bg-slate-50">
                    <td className="px-4 py-2.5 text-slate-600 tabular-nums whitespace-nowrap">
                      {item.createdAt
                        ? new Date(item.createdAt).toLocaleString('en-IN')
                        : '-'}
                    </td>
                    <td className="px-4 py-2.5 font-medium text-slate-900">{item.fileName}</td>
                    <td className="px-4 py-2.5 uppercase font-semibold text-slate-700">
                      {item.importMode}
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums font-semibold text-emerald-700">
                      {item.importedCount}
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums font-semibold text-blue-700">
                      {item.updatedCount}
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums text-red-700">
                      {item.rejectedCount}
                    </td>
                    <td className="px-4 py-2.5 text-slate-700">{item.importedBy || '-'}</td>
                    <td className="px-4 py-2.5 font-semibold text-slate-800">{item.status}</td>
                    {portalRole === 'admin' && (
                      <td className="px-4 py-2.5 text-right whitespace-nowrap">
                        {confirmDeleteBatchId === item.id ? (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={deletingBatchId === item.id}
                              onClick={() => void handleDeleteBatch(item)}
                              className="px-2 py-1 rounded bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white font-semibold text-[11px]"
                            >
                              {deletingBatchId === item.id ? 'Deleting...' : 'Confirm'}
                            </button>
                            <button
                              type="button"
                              disabled={deletingBatchId === item.id}
                              onClick={() => setConfirmDeleteBatchId(null)}
                              className="px-2 py-1 rounded border border-slate-300 hover:bg-slate-100 text-slate-700 font-medium text-[11px]"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              if (history.length === 1) {
                                setConfirmDeleteBatchId(null);
                                setLastFileDeleteTarget(item);
                              } else {
                                setConfirmDeleteBatchId(item.id);
                              }
                            }}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-red-200 text-red-700 hover:bg-red-50 font-medium text-[11px]"
                            title="Delete upload batch"
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>Delete</span>
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
                {history.length === 0 && (
                  <tr>
                    <td
                      colSpan={portalRole === 'admin' ? 9 : 8}
                      className="px-4 py-8 text-center text-slate-500"
                    >
                      No Medical Claim Excel uploads recorded yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Last Uploaded File Deletion Confirmation Modal */}
      {lastFileDeleteTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-md w-full border border-slate-200 shadow-2xl overflow-hidden">
            <div className="px-6 py-4 bg-red-50 border-b border-red-200 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-red-900">
                <ShieldAlert className="w-5 h-5 text-red-700 shrink-0" />
                <h4 className="font-display font-bold text-sm">
                  Confirm Last Excel Upload Deletion
                </h4>
              </div>
              <button
                type="button"
                disabled={deletingBatchId === lastFileDeleteTarget.id}
                onClick={() => setLastFileDeleteTarget(null)}
                className="p-1 text-slate-500 hover:text-slate-800 rounded"
                aria-label="Close confirmation dialog"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-6 space-y-4">
              <div className="text-xs text-slate-600">
                Selected file:{' '}
                <strong className="text-slate-900">{lastFileDeleteTarget.fileName}</strong>
              </div>
              <p className="text-sm text-slate-800 leading-relaxed">
                Deleting the last uploaded Excel file will permanently clear all imported claim register records and reset portal claim totals. Do you want to continue?
              </p>
              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  disabled={deletingBatchId === lastFileDeleteTarget.id}
                  onClick={() => setLastFileDeleteTarget(null)}
                  className="px-3.5 py-2 rounded-lg border border-slate-300 hover:bg-slate-50 text-slate-700 text-xs font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={deletingBatchId === lastFileDeleteTarget.id}
                  onClick={() => void handleDeleteBatch(lastFileDeleteTarget)}
                  className="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>
                    {deletingBatchId === lastFileDeleteTarget.id
                      ? 'Deleting...'
                      : 'Yes, Delete & Reset'}
                  </span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
