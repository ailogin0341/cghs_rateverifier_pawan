import type { SupabaseClient } from '@supabase/supabase-js';
import type { Express, NextFunction, Request, Response } from 'express';
import * as XLSX from 'xlsx';
import {
  extractAccountLast4,
  hashAccountLast4,
  hashAccountNo,
  maskAccountNo,
  normalizeAccountNo,
  normalizeCisfNo,
} from './claimPortalServer.ts';
import type {
  CoyName,
  CoyNominalRollPreviewItem,
  CoyNominalRollValidateResponse,
} from './src/types/cghs.ts';

const NOMINAL_ROLL_WORK_PREFIX = '__nominal_roll__::';
const COY_MAP_WORK_PREFIX = '__coy_map__::';
const MAX_NOMINAL_EXCEL_BYTES = 10 * 1024 * 1024;
const MAX_NOMINAL_ROWS = 25000;

export function normalizeCoyLabel(raw: unknown): CoyName | null {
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

export interface NominalRollEntry {
  cisfNo: string;
  rank: string;
  fullName: string;
  coy?: string;
  isNewArrival?: boolean;
  updatedAt?: string;
}

export interface NominalRollPreviewRow {
  sourceRow: number;
  cisfNo: string;
  rank: string;
  fullName: string;
  maskedAccount?: string;
  hasAccountNo?: boolean;
  action: 'Insert' | 'Update';
}

export interface NominalRollRejectedRow {
  rowNumber: number;
  cisfNo: string;
  rank: string;
  fullName: string;
  maskedAccount?: string;
  reason: string;
}

interface ParsedNominalValidRow {
  sourceRow: number;
  cisfNo: string;
  rank: string;
  fullName: string;
  accountHash: string;
  accountLast4Hash: string;
  maskedAccount: string;
  hasAccountNo: boolean;
}

interface ParsedNominalExcelResult {
  totalRows: number;
  hasAccountColumn: boolean;
  accountCount: number;
  skippedDuplicateCount: number;
  conflictingDuplicateCount: number;
  validRows: ParsedNominalValidRow[];
  rejectedRows: NominalRollRejectedRow[];
}

function isSchemaFallbackError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = String((err as { code?: unknown }).code || '').toUpperCase();
  const msg = String((err as { message?: unknown }).message || '').toLowerCase();
  return (
    code === '42703' ||
    code === '42P01' ||
    code === '23514' ||
    code === 'PGRST204' ||
    code === 'PGRST205' ||
    msg.includes('column') ||
    msg.includes('does not exist') ||
    msg.includes('schema cache')
  );
}

export function normalizeCisfNineDigitsStrict(raw: unknown): string | null {
  const cleaned = String(raw || '')
    .replace(/[\u200B-\u200D\uFEFF\s]+/g, '')
    .trim();
  return /^\d{9}$/.test(cleaned) ? cleaned : null;
}

function readNominalCellText(ws: XLSX.WorkSheet, row: number, col: number): string {
  const addr = XLSX.utils.encode_cell({ r: row, c: col });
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
    if (Number.isInteger(cell.v)) {
      return cell.v.toLocaleString('en-US', {
        useGrouping: false,
        maximumFractionDigits: 0,
      });
    }
    return String(cell.v);
  }

  return String(cell.v)
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function validateExcelMagicAndExtension(fileName: string, buf: Buffer): void {
  const lower = String(fileName || '').trim().toLowerCase();
  if (!lower.endsWith('.xlsx') && !lower.endsWith('.xls')) {
    throw new Error('Only .xlsx and .xls Excel files are supported.');
  }
  if (buf.length < 4 || buf.length > MAX_NOMINAL_EXCEL_BYTES) {
    throw new Error('Excel file must be between 4 bytes and 10 MB.');
  }
  const isZip = buf[0] === 0x50 && buf[1] === 0x4b;
  const isOle =
    buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0;
  if (lower.endsWith('.xlsx') && !isZip) {
    throw new Error('Uploaded file is not a valid .xlsx Excel archive.');
  }
  if (lower.endsWith('.xls') && !isOle && !isZip) {
    throw new Error('Uploaded file is not a valid .xls Excel workbook.');
  }
}

export function parseNominalRollExcelBuffer(
  fileName: string,
  buffer: Buffer,
  explicitServiceRoleKey?: string
): ParsedNominalExcelResult {
  validateExcelMagicAndExtension(fileName, buffer);

  const workbook = XLSX.read(buffer, {
    type: 'buffer',
    cellDates: false,
    cellNF: true,
    cellStyles: false,
  });

  if (!workbook.SheetNames || workbook.SheetNames.length === 0) {
    throw new Error('The uploaded Excel workbook has no worksheets.');
  }

  const ws = workbook.Sheets[workbook.SheetNames[0]];
  const ref = ws?.['!ref'];
  if (!ws || !ref) {
    throw new Error('The uploaded Excel worksheet is empty.');
  }

  const range = XLSX.utils.decode_range(ref);
  if (range.e.r < 1) {
    throw new Error('Excel file must contain Row 1 headers and at least one data row.');
  }

  // Validate Row 1 headers: Col A = CISF No., Col B = Rank, Col C = Name, Optional/Expected Col D = Account No.
  const hdrA = readNominalCellText(ws, 0, 0).toLowerCase();
  const hdrB = readNominalCellText(ws, 0, 1).toLowerCase();
  const hdrC = readNominalCellText(ws, 0, 2).toLowerCase();
  const hdrD = readNominalCellText(ws, 0, 3).toLowerCase();

  const validHdrA = hdrA.includes('cisf');
  const validHdrB = hdrB.includes('rank');
  const validHdrC = hdrC.includes('name');
  const hasColDHeader =
    Boolean(hdrD) &&
    (hdrD.includes('account') ||
      hdrD.includes('a/c') ||
      hdrD.includes('acct') ||
      hdrD.includes('bank'));

  if (!validHdrA || !validHdrB || !validHdrC) {
    throw new Error(
      'Invalid Row 1 headers. Column A must be "CISF No.", Column B must be "Rank", and Column C must be "Name".'
    );
  }
  if (hdrD && !hasColDHeader) {
    throw new Error(
      'Invalid Column D header. Column D must be "Account No." (or leave Column D empty if not uploading account numbers).'
    );
  }

  const validRows: ParsedNominalExcelResult['validRows'] = [];
  const rejectedRows: NominalRollRejectedRow[] = [];
  const seenCisfMap = new Map<
    string,
    { rowNumber: number; rank: string; fullName: string; accountHash: string }
  >();
  let totalRows = 0;
  let accountCount = 0;
  let skippedDuplicateCount = 0;
  let conflictingDuplicateCount = 0;
  let anyRowHasAccountValue = false;

  for (let r = 1; r <= range.e.r; r++) {
    const rawCisf = readNominalCellText(ws, r, 0);
    const rawRank = readNominalCellText(ws, r, 1);
    const rawName = readNominalCellText(ws, r, 2);
    const rawAccount = readNominalCellText(ws, r, 3);

    if (!rawCisf && !rawRank && !rawName && !rawAccount) {
      continue;
    }

    totalRows += 1;
    if (totalRows > MAX_NOMINAL_ROWS) {
      throw new Error(`Maximum ${MAX_NOMINAL_ROWS.toLocaleString()} personnel rows supported per upload.`);
    }

    const rowNumber = r + 1;
    const cleanCisf = normalizeCisfNineDigitsStrict(rawCisf);
    const cleanRank = rawRank.replace(/\s+/g, ' ').trim();
    const cleanName = rawName.replace(/\s+/g, ' ').trim();
    const cleanAccount = rawAccount ? normalizeAccountNo(rawAccount) : '';
    const hasAccountValue = Boolean(cleanAccount);
    if (hasAccountValue) {
      anyRowHasAccountValue = true;
    }

    const reasons: string[] = [];

    if (!rawCisf) {
      reasons.push('Missing CISF No. in Column A');
    } else if (!cleanCisf) {
      reasons.push('CISF No. must be a 9-digit number (format Column A as Text to retain leading zeros)');
    }

    if (!cleanRank) {
      reasons.push('Missing Rank in Column B');
    } else if (cleanRank.length > 60) {
      reasons.push('Rank exceeds 60 characters');
    }

    if (!cleanName) {
      reasons.push('Missing Name in Column C');
    } else if (cleanName.length < 2) {
      reasons.push('Name must be at least 2 characters');
    } else if (cleanName.length > 120) {
      reasons.push('Name exceeds 120 characters');
    }

    let accountHash = '';
    let accountLast4Hash = '';
    let maskedAccount = '';
    if (hasAccountValue) {
      if (!/^\d{11}$/.test(cleanAccount)) {
        reasons.push(
          'Account No. in Column D must be an 11-digit number (format Column D as Text to retain leading zeros)'
        );
        maskedAccount = maskAccountNo(cleanAccount);
      } else if (cleanCisf) {
        const cleanCisfNorm = normalizeCisfNo(cleanCisf);
        accountHash = hashAccountNo(
          cleanCisfNorm,
          cleanAccount,
          explicitServiceRoleKey
        );
        const last4 = extractAccountLast4(cleanAccount);
        accountLast4Hash = /^\d{4}$/.test(last4)
          ? hashAccountLast4(cleanCisfNorm, last4, explicitServiceRoleKey)
          : '';
        maskedAccount = maskAccountNo(cleanAccount);
      }
    }

    if (cleanCisf && reasons.length === 0) {
      const prev = seenCisfMap.get(cleanCisf);
      if (prev) {
        const isIdentical =
          prev.rank.toLowerCase() === cleanRank.toLowerCase() &&
          prev.fullName.toLowerCase() === cleanName.toLowerCase() &&
          prev.accountHash === accountHash;
        if (isIdentical) {
          skippedDuplicateCount += 1;
          continue;
        }
        conflictingDuplicateCount += 1;
        reasons.push(
          `Conflicting duplicate CISF No. in uploaded file (differs from Row ${prev.rowNumber})`
        );
      } else {
        seenCisfMap.set(cleanCisf, {
          rowNumber,
          rank: cleanRank,
          fullName: cleanName,
          accountHash,
        });
      }
    }

    if (reasons.length > 0) {
      rejectedRows.push({
        rowNumber,
        cisfNo: rawCisf || '-',
        rank: cleanRank || '-',
        fullName: cleanName || '-',
        ...(maskedAccount ? { maskedAccount } : {}),
        reason: reasons.join('; '),
      });
    } else if (cleanCisf) {
      if (accountHash) {
        accountCount += 1;
      }
      validRows.push({
        sourceRow: rowNumber,
        cisfNo: cleanCisf,
        rank: cleanRank,
        fullName: cleanName,
        accountHash,
        accountLast4Hash,
        maskedAccount,
        hasAccountNo: Boolean(accountHash),
      });
    }
  }

  if (totalRows === 0) {
    throw new Error('No personnel rows found below Row 1 headers.');
  }

  return {
    totalRows,
    hasAccountColumn: hasColDHeader || anyRowHasAccountValue,
    accountCount,
    skippedDuplicateCount,
    conflictingDuplicateCount,
    validRows,
    rejectedRows,
  };
}

