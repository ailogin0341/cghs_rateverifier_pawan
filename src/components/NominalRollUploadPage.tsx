import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Database,
  Download,
  FileSpreadsheet,
  RefreshCw,
  ShieldCheck,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import * as XLSX from 'xlsx';
import {
  NominalRollImportResponse,
  NominalRollPreviewResponse,
  NominalRollRejectedRow,
  ToastType,
} from '../types/cghs';
import { extractSafeApiError, safeParseJsonResponse } from '../utils/safeJson';
import { notifyNominalRollUpdated } from './CoyNominalRollUploadPage';

const LOCAL_NOMINAL_ROLL_KEY = 'cghs_nominal_roll_v1';

export interface LocalNominalRollEntry {
  cisfNo: string;
  rank: string;
  fullName: string;
  coy?: string;
  isNewArrival?: boolean;
  updatedAt: string;
}

export function readLocalNominalRoll(): Record<string, LocalNominalRollEntry> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(LOCAL_NOMINAL_ROLL_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, LocalNominalRollEntry>) : {};
  } catch {
    return {};
  }
}

function writeLocalNominalRoll(map: Record<string, LocalNominalRollEntry>) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LOCAL_NOMINAL_ROLL_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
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

function maskAccountPreview(digits: string): string {
  if (!digits) return '';
  if (digits.length <= 4) return '*'.repeat(digits.length);
  return `${'*'.repeat(Math.max(4, digits.length - 4))}${digits.slice(-4)}`;
}

