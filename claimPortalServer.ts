import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Express, NextFunction, Request, Response } from 'express';
import * as XLSX from 'xlsx';
import type { SupabaseAuthContext } from './supabaseServer.ts';

export type ClaimImportMode = 'replace' | 'update';

export type DerivedClaimStatus =
  | 'Pending'
  | 'Partially Passed'
  | 'Passed'
  | 'Rejected'
  | 'Under Process';

export interface ClaimPortalAuthedRequest extends Request {
  sbAuth?: SupabaseAuthContext;
}

export interface ClaimPortalDeps {
  getSupabaseEnv: () => {
    url: string;
    anonKey: string;
    serviceRoleKey: string;
    initialAdminEmail: string;
  };
  createAdminClient: (url: string, serviceRoleKey: string) => SupabaseClient | null;
  requireSupabaseAuth: (req: ClaimPortalAuthedRequest, res: Response, next: NextFunction) => Promise<void> | void;
  requireAdminRole: (req: ClaimPortalAuthedRequest, res: Response, next: NextFunction) => void;
}

export interface ParsedClaimRow {
  claimKey: string;
  cisfNo: string;
  cisfNoNorm: string;
  rank: string;
  personnelName: string;
  amountClaimed: number;
  amountPassed: number;
  accountHash: string;
  maskedAccount: string;
  claimRef: string;
  claimStatusOverride: '' | DerivedClaimStatus;
  remarks: string;
  hospitalName: string;
  sourceRow: number;
  derivedStatus: DerivedClaimStatus;
}

export interface RejectedClaimRow {
  rowNumber: number;
  cisfNo: string;
  name: string;
  reason: string;
}

export interface ParsedClaimExcelResult {
  totalDataRows: number;
  validRows: ParsedClaimRow[];
  rejectedRows: RejectedClaimRow[];
  duplicateCount: number;
  warnings: string[];
}

interface VerifiedClaimSessionPayload {
  sub: string;
  ah: string;
  iat: number;
  exp: number;
  jti: string;
}

const EPHEMERAL_CLAIM_SECRET = crypto.randomBytes(32).toString('hex');
const CLAIM_SESSION_TTL_SECONDS = 15 * 60; // 15 minutes
const VERIFY_WINDOW_MS = 15 * 60 * 1000;
const VERIFY_MAX_PER_IP = 30;
const VERIFY_MAX_FAILED_PER_KEY = 5;

const verifyIpWindow = new Map<string, { count: number; resetAt: number }>();
const verifyFailWindow = new Map<string, { count: number; resetAt: number }>();

function cleanEnvValue(raw: unknown): string {
  let val = String(raw || '').trim();
  if (
    (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
    (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
  ) {
    val = val.slice(1, -1).trim();
  }
  return val;
}

function getClaimHashSecret(explicitServiceRoleKey?: string): string {
  return (
    cleanEnvValue(process.env.CLAIM_HASH_SECRET) ||
    cleanEnvValue(explicitServiceRoleKey) ||
    cleanEnvValue(process.env.SUPABASE_SERVICE_ROLE_KEY) ||
    cleanEnvValue(process.env.SUPABASE_SECRET_KEY) ||
    cleanEnvValue(process.env.SUPABASE_SERVICE_KEY) ||
    cleanEnvValue(process.env.OTP_SECRET) ||
    EPHEMERAL_CLAIM_SECRET
  );
}

function getClaimSessionSecret(explicitServiceRoleKey?: string): string {
  return (
    cleanEnvValue(process.env.CLAIM_SESSION_SECRET) ||
    cleanEnvValue(process.env.OTP_SECRET) ||
    cleanEnvValue(explicitServiceRoleKey) ||
    cleanEnvValue(process.env.SUPABASE_SERVICE_ROLE_KEY) ||
    cleanEnvValue(process.env.SUPABASE_SECRET_KEY) ||
    cleanEnvValue(process.env.SUPABASE_SERVICE_KEY) ||
    EPHEMERAL_CLAIM_SECRET
  );
}

export function normalizeCisfNo(raw: string): string {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
}

export function normalizeAccountNo(raw: string): string {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '');
}

export function maskAccountNo(normalizedAccount: string): string {
  if (!normalizedAccount) return '****';
  if (normalizedAccount.length <= 4) return '*'.repeat(normalizedAccount.length);
  return `${'*'.repeat(Math.max(4, normalizedAccount.length - 4))}${normalizedAccount.slice(-4)}`;
}

export function hashAccountNoWithSecret(
  cisfNoNorm: string,
  accountNoNorm: string,
  secret: string
): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`cisf-medical-claim:v1:${cisfNoNorm}:${accountNoNorm}`)
    .digest('hex');
}

export function hashAccountNo(
  cisfNoNorm: string,
  accountNoNorm: string,
  explicitServiceRoleKey?: string
): string {
  return hashAccountNoWithSecret(
    cisfNoNorm,
    accountNoNorm,
    getClaimHashSecret(explicitServiceRoleKey)
  );
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  } catch {
    return false;
  }
}