async function loadCoyOverlayMap(
  client: SupabaseClient,
  cisfList?: string[]
): Promise<Map<string, { coy: string; isNewArrival?: boolean; rank?: string; fullName?: string; updatedAt?: string }>> {
  const map = new Map<string, { coy: string; isNewArrival?: boolean; rank?: string; fullName?: string; updatedAt?: string }>();
  try {
    if (Array.isArray(cisfList) && cisfList.length > 0) {
      for (let i = 0; i < cisfList.length; i += 300) {
        const ids = cisfList.slice(i, i + 300).map((c) => `${COY_MAP_WORK_PREFIX}${c}`);
        const { data, error } = await client
          .from('user_work')
          .select('id, content, updated_at')
          .in('id', ids);
        if (error || !Array.isArray(data)) continue;
        for (const row of data as Array<{ id?: string; content?: Record<string, unknown>; updated_at?: string }>) {
          const cisf = String(row.id || '').slice(COY_MAP_WORK_PREFIX.length);
          const content = row.content && typeof row.content === 'object' ? row.content : {};
          const coy = normalizeCoyLabel(content.coy) || '';
          if (cisf && (coy || content.isNewArrival)) {
            map.set(cisf, {
              coy,
              isNewArrival: Boolean(content.isNewArrival),
              rank: typeof content.rank === 'string' ? content.rank : undefined,
              fullName: typeof content.fullName === 'string' ? content.fullName : undefined,
              updatedAt: row.updated_at ? String(row.updated_at) : undefined,
            });
          }
        }
      }
      return map;
    }

    let offset = 0;
    const pageSize = 1000;
    while (true) {
      const { data, error } = await client
        .from('user_work')
        .select('id, content, updated_at')
        .like('id', `${COY_MAP_WORK_PREFIX}%`)
        .order('id', { ascending: true })
        .range(offset, offset + pageSize - 1);
      if (error || !Array.isArray(data) || data.length === 0) break;
      for (const row of data as Array<{ id?: string; content?: Record<string, unknown>; updated_at?: string }>) {
        const cisf = String(row.id || '').slice(COY_MAP_WORK_PREFIX.length);
        const content = row.content && typeof row.content === 'object' ? row.content : {};
        const coy = normalizeCoyLabel(content.coy) || '';
        if (cisf && (coy || content.isNewArrival)) {
          map.set(cisf, {
            coy,
            isNewArrival: Boolean(content.isNewArrival),
            rank: typeof content.rank === 'string' ? content.rank : undefined,
            fullName: typeof content.fullName === 'string' ? content.fullName : undefined,
            updatedAt: row.updated_at ? String(row.updated_at) : undefined,
          });
        }
      }
      if (data.length < pageSize) break;
      offset += pageSize;
    }
  } catch {
    // non-fatal overlay read
  }
  return map;
}

export async function lookupNominalRollEntry(
  client: SupabaseClient | null,
  cisfNo: string
): Promise<NominalRollEntry | null> {
  if (!client) return null;
  const cleanCisf = normalizeCisfNineDigitsStrict(cisfNo);
  if (!cleanCisf) return null;

  const { data, error } = await client
    .from('nominal_roll')
    .select('cisf_no, rank, full_name, coy, is_new_arrival, updated_at')
    .eq('cisf_no', cleanCisf)
    .maybeSingle();

  if (!error) {
    if (!data) {
      const overlay = await loadCoyOverlayMap(client, [cleanCisf]);
      const ov = overlay.get(cleanCisf);
      if (ov && ov.isNewArrival && ov.rank && ov.fullName) {
        return {
          cisfNo: cleanCisf,
          rank: ov.rank,
          fullName: ov.fullName,
          coy: ov.coy,
          isNewArrival: true,
          updatedAt: ov.updatedAt,
        };
      }
      return null;
    }
    const row = data as Record<string, unknown>;
    return {
      cisfNo: String(row.cisf_no || cleanCisf),
      rank: String(row.rank || ''),
      fullName: String(row.full_name || ''),
      coy: normalizeCoyLabel(row.coy) || String(row.coy || ''),
      isNewArrival: Boolean(row.is_new_arrival),
      updatedAt: row.updated_at ? String(row.updated_at) : undefined,
    };
  }

  // Fallback if coy / is_new_arrival columns haven't been migrated yet
  if (isSchemaFallbackError(error)) {
    const { data: legacyData, error: legacyErr } = await client
      .from('nominal_roll')
      .select('cisf_no, rank, full_name, updated_at')
      .eq('cisf_no', cleanCisf)
      .maybeSingle();

    if (!legacyErr) {
      const overlay = await loadCoyOverlayMap(client, [cleanCisf]);
      const ov = overlay.get(cleanCisf);
      if (legacyData) {
        const row = legacyData as Record<string, unknown>;
        return {
          cisfNo: String(row.cisf_no || cleanCisf),
          rank: String(row.rank || ''),
          fullName: String(row.full_name || ''),
          coy: ov?.coy || '',
          isNewArrival: Boolean(ov?.isNewArrival),
          updatedAt: row.updated_at ? String(row.updated_at) : undefined,
        };
      }
      if (ov && ov.isNewArrival && ov.rank && ov.fullName) {
        return {
          cisfNo: cleanCisf,
          rank: ov.rank,
          fullName: ov.fullName,
          coy: ov.coy,
          isNewArrival: true,
          updatedAt: ov.updatedAt,
        };
      }
      return null;
    }
    if (!isSchemaFallbackError(legacyErr)) {
      throw legacyErr;
    }
  } else {
    throw error;
  }

  const { data: workRow, error: workErr } = await client
    .from('user_work')
    .select('content, updated_at')
    .eq('id', `${NOMINAL_ROLL_WORK_PREFIX}${cleanCisf}`)
    .maybeSingle();

  if (workErr) throw workErr;
  const overlay = await loadCoyOverlayMap(client, [cleanCisf]);
  const ov = overlay.get(cleanCisf);

  if (!workRow || !workRow.content || typeof workRow.content !== 'object') {
    if (ov && ov.isNewArrival && ov.rank && ov.fullName) {
      return {
        cisfNo: cleanCisf,
        rank: ov.rank,
        fullName: ov.fullName,
        coy: ov.coy,
        isNewArrival: true,
        updatedAt: ov.updatedAt,
      };
    }
    return null;
  }

  const c = workRow.content as Record<string, unknown>;
  return {
    cisfNo: String(c.cisfNo || cleanCisf),
    rank: String(c.rank || ''),
    fullName: String(c.fullName || ''),
    coy: normalizeCoyLabel(c.coy) || ov?.coy || '',
    isNewArrival: Boolean(c.isNewArrival ?? ov?.isNewArrival),
    updatedAt: workRow.updated_at ? String(workRow.updated_at) : undefined,
  };
}

export async function loadCoyNominalRollPersonnel(
  client: SupabaseClient | null,
  coy: CoyName
): Promise<NominalRollEntry[]> {
  if (!client || !coy) return [];
  const canonicalTarget = normalizeCoyLabel(coy);
  if (!canonicalTarget) return [];

  const resultMap = new Map<string, NominalRollEntry>();
  let hasCoyColumn = true;

  // Paginate public.nominal_roll safely (select non-sensitive columns only — never account_hash or masked_account)
  let offset = 0;
  const pageSize = 1000;
  while (true) {
    const { data, error } = await client
      .from('nominal_roll')
      .select('cisf_no, rank, full_name, coy, is_new_arrival, updated_at')
      .eq('coy', canonicalTarget)
      .order('cisf_no', { ascending: true })
      .range(offset, offset + pageSize - 1);

    if (error) {
      if (isSchemaFallbackError(error)) {
        hasCoyColumn = false;
        break;
      }
      throw error;
    }

    const batch = (data || []) as Array<Record<string, unknown>>;
    for (const row of batch) {
      const cleanCisf = normalizeCisfNineDigitsStrict(row.cisf_no);
      if (!cleanCisf) continue;
      resultMap.set(cleanCisf, {
        cisfNo: cleanCisf,
        rank: String(row.rank || '-'),
        fullName: String(row.full_name || ''),
        coy: canonicalTarget,
        isNewArrival: Boolean(row.is_new_arrival),
        updatedAt: row.updated_at ? String(row.updated_at) : undefined,
      });
    }
    if (batch.length < pageSize) break;
    offset += pageSize;
  }

  // Merge any overlay Coy mappings (for pre-migration DBs or fallback mode)
  const overlayMap = await loadCoyOverlayMap(client);
  const matchingOverlayCisfs: string[] = [];
  for (const [cisf, ov] of overlayMap.entries()) {
    if (ov.coy === canonicalTarget && !resultMap.has(cisf)) {
      matchingOverlayCisfs.push(cisf);
    }
  }

  if (matchingOverlayCisfs.length > 0) {
    // Hydrate from nominal_roll (if coy col was missing) or user_work
    if (!hasCoyColumn) {
      for (let i = 0; i < matchingOverlayCisfs.length; i += 300) {
        const chunk = matchingOverlayCisfs.slice(i, i + 300);
        const { data: baseRows } = await client
          .from('nominal_roll')
          .select('cisf_no, rank, full_name, updated_at')
          .in('cisf_no', chunk);
        for (const r of (baseRows || []) as Array<Record<string, unknown>>) {
          const cleanCisf = normalizeCisfNineDigitsStrict(r.cisf_no);
          if (!cleanCisf) continue;
          const ov = overlayMap.get(cleanCisf);
          resultMap.set(cleanCisf, {
            cisfNo: cleanCisf,
            rank: String(r.rank || '-'),
            fullName: String(r.full_name || ''),
            coy: canonicalTarget,
            isNewArrival: Boolean(ov?.isNewArrival),
            updatedAt: r.updated_at ? String(r.updated_at) : ov?.updatedAt,
          });
        }
      }
    }

    const stillMissing = matchingOverlayCisfs.filter((c) => !resultMap.has(c));
    if (stillMissing.length > 0) {
      for (let i = 0; i < stillMissing.length; i += 300) {
        const chunk = stillMissing.slice(i, i + 300);
        const { data: workRows } = await client
          .from('user_work')
          .select('id, content, updated_at')
          .in(
            'id',
            chunk.map((c) => `${NOMINAL_ROLL_WORK_PREFIX}${c}`)
          );
        for (const w of (workRows || []) as Array<{ id?: string; content?: Record<string, unknown>; updated_at?: string }>) {
          const cleanCisf = normalizeCisfNineDigitsStrict(String(w.id || '').slice(NOMINAL_ROLL_WORK_PREFIX.length));
          if (!cleanCisf || !w.content) continue;
          const ov = overlayMap.get(cleanCisf);
          resultMap.set(cleanCisf, {
            cisfNo: cleanCisf,
            rank: String(w.content.rank || '-'),
            fullName: String(w.content.fullName || ''),
            coy: canonicalTarget,
            isNewArrival: Boolean(w.content.isNewArrival ?? ov?.isNewArrival),
            updatedAt: w.updated_at ? String(w.updated_at) : ov?.updatedAt,
          });
        }
      }
    }

    for (const cisf of matchingOverlayCisfs) {
      if (!resultMap.has(cisf)) {
        const ov = overlayMap.get(cisf);
        if (ov && ov.rank && ov.fullName) {
          resultMap.set(cisf, {
            cisfNo: cisf,
            rank: ov.rank,
            fullName: ov.fullName,
            coy: canonicalTarget,
            isNewArrival: Boolean(ov.isNewArrival),
            updatedAt: ov.updatedAt,
          });
        }
      }
    }
  }

  // Also check __nominal_roll__::* if nominal_roll table doesn't exist at all
  if (!hasCoyColumn) {
    const { data: fallbackWork } = await client
      .from('user_work')
      .select('id, content, updated_at')
      .like('id', `${NOMINAL_ROLL_WORK_PREFIX}%`);
    for (const w of (fallbackWork || []) as Array<{ id?: string; content?: Record<string, unknown>; updated_at?: string }>) {
      if (!w.content || typeof w.content !== 'object') continue;
      const rowCoy = normalizeCoyLabel(w.content.coy);
      if (rowCoy !== canonicalTarget) continue;
      const cleanCisf = normalizeCisfNineDigitsStrict(w.content.cisfNo || String(w.id || '').slice(NOMINAL_ROLL_WORK_PREFIX.length));
      if (!cleanCisf || resultMap.has(cleanCisf)) continue;
      resultMap.set(cleanCisf, {
        cisfNo: cleanCisf,
        rank: String(w.content.rank || '-'),
        fullName: String(w.content.fullName || ''),
        coy: canonicalTarget,
        isNewArrival: Boolean(w.content.isNewArrival),
        updatedAt: w.updated_at ? String(w.updated_at) : undefined,
      });
    }
  }

  return Array.from(resultMap.values()).sort((a, b) => a.cisfNo.localeCompare(b.cisfNo));
}