function parseNominalExcelLocally(file: File): Promise<{
  totalRows: number;
  hasAccountColumn: boolean;
  accountCount: number;
  skippedDuplicateCount: number;
  conflictingDuplicateCount: number;
  validRows: Array<{
    sourceRow: number;
    cisfNo: string;
    rank: string;
    fullName: string;
    maskedAccount?: string;
    hasAccountNo?: boolean;
  }>;
  rejectedRows: NominalRollRejectedRow[];
}> {
  return file.arrayBuffer().then((buf) => {
    const wb = XLSX.read(buf, { type: 'array', cellDates: false, cellNF: true });
    if (!wb.SheetNames.length) throw new Error('The uploaded Excel workbook has no worksheets.');
    const ws = wb.Sheets[wb.SheetNames[0]];
    const ref = ws?.['!ref'];
    if (!ws || !ref) throw new Error('The uploaded Excel worksheet is empty.');
    const range = XLSX.utils.decode_range(ref);
    if (range.e.r < 1) {
      throw new Error('Excel file must contain Row 1 headers and at least one data row.');
    }

    const getCell = (r: number, c: number): string => {
      const addr = XLSX.utils.encode_cell({ r, c });
      const cell = ws[addr] as XLSX.CellObject | undefined;
      if (!cell || cell.v === undefined || cell.v === null) return '';
      if (cell.t === 'n' && typeof cell.v === 'number' && Number.isFinite(cell.v)) {
        if (typeof cell.w === 'string') {
          const cleanW = cell.w.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
          if (/^[0-9]+$/.test(cleanW) && Number(cleanW) === Math.round(cell.v)) {
            return cleanW;
          }
        }
        if (typeof cell.z === 'string' && Number.isInteger(cell.v) && cell.v >= 0) {
          const posSection = cell.z.split(';')[0] || '';
          const cleanZ = posSection
            .replace(/"[^"]*"/g, '')
            .replace(/[_\\]./g, '')
            .trim();
          if (/^0+$/.test(cleanZ)) {
            return String(Math.round(cell.v)).padStart(cleanZ.length, '0');
          }
        }
        return Number.isInteger(cell.v)
          ? cell.v.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 0 })
          : String(cell.v);
      }
      return String(cell.v).replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
    };

    const hA = getCell(0, 0).toLowerCase();
    const hB = getCell(0, 1).toLowerCase();
    const hC = getCell(0, 2).toLowerCase();
    const hD = getCell(0, 3).toLowerCase();
    const hasColDHeader =
      Boolean(hD) &&
      (hD.includes('account') || hD.includes('a/c') || hD.includes('acct') || hD.includes('bank'));

    if (!hA.includes('cisf') || !hB.includes('rank') || !hC.includes('name')) {
      throw new Error(
        'Invalid Row 1 headers. Column A must be "CISF No.", Column B must be "Rank", and Column C must be "Name".'
      );
    }
    if (hD && !hasColDHeader) {
      throw new Error(
        'Invalid Column D header. Column D must be "Account No." (or leave Column D empty if not uploading account numbers).'
      );
    }

    const validRows: Array<{
      sourceRow: number;
      cisfNo: string;
      rank: string;
      fullName: string;
      maskedAccount?: string;
      hasAccountNo?: boolean;
    }> = [];
    const rejectedRows: NominalRollRejectedRow[] = [];
    const seen = new Map<string, { rowNumber: number; rank: string; fullName: string; cleanAccount: string }>();
    let totalRows = 0;
    let accountCount = 0;
    let skippedDuplicateCount = 0;
    let conflictingDuplicateCount = 0;
    let anyRowHasAccount = false;

    for (let r = 1; r <= range.e.r; r++) {
      const rawCisf = getCell(r, 0);
      const rawRank = getCell(r, 1);
      const rawName = getCell(r, 2);
      const rawAccount = getCell(r, 3);
      if (!rawCisf && !rawRank && !rawName && !rawAccount) continue;
      totalRows += 1;
      const rowNumber = r + 1;
      const cleanCisf = rawCisf.replace(/\s+/g, '').trim();
      const validCisf = /^\d{9}$/.test(cleanCisf) ? cleanCisf : null;
      const cleanAccount = rawAccount.replace(/[\u200B-\u200D\uFEFF\s-]+/g, '').trim();
      if (cleanAccount) anyRowHasAccount = true;
      const reasons: string[] = [];
      if (!rawCisf) reasons.push('Missing CISF No. in Column A');
      else if (!validCisf) reasons.push('CISF No. must be a 9-digit number');
      if (!rawRank) reasons.push('Missing Rank in Column B');
      if (!rawName || rawName.length < 2) reasons.push('Missing or short Name in Column C');
      let maskedAccount = '';
      if (cleanAccount) {
        maskedAccount = maskAccountPreview(cleanAccount);
        if (!/^\d{11}$/.test(cleanAccount)) {
          reasons.push('Account No. in Column D must be an 11-digit number');
        }
      }
      if (validCisf && reasons.length === 0) {
        const prev = seen.get(validCisf);
        if (prev) {
          const isIdentical =
            prev.rank.toLowerCase() === rawRank.toLowerCase() &&
            prev.fullName.toLowerCase() === rawName.toLowerCase() &&
            prev.cleanAccount === cleanAccount;
          if (isIdentical) {
            skippedDuplicateCount += 1;
            continue;
          }
          conflictingDuplicateCount += 1;
          reasons.push(`Conflicting duplicate CISF No. in uploaded file (differs from Row ${prev.rowNumber})`);
        } else {
          seen.set(validCisf, { rowNumber, rank: rawRank, fullName: rawName, cleanAccount });
        }
      }
      if (reasons.length > 0) {
        rejectedRows.push({
          rowNumber,
          cisfNo: rawCisf || '-',
          rank: rawRank || '-',
          fullName: rawName || '-',
          ...(maskedAccount ? { maskedAccount } : {}),
          reason: reasons.join('; '),
        });
      } else if (validCisf) {
        if (cleanAccount) accountCount += 1;
        validRows.push({
          sourceRow: rowNumber,
          cisfNo: validCisf,
          rank: rawRank,
          fullName: rawName,
          maskedAccount,
          hasAccountNo: Boolean(cleanAccount),
        });
      }
    }

    if (totalRows === 0) throw new Error('No personnel rows found below Row 1 headers.');
    return {
      totalRows,
      hasAccountColumn: hasColDHeader || anyRowHasAccount,
      accountCount,
      skippedDuplicateCount,
      conflictingDuplicateCount,
      validRows,
      rejectedRows,
    };
  });
}