function roundCurrency(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

export function computeClaimStatus(
  amountClaimed: number,
  amountPassed: number,
  explicitOverride?: string,
  remarks?: string
): DerivedClaimStatus {
  const claimed = roundCurrency(amountClaimed);
  const passed = roundCurrency(amountPassed);
  const combinedHint = `${String(explicitOverride || '').trim()} ${String(remarks || '').trim()}`.trim();

  if (
    explicitOverride === 'Rejected' ||
    /\b(reject|rejected|disallowed|declined|not\s*admissible)\b/i.test(combinedHint)
  ) {
    return 'Rejected';
  }

  if (
    explicitOverride === 'Under Process' ||
    /\b(under\s*process|in\s*process|processing|under\s*scrutiny|under\s*verification|forwarded)\b/i.test(
      combinedHint
    )
  ) {
    return 'Under Process';
  }

  if (claimed > 0 && passed >= claimed) {
    return 'Passed';
  }

  if (passed > 0 && passed < claimed) {
    return 'Partially Passed';
  }

  if (explicitOverride === 'Passed' && passed > 0) {
    return 'Passed';
  }
  if (explicitOverride === 'Partially Passed' && passed > 0) {
    return 'Partially Passed';
  }

  return 'Pending';
}

function getClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function checkRateLimit(
  map: Map<string, { count: number; resetAt: number }>,
  key: string,
  maxAllowed: number,
  windowMs: number,
  increment = true
): { allowed: boolean; retryAfterSeconds: number } {
  const now = Date.now();
  if (map.size > 5000) {
    for (const [k, v] of map.entries()) {
      if (v.resetAt <= now) map.delete(k);
    }
    if (map.size > 5000) {
      let deleted = 0;
      for (const k of map.keys()) {
        map.delete(k);
        if (++deleted >= 1000) break;
      }
    }
  }
  const entry = map.get(key);
  if (!entry || entry.resetAt <= now) {
    if (increment) {
      map.set(key, { count: 1, resetAt: now + windowMs });
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }
  if (entry.count >= maxAllowed) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }
  if (increment) {
    entry.count += 1;
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

function recordFailedAttempt(key: string): void {
  checkRateLimit(verifyFailWindow, key, VERIFY_MAX_FAILED_PER_KEY, VERIFY_WINDOW_MS, true);
}

function clearFailedAttempts(key: string): void {
  verifyFailWindow.delete(key);
}

function signClaimSessionToken(
  cisfNorm: string,
  accountHash: string,
  serviceRoleKey?: string
): {
  token: string;
  expiresAt: number;
} {
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = nowSec + CLAIM_SESSION_TTL_SECONDS;
  const payload: VerifiedClaimSessionPayload = {
    sub: cisfNorm,
    ah: accountHash,
    iat: nowSec,
    exp,
    jti: crypto.randomUUID(),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getClaimSessionSecret(serviceRoleKey))
    .update(payloadB64)
    .digest('base64url');
  return { token: `${payloadB64}.${sig}`, expiresAt: exp };
}

function verifyClaimSessionToken(
  token: string,
  serviceRoleKey?: string
): VerifiedClaimSessionPayload | null {
  const parts = String(token || '').trim().split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  const expectedSig = crypto
    .createHmac('sha256', getClaimSessionSecret(serviceRoleKey))
    .update(payloadB64)
    .digest('base64url');

  if (!constantTimeHexEqual(sigB64, expectedSig)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8')
    ) as VerifiedClaimSessionPayload;
    const nowSec = Math.floor(Date.now() / 1000);
    if (!parsed.sub || !parsed.ah || !parsed.exp || parsed.exp <= nowSec) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function getBearerToken(req: Request): string {
  const auth = req.headers.authorization || '';
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function readWorksheetCellText(ws: XLSX.WorkSheet, row: number, col: number): string {
  const addr = XLSX.utils.encode_cell({ r: row, c: col });
  const cell = ws[addr] as XLSX.CellObject | undefined;
  if (!cell || cell.v === undefined || cell.v === null) return '';

  if (cell.t === 'n' && typeof cell.v === 'number' && Number.isFinite(cell.v)) {
    // Preserve leading zeros if cell formatted text is purely digits and matches number
    if (typeof cell.w === 'string') {
      const cleanW = cell.w.trim();
      if (/^[0-9]+$/.test(cleanW) && Number(cleanW) === Math.round(cell.v)) {
        return cleanW;
      }
    }
    // Preserve leading zeros when Excel stores a fixed-width zero-padded format (e.g. "000000000", "00000000000")
    if (typeof cell.z === 'string' && Number.isInteger(cell.v) && cell.v >= 0) {
      const cleanZ = cell.z.trim().replace(/^"(.*)"$/, '$1');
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

  if (cell.t === 'd' && cell.v instanceof Date && !Number.isNaN(cell.v.getTime())) {
    return cell.v.toISOString().slice(0, 10);
  }

  return String(cell.v).trim();
}

function readWorksheetCellAmount(
  ws: XLSX.WorkSheet,
  row: number,
  col: number,
  allowPendingZero = false
): { ok: boolean; empty: boolean; value: number } {
  const addr = XLSX.utils.encode_cell({ r: row, c: col });
  const cell = ws[addr] as XLSX.CellObject | undefined;
  if (!cell || cell.v === undefined || cell.v === null) {
    return {
      ok: allowPendingZero,
      empty: true,
      value: 0,
    };
  }

  if (typeof cell.v === 'number') {
    if (!Number.isFinite(cell.v)) {
      return { ok: false, empty: false, value: NaN };
    }
    return {
      ok: true,
      empty: false,
      value: roundCurrency(cell.v),
    };
  }

  const rawText = String(cell.v).trim();
  if (!rawText) {
    return { ok: allowPendingZero, empty: true, value: 0 };
  }

  if (allowPendingZero && /^(-|nil|na|n\/a|pending|none|null)$/i.test(rawText)) {
    return { ok: true, empty: false, value: 0 };
  }

  const cleaned = rawText
    .replace(/^(rs\.?|inr|₹)\s*/i, '')
    .replace(/[₹,\s]/g, '')
    .replace(/\/-$/, '');

  if (!cleaned || !/^-?\d+(\.\d+)?$/.test(cleaned)) {
    return { ok: false, empty: false, value: NaN };
  }

  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed)) {
    return { ok: false, empty: false, value: NaN };
  }

  return {
    ok: true,
    empty: false,
    value: roundCurrency(parsed),
  };
}

function normalizeExplicitStatus(raw: string): '' | DerivedClaimStatus {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (/(reject|disallowed|declined|cancelled)/i.test(s)) return 'Rejected';
  if (/(under\s*process|in\s*process|processing|scrutiny|verification|forwarded)/i.test(s)) {
    return 'Under Process';
  }
  if (/(partially|partial)/i.test(s)) return 'Partially Passed';
  if (/(passed|settled|paid|approved)/i.test(s)) return 'Passed';
  if (/(pending|unpaid)/i.test(s)) return 'Pending';
  return '';
}

function hasValidExcelMagicBytes(buffer: Buffer, ext: string): boolean {
  if (!buffer || buffer.length < 4) return false;
  if (ext === 'xlsx') {
    // ZIP container: PK\x03\x04 or empty ZIP PK\x05\x06
    const isPk34 = buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
    const isPk56 = buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x05 && buffer[3] === 0x06;
    return isPk34 || isPk56;
  }
  if (ext === 'xls') {
    // OLE2 Compound Binary File: D0 CF 11 E0 A1 B1 1A E1
    const isOle2 =
      buffer.length >= 8 &&
      buffer[0] === 0xd0 &&
      buffer[1] === 0xcf &&
      buffer[2] === 0x11 &&
      buffer[3] === 0xe0 &&
      buffer[4] === 0xa1 &&
      buffer[5] === 0xb1 &&
      buffer[6] === 0x1a &&
      buffer[7] === 0xe1;
    // Older BIFF5/XMl-XLS spreadsheet edge cases (valid BIFF BOF record)
    const isBiff = buffer[0] === 0x09 && (buffer[1] === 0x08 || buffer[1] === 0x04 || buffer[1] === 0x02);
    return isOle2 || isBiff;
  }
  return false;
}

export function parseMedicalClaimsExcel(
  buffer: Buffer,
  fileName: string,
  explicitServiceRoleKey?: string
): ParsedClaimExcelResult {
  const ext = fileName.toLowerCase().split('.').pop() || '';
  if (ext !== 'xlsx' && ext !== 'xls') {
    throw new Error('Only .xlsx and .xls Excel files are supported.');
  }
  if (buffer.length === 0 || buffer.length > 20 * 1024 * 1024) {
    throw new Error('Excel file size must be between 1 byte and 20 MB.');
  }
  if (!hasValidExcelMagicBytes(buffer, ext)) {
    throw new Error(`Uploaded file does not match a valid .${ext} Excel binary signature.`);
  }

  const workbook = XLSX.read(buffer, {
    type: 'buffer',
    cellDates: true,
    cellNF: true,
    cellFormula: false,
    cellHTML: false,
    sheetRows: 50005,
  });
  const sheetName = workbook.SheetNames.find((name) => {
    const sheet = workbook.Sheets[name];
    return Boolean(sheet && sheet['!ref']);
  });
  if (!sheetName) {
    throw new Error('Excel workbook contains no readable worksheets.');
  }

  const ws = workbook.Sheets[sheetName];
  const ref = ws['!ref'];
  if (!ref) {
    throw new Error('Worksheet is empty.');
  }

  const range = XLSX.utils.decode_range(ref);
  if (range.e.r - range.s.r > 50000) {
    throw new Error('Excel sheet exceeds the maximum limit of 50,000 rows per upload.');
  }
  if (range.e.c - range.s.c > 200) {
    throw new Error('Excel sheet exceeds maximum allowed column count (200).');
  }
  if (range.e.c < 11) {
    throw new Error(
      'Excel sheet must contain Columns A (CISF No.), B (Rank), C (Name), H (Amount Claimed), K (Amount Passed), and L (Account No.).'
    );
  }

  // Detect optional header row & auxiliary columns (Claim Ref, Status, Remarks, Hospital)
  // while ALWAYS keeping strict positional reading of Cols A(0), B(1), C(2), H(7), K(10), L(11)
  let headerRowIdx = -1;
  let claimRefCol = -1;
  let statusCol = -1;
  let remarksCol = -1;
  let hospitalCol = -1;

  const maxHeaderScan = Math.min(range.e.r, range.s.r + 15);
  for (let r = range.s.r; r <= maxHeaderScan; r++) {
    const colA = readWorksheetCellText(ws, r, 0).toLowerCase();
    const colC = readWorksheetCellText(ws, r, 2).toLowerCase();
    const colH = readWorksheetCellText(ws, r, 7).toLowerCase();
    const colK = readWorksheetCellText(ws, r, 10).toLowerCase();
    const colL = readWorksheetCellText(ws, r, 11).toLowerCase();

    const matchesHeader =
      (colA.includes('cisf') || colA.includes('force no') || colA.includes('emp')) &&
      (colC.includes('name') || colH.includes('claim') || colK.includes('pass') || colL.includes('account'));

    const matchesGenericHeader =
      colH.includes('amount') && colK.includes('amount') && colL.includes('account');

    if (matchesHeader || matchesGenericHeader) {
      headerRowIdx = r;
      const reservedCols = new Set([0, 1, 2, 7, 10, 11]);
      for (let c = range.s.c; c <= range.e.c; c++) {
        if (reservedCols.has(c)) continue;
        const label = readWorksheetCellText(ws, r, c).toLowerCase();
        if (!label) continue;
        if (
          claimRefCol === -1 &&
          /(claim\s*(id|no|ref)|bill\s*no|voucher|diary|ref\s*no)/i.test(label)
        ) {
          claimRefCol = c;
        } else if (statusCol === -1 && /^(claim\s*)?status$/i.test(label)) {
          statusCol = c;
        } else if (remarksCol === -1 && /(remark|reason|note|comment|rejection)/i.test(label)) {
          remarksCol = c;
        } else if (hospitalCol === -1 && /(hospital|clinic|centre)/i.test(label)) {
          hospitalCol = c;
        }
      }
      break;
    }
  }

  const startRow = headerRowIdx >= 0 ? headerRowIdx + 1 : range.s.r;
  const validRows: ParsedClaimRow[] = [];
  const rejectedRows: RejectedClaimRow[] = [];
  const warnings: string[] = [];
  const seenClaimKeys = new Set<string>();
  const sigOccurrenceMap = new Map<string, number>();
  const cisfAccountConsistencyMap = new Map<string, Set<string>>();
  let duplicateCount = 0;
  let totalDataRows = 0;

  for (let r = startRow; r <= range.e.r; r++) {
    const excelRowNum = r + 1;
    const rawCisf = readWorksheetCellText(ws, r, 0);
    const rawRank = readWorksheetCellText(ws, r, 1);
    const rawName = readWorksheetCellText(ws, r, 2);
    const claimedCell = readWorksheetCellAmount(ws, r, 7, false);
    const passedCell = readWorksheetCellAmount(ws, r, 10, true);
    const rawAccount = readWorksheetCellText(ws, r, 11);

    const claimRef = claimRefCol >= 0 ? readWorksheetCellText(ws, r, claimRefCol) : '';
    const explicitStatusRaw = statusCol >= 0 ? readWorksheetCellText(ws, r, statusCol) : '';
    const remarks = remarksCol >= 0 ? readWorksheetCellText(ws, r, remarksCol) : '';
    const hospitalName = hospitalCol >= 0 ? readWorksheetCellText(ws, r, hospitalCol) : '';

    // Skip blank trailing or spacer rows silently
    if (
      !rawCisf &&
      !rawRank &&
      !rawName &&
      claimedCell.empty &&
      passedCell.empty &&
      !rawAccount
    ) {
      continue;
    }

    // Skip footer total/summary rows cleanly
    if (
      /^(total|grand\s*total|sub\s*total|summary)$/i.test(rawCisf) ||
      (!rawCisf && !rawName && !rawAccount && (!claimedCell.empty || !passedCell.empty))
    ) {
      continue;
    }

    // Skip secondary column-number banner row right below header (e.g., "1 | 2 | 3 ...")
    if (
      headerRowIdx >= 0 &&
      r === headerRowIdx + 1 &&
      /^(1|a|col\.?\s*a)$/i.test(rawCisf) &&
      /^(2|b|col\.?\s*b)$/i.test(rawRank)
    ) {
      continue;
    }

    totalDataRows += 1;

    const cisfNorm = normalizeCisfNo(rawCisf);
    const accountNorm = normalizeAccountNo(rawAccount);
    const reasons: string[] = [];

    if (!cisfNorm || cisfNorm.length < 3 || !/[0-9A-Z]/i.test(cisfNorm)) {
      reasons.push('Missing or invalid CISF No. (Column A)');
    }
    if (!rawName || rawName.length < 2) {
      reasons.push('Missing Personnel Name (Column C)');
    }
    if (!accountNorm || accountNorm.length < 4 || !/[0-9A-Z]/i.test(accountNorm)) {
      reasons.push('Missing or invalid Account No. (Column L)');
    }
    if (!claimedCell.ok || Number.isNaN(claimedCell.value) || claimedCell.value < 0) {
      reasons.push('Invalid Amount Claimed (Column H)');
    }
    if (!passedCell.ok || Number.isNaN(passedCell.value) || passedCell.value < 0) {
      reasons.push('Invalid Amount Passed (Column K)');
    }
    if (
      claimedCell.ok &&
      passedCell.ok &&
      !Number.isNaN(claimedCell.value) &&
      !Number.isNaN(passedCell.value) &&
      passedCell.value > claimedCell.value
    ) {
      reasons.push('Amount Passed (Column K) cannot exceed Amount Claimed (Column H)');
    }

    if (reasons.length > 0) {
      rejectedRows.push({
        rowNumber: excelRowNum,
        cisfNo: rawCisf || '-',
        name: rawName || '-',
        reason: reasons.join('; '),
      });
      continue;
    }

    const accountHash = hashAccountNo(cisfNorm, accountNorm, explicitServiceRoleKey);
    const cleanClaimRef = claimRef.trim();
    const cleanRank = rawRank.trim() || '-';
    const cleanName = rawName.trim();

    const baseSignature = buildCanonicalClaimBaseSignature({
      cisfNoNorm: cisfNorm,
      accountHash,
      rank: cleanRank,
      personnelName: cleanName,
      amountClaimed: claimedCell.value,
      claimRef: cleanClaimRef,
    });

    let claimKey: string;
    if (cleanClaimRef) {
      claimKey = baseSignature;
    } else {
      const nextOcc = (sigOccurrenceMap.get(baseSignature) || 0) + 1;
      sigOccurrenceMap.set(baseSignature, nextOcc);
      claimKey = `${baseSignature}:${nextOcc}`;
    }

    if (seenClaimKeys.has(claimKey)) {
      duplicateCount += 1;
      rejectedRows.push({
        rowNumber: excelRowNum,
        cisfNo: rawCisf,
        name: rawName,
        reason: cleanClaimRef
          ? `Duplicate Claim ID "${cleanClaimRef}" for CISF No. ${rawCisf}`
          : `Duplicate claim record detected at row ${excelRowNum}`,
      });
      continue;
    }
    seenClaimKeys.add(claimKey);

    const seenAccts = cisfAccountConsistencyMap.get(cisfNorm) || new Set<string>();
    seenAccts.add(accountHash);
    cisfAccountConsistencyMap.set(cisfNorm, seenAccts);

    const explicitStatus = normalizeExplicitStatus(explicitStatusRaw);
    const derivedStatus = computeClaimStatus(
      claimedCell.value,
      passedCell.value,
      explicitStatus,
      remarks
    );

    validRows.push({
      claimKey,
      cisfNo: rawCisf.trim(),
      cisfNoNorm: cisfNorm,
      rank: rawRank.trim() || '-',
      personnelName: rawName.trim(),
      amountClaimed: claimedCell.value,
      amountPassed: passedCell.value,
      accountHash,
      maskedAccount: maskAccountNo(accountNorm),
      claimRef: cleanClaimRef,
      claimStatusOverride: explicitStatus,
      remarks: remarks.trim(),
      hospitalName: hospitalName.trim(),
      sourceRow: excelRowNum,
      derivedStatus,
    });
  }

  for (const [cisfNorm, hashes] of cisfAccountConsistencyMap.entries()) {
    if (hashes.size > 1) {
      warnings.push(
        `CISF No. ${cisfNorm} has ${hashes.size} different Account Numbers across rows; verification will scope claims strictly to the entered Account Number.`
      );
    }
  }

  return {
    totalDataRows,
    validRows,
    rejectedRows,
    duplicateCount,
    warnings,
  };
}

function formatClaimForClient(row: Record<string, unknown>, srNo: number) {
  const claimed = roundCurrency(Number(row.amount_claimed) || 0);
  const passed = roundCurrency(Number(row.amount_passed) || 0);
  const pending = roundCurrency(Math.max(0, claimed - passed));
  const explicitOverride = String(row.claim_status_override || '').trim();
  const remarks = String(row.remarks || '').trim();
  const status = computeClaimStatus(claimed, passed, explicitOverride, remarks);

  return {
    id: String(row.id || ''),
    srNo,
    cisfNo: String(row.cisf_no || ''),
    rank: String(row.rank || '-'),
    personnelName: String(row.personnel_name || ''),
    amountClaimed: claimed,
    amountPassed: passed,
    amountPending: pending,
    claimStatus: status,
    claimRef: String(row.claim_ref || ''),
    remarks,
    hospitalName: String(row.hospital_name || ''),
    sourceRow: Number(row.source_row) || srNo,
    updatedAt: String(row.updated_at || row.created_at || ''),
  };
}

function summarizeClaimsForClient(rows: Array<Record<string, unknown>>) {
  const claims = rows.map((row, idx) => formatClaimForClient(row, idx + 1));
  let totalClaimed = 0;
  let totalPassed = 0;
  let totalPending = 0;

  for (const c of claims) {
    totalClaimed = roundCurrency(totalClaimed + c.amountClaimed);
    totalPassed = roundCurrency(totalPassed + c.amountPassed);
    totalPending = roundCurrency(totalPending + c.amountPending);
  }

  const first = claims[0];
  return {
    personnel: first
      ? {
          cisfNo: first.cisfNo,
          rank: first.rank,
          name: first.personnelName,
        }
      : null,
    summary: {
      totalClaims: claims.length,
      totalClaimed,
      totalPassed,
      totalPending,
    },
    claims,
  };
}

function isRpcMissingError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '');
  return (
    code === 'PGRST202' ||
    code === '42883' ||
    msg.includes('import_medical_claims_batch') ||
    msg.includes('Could not find the function')
  );
}

function isMissingClaimTableError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '').toLowerCase();
  return (
    code === 'PGRST205' ||
    code === '42P01' ||
    msg.includes('could not find the table') ||
    msg.includes('does not exist') ||
    msg.includes('schema cache')
  );
}

const WORK_CLAIM_PREFIX = '__claim_portal__::cisf::';
const WORK_HISTORY_PREFIX = '__claim_portal__::history::';
const WORK_USER_ROOT_PREFIX = '__claim_portal__::user::';

interface ClaimUploadScope {
  mode: 'admin' | 'user';
  uid: string;
  username: string;
  ownerScope: string; // 'admin' or `user:${uid}`
  uploadedByUserId: string | null;
  workClaimPrefix: string;
  workHistoryPrefix: string;
}

function buildClaimUploadScope(auth: SupabaseAuthContext, forceUserScope = false): ClaimUploadScope {
  const uid = auth.uid;
  const effectiveRole: 'admin' | 'user' =
    !forceUserScope && auth.profile.role === 'admin' ? 'admin' : 'user';
  return {
    mode: effectiveRole,
    uid,
    username: auth.profile.username,
    ownerScope: 'admin',
    uploadedByUserId: uid,
    workClaimPrefix: WORK_CLAIM_PREFIX,
    workHistoryPrefix: WORK_HISTORY_PREFIX,
  };
}

function scopeClaimKeyForOwner(rawClaimKey: string, _scope: ClaimUploadScope): string {
  return rawClaimKey;
}

function isMissingClaimColumnOrTableError(
  err: { code?: string; message?: string } | null | undefined
): boolean {
  if (!err) return false;
  if (isMissingClaimTableError(err)) return true;
  const code = String(err.code || '');
  const msg = String(err.message || '').toLowerCase();
  return (
    code === '42703' ||
    code === 'PGRST204' ||
    msg.includes('owner_scope') ||
    msg.includes('uploaded_by_user_id')
  );
}

function normalizeIdentityPart(raw: unknown): string {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, ' ');
}