export function resolveUnitPersonnelCoyLabel(rawCoy: unknown): string {
  const canonical = normalizeCoyLabel(rawCoy);
  if (canonical) return canonical;
  const trimmed = String(rawCoy || '').replace(/\s+/g, ' ').trim();
  if (!trimmed || trimmed.toLowerCase() === 'unassigned') return 'Unassigned';
  return trimmed;
}

export async function loadAllUnitNominalRollPersonnel(
  client: SupabaseClient | null
): Promise<NominalRollEntry[]> {
  if (!client) return [];

  const resultMap = new Map<string, NominalRollEntry>();
  let hasCoyColumn = true;
  let hasPrimaryTable = true;
  const pageSize = 1000;

  // Paginate public.nominal_roll safely (select non-sensitive columns only — never account_hash or masked_account)
  let offset = 0;
  while (true) {
    const { data, error } = await client
      .from('nominal_roll')
      .select('cisf_no, rank, full_name, coy, is_new_arrival, updated_at')
      .order('cisf_no', { ascending: true })
      .range(offset, offset + pageSize - 1);

    if (error) {
      if (isSchemaFallbackError(error)) {
        hasCoyColumn = false;
        break;
      }
      throw error;
    }

    const batch = (data || []) as Array<Record<string, unknown>>;
    for (const row of batch) {
      const cleanCisf = normalizeCisfNineDigitsStrict(row.cisf_no);
      if (!cleanCisf) continue;
      const rawCoyStr = String(row.coy || '').trim();
      const canonicalCoy = normalizeCoyLabel(rawCoyStr);
      const resolvedCoy =
        canonicalCoy || (rawCoyStr && rawCoyStr.toLowerCase() !== 'unassigned' ? rawCoyStr : '');
      resultMap.set(cleanCisf, {
        cisfNo: cleanCisf,
        rank: String(row.rank || '-'),
        fullName: String(row.full_name || ''),
        coy: resolvedCoy,
        isNewArrival: Boolean(row.is_new_arrival),
        updatedAt: row.updated_at ? String(row.updated_at) : undefined,
      });
    }
    if (batch.length < pageSize) break;
    offset += pageSize;
  }

  // Fallback for legacy 3-column nominal_roll (coy / is_new_arrival columns not migrated yet)
  if (!hasCoyColumn) {
    let legacyOffset = 0;
    while (true) {
      const { data: legacyRows, error: legacyErr } = await client
        .from('nominal_roll')
        .select('cisf_no, rank, full_name, updated_at')
        .order('cisf_no', { ascending: true })
        .range(legacyOffset, legacyOffset + pageSize - 1);

      if (legacyErr) {
        if (isSchemaFallbackError(legacyErr)) {
          hasPrimaryTable = false;
          break;
        }
        throw legacyErr;
      }

      const batch = (legacyRows || []) as Array<Record<string, unknown>>;
      for (const row of batch) {
        const cleanCisf = normalizeCisfNineDigitsStrict(row.cisf_no);
        if (!cleanCisf) continue;
        resultMap.set(cleanCisf, {
          cisfNo: cleanCisf,
          rank: String(row.rank || '-'),
          fullName: String(row.full_name || ''),
          coy: '',
          isNewArrival: false,
          updatedAt: row.updated_at ? String(row.updated_at) : undefined,
        });
      }
      if (batch.length < pageSize) break;
      legacyOffset += pageSize;
    }
  }

  // Fallback __nominal_roll__::* store if nominal_roll table doesn't exist
  if (!hasPrimaryTable) {
    let workOffset = 0;
    while (true) {
      const { data: fallbackWork, error: workErr } = await client
        .from('user_work')
        .select('id, content, updated_at')
        .like('id', `${NOMINAL_ROLL_WORK_PREFIX}%`)
        .order('id', { ascending: true })
        .range(workOffset, workOffset + pageSize - 1);

      if (workErr) throw workErr;
      const batch = (fallbackWork || []) as Array<{
        id?: string;
        content?: Record<string, unknown>;
        updated_at?: string;
      }>;
      for (const w of batch) {
        if (!w.content || typeof w.content !== 'object') continue;
        const cleanCisf = normalizeCisfNineDigitsStrict(
          w.content.cisfNo || String(w.id || '').slice(NOMINAL_ROLL_WORK_PREFIX.length)
        );
        if (!cleanCisf || resultMap.has(cleanCisf)) continue;
        const rawCoyStr = String(w.content.coy || '').trim();
        const canonicalCoy = normalizeCoyLabel(rawCoyStr);
        const resolvedCoy =
          canonicalCoy || (rawCoyStr && rawCoyStr.toLowerCase() !== 'unassigned' ? rawCoyStr : '');
        resultMap.set(cleanCisf, {
          cisfNo: cleanCisf,
          rank: String(w.content.rank || '-'),
          fullName: String(w.content.fullName || ''),
          coy: resolvedCoy,
          isNewArrival: Boolean(w.content.isNewArrival),
          updatedAt: w.updated_at ? String(w.updated_at) : undefined,
        });
      }
      if (batch.length < pageSize) break;
      workOffset += pageSize;
    }
  }

  // Merge Coy overlay map & New Arrivals without duplicating personnel or losing latest Coy transfer
  const overlayMap = await loadCoyOverlayMap(client);
  for (const [rawCisf, ov] of overlayMap.entries()) {
    const cleanCisf = normalizeCisfNineDigitsStrict(rawCisf);
    if (!cleanCisf) continue;
    const existing = resultMap.get(cleanCisf);
    if (!existing) {
      if (ov.rank && ov.fullName) {
        resultMap.set(cleanCisf, {
          cisfNo: cleanCisf,
          rank: ov.rank,
          fullName: ov.fullName,
          coy: ov.coy || 'Unassigned',
          isNewArrival: Boolean(ov.isNewArrival),
          updatedAt: ov.updatedAt,
        });
      }
      continue;
    }

    const existingMs = Date.parse(String(existing.updatedAt || '')) || 0;
    const ovMs = Date.parse(String(ov.updatedAt || '')) || 0;
    if (ov.coy && (!hasCoyColumn || !existing.coy || ovMs > existingMs)) {
      existing.coy = ov.coy;
      existing.isNewArrival = Boolean(existing.isNewArrival || ov.isNewArrival);
      if (ovMs > existingMs) {
        existing.updatedAt = ov.updatedAt;
      }
    }
  }

  const normalized: NominalRollEntry[] = [];
  for (const entry of resultMap.values()) {
    normalized.push({
      ...entry,
      coy: resolveUnitPersonnelCoyLabel(entry.coy),
    });
  }

  return normalized.sort((a, b) => a.cisfNo.localeCompare(b.cisfNo));
}

async function getExistingCisfSet(
  client: SupabaseClient,
  cisfList: string[]
): Promise<{ existing: Set<string>; useWorkFallback: boolean }> {
  const existing = new Set<string>();
  const chunkSize = 300;
  let useWorkFallback = false;

  for (let i = 0; i < cisfList.length; i += chunkSize) {
    const chunk = cisfList.slice(i, i + chunkSize);
    if (!useWorkFallback) {
      const { data, error } = await client
        .from('nominal_roll')
        .select('cisf_no')
        .in('cisf_no', chunk);
      if (!error) {
        for (const r of data || []) {
          const val = String((r as { cisf_no?: unknown }).cisf_no || '').trim();
          if (val) existing.add(val);
        }
        continue;
      }
      if (!isSchemaFallbackError(error)) throw error;
      useWorkFallback = true;
    }

    const workIds = chunk.map((c) => `${NOMINAL_ROLL_WORK_PREFIX}${c}`);
    const { data: workRows, error: workErr } = await client
      .from('user_work')
      .select('id')
      .in('id', workIds);
    if (workErr) throw workErr;
    for (const w of workRows || []) {
      const id = String((w as { id?: unknown }).id || '');
      if (id.startsWith(NOMINAL_ROLL_WORK_PREFIX)) {
        existing.add(id.slice(NOMINAL_ROLL_WORK_PREFIX.length));
      }
    }
  }

  return { existing, useWorkFallback };
}