interface NominalRollUploadPageProps {
  supabaseEnabled: boolean;
  sbFetch: (url: string, init?: RequestInit) => Promise<Response>;
  onLogAudit: (action: string, details: string) => void;
  onToast: (msg: string, type?: ToastType) => void;
}

export function NominalRollUploadPage({
  supabaseEnabled,
  sbFetch,
  onLogAudit,
  onToast,
}: NominalRollUploadPageProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [selectedFileName, setSelectedFileName] = useState('');
  const [stagedBase64, setStagedBase64] = useState('');
  const [localParsedCache, setLocalParsedCache] = useState<
    Array<{ sourceRow: number; cisfNo: string; rank: string; fullName: string }>
  >([]);

  const [previewLoading, setPreviewLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [preview, setPreview] = useState<NominalRollPreviewResponse | null>(null);
  const [importResult, setImportResult] = useState<NominalRollImportResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [activePreviewTab, setActivePreviewTab] = useState<'valid' | 'rejected'>('valid');

  const [statsLoading, setStatsLoading] = useState(false);
  const [totalRecords, setTotalRecords] = useState(0);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      setStagedBase64('');
      setLocalParsedCache([]);
    };
  }, []);

  const fetchStats = useCallback(async () => {
    if (!supabaseEnabled) {
      const local = readLocalNominalRoll();
      const values = Object.values(local);
      setTotalRecords(values.length);
      const latest = values
        .map((v) => v.updatedAt)
        .sort()
        .pop();
      setLastUpdated(latest || null);
      return;
    }

    setStatsLoading(true);
    try {
      const resp = await sbFetch('/api/nominal-roll/stats', { cache: 'no-store' });
      const { data, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        totalRecords?: number;
        lastUpdated?: string | null;
      }>(resp);
      if (resp.ok && isJson && data?.ok) {
        setTotalRecords(Number(data.totalRecords) || 0);
        setLastUpdated(data.lastUpdated || null);
      }
    } catch {
      // ignore non-fatal stats fetch failure
    } finally {
      setStatsLoading(false);
    }
  }, [supabaseEnabled, sbFetch]);

  useEffect(() => {
    void fetchStats();
  }, [fetchStats]);

  const clearStagedSelection = () => {
    setSelectedFileName('');
    setStagedBase64('');
    setLocalParsedCache([]);
    setPreview(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleFileSelected = async (file: File) => {
    setErrorMsg(null);
    setImportResult(null);
    setPreview(null);
    setActivePreviewTab('valid');

    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.xlsx') && !lower.endsWith('.xls')) {
      setErrorMsg('Only .xlsx and .xls Excel files are supported.');
      return;
    }

    setPreviewLoading(true);
    try {
      if (!supabaseEnabled) {
        const parsed = await parseNominalExcelLocally(file);
        const existingMap = readLocalNominalRoll();
        let willInsertCount = 0;
        let willUpdateCount = 0;
        const previewRows = parsed.validRows.slice(0, 200).map((r) => {
          const isUpdate = Boolean(existingMap[r.cisfNo]);
          if (isUpdate) willUpdateCount += 1;
          else willInsertCount += 1;
          return { ...r, action: (isUpdate ? 'Update' : 'Insert') as 'Insert' | 'Update' };
        });
        for (const r of parsed.validRows.slice(200)) {
          if (existingMap[r.cisfNo]) willUpdateCount += 1;
          else willInsertCount += 1;
        }
        setSelectedFileName(file.name);
        setLocalParsedCache(parsed.validRows);
        setPreview({
          ok: true,
          fileName: file.name,
          totalRows: parsed.totalRows,
          validCount: parsed.validRows.length,
          willInsertCount,
          willUpdateCount,
          rejectedCount: parsed.rejectedRows.length,
          skippedDuplicateCount: parsed.skippedDuplicateCount,
          conflictingDuplicateCount: parsed.conflictingDuplicateCount,
          hasAccountColumn: parsed.hasAccountColumn,
          accountCount: parsed.accountCount,
          previewTruncated: parsed.validRows.length > 200,
          rejectedTruncated: parsed.rejectedRows.length > 200,
          previewRows,
          rejectedRows: parsed.rejectedRows.slice(0, 200),
        });
        if (parsed.validRows.length === 0 && parsed.rejectedRows.length > 0) {
          setActivePreviewTab('rejected');
        }
        return;
      }

      const fileBase64 = await readFileAsBase64(file);
      const resp = await sbFetch('/api/nominal-roll/preview', {
        method: 'POST',
        body: JSON.stringify({ fileName: file.name, fileBase64 }),
      });
      const { data, rawText, isJson } = await safeParseJsonResponse<
        NominalRollPreviewResponse & { error?: string }
      >(resp);

      if (!resp.ok || !isJson || !data?.ok) {
        setErrorMsg(extractSafeApiError(resp, data, rawText, 'Failed to validate Excel file.'));
        return;
      }

      setSelectedFileName(file.name);
      setStagedBase64(fileBase64);
      setPreview(data);
      if (data.validCount === 0 && data.rejectedCount > 0) {
        setActivePreviewTab('rejected');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to parse selected Excel file.');
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleConfirmImport = async () => {
    if (!preview || importing) return;
    if ((preview.conflictingDuplicateCount || 0) > 0) {
      onToast(
        'Conflicting duplicate CISF Nos. detected in Excel. Resolve conflicts before confirming.',
        'error'
      );
      return;
    }
    if (preview.validCount === 0) {
      onToast('No valid records available to import.', 'error');
      return;
    }

    setErrorMsg(null);
    setImporting(true);
    try {
      if (!supabaseEnabled) {
        const existing = readLocalNominalRoll();
        const nowIso = new Date().toISOString();
        let insertedCount = 0;
        let updatedCount = 0;
        let reconciledNewArrivalsCount = 0;
        for (const r of localParsedCache) {
          const prev = existing[r.cisfNo];
          if (prev) {
            updatedCount += 1;
            if (prev.isNewArrival) reconciledNewArrivalsCount += 1;
          } else {
            insertedCount += 1;
          }
          existing[r.cisfNo] = {
            cisfNo: r.cisfNo,
            rank: r.rank,
            fullName: r.fullName,
            ...(prev?.coy ? { coy: prev.coy } : {}),
            isNewArrival: false,
            updatedAt: nowIso,
          };
        }
        writeLocalNominalRoll(existing);
        const nextTotal = Object.keys(existing).length;
        setTotalRecords(nextTotal);
        setLastUpdated(nowIso);
        setImportResult({
          ok: true,
          fileName: selectedFileName,
          totalRows: preview.totalRows,
          insertedCount,
          updatedCount,
          rejectedCount: preview.rejectedCount,
          skippedDuplicateCount: preview.skippedDuplicateCount || 0,
          conflictingDuplicateCount: preview.conflictingDuplicateCount || 0,
          reconciledNewArrivalsCount,
          rejectedRows: preview.rejectedRows,
          totalRecords: nextTotal,
          lastUpdated: nowIso,
          storageSaved: false,
        });
        clearStagedSelection();
        onLogAudit(
          'NOMINAL_ROLL_IMPORT',
          `Nominal Roll uploaded (${preview.totalRows} total, ${insertedCount} inserted, ${updatedCount} updated, ${preview.rejectedCount} rejected)`
        );
        notifyNominalRollUpdated();
        onToast('Nominal Roll updated successfully.', 'success');
        return;
      }

      const resp = await sbFetch('/api/nominal-roll/import', {
        method: 'POST',
        body: JSON.stringify({ fileName: selectedFileName, fileBase64: stagedBase64 }),
      });
      const { data, rawText, isJson } = await safeParseJsonResponse<
        NominalRollImportResponse & { error?: string }
      >(resp);

      if (!resp.ok || !isJson || !data?.ok) {
        setErrorMsg(extractSafeApiError(resp, data, rawText, 'Failed to import Nominal Roll.'));
        return;
      }

      setTotalRecords(Number(data.totalRecords) || 0);
      setLastUpdated(data.lastUpdated || null);
      setImportResult(data);
      clearStagedSelection();
      onLogAudit(
        'NOMINAL_ROLL_IMPORT',
        `Nominal Roll "${data.fileName}" processed: ${data.totalRows} total, ${data.insertedCount} inserted, ${data.updatedCount} updated, ${data.rejectedCount} rejected`
      );
      notifyNominalRollUpdated();
      onToast(
        `Nominal Roll updated: ${data.insertedCount} inserted, ${data.updatedCount} updated.`,
        'success'
      );
    } catch {
      setErrorMsg('Network error while saving Nominal Roll records.');
    } finally {
      setImporting(false);
    }
  };

  const handleDownloadSample = () => {
    const ws = XLSX.utils.aoa_to_sheet([
      ['CISF No.', 'Rank', 'Name', 'Account No.'],
      ['094512345', 'Const/GD', 'Ramesh Kumar', '01234567890'],
    ]);
    ws['!cols'] = [{ wch: 16 }, { wch: 16 }, { wch: 28 }, { wch: 18 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Nominal Roll');
    XLSX.writeFile(wb, 'Nominal_Roll_Sample.xlsx');
  };

  const handleDownloadRejected = (rows: NominalRollRejectedRow[], fileName: string) => {
    if (!rows.length) return;
    const sheetData = rows.map((r) => ({
      'Excel Row': r.rowNumber,
      'CISF No. (Col A)': r.cisfNo,
      'Rank (Col B)': r.rank,
      'Name (Col C)': r.fullName,
      'Account No. Masked (Col D)': r.maskedAccount || '-',
      Reason: r.reason,
    }));
    const ws = XLSX.utils.json_to_sheet(sheetData);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Rejected Rows');
    const base = (fileName || 'nominal_roll').replace(/\.[^.]+$/, '');
    XLSX.writeFile(wb, `${base}_rejected_rows.xlsx`);
  };

  return (
    <div className="space-y-6">
      {/* Top Status Strip */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-white rounded-xl border border-slate-200 p-4 flex items-center justify-between gap-3">
          <div>
            <div className="text-xs font-medium text-slate-500">Registered Nominal Roll</div>
            <div className="mt-1 text-2xl font-display font-bold text-slate-900 tabular-nums">
              {statsLoading ? '...' : totalRecords.toLocaleString('en-IN')}
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              Unique CISF No. personnel records
            </div>
          </div>
          <div className="w-10 h-10 rounded-lg bg-blue-50 border border-blue-200 flex items-center justify-center shrink-0">
            <Database className="w-5 h-5 text-blue-700" />
          </div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-4 flex items-center justify-between gap-3">
          <div>
            <div className="text-xs font-medium text-slate-500">Last Updated</div>
            <div className="mt-1 text-sm font-bold text-slate-900 tabular-nums">
              {lastUpdated
                ? new Date(lastUpdated).toLocaleString('en-IN', {
                    day: '2-digit',
                    month: 'short',
                    year: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  })
                : 'Not uploaded yet'}
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              Existing records preserved on update
            </div>
          </div>
          <button
            type="button"
            onClick={() => void fetchStats()}
            disabled={statsLoading}
            className="p-2 rounded-lg text-slate-600 hover:bg-slate-100 border border-slate-200"
            title="Refresh stats"
          >
            <RefreshCw className={`w-4 h-4 ${statsLoading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        <div className="bg-emerald-50 rounded-xl border border-emerald-200 p-4 flex items-start gap-3">
          <ShieldCheck className="w-5 h-5 text-emerald-700 shrink-0 mt-0.5" />
          <div className="text-xs text-emerald-950 leading-relaxed">
            <div className="font-bold">Zero File Retention Policy</div>
            <p className="text-emerald-800 mt-0.5">
              Excel files are parsed strictly in memory and discarded immediately after extracting
              CISF No., Rank, Name, and Account verification hashes.
            </p>
          </div>
        </div>
      </div>

      {/* Upload Box */}
      <section className="bg-white rounded-xl border border-slate-200 p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg bg-blue-50 border border-blue-200 flex items-center justify-center shrink-0">
              <FileSpreadsheet className="w-5 h-5 text-blue-700" />
            </div>
            <div>
              <h3 className="font-display font-bold text-slate-900 text-base">
                Upload Nominal Roll Excel (.xlsx / .xls)
              </h3>
              <p className="text-xs text-slate-500">
                Row 1 Headers: <strong>Col A: CISF No.</strong>,{' '}
                <strong>Col B: Rank</strong>, <strong>Col C: Name</strong>,{' '}
                <strong>Col D: Account No.</strong> (11 digits)
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleDownloadSample}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-lg self-start sm:self-auto"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Sample Format</span>
          </button>
        </div>

        <div className="bg-slate-50 border border-slate-200 rounded-lg p-3.5 text-xs text-slate-700 space-y-1">
          <div className="font-semibold text-slate-900">Processing Rules:</div>
          <ul className="list-disc pl-5 space-y-0.5">
            <li>
              <strong>Column A (CISF No.):</strong> Unique 9-digit text identifier (format Column A
              as Text in Excel to retain leading zeros).
            </li>
            <li>
              <strong>Column D (Account No.):</strong> Optional 11-digit bank account number converted
              immediately via server-side HMAC-SHA256 hash so personnel absent from Master Register
              can check forwarded claims safely. Plain numbers are never stored or shown to Writers.
            </li>
            <li>
              <strong>Upsert Mode:</strong> Matching CISF numbers update Rank, Name &amp; Account Hash;
              new CISF numbers are inserted. Existing records absent from the upload are{' '}
              <strong>never deleted</strong>.
            </li>
            <li>
              <strong>Privacy:</strong> The original Excel file is never saved in Storage, database,
              or filesystem.
            </li>
          </ul>
        </div>

        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            const f = e.dataTransfer.files?.[0];
            if (f) void handleFileSelected(f);
          }}
          className={`border-2 border-dashed rounded-xl p-8 text-center transition-colors ${
            dragOver
              ? 'border-blue-600 bg-blue-50/70'
              : 'border-slate-300 bg-slate-50/50 hover:border-blue-400'
          }`}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept=".xlsx,.xls"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleFileSelected(f);
            }}
            className="hidden"
          />
          <Upload className="w-8 h-8 text-blue-700 mx-auto mb-2.5" />
          <p className="text-sm font-semibold text-slate-800">
            {previewLoading
              ? 'Validating Excel file in memory...'
              : 'Drag & drop Nominal Roll Excel here, or browse'}
          </p>
          <p className="text-xs text-slate-500 mt-1">
            Supports .xlsx and .xls up to 10 MB · Previewed before saving
          </p>
          <button
            type="button"
            disabled={previewLoading || importing}
            onClick={() => fileInputRef.current?.click()}
            className="mt-4 inline-flex items-center gap-2 px-4 py-2 bg-blue-700 hover:bg-blue-800 disabled:opacity-50 text-white text-xs font-semibold rounded-lg"
          >
            <Upload className="w-4 h-4" />
            <span>Select Excel File</span>
          </button>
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
      </section>

      {/* Post-Import Result Summary */}
      {importResult && (
        <section className="bg-white rounded-xl border border-emerald-200 overflow-hidden shadow-xs">
          <div className="px-5 py-3.5 bg-emerald-50 border-b border-emerald-200 flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2 text-emerald-900">
              <CheckCircle2 className="w-5 h-5 text-emerald-700" />
              <span className="font-display font-bold text-sm">
                Nominal Roll Processed — {importResult.fileName}
              </span>
            </div>
            <span className="text-[11px] font-semibold text-emerald-800 bg-white border border-emerald-200 px-2.5 py-0.5 rounded">
              Source Excel Discarded
            </span>
          </div>

          <div className="p-5 grid grid-cols-2 sm:grid-cols-4 gap-4">
            <div className="bg-slate-50 border border-slate-200 rounded-lg p-3">
              <div className="text-xs text-slate-500">Total Records</div>
              <div className="text-xl font-display font-bold text-slate-900 tabular-nums mt-0.5">
                {importResult.totalRows}
              </div>
            </div>
            <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-3">
              <div className="text-xs text-emerald-800">Inserted</div>
              <div className="text-xl font-display font-bold text-emerald-900 tabular-nums mt-0.5">
                {importResult.insertedCount}
              </div>
            </div>
            <div className="bg-blue-50 border border-blue-200 rounded-lg p-3">
              <div className="text-xs text-blue-800">Updated</div>
              <div className="text-xl font-display font-bold text-blue-900 tabular-nums mt-0.5">
                {importResult.updatedCount}
              </div>
              {typeof importResult.accountUpdatedCount === 'number' &&
                importResult.accountUpdatedCount > 0 && (
                  <div className="text-[11px] text-blue-700 mt-0.5 tabular-nums">
                    {importResult.accountUpdatedCount} account(s) synced
                  </div>
                )}
            </div>
            <div className="bg-red-50 border border-red-200 rounded-lg p-3">
              <div className="text-xs text-red-800">Rejected / Skipped</div>
              <div className="text-xl font-display font-bold text-red-900 tabular-nums mt-0.5">
                {importResult.rejectedCount}
              </div>
              {typeof importResult.skippedDuplicateCount === 'number' &&
                importResult.skippedDuplicateCount > 0 && (
                  <div className="text-[11px] text-slate-600 mt-0.5 tabular-nums">
                    {importResult.skippedDuplicateCount} identical duplicate(s) skipped
                  </div>
                )}
            </div>
          </div>

          {importResult.rejectedRows.length > 0 && (
            <div className="px-5 pb-5">
              <div className="flex items-center justify-between gap-2 mb-2">
                <div className="text-xs font-bold text-red-800">
                  Rejected Rows ({importResult.rejectedCount})
                </div>
                <button
                  type="button"
                  onClick={() =>
                    handleDownloadRejected(importResult.rejectedRows, importResult.fileName)
                  }
                  className="inline-flex items-center gap-1 text-xs font-semibold text-red-700 hover:underline"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download Rejected Excel</span>
                </button>
              </div>
              <div className="overflow-x-auto border border-red-200 rounded-lg">
                <table className="w-full text-xs">
                  <thead className="bg-red-50 text-red-900 font-semibold border-b border-red-200">
                    <tr>
                      <th className="px-3 py-2 text-left">Row</th>
                      <th className="px-3 py-2 text-left">CISF No.</th>
                      <th className="px-3 py-2 text-left">Rank</th>
                      <th className="px-3 py-2 text-left">Name</th>
                      <th className="px-3 py-2 text-left">Reason</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-red-100">
                    {importResult.rejectedRows.map((r) => (
                      <tr key={`imp-rej-${r.rowNumber}`} className="bg-white">
                        <td className="px-3 py-2 font-mono">{r.rowNumber}</td>
                        <td className="px-3 py-2 font-mono">{r.cisfNo}</td>
                        <td className="px-3 py-2">{r.rank}</td>
                        <td className="px-3 py-2">{r.fullName}</td>
                        <td className="px-3 py-2 text-red-700">{r.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </section>
      )}

      {/* Preview & Validation Table */}
      {preview && (
        <section className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="font-display font-bold text-slate-900 text-base">
                Preview &amp; Validation — {preview.fileName}
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                {preview.totalRows} total · {preview.willInsertCount} new insert(s) ·{' '}
                {preview.willUpdateCount} update(s)
                {(preview.skippedDuplicateCount || 0) > 0
                  ? ` · ${preview.skippedDuplicateCount} identical duplicate(s) auto-skipped`
                  : ''}
                {` · ${preview.rejectedCount} rejected`}
              </p>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                disabled={importing}
                onClick={clearStagedSelection}
                className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg"
              >
                <X className="w-3.5 h-3.5" />
                <span>Cancel</span>
              </button>
              <button
                type="button"
                disabled={
                  importing ||
                  preview.validCount === 0 ||
                  (preview.conflictingDuplicateCount || 0) > 0
                }
                onClick={() => void handleConfirmImport()}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 rounded-lg"
              >
                <CheckCircle2 className="w-4 h-4" />
                <span>
                  {importing
                    ? 'Saving to Nominal Roll...'
                    : (preview.conflictingDuplicateCount || 0) > 0
                      ? 'Resolve Conflicting Duplicates First'
                      : `Confirm & Save (${preview.validCount} Valid)`}
                </span>
              </button>
            </div>
          </div>

          <div className="px-5 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center gap-2">
            <button
              type="button"
              onClick={() => setActivePreviewTab('valid')}
              className={`px-3 py-1.5 text-xs font-semibold rounded-lg border ${
                activePreviewTab === 'valid'
                  ? 'bg-blue-700 text-white border-blue-700'
                  : 'bg-white text-slate-700 border-slate-300'
              }`}
            >
              Valid Records ({preview.validCount})
            </button>
            <button
              type="button"
              onClick={() => setActivePreviewTab('rejected')}
              className={`px-3 py-1.5 text-xs font-semibold rounded-lg border inline-flex items-center gap-1 ${
                activePreviewTab === 'rejected'
                  ? 'bg-red-600 text-white border-red-600'
                  : 'bg-white text-slate-700 border-slate-300'
              }`}
            >
              <XCircle className="w-3.5 h-3.5" />
              <span>Rejected ({preview.rejectedCount})</span>
            </button>
          </div>

          {activePreviewTab === 'valid' ? (
            preview.previewRows.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500">
                No valid rows found in this Excel sheet. Review Rejected tab for details.
              </div>
            ) : (
            <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                    <tr>
                      <th className="px-4 py-2.5 text-left">Excel Row</th>
                      <th className="px-4 py-2.5 text-left">CISF No.</th>
                      <th className="px-4 py-2.5 text-left">Rank</th>
                      <th className="px-4 py-2.5 text-left">Name</th>
                      <th className="px-4 py-2.5 text-left">Account No. (Masked)</th>
                      <th className="px-4 py-2.5 text-left">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {preview.previewRows.map((row) => (
                      <tr key={`prev-${row.sourceRow}-${row.cisfNo}`} className="hover:bg-slate-50">
                        <td className="px-4 py-2 font-mono text-slate-500">{row.sourceRow}</td>
                        <td className="px-4 py-2 font-mono font-semibold text-slate-900">
                          {row.cisfNo}
                        </td>
                        <td className="px-4 py-2 text-slate-800">{row.rank}</td>
                        <td className="px-4 py-2 font-medium text-slate-900">{row.fullName}</td>
                        <td className="px-4 py-2 font-mono text-slate-600">
                          {row.maskedAccount ? row.maskedAccount : <span className="text-slate-400 font-sans">Not provided</span>}
                        </td>
                        <td className="px-4 py-2">
                          <span
                            className={`inline-flex px-2 py-0.5 rounded font-semibold ${
                              row.action === 'Insert'
                                ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                                : 'bg-blue-50 text-blue-800 border border-blue-200'
                            }`}
                          >
                            {row.action}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {preview.previewTruncated && (
                  <div className="px-4 py-2 bg-slate-50 border-t border-slate-200 text-[11px] text-slate-500">
                    Showing first 200 valid rows out of {preview.validCount}. All valid rows will be
                    processed on confirmation.
                  </div>
                )}
              </div>
            )
          ) : preview.rejectedRows.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-500">
              No rejected rows. Every row passed validation.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-red-50 text-red-900 font-semibold border-b border-red-200">
                  <tr>
                    <th className="px-4 py-2.5 text-left">Excel Row</th>
                    <th className="px-4 py-2.5 text-left">CISF No.</th>
                    <th className="px-4 py-2.5 text-left">Rank</th>
                    <th className="px-4 py-2.5 text-left">Name</th>
                    <th className="px-4 py-2.5 text-left">Account No. (Masked)</th>
                    <th className="px-4 py-2.5 text-left">Validation Error</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-red-100">
                  {preview.rejectedRows.map((row) => (
                    <tr key={`rej-${row.rowNumber}`} className="hover:bg-red-50/40">
                      <td className="px-4 py-2 font-mono">{row.rowNumber}</td>
                      <td className="px-4 py-2 font-mono">{row.cisfNo}</td>
                      <td className="px-4 py-2">{row.rank}</td>
                      <td className="px-4 py-2">{row.fullName}</td>
                      <td className="px-4 py-2 font-mono text-slate-600">
                        {row.maskedAccount || '-'}
                      </td>
                      <td className="px-4 py-2 text-red-700">{row.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