function buildCanonicalClaimBaseSignature(input: {
  cisfNoNorm: string;
  accountHash: string;
  rank: string;
  personnelName: string;
  amountClaimed: number;
  claimRef?: string;
}): string {
  const cisfNorm = normalizeCisfNo(input.cisfNoNorm);
  const acctHash = String(input.accountHash || '').trim().toLowerCase();
  const refNorm = normalizeIdentityPart(input.claimRef).replace(/\s+/g, '');
  if (refNorm) {
    return `REF:${cisfNorm}:${acctHash.slice(0, 12)}:${refNorm}`;
  }

  const rankNorm = normalizeIdentityPart(input.rank || '-');
  const nameNorm = normalizeIdentityPart(input.personnelName);
  const claimedPaise = Math.round(roundCurrency(input.amountClaimed) * 100);
  const sigHex = crypto
    .createHash('sha256')
    .update(`${cisfNorm}|${acctHash}|${rankNorm}|${nameNorm}|${claimedPaise}`)
    .digest('hex')
    .slice(0, 24);
  return `CLM:${sigHex}`;
}

function isCanonicalClaimKey(claimKey: string, baseSignature: string): boolean {
  if (!claimKey) return false;
  if (baseSignature.startsWith('REF:')) {
    return claimKey === baseSignature;
  }
  return claimKey.startsWith(`${baseSignature}:`) && /^\d+$/.test(claimKey.slice(baseSignature.length + 1));
}

function haveClaimFieldsChanged(
  existing: Record<string, unknown>,
  incoming: {
    cisf_no: string;
    cisf_no_norm: string;
    rank: string;
    personnel_name: string;
    amount_claimed: number;
    amount_passed: number;
    account_hash: string;
    claim_ref: string;
    claim_status_override: string;
    remarks: string;
    hospital_name: string;
  }
): boolean {
  if (String(existing.cisf_no || '').trim() !== incoming.cisf_no.trim()) return true;
  if (normalizeCisfNo(String(existing.cisf_no_norm || '')) !== incoming.cisf_no_norm) return true;
  if (String(existing.rank || '-').trim() !== (incoming.rank.trim() || '-')) return true;
  if (String(existing.personnel_name || '').trim() !== incoming.personnel_name.trim()) return true;
  if (roundCurrency(Number(existing.amount_claimed) || 0) !== roundCurrency(incoming.amount_claimed)) {
    return true;
  }
  if (roundCurrency(Number(existing.amount_passed) || 0) !== roundCurrency(incoming.amount_passed)) {
    return true;
  }
  if (String(existing.account_hash || '').trim() !== incoming.account_hash.trim()) return true;
  if (String(existing.claim_ref || '').trim() !== incoming.claim_ref.trim()) return true;
  if (
    String(existing.claim_status_override || '').trim() !==
    incoming.claim_status_override.trim()
  ) {
    return true;
  }
  if (String(existing.remarks || '').trim() !== incoming.remarks.trim()) return true;
  if (String(existing.hospital_name || '').trim() !== incoming.hospital_name.trim()) return true;
  return false;
}