async function getNominalRollStats(
  client: SupabaseClient
): Promise<{ totalRecords: number; lastUpdated: string | null }> {
  const { count, error } = await client
    .from('nominal_roll')
    .select('cisf_no', { count: 'exact', head: true });

  if (!error) {
    const { data: latestRow } = await client
      .from('nominal_roll')
      .select('updated_at')
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    return {
      totalRecords: count || 0,
      lastUpdated: latestRow?.updated_at ? String(latestRow.updated_at) : null,
    };
  }

  if (!isSchemaFallbackError(error)) throw error;

  const { count: workCount, error: workCountErr } = await client
    .from('user_work')
    .select('id', { count: 'exact', head: true })
    .like('id', `${NOMINAL_ROLL_WORK_PREFIX}%`);
  if (workCountErr) throw workCountErr;

  const { data: latestWork } = await client
    .from('user_work')
    .select('updated_at')
    .like('id', `${NOMINAL_ROLL_WORK_PREFIX}%`)
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  return {
    totalRecords: workCount || 0,
    lastUpdated: latestWork?.updated_at ? String(latestWork.updated_at) : null,
  };
}

interface AuthedReqLike extends Request {
  sbAuth?: {
    uid: string;
    profile: {
      username: string;
      role: 'admin' | 'user' | 'writer';
      status: string;
    };
    client: SupabaseClient;
  };
}

