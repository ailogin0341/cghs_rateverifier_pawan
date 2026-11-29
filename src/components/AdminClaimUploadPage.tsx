import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Database,
  FileSpreadsheet,
  History,
  RefreshCw,
  Trash2,
  Upload,
  XCircle,
} from 'lucide-react';
import {
  ClaimImportHistoryItem,
  ClaimImportMode,
  ClaimPortalStats,
  ClaimPreviewResponse,
  ClaimRejectedRow,
  ToastType,
} from '../types/cghs';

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
    importedCount: number;
    updatedCount: number;
    rejectedCount: number;
    duplicateCount: number;
    storageSaved: boolean;
    rejectedRows: ClaimRejectedRow[];
  } | null>(null);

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
      const resp = await sbFetch(`${apiBase}/history`);
      const data = (await resp.json()) as {
        ok?: boolean;
        error?: string;
        history?: ClaimImportHistoryItem[];
        stats?: ClaimPortalStats;
      };
      if (!resp.ok || !data.ok) {
        setHistoryError(data.error || 'Unable to fetch claim import history.');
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
        const data = (await resp.json()) as ClaimPreviewResponse & { error?: string };
        if (!resp.ok || !data.ok) {
          setPreview(null);
          setErrorMsg(data.error || 'Failed to validate Excel file.');
          return;
        }
        setPreview(data);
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

  const handleConfirmImport = async () => {
    if (!selectedFileName || !stagedBase64 || !preview || preview.validCount === 0) {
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
        }),
      });
      const data = (await resp.json()) as {
        ok?: boolean;
        error?: string;
        fileName?: string;
        mode?: ClaimImportMode;
        importedCount?: number;
        updatedCount?: number;
        rejectedCount?: number;
        duplicateCount?: number;
        storageSaved?: boolean;
        rejectedRows?: ClaimRejectedRow[];
      };

      if (!resp.ok || !data.ok) {
        setErrorMsg(data.error || 'Import failed. Existing records remain safe.');
        onToast(data.error || 'Claim Excel import failed.', 'error');
        return;
      }

      setLastImportResult({
        fileName: data.fileName || selectedFileName,
        mode: data.mode || importMode,
        importedCount: data.importedCount ?? 0,
        updatedCount: data.updatedCount ?? 0,
        rejectedCount: data.rejectedCount ?? 0,
        duplicateCount: data.duplicateCount ?? 0,
        storageSaved: Boolean(data.storageSaved),
        rejectedRows: Array.isArray(data.rejectedRows) ? data.rejectedRows : [],
      });

      // Clear temporary staged Excel buffer after successful import
      setSelectedFileName('');
      setStagedBase64('');
      setPreview(null);

      onLogAudit(
        'CLAIM_EXCEL_IMPORT',
        `Imported ${data.fileName || selectedFileName} (${importMode}): ${data.importedCount ?? 0} inserted, ${data.updatedCount ?? 0} updated, ${data.rejectedCount ?? 0} rejected`
      );
      const skippedDup = data.duplicateCount ?? 0;
      onToast(
        skippedDup > 0
          ? `Claim register processed (${data.importedCount ?? 0} added, ${data.updatedCount ?? 0} updated, ${skippedDup} duplicates skipped).`
          : `Claim register imported (${data.importedCount ?? 0} added, ${data.updatedCount ?? 0} updated).`,
        'success'
      );

      await fetchHistoryAndStats();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to import medical claim register.'
      );
      onToast('Claim Excel import failed.', 'error');
    } finally {
      setImporting(false);
    }
  };

  const resetSelection = () => {
    setSelectedFileName('');
    setStagedBase64('');
    setPreview(null);
    setErrorMsg(null);
  };

  const handleDeleteBatch = async (item: ClaimImportHistoryItem) => {
    if (portalRole !== 'admin' || deletingBatchId) return;
    setDeletingBatchId(item.id);
    try {
      const resp = await sbFetch(`/api/admin/claims/history/${encodeURIComponent(item.id)}`, {
        method: 'DELETE',
      });
      const data = (await resp.json()) as { ok?: boolean; error?: string };
      if (!resp.ok || !data.ok) {
        onToast(data.error || 'Failed to delete claim upload batch.', 'error');
        return;
      }
      setConfirmDeleteBatchId(null);
      onLogAudit(
        'CLAIM_BATCH_DELETED',
        `Deleted upload batch ${item.fileName} (${item.id}) uploaded by ${item.importedBy || 'unknown'}`
      );
      onToast(`Removed upload batch: ${item.fileName}`, 'success');
      await fetchHistoryAndStats();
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
                Strictly reads <strong>Col A</strong> (CISF No.), <strong>Col B</strong> (Rank),{' '}
                <strong>Col C</strong> (Name), <strong>Col H</strong> (Amount Claimed),{' '}
                <strong>Col K</strong> (Amount Passed), and <strong>Col L</strong> (Account No.).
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
              Parsing and validating Excel columns A, B, C, H, K, L...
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
            <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-4 space-y-2">
              <div className="flex items-center gap-2 text-emerald-900 font-semibold text-sm">
                <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                <span>
                  Import Completed: {lastImportResult.fileName} ({lastImportResult.mode.toUpperCase()})
                </span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs text-emerald-900 tabular-nums">
                <div>
                  Inserted: <strong>{lastImportResult.importedCount}</strong>
                </div>
                <div>
                  Updated: <strong>{lastImportResult.updatedCount}</strong>
                </div>
                <div>
                  Rejected: <strong>{lastImportResult.rejectedCount}</strong>
                </div>
                <div>
                  Duplicates Skipped: <strong>{lastImportResult.duplicateCount}</strong>
                </div>
              </div>
              {lastImportResult.storageSaved && (
                <div className="text-xs text-emerald-800">
                  Original Excel file archived in private Supabase Storage.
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

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={resetSelection}
                disabled={importing}
                className="border border-slate-300 hover:bg-slate-50 text-slate-700 px-3 py-2 rounded-lg text-xs font-semibold whitespace-nowrap"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmImport()}
                disabled={importing || preview.validCount === 0}
                className="bg-blue-700 hover:bg-blue-800 disabled:opacity-50 text-white px-4 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap"
              >
                <CheckCircle2 className="w-4 h-4" />
                <span>
                  {importing
                    ? 'Importing...'
                    : `Confirm & Import (${preview.validCount} Valid Rows)`}
                </span>
              </button>
            </div>
          </div>

          <div className="px-6 py-2.5 bg-blue-50 border-b border-blue-200 text-xs text-blue-900 font-medium">
            Preview only — records are not saved yet. Review the rows below and click{' '}
            <strong>Confirm &amp; Import</strong> to save them to the database.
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
                  <th className="px-4 py-2.5">CISF No.</th>
                  <th className="px-4 py-2.5">Rank</th>
                  <th className="px-4 py-2.5">Name</th>
                  <th className="px-4 py-2.5 text-right">Claimed</th>
                  <th className="px-4 py-2.5 text-right">Passed</th>
                  <th className="px-4 py-2.5">Account (Masked)</th>
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {preview.previewRows.map((row) => (
                  <tr key={`${row.sourceRow}-${row.cisfNo}`} className="hover:bg-slate-50">
                    <td className="px-4 py-2 text-slate-500 tabular-nums">{row.sourceRow}</td>
                    <td className="px-4 py-2 font-mono font-semibold text-slate-900">
                      {row.cisfNo}
                    </td>
                    <td className="px-4 py-2 text-slate-700">{row.rank}</td>
                    <td className="px-4 py-2 text-slate-900 font-medium">{row.name}</td>
                    <td className="px-4 py-2 text-right tabular-nums text-slate-900">
                      {formatInr(row.amountClaimed)}
                    </td>
                    <td className="px-4 py-2 text-right tabular-nums text-emerald-700 font-semibold">
                      {formatInr(row.amountPassed)}
                    </td>
                    <td className="px-4 py-2 font-mono text-slate-600">{row.maskedAccount}</td>
                    <td className="px-4 py-2 text-slate-800 font-medium">{row.claimStatus}</td>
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
              <div className="px-6 py-3 bg-red-50/70 border-b border-red-200 flex items-center gap-2 text-xs font-semibold text-red-900">
                <XCircle className="w-4 h-4 text-red-700 shrink-0" />
                <span>Rejected / Skipped Rows ({preview.rejectedRows.length})</span>
              </div>
              <div className="overflow-x-auto max-h-60">
                <table className="w-full text-xs text-left border-collapse">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-700">
                    <tr>
                      <th className="px-4 py-2">Excel Row</th>
                      <th className="px-4 py-2">CISF No.</th>
                      <th className="px-4 py-2">Name</th>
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
                        <td className="px-4 py-2 text-slate-800">{rej.name}</td>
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
                            onClick={() => setConfirmDeleteBatchId(item.id)}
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
    </div>
  );
}
