import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Database,
  Download,
  FileSpreadsheet,
  RefreshCw,
  ShieldCheck,
  Upload,
  X,
} from 'lucide-react';
import * as XLSX from 'xlsx';
import {
  CoyName,
  CoyNominalResolutionOption,
  CoyNominalRollConfirmResponse,
  CoyNominalRollPreviewItem,
  CoyNominalRollValidateResponse,
  ToastType,
  User,
} from '../types/cghs';
import { extractSafeApiError, safeParseJsonResponse } from '../utils/safeJson';
import { readLocalNominalRoll } from './NominalRollUploadPage';

interface CoyNominalRollUploadPageProps {
  currentUser: User;
  supabaseEnabled: boolean;
  sbFetch: (url: string, init?: RequestInit) => Promise<Response>;
  onLogAudit: (action: string, details: string) => void;
  onToast: (msg: string, type?: ToastType) => void;
}

function normalizeCoyClient(raw: unknown): CoyName | null {
  const cleaned = String(raw || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\s_-]+/g, ' ')
    .trim()
    .toLowerCase();
  if (!cleaned) return null;
  if (
    cleaned === 'hqrs coy' ||
    cleaned === 'hqrs' ||
    cleaned === 'hq coy' ||
    cleaned === 'hq' ||
    cleaned === 'hqr coy' ||
    cleaned === 'hqr' ||
    cleaned === 'headquarters coy' ||
    cleaned === 'headquarters'
  ) {
    return 'HQrs-Coy';
  }
  if (cleaned === 'ops coy' || cleaned === 'ops' || cleaned === 'operations coy' || cleaned === 'operations') {
    return 'OPS-Coy';
  }
  if (cleaned === 'a coy' || cleaned === 'a' || cleaned === 'alpha coy' || cleaned === 'alpha') {
    return 'A-Coy';
  }
  if (cleaned === 'b coy' || cleaned === 'b' || cleaned === 'bravo coy' || cleaned === 'bravo') {
    return 'B-Coy';
  }
  if (cleaned === 'c coy' || cleaned === 'c' || cleaned === 'charlie coy' || cleaned === 'charlie') {
    return 'C-Coy';
  }
  if (cleaned === 'tower coy' || cleaned === 'tower' || cleaned === 'twr coy' || cleaned === 'twr') {
    return 'Tower-Coy';
  }
  return null;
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

export function notifyNominalRollUpdated(): void {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new Event('cisf:nominal-roll-updated'));
  } catch {
    // ignore DOM event errors
  }
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const ch = new BroadcastChannel('cisf-nominal-roll');
      ch.postMessage({ updatedAt: Date.now() });
      ch.close();
    } catch {
      // ignore BroadcastChannel errors
    }
  }
}

function getRowEffectiveMatchState(
  row: CoyNominalRollPreviewItem,
  activeCisfCounts: Map<string, number>
): {
  isRemoved: boolean;
  isDuplicateConflict: boolean;
  isResolved: boolean;
  statusLabel: string;
  statusTone: 'emerald' | 'blue' | 'amber' | 'red' | 'slate';
} {
  if (row.resolution === 'remove') {
    return {
      isRemoved: true,
      isDuplicateConflict: false,
      isResolved: true,
      statusLabel: 'Excluded from Upload',
      statusTone: 'slate',
    };
  }

  const cleanCisf = row.cisfNo.replace(/\s+/g, '').trim();
  const validNineDigit = /^\d{9}$/.test(cleanCisf);
  const hasConflict = validNineDigit && (activeCisfCounts.get(cleanCisf) || 0) > 1;

  if (hasConflict) {
    return {
      isRemoved: false,
      isDuplicateConflict: true,
      isResolved: false,
      statusLabel: 'Conflicting Duplicate',
      statusTone: 'red',
    };
  }

  if (row.matchType === 'matched') {
    const label =
      row.coyAction === 'assign'
        ? 'Coy Assigned'
        : row.coyAction === 'update'
          ? 'Coy Updated'
          : 'Matched';
    return {
      isRemoved: false,
      isDuplicateConflict: false,
      isResolved: true,
      statusLabel: label,
      statusTone: 'emerald',
    };
  }

  if (row.revalidatedMatched) {
    return {
      isRemoved: false,
      isDuplicateConflict: false,
      isResolved: true,
      statusLabel: 'Matched/Corrected',
      statusTone: 'emerald',
    };
  }

  if (row.resolution === 'new_arrival' && validNineDigit && Boolean(row.coy)) {
    return {
      isRemoved: false,
      isDuplicateConflict: false,
      isResolved: true,
      statusLabel: 'New Arrival Confirmed',
      statusTone: 'emerald',
    };
  }

  return {
    isRemoved: false,
    isDuplicateConflict: false,
    isResolved: false,
    statusLabel: row.matchType === 'invalid' ? 'Invalid Record' : 'Unresolved',
    statusTone: 'amber',
  };
}