export function attachNominalRollServer(
  app: Express,
  deps: {
    getSupabaseEnv: () => { url: string; serviceRoleKey: string };
    createAdminClient: (url: string, serviceRoleKey: string) => SupabaseClient | null;
    requireSupabaseAuth: (req: Request, res: Response, next: NextFunction) => Promise<void> | void;
    requireUnitStaffRole: (req: Request, res: Response, next: NextFunction) => void;
  }
) {
  const { getSupabaseEnv, createAdminClient, requireSupabaseAuth, requireUnitStaffRole } = deps;

  // Per-user lookup rate limiting to prevent scraping / enumeration
  const lookupMinuteWindow = new Map<string, { count: number; resetAt: number }>();
  const lookupQuarterHourWindow = new Map<string, { count: number; resetAt: number }>();

  const checkLookupRateLimit = (key: string): number => {
    const now = Date.now();
    if (lookupMinuteWindow.size > 3000) {
      for (const [k, v] of lookupMinuteWindow.entries()) {
        if (v.resetAt <= now) lookupMinuteWindow.delete(k);
      }
    }
    if (lookupQuarterHourWindow.size > 3000) {
      for (const [k, v] of lookupQuarterHourWindow.entries()) {
        if (v.resetAt <= now) lookupQuarterHourWindow.delete(k);
      }
    }

    const mEntry = lookupMinuteWindow.get(key);
    if (mEntry && mEntry.resetAt > now) {
      if (mEntry.count >= 30) {
        return Math.max(1, Math.ceil((mEntry.resetAt - now) / 1000));
      }
      mEntry.count += 1;
    } else {
      lookupMinuteWindow.set(key, { count: 1, resetAt: now + 60 * 1000 });
    }

    const qEntry = lookupQuarterHourWindow.get(key);
    if (qEntry && qEntry.resetAt > now) {
      if (qEntry.count >= 200) {
        return Math.max(1, Math.ceil((qEntry.resetAt - now) / 1000));
      }
      qEntry.count += 1;
    } else {
      lookupQuarterHourWindow.set(key, { count: 1, resetAt: now + 15 * 60 * 1000 });
    }

    return 0;
  };

  app.get(
    '/api/nominal-roll/stats',
    requireSupabaseAuth,
    requireUnitStaffRole,
    async (req: AuthedReqLike, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      const auth = req.sbAuth!;
      const { url, serviceRoleKey } = getSupabaseEnv();
      const db = createAdminClient(url, serviceRoleKey) || auth.client;
      try {
        const stats = await getNominalRollStats(db);
        res.json({ ok: true, ...stats });
      } catch (err) {
        console.error('Nominal roll stats error:', err);
        res.status(500).json({ error: 'Unable to load Nominal Roll statistics.' });
      }
    }
  );

  app.post(
    '/api/nominal-roll/preview',
    requireSupabaseAuth,
    requireUnitStaffRole,
    async (req: AuthedReqLike, res: Response) => {
      const auth = req.sbAuth!;
      const body = req.body as { fileName?: string; fileBase64?: string };
      const fileName = String(body?.fileName || '').trim();
      const rawB64 = String(body?.fileBase64 || '').trim();

      if (!fileName || !rawB64) {
        res.status(400).json({ error: 'Excel fileName and fileBase64 are required.' });
        return;
      }

      let fileBuf: Buffer | null = null;
      try {
        fileBuf = Buffer.from(rawB64, 'base64');
        const { url, serviceRoleKey } = getSupabaseEnv();
        const parsed = parseNominalRollExcelBuffer(fileName, fileBuf, serviceRoleKey);
        const db = createAdminClient(url, serviceRoleKey) || auth.client;

        const { existing } = await getExistingCisfSet(
          db,
          parsed.validRows.map((r) => r.cisfNo)
        );

        let willInsertCount = 0;
        let willUpdateCount = 0;
        const previewRows: NominalRollPreviewRow[] = [];

        for (const r of parsed.validRows) {
          const isUpdate = existing.has(r.cisfNo);
          if (isUpdate) willUpdateCount += 1;
          else willInsertCount += 1;
          if (previewRows.length < 200) {
            previewRows.push({
              sourceRow: r.sourceRow,
              cisfNo: r.cisfNo,
              rank: r.rank,
              fullName: r.fullName,
              maskedAccount: r.maskedAccount || '',
              hasAccountNo: r.hasAccountNo,
              action: isUpdate ? 'Update' : 'Insert',
            });
          }
        }

        res.json({
          ok: true,
          fileName,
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
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Unable to parse Nominal Roll Excel file.';
        res.status(400).json({ error: msg });
      } finally {
        // Strictly discard in-memory Excel file payload immediately after processing
        if (fileBuf) fileBuf.fill(0);
        if (req.body && typeof req.body === 'object') {
          (req.body as { fileBase64?: string }).fileBase64 = '';
        }
      }
    }
  );

  app.post(
    '/api/nominal-roll/import',
    requireSupabaseAuth,
    requireUnitStaffRole,
    async (req: AuthedReqLike, res: Response) => {
      const auth = req.sbAuth!;
      const body = req.body as { fileName?: string; fileBase64?: string };
      const fileName = String(body?.fileName || '').trim();
      const rawB64 = String(body?.fileBase64 || '').trim();

      if (!fileName || !rawB64) {
        res.status(400).json({ error: 'Excel fileName and fileBase64 are required.' });
        return;
      }

      let fileBuf: Buffer | null = null;
      try {
        fileBuf = Buffer.from(rawB64, 'base64');
        const { url, serviceRoleKey } = getSupabaseEnv();
        const parsed = parseNominalRollExcelBuffer(fileName, fileBuf, serviceRoleKey);
        if (parsed.conflictingDuplicateCount > 0) {
          res.status(400).json({
            error: `${parsed.conflictingDuplicateCount} conflicting duplicate CISF No. row(s) detected in the Excel file with differing details. Resolve conflicts before importing.`,
          });
          return;
        }
        if (parsed.validRows.length === 0) {
          res.status(400).json({
            error: 'No valid personnel rows found to import. Please correct the rejected rows and try again.',
          });
          return;
        }

        const db = createAdminClient(url, serviceRoleKey) || auth.client;

        const { existing, useWorkFallback } = await getExistingCisfSet(
          db,
          parsed.validRows.map((r) => r.cisfNo)
        );

        let insertedCount = 0;
        let updatedCount = 0;
        let accountUpdatedCount = 0;
        let reconciledNewArrivalsCount = 0;
        for (const r of parsed.validRows) {
          if (existing.has(r.cisfNo)) updatedCount += 1;
          else insertedCount += 1;
          if (r.accountHash) accountUpdatedCount += 1;
        }

        const nowIso = new Date().toISOString();
        const chunkSize = 300;
        let rpcSucceeded = false;

        // Primary atomic path: Postgres advisory-locked RPC (preserves Coy & Account Hash, reconciles New Arrivals)
        if (!useWorkFallback) {
          let rpcUnavailable = false;
          for (let i = 0; i < parsed.validRows.length; i += chunkSize) {
            const chunk = parsed.validRows.slice(i, i + chunkSize);
            const rpcPayload = chunk.map((r) => ({
              cisf_no: r.cisfNo,
              rank: r.rank,
              full_name: r.fullName,
              account_hash: r.accountHash || '',
              account_last4_hash: r.accountLast4Hash || '',
              masked_account: r.maskedAccount || '',
            }));
            const { data: rpcRes, error: rpcErr } = await db.rpc(
              'upsert_master_nominal_roll_batch',
              {
                p_rows: rpcPayload,
                p_updated_by: auth.profile.username,
              }
            );
            if (rpcErr) {
              const code = String((rpcErr as { code?: unknown }).code || '').toUpperCase();
              const msg = String((rpcErr as { message?: unknown }).message || '').toLowerCase();
              if (
                code === '42883' ||
                code === 'PGRST202' ||
                msg.includes('upsert_master_nominal_roll_batch') ||
                isSchemaFallbackError(rpcErr)
              ) {
                rpcUnavailable = true;
                break;
              }
              throw rpcErr;
            }
            if (rpcRes && typeof rpcRes === 'object') {
              const rec = rpcRes as Record<string, unknown>;
              reconciledNewArrivalsCount += Number(rec.reconciled_new_arrivals) || 0;
            }
          }
          if (!rpcUnavailable) {
            rpcSucceeded = true;
          }
        }

        let fallbackMode = useWorkFallback;
        let legacyThreeColOnly = false;

        if (!rpcSucceeded) {
          for (let i = 0; i < parsed.validRows.length; i += chunkSize) {
            const chunk = parsed.validRows.slice(i, i + chunkSize);
            if (!fallbackMode) {
              if (!legacyThreeColOnly) {
                const withAcct = chunk.filter((r) => Boolean(r.accountHash));
                const withoutAcct = chunk.filter((r) => !r.accountHash);
                let schemaFallbackTriggered = false;

                if (withAcct.length > 0) {
                  const payloadWithAcct = withAcct.map((r) => ({
                    cisf_no: r.cisfNo,
                    rank: r.rank,
                    full_name: r.fullName,
                    account_hash: r.accountHash,
                    account_last4_hash: r.accountLast4Hash,
                    masked_account: r.maskedAccount,
                    updated_by: auth.profile.username,
                    updated_at: nowIso,
                  }));
                  let { error: upsErr } = await db
                    .from('nominal_roll')
                    .upsert(payloadWithAcct, { onConflict: 'cisf_no' });
                  if (upsErr && isSchemaFallbackError(upsErr)) {
                    const retryPayload = withAcct.map((r) => ({
                      cisf_no: r.cisfNo,
                      rank: r.rank,
                      full_name: r.fullName,
                      account_hash: r.accountHash,
                      masked_account: r.maskedAccount,
                      updated_by: auth.profile.username,
                      updated_at: nowIso,
                    }));
                    const retryRes = await db
                      .from('nominal_roll')
                      .upsert(retryPayload, { onConflict: 'cisf_no' });
                    upsErr = retryRes.error;
                  }
                  if (upsErr) {
                    if (isSchemaFallbackError(upsErr)) {
                      schemaFallbackTriggered = true;
                    } else {
                      throw upsErr;
                    }
                  }
                }

                if (!schemaFallbackTriggered && withoutAcct.length > 0) {
                  const payloadNoAcct = withoutAcct.map((r) => ({
                    cisf_no: r.cisfNo,
                    rank: r.rank,
                    full_name: r.fullName,
                    updated_by: auth.profile.username,
                    updated_at: nowIso,
                  }));
                  const { error: upsErr } = await db
                    .from('nominal_roll')
                    .upsert(payloadNoAcct, { onConflict: 'cisf_no' });
                  if (upsErr) {
                    if (isSchemaFallbackError(upsErr)) {
                      schemaFallbackTriggered = true;
                    } else {
                      throw upsErr;
                    }
                  }
                }

                if (!schemaFallbackTriggered) continue;

                const legacyPayload = chunk.map((r) => ({
                  cisf_no: r.cisfNo,
                  rank: r.rank,
                  full_name: r.fullName,
                  updated_by: auth.profile.username,
                  updated_at: nowIso,
                }));
                const { error: legacyErr } = await db
                  .from('nominal_roll')
                  .upsert(legacyPayload, { onConflict: 'cisf_no' });
                if (!legacyErr) {
                  legacyThreeColOnly = true;
                  continue;
                }
                if (!isSchemaFallbackError(legacyErr)) throw legacyErr;
                fallbackMode = true;
              } else {
                const legacyPayload = chunk.map((r) => ({
                  cisf_no: r.cisfNo,
                  rank: r.rank,
                  full_name: r.fullName,
                  updated_by: auth.profile.username,
                  updated_at: nowIso,
                }));
                const { error: legacyErr } = await db
                  .from('nominal_roll')
                  .upsert(legacyPayload, { onConflict: 'cisf_no' });
                if (!legacyErr) continue;
                if (!isSchemaFallbackError(legacyErr)) throw legacyErr;
                fallbackMode = true;
              }
            }

            // Preserve existing accountHash, accountLast4Hash, maskedAccount, and Coy mapping in fallback user_work store
            const existingFallbackMeta = new Map<
              string,
              {
                accountHash: string;
                accountLast4Hash: string;
                maskedAccount: string;
                coy: string;
                isNewArrival: boolean;
              }
            >();
            const chunkWorkIds = chunk.map((r) => `${NOMINAL_ROLL_WORK_PREFIX}${r.cisfNo}`);
            const { data: existingWorkRows } = await db
              .from('user_work')
              .select('id, content')
              .in('id', chunkWorkIds);
            for (const ew of (existingWorkRows || []) as Array<{
              id?: string;
              content?: Record<string, unknown>;
            }>) {
              if (ew.id && ew.content && typeof ew.content === 'object') {
                existingFallbackMeta.set(ew.id, {
                  accountHash: String(ew.content.accountHash || '').trim(),
                  accountLast4Hash: String(ew.content.accountLast4Hash || '').trim(),
                  maskedAccount: String(ew.content.maskedAccount || '').trim(),
                  coy: normalizeCoyLabel(ew.content.coy) || '',
                  isNewArrival: Boolean(ew.content.isNewArrival),
                });
              }
            }
            const coyOverlay = await loadCoyOverlayMap(
              db,
              chunk.map((r) => r.cisfNo)
            );

            const workPayload = chunk.map((r) => {
              const workId = `${NOMINAL_ROLL_WORK_PREFIX}${r.cisfNo}`;
              const preserved = existingFallbackMeta.get(workId);
              const ov = coyOverlay.get(r.cisfNo);
              if (preserved?.isNewArrival || ov?.isNewArrival) {
                reconciledNewArrivalsCount += 1;
              }
              const finalHash = r.accountHash || preserved?.accountHash || '';
              const finalLast4Hash = r.accountHash
                ? r.accountLast4Hash
                : preserved?.accountLast4Hash || '';
              const finalMasked = r.accountHash
                ? r.maskedAccount
                : preserved?.maskedAccount || '';
              const finalCoy = preserved?.coy || ov?.coy || '';
              return {
                id: workId,
                user_id: auth.uid,
                title: `${r.cisfNo} · ${r.rank} ${r.fullName}`,
                content: {
                  cisfNo: r.cisfNo,
                  rank: r.rank,
                  fullName: r.fullName,
                  ...(finalCoy ? { coy: finalCoy } : {}),
                  isNewArrival: false,
                  ...(finalHash
                    ? {
                        accountHash: finalHash,
                        ...(finalLast4Hash ? { accountLast4Hash: finalLast4Hash } : {}),
                        maskedAccount: finalMasked,
                      }
                    : {}),
                  updatedBy: auth.profile.username,
                },
                updated_at: nowIso,
              };
            });
            const { error: workErr } = await db
              .from('user_work')
              .upsert(workPayload, { onConflict: 'id' });
            if (workErr) throw workErr;
          }
        }

        // Reconcile any New Arrival flags in overlay map cleanly while preserving Coy
        try {
          const allCisfs = parsed.validRows.map((r) => r.cisfNo);
          const overlayMap = await loadCoyOverlayMap(db, allCisfs);
          const reconcileRows: Array<{
            id: string;
            user_id: string;
            title: string;
            content: Record<string, unknown>;
            updated_at: string;
          }> = [];
          for (const r of parsed.validRows) {
            const ov = overlayMap.get(r.cisfNo);
            if (ov && ov.isNewArrival) {
              reconcileRows.push({
                id: `${COY_MAP_WORK_PREFIX}${r.cisfNo}`,
                user_id: auth.uid,
                title: `${r.cisfNo} · ${ov.coy || 'Matched'}`,
                content: {
                  cisfNo: r.cisfNo,
                  coy: ov.coy || '',
                  isNewArrival: false,
                  reconciledAt: nowIso,
                  reconciledBy: auth.profile.username,
                },
                updated_at: nowIso,
              });
            }
          }
          if (reconcileRows.length > 0) {
            await db.from('user_work').upsert(reconcileRows, { onConflict: 'id' });
          }
        } catch {
          // non-fatal overlay reconciliation
        }

        await db.from('audit_logs').insert({
          user_id: auth.uid,
          username: auth.profile.username,
          action: 'NOMINAL_ROLL_IMPORT',
          details: `Processed Nominal Roll "${fileName}": ${parsed.totalRows} total, ${insertedCount} inserted, ${updatedCount} updated, ${parsed.skippedDuplicateCount} duplicate(s) skipped, ${accountUpdatedCount} account hashes synced, ${parsed.rejectedRows.length} rejected (Excel discarded in memory)`,
          device: 'Web Browser',
        });

        const stats = await getNominalRollStats(db);

        res.json({
          ok: true,
          fileName,
          totalRows: parsed.totalRows,
          insertedCount,
          updatedCount,
          rejectedCount: parsed.rejectedRows.length,
          skippedDuplicateCount: parsed.skippedDuplicateCount,
          conflictingDuplicateCount: parsed.conflictingDuplicateCount,
          reconciledNewArrivalsCount,
          accountUpdatedCount: legacyThreeColOnly ? 0 : accountUpdatedCount,
          rejectedTruncated: parsed.rejectedRows.length > 200,
          rejectedRows: parsed.rejectedRows.slice(0, 200),
          totalRecords: stats.totalRecords,
          lastUpdated: stats.lastUpdated,
          storageSaved: false,
        });
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Unable to import Nominal Roll records.';
        const status =
          msg.includes('Header') ||
          msg.includes('Row 1') ||
          msg.includes('.xlsx') ||
          msg.includes('.xls') ||
          msg.includes('empty') ||
          msg.includes('No valid')
            ? 400
            : 500;
        if (status === 500) {
          console.error('Nominal roll import error:', err);
        }
        res.status(status).json({ error: msg });
      } finally {
        // Strictly discard in-memory Excel file payload immediately after processing
        if (fileBuf) fileBuf.fill(0);
        if (req.body && typeof req.body === 'object') {
          (req.body as { fileBase64?: string }).fileBase64 = '';
        }
      }
    }
  );

  // Authenticated exact-match lookup ONLY (rate-limited; no bulk retrieval)
  app.get(
    '/api/nominal-roll/lookup',
    requireSupabaseAuth,
    async (req: AuthedReqLike, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      const auth = req.sbAuth!;
      const retryAfter = checkLookupRateLimit(auth.uid);
      if (retryAfter > 0) {
        res.setHeader('Retry-After', String(retryAfter));
        res.status(429).json({
          ok: false,
          error: 'Too many Nominal Roll lookups. Please wait a moment before trying again.',
        });
        return;
      }

      const cleanCisf = normalizeCisfNineDigitsStrict(req.query?.cisfNo);
      if (!cleanCisf) {
        res.status(400).json({
          ok: false,
          error: 'Please enter a valid 9-digit CISF No.',
        });
        return;
      }

      const { url, serviceRoleKey } = getSupabaseEnv();
      const reader = createAdminClient(url, serviceRoleKey) || auth.client;
      try {
        const entry = await lookupNominalRollEntry(reader, cleanCisf);
        if (!entry) {
          res.json({
            ok: true,
            found: false,
            cisfNo: cleanCisf,
            message: 'CISF No. not found in Nominal Roll. Please contact Admin/User.',
          });
          return;
        }
        res.json({
          ok: true,
          found: true,
          cisfNo: entry.cisfNo,
          rank: entry.rank,
          fullName: entry.fullName,
          ...(entry.coy ? { coy: entry.coy } : {}),
        });
      } catch (err) {
        console.error('Nominal roll lookup error:', err);
        res.status(500).json({ error: 'Unable to verify CISF No. against Nominal Roll.' });
      }
    }
  );

  // ---------- ADMIN, APPROVED USERS & APPROVED HQRS WRITERS: COY-WISE NOMINAL ROLL UPLOAD ----------
  const requireCoyNominalRollUploadRole = async (
    req: AuthedReqLike,
    res: Response,
    next: NextFunction
  ) => {
    const auth = req.sbAuth;
    const rawCoy = (auth?.profile as { coy?: unknown } | undefined)?.coy;
    const normalizedCoy = normalizeCoyLabel(rawCoy);
    const isAllowed =
      Boolean(auth) &&
      auth!.profile.status === 'active' &&
      (auth!.profile.role === 'admin' ||
        auth!.profile.role === 'user' ||
        (auth!.profile.role === 'writer' && normalizedCoy === 'HQrs-Coy'));

    if (!isAllowed) {
      try {
        const { url, serviceRoleKey } = getSupabaseEnv();
        const db = createAdminClient(url, serviceRoleKey) || auth?.client;
        if (db && auth) {
          await db.from('audit_logs').insert({
            user_id: auth.uid,
            username: auth.profile.username,
            action: 'UNAUTHORIZED_COY_NOMINAL_ACCESS',
            details: `Denied Coy-wise Nominal Roll access to ${auth.profile.username} (role=${auth.profile.role}, status=${auth.profile.status}, coy=${String(rawCoy || '-')}) on ${req.path}`,
            device: 'Web Browser',
          });
        }
      } catch {
        // non-fatal audit log write
      }
      res.status(403).json({
        error:
          'Access denied. Coy-wise Nominal Roll Upload is restricted to Administrators, approved Users, and approved HQrs Writers.',
      });
      return;
    }
    next();
  };

  app.get(
    '/api/coy-nominal-roll/stats',
    requireSupabaseAuth,
    requireCoyNominalRollUploadRole,
    async (req: AuthedReqLike, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      const auth = req.sbAuth!;
      const { url, serviceRoleKey } = getSupabaseEnv();
      const db = createAdminClient(url, serviceRoleKey) || auth.client;
      try {
        const stats = await getNominalRollStats(db);
        res.json({ ok: true, ...stats });
      } catch (err) {
        console.error('Coy nominal roll stats error:', err);
        res.status(500).json({ error: 'Unable to load Nominal Roll statistics.' });
      }
    }
  );

  app.post(
    '/api/coy-nominal-roll/validate',
    requireSupabaseAuth,
    requireCoyNominalRollUploadRole,
    async (req: AuthedReqLike, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      const auth = req.sbAuth!;
      const body = req.body as { fileName?: string; fileBase64?: string };
      const fileName = String(body?.fileName || '').trim();
      const rawB64 = String(body?.fileBase64 || '').trim();

      if (!fileName || !rawB64) {
        res.status(400).json({ error: 'Excel fileName and fileBase64 are required.' });
        return;
      }

      let fileBuf: Buffer | null = null;
      try {
        fileBuf = Buffer.from(rawB64, 'base64');
        const { url, serviceRoleKey } = getSupabaseEnv();
        const db = createAdminClient(url, serviceRoleKey) || auth.client;

        const parsed = parseCoyNominalRollExcelBuffer(fileName, fileBuf);
        const uniqueCisfs = Array.from(
          new Set(
            parsed.rawRows
              .map((r) => normalizeCisfNineDigitsStrict(r.cisfNo))
              .filter((c): c is string => Boolean(c))
          )
        );
        const masterMap = await loadMasterNominalRollByCisfs(db, uniqueCisfs);

        const validation = buildCoyNominalRollValidationResult(
          fileName,
          parsed.rawRows,
          masterMap
        );
        res.json(validation);
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Unable to validate Coy-wise Nominal Roll Excel file.';
        res.status(400).json({ error: msg });
      } finally {
        if (fileBuf) fileBuf.fill(0);
        if (req.body && typeof req.body === 'object') {
          (req.body as { fileBase64?: string }).fileBase64 = '';
        }
      }
    }
  );

  app.get(
    '/api/coy-nominal-roll/revalidate',
    requireSupabaseAuth,
    requireCoyNominalRollUploadRole,
    async (req: AuthedReqLike, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      const auth = req.sbAuth!;
      const retryAfter = checkLookupRateLimit(auth.uid);
      if (retryAfter > 0) {
        res.setHeader('Retry-After', String(retryAfter));
        res.status(429).json({
          ok: false,
          error: 'Too many CISF No. revalidation checks. Please wait a moment before trying again.',
        });
        return;
      }

      const cleanCisf = normalizeCisfNineDigitsStrict(req.query?.cisfNo);
      if (!cleanCisf) {
        res.status(400).json({
          ok: false,
          error: 'Please enter a valid 9-digit CISF No. (retain leading zeros).',
        });
        return;
      }

      const { url, serviceRoleKey } = getSupabaseEnv();
      const db = createAdminClient(url, serviceRoleKey) || auth.client;
      try {
        const entry = await lookupNominalRollEntry(db, cleanCisf);
        if (!entry) {
          res.json({
            ok: true,
            found: false,
            cisfNo: cleanCisf,
            message: 'CISF No. not found in Master Nominal Roll.',
          });
          return;
        }
        // Strictly return Rank, Name & existing Coy only — NEVER account info
        res.json({
          ok: true,
          found: true,
          cisfNo: entry.cisfNo,
          rank: entry.rank,
          fullName: entry.fullName,
          existingCoy: entry.coy || '',
        });
      } catch (err) {
        console.error('Coy nominal roll revalidate error:', err);
        res.status(500).json({ error: 'Unable to revalidate CISF No. against Master Nominal Roll.' });
      }
    }
  );

  app.post(
    '/api/coy-nominal-roll/confirm',
    requireSupabaseAuth,
    requireCoyNominalRollUploadRole,
    async (req: AuthedReqLike, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      const auth = req.sbAuth!;
      const body = req.body as {
        fileName?: string;
        skippedDuplicatesCount?: number;
        rows?: Array<{
          rowId?: string;
          sourceRow?: number;
          slNo?: string;
          originalCisfNo?: string;
          cisfNo?: string;
          uploadedRank?: string;
          uploadedName?: string;
          coy?: string;
          rawCoy?: string;
          resolution?: string;
        }>;
      };

      const fileName = String(body?.fileName || '').trim() || 'Coy_Nominal_Roll.xlsx';
      const submittedRows = Array.isArray(body?.rows) ? body.rows : [];
      if (submittedRows.length === 0) {
        res.status(400).json({ error: 'No validated records submitted for Coy Nominal Roll upload.' });
        return;
      }

      const { url, serviceRoleKey } = getSupabaseEnv();
      const db = createAdminClient(url, serviceRoleKey) || auth.client;

      try {
        const candidateCisfs = Array.from(
          new Set(
            submittedRows
              .filter((r) => r.resolution !== 'remove')
              .map((r) => normalizeCisfNineDigitsStrict(r.cisfNo))
              .filter((c): c is string => Boolean(c))
          )
        );
        const masterMap = await loadMasterNominalRollByCisfs(db, candidateCisfs);

        let removedCount = 0;
        let autoDedupConfirmedCount = Math.max(0, Number(body?.skippedDuplicatesCount) || 0);
        const seenActive = new Map<
          string,
          { rank: string; fullName: string; coy: CoyName; isNewArrival: boolean }
        >();
        const readyRows: Array<{
          cisfNo: string;
          rank: string;
          fullName: string;
          coy: CoyName;
          isNewArrival: boolean;
          existingCoy: string;
          wasCorrected: boolean;
        }> = [];
        const unresolvedErrors: string[] = [];

        for (const row of submittedRows) {
          const resolution = String(row.resolution || '').trim();
          if (resolution === 'remove') {
            removedCount += 1;
            continue;
          }

          const cleanCisf = normalizeCisfNineDigitsStrict(row.cisfNo);
          const cleanRank = String(row.uploadedRank || '').replace(/\s+/g, ' ').trim();
          const cleanName = String(row.uploadedName || '').replace(/\s+/g, ' ').trim();
          const cleanCoy = normalizeCoyLabel(row.coy || row.rawCoy);

          if (!cleanCisf) {
            unresolvedErrors.push(`Row ${row.sourceRow || '?'}: Invalid 9-digit CISF No.`);
            continue;
          }
          if (!cleanCoy) {
            unresolvedErrors.push(`Row ${row.sourceRow || '?'} (${cleanCisf}): Invalid or missing Coy.`);
            continue;
          }

          const masterEntry = masterMap.get(cleanCisf);
          let resolvedRank = cleanRank;
          let resolvedName = cleanName;
          let isNewArrival = false;

          if (masterEntry) {
            // Preserve verified Master Nominal Roll Rank & Name strictly
            resolvedRank = masterEntry.rank;
            resolvedName = masterEntry.fullName;
            isNewArrival = false;
          } else {
            if (resolution !== 'new_arrival') {
              unresolvedErrors.push(
                `Row ${row.sourceRow || '?'} (${cleanCisf}): Unmatched CISF No. must be confirmed as New Arrival, corrected & matched, or removed.`
              );
              continue;
            }
            if (!cleanRank || cleanRank.length > 60) {
              unresolvedErrors.push(`Row ${row.sourceRow || '?'} (${cleanCisf}): Valid Rank is required for New Arrival.`);
              continue;
            }
            if (!cleanName || cleanName.length < 2 || cleanName.length > 120) {
              unresolvedErrors.push(`Row ${row.sourceRow || '?'} (${cleanCisf}): Valid Name is required for New Arrival.`);
              continue;
            }
            isNewArrival = true;
          }

          const prev = seenActive.get(cleanCisf);
          if (prev) {
            if (
              prev.coy === cleanCoy &&
              prev.rank.toLowerCase() === resolvedRank.toLowerCase() &&
              prev.fullName.toLowerCase() === resolvedName.toLowerCase()
            ) {
              autoDedupConfirmedCount += 1;
              continue;
            }
            unresolvedErrors.push(
              `Conflicting duplicate records exist for CISF No. ${cleanCisf}. Resolve or remove duplicate rows before uploading.`
            );
            continue;
          }

          seenActive.set(cleanCisf, {
            rank: resolvedRank,
            fullName: resolvedName,
            coy: cleanCoy,
            isNewArrival,
          });

          const wasCorrected =
            Boolean(row.originalCisfNo) &&
            normalizeCisfNineDigitsStrict(row.originalCisfNo) !== cleanCisf &&
            Boolean(masterEntry);

          readyRows.push({
            cisfNo: cleanCisf,
            rank: resolvedRank,
            fullName: resolvedName,
            coy: cleanCoy,
            isNewArrival,
            existingCoy: masterEntry?.coy || '',
            wasCorrected,
          });
        }

        if (unresolvedErrors.length > 0) {
          res.status(400).json({ error: unresolvedErrors[0] });
          return;
        }

        if (readyRows.length === 0) {
          res.status(400).json({
            error: 'No personnel records remain ready for upload after removals.',
          });
          return;
        }

        const nowIso = new Date().toISOString();
        let matchedUpdatedCount = 0;
        let coyAssignedCount = 0;
        let coyChangedCount = 0;
        let coyUnchangedCount = 0;
        let newArrivalsConfirmedCount = 0;
        let correctedMatchedCount = 0;
        const newArrivalCisfs: string[] = [];

        for (const r of readyRows) {
          if (r.isNewArrival) {
            newArrivalsConfirmedCount += 1;
            newArrivalCisfs.push(`${r.cisfNo} (${r.coy})`);
          } else {
            matchedUpdatedCount += 1;
            if (r.wasCorrected) correctedMatchedCount += 1;
            if (!r.existingCoy) coyAssignedCount += 1;
            else if (r.existingCoy !== r.coy) coyChangedCount += 1;
            else coyUnchangedCount += 1;
          }
        }

        // Persist atomically via RPC first; fallback cleanly if SQL migration hasn't run yet
        const chunkSize = 300;
        let rpcSucceeded = false;
        let rpcUnavailable = false;
        for (let i = 0; i < readyRows.length; i += chunkSize) {
          const chunk = readyRows.slice(i, i + chunkSize);
          const { error: rpcErr } = await db.rpc('upsert_coy_nominal_roll_batch', {
            p_rows: chunk.map((r) => ({
              cisf_no: r.cisfNo,
              rank: r.rank,
              full_name: r.fullName,
              coy: r.coy,
              is_new_arrival: r.isNewArrival,
            })),
            p_updated_by: auth.profile.username,
          });
          if (rpcErr) {
            const code = String((rpcErr as { code?: unknown }).code || '').toUpperCase();
            const msg = String((rpcErr as { message?: unknown }).message || '').toLowerCase();
            if (
              code === '42883' ||
              code === 'PGRST202' ||
              msg.includes('upsert_coy_nominal_roll_batch') ||
              isSchemaFallbackError(rpcErr)
            ) {
              rpcUnavailable = true;
              break;
            }
            throw rpcErr;
          }
        }
        if (!rpcUnavailable) {
          rpcSucceeded = true;
        }

        if (!rpcSucceeded) {
          for (let i = 0; i < readyRows.length; i += chunkSize) {
            const chunk = readyRows.slice(i, i + chunkSize);
            let directColFallback = false;

            const matchedRows = chunk.filter((r) => !r.isNewArrival);
            const newRows = chunk.filter((r) => r.isNewArrival);

            for (const mr of matchedRows) {
              if (mr.existingCoy !== mr.coy) {
                const { error: updErr } = await db
                  .from('nominal_roll')
                  .update({
                    coy: mr.coy,
                    coy_updated_by: auth.profile.username,
                    coy_updated_at: nowIso,
                    updated_at: nowIso,
                  })
                  .eq('cisf_no', mr.cisfNo);
                if (updErr) {
                  if (isSchemaFallbackError(updErr)) {
                    directColFallback = true;
                    break;
                  }
                  throw updErr;
                }
              }
            }

            if (!directColFallback && newRows.length > 0) {
              const newPayload = newRows.map((nr) => ({
                cisf_no: nr.cisfNo,
                rank: nr.rank,
                full_name: nr.fullName,
                coy: nr.coy,
                is_new_arrival: true,
                new_arrival_confirmed_by: auth.profile.username,
                new_arrival_confirmed_at: nowIso,
                coy_updated_by: auth.profile.username,
                coy_updated_at: nowIso,
                updated_by: auth.profile.username,
                updated_at: nowIso,
              }));
              const { error: insErr } = await db
                .from('nominal_roll')
                .upsert(newPayload, { onConflict: 'cisf_no' });
              if (insErr) {
                if (isSchemaFallbackError(insErr)) {
                  directColFallback = true;
                } else {
                  throw insErr;
                }
              }
            }

            if (directColFallback) {
              // Insert New Arrivals into legacy 3-col nominal_roll if table exists, plus store Coy mappings cleanly in user_work overlay
              if (newRows.length > 0) {
                const { error: legErr } = await db.from('nominal_roll').upsert(
                  newRows.map((nr) => ({
                    cisf_no: nr.cisfNo,
                    rank: nr.rank,
                    full_name: nr.fullName,
                    updated_by: auth.profile.username,
                    updated_at: nowIso,
                  })),
                  { onConflict: 'cisf_no' }
                );
                if (legErr && isSchemaFallbackError(legErr)) {
                  await db.from('user_work').upsert(
                    newRows.map((nr) => ({
                      id: `${NOMINAL_ROLL_WORK_PREFIX}${nr.cisfNo}`,
                      user_id: auth.uid,
                      title: `${nr.cisfNo} · ${nr.rank} ${nr.fullName}`,
                      content: {
                        cisfNo: nr.cisfNo,
                        rank: nr.rank,
                        fullName: nr.fullName,
                        coy: nr.coy,
                        isNewArrival: true,
                        updatedBy: auth.profile.username,
                        updatedByRole: auth.profile.role,
                      },
                      updated_at: nowIso,
                    })),
                    { onConflict: 'id' }
                  );
                } else if (legErr) {
                  throw legErr;
                }
              }

              await db.from('user_work').upsert(
                chunk.map((r) => ({
                  id: `${COY_MAP_WORK_PREFIX}${r.cisfNo}`,
                  user_id: auth.uid,
                  title: `${r.cisfNo} · ${r.coy}`,
                  content: {
                    cisfNo: r.cisfNo,
                    rank: r.rank,
                    fullName: r.fullName,
                    coy: r.coy,
                    isNewArrival: r.isNewArrival,
                    coyUpdatedBy: auth.profile.username,
                    coyUpdatedByRole: auth.profile.role,
                    coyUpdatedAt: nowIso,
                  },
                  updated_at: nowIso,
                })),
                { onConflict: 'id' }
              );
            }
          }
        }

        const actorRoleLabel =
          auth.profile.role === 'admin'
            ? 'Administrator'
            : auth.profile.role === 'user'
              ? 'Authorized User'
              : 'HQrs Writer';

        // Write comprehensive audit logs (no approval required)
        await db.from('audit_logs').insert({
          user_id: auth.uid,
          username: auth.profile.username,
          action: 'COY_NOMINAL_ROLL_UPLOAD',
          details: `${actorRoleLabel} ${auth.profile.username} (role=${auth.profile.role}) uploaded Coy Nominal Roll "${fileName}" at ${nowIso}: ${matchedUpdatedCount} matched, ${coyAssignedCount} Coy assigned, ${coyChangedCount} Coy updated, ${newArrivalsConfirmedCount} New Arrival(s), ${correctedMatchedCount} corrected, ${autoDedupConfirmedCount} duplicate(s) skipped, ${removedCount} removed`,
          device: 'Web Browser',
        });

        if (newArrivalsConfirmedCount > 0) {
          await db.from('audit_logs').insert({
            user_id: auth.uid,
            username: auth.profile.username,
            action: 'COY_NEW_ARRIVAL_CONFIRMED',
            details: `${actorRoleLabel} ${auth.profile.username} (role=${auth.profile.role}) confirmed ${newArrivalsConfirmedCount} New Arrival(s) at ${nowIso}: ${newArrivalCisfs.slice(0, 20).join(', ')}${newArrivalCisfs.length > 20 ? ' ...' : ''}`,
            device: 'Web Browser',
          });
        }

        if (coyAssignedCount + coyChangedCount > 0) {
          await db.from('audit_logs').insert({
            user_id: auth.uid,
            username: auth.profile.username,
            action: 'COY_MAPPING_UPDATED',
            details: `${actorRoleLabel} ${auth.profile.username} (role=${auth.profile.role}) updated Coy mappings at ${nowIso} (${coyAssignedCount} assigned, ${coyChangedCount} changed)`,
            device: 'Web Browser',
          });
        }

        const stats = await getNominalRollStats(db);
        res.json({
          ok: true,
          fileName,
          totalRows: readyRows.length + autoDedupConfirmedCount + removedCount,
          matchedUpdatedCount,
          coyAssignedCount,
          coyChangedCount,
          coyUnchangedCount,
          newArrivalsConfirmedCount,
          correctedMatchedCount,
          skippedDuplicatesCount: autoDedupConfirmedCount,
          removedCount,
          totalNominalRollRecords: stats.totalRecords,
          lastUpdated: stats.lastUpdated,
          storageSaved: false,
        });
      } catch (err) {
        console.error('Coy nominal roll confirm error:', err);
        res.status(500).json({ error: 'Unable to save Coy-wise Nominal Roll updates.' });
      }
    }
  );
}

interface ParsedRawCoyRow {
  rowId: string;
  sourceRow: number;
  slNo: string;
  rawCisf: string;
  cisfNo: string;
  rank: string;
  fullName: string;
  rawCoy: string;
  coy: CoyName | null;
  syntaxErrors: string[];
}

export function parseCoyNominalRollExcelBuffer(
  fileName: string,
  buffer: Buffer
): { rawRows: ParsedRawCoyRow[] } {
  validateExcelMagicAndExtension(fileName, buffer);

  const workbook = XLSX.read(buffer, {
    type: 'buffer',
    cellDates: false,
    cellNF: true,
    cellStyles: false,
  });

  if (!workbook.SheetNames || workbook.SheetNames.length === 0) {
    throw new Error('The uploaded Excel workbook has no worksheets.');
  }

  const ws = workbook.Sheets[workbook.SheetNames[0]];
  const ref = ws?.['!ref'];
  if (!ws || !ref) {
    throw new Error('The uploaded Excel worksheet is empty.');
  }

  const range = XLSX.utils.decode_range(ref);
  if (range.e.r < 1) {
    throw new Error('Excel file must contain Row 1 headers and at least one data row.');
  }

  // Validate exact 5-column header structure: SL No. | CISF No. | Rank | Name | Coy
  const hdrA = readNominalCellText(ws, 0, 0).toLowerCase();
  const hdrB = readNominalCellText(ws, 0, 1).toLowerCase();
  const hdrC = readNominalCellText(ws, 0, 2).toLowerCase();
  const hdrD = readNominalCellText(ws, 0, 3).toLowerCase();
  const hdrE = readNominalCellText(ws, 0, 4).toLowerCase();
  const hdrF = readNominalCellText(ws, 0, 5).toLowerCase();

  const validHdrA =
    hdrA.includes('sl') || hdrA.includes('sr') || hdrA.includes('s.no') || hdrA.includes('serial');
  const validHdrB = hdrB.includes('cisf');
  const validHdrC = hdrC.includes('rank');
  const validHdrD = hdrD.includes('name');
  const validHdrE = hdrE.includes('coy') || hdrE.includes('company');

  if (!validHdrA || !validHdrB || !validHdrC || !validHdrD || !validHdrE) {
    throw new Error(
      'Invalid Row 1 headers. Required exact column order: Col A "SL No.", Col B "CISF No.", Col C "Rank", Col D "Name", Col E "Coy".'
    );
  }
  if (hdrF && /(account|a\/c|acct|bank)/i.test(hdrF)) {
    throw new Error('Account No. columns are strictly prohibited in Coy-wise Nominal Roll uploads.');
  }

  const rawRows: ParsedRawCoyRow[] = [];
  for (let r = 1; r <= range.e.r; r++) {
    const slNo = readNominalCellText(ws, r, 0).replace(/\s+/g, ' ').trim();
    const rawCisf = readNominalCellText(ws, r, 1);
    const rank = readNominalCellText(ws, r, 2).replace(/\s+/g, ' ').trim();
    const fullName = readNominalCellText(ws, r, 3).replace(/\s+/g, ' ').trim();
    const rawCoy = readNominalCellText(ws, r, 4).replace(/\s+/g, ' ').trim();

    if (!slNo && !rawCisf && !rank && !fullName && !rawCoy) continue;
    if (rawRows.length >= MAX_NOMINAL_ROWS) {
      throw new Error(`Maximum ${MAX_NOMINAL_ROWS.toLocaleString()} rows supported per Coy Nominal Roll upload.`);
    }

    const rowNumber = r + 1;
    const cleanCisf = normalizeCisfNineDigitsStrict(rawCisf) || '';
    const coy = normalizeCoyLabel(rawCoy);
    const syntaxErrors: string[] = [];

    if (!rawCisf) {
      syntaxErrors.push('Missing CISF No.');
    } else if (!cleanCisf) {
      syntaxErrors.push('CISF No. must be a 9-digit number (retain leading zeros)');
    }
    if (!rank) syntaxErrors.push('Missing Rank');
    else if (rank.length > 60) syntaxErrors.push('Rank exceeds 60 characters');

    if (!fullName || fullName.length < 2) syntaxErrors.push('Missing or short Name');
    else if (fullName.length > 120) syntaxErrors.push('Name exceeds 120 characters');

    if (!rawCoy) syntaxErrors.push('Missing Coy');
    else if (!coy) {
      syntaxErrors.push(
        `Invalid Coy "${rawCoy}". Use HQrs-Coy, OPS-Coy, A-Coy, B-Coy, C-Coy, or Tower-Coy`
      );
    }

    rawRows.push({
      rowId: `coy-row-${rowNumber}`,
      sourceRow: rowNumber,
      slNo: slNo || String(rawRows.length + 1),
      rawCisf: rawCisf.replace(/\s+/g, '').trim(),
      cisfNo: cleanCisf || rawCisf.replace(/\s+/g, '').trim(),
      rank,
      fullName,
      rawCoy,
      coy,
      syntaxErrors,
    });
  }

  if (rawRows.length === 0) {
    throw new Error('No personnel rows found below Row 1 headers.');
  }

  return { rawRows };
}

async function loadMasterNominalRollByCisfs(
  db: SupabaseClient,
  cisfList: string[]
): Promise<Map<string, NominalRollEntry>> {
  const map = new Map<string, NominalRollEntry>();
  if (cisfList.length === 0) return map;

  let useWorkFallback = false;
  let hasCoyCol = true;
  const chunkSize = 300;

  for (let i = 0; i < cisfList.length; i += chunkSize) {
    const chunk = cisfList.slice(i, i + chunkSize);
    if (!useWorkFallback) {
      if (hasCoyCol) {
        const { data, error } = await db
          .from('nominal_roll')
          .select('cisf_no, rank, full_name, coy, is_new_arrival, updated_at')
          .in('cisf_no', chunk);
        if (!error) {
          for (const row of (data || []) as Array<Record<string, unknown>>) {
            const c = normalizeCisfNineDigitsStrict(row.cisf_no);
            if (!c) continue;
            map.set(c, {
              cisfNo: c,
              rank: String(row.rank || ''),
              fullName: String(row.full_name || ''),
              coy: normalizeCoyLabel(row.coy) || String(row.coy || ''),
              isNewArrival: Boolean(row.is_new_arrival),
              updatedAt: row.updated_at ? String(row.updated_at) : undefined,
            });
          }
          continue;
        }
        if (!isSchemaFallbackError(error)) throw error;
        hasCoyCol = false;
      }

      const { data: legData, error: legErr } = await db
        .from('nominal_roll')
        .select('cisf_no, rank, full_name, updated_at')
        .in('cisf_no', chunk);
      if (!legErr) {
        for (const row of (legData || []) as Array<Record<string, unknown>>) {
          const c = normalizeCisfNineDigitsStrict(row.cisf_no);
          if (!c) continue;
          map.set(c, {
            cisfNo: c,
            rank: String(row.rank || ''),
            fullName: String(row.full_name || ''),
            coy: '',
            updatedAt: row.updated_at ? String(row.updated_at) : undefined,
          });
        }
        continue;
      }
      if (!isSchemaFallbackError(legErr)) throw legErr;
      useWorkFallback = true;
    }

    const { data: workRows, error: workErr } = await db
      .from('user_work')
      .select('id, content, updated_at')
      .in(
        'id',
        chunk.map((c) => `${NOMINAL_ROLL_WORK_PREFIX}${c}`)
      );
    if (workErr) throw workErr;
    for (const w of (workRows || []) as Array<{ id?: string; content?: Record<string, unknown>; updated_at?: string }>) {
      const c = normalizeCisfNineDigitsStrict(String(w.id || '').slice(NOMINAL_ROLL_WORK_PREFIX.length));
      if (!c || !w.content) continue;
      map.set(c, {
        cisfNo: c,
        rank: String(w.content.rank || ''),
        fullName: String(w.content.fullName || ''),
        coy: normalizeCoyLabel(w.content.coy) || '',
        isNewArrival: Boolean(w.content.isNewArrival),
        updatedAt: w.updated_at ? String(w.updated_at) : undefined,
      });
    }
  }

  // Merge Coy overlay mappings if coy column was missing
  if (!hasCoyCol || useWorkFallback) {
    const overlay = await loadCoyOverlayMap(db, cisfList);
    for (const [c, ov] of overlay.entries()) {
      const existing = map.get(c);
      if (existing) {
        existing.coy = ov.coy || existing.coy || '';
        existing.isNewArrival = Boolean(existing.isNewArrival ?? ov.isNewArrival);
      } else if (ov.isNewArrival && ov.rank && ov.fullName) {
        map.set(c, {
          cisfNo: c,
          rank: ov.rank,
          fullName: ov.fullName,
          coy: ov.coy,
          isNewArrival: true,
          updatedAt: ov.updatedAt,
        });
      }
    }
  }

  return map;
}

export function buildCoyNominalRollValidationResult(
  fileName: string,
  rawRows: ParsedRawCoyRow[],
  masterMap: Map<string, NominalRollEntry>
): CoyNominalRollValidateResponse {
  const seenMap = new Map<string, ParsedRawCoyRow[]>();
  const skippedDuplicates: CoyNominalRollValidateResponse['skippedDuplicates'] = [];
  const keptRows: ParsedRawCoyRow[] = [];

  for (const row of rawRows) {
    const cleanCisf = normalizeCisfNineDigitsStrict(row.cisfNo);
    if (!cleanCisf || row.syntaxErrors.length > 0 || !row.coy) {
      keptRows.push(row);
      continue;
    }

    const group = seenMap.get(cleanCisf);
    if (!group) {
      seenMap.set(cleanCisf, [row]);
      keptRows.push(row);
    } else {
      const first = group[0];
      const identical =
        first.rank.toLowerCase() === row.rank.toLowerCase() &&
        first.fullName.toLowerCase() === row.fullName.toLowerCase() &&
        first.coy === row.coy;
      if (identical) {
        skippedDuplicates.push({
          rowNumber: row.sourceRow,
          cisfNo: cleanCisf,
          rank: row.rank,
          fullName: row.fullName,
          coy: row.coy,
        });
      } else {
        group.push(row);
        keptRows.push(row);
      }
    }
  }

  const conflictingCisfSet = new Set<string>();
  for (const [cisf, group] of seenMap.entries()) {
    if (group.length > 1) {
      conflictingCisfSet.add(cisf);
    }
  }

  let matchedCount = 0;
  let unmatchedCount = 0;
  let conflictingDuplicateCount = 0;
  let invalidCount = 0;
  let coyUpdatedCount = 0;

  const rows: CoyNominalRollPreviewItem[] = keptRows.map((row) => {
    const cleanCisf = normalizeCisfNineDigitsStrict(row.cisfNo);
    const hasSyntaxErr = row.syntaxErrors.length > 0 || !cleanCisf || !row.coy;
    const isConflicting = Boolean(cleanCisf && conflictingCisfSet.has(cleanCisf));
    const master = cleanCisf ? masterMap.get(cleanCisf) : undefined;

    if (hasSyntaxErr) {
      invalidCount += 1;
      return {
        rowId: row.rowId,
        sourceRow: row.sourceRow,
        slNo: row.slNo,
        originalCisfNo: row.rawCisf,
        cisfNo: row.cisfNo,
        uploadedRank: row.rank,
        uploadedName: row.fullName,
        rank: row.rank,
        fullName: row.fullName,
        coy: row.coy || '',
        rawCoy: row.rawCoy,
        existingCoy: '',
        matchType: 'invalid',
        coyAction: 'pending',
        resolution: '',
        revalidatedMatched: false,
        validationError: row.syntaxErrors.join('; '),
      };
    }

    if (isConflicting) {
      conflictingDuplicateCount += 1;
      return {
        rowId: row.rowId,
        sourceRow: row.sourceRow,
        slNo: row.slNo,
        originalCisfNo: row.rawCisf,
        cisfNo: cleanCisf,
        uploadedRank: row.rank,
        uploadedName: row.fullName,
        rank: master ? master.rank : row.rank,
        fullName: master ? master.fullName : row.fullName,
        coy: row.coy!,
        rawCoy: row.rawCoy,
        existingCoy: master?.coy || '',
        matchType: 'conflicting_duplicate',
        coyAction: 'pending',
        resolution: '',
        revalidatedMatched: false,
        validationError: `Duplicate CISF No. ${cleanCisf} with conflicting details across rows`,
      };
    }

    if (master) {
      matchedCount += 1;
      const coyAction = !master.coy
        ? 'assign'
        : master.coy !== row.coy
          ? 'update'
          : 'unchanged';
      if (coyAction === 'assign' || coyAction === 'update') {
        coyUpdatedCount += 1;
      }
      return {
        rowId: row.rowId,
        sourceRow: row.sourceRow,
        slNo: row.slNo,
        originalCisfNo: row.rawCisf,
        cisfNo: cleanCisf,
        uploadedRank: row.rank,
        uploadedName: row.fullName,
        rank: master.rank,
        fullName: master.fullName,
        coy: row.coy!,
        rawCoy: row.rawCoy,
        existingCoy: master.coy || '',
        matchType: 'matched',
        coyAction,
        resolution: '',
        revalidatedMatched: false,
      };
    }

    unmatchedCount += 1;
    return {
      rowId: row.rowId,
      sourceRow: row.sourceRow,
      slNo: row.slNo,
      originalCisfNo: row.rawCisf,
      cisfNo: cleanCisf,
      uploadedRank: row.rank,
      uploadedName: row.fullName,
      rank: row.rank,
      fullName: row.fullName,
      coy: row.coy!,
      rawCoy: row.rawCoy,
      existingCoy: '',
      matchType: 'unmatched',
      coyAction: 'pending',
      resolution: '',
      revalidatedMatched: false,
    };
  });

  return {
    ok: true,
    fileName,
    totalRows: rawRows.length,
    matchedCount,
    unmatchedCount,
    identicalDuplicateSkippedCount: skippedDuplicates.length,
    conflictingDuplicateCount,
    invalidCount,
    coyUpdatedCount,
    rows,
    skippedDuplicates,
  };
}