let claimWriteMutex: Promise<void> = Promise.resolve();
function withClaimWriteLock<T>(task: () => Promise<T>): Promise<T> {
  const next = claimWriteMutex.then(task, task);
  claimWriteMutex = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function deterministicFallbackUuid(seed: string): string {
  const hex = crypto.createHash('sha256').update(seed).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function fetchAllPrimaryMedicalClaims(
  admin: SupabaseClient,
  selectColumns = '*'
): Promise<{ rows: Array<Record<string, unknown>>; tableMissing: boolean }> {
  const allRows: Array<Record<string, unknown>> = [];
  const pageSize = 1000;
  let offset = 0;

  while (true) {
    const { data, error } = await admin
      .from('medical_claims')
      .select(selectColumns)
      .range(offset, offset + pageSize - 1);

    if (error) {
      if (isMissingClaimColumnOrTableError(error)) {
        return { rows: [], tableMissing: true };
      }
      throw error;
    }

    const batch = (data || []) as unknown as Array<Record<string, unknown>>;
    allRows.push(...batch);
    if (batch.length < pageSize) break;
    offset += pageSize;
  }

  return { rows: allRows, tableMissing: false };
}

async function fallbackLoadClaimBuckets(admin: SupabaseClient, workClaimPrefix: string) {
  const { data, error } = await admin
    .from('user_work')
    .select('id, user_id, content, created_at, updated_at')
    .like('id', `${workClaimPrefix}%`);
  if (error) throw error;
  return (data || []) as Array<{
    id: string;
    user_id: string;
    created_at?: string;
    updated_at?: string;
    content: { cisfNoNorm?: string; ownerScope?: string; claims?: Array<Record<string, unknown>> };
  }>;
}

function scoreSurvivorClaimRow(
  row: Record<string, unknown>,
  canonicalKey: string
): [number, number, number, number, string] {
  const amountPassed = roundCurrency(Number(row.amount_passed) || 0);
  const detailRichness =
    (String(row.claim_status_override || '').trim() ? 1 : 0) +
    (String(row.remarks || '').trim() ? 1 : 0) +
    (String(row.hospital_name || '').trim() ? 1 : 0);
  const canonicalBonus = String(row.claim_key || '') === canonicalKey ? 1 : 0;
  const updatedMs = Date.parse(String(row.updated_at || row.created_at || '')) || 0;
  return [amountPassed, detailRichness, canonicalBonus, updatedMs, String(row.id || '')];
}

function pickPreferredClaimRow(
  rows: Array<Record<string, unknown>>,
  canonicalKey: string
): Record<string, unknown> {
  return [...rows].sort((a, b) => {
    const sa = scoreSurvivorClaimRow(a, canonicalKey);
    const sb = scoreSurvivorClaimRow(b, canonicalKey);
    for (let i = 0; i < 4; i++) {
      if (sb[i] !== sa[i]) return (sb[i] as number) - (sa[i] as number);
    }
    return String(sb[4]).localeCompare(String(sa[4]));
  })[0];
}

function assignCanonicalKeysToLegacyGroup<T extends Record<string, unknown>>(
  rows: T[],
  batchKeyFn: (row: T) => string
): Array<{ row: T; canonicalKey: string }> {
  const sorted = [...rows].sort((a, b) => {
    const rowDiff = (Number(a.source_row) || 0) - (Number(b.source_row) || 0);
    if (rowDiff !== 0) return rowDiff;
    const createdDiff = String(a.created_at || '').localeCompare(String(b.created_at || ''));
    if (createdDiff !== 0) return createdDiff;
    return String(a.id || '').localeCompare(String(b.id || ''));
  });

  const batchOccMap = new Map<string, number>();
  return sorted.map((row) => {
    const cisfNorm = normalizeCisfNo(String(row.cisf_no_norm || row.cisf_no || ''));
    const baseSig = buildCanonicalClaimBaseSignature({
      cisfNoNorm: cisfNorm,
      accountHash: String(row.account_hash || ''),
      rank: String(row.rank || '-'),
      personnelName: String(row.personnel_name || ''),
      amountClaimed: Number(row.amount_claimed) || 0,
      claimRef: String(row.claim_ref || ''),
    });

    const existingKey = String(row.claim_key || '').trim();
    if (isCanonicalClaimKey(existingKey, baseSig)) {
      return { row, canonicalKey: existingKey };
    }

    if (baseSig.startsWith('REF:')) {
      return { row, canonicalKey: baseSig };
    }

    const bGroup = batchKeyFn(row);
    const occKey = `${bGroup}::${baseSig}`;
    const nextOcc = (batchOccMap.get(occKey) || 0) + 1;
    batchOccMap.set(occKey, nextOcc);
    return { row, canonicalKey: `${baseSig}:${nextOcc}` };
  });
}

async function deduplicateSharedClaimRegister(admin: SupabaseClient): Promise<{
  primaryDuplicatesRemoved: number;
  primaryKeysNormalized: number;
  fallbackDuplicatesRemoved: number;
  fallbackBucketsConsolidated: number;
}> {
  let primaryDuplicatesRemoved = 0;
  let primaryKeysNormalized = 0;
  let fallbackDuplicatesRemoved = 0;
  let fallbackBucketsConsolidated = 0;

  // 1. Primary medical_claims table deduplication & canonical key normalization
  try {
    const { rows, tableMissing } = await fetchAllPrimaryMedicalClaims(admin, '*');
    if (!tableMissing && rows.length > 0) {
      const assigned = assignCanonicalKeysToLegacyGroup(rows, (r) => {
        const bid = String(r.batch_id || '').trim();
        if (bid) return `batch:${bid}`;
        return `legacy:${String(r.owner_scope || 'admin')}:${String(r.uploaded_by_user_id || '')}:${String(r.created_at || '').slice(0, 16)}`;
      });

      const byCanonical = new Map<string, Array<Record<string, unknown>>>();
      for (const item of assigned) {
        const list = byCanonical.get(item.canonicalKey) || [];
        list.push(item.row);
        byCanonical.set(item.canonicalKey, list);
      }

      const duplicateIdsToDelete: string[] = [];
      const survivorsToNormalize: Array<{
        id: string;
        canonicalKey: string;
        cisfNoNorm: string;
      }> = [];

      for (const [canonicalKey, groupRows] of byCanonical.entries()) {
        const survivor =
          groupRows.length === 1 ? groupRows[0] : pickPreferredClaimRow(groupRows, canonicalKey);
        const survivorId = String(survivor.id || '');
        for (const r of groupRows) {
          const rid = String(r.id || '');
          if (rid && rid !== survivorId) {
            duplicateIdsToDelete.push(rid);
          }
        }
        const curKey = String(survivor.claim_key || '');
        const curScope = String(survivor.owner_scope || 'admin');
        const normCisf = normalizeCisfNo(String(survivor.cisf_no_norm || survivor.cisf_no || ''));
        if (curKey !== canonicalKey || curScope !== 'admin') {
          survivorsToNormalize.push({
            id: survivorId,
            canonicalKey,
            cisfNoNorm: normCisf,
          });
        }
      }

      for (let i = 0; i < duplicateIdsToDelete.length; i += 200) {
        const slice = duplicateIdsToDelete.slice(i, i + 200);
        const { error: delErr } = await admin.from('medical_claims').delete().in('id', slice);
        if (delErr) throw delErr;
      }
      primaryDuplicatesRemoved = duplicateIdsToDelete.length;

      for (const s of survivorsToNormalize) {
        if (!s.id) continue;
        const { error: updErr } = await admin
          .from('medical_claims')
          .update({
            claim_key: s.canonicalKey,
            cisf_no_norm: s.cisfNoNorm,
            owner_scope: 'admin',
          })
          .eq('id', s.id);
        if (updErr) throw updErr;
        primaryKeysNormalized += 1;
      }
    }
  } catch (err) {
    console.warn('Primary medical_claims deduplication skipped/failed:', err);
  }

  // 2. Fallback user_work claim buckets deduplication & consolidation into shared WORK_CLAIM_PREFIX
  try {
    const [sharedBuckets, legacyUserBuckets] = await Promise.all([
      fallbackLoadClaimBuckets(admin, WORK_CLAIM_PREFIX),
      fallbackLoadClaimBuckets(admin, `${WORK_USER_ROOT_PREFIX}%::cisf::`),
    ]);

    const allBuckets = [...sharedBuckets, ...legacyUserBuckets];
    if (allBuckets.length > 0) {
      const taggedClaims: Array<{
        bucketId: string;
        userId: string;
        cisfFallback: string;
        claim: Record<string, unknown>;
      }> = [];

      for (const b of allBuckets) {
        const bucketCisf = normalizeCisfNo(
          String(b.content?.cisfNoNorm || b.id.split('::cisf::').pop() || '')
        );
        const claims = Array.isArray(b.content?.claims) ? b.content.claims : [];
        for (const c of claims) {
          taggedClaims.push({
            bucketId: b.id,
            userId: b.user_id,
            cisfFallback: bucketCisf,
            claim: c,
          });
        }
      }

      const mappedClaims: Array<Record<string, unknown>> = taggedClaims.map((tc) => ({
        ...tc.claim,
        __bucketId: tc.bucketId,
        __cisfFallback: tc.cisfFallback,
      }));
      const assigned = assignCanonicalKeysToLegacyGroup(
        mappedClaims,
        (r) =>
          `${String(r.__bucketId || '')}::${String(r.batch_id || String(r.created_at || '').slice(0, 16))}`
      );

      const hasLegacyOrOverlap =
        legacyUserBuckets.length > 0 ||
        (() => {
          const seen = new Set<string>();
          for (const item of assigned) {
            if (String(item.row.claim_key || '') !== item.canonicalKey) return true;
            if (seen.has(item.canonicalKey)) return true;
            seen.add(item.canonicalKey);
          }
          return false;
        })();

      if (hasLegacyOrOverlap) {
        const byCanonical = new Map<string, Array<Record<string, unknown>>>();
        for (const item of assigned) {
          const list = byCanonical.get(item.canonicalKey) || [];
          list.push(item.row);
          byCanonical.set(item.canonicalKey, list);
        }

        const groupedConsolidated = new Map<string, Array<Record<string, unknown>>>();
        let fallbackTotalCount = 0;

        for (const [canonicalKey, groupRows] of byCanonical.entries()) {
          if (groupRows.length > 1) {
            fallbackDuplicatesRemoved += groupRows.length - 1;
          }
          const survivor =
            groupRows.length === 1 ? groupRows[0] : pickPreferredClaimRow(groupRows, canonicalKey);
          const cleanSurvivor = { ...survivor };
          delete cleanSurvivor.__bucketId;
          delete cleanSurvivor.__cisfFallback;

          const normCisf = normalizeCisfNo(
            String(cleanSurvivor.cisf_no_norm || survivor.__cisfFallback || cleanSurvivor.cisf_no || '')
          );
          cleanSurvivor.claim_key = canonicalKey;
          cleanSurvivor.cisf_no_norm = normCisf;
          cleanSurvivor.owner_scope = 'admin';
          if (!cleanSurvivor.id) {
            cleanSurvivor.id = deterministicFallbackUuid(canonicalKey);
          }

          const arr = groupedConsolidated.get(normCisf) || [];
          arr.push(cleanSurvivor);
          groupedConsolidated.set(normCisf, arr);
          fallbackTotalCount += 1;
        }

        const ownerFallbackUid =
          sharedBuckets[0]?.user_id || legacyUserBuckets[0]?.user_id || null;
        const upsertRows: Array<Record<string, unknown>> = [];
        const nextIds = new Set<string>();

        if (ownerFallbackUid) {
          for (const [normCisf, claims] of groupedConsolidated.entries()) {
            const rowId = `${WORK_CLAIM_PREFIX}${normCisf}`;
            nextIds.add(rowId);
            upsertRows.push({
              id: rowId,
              user_id: ownerFallbackUid,
              title: '__CLAIM_PORTAL_CLAIMS__',
              content: {
                cisfNoNorm: normCisf,
                ownerScope: 'admin',
                claims: claims.sort((a, b) => (Number(a.source_row) || 0) - (Number(b.source_row) || 0)),
              },
            });
          }

          for (let i = 0; i < upsertRows.length; i += 100) {
            const { error: upErr } = await admin
              .from('user_work')
              .upsert(upsertRows.slice(i, i + 100), { onConflict: 'id' });
            if (upErr) throw upErr;
          }
        }

        const legacyIds = legacyUserBuckets.map((b) => b.id);
        const staleSharedIds = sharedBuckets
          .map((b) => b.id)
          .filter((id) => !nextIds.has(id));
        const toDelete = [...legacyIds, ...staleSharedIds];
        for (let i = 0; i < toDelete.length; i += 100) {
          await admin.from('user_work').delete().in('id', toDelete.slice(i, i + 100));
        }
        fallbackBucketsConsolidated = toDelete.length + (fallbackTotalCount > 0 ? 0 : 0);
      }
    }
  } catch (err) {
    console.warn('Fallback user_work deduplication skipped/failed:', err);
  }

  return {
    primaryDuplicatesRemoved,
    primaryKeysNormalized,
    fallbackDuplicatesRemoved,
    fallbackBucketsConsolidated,
  };
}

async function runDeduplicateWithLock(admin: SupabaseClient) {
  return withClaimWriteLock(() => deduplicateSharedClaimRegister(admin));
}

async function loadAllExistingClaimsMap(admin: SupabaseClient): Promise<{
  mode: 'primary' | 'fallback';
  byKey: Map<string, Record<string, unknown>>;
  fallbackBuckets: Array<{
    id: string;
    user_id: string;
    content: { cisfNoNorm?: string; ownerScope?: string; claims?: Array<Record<string, unknown>> };
  }>;
}> {
  const { rows, tableMissing } = await fetchAllPrimaryMedicalClaims(admin, '*');
  if (!tableMissing) {
    const byKey = new Map<string, Record<string, unknown>>();
    for (const r of rows) {
      if (r.claim_key) {
        byKey.set(String(r.claim_key), r);
      }
    }
    return { mode: 'primary', byKey, fallbackBuckets: [] };
  }

  const [sharedBuckets, legacyUserBuckets] = await Promise.all([
    fallbackLoadClaimBuckets(admin, WORK_CLAIM_PREFIX),
    fallbackLoadClaimBuckets(admin, `${WORK_USER_ROOT_PREFIX}%::cisf::`),
  ]);
  const allBuckets = [...sharedBuckets, ...legacyUserBuckets];
  const byKey = new Map<string, Record<string, unknown>>();
  for (const b of allBuckets) {
    for (const c of b.content?.claims || []) {
      if (c.claim_key) {
        byKey.set(String(c.claim_key), c);
      }
    }
  }
  return { mode: 'fallback', byKey, fallbackBuckets: allBuckets };
}

async function fallbackQueryClaimsByCisf(
  admin: SupabaseClient,
  normCisf: string
): Promise<Array<Record<string, unknown>>> {
  const [adminBucketRes, userBucketsRes] = await Promise.all([
    admin
      .from('user_work')
      .select('content')
      .eq('id', `${WORK_CLAIM_PREFIX}${normCisf}`)
      .maybeSingle(),
    admin
      .from('user_work')
      .select('content')
      .like('id', `${WORK_USER_ROOT_PREFIX}%::cisf::${normCisf}`),
  ]);

  if (adminBucketRes.error) throw adminBucketRes.error;
  if (userBucketsRes.error) throw userBucketsRes.error;

  const combinedRows: Array<Record<string, unknown>> = [];
  const adminContent = (adminBucketRes.data?.content || null) as {
    claims?: Array<Record<string, unknown>>;
  } | null;
  if (Array.isArray(adminContent?.claims)) {
    combinedRows.push(...adminContent.claims);
  }

  for (const row of userBucketsRes.data || []) {
    const content = (row.content || null) as { claims?: Array<Record<string, unknown>> } | null;
    if (Array.isArray(content?.claims)) {
      combinedRows.push(...content.claims);
    }
  }

  const assigned = assignCanonicalKeysToLegacyGroup(
    combinedRows,
    (r) => String(r.batch_id || r.owner_scope || 'legacy')
  );
  const byCanonical = new Map<string, Array<Record<string, unknown>>>();
  for (const item of assigned) {
    const list = byCanonical.get(item.canonicalKey) || [];
    list.push(item.row);
    byCanonical.set(item.canonicalKey, list);
  }
  const dedupedRows = Array.from(byCanonical.entries()).map(([canonicalKey, group]) =>
    group.length === 1 ? group[0] : pickPreferredClaimRow(group, canonicalKey)
  );

  return dedupedRows.sort((a, b) => {
    const rowDiff = (Number(a.source_row) || 0) - (Number(b.source_row) || 0);
    if (rowDiff !== 0) return rowDiff;
    return String(a.created_at || '').localeCompare(String(b.created_at || ''));
  });
}

export function attachClaimPortalServer(app: Express, deps: ClaimPortalDeps) {
  const { getSupabaseEnv, createAdminClient, requireSupabaseAuth, requireAdminRole } = deps;

  let initialDedupePromise: Promise<void> | null = null;
  const ensureSharedRegisterDeduplicated = async (admin: SupabaseClient): Promise<void> => {
    if (!initialDedupePromise) {
      initialDedupePromise = runDeduplicateWithLock(admin)
        .then(() => undefined)
        .catch(() => {
          initialDedupePromise = null;
        });
    }
    await initialDedupePromise;
  };

  const setNoStore = (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    next();
  };

  // ---------- SHARED PREVIEW HANDLER (ADMIN & USER SCOPED) ----------
  const handlePreviewRequest = async (
    req: ClaimPortalAuthedRequest,
    res: Response,
    forceUserScope: boolean
  ) => {
    try {
      const { fileName, fileBase64, mode } = req.body as {
        fileName?: string;
        fileBase64?: string;
        mode?: ClaimImportMode;
      };

      const cleanName = String(fileName || '').trim();
      const importMode: ClaimImportMode = mode === 'replace' ? 'replace' : 'update';
      const b64 = String(fileBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();

      if (!cleanName || !b64) {
        res.status(400).json({ error: 'Excel file name and file payload are required.' });
        return;
      }

      const buffer = Buffer.from(b64, 'base64');
      if (buffer.length === 0 || buffer.length > 20 * 1024 * 1024) {
        res.status(400).json({ error: 'Excel file size must be between 1 byte and 20 MB.' });
        return;
      }

      const scope = buildClaimUploadScope(req.sbAuth!, forceUserScope);
      const { url, serviceRoleKey } = getSupabaseEnv();
      const parsed = parseMedicalClaimsExcel(buffer, cleanName, serviceRoleKey);

      const scopedRows = parsed.validRows.map((row) => ({
        ...row,
        claimKey: scopeClaimKeyForOwner(row.claimKey, scope),
      }));

      // Check existing claims across the ENTIRE shared portal register (both update & replace modes)
      const existingMap = new Map<string, Record<string, unknown>>();
      const admin = createAdminClient(url, serviceRoleKey);
      if (admin) {
        try {
          await ensureSharedRegisterDeduplicated(admin);
          const existingStore = await loadAllExistingClaimsMap(admin);
          for (const [k, v] of existingStore.byKey.entries()) {
            existingMap.set(k, v);
          }
        } catch {
          // ignore preview lookup failure
        }
      }

      let willInsertCount = 0;
      let willUpdateCount = 0;
      let willSkipDuplicateCount = 0;
      const incomingKeys = new Set<string>();
      const duplicateRejectedPreview: RejectedClaimRow[] = [];

      const previewRows = scopedRows.map((row) => {
        incomingKeys.add(row.claimKey);
        const existingRow = existingMap.get(row.claimKey);
        let action: 'Insert' | 'Update' | 'Duplicate (Skip)' = 'Insert';
        if (existingRow) {
          const changed = haveClaimFieldsChanged(existingRow, {
            cisf_no: row.cisfNo,
            cisf_no_norm: row.cisfNoNorm,
            rank: row.rank,
            personnel_name: row.personnelName,
            amount_claimed: row.amountClaimed,
            amount_passed: row.amountPassed,
            account_hash: row.accountHash,
            claim_ref: row.claimRef,
            claim_status_override: row.claimStatusOverride,
            remarks: row.remarks,
            hospital_name: row.hospitalName,
          });
          if (changed) {
            action = 'Update';
            willUpdateCount += 1;
          } else {
            action = 'Duplicate (Skip)';
            willSkipDuplicateCount += 1;
            duplicateRejectedPreview.push({
              rowNumber: row.sourceRow,
              cisfNo: row.cisfNo,
              name: row.personnelName,
              reason: 'Duplicate record — already exists in shared Claim Register (will be skipped)',
            });
          }
        } else {
          willInsertCount += 1;
        }

        return {
          sourceRow: row.sourceRow,
          cisfNo: row.cisfNo,
          rank: row.rank,
          name: row.personnelName,
          amountClaimed: row.amountClaimed,
          amountPassed: row.amountPassed,
          amountPending: roundCurrency(Math.max(0, row.amountClaimed - row.amountPassed)),
          claimStatus: row.derivedStatus,
          claimRef: row.claimRef,
          maskedAccount: row.maskedAccount,
          action,
        };
      });

      let willRemoveCount = 0;
      if (importMode === 'replace' && existingMap.size > 0) {
        for (const existingKey of existingMap.keys()) {
          if (!incomingKeys.has(existingKey)) willRemoveCount += 1;
        }
      }

      const warnings = [...parsed.warnings];
      if (willSkipDuplicateCount > 0) {
        warnings.push(
          `${willSkipDuplicateCount} record(s) already exist unchanged in the shared Claim Register and will be skipped without duplicating totals.`
        );
      }

      const combinedRejected = [...parsed.rejectedRows, ...duplicateRejectedPreview].sort(
        (a, b) => a.rowNumber - b.rowNumber
      );

      res.json({
        ok: true,
        fileName: cleanName,
        mode: importMode,
        totalRows: parsed.totalDataRows,
        validCount: scopedRows.length,
        rejectedCount: parsed.rejectedRows.length + willSkipDuplicateCount,
        duplicateCount: parsed.duplicateCount + willSkipDuplicateCount,
        willInsertCount,
        willUpdateCount,
        willSkipDuplicateCount,
        willRemoveCount,
        warnings,
        previewTruncated: scopedRows.length > 150,
        previewRows: previewRows.slice(0, 150),
        rejectedRows: combinedRejected.slice(0, 200),
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Unable to parse Excel file.',
      });
    }
  };

  // ---------- SHARED IMPORT HANDLER (ADMIN & USER SCOPED) ----------
  const handleImportRequest = async (
    req: ClaimPortalAuthedRequest,
    res: Response,
    forceUserScope: boolean
  ) => {
    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(503).json({
        error: 'SUPABASE_SERVICE_ROLE_KEY is required on the server to import medical claims.',
      });
      return;
    }

    try {
      const { fileName, fileBase64, mode } = req.body as {
        fileName?: string;
        fileBase64?: string;
        mode?: ClaimImportMode;
      };

      const cleanName = String(fileName || '').trim();
      const importMode: ClaimImportMode = mode === 'replace' ? 'replace' : 'update';
      const b64 = String(fileBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();

      if (!cleanName || !b64) {
        res.status(400).json({ error: 'Excel file name and file payload are required.' });
        return;
      }

      const buffer = Buffer.from(b64, 'base64');
      if (buffer.length === 0 || buffer.length > 20 * 1024 * 1024) {
        res.status(400).json({ error: 'Excel file size must be between 1 byte and 20 MB.' });
        return;
      }

      const scope = buildClaimUploadScope(req.sbAuth!, forceUserScope);
      let parsed: ParsedClaimExcelResult;
      try {
        parsed = parseMedicalClaimsExcel(buffer, cleanName, serviceRoleKey);
      } catch (parseErr) {
        res.status(400).json({
          error:
            parseErr instanceof Error
              ? parseErr.message
              : 'Unable to parse uploaded Excel file.',
        });
        return;
      }
      if (parsed.validRows.length === 0) {
        res.status(400).json({
          error:
            parsed.rejectedRows.length > 0
              ? 'All rows failed validation. Existing claim records remain unchanged.'
              : 'No valid claim records found in the uploaded Excel file.',
          rejectedRows: parsed.rejectedRows.slice(0, 100),
        });
        return;
      }

      const batchId = `claim_batch_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const safeFileName = cleanName.replace(/[^a-zA-Z0-9._-]/g, '_');

      // Best-effort private Storage archival (folder scoped to uploader UID)
      let storagePath: string | null = null;
      try {
        const objectPath = `${scope.uid}/${batchId}_${safeFileName}`;
        const contentType = cleanName.toLowerCase().endsWith('.xls')
          ? 'application/vnd.ms-excel'
          : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
        const { error: uploadErr } = await admin.storage
          .from('claim-excels')
          .upload(objectPath, buffer, {
            contentType,
            upsert: false,
          });
        if (!uploadErr) {
          storagePath = objectPath;
        }
      } catch {
        storagePath = null;
      }

      const allNormalizedRows = parsed.validRows.map((r) => ({
        claim_key: scopeClaimKeyForOwner(r.claimKey, scope),
        cisf_no: r.cisfNo,
        cisf_no_norm: r.cisfNoNorm,
        rank: r.rank,
        personnel_name: r.personnelName,
        amount_claimed: r.amountClaimed,
        amount_passed: r.amountPassed,
        account_hash: r.accountHash,
        claim_ref: r.claimRef,
        claim_status_override: r.claimStatusOverride,
        remarks: r.remarks,
        hospital_name: r.hospitalName,
        source_row: r.sourceRow,
      }));

      // Serialize concurrent imports with async mutex + DB-level transaction lock
      const importResult = await withClaimWriteLock(async () => {
        await ensureSharedRegisterDeduplicated(admin);

        const existingStore = await loadAllExistingClaimsMap(admin);
        const rowsToInsert: typeof allNormalizedRows = [];
        const rowsToUpdate: typeof allNormalizedRows = [];
        const skippedDuplicates: RejectedClaimRow[] = [];

        for (const r of allNormalizedRows) {
          const prev = existingStore.byKey.get(r.claim_key);
          if (!prev) {
            rowsToInsert.push(r);
          } else if (haveClaimFieldsChanged(prev, r)) {
            rowsToUpdate.push(r);
          } else {
            skippedDuplicates.push({
              rowNumber: r.source_row,
              cisfNo: r.cisf_no,
              name: r.personnel_name,
              reason: 'Duplicate record — already exists in shared Claim Register (skipped)',
            });
          }
        }

        const totalRejectedCount = parsed.rejectedRows.length + skippedDuplicates.length;
        const totalDuplicateCount = parsed.duplicateCount + skippedDuplicates.length;
        const combinedRejectedRows = [...parsed.rejectedRows, ...skippedDuplicates].sort(
          (a, b) => a.rowNumber - b.rowNumber
        );
        const errorSummarySlice = combinedRejectedRows.slice(0, 50);

        let importedCount = rowsToInsert.length;
        let updatedCount = rowsToUpdate.length;
        let finalRejectedCount = totalRejectedCount;
        let finalDuplicateCount = totalDuplicateCount;

        // In update mode, only send new/changed rows to RPC so unchanged duplicates are never touched.
        // In replace mode, send all normalized rows so Postgres deletes stale records outside the uploaded set
        // and performs SQL-level diffing & skipping inside pg_advisory_xact_lock.
        const rpcInputRows = importMode === 'replace' ? allNormalizedRows : [...rowsToInsert, ...rowsToUpdate];
        const rpcBaseRejected =
          importMode === 'replace' ? parsed.rejectedRows.length : totalRejectedCount;
        const rpcBaseDuplicate =
          importMode === 'replace' ? parsed.duplicateCount : totalDuplicateCount;
        const rpcBaseErrorSummary =
          importMode === 'replace' ? parsed.rejectedRows.slice(0, 50) : errorSummarySlice;

        let { data: rpcData, error: rpcErr } = await admin.rpc('import_medical_claims_batch', {
          p_batch_id: batchId,
          p_mode: importMode,
          p_file_name: cleanName,
          p_storage_path: storagePath,
          p_imported_by: scope.username,
          p_total_rows: parsed.totalDataRows,
          p_rejected_count: rpcBaseRejected,
          p_duplicate_count: rpcBaseDuplicate,
          p_error_summary: rpcBaseErrorSummary,
          p_rows: rpcInputRows,
          p_owner_user_id: scope.uploadedByUserId,
          p_owner_scope: scope.ownerScope,
        });

        // Backward compatibility if older 10-arg SQL RPC is deployed
        if (rpcErr && scope.mode === 'admin' && isRpcMissingError(rpcErr)) {
          const legacyRpc = await admin.rpc('import_medical_claims_batch', {
            p_batch_id: batchId,
            p_mode: importMode,
            p_file_name: cleanName,
            p_storage_path: storagePath,
            p_imported_by: scope.username,
            p_total_rows: parsed.totalDataRows,
            p_rejected_count: rpcBaseRejected,
            p_duplicate_count: rpcBaseDuplicate,
            p_error_summary: rpcBaseErrorSummary,
            p_rows: rpcInputRows,
          });
          rpcData = legacyRpc.data;
          rpcErr = legacyRpc.error;
        }

        if (!rpcErr && rpcData) {
          const resObj = rpcData as {
            diff_version?: number;
            imported_count?: number;
            updated_count?: number;
            rejected_count?: number;
            duplicate_count?: number;
          };
          if (Number(resObj.diff_version) >= 2) {
            importedCount = Number(resObj.imported_count) || 0;
            updatedCount = Number(resObj.updated_count) || 0;
            finalRejectedCount = Number(resObj.rejected_count) ?? totalRejectedCount;
            finalDuplicateCount = Number(resObj.duplicate_count) ?? totalDuplicateCount;
          } else {
            // Legacy RPC ran without diff_version=2: fix up history counts so duplicates are never reported as inserted/updated
            importedCount = rowsToInsert.length;
            updatedCount = rowsToUpdate.length;
            finalRejectedCount = totalRejectedCount;
            finalDuplicateCount = totalDuplicateCount;
            await admin
              .from('claim_import_history')
              .update({
                imported_count: importedCount,
                updated_count: updatedCount,
                rejected_count: finalRejectedCount,
                duplicate_count: finalDuplicateCount,
                status: finalRejectedCount > 0 ? 'Partial' : 'Success',
                error_summary: errorSummarySlice,
              })
              .eq('id', batchId);
          }
        } else if (isRpcMissingError(rpcErr) || isMissingClaimColumnOrTableError(rpcErr)) {
          if (existingStore.mode === 'fallback') {
            // Seamless shared fallback store inside user_work table (deduplicated & lock-serialized)
            const nowIso = new Date().toISOString();
            const bucketMap = new Map<string, Array<Record<string, unknown>>>();
            for (const b of existingStore.fallbackBuckets) {
              const norm = normalizeCisfNo(
                String(b.content?.cisfNoNorm || b.id.split('::cisf::').pop() || '')
              );
              const existingArr = bucketMap.get(norm) || [];
              bucketMap.set(norm, [...existingArr, ...(Array.isArray(b.content?.claims) ? b.content.claims : [])]);
            }

            if (importMode === 'replace') {
              const groupedNext = new Map<string, Array<Record<string, unknown>>>();
              for (const r of allNormalizedRows) {
                const prev = existingStore.byKey.get(r.claim_key);
                const record =
                  prev && !haveClaimFieldsChanged(prev, r)
                    ? {
                        ...prev,
                        cisf_no_norm: r.cisf_no_norm,
                        owner_scope: scope.ownerScope,
                      }
                    : {
                        id: (prev?.id as string) || deterministicFallbackUuid(r.claim_key),
                        ...r,
                        batch_id: batchId,
                        owner_scope: scope.ownerScope,
                        uploaded_by_user_id: scope.uploadedByUserId,
                        created_at: (prev?.created_at as string) || nowIso,
                        updated_at: nowIso,
                      };
                const arr = groupedNext.get(r.cisf_no_norm) || [];
                arr.push(record);
                groupedNext.set(r.cisf_no_norm, arr);
              }

              const oldIds = existingStore.fallbackBuckets.map((b) => b.id);
              const nextIds = new Set<string>();
              const upsertRows: Array<Record<string, unknown>> = [];
              for (const [cisfNorm, claims] of groupedNext.entries()) {
                const rowId = `${WORK_CLAIM_PREFIX}${cisfNorm}`;
                nextIds.add(rowId);
                upsertRows.push({
                  id: rowId,
                  user_id: scope.uid,
                  title: '__CLAIM_PORTAL_CLAIMS__',
                  content: { cisfNoNorm: cisfNorm, ownerScope: scope.ownerScope, claims },
                });
              }
              for (let i = 0; i < upsertRows.length; i += 100) {
                const { error: upErr } = await admin
                  .from('user_work')
                  .upsert(upsertRows.slice(i, i + 100), { onConflict: 'id' });
                if (upErr) throw upErr;
              }
              const toDelete = oldIds.filter((id) => !nextIds.has(id));
              for (let i = 0; i < toDelete.length; i += 100) {
                await admin.from('user_work').delete().in('id', toDelete.slice(i, i + 100));
              }
            } else {
              const changedOrNew = [...rowsToInsert, ...rowsToUpdate];
              const groupedChanged = new Map<string, Array<Record<string, unknown>>>();
              for (const r of changedOrNew) {
                const arr = groupedChanged.get(r.cisf_no_norm) || [];
                arr.push({
                  id: deterministicFallbackUuid(r.claim_key),
                  ...r,
                  batch_id: batchId,
                  owner_scope: scope.ownerScope,
                  uploaded_by_user_id: scope.uploadedByUserId,
                  created_at: nowIso,
                  updated_at: nowIso,
                });
                groupedChanged.set(r.cisf_no_norm, arr);
              }

              const upsertRows: Array<Record<string, unknown>> = [];
              for (const [cisfNorm, deltaClaims] of groupedChanged.entries()) {
                const existingClaims = bucketMap.get(cisfNorm) || [];
                const byKey = new Map<string, Record<string, unknown>>();
                for (const ec of existingClaims) {
                  if (ec.claim_key) byKey.set(String(ec.claim_key), ec);
                }
                for (const nc of deltaClaims) {
                  const k = String(nc.claim_key);
                  const prev = byKey.get(k);
                  byKey.set(
                    k,
                    prev
                      ? {
                          ...prev,
                          ...nc,
                          id: prev.id || nc.id,
                          created_at: prev.created_at || nowIso,
                          updated_at: nowIso,
                        }
                      : nc
                  );
                }
                upsertRows.push({
                  id: `${scope.workClaimPrefix}${cisfNorm}`,
                  user_id: scope.uid,
                  title: '__CLAIM_PORTAL_CLAIMS__',
                  content: {
                    cisfNoNorm: cisfNorm,
                    ownerScope: scope.ownerScope,
                    claims: Array.from(byKey.values()),
                  },
                });
              }

              for (let i = 0; i < upsertRows.length; i += 100) {
                const { error: upErr } = await admin
                  .from('user_work')
                  .upsert(upsertRows.slice(i, i + 100), { onConflict: 'id' });
                if (upErr) throw upErr;
              }
            }

            await admin.from('user_work').upsert(
              {
                id: `${scope.workHistoryPrefix}${batchId}`,
                user_id: scope.uid,
                title: '__CLAIM_PORTAL_HISTORY__',
                content: {
                  id: batchId,
                  file_name: cleanName,
                  import_mode: importMode,
                  storage_path: storagePath,
                  total_rows: parsed.totalDataRows,
                  imported_count: importedCount,
                  updated_count: updatedCount,
                  rejected_count: finalRejectedCount,
                  duplicate_count: finalDuplicateCount,
                  imported_by: scope.username,
                  owner_scope: scope.ownerScope,
                  uploaded_by_user_id: scope.uploadedByUserId,
                  status: finalRejectedCount > 0 ? 'Partial' : 'Success',
                  error_summary: errorSummarySlice,
                  created_at: nowIso,
                },
              },
              { onConflict: 'id' }
            );
          } else {
            // Staged rollback-safe fallback directly against medical_claims table
            const deltaRows = [...rowsToInsert, ...rowsToUpdate].map((r) => ({
              ...r,
              batch_id: batchId,
              uploaded_by_user_id: scope.uploadedByUserId,
              owner_scope: scope.ownerScope,
            }));

            if (importMode === 'replace') {
              const incomingKeySet = new Set(allNormalizedRows.map((r) => r.claim_key));
              const staleIdsToDelete: string[] = [];
              for (const [exKey, exRow] of existingStore.byKey.entries()) {
                if (!incomingKeySet.has(exKey) && exRow.id) {
                  staleIdsToDelete.push(String(exRow.id));
                }
              }

              try {
                for (let i = 0; i < deltaRows.length; i += 250) {
                  const chunk = deltaRows.slice(i, i + 250);
                  let { error: upErr } = await admin
                    .from('medical_claims')
                    .upsert(chunk, { onConflict: 'claim_key' });
                  if (upErr && isMissingClaimColumnOrTableError(upErr)) {
                    const legacyChunk = chunk.map(
                      ({ uploaded_by_user_id: _u, owner_scope: _o, ...rest }) => rest
                    );
                    const retryUp = await admin
                      .from('medical_claims')
                      .upsert(legacyChunk, { onConflict: 'claim_key' });
                    upErr = retryUp.error;
                  }
                  if (upErr) throw upErr;
                }

                for (let i = 0; i < staleIdsToDelete.length; i += 250) {
                  const { error: delErr } = await admin
                    .from('medical_claims')
                    .delete()
                    .in('id', staleIdsToDelete.slice(i, i + 250));
                  if (delErr) throw delErr;
                }
              } catch (stageErr) {
                const newlyInsertedKeys = rowsToInsert.map((r) => r.claim_key);
                for (let i = 0; i < newlyInsertedKeys.length; i += 250) {
                  await admin
                    .from('medical_claims')
                    .delete()
                    .in('claim_key', newlyInsertedKeys.slice(i, i + 250));
                }
                throw stageErr;
              }
            } else {
              for (let i = 0; i < deltaRows.length; i += 250) {
                const chunk = deltaRows.slice(i, i + 250);
                let { error: upErr } = await admin
                  .from('medical_claims')
                  .upsert(chunk, { onConflict: 'claim_key' });
                if (upErr && isMissingClaimColumnOrTableError(upErr)) {
                  const legacyChunk = chunk.map(
                    ({ uploaded_by_user_id: _u, owner_scope: _o, ...rest }) => rest
                  );
                  const retryUp = await admin
                    .from('medical_claims')
                    .upsert(legacyChunk, { onConflict: 'claim_key' });
                  upErr = retryUp.error;
                }
                if (upErr) throw upErr;
              }
            }

            const histInsertPayload = {
              id: batchId,
              file_name: cleanName,
              import_mode: importMode,
              storage_path: storagePath,
              total_rows: parsed.totalDataRows,
              imported_count: importedCount,
              updated_count: updatedCount,
              rejected_count: finalRejectedCount,
              duplicate_count: finalDuplicateCount,
              imported_by: scope.username,
              status: finalRejectedCount > 0 ? 'Partial' : 'Success',
              error_summary: errorSummarySlice,
              uploaded_by_user_id: scope.uploadedByUserId,
              owner_scope: scope.ownerScope,
            };
            const { error: histInsErr } = await admin
              .from('claim_import_history')
              .insert(histInsertPayload);
            if (histInsErr && isMissingClaimColumnOrTableError(histInsErr)) {
              await admin.from('claim_import_history').insert({
                id: batchId,
                file_name: cleanName,
                import_mode: importMode,
                storage_path: storagePath,
                total_rows: parsed.totalDataRows,
                imported_count: importedCount,
                updated_count: updatedCount,
                rejected_count: finalRejectedCount,
                duplicate_count: finalDuplicateCount,
                imported_by: scope.username,
                status: finalRejectedCount > 0 ? 'Partial' : 'Success',
                error_summary: errorSummarySlice,
              });
            }
          }
        } else if (rpcErr) {
          throw rpcErr;
        }

        return {
          importedCount,
          updatedCount,
          rejectedCount: finalRejectedCount,
          duplicateCount: finalDuplicateCount,
          combinedRejectedRows,
        };
      });

      const warnings = [...parsed.warnings];
      if (importResult.duplicateCount > 0) {
        warnings.push(
          `${importResult.duplicateCount} duplicate record(s) already existed in the shared Claim Register and were skipped.`
        );
      }

      await admin.from('audit_logs').insert({
        user_id: scope.uid,
        username: scope.username,
        action: 'CLAIM_EXCEL_IMPORT',
        details: `[${scope.mode.toUpperCase()}] Imported ${cleanName} (${importMode}): ${importResult.importedCount} inserted, ${importResult.updatedCount} updated, ${importResult.rejectedCount} rejected (${importResult.duplicateCount} duplicates skipped)`,
        device: 'Web Browser',
      });

      res.json({
        ok: true,
        batchId,
        fileName: cleanName,
        mode: importMode,
        totalRows: parsed.totalDataRows,
        importedCount: importResult.importedCount,
        updatedCount: importResult.updatedCount,
        rejectedCount: importResult.rejectedCount,
        duplicateCount: importResult.duplicateCount,
        storageSaved: Boolean(storagePath),
        warnings,
        rejectedRows: importResult.combinedRejectedRows.slice(0, 200),
        historyEntry: {
          id: batchId,
          fileName: cleanName,
          importMode,
          storageSaved: Boolean(storagePath),
          totalRows: parsed.totalDataRows,
          importedCount: importResult.importedCount,
          updatedCount: importResult.updatedCount,
          rejectedCount: importResult.rejectedCount,
          duplicateCount: importResult.duplicateCount,
          importedBy: scope.username,
          status: importResult.rejectedCount > 0 ? 'Partial' : 'Success',
          createdAt: new Date().toISOString(),
        },
      });
    } catch (err) {
      console.error('Claim Excel import error:', err);
      res.status(500).json({
        error: 'Failed to import medical claims. Existing records were preserved.',
      });
    }
  };

  // ---------- SHARED HISTORY & STATS HANDLER (ADMIN & USER SCOPED) ----------
  const handleHistoryRequest = async (
    req: ClaimPortalAuthedRequest,
    res: Response,
    forceUserScope: boolean
  ) => {
    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(503).json({
        error: 'SUPABASE_SERVICE_ROLE_KEY is required to view claim import history.',
      });
      return;
    }

    const scope = buildClaimUploadScope(req.sbAuth!, forceUserScope);

    try {
      await ensureSharedRegisterDeduplicated(admin);

      // All authenticated users & admins view complete shared upload history & deduplicated portal claim totals
      const [{ data: histRows, error: histErr }, primaryAgg] = await Promise.all([
        admin
          .from('claim_import_history')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(100),
        fetchAllPrimaryMedicalClaims(admin, 'cisf_no_norm, amount_claimed, amount_passed').catch(
          (err) => ({ rows: [], tableMissing: isMissingClaimColumnOrTableError(err) })
        ),
      ]);

      if (isMissingClaimColumnOrTableError(histErr) || primaryAgg.tableMissing) {
        const [histWork, claimBuckets] = await Promise.all([
          Promise.all([
            admin
              .from('user_work')
              .select('content, created_at')
              .like('id', `${WORK_HISTORY_PREFIX}%`)
              .order('created_at', { ascending: false })
              .limit(100),
            admin
              .from('user_work')
              .select('content, created_at')
              .like('id', `${WORK_USER_ROOT_PREFIX}%::history::%`)
              .order('created_at', { ascending: false })
              .limit(100),
          ]).then(([a, b]) =>
            [...(a.data || []), ...(b.data || [])]
              .sort((x, y) => {
                const cx = String((x.content as { created_at?: string })?.created_at || x.created_at || '');
                const cy = String((y.content as { created_at?: string })?.created_at || y.created_at || '');
                return cy.localeCompare(cx);
              })
              .slice(0, 100)
          ),
          Promise.all([
            fallbackLoadClaimBuckets(admin, WORK_CLAIM_PREFIX),
            fallbackLoadClaimBuckets(admin, `${WORK_USER_ROOT_PREFIX}%::cisf::`),
          ]).then(([adminBuckets, userBuckets]) => [...adminBuckets, ...userBuckets]),
        ]);

        const uniquePersonnelSet = new Set<string>();
        const seenClaimKeys = new Set<string>();
        let totalClaims = 0;
        let totalClaimed = 0;
        let totalPassed = 0;
        for (const bucket of claimBuckets) {
          const claims = Array.isArray(bucket.content?.claims) ? bucket.content.claims : [];
          if (claims.length > 0) {
            uniquePersonnelSet.add(
              normalizeCisfNo(
                String(bucket.content?.cisfNoNorm || bucket.id.split('::cisf::').pop() || '')
              )
            );
          }
          for (const r of claims) {
            const k = String(r.claim_key || r.id || '');
            if (k && seenClaimKeys.has(k)) continue;
            if (k) seenClaimKeys.add(k);
            totalClaims += 1;
            totalClaimed = roundCurrency(totalClaimed + (Number(r.amount_claimed) || 0));
            totalPassed = roundCurrency(totalPassed + (Number(r.amount_passed) || 0));
          }
        }

        res.json({
          ok: true,
          scope: scope.mode,
          history: (histWork || []).map((row: Record<string, unknown>) => {
            const h = (row.content || {}) as Record<string, unknown>;
            return {
              id: String(h.id || ''),
              fileName: String(h.file_name || ''),
              importMode: h.import_mode === 'replace' ? 'replace' : 'update',
              storageSaved: Boolean(h.storage_path),
              totalRows: Number(h.total_rows) || 0,
              importedCount: Number(h.imported_count) || 0,
              updatedCount: Number(h.updated_count) || 0,
              rejectedCount: Number(h.rejected_count) || 0,
              duplicateCount: Number(h.duplicate_count) || 0,
              importedBy: String(h.imported_by || ''),
              status: String(h.status || 'Success'),
              errorSummary: Array.isArray(h.error_summary) ? h.error_summary : [],
              createdAt: String(h.created_at || row.created_at || ''),
            };
          }),
          stats: {
            totalClaims,
            uniquePersonnel: uniquePersonnelSet.size,
            totalClaimed,
            totalPassed,
            totalPending: roundCurrency(Math.max(0, totalClaimed - totalPassed)),
          },
        });
        return;
      }

      if (histErr) throw histErr;

      const uniquePersonnelSet = new Set<string>();
      let totalClaimed = 0;
      let totalPassed = 0;
      for (const r of primaryAgg.rows) {
        uniquePersonnelSet.add(normalizeCisfNo(String(r.cisf_no_norm || '')));
        totalClaimed = roundCurrency(totalClaimed + (Number(r.amount_claimed) || 0));
        totalPassed = roundCurrency(totalPassed + (Number(r.amount_passed) || 0));
      }

      res.json({
        ok: true,
        scope: scope.mode,
        history: (histRows || []).map((h: Record<string, unknown>) => ({
          id: String(h.id || ''),
          fileName: String(h.file_name || ''),
          importMode: h.import_mode === 'replace' ? 'replace' : 'update',
          storageSaved: Boolean(h.storage_path),
          totalRows: Number(h.total_rows) || 0,
          importedCount: Number(h.imported_count) || 0,
          updatedCount: Number(h.updated_count) || 0,
          rejectedCount: Number(h.rejected_count) || 0,
          duplicateCount: Number(h.duplicate_count) || 0,
          importedBy: String(h.imported_by || ''),
          status: String(h.status || 'Success'),
          errorSummary: Array.isArray(h.error_summary) ? h.error_summary : [],
          createdAt: String(h.created_at || ''),
        })),
        stats: {
          totalClaims: primaryAgg.rows.length,
          uniquePersonnel: uniquePersonnelSet.size,
          totalClaimed,
          totalPassed,
          totalPending: roundCurrency(Math.max(0, totalClaimed - totalPassed)),
        },
      });
    } catch (err) {
      console.error('Claim import history error:', err);
      res.status(500).json({
        error: 'Unable to load claim import history.',
      });
    }
  };

  // ---------- ADMIN CLAIM REGISTER ENDPOINTS ----------
  app.post(
    '/api/admin/claims/preview',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      await handlePreviewRequest(req, res, false);
    }
  );

  app.post(
    '/api/admin/claims/import',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      await handleImportRequest(req, res, false);
    }
  );

  app.get(
    '/api/admin/claims/history',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      await handleHistoryRequest(req, res, false);
    }
  );

  // Admin: on-demand safe deduplication of shared Claim Register
  app.post(
    '/api/admin/claims/deduplicate',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({
          error: 'SUPABASE_SERVICE_ROLE_KEY is required to deduplicate claim records.',
        });
        return;
      }

      try {
        const result = await withClaimWriteLock(() => deduplicateSharedClaimRegister(admin));
        await admin.from('audit_logs').insert({
          user_id: req.sbAuth!.uid,
          username: req.sbAuth!.profile.username,
          action: 'CLAIM_REGISTER_DEDUPLICATED',
          details: `Admin deduplicated shared Claim Register: primaryRemoved=${result.primaryDuplicatesRemoved}, primaryNormalized=${result.primaryKeysNormalized}, fallbackRemoved=${result.fallbackDuplicatesRemoved}`,
          device: 'Web Browser',
        });
        res.json({ ok: true, ...result });
      } catch (err) {
        console.error('Claim register deduplicate error:', err);
        res.status(500).json({ error: 'Unable to deduplicate shared Claim Register.' });
      }
    }
  );

  // Admin: delete/manage any upload batch & its imported claim records
  app.delete(
    '/api/admin/claims/history/:batchId',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      const batchId = String(req.params.batchId || '').trim();
      if (!batchId) {
        res.status(400).json({ error: 'Upload batch ID is required.' });
        return;
      }

      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({
          error: 'SUPABASE_SERVICE_ROLE_KEY is required to manage claim uploads.',
        });
        return;
      }

      try {
        await withClaimWriteLock(async () => {
          const { error: delClaimsErr } = await admin
            .from('medical_claims')
            .delete()
            .eq('batch_id', batchId);
          const { error: delHistErr } = await admin
            .from('claim_import_history')
            .delete()
            .eq('id', batchId);

          if (isMissingClaimTableError(delClaimsErr) || isMissingClaimTableError(delHistErr)) {
            // Remove batch from fallback user_work store cleanly
            const [histRowsRes, allClaimBuckets] = await Promise.all([
              admin
                .from('user_work')
                .select('id, content')
                .or(`id.eq.${WORK_HISTORY_PREFIX}${batchId},id.like.${WORK_USER_ROOT_PREFIX}%::history::${batchId}`),
              Promise.all([
                fallbackLoadClaimBuckets(admin, WORK_CLAIM_PREFIX),
                fallbackLoadClaimBuckets(admin, `${WORK_USER_ROOT_PREFIX}%::cisf::`),
              ]).then(([a, b]) => [...a, ...b]),
            ]);

            const histIds = (histRowsRes.data || []).map((r: { id: string }) => r.id);
            if (histIds.length > 0) {
              await admin.from('user_work').delete().in('id', histIds);
            }

            for (const bucket of allClaimBuckets) {
              const claims = Array.isArray(bucket.content?.claims) ? bucket.content.claims : [];
              const remaining = claims.filter((c) => String(c.batch_id || '') !== batchId);
              if (remaining.length !== claims.length) {
                if (remaining.length === 0) {
                  await admin.from('user_work').delete().eq('id', bucket.id);
                } else {
                  await admin
                    .from('user_work')
                    .update({ content: { ...bucket.content, claims: remaining } })
                    .eq('id', bucket.id);
                }
              }
            }
          } else {
            if (delClaimsErr) throw delClaimsErr;
            if (delHistErr) throw delHistErr;
          }
        });

        await admin.from('audit_logs').insert({
          user_id: req.sbAuth!.uid,
          username: req.sbAuth!.profile.username,
          action: 'CLAIM_BATCH_DELETED',
          details: `Admin deleted claim upload batch ${batchId}`,
          device: 'Web Browser',
        });

        res.json({ ok: true, batchId });
      } catch (err) {
        console.error('Delete claim batch error:', err);
        res.status(500).json({ error: 'Unable to delete claim upload batch.' });
      }
    }
  );

  // ---------- AUTHENTICATED USER & SHARED CLAIM REGISTER ENDPOINTS ----------
  app.post(
    '/api/claims/register/preview',
    setNoStore,
    requireSupabaseAuth,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      await handlePreviewRequest(req, res, req.sbAuth!.profile.role !== 'admin');
    }
  );

  app.post(
    '/api/claims/register/import',
    setNoStore,
    requireSupabaseAuth,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      await handleImportRequest(req, res, req.sbAuth!.profile.role !== 'admin');
    }
  );

  app.get(
    '/api/claims/register/history',
    setNoStore,
    requireSupabaseAuth,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      await handleHistoryRequest(req, res, req.sbAuth!.profile.role !== 'admin');
    }
  );

  // Helper: fetch claims for a normalized CISF No. from primary medical_claims table + fallback store
  async function loadClaimsForCisf(
    admin: SupabaseClient,
    normCisf: string
  ): Promise<Array<Record<string, unknown>>> {
    await ensureSharedRegisterDeduplicated(admin);

    const [primaryRes, fallbackRows] = await Promise.all([
      admin
        .from('medical_claims')
        .select('*')
        .eq('cisf_no_norm', normCisf)
        .order('source_row', { ascending: true })
        .order('created_at', { ascending: true }),
      fallbackQueryClaimsByCisf(admin, normCisf).catch(() => [] as Array<Record<string, unknown>>),
    ]);

    if (!primaryRes.error) {
      const list = (primaryRes.data || []) as Array<Record<string, unknown>>;
      if (list.length === 0) return fallbackRows;
      if (fallbackRows.length === 0) return list;
      const seenKeys = new Set(list.map((r) => String(r.claim_key || r.id || '')));
      const merged = [...list];
      for (const fr of fallbackRows) {
        const key = String(fr.claim_key || fr.id || '');
        if (!key || !seenKeys.has(key)) merged.push(fr);
      }
      return merged;
    }

    if (isMissingClaimTableError(primaryRes.error)) {
      return fallbackRows;
    }

    const { data: retryRows, error: retryErr } = await admin
      .from('medical_claims')
      .select('*')
      .eq('cisf_no_norm', normCisf);

    if (!retryErr) {
      const sorted = ((retryRows || []) as Array<Record<string, unknown>>).sort(
        (a, b) => (Number(a.source_row) || 0) - (Number(b.source_row) || 0)
      );
      return sorted.length > 0 ? sorted : fallbackRows;
    }

    throw primaryRes.error;
  }

  // ---------- PUBLIC PERSONNEL VERIFICATION ("Check Your Medical Claim Status") ----------
  app.post('/api/claims/verify', setNoStore, async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    const ipCheck = checkRateLimit(verifyIpWindow, ip, VERIFY_MAX_PER_IP, VERIFY_WINDOW_MS, true);
    if (!ipCheck.allowed) {
      res.status(429).json({
        error: `Too many verification requests. Please try again after ${Math.ceil(
          ipCheck.retryAfterSeconds / 60
        )} minute(s).`,
        retryAfterSeconds: ipCheck.retryAfterSeconds,
      });
      return;
    }

    const { cisfNo, accountNo } = req.body as { cisfNo?: string; accountNo?: string };
    const cleanCisf = String(cisfNo ?? '').trim();
    const cleanAccount = String(accountNo ?? '').trim();

    if (!/^\d{9}$/.test(cleanCisf) || !/^\d{11}$/.test(cleanAccount)) {
      res.status(400).json({ error: 'Invalid CISF No. or Account No.' });
      return;
    }

    const normCisf = cleanCisf;
    const normAccount = cleanAccount;

    const failKey = `${ip}:${normCisf}`;
    const failCheck = checkRateLimit(
      verifyFailWindow,
      failKey,
      VERIFY_MAX_FAILED_PER_KEY,
      VERIFY_WINDOW_MS,
      false
    );
    if (!failCheck.allowed) {
      res.status(429).json({
        error: `Too many failed verification attempts. Please wait ${Math.ceil(
          failCheck.retryAfterSeconds / 60
        )} minute(s) before trying again.`,
        retryAfterSeconds: failCheck.retryAfterSeconds,
      });
      return;
    }

    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(503).json({
        error: 'Claim verification service is temporarily unavailable.',
      });
      return;
    }

    try {
      const primaryAccountHash = hashAccountNo(normCisf, normAccount, serviceRoleKey);
      const rows = await loadClaimsForCisf(admin, normCisf);

      let activeMatchHash = primaryAccountHash;
      let matchedRows = rows.filter((r) =>
        constantTimeHexEqual(String(r.account_hash || ''), primaryAccountHash)
      );

      // Preserve verification compatibility for existing claim rows hashed prior to adding CLAIM_HASH_SECRET
      const cleanSvcKey = cleanEnvValue(serviceRoleKey);
      if (matchedRows.length === 0 && cleanSvcKey && cleanSvcKey !== getClaimHashSecret(serviceRoleKey)) {
        const legacyAccountHash = hashAccountNoWithSecret(normCisf, normAccount, cleanSvcKey);
        const legacyMatches = rows.filter((r) =>
          constantTimeHexEqual(String(r.account_hash || ''), legacyAccountHash)
        );
        if (legacyMatches.length > 0) {
          matchedRows = legacyMatches;
          activeMatchHash = legacyAccountHash;
        }
      }

      if (matchedRows.length === 0) {
        recordFailedAttempt(failKey);
        res.status(404).json({
          error: 'Record Not Found. Please Contact Your Unit Administrator.',
        });
        return;
      }

      clearFailedAttempts(failKey);

      const { token, expiresAt } = signClaimSessionToken(
        normCisf,
        activeMatchHash,
        serviceRoleKey
      );
      const { personnel, summary, claims } = summarizeClaimsForClient(matchedRows);

      res.json({
        ok: true,
        sessionToken: token,
        expiresAt,
        ttlSeconds: CLAIM_SESSION_TTL_SECONDS,
        personnel,
        summary,
        claims,
      });
    } catch (err) {
      console.error('Claim verification error:', err);
      res.status(500).json({ error: 'Unable to verify claim details at this time.' });
    }
  });

  // ---------- PERSONNEL AUTHENTICATED CLAIM LIST & SUMMARY ----------
  app.get('/api/claims/me', setNoStore, async (req: Request, res: Response) => {
    const { url, serviceRoleKey } = getSupabaseEnv();
    const token = getBearerToken(req);
    const verified = verifyClaimSessionToken(token, serviceRoleKey);
    if (!verified) {
      res.status(401).json({
        error: 'Your verification session has expired or is invalid. Please verify again.',
      });
      return;
    }

    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(503).json({ error: 'Claim service is temporarily unavailable.' });
      return;
    }

    try {
      const allForCisf = await loadClaimsForCisf(admin, verified.sub);
      const rows = allForCisf.filter((r) =>
        constantTimeHexEqual(String(r.account_hash || ''), verified.ah)
      );

      if (rows.length === 0) {
        res.status(404).json({ error: 'No claim records found for the verified personnel.' });
        return;
      }

      const { personnel, summary, claims } = summarizeClaimsForClient(rows);

      res.json({
        ok: true,
        expiresAt: verified.exp,
        personnel,
        summary,
        claims,
      });
    } catch (err) {
      console.error('Claim me fetch error:', err);
      res.status(500).json({ error: 'Unable to fetch medical claim status.' });
    }
  });

  // ---------- PERSONNEL SINGLE CLAIM DETAIL (STRICTLY SCOPED TO SESSION) ----------
  app.get('/api/claims/me/:claimId', setNoStore, async (req: Request, res: Response) => {
    const { url, serviceRoleKey } = getSupabaseEnv();
    const token = getBearerToken(req);
    const verified = verifyClaimSessionToken(token, serviceRoleKey);
    if (!verified) {
      res.status(401).json({
        error: 'Your verification session has expired or is invalid. Please verify again.',
      });
      return;
    }

    const claimId = String(req.params.claimId || '').trim();
    if (!claimId) {
      res.status(400).json({ error: 'Claim ID is required.' });
      return;
    }

    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(503).json({ error: 'Claim service is temporarily unavailable.' });
      return;
    }

    try {
      const allForCisf = await loadClaimsForCisf(admin, verified.sub);
      const rows = allForCisf.filter((r) =>
        constantTimeHexEqual(String(r.account_hash || ''), verified.ah)
      );

      const idx = rows.findIndex((r) => String(r.id || '') === claimId);
      if (idx === -1) {
        res.status(404).json({ error: 'Claim record not found for your verified session.' });
        return;
      }

      const claim = formatClaimForClient(rows[idx], idx + 1);

      res.json({ ok: true, claim });
    } catch (err) {
      console.error('Claim detail fetch error:', err);
      res.status(500).json({ error: 'Unable to fetch claim details.' });
    }
  });
}