export function CoyNominalRollUploadPage({
  currentUser,
  supabaseEnabled,
  sbFetch,
  onLogAudit,
  onToast,
}: CoyNominalRollUploadPageProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [validating, setValidating] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [statsLoading, setStatsLoading] = useState(false);
  const [totalNominalRecords, setTotalNominalRecords] = useState(0);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);

  const [validation, setValidation] = useState<CoyNominalRollValidateResponse | null>(null);
  const [rows, setRows] = useState<CoyNominalRollPreviewItem[]>([]);
  const [revalidatingRowIds, setRevalidatingRowIds] = useState<Record<string, boolean>>({});
  const [rowFeedback, setRowFeedback] = useState<Record<string, { type: 'error' | 'success'; msg: string }>>({});
  const [confirmResult, setConfirmResult] = useState<CoyNominalRollConfirmResponse | null>(null);

  const isAuthorizedCoyUploader =
    currentUser.status === 'active' &&
    (currentUser.role === 'admin' ||
      currentUser.role === 'user' ||
      (currentUser.role === 'writer' && normalizeCoyClient(currentUser.coy) === 'HQrs-Coy'));

  const fetchStats = useCallback(async () => {
    if (!isAuthorizedCoyUploader) return;
    if (!supabaseEnabled) {
      const local = readLocalNominalRoll();
      const vals = Object.values(local);
      setTotalNominalRecords(vals.length);
      const latest = vals.map((v) => v.updatedAt).sort().pop() || null;
      setLastUpdated(latest);
      return;
    }

    setStatsLoading(true);
    try {
      const resp = await sbFetch('/api/coy-nominal-roll/stats', { cache: 'no-store' });
      const { data, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        totalRecords?: number;
        lastUpdated?: string | null;
      }>(resp);
      if (resp.ok && isJson && data?.ok) {
        setTotalNominalRecords(Number(data.totalRecords) || 0);
        setLastUpdated(data.lastUpdated || null);
      }
    } catch {
      // non-fatal stats failure
    } finally {
      setStatsLoading(false);
    }
  }, [isAuthorizedCoyUploader, supabaseEnabled, sbFetch]);

  useEffect(() => {
    void fetchStats();
  }, [fetchStats]);

  const handleDownloadTemplate = () => {
    const ws = XLSX.utils.aoa_to_sheet([
      ['SL No.', 'CISF No.', 'Rank', 'Name', 'Coy'],
    ]);
    // Pre-format Column B (CISF No.) cells as Text ('@') to preserve leading zeros cleanly
    ws['!cols'] = [
      { wch: 10 },
      { wch: 18 },
      { wch: 18 },
      { wch: 30 },
      { wch: 16 },
    ];
    for (let r = 1; r <= 50; r++) {
      const addr = XLSX.utils.encode_cell({ r, c: 1 });
      ws[addr] = { t: 's', v: '', z: '@' };
    }
    ws['!ref'] = 'A1:E1';
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Coy Nominal Roll');
    XLSX.writeFile(wb, 'Coy_Nominal_Roll_Template.xlsx');
  };

  const resetStaging = () => {
    setValidation(null);
    setRows([]);
    setRowFeedback({});
    setRevalidatingRowIds({});
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleFileSelected = async (file: File) => {
    if (!isAuthorizedCoyUploader) return;
    setErrorMsg(null);
    setConfirmResult(null);
    setValidation(null);
    setRows([]);
    setRowFeedback({});

    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.xlsx') && !lower.endsWith('.xls')) {
      setErrorMsg('Only .xlsx and .xls Excel files are supported.');
      return;
    }

    setValidating(true);
    try {
      if (!supabaseEnabled) {
        // Local preview mode when Supabase isn't connected
        const buf = await file.arrayBuffer();
        const wb = XLSX.read(buf, { type: 'array', cellDates: false, cellNF: true });
        if (!wb.SheetNames.length) throw new Error('The uploaded Excel workbook has no worksheets.');
        const ws = wb.Sheets[wb.SheetNames[0]];
        const ref = ws?.['!ref'];
        if (!ws || !ref) throw new Error('The uploaded Excel worksheet is empty.');
        const range = XLSX.utils.decode_range(ref);
        if (range.e.r < 1) throw new Error('Excel file must contain Row 1 headers and at least one data row.');

        const getCell = (r: number, c: number): string => {
          const cell = ws[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject | undefined;
          if (!cell || cell.v === undefined || cell.v === null) return '';
          if (cell.t === 'n' && typeof cell.v === 'number') {
            if (typeof cell.w === 'string' && /^[0-9]+$/.test(cell.w.trim())) return cell.w.trim();
            return Number.isInteger(cell.v)
              ? cell.v.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 0 })
              : String(cell.v);
          }
          return String(cell.v).replace(/\s+/g, ' ').trim();
        };

        const hA = getCell(0, 0).toLowerCase();
        const hB = getCell(0, 1).toLowerCase();
        const hC = getCell(0, 2).toLowerCase();
        const hD = getCell(0, 3).toLowerCase();
        const hE = getCell(0, 4).toLowerCase();
        if (
          !(hA.includes('sl') || hA.includes('sr') || hA.includes('s.no') || hA.includes('serial')) ||
          !hB.includes('cisf') ||
          !hC.includes('rank') ||
          !hD.includes('name') ||
          !(hE.includes('coy') || hE.includes('company'))
        ) {
          throw new Error(
            'Invalid Row 1 headers. Required exact column order: Col A "SL No.", Col B "CISF No.", Col C "Rank", Col D "Name", Col E "Coy".'
          );
        }

        const existingMap = readLocalNominalRoll();
        const parsedRaw: CoyNominalRollPreviewItem[] = [];
        const seen = new Map<string, CoyNominalRollPreviewItem[]>();
        const skippedDuplicates: CoyNominalRollValidateResponse['skippedDuplicates'] = [];
        let totalRaw = 0;

        for (let r = 1; r <= range.e.r; r++) {
          const slNo = getCell(r, 0);
          const rawCisf = getCell(r, 1).replace(/\s+/g, '').trim();
          const rank = getCell(r, 2);
          const fullName = getCell(r, 3);
          const rawCoy = getCell(r, 4);
          if (!slNo && !rawCisf && !rank && !fullName && !rawCoy) continue;
          totalRaw += 1;
          const cleanCisf = /^\d{9}$/.test(rawCisf) ? rawCisf : '';
          const coy = normalizeCoyClient(rawCoy);
          const errors: string[] = [];
          if (!cleanCisf) errors.push('CISF No. must be a 9-digit number');
          if (!rank) errors.push('Missing Rank');
          if (!fullName || fullName.length < 2) errors.push('Missing Name');
          if (!coy) errors.push(`Invalid Coy "${rawCoy}"`);

          const item: CoyNominalRollPreviewItem = {
            rowId: `coy-row-${r + 1}`,
            sourceRow: r + 1,
            slNo: slNo || String(totalRaw),
            originalCisfNo: rawCisf,
            cisfNo: cleanCisf || rawCisf,
            uploadedRank: rank,
            uploadedName: fullName,
            rank,
            fullName,
            coy: coy || '',
            rawCoy,
            existingCoy: '',
            matchType: errors.length > 0 ? 'invalid' : 'unmatched',
            coyAction: 'pending',
            resolution: '',
            revalidatedMatched: false,
            ...(errors.length > 0 ? { validationError: errors.join('; ') } : {}),
          };

          if (errors.length === 0 && cleanCisf && coy) {
            const grp = seen.get(cleanCisf);
            if (!grp) {
              seen.set(cleanCisf, [item]);
              parsedRaw.push(item);
            } else {
              const first = grp[0];
              if (
                first.uploadedRank.toLowerCase() === rank.toLowerCase() &&
                first.uploadedName.toLowerCase() === fullName.toLowerCase() &&
                first.coy === coy
              ) {
                skippedDuplicates.push({
                  rowNumber: r + 1,
                  cisfNo: cleanCisf,
                  rank,
                  fullName,
                  coy,
                });
              } else {
                grp.push(item);
                parsedRaw.push(item);
              }
            }
          } else {
            parsedRaw.push(item);
          }
        }

        if (totalRaw === 0) throw new Error('No personnel rows found below Row 1 headers.');

        let matchedCount = 0;
        let unmatchedCount = 0;
        let conflictingDuplicateCount = 0;
        let invalidCount = 0;
        let coyUpdatedCount = 0;

        const finalizedRows = parsedRaw.map((item) => {
          if (item.matchType === 'invalid') {
            invalidCount += 1;
            return item;
          }
          const grp = seen.get(item.cisfNo);
          const master = existingMap[item.cisfNo];
          if (grp && grp.length > 1) {
            conflictingDuplicateCount += 1;
            return {
              ...item,
              matchType: 'conflicting_duplicate' as const,
              rank: master ? master.rank : item.rank,
              fullName: master ? master.fullName : item.fullName,
              existingCoy: master?.coy || '',
              validationError: `Duplicate CISF No. ${item.cisfNo} with conflicting details across rows`,
            };
          }
          if (master) {
            matchedCount += 1;
            const coyAction = !master.coy
              ? ('assign' as const)
              : master.coy !== item.coy
                ? ('update' as const)
                : ('unchanged' as const);
            if (coyAction === 'assign' || coyAction === 'update') coyUpdatedCount += 1;
            return {
              ...item,
              matchType: 'matched' as const,
              rank: master.rank,
              fullName: master.fullName,
              existingCoy: master.coy || '',
              coyAction,
            };
          }
          unmatchedCount += 1;
          return item;
        });

        setValidation({
          ok: true,
          fileName: file.name,
          totalRows: totalRaw,
          matchedCount,
          unmatchedCount,
          identicalDuplicateSkippedCount: skippedDuplicates.length,
          conflictingDuplicateCount,
          invalidCount,
          coyUpdatedCount,
          rows: finalizedRows,
          skippedDuplicates,
        });
        setRows(finalizedRows);
        return;
      }

      const fileBase64 = await readFileAsBase64(file);
      const resp = await sbFetch('/api/coy-nominal-roll/validate', {
        method: 'POST',
        body: JSON.stringify({ fileName: file.name, fileBase64 }),
      });
      const { data, rawText, isJson } = await safeParseJsonResponse<
        CoyNominalRollValidateResponse & { error?: string }
      >(resp);

      if (!resp.ok || !isJson || !data?.ok) {
        setErrorMsg(
          extractSafeApiError(resp, data, rawText, 'Unable to validate Coy Nominal Roll Excel file.')
        );
        return;
      }

      setValidation(data);
      setRows(Array.isArray(data.rows) ? data.rows : []);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to parse selected Excel file.');
    } finally {
      setValidating(false);
    }
  };

  // Compute active CISF counts dynamically across non-removed rows for conflict resolution
  const activeCisfCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of rows) {
      if (r.resolution === 'remove') continue;
      const c = r.cisfNo.replace(/\s+/g, '').trim();
      if (/^\d{9}$/.test(c)) {
        counts.set(c, (counts.get(c) || 0) + 1);
      }
    }
    return counts;
  }, [rows]);

  // Dynamic counters
  const counters = useMemo(() => {
    if (!validation) {
      return {
        totalRecords: 0,
        matchedRecords: 0,
        unmatchedRecords: 0,
        newArrivals: 0,
        correctedRecords: 0,
        coyUpdated: 0,
        duplicateRecords: 0,
        removedRecords: 0,
        unresolvedRecords: 0,
        totalReadyForUpload: 0,
        verificationTableRows: [] as CoyNominalRollPreviewItem[],
      };
    }

    let matchedRecords = 0;
    let unmatchedRecords = 0;
    let newArrivals = 0;
    let correctedRecords = 0;
    let coyUpdated = 0;
    let conflictingActive = 0;
    let removedRecords = 0;
    let unresolvedRecords = 0;
    let totalReadyForUpload = 0;
    const verificationTableRows: CoyNominalRollPreviewItem[] = [];

    for (const r of rows) {
      const state = getRowEffectiveMatchState(r, activeCisfCounts);

      if (r.matchType === 'matched') matchedRecords += 1;
      else if (r.matchType === 'unmatched') unmatchedRecords += 1;

      if (r.matchType !== 'matched') {
        verificationTableRows.push(r);
      } else if (state.isDuplicateConflict) {
        verificationTableRows.push(r);
      }

      if (state.isRemoved) {
        removedRecords += 1;
        continue;
      }

      if (state.isDuplicateConflict) {
        conflictingActive += 1;
        unresolvedRecords += 1;
        continue;
      }

      if (!state.isResolved) {
        unresolvedRecords += 1;
        continue;
      }

      if (r.resolution === 'new_arrival' && !r.revalidatedMatched && r.matchType !== 'matched') {
        newArrivals += 1;
        coyUpdated += 1;
        totalReadyForUpload += 1;
      } else if (r.revalidatedMatched) {
        correctedRecords += 1;
        if (!r.existingCoy || r.existingCoy !== r.coy) {
          coyUpdated += 1;
        }
        totalReadyForUpload += 1;
      } else if (r.matchType === 'matched') {
        if (r.coyAction === 'assign' || r.coyAction === 'update') {
          coyUpdated += 1;
        }
        totalReadyForUpload += 1;
      }
    }

    const duplicateRecords =
      validation.identicalDuplicateSkippedCount +
      Math.max(conflictingActive, validation.conflictingDuplicateCount);

    return {
      totalRecords: validation.totalRows,
      matchedRecords,
      unmatchedRecords,
      newArrivals,
      correctedRecords,
      coyUpdated,
      duplicateRecords,
      removedRecords,
      unresolvedRecords,
      totalReadyForUpload,
      verificationTableRows,
    };
  }, [validation, rows, activeCisfCounts]);

  const handleResolutionChange = (rowId: string, option: CoyNominalResolutionOption) => {
    setRowFeedback((prev) => {
      const next = { ...prev };
      delete next[rowId];
      return next;
    });
    setRows((prev) =>
      prev.map((r) => {
        if (r.rowId !== rowId) return r;
        if (option === 'new_arrival') {
          return {
            ...r,
            resolution: 'new_arrival',
            revalidatedMatched: false,
            rank: r.uploadedRank,
            fullName: r.uploadedName,
            coyAction: 'new_arrival',
          };
        }
        if (option === 'remove') {
          return {
            ...r,
            resolution: 'remove',
            revalidatedMatched: false,
          };
        }
        return {
          ...r,
          resolution: option,
          revalidatedMatched: false,
        };
      })
    );
  };

  const handleEditCisfInput = (rowId: string, nextVal: string) => {
    const cleaned = nextVal.replace(/[^\d]/g, '').slice(0, 9);
    setRowFeedback((prev) => {
      const next = { ...prev };
      delete next[rowId];
      return next;
    });
    setRows((prev) =>
      prev.map((r) => {
        if (r.rowId !== rowId) return r;
        return {
          ...r,
          cisfNo: cleaned,
          revalidatedMatched: false,
          rank: r.uploadedRank,
          fullName: r.uploadedName,
        };
      })
    );
  };

  const handleRevalidateRow = async (row: CoyNominalRollPreviewItem) => {
    const cleanCisf = row.cisfNo.replace(/\s+/g, '').trim();
    if (!/^\d{9}$/.test(cleanCisf)) {
      setRowFeedback((prev) => ({
        ...prev,
        [row.rowId]: {
          type: 'error',
          msg: 'Enter a valid 9-digit CISF No. (include leading zeros) before revalidating.',
        },
      }));
      return;
    }

    setRevalidatingRowIds((prev) => ({ ...prev, [row.rowId]: true }));
    setRowFeedback((prev) => {
      const next = { ...prev };
      delete next[row.rowId];
      return next;
    });

    try {
      if (!supabaseEnabled) {
        const local = readLocalNominalRoll();
        const found = local[cleanCisf];
        if (!found) {
          setRowFeedback((prev) => ({
            ...prev,
            [row.rowId]: {
              type: 'error',
              msg: 'Not found in Master Nominal Roll. Check official records or mark as New Arrival / Remove.',
            },
          }));
          return;
        }
        setRows((prev) =>
          prev.map((r) =>
            r.rowId === row.rowId
              ? {
                  ...r,
                  cisfNo: cleanCisf,
                  rank: found.rank,
                  fullName: found.fullName,
                  existingCoy: found.coy || '',
                  revalidatedMatched: true,
                  coyAction: !found.coy ? 'assign' : found.coy !== r.coy ? 'update' : 'unchanged',
                }
              : r
          )
        );
        setRowFeedback((prev) => ({
          ...prev,
          [row.rowId]: {
            type: 'success',
            msg: `Matched: ${found.rank} ${found.fullName}`,
          },
        }));
        return;
      }

      const resp = await sbFetch(
        `/api/coy-nominal-roll/revalidate?cisfNo=${encodeURIComponent(cleanCisf)}`,
        { cache: 'no-store' }
      );
      const { data, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        found?: boolean;
        cisfNo?: string;
        rank?: string;
        fullName?: string;
        existingCoy?: string;
        error?: string;
        message?: string;
      }>(resp);

      if (!resp.ok || !isJson || !data?.ok) {
        setRowFeedback((prev) => ({
          ...prev,
          [row.rowId]: {
            type: 'error',
            msg: extractSafeApiError(resp, data, rawText, 'Unable to revalidate CISF No.'),
          },
        }));
        return;
      }

      if (!data.found || !data.rank || !data.fullName) {
        setRowFeedback((prev) => ({
          ...prev,
          [row.rowId]: {
            type: 'error',
            msg: data.message || 'Not found in Master Nominal Roll.',
          },
        }));
        return;
      }

      const verifiedRank = data.rank;
      const verifiedName = data.fullName;
      const existingCoy = data.existingCoy || '';
      setRows((prev) =>
        prev.map((r) =>
          r.rowId === row.rowId
            ? {
                ...r,
                cisfNo: data.cisfNo || cleanCisf,
                rank: verifiedRank,
                fullName: verifiedName,
                existingCoy,
                revalidatedMatched: true,
                coyAction: !existingCoy ? 'assign' : existingCoy !== r.coy ? 'update' : 'unchanged',
              }
            : r
        )
      );
      setRowFeedback((prev) => ({
        ...prev,
        [row.rowId]: {
          type: 'success',
          msg: `Matched: ${verifiedRank} ${verifiedName}`,
        },
      }));
    } catch {
      setRowFeedback((prev) => ({
        ...prev,
        [row.rowId]: {
          type: 'error',
          msg: 'Network error while revalidating CISF No.',
        },
      }));
    } finally {
      setRevalidatingRowIds((prev) => ({ ...prev, [row.rowId]: false }));
    }
  };

  const handleConfirmUpload = async () => {
    if (!validation || confirming) return;
    if (counters.unresolvedRecords > 0 || counters.totalReadyForUpload <= 0) {
      onToast(
        'Resolve every unmatched or conflicting record before confirming upload.',
        'error'
      );
      return;
    }

    setErrorMsg(null);
    setConfirming(true);
    try {
      if (!supabaseEnabled) {
        const local = readLocalNominalRoll();
        const nowIso = new Date().toISOString();
        let matchedUpdatedCount = 0;
        let coyAssignedCount = 0;
        let coyChangedCount = 0;
        let coyUnchangedCount = 0;
        let newArrivalsConfirmedCount = 0;
        let correctedMatchedCount = 0;

        for (const r of rows) {
          if (r.resolution === 'remove') continue;
          const prev = local[r.cisfNo];
          if (prev) {
            matchedUpdatedCount += 1;
            if (r.revalidatedMatched) correctedMatchedCount += 1;
            if (!prev.coy) coyAssignedCount += 1;
            else if (prev.coy !== r.coy) coyChangedCount += 1;
            else coyUnchangedCount += 1;
            local[r.cisfNo] = {
              ...prev,
              coy: r.coy,
              updatedAt: nowIso,
            };
          } else {
            newArrivalsConfirmedCount += 1;
            local[r.cisfNo] = {
              cisfNo: r.cisfNo,
              rank: r.uploadedRank,
              fullName: r.uploadedName,
              coy: r.coy,
              isNewArrival: true,
              updatedAt: nowIso,
            };
          }
        }
        window.localStorage.setItem('cghs_nominal_roll_v1', JSON.stringify(local));
        notifyNominalRollUpdated();
        const total = Object.keys(local).length;
        setTotalNominalRecords(total);
        setLastUpdated(nowIso);
        setConfirmResult({
          ok: true,
          fileName: validation.fileName,
          totalRows: validation.totalRows,
          matchedUpdatedCount,
          coyAssignedCount,
          coyChangedCount,
          coyUnchangedCount,
          newArrivalsConfirmedCount,
          correctedMatchedCount,
          skippedDuplicatesCount: validation.identicalDuplicateSkippedCount,
          removedCount: counters.removedRecords,
          totalNominalRollRecords: total,
          lastUpdated: nowIso,
          storageSaved: false,
        });
        resetStaging();
        const actorRoleLabel =
          currentUser.role === 'admin'
            ? 'Administrator'
            : currentUser.role === 'user'
              ? 'Authorized User'
              : 'HQrs Writer';
        onLogAudit(
          'COY_NOMINAL_ROLL_UPLOAD',
          `${actorRoleLabel} ${currentUser.username} (role=${currentUser.role}) uploaded Coy Nominal Roll "${validation.fileName}" at ${nowIso}: ${matchedUpdatedCount} matched, ${coyAssignedCount} Coy assigned, ${coyChangedCount} Coy updated, ${newArrivalsConfirmedCount} New Arrivals`
        );
        onToast('Coy-wise Nominal Roll updated successfully.', 'success');
        return;
      }

      const resp = await sbFetch('/api/coy-nominal-roll/confirm', {
        method: 'POST',
        body: JSON.stringify({
          fileName: validation.fileName,
          skippedDuplicatesCount: validation.identicalDuplicateSkippedCount,
          rows: rows.map((r) => ({
            rowId: r.rowId,
            sourceRow: r.sourceRow,
            slNo: r.slNo,
            originalCisfNo: r.originalCisfNo,
            cisfNo: r.cisfNo,
            uploadedRank: r.uploadedRank,
            uploadedName: r.uploadedName,
            coy: r.coy,
            rawCoy: r.rawCoy,
            resolution: r.resolution,
          })),
        }),
      });
      const { data, rawText, isJson } = await safeParseJsonResponse<
        CoyNominalRollConfirmResponse & { error?: string }
      >(resp);

      if (!resp.ok || !isJson || !data?.ok) {
        setErrorMsg(extractSafeApiError(resp, data, rawText, 'Failed to commit Coy Nominal Roll upload.'));
        return;
      }

      setTotalNominalRecords(Number(data.totalNominalRollRecords) || 0);
      setLastUpdated(data.lastUpdated || null);
      setConfirmResult(data);
      resetStaging();
      notifyNominalRollUpdated();
      const actorRoleLabel =
        currentUser.role === 'admin'
          ? 'Administrator'
          : currentUser.role === 'user'
            ? 'Authorized User'
            : 'HQrs Writer';
      onLogAudit(
        'COY_NOMINAL_ROLL_UPLOAD',
        `${actorRoleLabel} ${currentUser.username} (role=${currentUser.role}) saved Coy Nominal Roll "${data.fileName}" at ${data.lastUpdated || new Date().toISOString()}: ${data.coyAssignedCount} assigned, ${data.coyChangedCount} updated, ${data.newArrivalsConfirmedCount} New Arrivals`
      );
      onToast(
        `Coy Nominal Roll saved: ${data.matchedUpdatedCount} matched, ${data.newArrivalsConfirmedCount} New Arrival(s).`,
        'success'
      );
    } catch {
      setErrorMsg('Network error while saving Coy-wise Nominal Roll updates.');
    } finally {
      setConfirming(false);
    }
  };

  if (!isAuthorizedCoyUploader) {
    return (
      <div className="bg-red-50 border border-red-200 rounded-xl p-6 text-red-900 flex items-start gap-3">
        <AlertCircle className="w-5 h-5 text-red-700 shrink-0 mt-0.5" />
        <div className="text-sm">
          <div className="font-bold">Access Restricted</div>
          <p className="text-xs text-red-800 mt-1">
            Coy-wise Nominal Roll Upload is accessible exclusively to Administrators, approved
            Users, and approved HQrs Writers.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Top Status Strip */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-white rounded-xl border border-slate-200 p-4 flex items-center justify-between gap-3">
          <div>
            <div className="text-xs font-medium text-slate-500">Master Nominal Roll Records</div>
            <div className="mt-1 text-2xl font-display font-bold text-slate-900 tabular-nums">
              {statsLoading ? '...' : totalNominalRecords.toLocaleString('en-IN')}
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              Canonical CISF No. registry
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
              Direct Coy mapping (no approval delay)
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
            <div className="font-bold">In-Memory Extraction &amp; Master Protection</div>
            <p className="text-emerald-800 mt-0.5">
              Excel files are parsed strictly in memory and discarded immediately. Verified Master
              Rank, Name &amp; Account Numbers are preserved automatically.
            </p>
          </div>
        </div>
      </div>

      {/* Upload Section */}
      <section className="bg-white rounded-xl border border-slate-200 p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg bg-blue-50 border border-blue-200 flex items-center justify-center shrink-0">
              <FileSpreadsheet className="w-5 h-5 text-blue-700" />
            </div>
            <div>
              <h3 className="font-display font-bold text-slate-900 text-base">
                Upload Coy-wise Nominal Roll Excel (.xlsx / .xls)
              </h3>
              <p className="text-xs text-slate-500">
                Exact 5-Column Order: <strong>SL No. | CISF No. | Rank | Name | Coy</strong>
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleDownloadTemplate}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-lg self-start sm:self-auto"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Download Blank Template</span>
          </button>
        </div>

        <div className="bg-slate-50 border border-slate-200 rounded-lg p-3.5 text-xs text-slate-700 space-y-1">
          <div className="font-semibold text-slate-900">Processing Rules:</div>
          <ul className="list-disc pl-5 space-y-0.5">
            <li>
              <strong>CISF No. (Col B):</strong> 9-digit text identifier retaining leading zeros.
              Matched personnel automatically receive/update their Coy while keeping verified Master
              Rank and Name.
            </li>
            <li>
              <strong>Coy (Col E):</strong> Supports unit Coys (HQrs-Coy, OPS-Coy, A-Coy, B-Coy,
              C-Coy, Tower-Coy). Subsequent uploads auto-update Coy transfers without Admin approval
              and never delete absent personnel.
            </li>
            <li>
              <strong>Unmatched Verification:</strong> Any unmatched CISF No. must be resolved as a
              New Arrival, corrected &amp; revalidated against Master Nominal Roll, or Removed before
              final upload.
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
            {validating
              ? 'Validating Coy-wise Nominal Roll against Master Register...'
              : 'Drag & drop Coy-wise Nominal Roll Excel here, or browse'}
          </p>
          <p className="text-xs text-slate-500 mt-1">
            Supports .xlsx and .xls up to 10 MB · Validated before saving
          </p>
          <button
            type="button"
            disabled={validating || confirming}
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

      {/* Post-Upload Confirmation Summary */}
      {confirmResult && (
        <section className="bg-white rounded-xl border border-emerald-200 overflow-hidden shadow-xs">
          <div className="px-5 py-3.5 bg-emerald-50 border-b border-emerald-200 flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2 text-emerald-900">
              <CheckCircle2 className="w-5 h-5 text-emerald-700" />
              <span className="font-display font-bold text-sm">
                Coy Nominal Roll Saved — {confirmResult.fileName}
              </span>
            </div>
            <span className="text-[11px] font-semibold text-emerald-800 bg-white border border-emerald-200 px-2.5 py-0.5 rounded">
              Excel Discarded · Zero Duplicates
            </span>
          </div>
          <div className="p-5 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            <div className="bg-slate-50 border border-slate-200 rounded-lg p-3">
              <div className="text-[11px] text-slate-500">Matched</div>
              <div className="text-lg font-display font-bold text-slate-900 tabular-nums mt-0.5">
                {confirmResult.matchedUpdatedCount}
              </div>
            </div>
            <div className="bg-blue-50 border border-blue-200 rounded-lg p-3">
              <div className="text-[11px] text-blue-800">Coy Assigned / Updated</div>
              <div className="text-lg font-display font-bold text-blue-900 tabular-nums mt-0.5">
                {confirmResult.coyAssignedCount + confirmResult.coyChangedCount}
              </div>
            </div>
            <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-3">
              <div className="text-[11px] text-emerald-800">New Arrivals</div>
              <div className="text-lg font-display font-bold text-emerald-900 tabular-nums mt-0.5">
                {confirmResult.newArrivalsConfirmedCount}
              </div>
            </div>
            <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-3">
              <div className="text-[11px] text-emerald-800">Corrected &amp; Matched</div>
              <div className="text-lg font-display font-bold text-emerald-900 tabular-nums mt-0.5">
                {confirmResult.correctedMatchedCount}
              </div>
            </div>
            <div className="bg-slate-50 border border-slate-200 rounded-lg p-3">
              <div className="text-[11px] text-slate-500">Duplicates Skipped</div>
              <div className="text-lg font-display font-bold text-slate-900 tabular-nums mt-0.5">
                {confirmResult.skippedDuplicatesCount}
              </div>
            </div>
            <div className="bg-slate-50 border border-slate-200 rounded-lg p-3">
              <div className="text-[11px] text-slate-500">Excluded / Removed</div>
              <div className="text-lg font-display font-bold text-slate-900 tabular-nums mt-0.5">
                {confirmResult.removedCount}
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Staged Validation Counters & Consolidated Verification List */}
      {validation && (
        <section className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="font-display font-bold text-slate-900 text-base">
                Pre-Upload Validation — {validation.fileName}
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                {counters.unresolvedRecords === 0
                  ? 'All personnel records are verified and ready for upload.'
                  : `${counters.unresolvedRecords} unresolved record(s) require your action below before upload.`}
              </p>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                disabled={confirming}
                onClick={resetStaging}
                className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg"
              >
                <X className="w-3.5 h-3.5" />
                <span>Cancel</span>
              </button>
              <button
                type="button"
                disabled={
                  confirming ||
                  counters.unresolvedRecords > 0 ||
                  counters.totalReadyForUpload <= 0
                }
                onClick={() => void handleConfirmUpload()}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 rounded-lg"
              >
                <CheckCircle2 className="w-4 h-4" />
                <span>
                  {confirming
                    ? 'Saving Coy Nominal Roll...'
                    : `Confirm & Upload (${counters.totalReadyForUpload})`}
                </span>
              </button>
            </div>
          </div>

          {/* 10 Dynamic Counters */}
          <div className="p-4 bg-slate-50 border-b border-slate-200 grid grid-cols-2 sm:grid-cols-5 gap-2.5">
            <div className="bg-white border border-slate-200 rounded-lg p-2.5">
              <div className="text-[11px] text-slate-500">Total Records</div>
              <div className="text-base font-bold text-slate-900 tabular-nums">
                {counters.totalRecords}
              </div>
            </div>
            <div className="bg-white border border-emerald-200 rounded-lg p-2.5">
              <div className="text-[11px] text-emerald-700">Matched Records</div>
              <div className="text-base font-bold text-emerald-900 tabular-nums">
                {counters.matchedRecords}
              </div>
            </div>
            <div className="bg-white border border-amber-200 rounded-lg p-2.5">
              <div className="text-[11px] text-amber-700">Unmatched Records</div>
              <div className="text-base font-bold text-amber-900 tabular-nums">
                {counters.unmatchedRecords}
              </div>
            </div>
            <div className="bg-white border border-emerald-200 rounded-lg p-2.5">
              <div className="text-[11px] text-emerald-700">New Arrivals</div>
              <div className="text-base font-bold text-emerald-900 tabular-nums">
                {counters.newArrivals}
              </div>
            </div>
            <div className="bg-white border border-emerald-200 rounded-lg p-2.5">
              <div className="text-[11px] text-emerald-700">Corrected Records</div>
              <div className="text-base font-bold text-emerald-900 tabular-nums">
                {counters.correctedRecords}
              </div>
            </div>
            <div className="bg-white border border-blue-200 rounded-lg p-2.5">
              <div className="text-[11px] text-blue-700">Coy Updated</div>
              <div className="text-base font-bold text-blue-900 tabular-nums">
                {counters.coyUpdated}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-lg p-2.5">
              <div className="text-[11px] text-slate-600">Duplicate Records</div>
              <div className="text-base font-bold text-slate-900 tabular-nums">
                {counters.duplicateRecords}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-lg p-2.5">
              <div className="text-[11px] text-slate-600">Removed Records</div>
              <div className="text-base font-bold text-slate-900 tabular-nums">
                {counters.removedRecords}
              </div>
            </div>
            <div
              className={`bg-white border rounded-lg p-2.5 ${
                counters.unresolvedRecords > 0 ? 'border-red-300 bg-red-50/40' : 'border-emerald-200'
              }`}
            >
              <div
                className={`text-[11px] ${
                  counters.unresolvedRecords > 0 ? 'text-red-700 font-semibold' : 'text-emerald-700'
                }`}
              >
                Unresolved Records
              </div>
              <div
                className={`text-base font-bold tabular-nums ${
                  counters.unresolvedRecords > 0 ? 'text-red-900' : 'text-emerald-900'
                }`}
              >
                {counters.unresolvedRecords}
              </div>
            </div>
            <div className="bg-emerald-50 border border-emerald-300 rounded-lg p-2.5">
              <div className="text-[11px] text-emerald-800 font-semibold">
                Total Ready for Upload
              </div>
              <div className="text-base font-bold text-emerald-950 tabular-nums">
                {counters.totalReadyForUpload}
              </div>
            </div>
          </div>

          {validation.identicalDuplicateSkippedCount > 0 && (
            <div className="px-5 py-2.5 bg-blue-50 border-b border-blue-200 text-xs text-blue-900 flex items-center gap-2">
              <AlertCircle className="w-4 h-4 text-blue-700 shrink-0" />
              <span>
                {validation.identicalDuplicateSkippedCount} identical duplicate row(s) inside the
                uploaded Excel were automatically skipped.
              </span>
            </div>
          )}

          {/* Render Consolidated Unmatched Personnel Verification Table ONLY when unmatched/conflicting/invalid rows exist */}
          {counters.verificationTableRows.length === 0 ? (
            <div className="p-6 text-center space-y-2">
              <CheckCircle2 className="w-8 h-8 text-emerald-600 mx-auto" />
              <div className="text-sm font-bold text-slate-900">
                100% Matched Against Master Nominal Roll
              </div>
              <p className="text-xs text-slate-600">
                All {counters.totalReadyForUpload} personnel records matched verified CISF Nos.
                Click <strong>Confirm &amp; Upload</strong> above to apply Coy mappings immediately.
              </p>
            </div>
          ) : (
            <div className="space-y-3 p-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <h4 className="font-display font-bold text-slate-900 text-sm">
                    Consolidated Unmatched Personnel Verification List
                  </h4>
                  <p className="text-xs text-slate-500">
                    Select an action for each row below. All unresolved rows must be confirmed as
                    New Arrival, corrected &amp; revalidated, or removed before upload.
                  </p>
                </div>
              </div>

              <div className="overflow-x-auto border border-slate-200 rounded-lg">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 text-slate-700 font-semibold border-b border-slate-200">
                    <tr>
                      <th className="px-3 py-2.5 text-left whitespace-nowrap">SL No.</th>
                      <th className="px-3 py-2.5 text-left whitespace-nowrap">CISF No.</th>
                      <th className="px-3 py-2.5 text-left whitespace-nowrap">Rank</th>
                      <th className="px-3 py-2.5 text-left whitespace-nowrap">Name</th>
                      <th className="px-3 py-2.5 text-left whitespace-nowrap">Coy</th>
                      <th className="px-3 py-2.5 text-left whitespace-nowrap">Verification Option</th>
                      <th className="px-3 py-2.5 text-left whitespace-nowrap">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 bg-white">
                    {counters.verificationTableRows.map((row, idx) => {
                      const state = getRowEffectiveMatchState(row, activeCisfCounts);
                      const fb = rowFeedback[row.rowId];
                      const isRevalidating = Boolean(revalidatingRowIds[row.rowId]);
                      const badgeCls =
                        state.statusTone === 'emerald'
                          ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                          : state.statusTone === 'red'
                            ? 'bg-red-50 text-red-800 border-red-200'
                            : state.statusTone === 'amber'
                              ? 'bg-amber-50 text-amber-900 border-amber-200'
                              : 'bg-slate-100 text-slate-700 border-slate-300';

                      return (
                        <tr
                          key={row.rowId}
                          className={
                            state.isRemoved
                              ? 'bg-slate-50/70 opacity-75'
                              : state.isDuplicateConflict
                                ? 'bg-red-50/30'
                                : 'hover:bg-slate-50'
                          }
                        >
                          <td className="px-3 py-2.5 font-mono text-slate-600 align-top whitespace-nowrap">
                            {row.slNo || idx + 1}
                          </td>
                          <td className="px-3 py-2.5 align-top min-w-[210px]">
                            {row.resolution === 'check_cisf' ? (
                              <div className="space-y-1.5">
                                <div className="flex items-center gap-1.5">
                                  <input
                                    type="text"
                                    inputMode="numeric"
                                    maxLength={9}
                                    value={row.cisfNo}
                                    onChange={(e) => handleEditCisfInput(row.rowId, e.target.value)}
                                    placeholder="9-digit CISF No."
                                    className="w-28 px-2 py-1 border border-slate-300 rounded font-mono text-xs focus:ring-2 focus:ring-blue-600 outline-none"
                                  />
                                  <button
                                    type="button"
                                    disabled={isRevalidating}
                                    onClick={() => void handleRevalidateRow(row)}
                                    className="inline-flex items-center gap-1 px-2.5 py-1 bg-blue-700 hover:bg-blue-800 disabled:opacity-50 text-white rounded text-[11px] font-semibold whitespace-nowrap"
                                  >
                                    <RefreshCw
                                      className={`w-3 h-3 ${isRevalidating ? 'animate-spin' : ''}`}
                                    />
                                    <span>{isRevalidating ? 'Checking...' : 'Revalidate'}</span>
                                  </button>
                                </div>
                                <div className="flex items-start gap-1 text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded px-2 py-1">
                                  <AlertTriangle className="w-3.5 h-3.5 text-amber-700 shrink-0 mt-0.5" />
                                  <span>
                                    Verify CISF No. against official unit records before revalidating.
                                  </span>
                                </div>
                                {fb && (
                                  <div
                                    className={`text-[11px] font-medium ${
                                      fb.type === 'success' ? 'text-emerald-700' : 'text-red-700'
                                    }`}
                                  >
                                    {fb.msg}
                                  </div>
                                )}
                              </div>
                            ) : (
                              <div className="space-y-0.5">
                                <div className="font-mono font-semibold text-slate-900">
                                  {row.cisfNo || '-'}
                                </div>
                                {row.validationError && !state.isResolved && (
                                  <div className="text-[11px] text-red-700">
                                    {row.validationError}
                                  </div>
                                )}
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2.5 text-slate-800 align-top whitespace-nowrap">
                            {row.rank || '-'}
                          </td>
                          <td className="px-3 py-2.5 font-medium text-slate-900 align-top">
                            {row.fullName || '-'}
                          </td>
                          <td className="px-3 py-2.5 align-top whitespace-nowrap">
                            {row.coy ? (
                              <span className="inline-flex px-2 py-0.5 rounded bg-slate-100 border border-slate-200 text-slate-800 font-semibold">
                                {row.coy}
                              </span>
                            ) : (
                              <span className="text-red-700 font-semibold">
                                {row.rawCoy || 'Invalid'}
                              </span>
                            )}
                          </td>
                          <td className="px-3 py-2.5 align-top min-w-[185px]">
                            <select
                              aria-label={`Verification option for row ${row.sourceRow}`}
                              value={row.resolution}
                              onChange={(e) =>
                                handleResolutionChange(
                                  row.rowId,
                                  e.target.value as CoyNominalResolutionOption
                                )
                              }
                              className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs bg-white focus:ring-2 focus:ring-blue-600 outline-none"
                            >
                              <option value="">-- Select Option --</option>
                              {row.matchType !== 'invalid' && Boolean(row.coy) && (
                                <option value="new_arrival">A. New Arrival</option>
                              )}
                              <option value="check_cisf">B. Check CISF No.</option>
                              <option value="remove">C. Remove Record</option>
                            </select>
                          </td>
                          <td className="px-3 py-2.5 align-top whitespace-nowrap">
                            <span
                              className={`inline-flex items-center px-2.5 py-1 rounded-md text-[11px] font-semibold border ${badgeCls}`}
                            >
                              {state.statusLabel}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
