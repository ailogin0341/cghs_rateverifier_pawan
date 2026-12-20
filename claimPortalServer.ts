import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Express, NextFunction, Request, Response } from 'express';
import * as XLSX from 'xlsx';
import type { SupabaseAuthContext } from './supabaseServer.ts';
import {
  computeClaimStatus,
  evaluateIndividualBillStatusAndAmounts,
  evaluatePortalClaimStatusAndAmounts,
  type BillPendingEvaluation,
  type DerivedClaimStatus,
} from './src/utils/claimStatus.ts';
import { paiseToRupees, toPaise } from './src/utils/currency.ts';
import {
  buildClaimIntegrityReport,
  buildExcelToDbReconciliation,
  matchExcelClaimsToDb,
  type ReconcileCanonicalClaimRecord,
} from './claimReconciliationEngine.ts';
import type {
  AdminReconciliationStateSnapshot,
  AdminReconciliationStatusResponse,
  BlockedClaimVerificationEntry,
  ClaimAnalyticsBreakdownItem,
  ClaimAnalyticsReconciliation,
  ClaimAnalyticsStatusKey,
  ClaimImportHistoryItem,
  ClaimIntegrityCheckReport,
  ClaimLockoutUnit,
  ClaimPersonnelInfo,
  ClaimPortalStats,
  ClaimRecoverRowsResponse,
  ClaimRecoveryEditableRow,
  ClaimUnlockAuditEntry,
  CoyMedicalClaimDetailItem,
  CoyMedicalClaimStatusResponse,
  CoyName,
  CoyPersonnelClaimStatus,
  CoyPersonnelClaimSummaryRow,
  ExcelReconciliationApplyRequest,
  ExcelReconciliationApplyResponse,
  ExcelReconciliationPreviewResponse,
  ManagementPendingClaimDetailRow,
  ManagementPendingDetailsResponse,
  ManagementPendingSubBreakdownItem,
  ManagementPendingSubType,
  MedicalClaimItem,
  MedicalClaimStatus,
  PendingBillStatus,
  PublicClaimAnalyticsResponse,
  PublicClaimSecuritySettings,
  PublicWriterPendingUnitSummary,
  UnitMedicalClaimStatusResponse,
  WriterClaimStatus,
  WriterReconciliationReviewItem,
  WriterReconciliationSummaryCounters,
  WriterReconciliationUncertaintyReason,
} from './src/types/cghs.ts';
import { WRITER_COY_OPTIONS } from './src/types/cghs.ts';
import {
  loadAllUnitNominalRollPersonnel,
  loadCoyNominalRollPersonnel,
  normalizeCisfNineDigitsStrict,
  normalizeCoyLabel,
  resolveUnitPersonnelCoyLabel,
  type NominalRollEntry,
} from './nominalRollServer.ts';
import { recordPortalAccessEvent } from './portalMonitoringServer.ts';
import { summarizeRejectedImportRows } from './claimRejectedAnalytics.ts';

export type ClaimImportMode = 'replace' | 'update';

export type { BillPendingEvaluation, DerivedClaimStatus, PendingBillStatus };
export { computeClaimStatus, evaluateIndividualBillStatusAndAmounts };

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
  subBillNo: string;
  cisfNo: string;
  cisfNoNorm: string;
  rank: string;
  personnelName: string;
  patientRelation: string;
  amountClaimed: number;
  amountPassed: number;
  accountHash: string;
  accountLast4Hash: string;
  maskedAccount: string;
  claimRef: string;
  claimStatusOverride: '' | DerivedClaimStatus;
  remarks: string;
  hospitalName: string;
  sourceRow: number;
  derivedStatus: DerivedClaimStatus;
  pendingStatus: PendingBillStatus;
  amountMismatchApproved?: boolean;
  exceptionApprovedBy?: string;
  exceptionApprovedAt?: string;
  exceptionReason?: string;
}

export type ClaimRejectionCategory =
  | 'missing_or_invalid'
  | 'needs_review'
  | 'duplicate'
  | 'conflict'
  | 'amount_mismatch';

export type ClaimRejectedDecision = 'valid_only' | 'include_rejected' | 'cancel';

export interface RejectedClaimRow {
  rowNumber: number;
  subBillNo?: string;
  cisfNo: string;
  rank?: string;
  name: string;
  patientRelation?: string;
  claimRef?: string;
  hospitalName?: string;
  amountClaimed?: number | string;
  amountPassed?: number | string;
  excessAmount?: number;
  remarks?: string;
  reason: string;
  suggestedCorrection?: string;
  rejectionCategory?: ClaimRejectionCategory;
  canSafelyImport?: boolean;
  canApproveException?: boolean;
  requiresCorrection?: boolean;
  accountMissing?: boolean;
  existingClaimKey?: string;
}

export interface ParsedClaimExcelResult {
  totalDataRows: number;
  validRows: ParsedClaimRow[];
  conditionalRejectedRows: ParsedClaimRow[];
  exceptionCandidateRows: ParsedClaimRow[];
  allGenuineReconcileRows: ParsedClaimRow[];
  approvableExceptionCount: number;
  rejectedRows: RejectedClaimRow[];
  needsReviewCount: number;
  duplicateCount: number;
  missingOrInvalidCount: number;
  conflictCount: number;
  excelGrossAmount: number;
  warnings: string[];
}

interface VerifiedClaimSessionPayload {
  sub: string;
  ah: string;
  l4?: string;
  iat: number;
  exp: number;
  jti: string;
}

const EPHEMERAL_CLAIM_SECRET = crypto.randomBytes(32).toString('hex');
const CLAIM_SESSION_TTL_SECONDS = 15 * 60; // 15 minutes
const VERIFY_WINDOW_MS = 15 * 60 * 1000;
const VERIFY_MAX_PER_IP = 120;
const ANALYTICS_WINDOW_MS = 60 * 1000;
const ANALYTICS_MAX_PER_IP = 120;

const verifyIpWindow = new Map<string, { count: number; resetAt: number }>();
const analyticsIpWindow = new Map<string, { count: number; resetAt: number }>();

const DEFAULT_PUBLIC_CLAIM_SECURITY_SETTINGS: PublicClaimSecuritySettings = {
  enabled: true,
  maxAttempts: 3,
  lockoutDuration: 30,
  lockoutUnit: 'minutes',
};

const WORK_SECURITY_SETTINGS_ID = '__claim_portal__::security_settings';
const WORK_LOCKOUT_PREFIX = '__claim_portal__::lockout::';
const WORK_RECONCILE_STATE_ID = '__claim_portal__::reconcile_state';
const WORK_RECONCILE_BACKUP_PREFIX = '__claim_portal__::reconcile_backup::';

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

function getCandidateClaimHashSecrets(explicitServiceRoleKey?: string): string[] {
  const candidates = [
    getClaimHashSecret(explicitServiceRoleKey),
    cleanEnvValue(process.env.CLAIM_HASH_SECRET),
    cleanEnvValue(explicitServiceRoleKey),
    cleanEnvValue(process.env.SUPABASE_SERVICE_ROLE_KEY),
    cleanEnvValue(process.env.SUPABASE_SECRET_KEY),
    cleanEnvValue(process.env.SUPABASE_SERVICE_KEY),
    cleanEnvValue(process.env.OTP_SECRET),
  ];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const val of candidates) {
    if (!val || seen.has(val)) continue;
    seen.add(val);
    unique.push(val);
  }
  return unique;
}

export function normalizeCisfNo(raw: string): string {
  return String(raw || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
}

export function normalizeAccountNo(raw: string): string {
  return String(raw || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '');
}

function buildCisfLookupVariants(normCisf: string): string[] {
  const clean = normalizeCisfNo(normCisf);
  if (!clean) return [];
  const variants = [clean];
  // Support legacy rows where Excel numeric cells stripped a leading zero during import
  if (/^0+[A-Z0-9]{4,}$/.test(clean)) {
    const stripped = clean.replace(/^0+/, '');
    if (stripped.length >= 4 && !variants.includes(stripped)) {
      variants.push(stripped);
    }
  }
  return variants;
}

function doesRowCisfMatchInput(rowCisfRaw: unknown, inputNormCisf: string): boolean {
  const rowCisf = normalizeCisfNo(String(rowCisfRaw || ''));
  if (!rowCisf || !inputNormCisf) return false;
  if (rowCisf === inputNormCisf) return true;
  if (/^0+[A-Z0-9]{4,}$/.test(inputNormCisf)) {
    return rowCisf === inputNormCisf.replace(/^0+/, '');
  }
  return false;
}

export function maskAccountNo(normalizedAccount: string): string {
  if (!normalizedAccount) return '****';
  if (normalizedAccount.length <= 4) return '*'.repeat(normalizedAccount.length);
  return `${'*'.repeat(Math.max(4, normalizedAccount.length - 4))}${normalizedAccount.slice(-4)}`;
}

export function extractAccountLast4(rawAccount: string): string {
  const clean = normalizeAccountNo(rawAccount);
  if (clean.length < 4) return '';
  return clean.slice(-4);
}

export function extractLast4FromMaskedAccount(masked: unknown): string {
  const clean = String(masked || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .replace(/[\s-]+/g, '');
  const match = clean.match(/(\d{4})$/);
  return match ? match[1] : '';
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

export function hashAccountLast4WithSecret(
  cisfNoNorm: string,
  last4: string,
  secret: string
): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`cisf-medical-claim:last4:v1:${cisfNoNorm}:${last4}`)
    .digest('hex');
}

export function hashAccountLast4(
  cisfNoNorm: string,
  last4: string,
  explicitServiceRoleKey?: string
): string {
  return hashAccountLast4WithSecret(
    cisfNoNorm,
    last4,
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
  return paiseToRupees(toPaise(val));
}

// Claim status & remaining amount evaluation is shared via ./src/utils/claimStatus.ts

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

function computeClaimLockoutMs(settings: PublicClaimSecuritySettings): number {
  const safeDuration = Math.max(1, Number(settings.lockoutDuration) || 30);
  return settings.lockoutUnit === 'hours' ? safeDuration * 3600 * 1000 : safeDuration * 60 * 1000;
}

export function formatRemainingLockoutDuration(retryAfterSeconds: number): string {
  const secs = Math.max(1, Math.ceil(Number(retryAfterSeconds) || 0));
  if (secs < 60) {
    return `${secs} second${secs === 1 ? '' : 's'}`;
  }
  const totalMinutes = Math.ceil(secs / 60);
  if (totalMinutes >= 60) {
    const hours = Math.floor(totalMinutes / 60);
    const remMinutes = totalMinutes % 60;
    if (remMinutes === 0) {
      return `${hours} hour${hours === 1 ? '' : 's'}`;
    }
    return `${hours} hour${hours === 1 ? '' : 's'} ${remMinutes} minute${remMinutes === 1 ? '' : 's'}`;
  }
  return `${totalMinutes} minute${totalMinutes === 1 ? '' : 's'}`;
}

export function buildClaimLockoutMessage(retryAfterSeconds: number): string {
  return `Too many unsuccessful attempts. Your claim status verification has been temporarily blocked. Please try again after ${formatRemainingLockoutDuration(retryAfterSeconds)}.`;
}

function normalizePublicClaimSecuritySettings(
  raw: Record<string, unknown> | null | undefined
): PublicClaimSecuritySettings {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_PUBLIC_CLAIM_SECURITY_SETTINGS };
  }
  const enabled =
    typeof raw.enabled === 'boolean'
      ? raw.enabled
      : typeof raw.claim_lockout_enabled === 'boolean'
        ? raw.claim_lockout_enabled
        : DEFAULT_PUBLIC_CLAIM_SECURITY_SETTINGS.enabled;
  const rawMax = Number(raw.maxAttempts ?? raw.claim_max_attempts);
  const maxAttempts = Number.isFinite(rawMax)
    ? Math.min(100, Math.max(1, Math.round(rawMax)))
    : DEFAULT_PUBLIC_CLAIM_SECURITY_SETTINGS.maxAttempts;
  const rawUnit = String(raw.lockoutUnit ?? raw.claim_lockout_unit ?? 'minutes')
    .trim()
    .toLowerCase();
  const lockoutUnit: ClaimLockoutUnit = rawUnit === 'hours' ? 'hours' : 'minutes';
  const maxDur = lockoutUnit === 'hours' ? 168 : 1440;
  const rawDur = Number(raw.lockoutDuration ?? raw.claim_lockout_duration);
  const lockoutDuration = Number.isFinite(rawDur)
    ? Math.min(maxDur, Math.max(1, Math.round(rawDur)))
    : DEFAULT_PUBLIC_CLAIM_SECURITY_SETTINGS.lockoutDuration;

  return {
    enabled,
    maxAttempts,
    lockoutDuration,
    lockoutUnit,
    ...(typeof raw.updatedAt === 'string'
      ? { updatedAt: raw.updatedAt }
      : typeof raw.updated_at === 'string'
        ? { updatedAt: raw.updated_at }
        : {}),
    ...(typeof raw.updatedBy === 'string' ? { updatedBy: raw.updatedBy } : {}),
  };
}

function hashClaimTrackerKey(
  kind: 'cisf' | 'ip',
  rawValue: string,
  serviceRoleKey?: string
): string {
  const digest = crypto
    .createHmac('sha256', getClaimHashSecret(serviceRoleKey))
    .update(`claim-verify-lockout:v1:${kind}:${rawValue}`)
    .digest('hex')
    .slice(0, 40);
  return `${WORK_LOCKOUT_PREFIX}${kind}::${digest}`;
}

function maskCisfForAudit(cisfNo: string): string {
  const clean = String(cisfNo || '').trim();
  if (/^\d+\*+\d+$/.test(clean) || /^X+\d+$/i.test(clean)) {
    return clean;
  }
  if (clean.length >= 6) {
    return `${clean.slice(0, 3)}***${clean.slice(-3)}`;
  }
  return '***';
}

function sanitizeCisfMentionsInDetails(rawDetails: string): string {
  return String(rawDetails || '').replace(/CISF[:\s]+(\d{6,12})/gi, (_m, digits: string) => {
    return `CISF ${maskCisfForAudit(digits)}`;
  });
}

function formatClaimUnlockAuditEntry(row: Record<string, unknown>): ClaimUnlockAuditEntry {
  const action = String(row.action || '');
  const rawDetails = String(row.details || '');
  const details = sanitizeCisfMentionsInDetails(rawDetails);
  const cisfMatch = rawDetails.match(/CISF[:\s]+([0-9X*]{5,})/i);
  const maskedCisfNo = cisfMatch
    ? maskCisfForAudit(cisfMatch[1])
    : /session/i.test(rawDetails)
      ? 'Session IP'
      : '—';
  const countMatch = rawDetails.match(/\((\d+)\s+records?\s+cleared\)/i);
  const recordsCleared = countMatch ? Math.max(0, Number(countMatch[1]) || 0) : 0;
  const activityType =
    action === 'CLAIM_VERIFICATION_ADMIN_UNLOCK'
      ? 'Admin Unlock'
      : action === 'CLAIM_VERIFICATION_USER_UNLOCK'
        ? 'Authorized User Unlock'
        : 'Verification Unlock';

  return {
    id: row.id as number | string | undefined,
    username: String(row.username || ''),
    action,
    activityType,
    maskedCisfNo,
    recordsCleared,
    details,
    createdAt: String(row.created_at || ''),
  };
}

const trackerKeyQueues = new Map<string, Promise<unknown>>();
async function withTrackerKeysLock<T>(keys: string[], task: () => Promise<T>): Promise<T> {
  const orderedKeys = Array.from(new Set(keys.filter(Boolean))).sort();
  if (orderedKeys.length === 0) return task();

  const acquireChain = (idx: number): Promise<T> => {
    if (idx >= orderedKeys.length) {
      return task();
    }
    const key = orderedKeys[idx];
    const prev = trackerKeyQueues.get(key) || Promise.resolve();
    const next = prev.then(() => acquireChain(idx + 1), () => acquireChain(idx + 1));
    const settled = next.then(
      () => undefined,
      () => undefined
    );
    trackerKeyQueues.set(key, settled);
    settled.finally(() => {
      if (trackerKeyQueues.get(key) === settled) {
        trackerKeyQueues.delete(key);
      }
    });
    return next;
  };

  return acquireChain(0);
}


function isMissingSecurityColumnError(
  err: { code?: string; message?: string } | null | undefined
): boolean {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '').toLowerCase();
  return (
    code === '42703' ||
    code === 'PGRST204' ||
    msg.includes('claim_lockout_') ||
    msg.includes('claim_max_attempts')
  );
}

async function resolveSystemOwnerUserId(admin: SupabaseClient): Promise<string | null> {
  try {
    const { data: adminRole } = await admin
      .from('admin_roles')
      .select('user_id')
      .limit(1)
      .maybeSingle();
    if (adminRole?.user_id) return String(adminRole.user_id);
  } catch {
    // ignore
  }
  try {
    const { data: adminProf } = await admin
      .from('profiles')
      .select('id')
      .eq('role', 'admin')
      .limit(1)
      .maybeSingle();
    if (adminProf?.id) return String(adminProf.id);
  } catch {
    // ignore
  }
  try {
    const { data: anyProf } = await admin.from('profiles').select('id').limit(1).maybeSingle();
    if (anyProf?.id) return String(anyProf.id);
  } catch {
    // ignore
  }
  try {
    const { data: authList } = await admin.auth.admin.listUsers({ page: 1, perPage: 1 });
    if (authList?.users?.[0]?.id) return String(authList.users[0].id);
  } catch {
    // ignore
  }
  return null;
}

async function loadPublicClaimSecuritySettings(
  admin: SupabaseClient
): Promise<PublicClaimSecuritySettings> {
  let resolved: PublicClaimSecuritySettings | null = null;

  try {
    const { data, error } = await admin
      .from('system_config')
      .select(
        'claim_lockout_enabled, claim_max_attempts, claim_lockout_duration, claim_lockout_unit, updated_at'
      )
      .eq('id', 1)
      .maybeSingle();

    if (!error && data) {
      resolved = normalizePublicClaimSecuritySettings(data as Record<string, unknown>);
    } else if (error && !isMissingSecurityColumnError(error)) {
      console.warn('Public claim security settings system_config read error:', error.message);
    }
  } catch {
    // fall through to user_work fallback
  }

  if (!resolved) {
    try {
      const { data: workRow } = await admin
        .from('user_work')
        .select('content, updated_at')
        .eq('id', WORK_SECURITY_SETTINGS_ID)
        .maybeSingle();
      if (workRow?.content && typeof workRow.content === 'object') {
        resolved = normalizePublicClaimSecuritySettings({
          ...(workRow.content as Record<string, unknown>),
          updated_at: workRow.updated_at,
        });
      }
    } catch {
      // ignore
    }
  }

  return resolved || { ...DEFAULT_PUBLIC_CLAIM_SECURITY_SETTINGS };
}

async function savePublicClaimSecuritySettings(
  admin: SupabaseClient,
  uid: string,
  username: string,
  settings: PublicClaimSecuritySettings
): Promise<PublicClaimSecuritySettings> {
  const normalized = normalizePublicClaimSecuritySettings({
    enabled: settings.enabled,
    maxAttempts: settings.maxAttempts,
    lockoutDuration: settings.lockoutDuration,
    lockoutUnit: settings.lockoutUnit,
    updatedAt: new Date().toISOString(),
    updatedBy: username,
  });

  let savedToSystemConfig = false;
  try {
    const { error } = await admin
      .from('system_config')
      .upsert(
        {
          id: 1,
          claim_lockout_enabled: normalized.enabled,
          claim_max_attempts: normalized.maxAttempts,
          claim_lockout_duration: normalized.lockoutDuration,
          claim_lockout_unit: normalized.lockoutUnit,
          updated_at: normalized.updatedAt,
        },
        { onConflict: 'id' }
      );
    if (!error) {
      savedToSystemConfig = true;
    } else if (!isMissingSecurityColumnError(error)) {
      throw error;
    }
  } catch (err) {
    if (!isMissingSecurityColumnError(err as { code?: string; message?: string })) {
      throw err;
    }
  }

  if (!savedToSystemConfig) {
    const ownerUid = uid || (await resolveSystemOwnerUserId(admin));
    if (!ownerUid) {
      throw new Error('Unable to resolve database owner user for security settings.');
    }
    const { error: workErr } = await admin.from('user_work').upsert(
      {
        id: WORK_SECURITY_SETTINGS_ID,
        user_id: ownerUid,
        title: '__CLAIM_PORTAL_SECURITY_SETTINGS__',
        content: normalized,
        updated_at: normalized.updatedAt,
      },
      { onConflict: 'id' }
    );
    if (workErr) throw workErr;
  }

  try {
    await admin.from('audit_logs').insert({
      user_id: uid || null,
      username,
      action: 'CLAIM_SECURITY_SETTINGS_UPDATE',
      details: `Updated Public Claim Status Security Settings (Protection: ${
        normalized.enabled ? 'Enabled' : 'Disabled'
      }, Max Attempts: ${normalized.maxAttempts}, Lockout: ${normalized.lockoutDuration} ${
        normalized.lockoutUnit
      })`,
      device: 'Web Browser',
    });
  } catch {
    // Non-fatal audit log write failure
  }

  return normalized;
}

interface LockoutPrecheckResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

interface RecordAttemptOutcome {
  locked: boolean;
  alreadyLocked: boolean;
  failCount: number;
  maxAttempts: number;
  retryAfterSeconds: number;
}

async function checkAndEnforceClaimLockout(
  admin: SupabaseClient,
  cisfKey: string | null,
  ipKey: string | null,
  settings: PublicClaimSecuritySettings
): Promise<LockoutPrecheckResult> {
  if (!settings.enabled) {
    return { allowed: true, retryAfterSeconds: 0 };
  }

  const keys = [cisfKey, ipKey].filter((k): k is string => Boolean(k));
  if (keys.length === 0) {
    return { allowed: true, retryAfterSeconds: 0 };
  }

  const lockoutMs = computeClaimLockoutMs(settings);
  const lockoutSeconds = Math.max(1, Math.ceil(lockoutMs / 1000));

  try {
    const { data: rpcData, error: rpcErr } = await admin.rpc('claim_verify_check_lockout', {
      p_cisf_key: cisfKey || '',
      p_ip_key: ipKey || '',
      p_max_attempts: settings.maxAttempts,
      p_lockout_seconds: lockoutSeconds,
    });
    if (!rpcErr && rpcData && typeof rpcData === 'object') {
      const r = rpcData as { allowed?: boolean; retry_after_seconds?: number };
      return {
        allowed: Boolean(r.allowed),
        retryAfterSeconds: Math.max(0, Number(r.retry_after_seconds) || 0),
      };
    }
    if (rpcErr && !isRpcMissingError(rpcErr)) {
      throw rpcErr;
    }
  } catch (err) {
    if (!isRpcMissingError(err as { code?: string; message?: string })) {
      throw err;
    }
  }

  const { data: rows, error } = await admin
    .from('user_work')
    .select('id, content')
    .in('id', keys);
  if (error) throw error;

  const now = Date.now();
  let maxRetryAfterSec = 0;
  const expiredKeys: string[] = [];

  for (const row of (rows || []) as Array<{ id: string; content?: Record<string, unknown> }>) {
    const c = row.content || {};
    const failCount = Math.max(0, Number(c.failCount) || 0);
    const lockedUntilMs = c.lockedUntil ? Date.parse(String(c.lockedUntil)) : 0;
    const lastFailedMs = c.lastFailedAt ? Date.parse(String(c.lastFailedAt)) : 0;

    if (lockedUntilMs > 0) {
      const effectiveUntilMs =
        lastFailedMs > 0 ? Math.min(lockedUntilMs, lastFailedMs + lockoutMs) : lockedUntilMs;
      if (effectiveUntilMs > now && failCount >= settings.maxAttempts) {
        const retrySec = Math.max(1, Math.ceil((effectiveUntilMs - now) / 1000));
        if (retrySec > maxRetryAfterSec) maxRetryAfterSec = retrySec;
      } else {
        expiredKeys.push(row.id);
      }
    } else if (lastFailedMs > 0 && lastFailedMs + lockoutMs <= now) {
      expiredKeys.push(row.id);
    }
  }

  if (expiredKeys.length > 0) {
    await admin.from('user_work').delete().in('id', expiredKeys);
  }

  return {
    allowed: maxRetryAfterSec === 0,
    retryAfterSeconds: maxRetryAfterSec,
  };
}

function evaluateLockoutContentState(
  content: Record<string, unknown> | null | undefined,
  settings: PublicClaimSecuritySettings,
  now = Date.now()
): {
  active: boolean;
  expired: boolean;
  failCount: number;
  lockedUntilIso: string;
  lastFailedIso: string;
  remainingSeconds: number;
} {
  const c = content || {};
  const failCount = Math.max(0, Number(c.failCount) || 0);
  const lockoutMs = computeClaimLockoutMs(settings);
  const lockedUntilMs = c.lockedUntil ? Date.parse(String(c.lockedUntil)) : 0;
  const lastFailedMs = c.lastFailedAt ? Date.parse(String(c.lastFailedAt)) : 0;

  if (lockedUntilMs > 0) {
    const effectiveUntilMs =
      lastFailedMs > 0 ? Math.min(lockedUntilMs, lastFailedMs + lockoutMs) : lockedUntilMs;
    if (effectiveUntilMs > now && failCount >= settings.maxAttempts) {
      return {
        active: true,
        expired: false,
        failCount,
        lockedUntilIso: new Date(effectiveUntilMs).toISOString(),
        lastFailedIso: lastFailedMs > 0 ? new Date(lastFailedMs).toISOString() : '',
        remainingSeconds: Math.max(1, Math.ceil((effectiveUntilMs - now) / 1000)),
      };
    }
    return {
      active: false,
      expired: true,
      failCount,
      lockedUntilIso: '',
      lastFailedIso: '',
      remainingSeconds: 0,
    };
  }

  if (lastFailedMs > 0 && lastFailedMs + lockoutMs <= now) {
    return {
      active: false,
      expired: true,
      failCount,
      lockedUntilIso: '',
      lastFailedIso: '',
      remainingSeconds: 0,
    };
  }

  return {
    active: false,
    expired: false,
    failCount,
    lockedUntilIso: '',
    lastFailedIso: lastFailedMs > 0 ? new Date(lastFailedMs).toISOString() : '',
    remainingSeconds: 0,
  };
}

function mergeLinkedKeysList(existing: unknown, newKey: string | null): string[] {
  const list = Array.isArray(existing)
    ? existing.map((k) => String(k || '')).filter(Boolean)
    : [];
  if (newKey && !list.includes(newKey)) {
    list.push(newKey);
  }
  return list.slice(-10);
}

async function enrichLockoutRowMetadata(
  admin: SupabaseClient,
  cisfKey: string | null,
  ipKey: string | null,
  meta?: { cisfNo?: string; ipLabel?: string }
): Promise<void> {
  if (!meta) return;
  const targets: Array<{
    key: string;
    kind: 'cisf' | 'ip';
    peerKey: string | null;
    labelField: 'cisfNo' | 'ipLabel';
    labelValue: string;
  }> = [];

  if (cisfKey && meta.cisfNo) {
    targets.push({
      key: cisfKey,
      kind: 'cisf',
      peerKey: ipKey,
      labelField: 'cisfNo',
      labelValue: meta.cisfNo,
    });
  }
  if (ipKey && meta.ipLabel) {
    targets.push({
      key: ipKey,
      kind: 'ip',
      peerKey: cisfKey,
      labelField: 'ipLabel',
      labelValue: meta.ipLabel,
    });
  }

  for (const t of targets) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const { data: row, error } = await admin
          .from('user_work')
          .select('id, content, updated_at')
          .eq('id', t.key)
          .maybeSingle();
        if (error || !row) break;
        const c = (row.content || {}) as Record<string, unknown>;
        const linkedKeys = mergeLinkedKeysList(c.linkedKeys, t.peerKey);
        const alreadySynced =
          c.kind === t.kind &&
          c[t.labelField] === t.labelValue &&
          (!t.peerKey || (Array.isArray(c.linkedKeys) && c.linkedKeys.includes(t.peerKey)));
        if (alreadySynced) break;

        const nextContent = {
          ...c,
          kind: t.kind,
          [t.labelField]: t.labelValue,
          linkedKeys,
        };
        const { data: updated } = await admin
          .from('user_work')
          .update({
            content: nextContent,
            updated_at: new Date().toISOString(),
          })
          .eq('id', t.key)
          .eq('updated_at', row.updated_at)
          .select('id');
        if (updated && updated.length > 0) break;
      } catch {
        break;
      }
    }
  }
}

async function recordClaimVerifyOutcome(
  admin: SupabaseClient,
  cisfKey: string | null,
  ipKey: string | null,
  success: boolean,
  settings: PublicClaimSecuritySettings,
  meta?: { cisfNo?: string; ipLabel?: string }
): Promise<RecordAttemptOutcome> {
  const keys = [cisfKey, ipKey].filter((k): k is string => Boolean(k));
  const lockoutMs = computeClaimLockoutMs(settings);
  const lockoutSeconds = Math.max(1, Math.ceil(lockoutMs / 1000));

  if (!settings.enabled && !success) {
    return {
      locked: false,
      alreadyLocked: false,
      failCount: 0,
      maxAttempts: settings.maxAttempts,
      retryAfterSeconds: 0,
    };
  }

  if (keys.length === 0) {
    return {
      locked: false,
      alreadyLocked: false,
      failCount: 0,
      maxAttempts: settings.maxAttempts,
      retryAfterSeconds: 0,
    };
  }

  const ownerUid = success ? null : await resolveSystemOwnerUserId(admin);

  if (success || ownerUid) {
    try {
      const { data: rpcData, error: rpcErr } = await admin.rpc('claim_verify_record_attempt', {
        p_cisf_key: cisfKey || '',
        p_ip_key: ipKey || '',
        p_owner_user_id: ownerUid,
        p_success: success,
        p_max_attempts: settings.maxAttempts,
        p_lockout_seconds: lockoutSeconds,
      });
      if (!rpcErr && rpcData && typeof rpcData === 'object') {
        const r = rpcData as {
          locked?: boolean;
          already_locked?: boolean;
          fail_count?: number;
          max_attempts?: number;
          retry_after_seconds?: number;
        };
        if (!success && !r.already_locked) {
          await enrichLockoutRowMetadata(admin, cisfKey, ipKey, meta);
        }
        return {
          locked: Boolean(r.locked),
          alreadyLocked: Boolean(r.already_locked),
          failCount: Math.max(0, Number(r.fail_count) || 0),
          maxAttempts: Math.max(1, Number(r.max_attempts) || settings.maxAttempts),
          retryAfterSeconds: Math.max(0, Number(r.retry_after_seconds) || 0),
        };
      }
      if (rpcErr && !isRpcMissingError(rpcErr)) {
        throw rpcErr;
      }
    } catch (err) {
      if (!isRpcMissingError(err as { code?: string; message?: string })) {
        throw err;
      }
    }
  }

  if (success) {
    await admin.from('user_work').delete().in('id', keys);
    return {
      locked: false,
      alreadyLocked: false,
      failCount: 0,
      maxAttempts: settings.maxAttempts,
      retryAfterSeconds: 0,
    };
  }

  if (!ownerUid) {
    throw new Error('Unable to persist verification attempt counter.');
  }

  let maxFailCount = 0;
  let maxRetrySec = 0;
  let alreadyLocked = false;

  for (const key of keys) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const now = Date.now();
      const { data: existingRow, error: readErr } = await admin
        .from('user_work')
        .select('id, content, updated_at')
        .eq('id', key)
        .maybeSingle();
      if (readErr) throw readErr;

      let prevCount = 0;
      let existingLinked: unknown = [];
      if (existingRow) {
        const c = (existingRow.content || {}) as Record<string, unknown>;
        existingLinked = c.linkedKeys;
        const existingCount = Math.max(0, Number(c.failCount) || 0);
        const lockedUntilMs = c.lockedUntil ? Date.parse(String(c.lockedUntil)) : 0;
        const lastFailedMs = c.lastFailedAt ? Date.parse(String(c.lastFailedAt)) : 0;
        const effectiveUntilMs =
          lockedUntilMs > 0
            ? lastFailedMs > 0
              ? Math.min(lockedUntilMs, lastFailedMs + lockoutMs)
              : lockedUntilMs
            : 0;

        if (effectiveUntilMs > now && existingCount >= settings.maxAttempts) {
          alreadyLocked = true;
          maxFailCount = Math.max(maxFailCount, existingCount);
          maxRetrySec = Math.max(maxRetrySec, Math.max(1, Math.ceil((effectiveUntilMs - now) / 1000)));
          break;
        }

        const windowStillActive =
          (lockedUntilMs === 0 || effectiveUntilMs > now) &&
          (lastFailedMs === 0 || lastFailedMs + lockoutMs > now);
        if (windowStillActive) {
          prevCount = existingCount;
        }
      }

      const nextCount = prevCount + 1;
      const lockedUntilIso =
        nextCount >= settings.maxAttempts ? new Date(now + lockoutMs).toISOString() : null;
      const nowIso = new Date(now).toISOString();
      const isCisfKey = Boolean(cisfKey && key === cisfKey);
      const peerKey = isCisfKey ? ipKey : cisfKey;
      const nextContent: Record<string, unknown> = {
        kind: isCisfKey ? 'cisf' : 'ip',
        ...(isCisfKey && meta?.cisfNo ? { cisfNo: meta.cisfNo } : {}),
        ...(!isCisfKey && meta?.ipLabel ? { ipLabel: meta.ipLabel } : {}),
        linkedKeys: mergeLinkedKeysList(existingLinked, peerKey),
        failCount: nextCount,
        lastFailedAt: nowIso,
        lockedUntil: lockedUntilIso,
      };

      if (existingRow) {
        const { data: updatedRows, error: updErr } = await admin
          .from('user_work')
          .update({
            content: nextContent,
            updated_at: nowIso,
          })
          .eq('id', key)
          .eq('updated_at', existingRow.updated_at)
          .select('id');
        if (updErr) throw updErr;
        if (!updatedRows || updatedRows.length === 0) {
          continue; // Concurrent modification; retry CAS
        }
      } else {
        const { error: insErr } = await admin.from('user_work').insert({
          id: key,
          user_id: ownerUid,
          title: '__CLAIM_PORTAL_LOCKOUT__',
          content: nextContent,
          updated_at: nowIso,
        });
        if (insErr) {
          if (insErr.code === '23505') continue; // Concurrent insert; retry CAS
          throw insErr;
        }
      }

      maxFailCount = Math.max(maxFailCount, nextCount);
      if (lockedUntilIso) {
        maxRetrySec = Math.max(maxRetrySec, lockoutSeconds);
      }
      break;
    }
  }

  return {
    locked: alreadyLocked || maxFailCount >= settings.maxAttempts,
    alreadyLocked,
    failCount: maxFailCount,
    maxAttempts: settings.maxAttempts,
    retryAfterSeconds: maxRetrySec,
  };
}

async function unlinkAndClearPeerLockKeys(
  admin: SupabaseClient,
  primaryKey: string,
  candidatePeerKeys: string[]
): Promise<number> {
  let unlockedCount = 0;
  const toDelete = new Set<string>([primaryKey]);

  const { data: existingPrimary } = await admin
    .from('user_work')
    .select('id, content')
    .eq('id', primaryKey)
    .maybeSingle();

  const peerKeysSet = new Set<string>(candidatePeerKeys.filter(Boolean));
  if (existingPrimary) {
    unlockedCount += 1;
    const c = (existingPrimary.content || {}) as Record<string, unknown>;
    if (Array.isArray(c.linkedKeys)) {
      for (const k of c.linkedKeys) {
        if (typeof k === 'string' && k) peerKeysSet.add(k);
      }
    }
  }

  const peerKeys = Array.from(peerKeysSet);
  if (peerKeys.length > 0) {
    const { data: peerRows } = await admin
      .from('user_work')
      .select('id, content, updated_at')
      .in('id', peerKeys);

    for (const peerRow of (peerRows || []) as Array<{
      id: string;
      content?: Record<string, unknown>;
      updated_at?: string;
    }>) {
      const pc = peerRow.content || {};
      const existingLinked = Array.isArray(pc.linkedKeys)
        ? pc.linkedKeys.map((k) => String(k || '')).filter(Boolean)
        : [];
      const remaining = existingLinked.filter((k) => k !== primaryKey);

      if (remaining.length === 0) {
        toDelete.add(peerRow.id);
        unlockedCount += 1;
      } else if (remaining.length < existingLinked.length) {
        await admin
          .from('user_work')
          .update({
            content: { ...pc, linkedKeys: remaining },
            updated_at: new Date().toISOString(),
          })
          .eq('id', peerRow.id);
      }
    }
  }

  const deleteList = Array.from(toDelete).filter(Boolean);
  if (deleteList.length > 0) {
    await admin.from('user_work').delete().in('id', deleteList);
  }
  return unlockedCount;
}

function signClaimSessionToken(
  cisfNorm: string,
  accountHash: string,
  serviceRoleKey?: string,
  accountLast4Hash?: string
): {
  token: string;
  expiresAt: number;
  jti: string;
} {
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = nowSec + CLAIM_SESSION_TTL_SECONDS;
  const jti = crypto.randomUUID();
  const payload: VerifiedClaimSessionPayload = {
    sub: cisfNorm,
    ah: accountHash,
    ...(accountLast4Hash ? { l4: accountLast4Hash } : {}),
    iat: nowSec,
    exp,
    jti,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getClaimSessionSecret(serviceRoleKey))
    .update(payloadB64)
    .digest('base64url');
  return { token: `${payloadB64}.${sig}`, expiresAt: exp, jti };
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
      const cleanW = cell.w.replace(/[\u200B-\u200D\uFEFF\u00A0]/g, '').trim();
      if (/^[0-9]+$/.test(cleanW) && Number(cleanW) === Math.round(cell.v)) {
        return cleanW;
      }
    }
    // Preserve leading zeros when Excel stores a fixed-width zero-padded format (e.g. "000000000", "000000000;@")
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

  if (cell.t === 'd' && cell.v instanceof Date && !Number.isNaN(cell.v.getTime())) {
    return cell.v.toISOString().slice(0, 10);
  }

  return String(cell.v)
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .trim();
}

function readWorksheetCellAmount(
  ws: XLSX.WorkSheet,
  row: number,
  col: number,
  allowPendingZero = false
): { ok: boolean; empty: boolean; value: number; rawDisplay: string } {
  const addr = XLSX.utils.encode_cell({ r: row, c: col });
  const cell = ws[addr] as XLSX.CellObject | undefined;
  const rawFallback = cell?.v ?? cell?.w;
  if (!cell || rawFallback === undefined || rawFallback === null) {
    return {
      ok: allowPendingZero,
      empty: true,
      value: 0,
      rawDisplay: '',
    };
  }

  if (typeof cell.v === 'number') {
    if (!Number.isFinite(cell.v)) {
      return { ok: false, empty: false, value: NaN, rawDisplay: String(cell.w ?? cell.v) };
    }
    const exactVal = paiseToRupees(toPaise(cell.v));
    return {
      ok: true,
      empty: false,
      value: exactVal,
      rawDisplay: String(exactVal),
    };
  }

  const rawText = String(rawFallback)
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .trim();
  if (!rawText) {
    return { ok: allowPendingZero, empty: true, value: 0, rawDisplay: '' };
  }

  if (allowPendingZero && /^(-|--|—|–|nil|na|n\/a|pending|none|null)$/i.test(rawText)) {
    return { ok: true, empty: false, value: 0, rawDisplay: rawText };
  }

  const cleaned = rawText
    .replace(/^(?:rs\.?|inr|rupees?|₹)\s*/i, '')
    .replace(/\s*(?:only|rs\.?|inr|rupees?)\s*$/i, '')
    .replace(/[₹,\s]/g, '')
    .replace(/\/[-\.=]*$/g, '');

  if (!cleaned || !/^-?\d+(\.\d+)?$/.test(cleaned)) {
    return { ok: false, empty: false, value: NaN, rawDisplay: rawText };
  }

  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed)) {
    return { ok: false, empty: false, value: NaN, rawDisplay: rawText };
  }

  return {
    ok: true,
    empty: false,
    value: paiseToRupees(toPaise(cleaned)),
    rawDisplay: rawText,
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
  if (range.e.c < 7) {
    throw new Error(
      'Excel sheet must contain Columns B (R/NO), C (CISF No.), D (Rank), E (Name), G (Patient Name & Relation), H (Amount Claimed), M (Amount Passed), and N (Account No.).'
    );
  }

  // Strictly read:
  // Col B (1) = R/NO (Sub-Bill No.)
  // Col C (2) = CISF No.
  // Col D (3) = Rank
  // Col E (4) = Name
  // Col G (6) = Patient Name & Relation
  // Col H (7) = Amount Claimed
  // Col M (12) = Amount Passed (NEVER Column K)
  // Col N (13) = Account No.
  // Remarks column: discovered dynamically from existing header labels (never hardcoded)
  let headerRowIdx = -1;
  let claimRefCol = -1;
  let statusCol = -1;
  let remarksCol = -1;
  let fallbackRemarksCol = -1;
  let hospitalCol = -1;
  let detectedOtherAccountCol = -1;
  let detectedOtherAccountHeader = '';
  let detectedColNHeader = '';

  const maxHeaderScan = Math.min(range.e.r, range.s.r + 15);
  for (let r = range.s.r; r <= maxHeaderScan; r++) {
    const colB = readWorksheetCellText(ws, r, 1).toLowerCase();
    const colC = readWorksheetCellText(ws, r, 2).toLowerCase();
    const colE = readWorksheetCellText(ws, r, 4).toLowerCase();
    const colG = readWorksheetCellText(ws, r, 6).toLowerCase();
    const colH = readWorksheetCellText(ws, r, 7).toLowerCase();
    const colM = readWorksheetCellText(ws, r, 12).toLowerCase();
    const colN = readWorksheetCellText(ws, r, 13).toLowerCase();

    const matchesHeader =
      (colC.includes('cisf') || colC.includes('force no') || colC.includes('emp')) &&
      (colE.includes('name') ||
        colB.includes('r/no') ||
        colB.includes('r.no') ||
        colG.includes('patient') ||
        colH.includes('claim') ||
        colM.includes('pass') ||
        colN.includes('account') ||
        colN.includes('a/c'));

    const matchesGenericHeader =
      (colH.includes('amount') || colH.includes('claim')) &&
      (colM.includes('amount') || colM.includes('pass')) &&
      (colN.includes('account') || colN.includes('a/c') || colN.includes('bank'));

    if (matchesHeader || matchesGenericHeader) {
      headerRowIdx = r;
      detectedColNHeader = readWorksheetCellText(ws, r, 13).trim();
      const reservedCols = new Set([1, 2, 3, 4, 6, 7, 12, 13]);
      for (let c = range.s.c; c <= range.e.c; c++) {
        if (reservedCols.has(c)) continue;
        const rawLabel = readWorksheetCellText(ws, r, c).trim();
        const label = rawLabel.toLowerCase();
        if (!label) continue;
        if (remarksCol === -1 && /remark/i.test(label)) {
          remarksCol = c;
        } else if (fallbackRemarksCol === -1 && /(reason|comment|note|processing)/i.test(label)) {
          fallbackRemarksCol = c;
        } else if (
          claimRefCol === -1 &&
          /^(claim\s*(id|no|ref)|unique\s*claim)/i.test(label)
        ) {
          claimRefCol = c;
        } else if (statusCol === -1 && /^(claim\s*)?status$/i.test(label)) {
          statusCol = c;
        } else if (hospitalCol === -1 && /(hospital|clinic|centre)/i.test(label)) {
          hospitalCol = c;
        } else if (
          detectedOtherAccountCol === -1 &&
          /(account|a\/c|acct)/i.test(label) &&
          !/(ifsc|branch|holder|type|date)/i.test(label)
        ) {
          detectedOtherAccountCol = c;
          detectedOtherAccountHeader = rawLabel;
        }
      }
      if (remarksCol === -1 && fallbackRemarksCol !== -1) {
        remarksCol = fallbackRemarksCol;
      }
      break;
    }
  }

  const startRow = headerRowIdx >= 0 ? headerRowIdx + 1 : range.s.r;
  const validRows: ParsedClaimRow[] = [];
  const conditionalRejectedRows: ParsedClaimRow[] = [];
  const pendingExceptionCandidates: Array<{
    baseSignature: string;
    cleanClaimRef: string;
    row: Omit<ParsedClaimRow, 'claimKey'>;
    rejectedRef: RejectedClaimRow;
  }> = [];
  const exceptionCandidateRows: ParsedClaimRow[] = [];
  const rejectedRows: RejectedClaimRow[] = [];
  const warnings: string[] = [];
  const seenClaimKeys = new Set<string>();
  const sigOccurrenceMap = new Map<string, number>();
  const cisfAccountConsistencyMap = new Map<string, Set<string>>();
  let duplicateCount = 0;
  let needsReviewCount = 0;
  let missingOrInvalidCount = 0;
  let conflictCount = 0;
  let totalDataRows = 0;
  let inheritedAccountCount = 0;
  let pendingAccountCount = 0;
  let repeatedRefDistinctCount = 0;
  let excelGrossPaise = 0;

  // Pre-pass: map CISF No. -> unambiguous Account No.(s) inside the same workbook
  // so multi-claim rows with blank Account No. (e.g. clerk filled only row 1) inherit safely
  // instead of being falsely rejected.
  const cisfKnownAccounts = new Map<string, Set<string>>();
  for (let r = startRow; r <= range.e.r; r++) {
    const preCisfNorm = normalizeCisfNo(readWorksheetCellText(ws, r, 2));
    const preAcctNorm = normalizeAccountNo(readWorksheetCellText(ws, r, 13));
    if (
      preCisfNorm &&
      /[0-9A-Z]/i.test(preCisfNorm) &&
      preAcctNorm &&
      /[0-9A-Z]/i.test(preAcctNorm)
    ) {
      const set = cisfKnownAccounts.get(preCisfNorm) || new Set<string>();
      set.add(preAcctNorm);
      cisfKnownAccounts.set(preCisfNorm, set);
    }
  }

  for (let r = startRow; r <= range.e.r; r++) {
    const excelRowNum = r + 1;
    const rawSubBillNo = readWorksheetCellText(ws, r, 1); // Col B: R/NO (Sub-Bill No.)
    const rawCisf = readWorksheetCellText(ws, r, 2); // Col C: CISF No.
    const rawRank = readWorksheetCellText(ws, r, 3); // Col D: Rank
    const rawName = readWorksheetCellText(ws, r, 4); // Col E: Name
    const rawPatientRelation = readWorksheetCellText(ws, r, 6); // Col G: Patient Name & Relation
    const claimedCell = readWorksheetCellAmount(ws, r, 7, false); // Col H: Amount Claimed
    const passedCell = readWorksheetCellAmount(ws, r, 12, true); // Col M: Amount Passed (strictly Column M)
    const rawAccount = readWorksheetCellText(ws, r, 13); // Col N: Account No.

    const rawClaimRef = claimRefCol >= 0 ? readWorksheetCellText(ws, r, claimRefCol) : '';
    const claimRef = /^(-|--|—|–|nil|na|n\/a|none)$/i.test(rawClaimRef) ? '' : rawClaimRef;
    const explicitStatusRaw = statusCol >= 0 ? readWorksheetCellText(ws, r, statusCol) : '';
    const remarks = remarksCol >= 0 ? readWorksheetCellText(ws, r, remarksCol) : '';
    const hospitalName = hospitalCol >= 0 ? readWorksheetCellText(ws, r, hospitalCol) : '';

    // Skip blank trailing or spacer rows silently (without shifting columns)
    if (
      !rawSubBillNo &&
      !rawCisf &&
      !rawRank &&
      !rawName &&
      !rawPatientRelation &&
      claimedCell.empty &&
      passedCell.empty &&
      !rawAccount
    ) {
      continue;
    }

    // Skip footer total/summary/brought-forward rows cleanly (including variants with colons/hyphens/suffixes)
    const footerSummaryPattern =
      /^(?:grand\s*total|sub[\s-]*total|page\s*total|total(?:\s*claims|\s*amount|\s*rs\.?)?|summary|brought\s*forward|carried\s*forward|b\/f|c\/f)\s*[:.-]*$/i;
    if (
      footerSummaryPattern.test(rawCisf) ||
      footerSummaryPattern.test(rawSubBillNo) ||
      footerSummaryPattern.test(rawName) ||
      footerSummaryPattern.test(rawRank) ||
      (!rawCisf && !rawName && !rawAccount && (!claimedCell.empty || !passedCell.empty))
    ) {
      continue;
    }

    // Skip repeated page header rows or secondary column-number banner rows (e.g., "1 | 2 | 3 | 4 ...")
    const cisfHdrCheck = rawCisf.toLowerCase();
    const nameHdrCheck = rawName.toLowerCase();
    if (
      (cisfHdrCheck.includes('cisf') && nameHdrCheck.includes('name')) ||
      (/^\(?(2|b|col\.?\s*b)\)?$/i.test(rawSubBillNo) && /^\(?(3|c|col\.?\s*c)\)?$/i.test(rawCisf))
    ) {
      continue;
    }

    totalDataRows += 1;

    const cisfNorm = normalizeCisfNo(rawCisf);
    let accountNorm = normalizeAccountNo(rawAccount);
    let accountWasPending = false;
    const blockingReasons: string[] = [];
    let rowCategory: ClaimRejectionCategory = 'missing_or_invalid';

    const hasAnyCisfAlnum = Boolean(cisfNorm && /[0-9A-Z]/i.test(cisfNorm));
    let hasAnyAccountAlnum = Boolean(accountNorm && /[0-9A-Z]/i.test(accountNorm));

    if (!hasAnyCisfAlnum) {
      blockingReasons.push('Missing required CISF No. (Column C)');
    }

    if (!rawName) {
      blockingReasons.push('Missing required Personnel Name (Column E)');
    }

    // Never falsely reject genuine claims solely because Account No. (Col N) is blank on a sibling/pending row
    if (!hasAnyAccountAlnum && hasAnyCisfAlnum) {
      const siblingAccts = cisfKnownAccounts.get(cisfNorm);
      if (siblingAccts && siblingAccts.size === 1) {
        accountNorm = Array.from(siblingAccts)[0];
        hasAnyAccountAlnum = true;
        inheritedAccountCount += 1;
      } else {
        // Use a non-guessable sentinel hash so NOT NULL constraints hold and public lookup cannot match blank input
        accountNorm = `__PENDING_ACCOUNT__:${cisfNorm}`;
        hasAnyAccountAlnum = true;
        accountWasPending = true;
        pendingAccountCount += 1;
        needsReviewCount += 1;
      }
    } else if (!hasAnyAccountAlnum) {
      blockingReasons.push('Missing required Account No. (Column N)');
    }

    if (!claimedCell.ok || Number.isNaN(claimedCell.value) || claimedCell.value < 0) {
      blockingReasons.push(
        claimedCell.empty
          ? 'Missing Amount Claimed (Column H)'
          : `Invalid Amount Claimed "${claimedCell.rawDisplay}" (Column H)`
      );
    }
    if (!passedCell.ok || Number.isNaN(passedCell.value) || passedCell.value < 0) {
      blockingReasons.push(`Invalid Amount Passed "${passedCell.rawDisplay}" (Column M)`);
    }
    if (
      claimedCell.ok &&
      passedCell.ok &&
      !Number.isNaN(claimedCell.value) &&
      !Number.isNaN(passedCell.value) &&
      passedCell.value > claimedCell.value
    ) {
      blockingReasons.push('Amount Passed (Column M) cannot exceed Amount Claimed (Column H)');
      rowCategory = 'amount_mismatch';
    }

    const cleanSubBillNo = rawSubBillNo.trim();
    const cleanPatientRelation = rawPatientRelation.trim();
    const cleanClaimRef = claimRef.trim();
    const cleanRank = rawRank.trim() || '-';
    const cleanName = rawName.trim();
    const explicitStatus = normalizeExplicitStatus(explicitStatusRaw);

    const resolvedMaskedAccount = accountWasPending
      ? '**** (Pending)'
      : maskAccountNo(accountNorm);
    const resolvedAccountLast4Hash =
      !accountWasPending && /^\d{4}$/.test(extractAccountLast4(accountNorm))
        ? hashAccountLast4(cisfNorm, extractAccountLast4(accountNorm), explicitServiceRoleKey)
        : '';

    // Track exact Excel gross claimed total across all parseable rows (including exception candidates)
    if (claimedCell.ok && !Number.isNaN(claimedCell.value) && claimedCell.value >= 0) {
      excelGrossPaise += toPaise(claimedCell.value);
    }

    if (blockingReasons.length > 0) {
      const isSolelyAmountMismatch =
        blockingReasons.length === 1 && rowCategory === 'amount_mismatch';
      let deferredExceptionDraft: {
        baseSignature: string;
        cleanClaimRef: string;
        row: Omit<ParsedClaimRow, 'claimKey'>;
      } | null = null;

      if (isSolelyAmountMismatch) {
        const accountHash = hashAccountNo(cisfNorm, accountNorm, explicitServiceRoleKey);
        const baseSignature = buildCanonicalClaimBaseSignature({
          cisfNoNorm: cisfNorm,
          accountHash,
          subBillNo: cleanSubBillNo,
          patientRelation: cleanPatientRelation,
          rank: cleanRank,
          personnelName: cleanName,
          amountClaimed: claimedCell.value,
          claimRef: cleanClaimRef,
        });
        const evalResult = evaluateIndividualBillStatusAndAmounts(
          claimedCell.value,
          passedCell.value,
          explicitStatus,
          remarks
        );
        deferredExceptionDraft = {
          baseSignature,
          cleanClaimRef,
          row: {
            subBillNo: cleanSubBillNo,
            cisfNo: rawCisf.trim(),
            cisfNoNorm: cisfNorm,
            rank: cleanRank,
            personnelName: cleanName,
            patientRelation: cleanPatientRelation,
            amountClaimed: claimedCell.value,
            amountPassed: passedCell.value,
            accountHash,
            accountLast4Hash: resolvedAccountLast4Hash,
            maskedAccount: resolvedMaskedAccount,
            claimRef: cleanClaimRef,
            claimStatusOverride: explicitStatus,
            remarks: remarks.trim(),
            hospitalName: hospitalName.trim(),
            sourceRow: excelRowNum,
            derivedStatus: evalResult.claimStatus,
            pendingStatus: evalResult.pendingStatus,
          },
        };
      }

      missingOrInvalidCount += 1;

      const rejectedEntry: RejectedClaimRow = {
        rowNumber: excelRowNum,
        subBillNo: cleanSubBillNo,
        cisfNo: rawCisf || '-',
        rank: cleanRank,
        name: rawName || '-',
        patientRelation: cleanPatientRelation,
        claimRef: cleanClaimRef,
        hospitalName: hospitalName.trim(),
        amountClaimed: claimedCell.ok ? claimedCell.value : claimedCell.rawDisplay || '',
        amountPassed: passedCell.ok ? passedCell.value : passedCell.rawDisplay || '',
        excessAmount: isSolelyAmountMismatch
          ? roundCurrency(passedCell.value - claimedCell.value)
          : undefined,
        remarks: remarks.trim(),
        reason: blockingReasons.join('; '),
        suggestedCorrection: isSolelyAmountMismatch
          ? 'Verify Amount Passed vs Amount Claimed and approve exception if genuine.'
          : 'Correct the missing or invalid field and retry import.',
        rejectionCategory: rowCategory,
        canSafelyImport: false,
        canApproveException: Boolean(deferredExceptionDraft),
        requiresCorrection: true,
        accountMissing: accountWasPending,
      };
      rejectedRows.push(rejectedEntry);

      if (deferredExceptionDraft) {
        pendingExceptionCandidates.push({
          ...deferredExceptionDraft,
          rejectedRef: rejectedEntry,
        });
      }
      continue;
    }

    const accountHash = hashAccountNo(cisfNorm, accountNorm, explicitServiceRoleKey);

    const baseSignature = buildCanonicalClaimBaseSignature({
      cisfNoNorm: cisfNorm,
      accountHash,
      subBillNo: cleanSubBillNo,
      patientRelation: cleanPatientRelation,
      rank: cleanRank,
      personnelName: cleanName,
      amountClaimed: claimedCell.value,
      claimRef: cleanClaimRef,
    });

    // Always increment occurrence per baseSignature so repeated Letter/Claim Refs or
    // identical multi-claim bills produce unique deterministic keys instead of getting dropped.
    // Occurrence 1 keeps exact backward-compatible key (`:REF` or `:1`) to preserve all existing DB records.
    const nextOcc = (sigOccurrenceMap.get(baseSignature) || 0) + 1;
    sigOccurrenceMap.set(baseSignature, nextOcc);
    const claimKey = cleanClaimRef
      ? nextOcc === 1
        ? `${baseSignature}:REF`
        : `${baseSignature}:REF:${nextOcc}`
      : `${baseSignature}:${nextOcc}`;

    if (nextOcc > 1) {
      repeatedRefDistinctCount += 1;
    }
    seenClaimKeys.add(claimKey);

    if (!accountWasPending) {
      const seenAccts = cisfAccountConsistencyMap.get(cisfNorm) || new Set<string>();
      seenAccts.add(accountHash);
      cisfAccountConsistencyMap.set(cisfNorm, seenAccts);
    }

    const evalResult = evaluateIndividualBillStatusAndAmounts(
      claimedCell.value,
      passedCell.value,
      explicitStatus,
      remarks
    );

    validRows.push({
      claimKey,
      subBillNo: cleanSubBillNo,
      cisfNo: rawCisf.trim(),
      cisfNoNorm: cisfNorm,
      rank: cleanRank,
      personnelName: cleanName,
      patientRelation: cleanPatientRelation,
      amountClaimed: claimedCell.value,
      amountPassed: passedCell.value,
      accountHash,
      accountLast4Hash: resolvedAccountLast4Hash,
      maskedAccount: resolvedMaskedAccount,
      claimRef: cleanClaimRef,
      claimStatusOverride: explicitStatus,
      remarks: remarks.trim(),
      hospitalName: hospitalName.trim(),
      sourceRow: excelRowNum,
      derivedStatus: evalResult.claimStatus,
      pendingStatus: evalResult.pendingStatus,
    });
  }

  if (inheritedAccountCount > 0) {
    warnings.push(
      `${inheritedAccountCount} multi-claim row(s) had a blank Account No. (Column N) and automatically inherited the employee's unambiguous Account No. from another row in this Excel file.`
    );
  }
  if (pendingAccountCount > 0) {
    warnings.push(
      `${pendingAccountCount} genuine claim row(s) had a blank Account No. (Column N) with no matching row in the sheet; they were imported with "**** (Pending)" so register counts and amounts stay accurate.`
    );
  }
  if (repeatedRefDistinctCount > 0) {
    warnings.push(
      `${repeatedRefDistinctCount} row(s) shared identical identity/reference fields with an earlier row in this sheet and were preserved as separate deterministic claim entries.`
    );
  }

  if (headerRowIdx >= 0 && remarksCol === -1) {
    warnings.push(
      'No Remarks column header was detected in the Excel sheet; claim status will be derived from Amount Claimed and Amount Passed.'
    );
  }
  if (
    headerRowIdx >= 0 &&
    !/(account|a\/c|acct|bank)/i.test(detectedColNHeader)
  ) {
    const otherHint =
      detectedOtherAccountCol >= 0
        ? ` Found "${detectedOtherAccountHeader}" in Column ${XLSX.utils.encode_col(detectedOtherAccountCol)}.`
        : '';
    warnings.push(
      `Column N header ("${detectedColNHeader || 'blank'}") does not match "Account No." — verify that Column N contains personnel Bank Account Numbers.${otherHint}`
    );
  }

  for (const [cisfNorm, hashes] of cisfAccountConsistencyMap.entries()) {
    if (hashes.size > 1) {
      warnings.push(
        `CISF No. ${cisfNorm} has ${hashes.size} different Account Numbers across rows; verification will scope claims strictly to the entered Account Number.`
      );
    }
  }

  // Assign canonical claim keys to solely-amount_mismatch exception candidates in a second pass
  // so existing valid rows never shift keys and repeated rows keep deterministic keys.
  for (const cand of pendingExceptionCandidates) {
    const nextOcc = (sigOccurrenceMap.get(cand.baseSignature) || 0) + 1;
    sigOccurrenceMap.set(cand.baseSignature, nextOcc);
    const claimKey = cand.cleanClaimRef
      ? nextOcc === 1
        ? `${cand.baseSignature}:REF`
        : `${cand.baseSignature}:REF:${nextOcc}`
      : `${cand.baseSignature}:${nextOcc}`;

    seenClaimKeys.add(claimKey);
    cand.rejectedRef.existingClaimKey = claimKey;
    exceptionCandidateRows.push({
      claimKey,
      ...cand.row,
    });
  }

  const allGenuineReconcileRows = [
    ...validRows,
    ...conditionalRejectedRows,
    ...exceptionCandidateRows,
  ].sort((a, b) => a.sourceRow - b.sourceRow);

  return {
    totalDataRows,
    validRows,
    conditionalRejectedRows,
    exceptionCandidateRows,
    allGenuineReconcileRows,
    approvableExceptionCount: exceptionCandidateRows.length,
    rejectedRows,
    needsReviewCount,
    duplicateCount,
    missingOrInvalidCount,
    conflictCount,
    excelGrossAmount: paiseToRupees(excelGrossPaise),
    warnings,
  };
}

export function formatClaimForClient(row: Record<string, unknown>, srNo: number): MedicalClaimItem {
  const claimed = roundCurrency(Math.max(0, Number(row.amount_claimed) || 0));
  const passed = roundCurrency(Math.max(0, Number(row.amount_passed) || 0));
  const pending = roundCurrency(Math.max(0, claimed - passed));
  const explicitOverride = String(row.claim_status_override || '').trim();
  const remarks = String(row.remarks || '').trim();
  const evalResult = evaluatePortalClaimStatusAndAmounts(
    claimed,
    passed,
    explicitOverride,
    remarks
  );

  const subBillNo = String(row.sub_bill_no || row.claim_ref || '').trim();
  const patientRelation = String(row.patient_relation || '').trim();

  return {
    id: String(row.id || ''),
    srNo,
    subBillNo,
    cisfNo: String(row.cisf_no || ''),
    rank: String(row.rank || '-'),
    personnelName: String(row.personnel_name || ''),
    patientRelation,
    amountClaimed: claimed,
    amountPassed: passed,
    amountPending: pending,
    claimStatus: evalResult.claimStatus,
    pendingStatus: evalResult.pendingStatus,
    pendingOrNotPassedAmount: evalResult.pendingOrNotPassedAmount,
    amountClassification: evalResult.amountClassification,
    includeInPendingSection: evalResult.includeInPendingSection,
    claimRef: String(row.claim_ref || subBillNo || ''),
    remarks,
    hospitalName: String(row.hospital_name || ''),
    sourceRow: Number(row.source_row) || srNo,
    updatedAt: String(row.updated_at || row.created_at || ''),
    sourceType: 'master',
  };
}

export function summarizeClaimsForClient(
  rows: Array<Record<string, unknown>>,
  writerClaims: MedicalClaimItem[] = [],
  fallbackPersonnel: ClaimPersonnelInfo | null = null,
  verificationSource: 'master' | 'nominal_roll' = 'master'
) {
  const masterClaims = rows.map((row, idx) => formatClaimForClient(row, idx + 1));
  const numberedWriterClaims = writerClaims.map((wc, idx) => ({
    ...wc,
    srNo: masterClaims.length + idx + 1,
    subBillNo: '',
    sourceType: 'writer' as const,
  }));
  const claims: MedicalClaimItem[] = [...masterClaims, ...numberedWriterClaims];

  let totalClaimed = 0;
  let totalPassed = 0;
  let totalPending = 0;
  let pendingSectionCount = 0;
  let pendingOnlyCount = 0;
  let notPassedOnlyCount = 0;
  let pendingOnlyAmount = 0;
  let notPassedOnlyAmount = 0;

  for (const c of masterClaims) {
    const isReturned = c.claimStatus === 'Returned';
    if (!isReturned) {
      totalClaimed = roundCurrency(totalClaimed + c.amountClaimed);
      totalPending = roundCurrency(totalPending + c.amountPending);
    }
    totalPassed = roundCurrency(totalPassed + c.amountPassed);
    if (!isReturned && c.includeInPendingSection) {
      pendingSectionCount += 1;
      if (c.pendingStatus === 'Not-Passed') {
        notPassedOnlyCount += 1;
        notPassedOnlyAmount = roundCurrency(notPassedOnlyAmount + c.pendingOrNotPassedAmount);
      } else {
        pendingOnlyCount += 1;
        pendingOnlyAmount = roundCurrency(pendingOnlyAmount + c.pendingOrNotPassedAmount);
      }
    }
  }

  let writerPendingCount = 0;
  let writerPendingAmount = 0;
  let writerReturnedCount = 0;
  for (const wc of numberedWriterClaims) {
    if (wc.claimStatus === 'Returned' || wc.writerStatus === 'Returned') {
      writerReturnedCount += 1;
    } else {
      writerPendingCount += 1;
      writerPendingAmount = roundCurrency(writerPendingAmount + wc.amountClaimed);
    }
  }

  const firstMaster = masterClaims[0];
  const firstWriter = numberedWriterClaims[0];
  const resolvedPersonnel: ClaimPersonnelInfo | null = firstMaster
    ? {
        cisfNo: firstMaster.cisfNo,
        rank: firstMaster.rank,
        name: firstMaster.personnelName,
      }
    : fallbackPersonnel
      ? fallbackPersonnel
      : firstWriter
        ? {
            cisfNo: firstWriter.cisfNo,
            rank: firstWriter.rank,
            name: firstWriter.personnelName,
          }
        : null;

  return {
    personnel: resolvedPersonnel,
    summary: {
      totalClaims: masterClaims.length + numberedWriterClaims.length,
      masterClaimsCount: masterClaims.length,
      totalClaimed,
      totalPassed,
      totalPending,
      pendingSectionCount,
      pendingOnlyCount,
      notPassedOnlyCount,
      pendingOnlyAmount,
      notPassedOnlyAmount,
      writerClaimsCount: numberedWriterClaims.length,
      writerPendingCount,
      writerPendingAmount,
      writerReturnedCount,
      verificationSource,
    },
    claims,
  };
}

function isRpcMissingError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '');
  const lower = msg.toLowerCase();
  return (
    code === 'PGRST202' ||
    code === '42883' ||
    msg.includes('Could not find the function') ||
    (lower.includes('function public.import_medical_claims_batch') && lower.includes('does not exist')) ||
    (lower.includes('function public.delete_claim_import_batch') && lower.includes('does not exist')) ||
    (lower.includes('function public.claim_verify_') && lower.includes('does not exist'))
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
const WORK_SNAPSHOT_PREFIX = '__claim_portal__::snapshot::';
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
    msg.includes('uploaded_by_user_id') ||
    msg.includes('sub_bill_no') ||
    msg.includes('patient_relation') ||
    msg.includes('amount_mismatch_approved') ||
    msg.includes('exception_approved_by') ||
    msg.includes('exception_approved_at') ||
    msg.includes('exception_reason') ||
    msg.includes('account_last4_hash') ||
    msg.includes('masked_account')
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
  subBillNo?: string;
  patientRelation?: string;
  rank: string;
  personnelName: string;
  amountClaimed: number;
  claimRef?: string;
}): string {
  const cisfNorm = normalizeCisfNo(input.cisfNoNorm);
  const acctHash = String(input.accountHash || '').trim().toLowerCase();
  const refNorm = normalizeIdentityPart(input.claimRef || '').replace(/\s+/g, '');
  const subBillNorm = normalizeIdentityPart(input.subBillNo || '').replace(/\s+/g, '');
  const patientRelNorm = normalizeIdentityPart(input.patientRelation || '');
  const rankNorm = normalizeIdentityPart(input.rank || '-');
  const nameNorm = normalizeIdentityPart(input.personnelName);
  const claimedPaise = toPaise(input.amountClaimed);
  const sigHex = crypto
    .createHash('sha256')
    .update(
      `${cisfNorm}|${acctHash}|${subBillNorm}|${rankNorm}|${nameNorm}|${patientRelNorm}|${claimedPaise}|${refNorm}`
    )
    .digest('hex')
    .slice(0, 24);
  return `CLM:${sigHex}`;
}

function isCanonicalClaimKey(claimKey: string, baseSignature: string): boolean {
  if (!claimKey) return false;
  if (claimKey === `${baseSignature}:REF`) return true;
  if (
    claimKey.startsWith(`${baseSignature}:REF:`) &&
    /^\d+$/.test(claimKey.slice(baseSignature.length + 5))
  ) {
    return true;
  }
  return (
    claimKey.startsWith(`${baseSignature}:`) &&
    /^\d+$/.test(claimKey.slice(baseSignature.length + 1))
  );
}

function haveClaimFieldsChanged(
  existing: Record<string, unknown>,
  incoming: {
    sub_bill_no?: string;
    cisf_no: string;
    cisf_no_norm: string;
    rank: string;
    personnel_name: string;
    patient_relation?: string;
    amount_claimed: number;
    amount_passed: number;
    account_hash: string;
    account_last4_hash?: string;
    masked_account?: string;
    claim_ref: string;
    claim_status_override: string;
    remarks: string;
    hospital_name: string;
    amount_mismatch_approved?: boolean;
  }
): boolean {
  if (String(existing.sub_bill_no || '').trim() !== String(incoming.sub_bill_no || '').trim()) {
    return true;
  }
  if (String(existing.cisf_no || '').trim() !== incoming.cisf_no.trim()) return true;
  if (normalizeCisfNo(String(existing.cisf_no_norm || '')) !== incoming.cisf_no_norm) return true;
  if (String(existing.rank || '-').trim() !== (incoming.rank.trim() || '-')) return true;
  if (String(existing.personnel_name || '').trim() !== incoming.personnel_name.trim()) return true;
  if (
    String(existing.patient_relation || '').trim() !== String(incoming.patient_relation || '').trim()
  ) {
    return true;
  }
  if (roundCurrency(Number(existing.amount_claimed) || 0) !== roundCurrency(incoming.amount_claimed)) {
    return true;
  }
  if (roundCurrency(Number(existing.amount_passed) || 0) !== roundCurrency(incoming.amount_passed)) {
    return true;
  }
  if (String(existing.account_hash || '').trim() !== incoming.account_hash.trim()) return true;
  if (
    incoming.account_last4_hash &&
    String(existing.account_last4_hash || '').trim() !== incoming.account_last4_hash.trim()
  ) {
    return true;
  }
  if (
    incoming.masked_account &&
    String(existing.masked_account || '').trim() !== incoming.masked_account.trim()
  ) {
    return true;
  }
  if (String(existing.claim_ref || '').trim() !== incoming.claim_ref.trim()) return true;
  if (
    String(existing.claim_status_override || '').trim() !==
    incoming.claim_status_override.trim()
  ) {
    return true;
  }
  if (String(existing.remarks || '').trim() !== incoming.remarks.trim()) return true;
  if (String(existing.hospital_name || '').trim() !== incoming.hospital_name.trim()) return true;
  if (Boolean(existing.amount_mismatch_approved) !== Boolean(incoming.amount_mismatch_approved)) {
    return true;
  }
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
      subBillNo: String(row.sub_bill_no || ''),
      patientRelation: String(row.patient_relation || ''),
      rank: String(row.rank || '-'),
      personnelName: String(row.personnel_name || ''),
      amountClaimed: Number(row.amount_claimed) || 0,
      claimRef: String(row.claim_ref || ''),
    });

    const existingKey = String(row.claim_key || '').trim();
    if (isCanonicalClaimKey(existingKey, baseSig)) {
      return { row, canonicalKey: existingKey };
    }

    const bGroup = batchKeyFn(row);
    const occKey = `${bGroup}::${baseSig}`;
    const nextOcc = (batchOccMap.get(occKey) || 0) + 1;
    batchOccMap.set(occKey, nextOcc);
    if (String(row.claim_ref || '').trim()) {
      return {
        row,
        canonicalKey: nextOcc === 1 ? `${baseSig}:REF` : `${baseSig}:REF:${nextOcc}`,
      };
    }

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
  const cisfVariants = buildCisfLookupVariants(normCisf);
  const sharedBucketIds = cisfVariants.map((v) => `${WORK_CLAIM_PREFIX}${v}`);
  const userBucketQueries = cisfVariants.map((v) =>
    admin
      .from('user_work')
      .select('content')
      .like('id', `${WORK_USER_ROOT_PREFIX}%::cisf::${v}`)
  );

  const [adminBucketRes, ...userBucketsResults] = await Promise.all([
    admin
      .from('user_work')
      .select('content')
      .in('id', sharedBucketIds),
    ...userBucketQueries,
  ]);

  if (adminBucketRes.error) throw adminBucketRes.error;
  for (const res of userBucketsResults) {
    if (res.error) throw res.error;
  }

  const combinedRows: Array<Record<string, unknown>> = [];
  for (const row of adminBucketRes.data || []) {
    const content = (row.content || null) as { claims?: Array<Record<string, unknown>> } | null;
    if (Array.isArray(content?.claims)) {
      combinedRows.push(...content.claims);
    }
  }

  for (const res of userBucketsResults) {
    for (const row of res.data || []) {
      const content = (row.content || null) as { claims?: Array<Record<string, unknown>> } | null;
      if (Array.isArray(content?.claims)) {
        combinedRows.push(...content.claims);
      }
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

async function clearAllFallbackClaimStores(admin: SupabaseClient): Promise<void> {
  const prefixes = [
    `${WORK_CLAIM_PREFIX}%`,
    `${WORK_HISTORY_PREFIX}%`,
    `${WORK_SNAPSHOT_PREFIX}%`,
    `${WORK_USER_ROOT_PREFIX}%::cisf::%`,
    `${WORK_USER_ROOT_PREFIX}%::history::%`,
  ];
  for (const pattern of prefixes) {
    const { error } = await admin.from('user_work').delete().like('id', pattern);
    if (error && !isMissingClaimTableError(error)) {
      throw error;
    }
  }
}

function dbRowToCanonicalRecord(
  r: Record<string, unknown>,
  fallbackTs = ''
): ReconcileCanonicalClaimRecord {
  const cisfNorm = normalizeCisfNo(String(r.cisf_no_norm || r.cisf_no || ''));
  return {
    id: r.id ? String(r.id) : undefined,
    claimKey: String(r.claim_key || r.id || ''),
    subBillNo: String(r.sub_bill_no || ''),
    cisfNo: String(r.cisf_no || cisfNorm),
    cisfNoNorm: cisfNorm,
    rank: String(r.rank || '-'),
    personnelName: String(r.personnel_name || ''),
    patientRelation: String(r.patient_relation || ''),
    amountClaimed: paiseToRupees(Math.max(0, toPaise(r.amount_claimed))),
    amountPassed: paiseToRupees(Math.max(0, toPaise(r.amount_passed))),
    accountHash: String(r.account_hash || ''),
    accountLast4Hash: String(r.account_last4_hash || ''),
    maskedAccount: String(r.masked_account || ''),
    claimRef: String(r.claim_ref || ''),
    claimStatusOverride: String(r.claim_status_override || ''),
    remarks: String(r.remarks || ''),
    hospitalName: String(r.hospital_name || ''),
    sourceRow: Number(r.source_row) || 0,
    createdAt: String(r.created_at || fallbackTs || ''),
    updatedAt: String(r.updated_at || r.created_at || fallbackTs || ''),
    amountMismatchApproved: Boolean(r.amount_mismatch_approved),
    exceptionApprovedBy: String(r.exception_approved_by || ''),
    exceptionApprovedAt: r.exception_approved_at ? String(r.exception_approved_at) : null,
    exceptionReason: String(r.exception_reason || ''),
  };
}

export function getAnalyticsClassifierDeps() {
  return {
    classifyStatus: classifyClaimAnalyticsStatus,
    classifyManagementType: classifyManagementPendingClaimType,
    extractDateYearMonth: extractAnalyticsRemarksDateYearMonth,
    normalizeCisfNo,
  };
}

async function loadAllCanonicalDbClaimRecords(admin: SupabaseClient): Promise<{
  mode: 'primary' | 'fallback';
  records: ReconcileCanonicalClaimRecord[];
  rawRowsByKey: Map<string, Record<string, unknown>>;
  latestHistoryTs: string;
}> {
  const [primaryRes, latestHistRes] = await Promise.all([
    fetchAllPrimaryMedicalClaims(admin, '*').catch((err) => ({
      rows: [] as Array<Record<string, unknown>>,
      tableMissing: isMissingClaimColumnOrTableError(err),
    })),
    (async () => {
      try {
        const r = await admin
          .from('claim_import_history')
          .select('created_at')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        return (r.data as { created_at?: string } | null)?.created_at || null;
      } catch {
        return null;
      }
    })(),
  ]);

  let latestHistoryTs = latestHistRes ? String(latestHistRes) : '';
  const rawRowsByKey = new Map<string, Record<string, unknown>>();

  if (!primaryRes.tableMissing) {
    const records = primaryRes.rows.map((r) => {
      if (r.claim_key) rawRowsByKey.set(String(r.claim_key), r);
      return dbRowToCanonicalRecord(r);
    });
    return { mode: 'primary', records, rawRowsByKey, latestHistoryTs };
  }

  const [adminBuckets, userBuckets, histWork] = await Promise.all([
    fallbackLoadClaimBuckets(admin, WORK_CLAIM_PREFIX),
    fallbackLoadClaimBuckets(admin, `${WORK_USER_ROOT_PREFIX}%::cisf::`),
    Promise.all([
      admin
        .from('user_work')
        .select('created_at, content')
        .like('id', `${WORK_HISTORY_PREFIX}%`)
        .order('created_at', { ascending: false })
        .limit(1),
      admin
        .from('user_work')
        .select('created_at, content')
        .like('id', `${WORK_USER_ROOT_PREFIX}%::history::%`)
        .order('created_at', { ascending: false })
        .limit(1),
    ]),
  ]);

  const histCandidates = [...(histWork[0].data || []), ...(histWork[1].data || [])]
    .map((row: Record<string, unknown>) =>
      String((row.content as { created_at?: string } | null)?.created_at || row.created_at || '')
    )
    .filter(Boolean)
    .sort((a, b) => Date.parse(b) - Date.parse(a));
  if (histCandidates[0]) {
    latestHistoryTs = histCandidates[0];
  }

  const records: ReconcileCanonicalClaimRecord[] = [];
  for (const bucket of [...adminBuckets, ...userBuckets]) {
    const claims = Array.isArray(bucket.content?.claims) ? bucket.content.claims : [];
    for (const c of claims) {
      if (c.claim_key) rawRowsByKey.set(String(c.claim_key), c);
      records.push(dbRowToCanonicalRecord(c, bucket.updated_at || bucket.created_at || ''));
    }
  }

  return { mode: 'fallback', records, rawRowsByKey, latestHistoryTs };
}

async function loadReconciliationStateSnapshot(
  admin: SupabaseClient
): Promise<AdminReconciliationStateSnapshot | null> {
  try {
    const { data, error } = await admin
      .from('claim_reconciliation_state')
      .select('state_payload')
      .eq('id', 'singleton')
      .maybeSingle();
    if (!error && data && (data as { state_payload?: unknown }).state_payload) {
      return (data as { state_payload: AdminReconciliationStateSnapshot }).state_payload;
    }
  } catch {
    // Table may not exist yet -> fall back to user_work
  }

  try {
    const { data, error } = await admin
      .from('user_work')
      .select('content')
      .eq('id', WORK_RECONCILE_STATE_ID)
      .maybeSingle();
    if (!error && data && (data as { content?: unknown }).content) {
      return (data as { content: AdminReconciliationStateSnapshot }).content;
    }
  } catch {
    // ignore
  }
  return null;
}

async function saveReconciliationStateSnapshot(
  admin: SupabaseClient,
  uid: string,
  snapshot: AdminReconciliationStateSnapshot
): Promise<void> {
  try {
    const { error } = await admin.from('claim_reconciliation_state').upsert(
      {
        id: 'singleton',
        status: snapshot.status,
        requires_reconciliation: snapshot.requiresReconciliation,
        last_reconciled_at: snapshot.lastReconciledAt,
        last_reconciled_by: snapshot.lastReconciledBy,
        state_payload: snapshot,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'id' }
    );
    if (!error) return;
  } catch {
    // Fall back to user_work if schema migration hasn't been applied
  }

  await admin.from('user_work').upsert(
    {
      id: WORK_RECONCILE_STATE_ID,
      user_id: uid,
      title: '__CLAIM_PORTAL_RECONCILE_STATE__',
      content: snapshot,
    },
    { onConflict: 'id' }
  );
}

async function saveReconciliationBackupSnapshot(
  admin: SupabaseClient,
  uid: string,
  backupPayload: {
    backupId: string;
    createdBy: string;
    createdAt: string;
    fileName: string;
    scope: { year: number | 'all'; month: number | 'all' };
    affectedRecordsCount: number;
    records: Array<Record<string, unknown>>;
  }
): Promise<void> {
  try {
    const { error } = await admin.from('claim_reconciliation_backups').insert({
      id: backupPayload.backupId,
      created_by: backupPayload.createdBy,
      created_by_user_id: uid,
      file_name: backupPayload.fileName,
      scope_year: String(backupPayload.scope.year),
      scope_month: String(backupPayload.scope.month),
      affected_records_count: backupPayload.affectedRecordsCount,
      backup_payload: backupPayload.records,
      created_at: backupPayload.createdAt,
    });
    if (!error) return;
  } catch {
    // Fall back to user_work if backup table hasn't been migrated yet
  }

  await admin.from('user_work').upsert(
    {
      id: `${WORK_RECONCILE_BACKUP_PREFIX}${backupPayload.backupId}`,
      user_id: uid,
      title: '__CLAIM_PORTAL_RECONCILE_BACKUP__',
      content: backupPayload,
    },
    { onConflict: 'id' }
  );
}

async function fetchLiveClaimPortalStats(admin: SupabaseClient): Promise<ClaimPortalStats> {
  const [{ records, latestHistoryTs }, lastState] = await Promise.all([
    loadAllCanonicalDbClaimRecords(admin),
    loadReconciliationStateSnapshot(admin),
  ]);

  const analyticsInputs: AnalyticsClaimInputRow[] = records.map((r) => ({
    claimKey: r.claimKey,
    cisfNoNorm: r.cisfNoNorm,
    subBillNo: r.subBillNo,
    amountClaimed: r.amountClaimed,
    amountPassed: r.amountPassed,
    claimStatusOverride: r.claimStatusOverride,
    remarks: r.remarks,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  }));

  const analytics = computeClaimRegisterAnalytics(
    analyticsInputs,
    { year: 'all', month: 'all' },
    latestHistoryTs || null,
    lastState
  );

  const uniquePersonnelSet = new Set<string>();
  const { allUniqueRows } = dedupeAndFilterAnalyticsRows(records, 'all', 'all');
  for (const r of allUniqueRows) {
    const norm = normalizeCisfNo(r.cisfNoNorm || r.cisfNo || '');
    if (norm) uniquePersonnelSet.add(norm);
  }

  const unitPendingCount =
    analytics.breakdown.find((b) => b.key === 'unit_pending')?.count || 0;
  const managementPendingCount =
    analytics.breakdown.find((b) => b.key === 'management_pending')?.count || 0;
  const passedCount = analytics.breakdown.find((b) => b.key === 'passed')?.count || 0;
  const returnedBucket = analytics.breakdown.find((b) => b.key === 'returned');
  const ipdCount =
    analytics.managementPendingBreakdown?.find((m) => m.key === 'ipd')?.count || 0;
  const opdCount =
    analytics.managementPendingBreakdown?.find((m) => m.key === 'opd')?.count || 0;

  return {
    totalClaims: analytics.summary.totalClaims,
    uniquePersonnel: uniquePersonnelSet.size,
    totalClaimed: analytics.summary.totalClaimed,
    totalPassed: analytics.summary.totalPassed,
    totalPending: analytics.summary.totalPending,
    grossClaimed: analytics.summary.grossClaimed,
    returnedCount: returnedBucket?.count || 0,
    returnedAmount: returnedBucket?.amountClaimed || 0,
    unitPendingCount,
    managementPendingCount,
    ipdCount,
    opdCount,
    passedCount,
    requiresReconciliation: Boolean(analytics.reconciliation?.requiresReconciliation),
    lastUpdated: analytics.lastUpdated,
  };
}

export interface DeleteClaimBatchResult {
  batchId: string;
  deletedHistoryCount: number;
  deletedClaimsCount: number;
  restoredClaimsCount: number;
  orphanClaimsCleaned: number;
  remainingHistoryCount: number;
  registerCleared: boolean;
  stats: {
    totalClaims: number;
    uniquePersonnel: number;
    totalClaimed: number;
    totalPassed: number;
    totalPending: number;
  };
}

async function cleanupFallbackUserWorkForBatch(
  admin: SupabaseClient,
  batchId: string,
  knownRemainingIds: Set<string> | null
): Promise<{
  deletedHistoryCount: number;
  deletedClaimsCount: number;
  restoredClaimsCount: number;
  orphanClaimsCleaned: number;
  remainingHistoryCount: number;
  registerCleared: boolean;
}> {
  if (knownRemainingIds !== null && knownRemainingIds.size === 0) {
    await clearAllFallbackClaimStores(admin);
    return {
      deletedHistoryCount: 0,
      deletedClaimsCount: 0,
      restoredClaimsCount: 0,
      orphanClaimsCleaned: 0,
      remainingHistoryCount: 0,
      registerCleared: true,
    };
  }

  const [histAdminRes, histUserRes, snapRes, allClaimBuckets] = await Promise.all([
    admin
      .from('user_work')
      .select('id, content')
      .like('id', `${WORK_HISTORY_PREFIX}%`),
    admin
      .from('user_work')
      .select('id, content')
      .like('id', `${WORK_USER_ROOT_PREFIX}%::history::%`),
    admin
      .from('user_work')
      .select('id, content')
      .like('id', `${WORK_SNAPSHOT_PREFIX}%`),
    Promise.all([
      fallbackLoadClaimBuckets(admin, WORK_CLAIM_PREFIX),
      fallbackLoadClaimBuckets(admin, `${WORK_USER_ROOT_PREFIX}%::cisf::`),
    ]).then(([a, b]) => [...a, ...b]),
  ]);

  if (histAdminRes.error && !isMissingClaimTableError(histAdminRes.error)) throw histAdminRes.error;
  if (histUserRes.error && !isMissingClaimTableError(histUserRes.error)) throw histUserRes.error;

  const allHistRows = [...(histAdminRes.data || []), ...(histUserRes.data || [])] as Array<{
    id: string;
    content?: { id?: string; storage_path?: string };
  }>;

  const matchingHistIds: string[] = [];
  const derivedRemainingIds = new Set<string>();
  for (const hr of allHistRows) {
    const hBatchId = String(hr.content?.id || hr.id.split('::history::').pop() || '').trim();
    if (hBatchId === batchId || hr.id === `${WORK_HISTORY_PREFIX}${batchId}`) {
      matchingHistIds.push(hr.id);
    } else if (hBatchId) {
      derivedRemainingIds.add(hBatchId);
    }
  }

  if (matchingHistIds.length > 0) {
    const { error: delHistWorkErr } = await admin.from('user_work').delete().in('id', matchingHistIds);
    if (delHistWorkErr) throw delHistWorkErr;
  }

  const validIds = knownRemainingIds ?? derivedRemainingIds;
  if (validIds.size === 0) {
    let totalWiped = 0;
    for (const b of allClaimBuckets) {
      totalWiped += Array.isArray(b.content?.claims) ? b.content.claims.length : 0;
    }
    await clearAllFallbackClaimStores(admin);
    return {
      deletedHistoryCount: matchingHistIds.length,
      deletedClaimsCount: totalWiped,
      restoredClaimsCount: 0,
      orphanClaimsCleaned: totalWiped,
      remainingHistoryCount: 0,
      registerCleared: true,
    };
  }

  // Restore snapshot entries from this batch whose prev_batch_id is still valid
  const snapMap = new Map<string, { prev_batch_id: string; prev_row: Record<string, unknown> }>();
  const snapRows = (snapRes.data || []) as Array<{
    id: string;
    content?: {
      batchId?: string;
      entries?: Array<{
        claim_key?: string;
        prev_batch_id?: string;
        prev_row?: Record<string, unknown>;
      }>;
    };
  }>;

  const targetSnapId = `${WORK_SNAPSHOT_PREFIX}${batchId}`;
  for (const sr of snapRows) {
    if (sr.id === targetSnapId || sr.content?.batchId === batchId) {
      for (const entry of sr.content?.entries || []) {
        const ck = String(entry.claim_key || '');
        const pbid = String(entry.prev_batch_id || '').trim();
        if (ck && pbid && validIds.has(pbid) && entry.prev_row) {
          snapMap.set(ck, { prev_batch_id: pbid, prev_row: entry.prev_row });
        }
      }
      await admin.from('user_work').delete().eq('id', sr.id);
    }
  }

  let deletedClaimsCount = 0;
  let restoredClaimsCount = 0;
  let orphanClaimsCleaned = 0;

  for (const bucket of allClaimBuckets) {
    const claims = Array.isArray(bucket.content?.claims) ? bucket.content.claims : [];
    const nextClaims: Array<Record<string, unknown>> = [];
    let modified = false;

    for (const c of claims) {
      const cBatchId = String(c.batch_id || '').trim();
      const cKey = String(c.claim_key || '');
      if (cBatchId === batchId) {
        const snap = cKey ? snapMap.get(cKey) : undefined;
        if (snap) {
          nextClaims.push({
            ...snap.prev_row,
            claim_key: cKey,
            batch_id: snap.prev_batch_id,
            updated_at: new Date().toISOString(),
          });
          restoredClaimsCount += 1;
        } else {
          deletedClaimsCount += 1;
        }
        modified = true;
      } else if (!cBatchId || !validIds.has(cBatchId)) {
        orphanClaimsCleaned += 1;
        modified = true;
      } else {
        nextClaims.push(c);
      }
    }

    if (modified) {
      if (nextClaims.length === 0) {
        const { error: delBucketErr } = await admin.from('user_work').delete().eq('id', bucket.id);
        if (delBucketErr) throw delBucketErr;
      } else {
        const { error: updBucketErr } = await admin
          .from('user_work')
          .update({ content: { ...bucket.content, claims: nextClaims } })
          .eq('id', bucket.id);
        if (updBucketErr) throw updBucketErr;
      }
    }
  }

  return {
    deletedHistoryCount: matchingHistIds.length,
    deletedClaimsCount,
    restoredClaimsCount,
    orphanClaimsCleaned,
    remainingHistoryCount: validIds.size,
    registerCleared: false,
  };
}

export async function deleteClaimUploadBatch(
  admin: SupabaseClient,
  batchId: string
): Promise<DeleteClaimBatchResult> {
  let storagePath: string | null = null;
  try {
    const histLookup = await admin
      .from('claim_import_history')
      .select('storage_path')
      .eq('id', batchId)
      .maybeSingle();
    if (!histLookup.error && histLookup.data && typeof histLookup.data.storage_path === 'string') {
      storagePath = histLookup.data.storage_path.trim() || null;
    }
  } catch {
    // Best-effort storage path lookup
  }

  let deletedHistoryCount = 0;
  let deletedClaimsCount = 0;
  let restoredClaimsCount = 0;
  let orphanClaimsCleaned = 0;
  let remainingHistoryCount = 0;
  let registerCleared = false;

  const { data: rpcData, error: rpcErr } = await admin.rpc('delete_claim_import_batch', {
    p_batch_id: batchId,
  });

  if (!rpcErr && rpcData) {
    const r = rpcData as {
      ok?: boolean;
      deleted_history_count?: number;
      deleted_claims_count?: number;
      restored_claims_count?: number;
      orphan_claims_cleaned?: number;
      remaining_history_count?: number;
      register_cleared?: boolean;
    };
    if (r.ok === false) {
      throw new Error('Atomic database batch deletion reported failure.');
    }
    deletedHistoryCount = Number(r.deleted_history_count) || 0;
    deletedClaimsCount = Number(r.deleted_claims_count) || 0;
    restoredClaimsCount = Number(r.restored_claims_count) || 0;
    orphanClaimsCleaned = Number(r.orphan_claims_cleaned) || 0;
    remainingHistoryCount = Number(r.remaining_history_count) || 0;
    registerCleared = Boolean(r.register_cleared) || remainingHistoryCount === 0;

    if (remainingHistoryCount === 0) {
      await clearAllFallbackClaimStores(admin);
    } else {
      const { data: remHist } = await admin.from('claim_import_history').select('id');
      const remSet = new Set(
        ((remHist || []) as Array<{ id?: string }>).map((h) => String(h.id || '').trim()).filter(Boolean)
      );
      await cleanupFallbackUserWorkForBatch(admin, batchId, remSet);
    }
  } else if (isRpcMissingError(rpcErr)) {
    // Fallback when delete_claim_import_batch SQL RPC is not yet installed
    const { data: delHistRows, error: delHistErr } = await admin
      .from('claim_import_history')
      .delete()
      .eq('id', batchId)
      .select('id');

    if (isMissingClaimTableError(delHistErr)) {
      const fbRes = await cleanupFallbackUserWorkForBatch(admin, batchId, null);
      deletedHistoryCount = fbRes.deletedHistoryCount;
      deletedClaimsCount = fbRes.deletedClaimsCount;
      restoredClaimsCount = fbRes.restoredClaimsCount;
      orphanClaimsCleaned = fbRes.orphanClaimsCleaned;
      remainingHistoryCount = fbRes.remainingHistoryCount;
      registerCleared = fbRes.registerCleared;
    } else {
      if (delHistErr) throw delHistErr;
      deletedHistoryCount = (delHistRows || []).length;

      const { data: remHistRows, error: remHistErr } = await admin
        .from('claim_import_history')
        .select('id');
      if (remHistErr) throw remHistErr;

      const remainingIds = new Set(
        ((remHistRows || []) as Array<{ id?: string }>)
          .map((r) => String(r.id || '').trim())
          .filter(Boolean)
      );
      remainingHistoryCount = remainingIds.size;

      // Remove prior snapshots pointing back to this deleted batch
      const { error: delPrevSnapErr } = await admin
        .from('claim_batch_snapshots')
        .delete()
        .eq('prev_batch_id', batchId);
      if (delPrevSnapErr && !isMissingClaimTableError(delPrevSnapErr)) {
        console.warn('Snapshot prev_batch_id cleanup warning:', delPrevSnapErr.message);
      }

      if (remainingIds.size === 0) {
        const { error: wipeErr, count: wipedCount } = await admin
          .from('medical_claims')
          .delete({ count: 'exact' })
          .not('id', 'is', null);
        if (wipeErr) throw wipeErr;

        deletedClaimsCount = wipedCount ?? 0;
        orphanClaimsCleaned = wipedCount ?? 0;
        registerCleared = true;

        const { error: clearSnapErr } = await admin
          .from('claim_batch_snapshots')
          .delete()
          .not('batch_id', 'is', null);
        if (clearSnapErr && !isMissingClaimTableError(clearSnapErr)) {
          console.warn('Snapshot table clear warning:', clearSnapErr.message);
        }

        await clearAllFallbackClaimStores(admin);
      } else {
        // Restore Update & Merge snapshots for claims that belonged to remaining valid batches
        const { data: snapRows, error: snapFetchErr } = await admin
          .from('claim_batch_snapshots')
          .select('claim_key, prev_batch_id, prev_row')
          .eq('batch_id', batchId);

        if (snapFetchErr && !isMissingClaimTableError(snapFetchErr)) {
          console.warn('Snapshot lookup warning:', snapFetchErr.message);
        }

        for (const snap of (snapRows || []) as Array<{
          claim_key?: string;
          prev_batch_id?: string;
          prev_row?: Record<string, unknown>;
        }>) {
          const ck = String(snap.claim_key || '').trim();
          const prevBatch = String(snap.prev_batch_id || '').trim();
          const prevRow = snap.prev_row || {};
          if (!ck || !prevBatch || !remainingIds.has(prevBatch)) continue;

          const restorePayload = {
            sub_bill_no: String(prevRow.sub_bill_no ?? ''),
            cisf_no: String(prevRow.cisf_no ?? ''),
            cisf_no_norm: String(prevRow.cisf_no_norm ?? ''),
            rank: String(prevRow.rank || '-'),
            personnel_name: String(prevRow.personnel_name ?? ''),
            patient_relation: String(prevRow.patient_relation ?? ''),
            amount_claimed: Number(prevRow.amount_claimed) || 0,
            amount_passed: Number(prevRow.amount_passed) || 0,
            account_hash: String(prevRow.account_hash ?? ''),
            account_last4_hash: String(prevRow.account_last4_hash ?? ''),
            masked_account: String(prevRow.masked_account ?? ''),
            claim_ref: String(prevRow.claim_ref ?? ''),
            claim_status_override: String(prevRow.claim_status_override ?? ''),
            remarks: String(prevRow.remarks ?? ''),
            hospital_name: String(prevRow.hospital_name ?? ''),
            source_row: Number(prevRow.source_row) || 0,
            batch_id: prevBatch,
            uploaded_by_user_id: (prevRow.uploaded_by_user_id as string | null) ?? null,
            owner_scope: String(prevRow.owner_scope || 'admin'),
            amount_mismatch_approved: Boolean(prevRow.amount_mismatch_approved),
            exception_approved_by: String(prevRow.exception_approved_by ?? ''),
            exception_approved_at: (prevRow.exception_approved_at as string | null) ?? null,
            exception_reason: String(prevRow.exception_reason ?? ''),
            updated_at: new Date().toISOString(),
          };
          let { data: restoredRows, error: restoreErr } = await admin
            .from('medical_claims')
            .update(restorePayload)
            .eq('claim_key', ck)
            .eq('batch_id', batchId)
            .select('id');
          if (restoreErr && isMissingClaimColumnOrTableError(restoreErr)) {
            const {
              amount_mismatch_approved: _ama,
              exception_approved_by: _eab,
              exception_approved_at: _eaa,
              exception_reason: _er,
              account_last4_hash: _al4,
              masked_account: _ma,
              ...legacyRestore
            } = restorePayload;
            const retryRes = await admin
              .from('medical_claims')
              .update(legacyRestore)
              .eq('claim_key', ck)
              .eq('batch_id', batchId)
              .select('id');
            restoredRows = retryRes.data;
            restoreErr = retryRes.error;
          }
          if (restoreErr) throw restoreErr;
          if ((restoredRows || []).length > 0) {
            restoredClaimsCount += restoredRows!.length;
          }
        }

        try {
          await admin.from('claim_batch_snapshots').delete().eq('batch_id', batchId);
        } catch {
          // Snapshot table may not exist yet on legacy DBs
        }

        const { error: delBatchClaimsErr, count: batchDeletedCount } = await admin
          .from('medical_claims')
          .delete({ count: 'exact' })
          .eq('batch_id', batchId);
        if (delBatchClaimsErr) throw delBatchClaimsErr;
        deletedClaimsCount = batchDeletedCount ?? 0;

        // Clean up any orphaned records with missing or non-existent batch_id references
        const { rows: remainingClaimRows, tableMissing } = await fetchAllPrimaryMedicalClaims(
          admin,
          'id, batch_id'
        );
        if (!tableMissing) {
          const orphanIds = remainingClaimRows
            .filter((r) => {
              const b = String(r.batch_id || '').trim();
              return !b || !remainingIds.has(b);
            })
            .map((r) => String(r.id || '').trim())
            .filter(Boolean);

          for (let i = 0; i < orphanIds.length; i += 200) {
            const { error: orphanErr, count: orphanDelCount } = await admin
              .from('medical_claims')
              .delete({ count: 'exact' })
              .in('id', orphanIds.slice(i, i + 200));
            if (orphanErr) throw orphanErr;
            orphanClaimsCleaned += orphanDelCount ?? 0;
          }
        }

        await cleanupFallbackUserWorkForBatch(admin, batchId, remainingIds);
      }
    }
  } else if (rpcErr) {
    throw rpcErr;
  }

  if (storagePath) {
    try {
      await admin.storage.from('claim-excels').remove([storagePath]);
    } catch {
      // Non-fatal: Excel archive may already have been deleted or not stored
    }
  }

  const stats = await fetchLiveClaimPortalStats(admin);

  return {
    batchId,
    deletedHistoryCount,
    deletedClaimsCount,
    restoredClaimsCount,
    orphanClaimsCleaned,
    remainingHistoryCount,
    registerCleared,
    stats,
  };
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
      const dbCanonicalRecords: ReconcileCanonicalClaimRecord[] = [];
      const admin = createAdminClient(url, serviceRoleKey);
      if (admin) {
        try {
          await ensureSharedRegisterDeduplicated(admin);
          const existingStore = await loadAllExistingClaimsMap(admin);
          for (const [k, v] of existingStore.byKey.entries()) {
            existingMap.set(k, v);
            dbCanonicalRecords.push(dbRowToCanonicalRecord(v));
          }
        } catch {
          // ignore preview lookup failure
        }
      }

      // Multi-stage resilient matching: connect modified-field Excel rows to existing DB records
      const excelCanonicalForMatch: ReconcileCanonicalClaimRecord[] = scopedRows.map((row) => ({
        claimKey: row.claimKey,
        subBillNo: row.subBillNo,
        cisfNo: row.cisfNo,
        cisfNoNorm: row.cisfNoNorm,
        rank: row.rank,
        personnelName: row.personnelName,
        patientRelation: row.patientRelation,
        amountClaimed: row.amountClaimed,
        amountPassed: row.amountPassed,
        accountHash: row.accountHash,
        accountLast4Hash: row.accountLast4Hash,
        maskedAccount: row.maskedAccount,
        claimRef: row.claimRef,
        claimStatusOverride: row.claimStatusOverride,
        remarks: row.remarks,
        hospitalName: row.hospitalName,
        sourceRow: row.sourceRow,
      }));
      const matchResult =
        dbCanonicalRecords.length > 0
          ? matchExcelClaimsToDb(
              excelCanonicalForMatch,
              dbCanonicalRecords,
              getAnalyticsClassifierDeps()
            )
          : { matched: [], unmatchedExcel: excelCanonicalForMatch, unmatchedDb: [] };
      const matchedDbKeyBySourceRow = new Map<number, string>();
      let matchedByResilientKeyCount = 0;
      for (const m of matchResult.matched) {
        matchedDbKeyBySourceRow.set(m.excelRow.sourceRow, m.dbRow.claimKey);
        if (m.matchStage !== 'exact_key') {
          matchedByResilientKeyCount += 1;
        }
      }

      let willInsertCount = 0;
      let willUpdateCount = 0;
      let willSkipUnchangedCount = 0;
      const incomingKeys = new Set<string>();

      const previewRows = scopedRows.map((row) => {
        const effectiveTargetKey = matchedDbKeyBySourceRow.get(row.sourceRow) || row.claimKey;
        incomingKeys.add(effectiveTargetKey);
        const existingRow = existingMap.get(effectiveTargetKey);
        let action: 'Insert' | 'Update' | 'Duplicate (Skip)' = 'Insert';
        if (existingRow) {
          const changed = haveClaimFieldsChanged(existingRow, {
            sub_bill_no: row.subBillNo,
            cisf_no: row.cisfNo,
            cisf_no_norm: row.cisfNoNorm,
            rank: row.rank,
            personnel_name: row.personnelName,
            patient_relation: row.patientRelation,
            amount_claimed: row.amountClaimed,
            amount_passed: row.amountPassed,
            account_hash: row.accountHash,
            account_last4_hash: row.accountLast4Hash,
            masked_account: row.maskedAccount,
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
            willSkipUnchangedCount += 1;
          }
        } else {
          willInsertCount += 1;
        }

        return {
          sourceRow: row.sourceRow,
          subBillNo: row.subBillNo,
          cisfNo: row.cisfNo,
          rank: row.rank,
          name: row.personnelName,
          patientRelation: row.patientRelation,
          amountClaimed: row.amountClaimed,
          amountPassed: row.amountPassed,
          amountPending: roundCurrency(Math.max(0, row.amountClaimed - row.amountPassed)),
          claimStatus: row.derivedStatus,
          pendingStatus: row.pendingStatus,
          claimRef: row.claimRef,
          remarks: row.remarks,
          maskedAccount: row.maskedAccount,
          action,
        };
      });

      const excessInDbCount =
        existingMap.size > 0
          ? Array.from(existingMap.keys()).filter((existingKey) => !incomingKeys.has(existingKey))
              .length
          : 0;
      const willRemoveCount = importMode === 'replace' ? excessInDbCount : 0;

      const warnings = [...parsed.warnings];
      if (matchedByResilientKeyCount > 0) {
        warnings.push(
          `${matchedByResilientKeyCount} modified record(s) matched existing database entries via CISF/Claim ID/identity signals and will update cleanly instead of creating duplicate rows.`
        );
      }
      if (importMode === 'update' && excessInDbCount > 0) {
        warnings.push(
          `${excessInDbCount} record(s) currently in the portal database do not appear in this Excel file. Use Replace All mode or Admin Data Reconciliation if those records were removed from the master register.`
        );
      }
      if (willSkipUnchangedCount > 0) {
        warnings.push(
          `${willSkipUnchangedCount} record(s) already exist unchanged in the shared Claim Register and will be skipped without being marked as rejected.`
        );
      }

      const exceptionByRow = new Map<number, ParsedClaimRow>();
      for (const er of parsed.exceptionCandidateRows) {
        exceptionByRow.set(er.sourceRow, er);
      }

      let duplicateExceptionCount = 0;
      const evaluatedParserRejected = parsed.rejectedRows.map((rej) => {
        if (!rej.canApproveException) return rej;
        const cand = exceptionByRow.get(rej.rowNumber);
        if (!cand) return rej;
        const scopedKey = scopeClaimKeyForOwner(cand.claimKey, scope);
        const existingRow = existingMap.get(scopedKey);
        if (!existingRow) return rej;

        const changed = haveClaimFieldsChanged(existingRow, {
          sub_bill_no: cand.subBillNo,
          cisf_no: cand.cisfNo,
          cisf_no_norm: cand.cisfNoNorm,
          rank: cand.rank,
          personnel_name: cand.personnelName,
          patient_relation: cand.patientRelation,
          amount_claimed: cand.amountClaimed,
          amount_passed: cand.amountPassed,
          account_hash: cand.accountHash,
          account_last4_hash: cand.accountLast4Hash,
          masked_account: cand.maskedAccount,
          claim_ref: cand.claimRef,
          claim_status_override: cand.claimStatusOverride,
          remarks: cand.remarks,
          hospital_name: cand.hospitalName,
          amount_mismatch_approved: true,
        });
        if (!changed) {
          duplicateExceptionCount += 1;
          return {
            ...rej,
            reason:
              'Already exists unchanged as an approved exception in shared Claim Register (will be skipped)',
            rejectionCategory: 'duplicate' as const,
            canSafelyImport: false,
            canApproveException: false,
            requiresCorrection: false,
            existingClaimKey: scopedKey,
          };
        }
        return rej;
      });

      const combinedRejected = evaluatedParserRejected.sort((a, b) => a.rowNumber - b.rowNumber);
      const safelyImportableRejectedCount = parsed.conditionalRejectedRows.length;
      const approvableExceptionCount = combinedRejected.filter((r) => r.canApproveException).length;

      res.json({
        ok: true,
        fileName: cleanName,
        mode: importMode,
        totalRows: parsed.totalDataRows,
        validCount: scopedRows.length,
        rejectedCount: parsed.rejectedRows.length - duplicateExceptionCount,
        needsReviewCount: parsed.needsReviewCount,
        duplicateCount: parsed.duplicateCount + duplicateExceptionCount,
        missingOrInvalidCount: Math.max(0, parsed.missingOrInvalidCount - duplicateExceptionCount),
        conflictCount: parsed.conflictCount,
        safelyImportableRejectedCount,
        approvableExceptionCount,
        willInsertCount,
        willUpdateCount,
        willSkipDuplicateCount: willSkipUnchangedCount,
        willSkipUnchangedCount,
        willRemoveCount,
        matchedByResilientKeyCount,
        excessInDbCount,
        excelGrossAmount: parsed.excelGrossAmount,
        warnings,
        previewTruncated: scopedRows.length > 150,
        rejectedTruncated: combinedRejected.length > 5000,
        previewRows: previewRows.slice(0, 150),
        rejectedRows: combinedRejected.slice(0, 5000),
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
      const {
        fileName,
        fileBase64,
        mode,
        rejectedDecision,
        approvedRejectedRows,
        confirmRejectedImport,
        approvedExceptionRows,
        confirmExceptionImport,
      } = req.body as {
        fileName?: string;
        fileBase64?: string;
        mode?: ClaimImportMode;
        rejectedDecision?: ClaimRejectedDecision;
        approvedRejectedRows?: number[] | 'all';
        confirmRejectedImport?: boolean;
        approvedExceptionRows?: number[] | 'all';
        confirmExceptionImport?: boolean;
      };

      const decision: ClaimRejectedDecision =
        rejectedDecision === 'cancel'
          ? 'cancel'
          : rejectedDecision === 'include_rejected'
            ? 'include_rejected'
            : 'valid_only';

      if (decision === 'cancel') {
        res.json({
          ok: true,
          cancelled: true,
          fileName: String(fileName || '').trim(),
          mode: mode === 'replace' ? 'replace' : 'update',
          totalRows: 0,
          importedCount: 0,
          updatedCount: 0,
          rejectedCount: 0,
          duplicateCount: 0,
          rejectedNotImportedCount: 0,
          requiresCorrectionCount: 0,
          remainingUnprocessedCount: 0,
          rejectedAttemptedCount: 0,
          rejectedImportedCount: 0,
          approvableExceptionCount: 0,
          storageSaved: false,
          rejectedRows: [],
        });
        return;
      }

      if (decision === 'include_rejected') {
        if (!confirmRejectedImport && !confirmExceptionImport) {
          res.status(400).json({
            error: 'Explicit confirmation is required before importing rejected records.',
          });
          return;
        }
      }

      const hasExceptionSelection =
        approvedExceptionRows === 'all' ||
        (Array.isArray(approvedExceptionRows) && approvedExceptionRows.length > 0);
      if (hasExceptionSelection && !confirmExceptionImport) {
        res.status(400).json({
          error:
            'Explicit confirmation is required before importing Amount Passed > Amount Claimed exception records.',
        });
        return;
      }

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

      // Evaluate Admin-approved rejected records safely against schema, duplicate, and integrity rules
      const approvedRowFilterSet =
        decision === 'include_rejected' && Array.isArray(approvedRejectedRows)
          ? new Set(approvedRejectedRows.map((n) => Number(n)).filter((n) => Number.isFinite(n)))
          : null;

      const conditionalByRowNum = new Map<number, ParsedClaimRow>();
      for (const cr of parsed.conditionalRejectedRows) {
        conditionalByRowNum.set(cr.sourceRow, cr);
      }

      const approvedExceptionRowSet =
        hasExceptionSelection && Array.isArray(approvedExceptionRows)
          ? new Set(approvedExceptionRows.map((n) => Number(n)).filter((n) => Number.isFinite(n)))
          : null;
      const exceptionByRowNum = new Map<number, ParsedClaimRow>();
      for (const er of parsed.exceptionCandidateRows) {
        exceptionByRowNum.set(er.sourceRow, er);
      }

      const approvedSafeRows: ParsedClaimRow[] = [];
      const approvedSafeRowNums = new Set<number>();
      const approvedExceptionRowNums = new Set<number>();
      let rejectedAttemptedCount = 0;
      const nowExceptionIso = new Date().toISOString();

      if (decision === 'include_rejected' || hasExceptionSelection) {
        for (const rej of parsed.rejectedRows) {
          const selectedInGeneral =
            decision === 'include_rejected' &&
            (approvedRejectedRows === 'all' ||
              approvedRejectedRows === undefined ||
              (approvedRowFilterSet !== null && approvedRowFilterSet.has(rej.rowNumber)));
          const selectedInExceptions =
            hasExceptionSelection &&
            Boolean(confirmExceptionImport) &&
            Boolean(rej.canApproveException) &&
            (approvedExceptionRows === 'all' ||
              (approvedExceptionRowSet !== null && approvedExceptionRowSet.has(rej.rowNumber)));

          if (!selectedInGeneral && !selectedInExceptions) continue;

          rejectedAttemptedCount += 1;
          const candidate = conditionalByRowNum.get(rej.rowNumber);
          if (candidate && rej.canSafelyImport) {
            approvedSafeRows.push(candidate);
            approvedSafeRowNums.add(rej.rowNumber);
            continue;
          }

          if (selectedInExceptions) {
            const excCandidate = exceptionByRowNum.get(rej.rowNumber);
            if (excCandidate) {
              approvedSafeRows.push({
                ...excCandidate,
                amountMismatchApproved: true,
                exceptionApprovedBy: scope.username,
                exceptionApprovedAt: nowExceptionIso,
                exceptionReason:
                  'Amount Passed (Column M) exceeded Amount Claimed (Column H) — explicitly approved',
              });
              approvedSafeRowNums.add(rej.rowNumber);
              approvedExceptionRowNums.add(rej.rowNumber);
            }
          }
        }
      }

      const combinedRowsToProcess = [...parsed.validRows, ...approvedSafeRows];

      if (combinedRowsToProcess.length === 0) {
        res.status(400).json({
          error:
            parsed.rejectedRows.length > 0
              ? 'No valid or safely importable claim records found. Existing claim records remain unchanged.'
              : 'No valid claim records found in the uploaded Excel file.',
          totalRows: parsed.totalDataRows,
          rejectedCount: parsed.rejectedRows.length,
          rejectedNotImportedCount: parsed.rejectedRows.length,
          requiresCorrectionCount: parsed.rejectedRows.filter((r) => r.requiresCorrection).length,
          remainingUnprocessedCount: parsed.rejectedRows.length,
          rejectedAttemptedCount,
          rejectedImportedCount: 0,
          approvableExceptionCount: parsed.approvableExceptionCount,
          rejectedRows: parsed.rejectedRows.slice(0, 5000),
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

      const mapParsedToDbRow = (r: ParsedClaimRow) => ({
        claim_key: scopeClaimKeyForOwner(r.claimKey, scope),
        sub_bill_no: r.subBillNo,
        cisf_no: r.cisfNo,
        cisf_no_norm: r.cisfNoNorm,
        rank: r.rank,
        personnel_name: r.personnelName,
        patient_relation: r.patientRelation,
        amount_claimed: r.amountClaimed,
        amount_passed: r.amountPassed,
        account_hash: r.accountHash,
        account_last4_hash: r.accountLast4Hash,
        masked_account: r.maskedAccount,
        claim_ref: r.claimRef,
        claim_status_override: r.claimStatusOverride,
        remarks: r.remarks,
        hospital_name: r.hospitalName,
        source_row: r.sourceRow,
        amount_mismatch_approved: Boolean(r.amountMismatchApproved),
        exception_approved_by: r.exceptionApprovedBy || '',
        exception_approved_at: r.exceptionApprovedAt || null,
        exception_reason: r.exceptionReason || '',
      });

      const allNormalizedRows = combinedRowsToProcess.map(mapParsedToDbRow);

      // Carry forward unimported rejected rows with clear updated reasons if attempted in Stage 2
      const remainingParserRejected: RejectedClaimRow[] = parsed.rejectedRows
        .filter((rej) => !approvedSafeRowNums.has(rej.rowNumber))
        .map((rej) => {
          if (decision !== 'include_rejected') return rej;
          const wasSelected =
            approvedRejectedRows === 'all' ||
            approvedRejectedRows === undefined ||
            (approvedRowFilterSet !== null && approvedRowFilterSet.has(rej.rowNumber));
          if (!wasSelected) return rej;
          if (rej.rejectionCategory === 'duplicate') {
            return {
              ...rej,
              reason: `${rej.reason} — Duplicate claims cannot be inserted twice; use Update mode with modified fields or Replace All Records mode.`,
            };
          }
          if (rej.canApproveException) {
            return {
              ...rej,
              reason: `${rej.reason} — Requires explicit exception approval confirmation via "Approve & Import Rejected Records".`,
            };
          }
          return {
            ...rej,
            reason: `${rej.reason} — Cannot be safely imported without breaking schema/integrity rules; please correct this field in the source Excel file.`,
          };
        });

      // Serialize concurrent imports with async mutex + DB-level transaction lock
      const importResult = await withClaimWriteLock(async () => {
        await ensureSharedRegisterDeduplicated(admin);

        const existingStore = await loadAllExistingClaimsMap(admin);
        // Resilient 1-to-1 matching in update mode so field edits update existing DB keys instead of creating excess duplicates
        const dbCanonicalForMatch: ReconcileCanonicalClaimRecord[] = Array.from(
          existingStore.byKey.values()
        ).map((row) => dbRowToCanonicalRecord(row));
        const excelCanonicalForMatch: ReconcileCanonicalClaimRecord[] = allNormalizedRows.map((r) => ({
          claimKey: r.claim_key,
          subBillNo: r.sub_bill_no,
          cisfNo: r.cisf_no,
          cisfNoNorm: r.cisf_no_norm,
          rank: r.rank,
          personnelName: r.personnel_name,
          patientRelation: r.patient_relation,
          amountClaimed: r.amount_claimed,
          amountPassed: r.amount_passed,
          accountHash: r.account_hash,
          accountLast4Hash: r.account_last4_hash,
          maskedAccount: r.masked_account,
          claimRef: r.claim_ref,
          claimStatusOverride: r.claim_status_override,
          remarks: r.remarks,
          hospitalName: r.hospital_name,
          sourceRow: r.source_row,
        }));
        const importMatchResult =
          dbCanonicalForMatch.length > 0
            ? matchExcelClaimsToDb(
                excelCanonicalForMatch,
                dbCanonicalForMatch,
                getAnalyticsClassifierDeps()
              )
            : { matched: [], unmatchedExcel: excelCanonicalForMatch, unmatchedDb: [] };
        const matchedTargetKeyBySourceRow = new Map<number, string>();
        let resilientUpdatedCount = 0;
        for (const m of importMatchResult.matched) {
          matchedTargetKeyBySourceRow.set(m.excelRow.sourceRow, m.dbRow.claimKey);
          if (m.matchStage !== 'exact_key') {
            resilientUpdatedCount += 1;
          }
        }
        const resolvedNormalizedRows = allNormalizedRows.map((r) => {
          const matchedKey = matchedTargetKeyBySourceRow.get(r.source_row);
          if (matchedKey && matchedKey !== r.claim_key) {
            return { ...r, claim_key: matchedKey };
          }
          return r;
        });

        const incomingKeySetAll = new Set(resolvedNormalizedRows.map((r) => r.claim_key));
        const excessInDbCount =
          importMode === 'update'
            ? Array.from(existingStore.byKey.keys()).filter((k) => !incomingKeySetAll.has(k)).length
            : 0;

        const rowsToInsert: typeof resolvedNormalizedRows = [];
        const rowsToUpdate: typeof resolvedNormalizedRows = [];
        const skippedDuplicates: RejectedClaimRow[] = [];
        const dbConstraintConflicts: RejectedClaimRow[] = [];
        let rejectedImportedCount = 0;

        for (const r of resolvedNormalizedRows) {
          const prev = existingStore.byKey.get(r.claim_key);
          const isRescuedRow = approvedSafeRowNums.has(r.source_row);
          if (!prev) {
            rowsToInsert.push(r);
            if (isRescuedRow) rejectedImportedCount += 1;
          } else if (haveClaimFieldsChanged(prev, r)) {
            rowsToUpdate.push(r);
            if (isRescuedRow) rejectedImportedCount += 1;
          } else {
            skippedDuplicates.push({
              rowNumber: r.source_row,
              subBillNo: r.sub_bill_no,
              cisfNo: r.cisf_no,
              rank: r.rank,
              name: r.personnel_name,
              patientRelation: r.patient_relation,
              amountClaimed: r.amount_claimed,
              amountPassed: r.amount_passed,
              remarks: r.remarks,
              reason:
                decision === 'include_rejected' || approvedExceptionRowNums.has(r.source_row)
                  ? 'Duplicate record — already exists unchanged in shared Claim Register (use Update with modified fields or Replace All Records mode)'
                  : 'Duplicate record — already exists unchanged in shared Claim Register (skipped)',
              rejectionCategory: 'duplicate',
              canSafelyImport: false,
              canApproveException: false,
              requiresCorrection: false,
              existingClaimKey: r.claim_key,
            });
          }
        }

        // Strictly separate unchanged existing DB rows from rejected/error counts
        let unchangedCount = skippedDuplicates.length;
        const totalRejectedCount = remainingParserRejected.length;
        const totalDuplicateCount = parsed.duplicateCount;
        let combinedRejectedRows = [...remainingParserRejected].sort(
          (a, b) => a.rowNumber - b.rowNumber
        );
        const errorSummarySlice = combinedRejectedRows.slice(0, 100);

        let importedCount = rowsToInsert.length;
        let updatedCount = rowsToUpdate.length;
        let finalRejectedCount = totalRejectedCount;
        let finalDuplicateCount = totalDuplicateCount;

        const rpcInputRows =
          importMode === 'replace' ? resolvedNormalizedRows : [...rowsToInsert, ...rowsToUpdate];
        const rpcBaseRejected = remainingParserRejected.length;
        const rpcBaseDuplicate = parsed.duplicateCount;
        const rpcBaseErrorSummary = errorSummarySlice;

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
            unchanged_count?: number;
            rejected_count?: number;
            duplicate_count?: number;
          };
          if (Number(resObj.diff_version) >= 3) {
            importedCount = Number(resObj.imported_count) || 0;
            updatedCount = Number(resObj.updated_count) || 0;
            if (typeof resObj.unchanged_count === 'number') {
              unchangedCount = resObj.unchanged_count;
            }
            finalRejectedCount = Number(resObj.rejected_count) ?? totalRejectedCount;
            finalDuplicateCount = Number(resObj.duplicate_count) ?? totalDuplicateCount;
            if (parsed.needsReviewCount > 0) {
              const revPatch = await admin
                .from('claim_import_history')
                .update({ needs_review_count: parsed.needsReviewCount })
                .eq('id', batchId);
              if (revPatch.error && !isMissingClaimColumnOrTableError(revPatch.error)) {
                console.warn('Unable to update needs_review_count:', revPatch.error.message);
              }
            }
          } else {
            // Older v2 RPC may fold unchanged rows into rejected_count/error_summary; correct history entry safely
            importedCount = rowsToInsert.length;
            updatedCount = rowsToUpdate.length;
            finalRejectedCount = totalRejectedCount;
            finalDuplicateCount = totalDuplicateCount;
            const patchRes = await admin
              .from('claim_import_history')
              .update({
                imported_count: importedCount,
                updated_count: updatedCount,
                unchanged_count: unchangedCount,
                needs_review_count: parsed.needsReviewCount,
                rejected_count: finalRejectedCount,
                duplicate_count: finalDuplicateCount,
                status: finalRejectedCount > 0 ? 'Partial' : 'Success',
                error_summary: errorSummarySlice,
              })
              .eq('id', batchId);
            if (patchRes.error && isMissingClaimColumnOrTableError(patchRes.error)) {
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
          }
        } else if (isRpcMissingError(rpcErr) || isMissingClaimColumnOrTableError(rpcErr)) {
          if (existingStore.mode === 'fallback') {
            const nowIso = new Date().toISOString();
            const bucketMap = new Map<string, Array<Record<string, unknown>>>();
            for (const b of existingStore.fallbackBuckets) {
              const norm = normalizeCisfNo(
                String(b.content?.cisfNoNorm || b.id.split('::cisf::').pop() || '')
              );
              const existingArr = bucketMap.get(norm) || [];
              bucketMap.set(
                norm,
                [...existingArr, ...(Array.isArray(b.content?.claims) ? b.content.claims : [])]
              );
            }

            if (importMode === 'replace') {
              const groupedNext = new Map<string, Array<Record<string, unknown>>>();
              for (const r of resolvedNormalizedRows) {
                const prev = existingStore.byKey.get(r.claim_key);
                const record =
                  prev && !haveClaimFieldsChanged(prev, r)
                    ? {
                        ...prev,
                        cisf_no_norm: r.cisf_no_norm,
                        batch_id: batchId,
                        owner_scope: scope.ownerScope,
                        uploaded_by_user_id: scope.uploadedByUserId,
                        updated_at: nowIso,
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
              await admin.from('user_work').delete().like('id', `${WORK_SNAPSHOT_PREFIX}%`);
            } else {
              const snapshotEntries: Array<{
                claim_key: string;
                prev_batch_id: string;
                prev_row: Record<string, unknown>;
              }> = [];
              for (const r of rowsToUpdate) {
                const prev = existingStore.byKey.get(r.claim_key);
                const prevBatchId = String(prev?.batch_id || '').trim();
                if (prev && prevBatchId && prevBatchId !== batchId) {
                  snapshotEntries.push({
                    claim_key: r.claim_key,
                    prev_batch_id: prevBatchId,
                    prev_row: { ...prev },
                  });
                }
              }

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

              if (snapshotEntries.length > 0) {
                await admin.from('user_work').upsert(
                  {
                    id: `${WORK_SNAPSHOT_PREFIX}${batchId}`,
                    user_id: scope.uid,
                    title: '__CLAIM_PORTAL_SNAPSHOT__',
                    content: { batchId, entries: snapshotEntries, created_at: nowIso },
                  },
                  { onConflict: 'id' }
                );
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
                  unchanged_count: unchangedCount,
                  needs_review_count: parsed.needsReviewCount,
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
            // With row-level isolation so one database constraint failure does NOT abort valid rows
            const deltaRows = [...rowsToInsert, ...rowsToUpdate].map((r) => ({
              ...r,
              batch_id: batchId,
              uploaded_by_user_id: scope.uploadedByUserId,
              owner_scope: scope.ownerScope,
            }));
            const insertKeySet = new Set(rowsToInsert.map((r) => r.claim_key));
            const upsertChunkSafe = async (chunk: typeof deltaRows) => {
              let { error: upErr } = await admin
                .from('medical_claims')
                .upsert(chunk, { onConflict: 'claim_key' });
              if (upErr && isMissingClaimColumnOrTableError(upErr)) {
                const legacyChunk = chunk.map(
                  ({
                    uploaded_by_user_id: _u,
                    owner_scope: _o,
                    sub_bill_no: _sb,
                    patient_relation: _pr,
                    amount_mismatch_approved: _ama,
                    exception_approved_by: _eab,
                    exception_approved_at: _eaa,
                    exception_reason: _er,
                    account_last4_hash: _al4,
                    masked_account: _ma,
                    ...rest
                  }) => rest
                );
                const retryUp = await admin
                  .from('medical_claims')
                  .upsert(legacyChunk, { onConflict: 'claim_key' });
                upErr = retryUp.error;
              }
              if (!upErr) return;

              // Chunk failed: isolate offending rows one by one so valid rows still succeed
              for (const single of chunk) {
                let { error: rowErr } = await admin
                  .from('medical_claims')
                  .upsert([single], { onConflict: 'claim_key' });
                if (rowErr && isMissingClaimColumnOrTableError(rowErr)) {
                  const {
                    uploaded_by_user_id: _u,
                    owner_scope: _o,
                    sub_bill_no: _sb,
                    patient_relation: _pr,
                    amount_mismatch_approved: _ama,
                    exception_approved_by: _eab,
                    exception_approved_at: _eaa,
                    exception_reason: _er,
                    account_last4_hash: _al4,
                    masked_account: _ma,
                    ...legacySingle
                  } = single;
                  const retryRow = await admin
                    .from('medical_claims')
                    .upsert([legacySingle], { onConflict: 'claim_key' });
                  rowErr = retryRow.error;
                }
                if (rowErr) {
                  if (insertKeySet.has(single.claim_key)) {
                    importedCount = Math.max(0, importedCount - 1);
                  } else {
                    updatedCount = Math.max(0, updatedCount - 1);
                  }
                  if (approvedSafeRowNums.has(single.source_row)) {
                    rejectedImportedCount = Math.max(0, rejectedImportedCount - 1);
                  }
                  dbConstraintConflicts.push({
                    rowNumber: single.source_row,
                    subBillNo: single.sub_bill_no,
                    cisfNo: single.cisf_no,
                    rank: single.rank,
                    name: single.personnel_name,
                    patientRelation: single.patient_relation,
                    amountClaimed: single.amount_claimed,
                    amountPassed: single.amount_passed,
                    remarks: single.remarks,
                    reason: `Database constraint conflict: ${rowErr.message || 'Constraint violation'}`,
                    rejectionCategory: 'conflict',
                    canSafelyImport: false,
                    requiresCorrection: true,
                    existingClaimKey: single.claim_key,
                  });
                }
              }
            };

            if (importMode === 'replace') {
              const incomingKeySet = new Set(resolvedNormalizedRows.map((r) => r.claim_key));
              const staleIdsToDelete: string[] = [];
              const survivingUnchangedKeys: string[] = [];
              const deltaKeySet = new Set(deltaRows.map((d) => d.claim_key));

              for (const [exKey, exRow] of existingStore.byKey.entries()) {
                if (!incomingKeySet.has(exKey) && exRow.id) {
                  staleIdsToDelete.push(String(exRow.id));
                } else if (
                  incomingKeySet.has(exKey) &&
                  !deltaKeySet.has(exKey) &&
                  String(exRow.batch_id || '') !== batchId
                ) {
                  survivingUnchangedKeys.push(exKey);
                }
              }

              try {
                try {
                  await admin.from('claim_batch_snapshots').delete().neq('batch_id', '');
                } catch {
                  // Snapshot table may not exist yet on legacy DBs
                }

                for (let i = 0; i < deltaRows.length; i += 250) {
                  await upsertChunkSafe(deltaRows.slice(i, i + 250));
                }

                // Stamp active batch_id onto surviving unchanged rows so Replace owns the full active register
                for (let i = 0; i < survivingUnchangedKeys.length; i += 250) {
                  const { error: stampErr } = await admin
                    .from('medical_claims')
                    .update({
                      batch_id: batchId,
                      owner_scope: scope.ownerScope,
                      uploaded_by_user_id: scope.uploadedByUserId,
                      updated_at: new Date().toISOString(),
                    })
                    .in('claim_key', survivingUnchangedKeys.slice(i, i + 250));
                  if (stampErr && isMissingClaimColumnOrTableError(stampErr)) {
                    const { error: legacyStampErr } = await admin
                      .from('medical_claims')
                      .update({ batch_id: batchId, updated_at: new Date().toISOString() })
                      .in('claim_key', survivingUnchangedKeys.slice(i, i + 250));
                    if (legacyStampErr) throw legacyStampErr;
                  } else if (stampErr) {
                    throw stampErr;
                  }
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
              // Save best-effort snapshots for Update & Merge rows so prior batch records can be restored on delete
              const snapshotRows: Array<Record<string, unknown>> = [];
              for (const r of rowsToUpdate) {
                const prev = existingStore.byKey.get(r.claim_key);
                const prevBatchId = String(prev?.batch_id || '').trim();
                if (prev && prevBatchId && prevBatchId !== batchId) {
                  snapshotRows.push({
                    batch_id: batchId,
                    claim_key: r.claim_key,
                    prev_batch_id: prevBatchId,
                    prev_row: {
                      sub_bill_no: prev.sub_bill_no ?? '',
                      cisf_no: prev.cisf_no ?? '',
                      cisf_no_norm: prev.cisf_no_norm ?? '',
                      rank: prev.rank ?? '-',
                      personnel_name: prev.personnel_name ?? '',
                      patient_relation: prev.patient_relation ?? '',
                      amount_claimed: prev.amount_claimed ?? 0,
                      amount_passed: prev.amount_passed ?? 0,
                      account_hash: prev.account_hash ?? '',
                      account_last4_hash: prev.account_last4_hash ?? '',
                      masked_account: prev.masked_account ?? '',
                      claim_ref: prev.claim_ref ?? '',
                      claim_status_override: prev.claim_status_override ?? '',
                      remarks: prev.remarks ?? '',
                      hospital_name: prev.hospital_name ?? '',
                      source_row: prev.source_row ?? 0,
                      uploaded_by_user_id: prev.uploaded_by_user_id ?? null,
                      owner_scope: prev.owner_scope ?? 'admin',
                      amount_mismatch_approved: Boolean(prev.amount_mismatch_approved),
                      exception_approved_by: prev.exception_approved_by ?? '',
                      exception_approved_at: prev.exception_approved_at ?? null,
                      exception_reason: prev.exception_reason ?? '',
                    },
                  });
                }
              }
              if (snapshotRows.length > 0) {
                for (let i = 0; i < snapshotRows.length; i += 200) {
                  const { error: snapErr } = await admin
                    .from('claim_batch_snapshots')
                    .upsert(snapshotRows.slice(i, i + 200), { onConflict: 'batch_id,claim_key' });
                  if (snapErr && !isMissingClaimTableError(snapErr)) {
                    console.warn('Best-effort snapshot write skipped:', snapErr.message);
                  }
                }
              }

              for (let i = 0; i < deltaRows.length; i += 250) {
                await upsertChunkSafe(deltaRows.slice(i, i + 250));
              }
            }

            if (dbConstraintConflicts.length > 0) {
              combinedRejectedRows = [...combinedRejectedRows, ...dbConstraintConflicts].sort(
                (a, b) => a.rowNumber - b.rowNumber
              );
              finalRejectedCount = remainingParserRejected.length + dbConstraintConflicts.length;
            }

            const finalHistErrorSlice = combinedRejectedRows.slice(0, 100);
            const histInsertPayload = {
              id: batchId,
              file_name: cleanName,
              import_mode: importMode,
              storage_path: storagePath,
              total_rows: parsed.totalDataRows,
              imported_count: importedCount,
              updated_count: updatedCount,
              unchanged_count: unchangedCount,
              needs_review_count: parsed.needsReviewCount,
              rejected_count: finalRejectedCount,
              duplicate_count: finalDuplicateCount,
              imported_by: scope.username,
              status: finalRejectedCount > 0 ? 'Partial' : 'Success',
              error_summary: finalHistErrorSlice,
              uploaded_by_user_id: scope.uploadedByUserId,
              owner_scope: scope.ownerScope,
            };
            const { error: histInsErr } = await admin
              .from('claim_import_history')
              .insert(histInsertPayload);
            if (histInsErr && isMissingClaimColumnOrTableError(histInsErr)) {
              const { error: legacyHistErr } = await admin.from('claim_import_history').insert({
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
                error_summary: finalHistErrorSlice,
              });
              if (legacyHistErr) throw legacyHistErr;
            } else if (histInsErr) {
              throw histInsErr;
            }
          }
        } else if (rpcErr) {
          throw rpcErr;
        }

        const failedConflictRowSet = new Set(dbConstraintConflicts.map((c) => c.rowNumber));
        const skippedDupRowSet = new Set(skippedDuplicates.map((d) => d.rowNumber));
        const committedExceptionRows = [...rowsToInsert, ...rowsToUpdate].filter(
          (r) =>
            approvedExceptionRowNums.has(r.source_row) &&
            !failedConflictRowSet.has(r.source_row) &&
            !skippedDupRowSet.has(r.source_row)
        );

        const rejectedNotImportedCount = combinedRejectedRows.length;
        const requiresCorrectionCount = combinedRejectedRows.filter((r) => r.requiresCorrection).length;
        const remainingUnprocessedCount =
          remainingParserRejected.length + dbConstraintConflicts.length;

        return {
          importedCount,
          updatedCount,
          skippedUnchangedCount: unchangedCount,
          unchangedCount,
          resilientUpdatedCount,
          excessInDbCount,
          rejectedCount: finalRejectedCount,
          duplicateCount: finalDuplicateCount,
          rejectedNotImportedCount,
          requiresCorrectionCount,
          remainingUnprocessedCount,
          rejectedAttemptedCount,
          rejectedImportedCount,
          combinedRejectedRows,
          committedExceptionRows,
        };
      });

      const warnings = [...parsed.warnings];
      if (importResult.resilientUpdatedCount > 0) {
        warnings.push(
          `${importResult.resilientUpdatedCount} modified claim(s) updated their existing database record cleanly without creating duplicate rows.`
        );
      }
      if (importResult.excessInDbCount > 0) {
        warnings.push(
          `${importResult.excessInDbCount} record(s) in the portal database were absent from this Excel file. Review them in Admin Data Reconciliation if needed.`
        );
      }
      if (importResult.unchangedCount > 0) {
        warnings.push(
          `${importResult.unchangedCount} record(s) already existed unchanged in the shared Claim Register and were skipped (not counted as rejected).`
        );
      }

      if (importResult.committedExceptionRows.length > 0) {
        const excLogs = importResult.committedExceptionRows.map((r) => ({
          batch_id: batchId,
          claim_key: r.claim_key,
          source_row: r.source_row,
          cisf_no: r.cisf_no,
          sub_bill_no: r.sub_bill_no,
          personnel_name: r.personnel_name,
          amount_claimed: r.amount_claimed,
          amount_passed: r.amount_passed,
          difference_amount: roundCurrency(r.amount_passed - r.amount_claimed),
          rejection_reason: 'Amount Passed (Column M) cannot exceed Amount Claimed (Column H)',
          approved_by: scope.username,
          approved_by_user_id: scope.uid,
          approved_at: nowExceptionIso,
        }));
        const { error: excErr } = await admin.from('claim_exception_approvals').insert(excLogs);
        if (excErr && isMissingClaimColumnOrTableError(excErr)) {
          await admin.from('user_work').upsert(
            {
              id: `__claim_portal__::exceptions::${batchId}_${Date.now()}`,
              user_id: scope.uid,
              title: '__CLAIM_PORTAL_EXCEPTION_LOG__',
              content: { batchId, entries: excLogs, approvedAt: nowExceptionIso },
            },
            { onConflict: 'id' }
          );
        }
        await admin.from('audit_logs').insert({
          user_id: scope.uid,
          username: scope.username,
          action: 'CLAIM_EXCEPTION_APPROVED',
          details: `[${scope.mode.toUpperCase()}] Approved & imported ${excLogs.length} Amount Passed > Amount Claimed exception record(s) from ${cleanName} (batch=${batchId}, rows=${excLogs.map((e) => e.source_row).join(',')})`,
          device: 'Web Browser',
        });
      }

      await admin.from('audit_logs').insert({
        user_id: scope.uid,
        username: scope.username,
        action: 'CLAIM_EXCEL_IMPORT',
        details: `[${scope.mode.toUpperCase()}] Imported ${cleanName} (${importMode}, decision=${decision}): ${importResult.importedCount} inserted, ${importResult.updatedCount} updated, ${importResult.rejectedCount} rejected (${importResult.duplicateCount} duplicates skipped)`,
        device: 'Web Browser',
      });

      // Automatically reconcile eligible 1-to-1 Accepted Writer claims with this Master Excel batch
      let reconciliationSummary: {
        autoReconciledCount: number;
        queuedForConfirmationCount: number;
      } | null = null;
      try {
        const { data: reconData, error: reconErr } = await admin.rpc(
          'reconcile_writer_claims_with_master',
          {
            p_staff_user_id: scope.uid,
            p_target_batch_id: batchId,
          }
        );
        if (!reconErr && reconData && typeof reconData === 'object') {
          const rObj = reconData as {
            autoReconciledCount?: number;
            queuedForConfirmationCount?: number;
          };
          const autoReconciledCount = Number(rObj.autoReconciledCount) || 0;
          const queuedForConfirmationCount = Number(rObj.queuedForConfirmationCount) || 0;
          reconciliationSummary = { autoReconciledCount, queuedForConfirmationCount };
          if (autoReconciledCount > 0) {
            warnings.push(
              `${autoReconciledCount} Coy Writer accepted claim(s) were automatically reconciled with this Master Register upload.`
            );
          }
          if (queuedForConfirmationCount > 0) {
            warnings.push(
              `${queuedForConfirmationCount} potential Coy Writer match(es) require Staff Confirmation under Forwarded Applications.`
            );
          }
        }
      } catch {
        // Non-fatal if unified reconciliation SQL migration has not been applied yet
      }

      // Run automatic post-upload Excel-to-DB verification across ALL genuine Excel rows
      // (including any unimported exception/rejected rows so discrepancies are never hidden)
      const postDbLoad = await loadAllCanonicalDbClaimRecords(admin);
      const postRecon = buildExcelToDbReconciliation({
        excelRows: parsed.allGenuineReconcileRows.map((r) => ({
          claimKey: scopeClaimKeyForOwner(r.claimKey, scope),
          subBillNo: r.subBillNo,
          cisfNo: r.cisfNo,
          cisfNoNorm: r.cisfNoNorm,
          rank: r.rank,
          personnelName: r.personnelName,
          patientRelation: r.patientRelation,
          amountClaimed: r.amountClaimed,
          amountPassed: r.amountPassed,
          accountHash: r.accountHash,
          accountLast4Hash: r.accountLast4Hash,
          maskedAccount: r.maskedAccount,
          claimRef: r.claimRef,
          claimStatusOverride: r.claimStatusOverride,
          remarks: r.remarks,
          hospitalName: r.hospitalName,
          sourceRow: r.sourceRow,
        })),
        excelDuplicateRowsCount: parsed.duplicateCount,
        dbRowsRaw: postDbLoad.records,
        scopeYear: 'all',
        scopeMonth: 'all',
        deps: getAnalyticsClassifierDeps(),
      });

      const nowIsoPost = new Date().toISOString();
      const postIsExactMatch =
        postRecon.isExactMatch &&
        importResult.rejectedCount === 0 &&
        postRecon.summary.missingInDbCount === 0 &&
        postRecon.summary.countDiff === 0 &&
        toPaise(postRecon.summary.grossAmountDiff) === 0;
      const postReconciliationMessage = postIsExactMatch
        ? 'Data Reconciled Successfully — Excel and Portal Records Matched.'
        : 'RECONCILIATION FAILED — DIFFERENCE DETECTED';
      const postStateSnapshot: AdminReconciliationStateSnapshot = {
        status: postIsExactMatch ? 'matched' : 'reconciliation_required',
        requiresReconciliation: !postIsExactMatch,
        reconciliationMessage: postReconciliationMessage,
        fileName: cleanName,
        scopeYear: 'all',
        scopeMonth: 'all',
        lastReconciledAt: postRecon.isExactMatch ? nowIsoPost : null,
        lastReconciledBy: postRecon.isExactMatch ? scope.username : null,
        lastCheckedAt: nowIsoPost,
        excelClaimCount: postRecon.summary.excelClaimCount,
        dbClaimCount: postRecon.summary.dbClaimCount,
        excelGrossAmount: postRecon.summary.excelGrossAmount,
        dbGrossAmount: postRecon.summary.dbGrossAmount,
        duplicateCount: postRecon.summary.duplicateRecordsCount,
        missingCount: postRecon.summary.missingInDbCount,
        excessCount: postRecon.summary.excessInDbCount,
        statusMismatchCount: postRecon.summary.statusMismatchCount,
        amountMismatchCount: postRecon.summary.amountMismatchCount,
      };
      try {
        await saveReconciliationStateSnapshot(admin, scope.uid, postStateSnapshot);
      } catch {
        // non-fatal
      }

      const postAnalytics = computeClaimRegisterAnalytics(
        postDbLoad.records.map((r) => ({
          claimKey: r.claimKey,
          cisfNoNorm: r.cisfNoNorm,
          subBillNo: r.subBillNo,
          amountClaimed: r.amountClaimed,
          amountPassed: r.amountPassed,
          claimStatusOverride: r.claimStatusOverride,
          remarks: r.remarks,
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
        })),
        { year: 'all', month: 'all' },
        postDbLoad.latestHistoryTs || nowIsoPost,
        postStateSnapshot
      );

      const postIntegrityCheck: ClaimIntegrityCheckReport = {
        allPassed:
          Boolean(postAnalytics.reconciliation?.isComplete) &&
          !postAnalytics.reconciliation?.requiresReconciliation,
        requiresReconciliation: Boolean(postAnalytics.reconciliation?.requiresReconciliation),
        reconciliationMessage:
          postAnalytics.reconciliation?.reconciliationMessage || postRecon.reconciliationMessage,
        duplicateKeyCount: postAnalytics.reconciliation?.duplicateKeysDetected || 0,
        potentialDuplicateCount: postAnalytics.reconciliation?.potentialDuplicatesDetected || 0,
        checks: postAnalytics.reconciliation?.integrityChecks || [],
        checkedAt: nowIsoPost,
      };

      const liveStats = await fetchLiveClaimPortalStats(admin);
      const approvableExceptionCount = importResult.combinedRejectedRows.filter(
        (r) => r.canApproveException
      ).length;

      res.json({
        ok: true,
        batchId,
        fileName: cleanName,
        mode: importMode,
        totalRows: parsed.totalDataRows,
        importedCount: importResult.importedCount,
        updatedCount: importResult.updatedCount,
        skippedUnchangedCount: importResult.skippedUnchangedCount,
        unchangedCount: importResult.unchangedCount,
        needsReviewCount: parsed.needsReviewCount,
        excessInDbCount: importResult.excessInDbCount,
        rejectedCount: importResult.rejectedCount,
        duplicateCount: importResult.duplicateCount,
        rejectedNotImportedCount: importResult.rejectedNotImportedCount,
        requiresCorrectionCount: importResult.requiresCorrectionCount,
        remainingUnprocessedCount: importResult.remainingUnprocessedCount,
        rejectedAttemptedCount: importResult.rejectedAttemptedCount,
        rejectedImportedCount: importResult.rejectedImportedCount,
        approvableExceptionCount,
        excelGrossAmount: parsed.excelGrossAmount,
        storageSaved: Boolean(storagePath),
        warnings,
        reconciliation: reconciliationSummary,
        integrityCheck: postIntegrityCheck,
        reconcileStatus: {
          isExactMatch: postIsExactMatch,
          reconciliationMessage: postReconciliationMessage,
          countDiff: postRecon.summary.countDiff,
          grossAmountDiff: postRecon.summary.grossAmountDiff,
          missingInDbCount: postRecon.summary.missingInDbCount,
        },
        rejectedRows: importResult.combinedRejectedRows.slice(0, 5000),
        stats: liveStats,
        historyEntry: {
          id: batchId,
          fileName: cleanName,
          importMode,
          storageSaved: Boolean(storagePath),
          totalRows: parsed.totalDataRows,
          importedCount: importResult.importedCount,
          updatedCount: importResult.updatedCount,
          unchangedCount: importResult.unchangedCount,
          needsReviewCount: parsed.needsReviewCount,
          rejectedCount: importResult.rejectedCount,
          duplicateCount: importResult.duplicateCount,
          importedBy: scope.username,
          status: importResult.rejectedCount > 0 ? 'Partial' : 'Success',
          createdAt: nowIsoPost,
        },
      });
    } catch (err) {
      console.error('Claim Excel import error:', err);
      res.status(500).json({
        error: 'Failed to import medical claims. Existing records were preserved.',
      });
    }
  };

  // ---------- SHARED APPROVE-EXCEPTIONS HANDLER (ADMIN & USER SCOPED) ----------
  const handleApproveExceptionsRequest = async (
    req: ClaimPortalAuthedRequest,
    res: Response,
    forceUserScope: boolean
  ) => {
    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(503).json({
        error: 'SUPABASE_SERVICE_ROLE_KEY is required to approve and import exception records.',
      });
      return;
    }

    try {
      const {
        batchId,
        fileName,
        fileBase64,
        mode,
        approvedRowNumbers,
        confirmExceptionImport,
      } = req.body as {
        batchId?: string;
        fileName?: string;
        fileBase64?: string;
        mode?: ClaimImportMode;
        approvedRowNumbers?: number[] | 'all';
        confirmExceptionImport?: boolean;
      };

      if (!confirmExceptionImport) {
        res.status(400).json({
          error:
            'Explicit confirmation is required before approving and importing Amount Passed > Amount Claimed exception records.',
        });
        return;
      }

      const scope = buildClaimUploadScope(req.sbAuth!, forceUserScope);
      const requestedBatchId = String(batchId || '').trim();
      let cleanName = String(fileName || '').trim();
      const b64 = String(fileBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
      let buffer: Buffer | null = null;

      if (b64) {
        buffer = Buffer.from(b64, 'base64');
      } else if (requestedBatchId) {
        let storagePath: string | null = null;
        const { data: histRow, error: histErr } = await admin
          .from('claim_import_history')
          .select('file_name, storage_path')
          .eq('id', requestedBatchId)
          .maybeSingle();
        if (!histErr && histRow) {
          storagePath = String(histRow.storage_path || '').trim() || null;
          if (!cleanName) cleanName = String(histRow.file_name || '').trim();
        } else {
          const { data: workRows } = await admin
            .from('user_work')
            .select('content')
            .in('id', [
              `${WORK_HISTORY_PREFIX}${requestedBatchId}`,
              `${WORK_USER_ROOT_PREFIX}${scope.uid}::history::${requestedBatchId}`,
            ]);
          const firstContent = (workRows?.[0]?.content || null) as
            | { file_name?: string; storage_path?: string }
            | null;
          if (firstContent) {
            storagePath = String(firstContent.storage_path || '').trim() || null;
            if (!cleanName) cleanName = String(firstContent.file_name || '').trim();
          }
        }
        if (storagePath) {
          const { data: downloaded, error: dlErr } = await admin.storage
            .from('claim-excels')
            .download(storagePath);
          if (!dlErr && downloaded) {
            const ab = await downloaded.arrayBuffer();
            buffer = Buffer.from(ab);
          }
        }
      }

      if (!cleanName || !buffer || buffer.length === 0 || buffer.length > 20 * 1024 * 1024) {
        res.status(400).json({
          error:
            'Original Excel file payload is required to verify and import rejected exception records.',
        });
        return;
      }

      let parsed: ParsedClaimExcelResult;
      try {
        parsed = parseMedicalClaimsExcel(buffer, cleanName, serviceRoleKey);
      } catch (parseErr) {
        res.status(400).json({
          error:
            parseErr instanceof Error
              ? parseErr.message
              : 'Unable to parse Excel file for exception approval.',
        });
        return;
      }

      const selectedRowSet =
        Array.isArray(approvedRowNumbers)
          ? new Set(approvedRowNumbers.map((n) => Number(n)).filter((n) => Number.isFinite(n)))
          : null;

      const selectedExceptions = parsed.exceptionCandidateRows.filter((row) =>
        approvedRowNumbers === 'all' || approvedRowNumbers === undefined
          ? true
          : selectedRowSet !== null && selectedRowSet.has(row.sourceRow)
      );

      if (selectedExceptions.length === 0) {
        res.status(400).json({
          error:
            'No eligible records rejected solely for Amount Passed exceeding Amount Claimed were selected.',
        });
        return;
      }

      const importMode: ClaimImportMode = mode === 'replace' ? 'replace' : 'update';
      const nowIso = new Date().toISOString();

      const result = await withClaimWriteLock(async () => {
        await ensureSharedRegisterDeduplicated(admin);
        const existingStore = await loadAllExistingClaimsMap(admin);

        // Determine whether requestedBatchId exists in history so we link & update its counters cleanly
        let targetBatchId = requestedBatchId;
        let existingPrimaryHist: Record<string, unknown> | null = null;
        let existingFallbackHist: { id: string; user_id: string; content: Record<string, unknown> } | null =
          null;

        if (existingStore.mode === 'primary' && requestedBatchId) {
          const { data: hData, error: hErr } = await admin
            .from('claim_import_history')
            .select('*')
            .eq('id', requestedBatchId)
            .maybeSingle();
          if (!hErr && hData) {
            existingPrimaryHist = hData as Record<string, unknown>;
          }
        } else if (existingStore.mode === 'fallback' && requestedBatchId) {
          const { data: wRows } = await admin
            .from('user_work')
            .select('id, user_id, content')
            .or(
              `id.eq.${WORK_HISTORY_PREFIX}${requestedBatchId},id.like.${WORK_USER_ROOT_PREFIX}%::history::${requestedBatchId}`
            )
            .limit(1);
          if (wRows && wRows[0]) {
            existingFallbackHist = {
              id: String(wRows[0].id),
              user_id: String(wRows[0].user_id),
              content: (wRows[0].content || {}) as Record<string, unknown>,
            };
          }
        }

        const isNewBatch = !existingPrimaryHist && !existingFallbackHist;
        if (isNewBatch) {
          targetBatchId = `claim_exc_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        }

        const dbRows = selectedExceptions.map((r) => ({
          claim_key: scopeClaimKeyForOwner(r.claimKey, scope),
          sub_bill_no: r.subBillNo,
          cisf_no: r.cisfNo,
          cisf_no_norm: r.cisfNoNorm,
          rank: r.rank,
          personnel_name: r.personnelName,
          patient_relation: r.patientRelation,
          amount_claimed: r.amountClaimed,
          amount_passed: r.amountPassed,
          account_hash: r.accountHash,
          account_last4_hash: r.accountLast4Hash,
          masked_account: r.maskedAccount,
          claim_ref: r.claimRef,
          claim_status_override: r.claimStatusOverride,
          remarks: r.remarks,
          hospital_name: r.hospitalName,
          source_row: r.sourceRow,
          batch_id: targetBatchId,
          uploaded_by_user_id: scope.uploadedByUserId,
          owner_scope: scope.ownerScope,
          amount_mismatch_approved: true,
          exception_approved_by: scope.username,
          exception_approved_at: nowIso,
          exception_reason:
            'Amount Passed (Column M) exceeded Amount Claimed (Column H) — explicitly approved',
        }));

        const rowsToInsert: typeof dbRows = [];
        const rowsToUpdate: typeof dbRows = [];
        const skippedDuplicates: RejectedClaimRow[] = [];
        const dbConstraintConflicts: RejectedClaimRow[] = [];

        for (const r of dbRows) {
          const prev = existingStore.byKey.get(r.claim_key);
          if (!prev) {
            rowsToInsert.push(r);
          } else if (haveClaimFieldsChanged(prev, r)) {
            rowsToUpdate.push(r);
          } else {
            skippedDuplicates.push({
              rowNumber: r.source_row,
              subBillNo: r.sub_bill_no,
              cisfNo: r.cisf_no,
              rank: r.rank,
              name: r.personnel_name,
              patientRelation: r.patient_relation,
              amountClaimed: r.amount_claimed,
              amountPassed: r.amount_passed,
              excessAmount: roundCurrency(r.amount_passed - r.amount_claimed),
              remarks: r.remarks,
              reason:
                'Duplicate record — already exists unchanged in shared Claim Register (skipped)',
              rejectionCategory: 'duplicate',
              canSafelyImport: false,
              canApproveException: false,
              requiresCorrection: false,
              existingClaimKey: r.claim_key,
            });
          }
        }

        const committedRows: typeof dbRows = [];
        const insertKeySet = new Set(rowsToInsert.map((r) => r.claim_key));
        let importedCount = 0;
        let updatedCount = 0;

        if (existingStore.mode === 'fallback') {
          const bucketMap = new Map<string, Array<Record<string, unknown>>>();
          for (const b of existingStore.fallbackBuckets) {
            const norm = normalizeCisfNo(
              String(b.content?.cisfNoNorm || b.id.split('::cisf::').pop() || '')
            );
            const arr = bucketMap.get(norm) || [];
            bucketMap.set(
              norm,
              [...arr, ...(Array.isArray(b.content?.claims) ? b.content.claims : [])]
            );
          }

          const snapshotEntries: Array<{
            claim_key: string;
            prev_batch_id: string;
            prev_row: Record<string, unknown>;
          }> = [];
          for (const r of rowsToUpdate) {
            const prev = existingStore.byKey.get(r.claim_key);
            const prevBatchId = String(prev?.batch_id || '').trim();
            if (prev && prevBatchId && prevBatchId !== targetBatchId) {
              snapshotEntries.push({
                claim_key: r.claim_key,
                prev_batch_id: prevBatchId,
                prev_row: { ...prev },
              });
            }
          }

          const changedOrNew = [...rowsToInsert, ...rowsToUpdate];
          const groupedChanged = new Map<string, Array<Record<string, unknown>>>();
          for (const r of changedOrNew) {
            const arr = groupedChanged.get(r.cisf_no_norm) || [];
            arr.push({
              id: deterministicFallbackUuid(r.claim_key),
              ...r,
              created_at: nowIso,
              updated_at: nowIso,
            });
            groupedChanged.set(r.cisf_no_norm, arr);
            committedRows.push(r);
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

          if (snapshotEntries.length > 0) {
            await admin.from('user_work').upsert(
              {
                id: `${WORK_SNAPSHOT_PREFIX}${targetBatchId}_exc_${Date.now()}`,
                user_id: scope.uid,
                title: '__CLAIM_PORTAL_SNAPSHOT__',
                content: { batchId: targetBatchId, entries: snapshotEntries, created_at: nowIso },
              },
              { onConflict: 'id' }
            );
          }

          importedCount = rowsToInsert.length;
          updatedCount = rowsToUpdate.length;
        } else {
          // Primary PostgreSQL medical_claims upsert with snapshot preservation
          const snapshotRows: Array<Record<string, unknown>> = [];
          for (const r of rowsToUpdate) {
            const prev = existingStore.byKey.get(r.claim_key);
            const prevBatchId = String(prev?.batch_id || '').trim();
            if (prev && prevBatchId && prevBatchId !== targetBatchId) {
              snapshotRows.push({
                batch_id: targetBatchId,
                claim_key: r.claim_key,
                prev_batch_id: prevBatchId,
                prev_row: {
                  sub_bill_no: prev.sub_bill_no ?? '',
                  cisf_no: prev.cisf_no ?? '',
                  cisf_no_norm: prev.cisf_no_norm ?? '',
                  rank: prev.rank ?? '-',
                  personnel_name: prev.personnel_name ?? '',
                  patient_relation: prev.patient_relation ?? '',
                  amount_claimed: prev.amount_claimed ?? 0,
                  amount_passed: prev.amount_passed ?? 0,
                  account_hash: prev.account_hash ?? '',
                  account_last4_hash: prev.account_last4_hash ?? '',
                  masked_account: prev.masked_account ?? '',
                  claim_ref: prev.claim_ref ?? '',
                  claim_status_override: prev.claim_status_override ?? '',
                  remarks: prev.remarks ?? '',
                  hospital_name: prev.hospital_name ?? '',
                  source_row: prev.source_row ?? 0,
                  uploaded_by_user_id: prev.uploaded_by_user_id ?? null,
                  owner_scope: prev.owner_scope ?? 'admin',
                  amount_mismatch_approved: Boolean(prev.amount_mismatch_approved),
                  exception_approved_by: prev.exception_approved_by ?? '',
                  exception_approved_at: prev.exception_approved_at ?? null,
                  exception_reason: prev.exception_reason ?? '',
                },
              });
            }
          }
          if (snapshotRows.length > 0) {
            for (let i = 0; i < snapshotRows.length; i += 200) {
              const { error: snapErr } = await admin
                .from('claim_batch_snapshots')
                .upsert(snapshotRows.slice(i, i + 200), { onConflict: 'batch_id,claim_key' });
              if (snapErr && !isMissingClaimTableError(snapErr)) {
                console.warn('Exception snapshot write skipped:', snapErr.message);
              }
            }
          }

          const deltaRows = [...rowsToInsert, ...rowsToUpdate];
          for (const single of deltaRows) {
            let { error: rowErr } = await admin
              .from('medical_claims')
              .upsert([single], { onConflict: 'claim_key' });
            if (rowErr && isMissingClaimColumnOrTableError(rowErr)) {
              const {
                account_last4_hash: _al4,
                masked_account: _ma,
                ...legacySingle
              } = single;
              const retryExc = await admin
                .from('medical_claims')
                .upsert([legacySingle], { onConflict: 'claim_key' });
              rowErr = retryExc.error;
            }
            if (rowErr) {
              dbConstraintConflicts.push({
                rowNumber: single.source_row,
                subBillNo: single.sub_bill_no,
                cisfNo: single.cisf_no,
                rank: single.rank,
                name: single.personnel_name,
                patientRelation: single.patient_relation,
                amountClaimed: single.amount_claimed,
                amountPassed: single.amount_passed,
                excessAmount: roundCurrency(single.amount_passed - single.amount_claimed),
                remarks: single.remarks,
                reason: isMissingClaimColumnOrTableError(rowErr)
                  ? 'Supabase schema migration required: run the updated supabase_schema.sql in Supabase SQL Editor to enable approved exception columns.'
                  : `Database constraint conflict: ${rowErr.message || 'Constraint violation'}`,
                rejectionCategory: 'conflict',
                canSafelyImport: false,
                canApproveException: false,
                requiresCorrection: true,
                existingClaimKey: single.claim_key,
              });
            } else {
              committedRows.push(single);
              if (insertKeySet.has(single.claim_key)) importedCount += 1;
              else updatedCount += 1;
            }
          }
        }

        const committedRowNumSet = new Set(committedRows.map((r) => r.source_row));
        let historyEntry: Record<string, unknown> | null = null;

        if (committedRows.length > 0) {
          if (existingStore.mode === 'fallback') {
            if (existingFallbackHist) {
              const prevContent = existingFallbackHist.content;
              const prevImported = Number(prevContent.imported_count) || 0;
              const prevUpdated = Number(prevContent.updated_count) || 0;
              const prevRejected = Number(prevContent.rejected_count) || 0;
              const nextImported = prevImported + importedCount;
              const nextUpdated = prevUpdated + updatedCount;
              const nextRejected = Math.max(0, prevRejected - committedRows.length);
              const prevSummary = Array.isArray(prevContent.error_summary)
                ? (prevContent.error_summary as Array<Record<string, unknown>>).filter(
                    (e) => !committedRowNumSet.has(Number(e.rowNumber))
                  )
                : [];
              const updatedContent: Record<string, unknown> = {
                ...prevContent,
                imported_count: nextImported,
                updated_count: nextUpdated,
                rejected_count: nextRejected,
                status: nextRejected > 0 ? 'Partial' : 'Success',
                error_summary: prevSummary,
              };
              await admin
                .from('user_work')
                .update({ content: updatedContent })
                .eq('id', existingFallbackHist.id);
              historyEntry = {
                id: targetBatchId,
                fileName: String(updatedContent.file_name || cleanName),
                importMode: updatedContent.import_mode === 'replace' ? 'replace' : 'update',
                storageSaved: Boolean(updatedContent.storage_path),
                totalRows: Number(updatedContent.total_rows) || parsed.totalDataRows,
                importedCount: nextImported,
                updatedCount: nextUpdated,
                rejectedCount: nextRejected,
                duplicateCount: Number(updatedContent.duplicate_count) || 0,
                importedBy: String(updatedContent.imported_by || scope.username),
                status: updatedContent.status,
                createdAt: String(updatedContent.created_at || nowIso),
              };
            } else {
              const newContent = {
                id: targetBatchId,
                file_name: cleanName,
                import_mode: importMode,
                storage_path: null,
                total_rows: selectedExceptions.length,
                imported_count: importedCount,
                updated_count: updatedCount,
                rejected_count: dbConstraintConflicts.length,
                duplicate_count: skippedDuplicates.length,
                imported_by: scope.username,
                owner_scope: scope.ownerScope,
                uploaded_by_user_id: scope.uploadedByUserId,
                status: dbConstraintConflicts.length > 0 ? 'Partial' : 'Success',
                error_summary: dbConstraintConflicts.slice(0, 50),
                created_at: nowIso,
              };
              await admin.from('user_work').upsert(
                {
                  id: `${scope.workHistoryPrefix}${targetBatchId}`,
                  user_id: scope.uid,
                  title: '__CLAIM_PORTAL_HISTORY__',
                  content: newContent,
                },
                { onConflict: 'id' }
              );
              historyEntry = {
                id: targetBatchId,
                fileName: cleanName,
                importMode,
                storageSaved: false,
                totalRows: selectedExceptions.length,
                importedCount,
                updatedCount,
                rejectedCount: dbConstraintConflicts.length,
                duplicateCount: skippedDuplicates.length,
                importedBy: scope.username,
                status: newContent.status,
                createdAt: nowIso,
              };
            }
          } else if (existingPrimaryHist) {
            const nextImported = (Number(existingPrimaryHist.imported_count) || 0) + importedCount;
            const nextUpdated = (Number(existingPrimaryHist.updated_count) || 0) + updatedCount;
            const nextRejected = Math.max(
              0,
              (Number(existingPrimaryHist.rejected_count) || 0) - committedRows.length
            );
            const prevSummary = Array.isArray(existingPrimaryHist.error_summary)
              ? (existingPrimaryHist.error_summary as Array<Record<string, unknown>>).filter(
                  (e) => !committedRowNumSet.has(Number(e.rowNumber))
                )
              : [];
            const nextStatus = nextRejected > 0 ? 'Partial' : 'Success';
            await admin
              .from('claim_import_history')
              .update({
                imported_count: nextImported,
                updated_count: nextUpdated,
                rejected_count: nextRejected,
                status: nextStatus,
                error_summary: prevSummary,
              })
              .eq('id', targetBatchId);
            historyEntry = {
              id: targetBatchId,
              fileName: String(existingPrimaryHist.file_name || cleanName),
              importMode: existingPrimaryHist.import_mode === 'replace' ? 'replace' : 'update',
              storageSaved: Boolean(existingPrimaryHist.storage_path),
              totalRows: Number(existingPrimaryHist.total_rows) || parsed.totalDataRows,
              importedCount: nextImported,
              updatedCount: nextUpdated,
              rejectedCount: nextRejected,
              duplicateCount: Number(existingPrimaryHist.duplicate_count) || 0,
              importedBy: String(existingPrimaryHist.imported_by || scope.username),
              status: nextStatus,
              createdAt: String(existingPrimaryHist.created_at || nowIso),
            };
          } else {
            const nextStatus = dbConstraintConflicts.length > 0 ? 'Partial' : 'Success';
            await admin.from('claim_import_history').insert({
              id: targetBatchId,
              file_name: cleanName,
              import_mode: importMode,
              storage_path: null,
              total_rows: selectedExceptions.length,
              imported_count: importedCount,
              updated_count: updatedCount,
              rejected_count: dbConstraintConflicts.length,
              duplicate_count: skippedDuplicates.length,
              imported_by: scope.username,
              status: nextStatus,
              error_summary: dbConstraintConflicts.slice(0, 50),
              uploaded_by_user_id: scope.uploadedByUserId,
              owner_scope: scope.ownerScope,
            });
            historyEntry = {
              id: targetBatchId,
              fileName: cleanName,
              importMode,
              storageSaved: false,
              totalRows: selectedExceptions.length,
              importedCount,
              updatedCount,
              rejectedCount: dbConstraintConflicts.length,
              duplicateCount: skippedDuplicates.length,
              importedBy: scope.username,
              status: nextStatus,
              createdAt: nowIso,
            };
          }

          // Maintain audit log of exception approvals (primary table + fallback store + audit_logs)
          const excLogs = committedRows.map((r) => ({
            batch_id: targetBatchId,
            claim_key: r.claim_key,
            source_row: r.source_row,
            cisf_no: r.cisf_no,
            sub_bill_no: r.sub_bill_no,
            personnel_name: r.personnel_name,
            amount_claimed: r.amount_claimed,
            amount_passed: r.amount_passed,
            difference_amount: roundCurrency(r.amount_passed - r.amount_claimed),
            rejection_reason: 'Amount Passed (Column M) cannot exceed Amount Claimed (Column H)',
            approved_by: scope.username,
            approved_by_user_id: scope.uid,
            approved_at: nowIso,
          }));

          const { error: excErr } = await admin.from('claim_exception_approvals').insert(excLogs);
          if (excErr && isMissingClaimColumnOrTableError(excErr)) {
            await admin.from('user_work').upsert(
              {
                id: `__claim_portal__::exceptions::${targetBatchId}_${Date.now()}`,
                user_id: scope.uid,
                title: '__CLAIM_PORTAL_EXCEPTION_LOG__',
                content: { batchId: targetBatchId, entries: excLogs, approvedAt: nowIso },
              },
              { onConflict: 'id' }
            );
          }

          await admin.from('audit_logs').insert({
            user_id: scope.uid,
            username: scope.username,
            action: 'CLAIM_EXCEPTION_APPROVED',
            details: `[${scope.mode.toUpperCase()}] Approved & imported ${excLogs.length} Amount Passed > Amount Claimed exception record(s) from ${cleanName} (batch=${targetBatchId}, rows=${excLogs.map((e) => e.source_row).join(',')})`,
            device: 'Web Browser',
          });
        }

        const stats = await fetchLiveClaimPortalStats(admin);

        return {
          batchId: targetBatchId,
          importedCount,
          updatedCount,
          rejectedImportedCount: committedRows.length,
          skippedDuplicateCount: skippedDuplicates.length,
          committedRowNumbers: Array.from(committedRowNumSet),
          skippedDuplicates,
          dbConstraintConflicts,
          historyEntry,
          stats,
        };
      });

      if (result.rejectedImportedCount === 0 && result.dbConstraintConflicts.length > 0) {
        res.status(409).json({
          error: result.dbConstraintConflicts[0].reason,
          rejectedRows: result.dbConstraintConflicts,
          stats: result.stats,
        });
        return;
      }

      res.json({
        ok: true,
        batchId: result.batchId,
        fileName: cleanName,
        mode: importMode,
        importedCount: result.importedCount,
        updatedCount: result.updatedCount,
        duplicateCount: result.skippedDuplicateCount,
        rejectedAttemptedCount: selectedExceptions.length,
        rejectedImportedCount: result.rejectedImportedCount,
        committedRowNumbers: result.committedRowNumbers,
        skippedDuplicates: result.skippedDuplicates,
        dbConstraintConflicts: result.dbConstraintConflicts,
        historyEntry: result.historyEntry,
        stats: result.stats,
        approvedAt: nowIso,
      });
    } catch (err) {
      console.error('Approve claim exceptions error:', err);
      res.status(500).json({
        error: 'Failed to approve and import rejected exception records.',
      });
    }
  };

  // ---------- SHARED INLINE ROW RECOVERY HANDLER (ADMIN & USER SCOPED) ----------
  const handleRecoverRowsRequest = async (
    req: ClaimPortalAuthedRequest,
    res: Response,
    forceUserScope: boolean
  ) => {
    const authProfile = req.sbAuth?.profile;
    if (!authProfile || authProfile.status !== 'active') {
      res.status(403).json({ error: 'Access denied. Active account required.' });
      return;
    }
    if (authProfile.role === 'writer' || (!forceUserScope && authProfile.role !== 'admin')) {
      res.status(403).json({ error: 'Access denied. Authorized Administrator or Staff role required.' });
      return;
    }

    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(503).json({
        error: 'SUPABASE_SERVICE_ROLE_KEY is required to recover claim records.',
      });
      return;
    }

    const scope = buildClaimUploadScope(req.sbAuth!, forceUserScope);

    try {
      const {
        batchId: rawBatchId,
        fileName: rawFileName,
        rows: rawRows,
      } = (req.body || {}) as {
        batchId?: string;
        fileName?: string;
        rows?: ClaimRecoveryEditableRow[];
      };

      if (!Array.isArray(rawRows) || rawRows.length === 0) {
        res.status(400).json({ error: 'Select or provide at least one claim row to recover.' });
        return;
      }
      if (rawRows.length > 500) {
        res.status(400).json({ error: 'Maximum 500 rows can be recovered per request.' });
        return;
      }

      const requestedBatchId = String(rawBatchId || '').trim();
      const cleanName = String(rawFileName || 'inline_recovery.xlsx').trim();
      const nowIso = new Date().toISOString();

      const parseEditableAmount = (val: unknown): number | null => {
        if (typeof val === 'number') {
          return Number.isFinite(val) && val >= 0 ? paiseToRupees(toPaise(val)) : null;
        }
        const txt = String(val ?? '')
          .replace(/[\u200B-\u200D\uFEFF]/g, '')
          .replace(/\u00A0/g, ' ')
          .trim();
        if (!txt) return 0;
        if (/^(-|--|—|–|nil|na|n\/a|pending|none|null)$/i.test(txt)) return 0;
        const cleaned = txt
          .replace(/^(?:rs\.?|inr|rupees?|₹)\s*/i, '')
          .replace(/\s*(?:only|rs\.?|inr|rupees?)\s*$/i, '')
          .replace(/[₹,\s]/g, '')
          .replace(/\/[-\.=]*$/g, '');
        if (!cleaned || !/^\d+(\.\d+)?$/.test(cleaned)) return null;
        const num = Number(cleaned);
        if (!Number.isFinite(num) || num < 0 || num > 100_000_000) return null;
        return paiseToRupees(toPaise(num));
      };

      const result = await withClaimWriteLock(async () => {
        await ensureSharedRegisterDeduplicated(admin);
        const existingStore = await loadAllExistingClaimsMap(admin);

        // Index unambiguous account metadata per CISF No. so blank recovery accounts can inherit safely
        const dbCisfAccounts = new Map<
          string,
          Array<{ hash: string; last4Hash: string; masked: string }>
        >();
        for (const row of existingStore.byKey.values()) {
          const norm = normalizeCisfNo(String(row.cisf_no_norm || row.cisf_no || ''));
          const h = String(row.account_hash || '').trim();
          const masked = String(row.masked_account || '').trim();
          if (!norm || !h || masked.includes('(Pending)')) continue;
          const arr = dbCisfAccounts.get(norm) || [];
          if (!arr.some((x) => x.hash === h)) {
            arr.push({
              hash: h,
              last4Hash: String(row.account_last4_hash || ''),
              masked,
            });
          }
          dbCisfAccounts.set(norm, arr);
        }

        const failedRows: RejectedClaimRow[] = [];
        const rowsToInsert: Array<Record<string, unknown>> = [];
        const rowsToUpdate: Array<Record<string, unknown>> = [];
        const recoveredRowNums = new Set<number>();
        const approvedExceptionLogs: Array<Record<string, unknown>> = [];
        let unchangedCount = 0;

        // Track keys allocated inside this recovery batch so identical sibling rows stay distinct
        const takenKeys = new Set<string>(existingStore.byKey.keys());

        const findMatchedExistingRow = (baseSig: string, cisfNorm: string) => {
          const exactCandidates = [
            scopeClaimKeyForOwner(`${baseSig}:REF`, scope),
            `${baseSig}:REF`,
            scopeClaimKeyForOwner(`${baseSig}:1`, scope),
            `${baseSig}:1`,
          ];
          for (const k of exactCandidates) {
            const found = existingStore.byKey.get(k);
            if (found) return { key: k, row: found };
          }
          // Fallback scan within same CISF prefix when occurrence suffix differs
          const prefix = `${baseSig}:`;
          for (const [k, row] of existingStore.byKey.entries()) {
            if (
              k.startsWith(prefix) &&
              normalizeCisfNo(String(row.cisf_no_norm || row.cisf_no || '')) === cisfNorm
            ) {
              return { key: k, row };
            }
          }
          return null;
        };

        const allocateNextCanonicalKey = (baseSig: string, hasRef: boolean): string => {
          let occ = 1;
          while (true) {
            const rawKey = hasRef
              ? occ === 1
                ? `${baseSig}:REF`
                : `${baseSig}:REF:${occ}`
              : `${baseSig}:${occ}`;
            const scoped = scopeClaimKeyForOwner(rawKey, scope);
            if (!takenKeys.has(scoped)) {
              takenKeys.add(scoped);
              return scoped;
            }
            occ += 1;
          }
        };

        let targetBatchId = requestedBatchId;
        let existingPrimaryHist: Record<string, unknown> | null = null;
        let existingFallbackHist: {
          id: string;
          user_id: string;
          content: Record<string, unknown>;
        } | null = null;

        if (existingStore.mode === 'primary' && requestedBatchId) {
          const { data: hData, error: hErr } = await admin
            .from('claim_import_history')
            .select('*')
            .eq('id', requestedBatchId)
            .maybeSingle();
          if (!hErr && hData) {
            existingPrimaryHist = hData as Record<string, unknown>;
          }
        } else if (existingStore.mode === 'fallback' && requestedBatchId) {
          const { data: wRows } = await admin
            .from('user_work')
            .select('id, user_id, content')
            .or(
              `id.eq.${WORK_HISTORY_PREFIX}${requestedBatchId},id.like.${WORK_USER_ROOT_PREFIX}%::history::${requestedBatchId}`
            )
            .limit(1);
          if (wRows && wRows[0]) {
            existingFallbackHist = {
              id: String(wRows[0].id),
              user_id: String(wRows[0].user_id),
              content: (wRows[0].content || {}) as Record<string, unknown>,
            };
          }
        }

        if (!existingPrimaryHist && !existingFallbackHist) {
          targetBatchId = `claim_rec_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        }

        for (const item of rawRows) {
          const rowNum = Number(item?.rowNumber);
          const rawCisf = String(item?.cisfNo || '').trim();
          const cisfNorm = normalizeCisfNo(rawCisf);
          const cleanNameVal = String(item?.personnelName || '')
            .replace(/\s+/g, ' ')
            .trim();
          const cleanRank = String(item?.rank || '-').trim() || '-';
          const cleanSubBillNo = String(item?.subBillNo || '').trim();
          const cleanRelation = String(item?.patientRelation || '').trim();
          const cleanClaimRef = String(item?.claimRef || '').trim();
          const cleanHospital = String(item?.hospitalName || '').trim();
          const cleanRemarks = String(item?.remarks || '').trim();
          const parsedClaimed = parseEditableAmount(item?.amountClaimed);
          const parsedPassed = parseEditableAmount(item?.amountPassed);

          const makeFail = (
            reason: string,
            extra?: Partial<RejectedClaimRow>
          ): RejectedClaimRow => ({
            rowNumber: Number.isFinite(rowNum) && rowNum >= 1 ? Math.floor(rowNum) : 0,
            subBillNo: cleanSubBillNo,
            cisfNo: rawCisf || '-',
            rank: cleanRank,
            name: cleanNameVal || '-',
            patientRelation: cleanRelation,
            claimRef: cleanClaimRef || undefined,
            hospitalName: cleanHospital || undefined,
            amountClaimed:
              parsedClaimed !== null ? parsedClaimed : String(item?.amountClaimed ?? ''),
            amountPassed:
              parsedPassed !== null ? parsedPassed : String(item?.amountPassed ?? ''),
            remarks: cleanRemarks,
            reason,
            rejectionCategory: 'missing_or_invalid',
            canSafelyImport: false,
            requiresCorrection: true,
            ...extra,
          });

          if (!Number.isInteger(rowNum) || rowNum < 1) {
            failedRows.push(makeFail('Invalid Excel row number for recovery.'));
            continue;
          }
          if (!cisfNorm || !/^[A-Z0-9]{4,20}$/.test(cisfNorm)) {
            failedRows.push(makeFail('Invalid or missing CISF No. (expected 4–20 alphanumeric chars).'));
            continue;
          }
          if (!cleanNameVal || /^(-|na|nil|none)$/i.test(cleanNameVal)) {
            failedRows.push(makeFail('Personnel Name is required.'));
            continue;
          }
          if (parsedClaimed === null || parsedPassed === null) {
            failedRows.push(makeFail('Amount Claimed and Amount Passed must be valid non-negative amounts.'));
            continue;
          }

          const isAmountMismatch = toPaise(parsedPassed) > toPaise(parsedClaimed);
          if (isAmountMismatch && item?.approveMismatchException !== true) {
            failedRows.push(
              makeFail(
                'Amount Passed exceeds Amount Claimed — confirm exception approval before recovering.',
                {
                  rejectionCategory: 'amount_mismatch',
                  canApproveException: true,
                  excessAmount: paiseToRupees(toPaise(parsedPassed) - toPaise(parsedClaimed)),
                  requiresCorrection: false,
                }
              )
            );
            continue;
          }

          const rawAcctNorm = normalizeAccountNo(String(item?.accountNo || ''));
          let resolvedAccountNorm = rawAcctNorm;
          let resolvedLast4Hash = '';
          let resolvedMasked = '';
          if (rawAcctNorm) {
            const l4 = extractAccountLast4(rawAcctNorm);
            resolvedLast4Hash = l4 ? hashAccountLast4(cisfNorm, l4, serviceRoleKey) : '';
            resolvedMasked = maskAccountNo(rawAcctNorm);
          } else {
            const existingAccts = dbCisfAccounts.get(cisfNorm) || [];
            if (existingAccts.length === 1) {
              // Inherit existing unambiguous account hash directly
              resolvedAccountNorm = '__USE_EXISTING_HASH__';
              resolvedLast4Hash = existingAccts[0].last4Hash;
              resolvedMasked = existingAccts[0].masked;
            } else {
              resolvedAccountNorm = `__PENDING_ACCOUNT__:${cisfNorm}`;
              resolvedLast4Hash = '';
              resolvedMasked = '**** (Pending)';
            }
          }

          const existingAccts = dbCisfAccounts.get(cisfNorm) || [];
          const accountHash =
            resolvedAccountNorm === '__USE_EXISTING_HASH__'
              ? existingAccts[0].hash
              : hashAccountNo(cisfNorm, resolvedAccountNorm, serviceRoleKey);

          const baseSig = buildCanonicalClaimBaseSignature({
            cisfNoNorm: cisfNorm,
            accountHash,
            subBillNo: cleanSubBillNo,
            patientRelation: cleanRelation,
            rank: cleanRank,
            personnelName: cleanNameVal,
            amountClaimed: parsedClaimed,
            claimRef: cleanClaimRef,
          });

          const existingMatch = !item?.confirmSeparateClaim
            ? findMatchedExistingRow(baseSig, cisfNorm)
            : null;
          const claimKey = existingMatch
            ? existingMatch.key
            : allocateNextCanonicalKey(baseSig, Boolean(cleanClaimRef));

          const payload = {
            claim_key: claimKey,
            sub_bill_no: cleanSubBillNo,
            cisf_no: rawCisf,
            cisf_no_norm: cisfNorm,
            rank: cleanRank,
            personnel_name: cleanNameVal,
            patient_relation: cleanRelation,
            amount_claimed: parsedClaimed,
            amount_passed: parsedPassed,
            account_hash: accountHash,
            account_last4_hash: resolvedLast4Hash,
            masked_account: resolvedMasked,
            claim_ref: cleanClaimRef,
            claim_status_override: '',
            remarks: cleanRemarks,
            hospital_name: cleanHospital,
            source_row: rowNum,
            batch_id: targetBatchId,
            uploaded_by_user_id: scope.uploadedByUserId,
            owner_scope: scope.ownerScope,
            amount_mismatch_approved: isAmountMismatch,
            exception_approved_by: isAmountMismatch ? scope.username : '',
            exception_approved_at: isAmountMismatch ? nowIso : null,
            exception_reason: isAmountMismatch
              ? 'Amount Passed exceeded Amount Claimed — recovered with administrator approval'
              : '',
            updated_at: nowIso,
          };

          if (existingMatch) {
            if (!haveClaimFieldsChanged(existingMatch.row, payload)) {
              unchangedCount += 1;
              recoveredRowNums.add(rowNum);
              continue;
            }
            rowsToUpdate.push(payload);
            existingStore.byKey.set(claimKey, { ...existingMatch.row, ...payload });
          } else {
            rowsToInsert.push(payload);
            existingStore.byKey.set(claimKey, payload);
          }

          recoveredRowNums.add(rowNum);
          if (isAmountMismatch) {
            approvedExceptionLogs.push({
              batch_id: targetBatchId,
              claim_key: claimKey,
              source_row: rowNum,
              cisf_no: rawCisf,
              sub_bill_no: cleanSubBillNo,
              personnel_name: cleanNameVal,
              amount_claimed: parsedClaimed,
              amount_passed: parsedPassed,
              difference_amount: paiseToRupees(toPaise(parsedPassed) - toPaise(parsedClaimed)),
              rejection_reason: 'Amount Passed exceeded Amount Claimed (Inline Recovery)',
              approved_by: scope.username,
              approved_by_user_id: scope.uid,
              approved_at: nowIso,
            });
          }
        }

        let importedCount = 0;
        let updatedCount = 0;
        const deltaRows = [...rowsToInsert, ...rowsToUpdate];
        const insertKeySet = new Set(rowsToInsert.map((r) => String(r.claim_key)));

        if (deltaRows.length > 0) {
          if (existingStore.mode === 'fallback') {
            const bucketMap = new Map<string, Array<Record<string, unknown>>>();
            for (const b of existingStore.fallbackBuckets) {
              const norm = normalizeCisfNo(
                String(b.content?.cisfNoNorm || b.id.split('::cisf::').pop() || '')
              );
              const existingArr = bucketMap.get(norm) || [];
              bucketMap.set(
                norm,
                [...existingArr, ...(Array.isArray(b.content?.claims) ? b.content.claims : [])]
              );
            }
            const byCisf = new Map<string, Array<Record<string, unknown>>>();
            for (const d of deltaRows) {
              const norm = String(d.cisf_no_norm || '');
              const arr = byCisf.get(norm) || [];
              arr.push(d);
              byCisf.set(norm, arr);
            }
            for (const [cisfNorm, claimsToWrite] of byCisf.entries()) {
              const cur = bucketMap.get(cisfNorm) || [];
              const byKey = new Map<string, Record<string, unknown>>();
              for (const c of cur) {
                if (c?.claim_key) byKey.set(String(c.claim_key), c);
              }
              for (const nc of claimsToWrite) {
                const k = String(nc.claim_key);
                const prev = byKey.get(k);
                byKey.set(
                  k,
                  prev
                    ? { ...prev, ...nc, id: prev.id || deterministicFallbackUuid(k) }
                    : { ...nc, id: deterministicFallbackUuid(k), created_at: nowIso }
                );
                if (insertKeySet.has(k)) importedCount += 1;
                else updatedCount += 1;
              }
              await admin.from('user_work').upsert(
                {
                  id: `${scope.workClaimPrefix}${cisfNorm}`,
                  user_id: scope.uid,
                  title: '__CLAIM_PORTAL_CLAIMS__',
                  content: {
                    cisfNoNorm: cisfNorm,
                    ownerScope: scope.ownerScope,
                    claims: Array.from(byKey.values()),
                  },
                },
                { onConflict: 'id' }
              );
            }
          } else {
            for (const single of deltaRows) {
              let { error: rowErr } = await admin
                .from('medical_claims')
                .upsert([single], { onConflict: 'claim_key' });
              if (rowErr && isMissingClaimColumnOrTableError(rowErr)) {
                const {
                  uploaded_by_user_id: _u,
                  owner_scope: _o,
                  sub_bill_no: _sb,
                  patient_relation: _pr,
                  amount_mismatch_approved: _ama,
                  exception_approved_by: _eab,
                  exception_approved_at: _eaa,
                  exception_reason: _er,
                  account_last4_hash: _al4,
                  masked_account: _ma,
                  ...legacySingle
                } = single;
                const retry = await admin
                  .from('medical_claims')
                  .upsert([legacySingle], { onConflict: 'claim_key' });
                rowErr = retry.error;
              }
              if (rowErr) {
                const rNum = Number(single.source_row) || 0;
                recoveredRowNums.delete(rNum);
                failedRows.push({
                  rowNumber: rNum,
                  subBillNo: String(single.sub_bill_no || ''),
                  cisfNo: String(single.cisf_no || ''),
                  rank: String(single.rank || '-'),
                  name: String(single.personnel_name || ''),
                  patientRelation: String(single.patient_relation || ''),
                  amountClaimed: Number(single.amount_claimed) || 0,
                  amountPassed: Number(single.amount_passed) || 0,
                  remarks: String(single.remarks || ''),
                  reason: `Database conflict: ${rowErr.message || 'Constraint violation'}`,
                  rejectionCategory: 'conflict',
                  canSafelyImport: false,
                  requiresCorrection: true,
                  existingClaimKey: String(single.claim_key || ''),
                });
              } else if (insertKeySet.has(String(single.claim_key))) {
                importedCount += 1;
              } else {
                updatedCount += 1;
              }
            }
          }
        }

        // Update batch history counters if batchId matched an existing record
        let historyEntry: ClaimImportHistoryItem | undefined;
        if (existingPrimaryHist && (importedCount > 0 || updatedCount > 0 || recoveredRowNums.size > 0)) {
          const nextImported = (Number(existingPrimaryHist.imported_count) || 0) + importedCount;
          const nextUpdated = (Number(existingPrimaryHist.updated_count) || 0) + updatedCount;
          const nextRejected = Math.max(
            0,
            (Number(existingPrimaryHist.rejected_count) || 0) - recoveredRowNums.size
          );
          const nextNeedsReview = Math.max(
            0,
            (Number(existingPrimaryHist.needs_review_count) || 0) - recoveredRowNums.size
          );
          const prevSummary = Array.isArray(existingPrimaryHist.error_summary)
            ? (existingPrimaryHist.error_summary as Array<Record<string, unknown>>).filter(
                (e) => !recoveredRowNums.has(Number(e.rowNumber))
              )
            : [];
          const nextStatus = nextRejected > 0 ? 'Partial' : 'Success';
          const hPatch = await admin
            .from('claim_import_history')
            .update({
              imported_count: nextImported,
              updated_count: nextUpdated,
              rejected_count: nextRejected,
              needs_review_count: nextNeedsReview,
              status: nextStatus,
              error_summary: prevSummary,
            })
            .eq('id', targetBatchId);
          if (hPatch.error && isMissingClaimColumnOrTableError(hPatch.error)) {
            await admin
              .from('claim_import_history')
              .update({
                imported_count: nextImported,
                updated_count: nextUpdated,
                rejected_count: nextRejected,
                status: nextStatus,
                error_summary: prevSummary,
              })
              .eq('id', targetBatchId);
          }
          historyEntry = {
            id: targetBatchId,
            fileName: String(existingPrimaryHist.file_name || cleanName),
            importMode: existingPrimaryHist.import_mode === 'replace' ? 'replace' : 'update',
            storageSaved: Boolean(existingPrimaryHist.storage_path),
            totalRows: Number(existingPrimaryHist.total_rows) || rawRows.length,
            importedCount: nextImported,
            updatedCount: nextUpdated,
            unchangedCount: Number(existingPrimaryHist.unchanged_count) || 0,
            needsReviewCount: nextNeedsReview,
            rejectedCount: nextRejected,
            duplicateCount: Number(existingPrimaryHist.duplicate_count) || 0,
            importedBy: String(existingPrimaryHist.imported_by || scope.username),
            status: nextStatus,
            createdAt: String(existingPrimaryHist.created_at || nowIso),
          };
        } else if (existingFallbackHist && recoveredRowNums.size > 0) {
          const prev = existingFallbackHist.content;
          const nextRejected = Math.max(
            0,
            (Number(prev.rejected_count) || 0) - recoveredRowNums.size
          );
          const nextNeedsReview = Math.max(
            0,
            (Number(prev.needs_review_count) || 0) - recoveredRowNums.size
          );
          const prevSummary = Array.isArray(prev.error_summary)
            ? (prev.error_summary as Array<Record<string, unknown>>).filter(
                (e) => !recoveredRowNums.has(Number(e.rowNumber))
              )
            : [];
          const nextContent: Record<string, unknown> = {
            ...prev,
            imported_count: (Number(prev.imported_count) || 0) + importedCount,
            updated_count: (Number(prev.updated_count) || 0) + updatedCount,
            rejected_count: nextRejected,
            needs_review_count: nextNeedsReview,
            status: nextRejected > 0 ? 'Partial' : 'Success',
            error_summary: prevSummary,
          };
          await admin.from('user_work').upsert(
            {
              id: existingFallbackHist.id,
              user_id: existingFallbackHist.user_id,
              title: '__CLAIM_PORTAL_HISTORY__',
              content: nextContent,
            },
            { onConflict: 'id' }
          );
          historyEntry = {
            id: targetBatchId,
            fileName: String(nextContent.file_name || cleanName),
            importMode: nextContent.import_mode === 'replace' ? 'replace' : 'update',
            storageSaved: Boolean(nextContent.storage_path),
            totalRows: Number(nextContent.total_rows) || rawRows.length,
            importedCount: Number(nextContent.imported_count) || 0,
            updatedCount: Number(nextContent.updated_count) || 0,
            unchangedCount: Number(nextContent.unchanged_count) || 0,
            needsReviewCount: nextNeedsReview,
            rejectedCount: nextRejected,
            duplicateCount: Number(nextContent.duplicate_count) || 0,
            importedBy: String(nextContent.imported_by || scope.username),
            status: String(nextContent.status || 'Success'),
            createdAt: String(nextContent.created_at || nowIso),
          };
        }

        if (approvedExceptionLogs.length > 0) {
          const { error: excErr } = await admin
            .from('claim_exception_approvals')
            .insert(approvedExceptionLogs);
          if (excErr && isMissingClaimColumnOrTableError(excErr)) {
            await admin.from('user_work').upsert(
              {
                id: `__claim_portal__::exceptions::${targetBatchId}_${Date.now()}`,
                user_id: scope.uid,
                title: '__CLAIM_PORTAL_EXCEPTION_LOG__',
                content: { batchId: targetBatchId, entries: approvedExceptionLogs, approvedAt: nowIso },
              },
              { onConflict: 'id' }
            );
          }
        }

        await admin.from('audit_logs').insert({
          user_id: scope.uid,
          username: scope.username,
          action: 'CLAIM_ROWS_RECOVERED',
          details: `[${scope.mode.toUpperCase()}] Recovered ${importedCount + updatedCount} claim row(s) (${importedCount} inserted, ${updatedCount} updated, ${unchangedCount} unchanged, ${failedRows.length} failed) for ${cleanName} (batch=${targetBatchId})`,
          device: 'Web Browser',
        });

        const [postDbLoad, stats, lastStateSaved] = await Promise.all([
          loadAllCanonicalDbClaimRecords(admin),
          fetchLiveClaimPortalStats(admin),
          loadReconciliationStateSnapshot(admin),
        ]);

        const postAnalytics = computeClaimRegisterAnalytics(
          postDbLoad.records.map((r) => ({
            claimKey: r.claimKey,
            cisfNoNorm: r.cisfNoNorm,
            subBillNo: r.subBillNo,
            amountClaimed: r.amountClaimed,
            amountPassed: r.amountPassed,
            claimStatusOverride: r.claimStatusOverride,
            remarks: r.remarks,
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
          })),
          { year: 'all', month: 'all' },
          postDbLoad.latestHistoryTs || nowIso,
          lastStateSaved
        );

        const integrityCheck: ClaimIntegrityCheckReport = {
          allPassed:
            Boolean(postAnalytics.reconciliation?.isComplete) &&
            !postAnalytics.reconciliation?.requiresReconciliation,
          requiresReconciliation: Boolean(postAnalytics.reconciliation?.requiresReconciliation),
          reconciliationMessage:
            postAnalytics.reconciliation?.reconciliationMessage ||
            'Data Reconciliation Check Complete.',
          duplicateKeyCount: postAnalytics.reconciliation?.duplicateKeysDetected || 0,
          potentialDuplicateCount: postAnalytics.reconciliation?.potentialDuplicatesDetected || 0,
          checks: postAnalytics.reconciliation?.integrityChecks || [],
          checkedAt: nowIso,
        };

        return {
          ok: true,
          batchId: targetBatchId,
          importedCount,
          updatedCount,
          unchangedCount,
          recoveredCount: importedCount + updatedCount,
          recoveredRowNumbers: Array.from(recoveredRowNums).sort((a, b) => a - b),
          failedRows,
          stats,
          integrityCheck,
          historyEntry,
        } satisfies ClaimRecoverRowsResponse;
      });

      res.json(result);
    } catch (err) {
      console.error('Claim inline row recovery error:', err);
      res.status(500).json({
        error: 'Failed to recover selected claim rows. Existing records remain unchanged.',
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

      // Single source of truth: always compute Portal Claim Totals via unified fetchLiveClaimPortalStats
      const [{ data: histRows, error: histErr }, unifiedStats] = await Promise.all([
        admin
          .from('claim_import_history')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(100),
        fetchLiveClaimPortalStats(admin),
      ]);

      if (isMissingClaimColumnOrTableError(histErr)) {
        const histWork = await Promise.all([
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
        );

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
              unchangedCount: Number(h.unchanged_count) || 0,
              needsReviewCount: Number(h.needs_review_count) || 0,
              rejectedCount: Number(h.rejected_count) || 0,
              duplicateCount: Number(h.duplicate_count) || 0,
              importedBy: String(h.imported_by || ''),
              status: String(h.status || 'Success'),
              errorSummary: Array.isArray(h.error_summary) ? h.error_summary : [],
              createdAt: String(h.created_at || row.created_at || ''),
            };
          }),
          stats: unifiedStats,
        });
        return;
      }

      if (histErr) throw histErr;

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
          unchangedCount: Number(h.unchanged_count) || 0,
          needsReviewCount: Number(h.needs_review_count) || 0,
          rejectedCount: Number(h.rejected_count) || 0,
          duplicateCount: Number(h.duplicate_count) || 0,
          importedBy: String(h.imported_by || ''),
          status: String(h.status || 'Success'),
          errorSummary: Array.isArray(h.error_summary) ? h.error_summary : [],
          createdAt: String(h.created_at || ''),
        })),
        stats: unifiedStats,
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

  app.post(
    '/api/admin/claims/approve-exceptions',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      await handleApproveExceptionsRequest(req, res, false);
    }
  );

  app.post(
    '/api/admin/claims/recover-rows',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      await handleRecoverRowsRequest(req, res, false);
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

  // Admin: Excel-to-Database Reconciliation Status & Live Integrity Audit
  app.get(
    '/api/admin/claims/reconciliation/status',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (_req: ClaimPortalAuthedRequest, res: Response) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({
          error: 'SUPABASE_SERVICE_ROLE_KEY is required to run data reconciliation.',
        });
        return;
      }

      try {
        const [{ records, latestHistoryTs }, lastStateSaved] = await Promise.all([
          loadAllCanonicalDbClaimRecords(admin),
          loadReconciliationStateSnapshot(admin),
        ]);
        const analytics = computeClaimRegisterAnalytics(
          records.map((r) => ({
            claimKey: r.claimKey,
            cisfNoNorm: r.cisfNoNorm,
            subBillNo: r.subBillNo,
            amountClaimed: r.amountClaimed,
            amountPassed: r.amountPassed,
            claimStatusOverride: r.claimStatusOverride,
            remarks: r.remarks,
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
          })),
          { year: 'all', month: 'all' },
          latestHistoryTs || null,
          lastStateSaved
        );
        const liveStats = await fetchLiveClaimPortalStats(admin);
        const checks = analytics.reconciliation?.integrityChecks || [];
        const allPassed =
          Boolean(analytics.reconciliation?.isComplete) &&
          !analytics.reconciliation?.requiresReconciliation;

        const integrityCheck: ClaimIntegrityCheckReport = {
          allPassed,
          requiresReconciliation: !allPassed,
          reconciliationMessage:
            analytics.reconciliation?.reconciliationMessage ||
            (allPassed
              ? 'Data Reconciled Successfully — Excel and Portal Records Matched.'
              : 'Data Reconciliation Required — Medical Register and Portal figures do not match.'),
          duplicateKeyCount: analytics.reconciliation?.duplicateKeysDetected || 0,
          potentialDuplicateCount: analytics.reconciliation?.potentialDuplicatesDetected || 0,
          checks,
          checkedAt: new Date().toISOString(),
        };

        const defaultState: AdminReconciliationStateSnapshot = lastStateSaved || {
          status: allPassed ? 'matched' : 'reconciliation_required',
          requiresReconciliation: !allPassed,
          reconciliationMessage: integrityCheck.reconciliationMessage,
          lastReconciledAt: null,
          lastReconciledBy: null,
          lastCheckedAt: integrityCheck.checkedAt,
          excelClaimCount: null,
          dbClaimCount: liveStats.totalClaims,
          excelGrossAmount: null,
          dbGrossAmount: liveStats.grossClaimed ?? liveStats.totalClaimed,
          duplicateCount: integrityCheck.duplicateKeyCount,
          missingCount: 0,
          excessCount: 0,
          statusMismatchCount: 0,
          amountMismatchCount: 0,
        };

        res.json({
          ok: true,
          liveStats,
          integrityCheck,
          lastState: {
            ...defaultState,
            dbClaimCount: liveStats.totalClaims,
            dbGrossAmount: liveStats.grossClaimed ?? liveStats.totalClaimed,
            requiresReconciliation:
              defaultState.requiresReconciliation || integrityCheck.requiresReconciliation,
          },
          availableYears: analytics.availableYears,
          availableMonths: analytics.availableMonths || [],
        } satisfies AdminReconciliationStatusResponse);
      } catch (err) {
        console.error('Admin reconciliation status error:', err);
        res.status(500).json({ error: 'Unable to load admin reconciliation status.' });
      }
    }
  );

  // Admin: Preview Full Excel-to-Database Reconciliation (Read-Only Diff)
  app.post(
    '/api/admin/claims/reconcile/preview',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({
          error: 'SUPABASE_SERVICE_ROLE_KEY is required for Excel-to-Database reconciliation.',
        });
        return;
      }

      try {
        const { fileName, fileBase64, scopeYear, scopeMonth } = req.body as {
          fileName?: string;
          fileBase64?: string;
          scopeYear?: number | 'all';
          scopeMonth?: number | 'all';
        };
        const cleanName = String(fileName || '').trim();
        const b64 = String(fileBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
        if (!cleanName || !b64) {
          res.status(400).json({ error: 'Verified Excel file name and payload are required.' });
          return;
        }
        const buffer = Buffer.from(b64, 'base64');
        if (buffer.length === 0 || buffer.length > 20 * 1024 * 1024) {
          res.status(400).json({ error: 'Excel file size must be between 1 byte and 20 MB.' });
          return;
        }

        const yearFilter: number | 'all' =
          typeof scopeYear === 'number' && Number.isInteger(scopeYear) ? scopeYear : 'all';
        const monthFilter: number | 'all' =
          typeof scopeMonth === 'number' &&
          Number.isInteger(scopeMonth) &&
          scopeMonth >= 1 &&
          scopeMonth <= 12
            ? scopeMonth
            : 'all';

        const parsed = parseMedicalClaimsExcel(buffer, cleanName, serviceRoleKey);
        const excelRows: ReconcileCanonicalClaimRecord[] = parsed.allGenuineReconcileRows.map((r) => ({
          claimKey: r.claimKey,
          subBillNo: r.subBillNo,
          cisfNo: r.cisfNo,
          cisfNoNorm: r.cisfNoNorm,
          rank: r.rank,
          personnelName: r.personnelName,
          patientRelation: r.patientRelation,
          amountClaimed: r.amountClaimed,
          amountPassed: r.amountPassed,
          accountHash: r.accountHash,
          accountLast4Hash: r.accountLast4Hash,
          maskedAccount: r.maskedAccount,
          claimRef: r.claimRef,
          claimStatusOverride: r.claimStatusOverride,
          remarks: r.remarks,
          hospitalName: r.hospitalName,
          sourceRow: r.sourceRow,
        }));

        const hardUnparseableRowsCount = Math.max(
          0,
          parsed.totalDataRows - parsed.allGenuineReconcileRows.length
        );
        const unimportedRejectedAmount = parsed.rejectedRows
          .filter(
            (rej) =>
              !parsed.allGenuineReconcileRows.some((g) => g.sourceRow === rej.rowNumber)
          )
          .reduce(
            (sum, rej) =>
              sum +
              (typeof rej.amountClaimed === 'number' && Number.isFinite(rej.amountClaimed)
                ? rej.amountClaimed
                : 0),
            0
          );

        const dbLoad = await loadAllCanonicalDbClaimRecords(admin);
        const recon = buildExcelToDbReconciliation({
          excelRows,
          excelDuplicateRowsCount: parsed.duplicateCount,
          excelTotalDataRows: parsed.totalDataRows,
          unimportedExcelRowsCount: hardUnparseableRowsCount,
          unimportedExcelAmount: unimportedRejectedAmount,
          dbRowsRaw: dbLoad.records,
          scopeYear: yearFilter,
          scopeMonth: monthFilter,
          deps: getAnalyticsClassifierDeps(),
        });

        const nowIso = new Date().toISOString();
        const previewStateSnapshot: AdminReconciliationStateSnapshot = {
          status: recon.isExactMatch ? 'matched' : 'reconciliation_required',
          requiresReconciliation: !recon.isExactMatch,
          reconciliationMessage: recon.reconciliationMessage,
          fileName: cleanName,
          scopeYear: yearFilter,
          scopeMonth: monthFilter,
          lastReconciledAt: recon.isExactMatch ? nowIso : null,
          lastReconciledBy: recon.isExactMatch ? req.sbAuth!.profile.username : null,
          lastCheckedAt: nowIso,
          excelClaimCount: recon.summary.excelClaimCount,
          dbClaimCount: recon.summary.dbClaimCount,
          excelGrossAmount: recon.summary.excelGrossAmount,
          dbGrossAmount: recon.summary.dbGrossAmount,
          duplicateCount: recon.summary.duplicateRecordsCount,
          missingCount: recon.summary.missingInDbCount,
          excessCount: recon.summary.excessInDbCount,
          statusMismatchCount: recon.summary.statusMismatchCount,
          amountMismatchCount: recon.summary.amountMismatchCount,
        };
        try {
          await saveReconciliationStateSnapshot(admin, req.sbAuth!.uid, previewStateSnapshot);
        } catch {
          // non-fatal
        }

        const analytics = computeClaimRegisterAnalytics(
          dbLoad.records.map((r) => ({
            claimKey: r.claimKey,
            cisfNoNorm: r.cisfNoNorm,
            subBillNo: r.subBillNo,
            amountClaimed: r.amountClaimed,
            amountPassed: r.amountPassed,
            claimStatusOverride: r.claimStatusOverride,
            remarks: r.remarks,
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
          })),
          { year: yearFilter, month: monthFilter },
          dbLoad.latestHistoryTs || null,
          previewStateSnapshot
        );

        const integrityCheck: ClaimIntegrityCheckReport = {
          allPassed:
            Boolean(analytics.reconciliation?.isComplete) &&
            !analytics.reconciliation?.requiresReconciliation &&
            recon.isExactMatch,
          requiresReconciliation: !recon.isExactMatch || Boolean(analytics.reconciliation?.requiresReconciliation),
          reconciliationMessage: recon.reconciliationMessage,
          duplicateKeyCount: recon.summary.duplicateRecordsCount,
          potentialDuplicateCount: analytics.reconciliation?.potentialDuplicatesDetected || 0,
          checks: analytics.reconciliation?.integrityChecks || [],
          checkedAt: nowIso,
        };

        res.json({
          ok: true,
          fileName: cleanName,
          scope: { year: yearFilter, month: monthFilter },
          isExactMatch: recon.isExactMatch,
          reconciliationMessage: recon.reconciliationMessage,
          parsedValidExcelRows: excelRows.length,
          excelTotalDataRows: parsed.totalDataRows,
          excelParserRejectedCount: parsed.rejectedRows.length,
          excelNeedsReviewCount: parsed.needsReviewCount,
          summary: recon.summary,
          categoryComparison: recon.categoryComparison,
          differences: recon.differences.slice(0, 5000),
          differencesTruncated: recon.differences.length > 5000,
          totalDifferencesCount: recon.differences.length,
          integrityCheck,
          warnings: parsed.warnings,
        } satisfies ExcelReconciliationPreviewResponse);
      } catch (err) {
        console.error('Admin reconcile preview error:', err);
        res.status(400).json({
          error:
            err instanceof Error
              ? err.message
              : 'Unable to run Excel-to-Database reconciliation preview.',
        });
      }
    }
  );

  // Admin: Apply Confirmed Reconciliation Changes with Mandatory Pre-Change Database Backup
  app.post(
    '/api/admin/claims/reconcile/apply',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({
          error: 'SUPABASE_SERVICE_ROLE_KEY is required to apply data reconciliation.',
        });
        return;
      }

      try {
        const body = req.body as ExcelReconciliationApplyRequest;
        if (body.confirmReconciliation !== true) {
          res.status(400).json({
            error:
              'Explicit administrator confirmation (confirmReconciliation: true) is required before applying reconciliation changes.',
          });
          return;
        }

        const cleanName = String(body.fileName || '').trim();
        const b64 = String(body.fileBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
        if (!cleanName || !b64) {
          res.status(400).json({ error: 'Verified Excel file name and payload are required.' });
          return;
        }
        const buffer = Buffer.from(b64, 'base64');
        if (buffer.length === 0 || buffer.length > 20 * 1024 * 1024) {
          res.status(400).json({ error: 'Excel file size must be between 1 byte and 20 MB.' });
          return;
        }

        const yearFilter: number | 'all' =
          typeof body.scopeYear === 'number' && Number.isInteger(body.scopeYear)
            ? body.scopeYear
            : 'all';
        const monthFilter: number | 'all' =
          typeof body.scopeMonth === 'number' &&
          Number.isInteger(body.scopeMonth) &&
          body.scopeMonth >= 1 &&
          body.scopeMonth <= 12
            ? body.scopeMonth
            : 'all';

        const parsed = parseMedicalClaimsExcel(buffer, cleanName, serviceRoleKey);
        const excelRows: ReconcileCanonicalClaimRecord[] = parsed.allGenuineReconcileRows.map((r) => ({
          claimKey: r.claimKey,
          subBillNo: r.subBillNo,
          cisfNo: r.cisfNo,
          cisfNoNorm: r.cisfNoNorm,
          rank: r.rank,
          personnelName: r.personnelName,
          patientRelation: r.patientRelation,
          amountClaimed: r.amountClaimed,
          amountPassed: r.amountPassed,
          accountHash: r.accountHash,
          accountLast4Hash: r.accountLast4Hash,
          maskedAccount: r.maskedAccount,
          claimRef: r.claimRef,
          claimStatusOverride: r.claimStatusOverride,
          remarks: r.remarks,
          hospitalName: r.hospitalName,
          sourceRow: r.sourceRow,
        }));

        const hardUnparseableRowsCount = Math.max(
          0,
          parsed.totalDataRows - parsed.allGenuineReconcileRows.length
        );
        const unimportedRejectedAmount = parsed.rejectedRows
          .filter(
            (rej) =>
              !parsed.allGenuineReconcileRows.some((g) => g.sourceRow === rej.rowNumber)
          )
          .reduce(
            (sum, rej) =>
              sum +
              (typeof rej.amountClaimed === 'number' && Number.isFinite(rej.amountClaimed)
                ? rej.amountClaimed
                : 0),
            0
          );

        const applyResult = await withClaimWriteLock(async () => {
          const dbLoad = await loadAllCanonicalDbClaimRecords(admin);
          const recon = buildExcelToDbReconciliation({
            excelRows,
            excelDuplicateRowsCount: parsed.duplicateCount,
            excelTotalDataRows: parsed.totalDataRows,
            unimportedExcelRowsCount: hardUnparseableRowsCount,
            unimportedExcelAmount: unimportedRejectedAmount,
            dbRowsRaw: dbLoad.records,
            scopeYear: yearFilter,
            scopeMonth: monthFilter,
            deps: getAnalyticsClassifierDeps(),
          });

          const selectedSet =
            Array.isArray(body.selectedDiffIds) && body.selectedDiffIds.length > 0
              ? new Set(body.selectedDiffIds)
              : null;
          const cats = body.applyCategories || {
            insertMissing: true,
            updateMismatched: true,
            deduplicateDb: true,
            removeExcessDb: true,
          };

          const diffsToApply = recon.differences.filter((d) => {
            if (selectedSet && !selectedSet.has(d.diffId)) return false;
            if (d.proposedAction === 'insert') return cats.insertMissing !== false;
            if (d.proposedAction === 'update') return cats.updateMismatched !== false;
            if (d.proposedAction === 'deduplicate') return cats.deduplicateDb !== false;
            if (d.proposedAction === 'remove_excess') return cats.removeExcessDb !== false;
            return true;
          });

          const nowIso = new Date().toISOString();
          const backupId = `recon_bkp_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

          // Collect FULL JSON backup of ALL affected DB records BEFORE any change
          const affectedRecordsBackup: Array<Record<string, unknown>> = [];
          const backedUpIds = new Set<string>();
          for (const d of diffsToApply) {
            if (d.databaseRecord?.claimKey) {
              const rawRec = dbLoad.rawRowsByKey.get(d.databaseRecord.claimKey);
              if (rawRec) {
                const uidKey = String(rawRec.id || rawRec.claim_key || '');
                if (!backedUpIds.has(uidKey)) {
                  backedUpIds.add(uidKey);
                  affectedRecordsBackup.push({ ...rawRec });
                }
              }
            }
          }

          await saveReconciliationBackupSnapshot(admin, req.sbAuth!.uid, {
            backupId,
            createdBy: req.sbAuth!.profile.username,
            createdAt: nowIso,
            fileName: cleanName,
            scope: { year: yearFilter, month: monthFilter },
            affectedRecordsCount: affectedRecordsBackup.length,
            records: affectedRecordsBackup,
          });

          const batchIdForNew = `recon_batch_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
          const matchedPairByTargetKey = new Map<string, ReconcileCanonicalClaimRecord>();
          for (const pair of recon.matchedPairs) {
            matchedPairByTargetKey.set(pair.dbRow.claimKey, pair.excelRow);
          }
          const missingByKey = new Map<string, ReconcileCanonicalClaimRecord>();
          for (const ex of excelRows) {
            missingByKey.set(ex.claimKey, ex);
          }
          const dupByClaimKeyAndId = new Map<string, ReconcileCanonicalClaimRecord>();
          for (const dup of recon.duplicateDbRows) {
            dupByClaimKeyAndId.set(`${dup.claimKey}::${dup.id || ''}`, dup);
          }

          let insertedCount = 0;
          let updatedCount = 0;
          let deduplicatedCount = 0;
          let removedExcessCount = 0;

          if (dbLoad.mode === 'primary') {
            // 1. Delete exact duplicate IDs (never deleting all records)
            const dupIds: string[] = [];
            for (const d of diffsToApply) {
              if (d.proposedAction === 'deduplicate') {
                for (const [, dupRec] of dupByClaimKeyAndId.entries()) {
                  if (dupRec.claimKey === d.targetClaimKey && dupRec.id) {
                    dupIds.push(dupRec.id);
                  }
                }
              }
            }
            for (let i = 0; i < dupIds.length; i += 200) {
              const slice = dupIds.slice(i, i + 200);
              const { error: delErr } = await admin
                .from('medical_claims')
                .delete()
                .in('id', slice);
              if (delErr) throw delErr;
              deduplicatedCount += slice.length;
            }

            // 2. Delete specifically confirmed excess DB records
            const excessKeys = diffsToApply
              .filter((d) => d.proposedAction === 'remove_excess')
              .map((d) => d.targetClaimKey)
              .filter(Boolean);
            for (let i = 0; i < excessKeys.length; i += 200) {
              const slice = excessKeys.slice(i, i + 200);
              const { error: excDelErr } = await admin
                .from('medical_claims')
                .delete()
                .in('claim_key', slice);
              if (excDelErr) throw excDelErr;
              removedExcessCount += slice.length;
            }

            // 3. Upsert missing & updated records cleanly
            const upsertPayloads: Array<Record<string, unknown>> = [];
            for (const d of diffsToApply) {
              if (d.proposedAction === 'insert') {
                const ex = missingByKey.get(d.targetClaimKey);
                if (!ex) continue;
                upsertPayloads.push({
                  claim_key: ex.claimKey,
                  batch_id: batchIdForNew,
                  sub_bill_no: ex.subBillNo,
                  cisf_no: ex.cisfNo,
                  cisf_no_norm: ex.cisfNoNorm,
                  rank: ex.rank,
                  personnel_name: ex.personnelName,
                  patient_relation: ex.patientRelation,
                  amount_claimed: ex.amountClaimed,
                  amount_passed: ex.amountPassed,
                  account_hash: ex.accountHash,
                  account_last4_hash: ex.accountLast4Hash,
                  masked_account: ex.maskedAccount,
                  claim_ref: ex.claimRef,
                  claim_status_override: ex.claimStatusOverride,
                  remarks: ex.remarks,
                  hospital_name: ex.hospitalName,
                  source_row: ex.sourceRow,
                  owner_scope: 'admin',
                  uploaded_by_user_id: req.sbAuth!.uid,
                  updated_at: nowIso,
                });
                insertedCount += 1;
              } else if (d.proposedAction === 'update') {
                const ex = matchedPairByTargetKey.get(d.targetClaimKey);
                if (!ex) continue;
                upsertPayloads.push({
                  claim_key: d.targetClaimKey,
                  sub_bill_no: ex.subBillNo,
                  cisf_no: ex.cisfNo,
                  cisf_no_norm: ex.cisfNoNorm,
                  rank: ex.rank,
                  personnel_name: ex.personnelName,
                  patient_relation: ex.patientRelation,
                  amount_claimed: ex.amountClaimed,
                  amount_passed: ex.amountPassed,
                  account_hash: ex.accountHash,
                  account_last4_hash: ex.accountLast4Hash,
                  masked_account: ex.maskedAccount,
                  claim_ref: ex.claimRef,
                  claim_status_override: ex.claimStatusOverride,
                  remarks: ex.remarks,
                  hospital_name: ex.hospitalName,
                  source_row: ex.sourceRow,
                  updated_at: nowIso,
                });
                updatedCount += 1;
              }
            }

            for (let i = 0; i < upsertPayloads.length; i += 200) {
              const slice = upsertPayloads.slice(i, i + 200);
              const { error: upErr } = await admin
                .from('medical_claims')
                .upsert(slice, { onConflict: 'claim_key' });
              if (upErr) throw upErr;
            }
          } else {
            // Fallback user_work bucket mutation
            const excessSet = new Set(
              diffsToApply
                .filter((d) => d.proposedAction === 'remove_excess')
                .map((d) => d.targetClaimKey)
            );
            const dedupSet = new Set(
              diffsToApply
                .filter((d) => d.proposedAction === 'deduplicate')
                .map((d) => d.targetClaimKey)
            );
            const nextByCisf = new Map<string, Array<Record<string, unknown>>>();
            const seenFallbackDedup = new Set<string>();

            for (const rec of dbLoad.records) {
              const rawRec = dbLoad.rawRowsByKey.get(rec.claimKey) || {};
              if (excessSet.has(rec.claimKey)) {
                removedExcessCount += 1;
                continue;
              }
              if (dedupSet.has(rec.claimKey)) {
                if (seenFallbackDedup.has(rec.claimKey)) {
                  deduplicatedCount += 1;
                  continue;
                }
                seenFallbackDedup.add(rec.claimKey);
              }
              const updEx = diffsToApply.some(
                (d) => d.proposedAction === 'update' && d.targetClaimKey === rec.claimKey
              )
                ? matchedPairByTargetKey.get(rec.claimKey)
                : null;
              const nextRec = updEx
                ? {
                    ...rawRec,
                    sub_bill_no: updEx.subBillNo,
                    cisf_no: updEx.cisfNo,
                    cisf_no_norm: updEx.cisfNoNorm,
                    rank: updEx.rank,
                    personnel_name: updEx.personnelName,
                    patient_relation: updEx.patientRelation,
                    amount_claimed: updEx.amountClaimed,
                    amount_passed: updEx.amountPassed,
                    account_hash: updEx.accountHash,
                    account_last4_hash: updEx.accountLast4Hash,
                    masked_account: updEx.maskedAccount,
                    claim_ref: updEx.claimRef,
                    claim_status_override: updEx.claimStatusOverride,
                    remarks: updEx.remarks,
                    hospital_name: updEx.hospitalName,
                    source_row: updEx.sourceRow,
                    updated_at: nowIso,
                  }
                : rawRec;
              if (updEx) updatedCount += 1;
              const arr = nextByCisf.get(rec.cisfNoNorm) || [];
              arr.push(nextRec);
              nextByCisf.set(rec.cisfNoNorm, arr);
            }

            for (const d of diffsToApply) {
              if (d.proposedAction !== 'insert') continue;
              const ex = missingByKey.get(d.targetClaimKey);
              if (!ex) continue;
              const arr = nextByCisf.get(ex.cisfNoNorm) || [];
              arr.push({
                id: deterministicFallbackUuid(ex.claimKey),
                claim_key: ex.claimKey,
                batch_id: batchIdForNew,
                sub_bill_no: ex.subBillNo,
                cisf_no: ex.cisfNo,
                cisf_no_norm: ex.cisfNoNorm,
                rank: ex.rank,
                personnel_name: ex.personnelName,
                patient_relation: ex.patientRelation,
                amount_claimed: ex.amountClaimed,
                amount_passed: ex.amountPassed,
                account_hash: ex.accountHash,
                account_last4_hash: ex.accountLast4Hash,
                masked_account: ex.maskedAccount,
                claim_ref: ex.claimRef,
                claim_status_override: ex.claimStatusOverride,
                remarks: ex.remarks,
                hospital_name: ex.hospitalName,
                source_row: ex.sourceRow,
                owner_scope: 'admin',
                created_at: nowIso,
                updated_at: nowIso,
              });
              nextByCisf.set(ex.cisfNoNorm, arr);
              insertedCount += 1;
            }

            for (const [cisfNorm, claims] of nextByCisf.entries()) {
              await admin.from('user_work').upsert(
                {
                  id: `${WORK_CLAIM_PREFIX}${cisfNorm}`,
                  user_id: req.sbAuth!.uid,
                  title: '__CLAIM_PORTAL_CLAIMS__',
                  content: { cisfNoNorm: cisfNorm, ownerScope: 'admin', claims },
                },
                { onConflict: 'id' }
              );
            }
          }

          // Re-verify live DB against verified Excel immediately after reconciliation
          const dbAfter = await loadAllCanonicalDbClaimRecords(admin);
          const reconAfter = buildExcelToDbReconciliation({
            excelRows,
            excelDuplicateRowsCount: parsed.duplicateCount,
            excelTotalDataRows: parsed.totalDataRows,
            unimportedExcelRowsCount: hardUnparseableRowsCount,
            unimportedExcelAmount: unimportedRejectedAmount,
            dbRowsRaw: dbAfter.records,
            scopeYear: yearFilter,
            scopeMonth: monthFilter,
            deps: getAnalyticsClassifierDeps(),
          });

          const appliedCount =
            insertedCount + updatedCount + deduplicatedCount + removedExcessCount;
          const nextState: AdminReconciliationStateSnapshot = {
            status: reconAfter.isExactMatch ? 'matched' : 'reconciliation_required',
            requiresReconciliation: !reconAfter.isExactMatch,
            reconciliationMessage: reconAfter.reconciliationMessage,
            fileName: cleanName,
            scopeYear: yearFilter,
            scopeMonth: monthFilter,
            lastReconciledAt: reconAfter.isExactMatch ? nowIso : null,
            lastReconciledBy: reconAfter.isExactMatch ? req.sbAuth!.profile.username : null,
            lastCheckedAt: nowIso,
            excelClaimCount: reconAfter.summary.excelClaimCount,
            dbClaimCount: reconAfter.summary.dbClaimCount,
            excelGrossAmount: reconAfter.summary.excelGrossAmount,
            dbGrossAmount: reconAfter.summary.dbGrossAmount,
            duplicateCount: reconAfter.summary.duplicateRecordsCount,
            missingCount: reconAfter.summary.missingInDbCount,
            excessCount: reconAfter.summary.excessInDbCount,
            statusMismatchCount: reconAfter.summary.statusMismatchCount,
            amountMismatchCount: reconAfter.summary.amountMismatchCount,
            lastBackupId: backupId,
          };
          await saveReconciliationStateSnapshot(admin, req.sbAuth!.uid, nextState);

          await admin.from('audit_logs').insert({
            user_id: req.sbAuth!.uid,
            username: req.sbAuth!.profile.username,
            action: 'CLAIM_DATA_RECONCILED',
            details: `Admin reconciled Claim Register with ${cleanName} (backup=${backupId}): inserted=${insertedCount}, updated=${updatedCount}, deduplicated=${deduplicatedCount}, excessRemoved=${removedExcessCount}, matchedAfter=${reconAfter.isExactMatch}`,
            device: 'Web Browser',
          });

          const analyticsAfter = computeClaimRegisterAnalytics(
            dbAfter.records.map((r) => ({
              claimKey: r.claimKey,
              cisfNoNorm: r.cisfNoNorm,
              subBillNo: r.subBillNo,
              amountClaimed: r.amountClaimed,
              amountPassed: r.amountPassed,
              claimStatusOverride: r.claimStatusOverride,
              remarks: r.remarks,
              createdAt: r.createdAt,
              updatedAt: r.updatedAt,
            })),
            { year: yearFilter, month: monthFilter },
            dbAfter.latestHistoryTs || nowIso,
            nextState
          );
          const liveStatsAfter = await fetchLiveClaimPortalStats(admin);

          return {
            ok: true,
            backupId,
            backupRecordCount: affectedRecordsBackup.length,
            appliedCount,
            insertedCount,
            updatedCount,
            deduplicatedCount,
            removedExcessCount,
            message: reconAfter.isExactMatch
              ? 'Data Reconciled Successfully — Excel and Portal Records Matched.'
              : 'Selected corrections applied with backup preserved. Remaining differences still require review.',
            isExactMatchAfter: reconAfter.isExactMatch,
            summaryAfter: reconAfter.summary,
            categoryComparisonAfter: reconAfter.categoryComparison,
            integrityCheckAfter: {
              allPassed:
                Boolean(analyticsAfter.reconciliation?.isComplete) && reconAfter.isExactMatch,
              requiresReconciliation: !reconAfter.isExactMatch,
              reconciliationMessage: reconAfter.reconciliationMessage,
              duplicateKeyCount: reconAfter.summary.duplicateRecordsCount,
              potentialDuplicateCount:
                analyticsAfter.reconciliation?.potentialDuplicatesDetected || 0,
              checks: analyticsAfter.reconciliation?.integrityChecks || [],
              checkedAt: nowIso,
            },
            liveStatsAfter,
            lastState: nextState,
          } satisfies ExcelReconciliationApplyResponse;
        });

        res.json(applyResult);
      } catch (err) {
        console.error('Admin reconcile apply error:', err);
        res.status(500).json({
          error:
            err instanceof Error
              ? err.message
              : 'Failed to apply reconciliation corrections. Existing records remain unchanged.',
        });
      }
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

  // Admin: delete/manage any upload batch & its imported claim records atomically + orphan cleanup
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
        const result = await withClaimWriteLock(() => deleteClaimUploadBatch(admin, batchId));

        await admin.from('audit_logs').insert({
          user_id: req.sbAuth!.uid,
          username: req.sbAuth!.profile.username,
          action: 'CLAIM_BATCH_DELETED',
          details: `Admin deleted claim upload batch ${batchId} (deletedClaims=${result.deletedClaimsCount}, restoredClaims=${result.restoredClaimsCount}, orphanCleaned=${result.orphanClaimsCleaned}, remainingHistory=${result.remainingHistoryCount})`,
          device: 'Web Browser',
        });

        res.json({ ok: true, ...result });
      } catch (err) {
        console.error('Delete claim batch error:', err);
        res.status(500).json({
          error: 'Unable to delete claim upload batch cleanly. Existing database state was not marked deleted.',
        });
      }
    }
  );

  // ---------- AUTHENTICATED USER & SHARED CLAIM REGISTER ENDPOINTS ----------
  const rejectWriterFromClaimRegister = (req: ClaimPortalAuthedRequest, res: Response, next: NextFunction) => {
    if (req.sbAuth?.profile.role === 'writer') {
      res.status(403).json({ error: 'Access denied. Writers cannot access Claim Register Upload.' });
      return;
    }
    next();
  };

  app.post(
    '/api/claims/register/preview',
    setNoStore,
    requireSupabaseAuth,
    rejectWriterFromClaimRegister,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      await handlePreviewRequest(req, res, req.sbAuth!.profile.role !== 'admin');
    }
  );

  app.post(
    '/api/claims/register/import',
    setNoStore,
    requireSupabaseAuth,
    rejectWriterFromClaimRegister,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      await handleImportRequest(req, res, req.sbAuth!.profile.role !== 'admin');
    }
  );

  app.post(
    '/api/claims/register/approve-exceptions',
    setNoStore,
    requireSupabaseAuth,
    rejectWriterFromClaimRegister,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      await handleApproveExceptionsRequest(req, res, req.sbAuth!.profile.role !== 'admin');
    }
  );

  app.post(
    '/api/claims/register/recover-rows',
    setNoStore,
    requireSupabaseAuth,
    rejectWriterFromClaimRegister,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      await handleRecoverRowsRequest(req, res, req.sbAuth!.profile.role !== 'admin');
    }
  );

  app.get(
    '/api/claims/register/history',
    setNoStore,
    requireSupabaseAuth,
    rejectWriterFromClaimRegister,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      await handleHistoryRequest(req, res, req.sbAuth!.profile.role !== 'admin');
    }
  );

  // Helper: fetch claims for a normalized CISF No. from primary medical_claims table + fallback store
  // Note: Do NOT run full-table deduplication inside public lookup paths so verification stays fast and resilient.
  async function loadClaimsForCisf(
    admin: SupabaseClient,
    normCisf: string
  ): Promise<Array<Record<string, unknown>>> {
    const cisfVariants = buildCisfLookupVariants(normCisf);
    if (cisfVariants.length === 0) return [];

    const [primaryRes, fallbackRows] = await Promise.all([
      admin
        .from('medical_claims')
        .select('*')
        .in('cisf_no_norm', cisfVariants)
        .order('source_row', { ascending: true })
        .order('created_at', { ascending: true }),
      fallbackQueryClaimsByCisf(admin, normCisf).catch(() => [] as Array<Record<string, unknown>>),
    ]);

    if (!primaryRes.error) {
      let list = (primaryRes.data || []) as Array<Record<string, unknown>>;
      // Secondary fallback against cisf_no if any legacy row was inserted without cisf_no_norm
      if (list.length === 0) {
        const { data: rawCisfRows, error: rawCisfErr } = await admin
          .from('medical_claims')
          .select('*')
          .in('cisf_no', cisfVariants);
        if (!rawCisfErr && Array.isArray(rawCisfRows) && rawCisfRows.length > 0) {
          list = (rawCisfRows as Array<Record<string, unknown>>).sort(
            (a, b) => (Number(a.source_row) || 0) - (Number(b.source_row) || 0)
          );
        }
      }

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
      .in('cisf_no_norm', cisfVariants);

    if (!retryErr) {
      const sorted = ((retryRows || []) as Array<Record<string, unknown>>).sort(
        (a, b) => (Number(a.source_row) || 0) - (Number(b.source_row) || 0)
      );
      return sorted.length > 0 ? sorted : fallbackRows;
    }

    throw primaryRes.error;
  }

  // ---------- ADMIN PUBLIC CLAIM SECURITY SETTINGS ----------
  app.get(
    '/api/admin/claims/security-settings',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (_req: ClaimPortalAuthedRequest, res: Response) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Security settings service is unavailable.' });
        return;
      }
      try {
        const settings = await loadPublicClaimSecuritySettings(admin);
        res.json({ ok: true, settings });
      } catch (err) {
        console.error('Load claim security settings error:', err);
        res.status(500).json({ error: 'Failed to load public claim security settings.' });
      }
    }
  );

  app.put(
    '/api/admin/claims/security-settings',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Security settings service is unavailable.' });
        return;
      }

      const body = req.body as Partial<PublicClaimSecuritySettings> | undefined;
      if (!body || typeof body !== 'object') {
        res.status(400).json({ error: 'Invalid security settings payload.' });
        return;
      }

      const enabled = Boolean(body.enabled);
      const rawMax = Number(body.maxAttempts);
      const rawDuration = Number(body.lockoutDuration);
      const lockoutUnit: ClaimLockoutUnit =
        String(body.lockoutUnit || '').toLowerCase() === 'hours' ? 'hours' : 'minutes';

      if (!Number.isInteger(rawMax) || rawMax < 1 || rawMax > 100) {
        res.status(400).json({
          error: 'Maximum Failed Attempts must be a whole number between 1 and 100.',
        });
        return;
      }
      const maxDurationAllowed = lockoutUnit === 'hours' ? 168 : 1440;
      if (!Number.isInteger(rawDuration) || rawDuration < 1 || rawDuration > maxDurationAllowed) {
        res.status(400).json({
          error:
            lockoutUnit === 'hours'
              ? 'Lockout Duration must be a whole number between 1 and 168 hours.'
              : 'Lockout Duration must be a whole number between 1 and 1440 minutes.',
        });
        return;
      }

      try {
        const saved = await savePublicClaimSecuritySettings(
          admin,
          req.sbAuth!.uid,
          req.sbAuth!.profile.username,
          {
            enabled,
            maxAttempts: rawMax,
            lockoutDuration: rawDuration,
            lockoutUnit,
          }
        );
        res.json({ ok: true, settings: saved });
      } catch (err) {
        console.error('Save claim security settings error:', err);
        res.status(500).json({ error: 'Failed to save public claim security settings.' });
      }
    }
  );

  function buildCandidateLast4Hashes(
    normCisf: string,
    extraCisfRows: Array<Record<string, unknown>>,
    inputLast4: string,
    serviceRoleKey?: string
  ): string[] {
    const candidateSecrets = getCandidateClaimHashSecrets(serviceRoleKey);
    const candidateCisfs = Array.from(
      new Set(
        [
          normCisf,
          ...extraCisfRows.map((r) =>
            normalizeCisfNo(String(r.cisf_no_norm || r.cisf_no || ''))
          ),
        ].filter(Boolean)
      )
    );
    const candidateHashes: string[] = [];
    for (const cisfCandidate of candidateCisfs) {
      for (const secretCandidate of candidateSecrets) {
        candidateHashes.push(
          hashAccountLast4WithSecret(cisfCandidate, inputLast4, secretCandidate)
        );
      }
    }
    return candidateHashes;
  }

  function evaluateDirectRowLast4Match(
    row: Record<string, unknown>,
    inputLast4: string,
    candidateLast4Hashes: string[]
  ): 'matched' | 'mismatch' | 'unknown' {
    const storedLast4Hash = String(row.account_last4_hash || '').trim();
    if (storedLast4Hash) {
      const matched = candidateLast4Hashes.some((cand) =>
        constantTimeHexEqual(storedLast4Hash, cand)
      );
      return matched ? 'matched' : 'mismatch';
    }
    const maskedLast4 = extractLast4FromMaskedAccount(row.masked_account);
    if (/^\d{4}$/.test(maskedLast4)) {
      return constantTimeHexEqual(maskedLast4, inputLast4) ? 'matched' : 'mismatch';
    }
    return 'unknown';
  }

  async function findMatchedClaimRowsForCredentials(
    admin: SupabaseClient,
    normCisf: string,
    inputLast4: string,
    serviceRoleKey?: string
  ): Promise<{
    scopedRows: Array<Record<string, unknown>>;
    matchedRows: Array<Record<string, unknown>>;
    activeMatchHash: string;
    activeLast4Hash: string;
  }> {
    if (!/^\d{4}$/.test(inputLast4)) {
      return { scopedRows: [], matchedRows: [], activeMatchHash: '', activeLast4Hash: '' };
    }

    const rows = await loadClaimsForCisf(admin, normCisf);
    const scopedRows = rows.filter((r) =>
      doesRowCisfMatchInput(r.cisf_no_norm || r.cisf_no, normCisf)
    );

    const primaryLast4Hash = hashAccountLast4(normCisf, inputLast4, serviceRoleKey);
    if (scopedRows.length === 0) {
      return {
        scopedRows,
        matchedRows: [],
        activeMatchHash: '',
        activeLast4Hash: primaryLast4Hash,
      };
    }

    const candidateLast4Hashes = buildCandidateLast4Hashes(
      normCisf,
      scopedRows,
      inputLast4,
      serviceRoleKey
    );

    const directMatched: Array<Record<string, unknown>> = [];
    const legacyUnknownRows: Array<Record<string, unknown>> = [];

    for (const row of scopedRows) {
      const directStatus = evaluateDirectRowLast4Match(row, inputLast4, candidateLast4Hashes);
      if (directStatus === 'matched') {
        directMatched.push(row);
      } else if (directStatus === 'unknown') {
        legacyUnknownRows.push(row);
      }
    }

    // For legacy pre-migration medical_claims rows lacking account_last4_hash and masked_account,
    // cross-reference verified Nominal Roll last-4 details for the same CISF No.
    const legacyMatched: Array<Record<string, unknown>> = [];
    if (legacyUnknownRows.length > 0) {
      const nominalRows = await loadNominalRollRowsForCisf(admin, normCisf);
      const nominalWithLast4 = nominalRows.filter((nr) => {
        const hasLast4 =
          String(nr.account_last4_hash || '').trim() !== '' ||
          /^\d{4}$/.test(extractLast4FromMaskedAccount(nr.masked_account));
        return hasLast4;
      });

      if (nominalWithLast4.length > 0) {
        const nomCandidateHashes = buildCandidateLast4Hashes(
          normCisf,
          nominalWithLast4,
          inputLast4,
          serviceRoleKey
        );
        for (const row of legacyUnknownRows) {
          const rowAcctHash = String(row.account_hash || '').trim();
          const linkedNominal = rowAcctHash
            ? nominalWithLast4.find((nr) =>
                constantTimeHexEqual(String(nr.account_hash || ''), rowAcctHash)
              )
            : undefined;
          if (linkedNominal) {
            if (
              evaluateDirectRowLast4Match(linkedNominal, inputLast4, nomCandidateHashes) ===
              'matched'
            ) {
              legacyMatched.push(row);
            }
          } else {
            const anyNominalMatch = nominalWithLast4.some(
              (nr) =>
                evaluateDirectRowLast4Match(nr, inputLast4, nomCandidateHashes) === 'matched'
            );
            if (anyNominalMatch) {
              legacyMatched.push(row);
            }
          }
        }
      }
    }

    const matchedRows = [...directMatched, ...legacyMatched];
    const activeMatchHash =
      String(matchedRows[0]?.account_hash || '').trim() || primaryLast4Hash;

    return {
      scopedRows,
      matchedRows,
      activeMatchHash,
      activeLast4Hash: primaryLast4Hash,
    };
  }

  // ---------- ADMIN: LIST BLOCKED VERIFICATION ACCOUNTS & UNLOCK AUDIT TRAIL ----------
  app.get(
    '/api/admin/claims/lockouts',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (_req: ClaimPortalAuthedRequest, res: Response) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Unlock management service is unavailable.' });
        return;
      }

      try {
        const settings = await loadPublicClaimSecuritySettings(admin);
        const now = Date.now();
        const { data: lockRows, error: lockErr } = await admin
          .from('user_work')
          .select('id, content, updated_at')
          .ilike('id', `${WORK_LOCKOUT_PREFIX}%`);
        if (lockErr) throw lockErr;

        const expiredIds: string[] = [];
        const entries: BlockedClaimVerificationEntry[] = [];

        for (const row of (lockRows || []) as Array<{
          id: string;
          content?: Record<string, unknown>;
          updated_at?: string;
        }>) {
          // Lockouts are strictly per-CISF Number; clean up any legacy ip:: tracker rows
          if (!row.id.startsWith(`${WORK_LOCKOUT_PREFIX}cisf::`)) {
            expiredIds.push(row.id);
            continue;
          }
          const state = evaluateLockoutContentState(row.content, settings, now);
          if (state.expired) {
            expiredIds.push(row.id);
            continue;
          }
          if (!state.active) continue;

          const c = row.content || {};
          entries.push({
            lockId: row.id,
            kind: 'cisf',
            ...(typeof c.cisfNo === 'string' && c.cisfNo ? { cisfNo: c.cisfNo } : {}),
            failCount: state.failCount,
            maxAttempts: settings.maxAttempts,
            lastFailedAt: state.lastFailedIso || String(row.updated_at || ''),
            lockedUntil: state.lockedUntilIso,
            remainingSeconds: state.remainingSeconds,
          });
        }

        if (expiredIds.length > 0) {
          await admin.from('user_work').delete().in('id', expiredIds);
        }

        entries.sort((a, b) => {
          if (a.kind !== b.kind) return a.kind === 'cisf' ? -1 : 1;
          return b.remainingSeconds - a.remainingSeconds;
        });

        let unlockLogs: ClaimUnlockAuditEntry[] = [];
        try {
          const { data: logRows } = await admin
            .from('audit_logs')
            .select('id, username, action, details, created_at')
            .in('action', [
              'CLAIM_VERIFICATION_ADMIN_UNLOCK',
              'CLAIM_VERIFICATION_USER_UNLOCK',
            ])
            .order('created_at', { ascending: false })
            .limit(3);
          unlockLogs = ((logRows || []) as Array<Record<string, unknown>>)
            .map(formatClaimUnlockAuditEntry)
            .slice(0, 3);
        } catch {
          unlockLogs = [];
        }

        res.json({ ok: true, entries, unlockLogs });
      } catch (err) {
        console.error('List claim lockouts error:', err);
        res.status(500).json({ error: 'Failed to load blocked verification accounts.' });
      }
    }
  );

  async function executeAdminClaimUnlock(
    admin: SupabaseClient,
    auth: SupabaseAuthContext,
    body: { lockId?: string; cisfNo?: string },
    serviceRoleKey: string
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    if (auth.profile.role !== 'admin') {
      return {
        status: 403,
        body: { error: 'Only Administrators can unlock blocked verification accounts.' },
      };
    }

    const rawLockId = typeof body?.lockId === 'string' ? body.lockId.trim() : '';
    const rawCisf =
      typeof body?.cisfNo === 'string'
        ? body.cisfNo.replace(/[\u200B-\u200D\uFEFF]/g, '').trim()
        : '';

    if (!rawLockId && !rawCisf) {
      return {
        status: 400,
        body: { error: 'Specify a blocked account or 9-digit CISF Number to unlock.' },
      };
    }

    if (rawCisf && !/^\d{9}$/.test(rawCisf)) {
      return {
        status: 400,
        body: { error: 'CISF Number must contain exactly 9 digits.' },
      };
    }

    if (rawLockId && (!rawLockId.startsWith(WORK_LOCKOUT_PREFIX) || rawLockId.length > 160)) {
      return {
        status: 400,
        body: { error: 'Invalid blocked verification lock identifier.' },
      };
    }

    let primaryKey = rawLockId;
    let resolvedCisf = '';
    let targetDescription = '';

    if (rawCisf) {
      const normCisf = normalizeCisfNo(rawCisf);
      primaryKey = hashClaimTrackerKey('cisf', normCisf, serviceRoleKey);
      resolvedCisf = normCisf;
      targetDescription = `CISF ${maskCisfForAudit(normCisf)}`;
    } else {
      const { data: targetRow } = await admin
        .from('user_work')
        .select('id, content')
        .eq('id', primaryKey)
        .maybeSingle();
      const c = (targetRow?.content || {}) as Record<string, unknown>;
      const rowCisf =
        typeof c.cisfNo === 'string' && /^\d{9}$/.test(c.cisfNo)
          ? normalizeCisfNo(c.cisfNo)
          : '';
      if (rowCisf) {
        resolvedCisf = rowCisf;
        targetDescription = `CISF ${maskCisfForAudit(rowCisf)}`;
      } else if (typeof c.ipLabel === 'string' && c.ipLabel) {
        targetDescription = 'Session IP';
      } else {
        targetDescription = 'Blocked verification entry';
      }
    }

    const unlockedCount = await withTrackerKeysLock([primaryKey], () =>
      unlinkAndClearPeerLockKeys(admin, primaryKey, [])
    );

    const maskedCisfNo = resolvedCisf ? maskCisfForAudit(resolvedCisf) : 'Session IP';

    await admin.from('audit_logs').insert({
      user_id: auth.uid,
      username: auth.profile.username,
      action: 'CLAIM_VERIFICATION_ADMIN_UNLOCK',
      details: `Admin ${auth.profile.username} unlocked verification access for ${targetDescription} (${unlockedCount} record${unlockedCount === 1 ? '' : 's'} cleared)`,
      device: 'Web Browser',
    });

    return {
      status: 200,
      body: {
        ok: true,
        unlockedCount,
        maskedCisfNo,
        message:
          unlockedCount > 0
            ? `Verification access unlocked for ${targetDescription}.`
            : `No active verification block found for ${targetDescription}; any pending lock entries were cleared.`,
      },
    };
  }

  // ---------- ADMIN: UNLOCK ANY BLOCKED VERIFICATION ACCOUNT ----------
  app.post(
    '/api/admin/claims/unlock',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Unlock management service is unavailable.' });
        return;
      }

      try {
        const result = await executeAdminClaimUnlock(
          admin,
          req.sbAuth!,
          (req.body || {}) as { lockId?: string; cisfNo?: string },
          serviceRoleKey
        );
        res.status(result.status).json(result.body);
      } catch (err) {
        console.error('Admin unlock claim verification error:', err);
        res.status(500).json({ error: 'Failed to unlock verification access.' });
      }
    }
  );

  // ---------- PUBLIC LOCKOUT STATUS CHECK (PER-CISF ONLY, NO IP/GLOBAL LOCKOUT) ----------
  app.get('/api/claims/verify-status', setNoStore, async (req: Request, res: Response) => {
    const rawCisfInput = String(req.query?.cisfNo ?? '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .trim();
    if (!/^\d{9}$/.test(rawCisfInput)) {
      res.json({ ok: true, locked: false });
      return;
    }

    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.json({ ok: true, locked: false });
      return;
    }

    try {
      const settings = await loadPublicClaimSecuritySettings(admin);
      if (!settings.enabled) {
        res.json({ ok: true, locked: false });
        return;
      }
      const normCisf = normalizeCisfNo(rawCisfInput);
      const cisfKey = hashClaimTrackerKey('cisf', normCisf, serviceRoleKey);
      const precheck = await withTrackerKeysLock([cisfKey], () =>
        checkAndEnforceClaimLockout(admin, cisfKey, null, settings)
      );
      if (!precheck.allowed) {
        res.json({
          ok: true,
          locked: true,
          cisfNo: normCisf,
          retryAfterSeconds: precheck.retryAfterSeconds,
          error: buildClaimLockoutMessage(precheck.retryAfterSeconds),
        });
        return;
      }
      res.json({ ok: true, locked: false });
    } catch {
      res.json({ ok: true, locked: false });
    }
  });

  async function loadNominalRollRowsForCisf(
    admin: SupabaseClient,
    normCisf: string
  ): Promise<Array<Record<string, unknown>>> {
    const cisfVariants = buildCisfLookupVariants(normCisf);
    if (cisfVariants.length === 0) return [];

    let nominalRows: Array<Record<string, unknown>> = [];
    let { data, error } = await admin
      .from('nominal_roll')
      .select('cisf_no, rank, full_name, account_hash, account_last4_hash, masked_account')
      .in('cisf_no', cisfVariants);

    if (error && isMissingClaimColumnOrTableError(error) && !isMissingClaimTableError(error)) {
      const retryRes = await admin
        .from('nominal_roll')
        .select('cisf_no, rank, full_name, account_hash, masked_account')
        .in('cisf_no', cisfVariants);
      data = retryRes.data as typeof data;
      error = retryRes.error;
    }

    if (!error) {
      nominalRows = (data || []) as Array<Record<string, unknown>>;
    } else if (isMissingClaimColumnOrTableError(error) || isMissingClaimTableError(error)) {
      const { data: workRows } = await admin
        .from('user_work')
        .select('id, content')
        .in(
          'id',
          cisfVariants.map((v) => `__nominal_roll__::${v}`)
        );
      for (const w of (workRows || []) as Array<{ content?: Record<string, unknown> }>) {
        if (w.content && typeof w.content === 'object') {
          nominalRows.push({
            cisf_no: w.content.cisfNo,
            rank: w.content.rank,
            full_name: w.content.fullName,
            account_hash: w.content.accountHash || '',
            account_last4_hash: w.content.accountLast4Hash || '',
            masked_account: w.content.maskedAccount || '',
          });
        }
      }
    } else {
      throw error;
    }

    return nominalRows.filter((r) => doesRowCisfMatchInput(r.cisf_no, normCisf));
  }

  // Helper: fetch and match personnel credentials against Nominal Roll account last 4 digits (service_role only)
  async function findMatchedNominalRollForCredentials(
    admin: SupabaseClient,
    normCisf: string,
    inputLast4: string,
    serviceRoleKey?: string
  ): Promise<{
    matched: boolean;
    personnel: ClaimPersonnelInfo | null;
    activeMatchHash: string;
    activeLast4Hash: string;
  }> {
    if (!/^\d{4}$/.test(inputLast4)) {
      return { matched: false, personnel: null, activeMatchHash: '', activeLast4Hash: '' };
    }

    const scopedNominal = (await loadNominalRollRowsForCisf(admin, normCisf)).filter(
      (r) =>
        String(r.account_hash || '').trim() !== '' ||
        String(r.account_last4_hash || '').trim() !== '' ||
        /^\d{4}$/.test(extractLast4FromMaskedAccount(r.masked_account))
    );
    if (scopedNominal.length === 0) {
      return { matched: false, personnel: null, activeMatchHash: '', activeLast4Hash: '' };
    }

    const primaryLast4Hash = hashAccountLast4(normCisf, inputLast4, serviceRoleKey);
    const candidateLast4Hashes = buildCandidateLast4Hashes(
      normCisf,
      scopedNominal,
      inputLast4,
      serviceRoleKey
    );

    const matchedRow = scopedNominal.find(
      (row) => evaluateDirectRowLast4Match(row, inputLast4, candidateLast4Hashes) === 'matched'
    );
    if (matchedRow) {
      return {
        matched: true,
        personnel: {
          cisfNo: String(matchedRow.cisf_no || normCisf),
          rank: String(matchedRow.rank || '-'),
          name: String(matchedRow.full_name || ''),
        },
        activeMatchHash: String(matchedRow.account_hash || primaryLast4Hash),
        activeLast4Hash: String(matchedRow.account_last4_hash || primaryLast4Hash),
      };
    }

    return { matched: false, personnel: null, activeMatchHash: '', activeLast4Hash: '' };
  }

  function doesSessionLast4MatchRow(
    row: Record<string, unknown>,
    verifiedSub: string,
    verifiedAh: string,
    verifiedL4: string | undefined,
    serviceRoleKey?: string
  ): boolean {
    if (verifiedAh && String(row.account_hash || '').trim() !== '') {
      if (constantTimeHexEqual(String(row.account_hash || ''), verifiedAh)) {
        return true;
      }
    }
    if (!verifiedL4) return false;

    const storedLast4Hash = String(row.account_last4_hash || '').trim();
    if (storedLast4Hash) {
      return constantTimeHexEqual(storedLast4Hash, verifiedL4);
    }

    const maskedLast4 = extractLast4FromMaskedAccount(row.masked_account);
    if (/^\d{4}$/.test(maskedLast4)) {
      const candidateHashes = buildCandidateLast4Hashes(
        verifiedSub,
        [row],
        maskedLast4,
        serviceRoleKey
      );
      return candidateHashes.some((cand) => constantTimeHexEqual(cand, verifiedL4));
    }

    return false;
  }

  async function verifyNominalRollSessionHash(
    admin: SupabaseClient,
    verifiedSub: string,
    verifiedAh: string,
    verifiedL4?: string,
    serviceRoleKey?: string
  ): Promise<ClaimPersonnelInfo | null> {
    const nominalRows = await loadNominalRollRowsForCisf(admin, verifiedSub);
    if (nominalRows.length === 0 || (!verifiedAh && !verifiedL4)) return null;

    for (const row of nominalRows) {
      if (doesSessionLast4MatchRow(row, verifiedSub, verifiedAh, verifiedL4, serviceRoleKey)) {
        return {
          cisfNo: String(row.cisf_no || verifiedSub),
          rank: String(row.rank || '-'),
          name: String(row.full_name || ''),
        };
      }
    }
    return null;
  }

  function expandWriterAppClaimItems(appRow: Record<string, unknown>): Array<{
    claimId: string;
    itemId: string;
    cisfNo: string;
    rank: string;
    personnelName: string;
    hospitalName: string;
    patientRelation: string;
    amountClaimed: number;
  }> {
    const appId = String(appRow.id || '').trim();
    if (!appId) return [];

    const rawItems = Array.isArray(appRow.claim_items) ? appRow.claim_items : [];
    const normalizedSource =
      rawItems.length > 0
        ? rawItems
        : [
            {
              id: `${appId}-1`,
              cisfNo: appRow.cisf_no,
              rank: appRow.rank,
              personnelName: appRow.personnel_name,
              hospitalName: appRow.hospital_name,
              patientRelation: appRow.patient_relation || 'Self',
              amountClaimed: appRow.amount_claimed,
            },
          ];

    const seenItemIds = new Set<string>();
    const results: Array<{
      claimId: string;
      itemId: string;
      cisfNo: string;
      rank: string;
      personnelName: string;
      hospitalName: string;
      patientRelation: string;
      amountClaimed: number;
    }> = [];

    normalizedSource.forEach((raw, idx) => {
      if (!raw || typeof raw !== 'object') return;
      const obj = raw as Record<string, unknown>;
      const ord = idx + 1;
      const baseId = String(obj.id || `${appId}-${ord}`).trim() || `${appId}-${ord}`;
      const effectiveItemId = seenItemIds.has(baseId) ? `${baseId}-${ord}` : baseId;
      seenItemIds.add(effectiveItemId);

      const cisfNo = normalizeCisfNo(String(obj.cisfNo || obj.cisf_no || ''));
      const amountClaimed = roundCurrency(
        Math.max(0, Number(obj.amountClaimed ?? obj.amount_claimed ?? 0) || 0)
      );
      if (!cisfNo || amountClaimed <= 0) return;

      results.push({
        claimId: `${appId}::${effectiveItemId}`,
        itemId: effectiveItemId,
        cisfNo,
        rank: String(obj.rank || appRow.rank || '-').trim() || '-',
        personnelName: String(
          obj.personnelName || obj.personnel_name || appRow.personnel_name || ''
        ).trim(),
        hospitalName: String(
          obj.hospitalName || obj.hospital_name || appRow.hospital_name || ''
        ).trim(),
        patientRelation:
          String(
            obj.patientRelation || obj.patient_relation || appRow.patient_relation || 'Self'
          ).trim() || 'Self',
        amountClaimed,
      });
    });

    return results;
  }

  function extractWriterReturnReason(appRow: Record<string, unknown>): string {
    const direct = String(appRow.unit_remarks || '').trim();
    if (direct) return direct;
    const history = Array.isArray(appRow.status_history) ? appRow.status_history : [];
    for (let i = history.length - 1; i >= 0; i--) {
      const entry = history[i];
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      if (String(rec.status || '') === 'Returned') {
        const msg = String(rec.remarks || '').trim();
        if (msg) return msg;
      }
    }
    return 'Returned by Unit Administration';
  }

  function formatWriterCoyLabel(rawCoy: unknown): string {
    const cleaned = String(rawCoy || '').trim().replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
    return cleaned;
  }

  async function resolveMissingWriterCoyMap(
    admin: SupabaseClient,
    apps: Array<Record<string, unknown>>
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const missingUserIds = Array.from(
      new Set(
        apps
          .filter((a) => !String(a.writer_coy || '').trim() && String(a.writer_user_id || '').trim())
          .map((a) => String(a.writer_user_id || '').trim())
      )
    );
    if (missingUserIds.length === 0) return out;
    try {
      const { data: profRows } = await admin
        .from('profiles')
        .select('id, coy')
        .in('id', missingUserIds);
      for (const p of (profRows || []) as Array<{ id?: string; coy?: string }>) {
        const pid = String(p.id || '').trim();
        const pcoy = String(p.coy || '').trim();
        if (pid && pcoy) out.set(pid, pcoy);
      }
    } catch {
      // ignore non-fatal profile lookup failure
    }
    return out;
  }

  async function hydrateWriterFallbackClaimItems(
    admin: SupabaseClient,
    apps: Array<Record<string, unknown>>
  ): Promise<void> {
    const needApps = apps.filter(
      (a) =>
        (!Array.isArray(a.claim_items) || a.claim_items.length === 0) &&
        String(a.id || '').trim() !== ''
    );
    if (needApps.length === 0) return;
    try {
      const workIds = needApps.map((a) => `__writer_claim_items__::${String(a.id || '').trim()}`);
      for (let i = 0; i < workIds.length; i += 200) {
        const { data: itemRows } = await admin
          .from('user_work')
          .select('id, content')
          .in('id', workIds.slice(i, i + 200));
        const byAppId = new Map<string, unknown[]>();
        for (const w of (itemRows || []) as Array<{ id?: string; content?: Record<string, unknown> }>) {
          const wId = String(w.id || '');
          const appId = wId.startsWith('__writer_claim_items__::')
            ? wId.slice('__writer_claim_items__::'.length)
            : '';
          if (appId && w.content && Array.isArray(w.content.claimItems)) {
            byAppId.set(appId, w.content.claimItems);
          }
        }
        for (const app of needApps) {
          const found = byAppId.get(String(app.id || '').trim());
          if (found && found.length > 0) {
            app.claim_items = found;
          }
        }
      }
    } catch {
      // ignore non-fatal fallback hydration error
    }
  }

  async function loadUnreconciledWriterClaimsForCisf(
    admin: SupabaseClient,
    normCisf: string
  ): Promise<MedicalClaimItem[]> {
    const cisfVariants = buildCisfLookupVariants(normCisf);
    if (cisfVariants.length === 0) return [];

    const visibleStatuses: WriterClaimStatus[] = [
      'Forwarded',
      'Under Review',
      'Accepted',
      'Returned',
    ];

    const appMap = new Map<string, Record<string, unknown>>();
    const [topRes, ...itemQueries] = await Promise.all([
      admin
        .from('writer_claims')
        .select('*')
        .in('status', visibleStatuses)
        .in('cisf_no', cisfVariants),
      ...cisfVariants.map((variant) =>
        admin
          .from('writer_claims')
          .select('*')
          .in('status', visibleStatuses)
          .contains('claim_items', [{ cisfNo: variant }])
      ),
    ]);

    if (!topRes.error) {
      for (const row of (topRes.data || []) as Array<Record<string, unknown>>) {
        const id = String(row.id || '');
        if (id) appMap.set(id, row);
      }
      for (const qRes of itemQueries) {
        if (!qRes.error) {
          for (const row of (qRes.data || []) as Array<Record<string, unknown>>) {
            const id = String(row.id || '');
            if (id) appMap.set(id, row);
          }
        }
      }
    } else if (isMissingClaimTableError(topRes.error)) {
      const { data: workRows } = await admin
        .from('user_work')
        .select('id, content, updated_at')
        .ilike('id', '__writer_claim__::%');
      for (const w of (workRows || []) as Array<{ content?: Record<string, unknown> }>) {
        const c = w.content;
        if (!c || typeof c !== 'object') continue;
        const status = String(c.status || '') as WriterClaimStatus;
        if (!visibleStatuses.includes(status)) continue;
        appMap.set(String(c.id || ''), {
          id: c.id,
          writer_user_id: c.writerUserId ?? c.writer_user_id,
          writer_coy: c.writerCoy ?? c.writer_coy,
          writer_name: c.writerName ?? c.writer_name,
          cisf_no: c.cisfNo ?? c.cisf_no,
          rank: c.rank,
          personnel_name: c.personnelName ?? c.personnel_name,
          hospital_name: c.hospitalName ?? c.hospital_name,
          patient_relation: c.patientRelation ?? c.patient_relation,
          amount_claimed: c.amountClaimed ?? c.amount_claimed,
          claim_items: c.claimItems ?? c.claim_items,
          status: c.status,
          unit_remarks: c.unitRemarks ?? c.unit_remarks,
          status_history: c.statusHistory ?? c.status_history,
          forwarded_at: c.forwardedAt ?? c.forwarded_at,
          created_at: c.createdAt ?? c.created_at,
          updated_at: c.updatedAt ?? c.updated_at,
        });
      }
    } else {
      throw topRes.error;
    }

    if (appMap.size === 0) return [];

    const appsRaw = Array.from(appMap.values());
    await hydrateWriterFallbackClaimItems(admin, appsRaw);
    const fallbackProfileCoyMap = await resolveMissingWriterCoyMap(admin, appsRaw);

    // Exclude already-reconciled claim_ids so Master Register and Writer claims never double-display
    const reconciledIds = new Set<string>();
    const { data: reconRows, error: reconErr } = await admin
      .from('writer_claim_reconciliations')
      .select('claim_id')
      .in('cisf_no_norm', cisfVariants);
    if (!reconErr) {
      for (const rec of (reconRows || []) as Array<{ claim_id?: string }>) {
        if (rec.claim_id) reconciledIds.add(String(rec.claim_id));
      }
    } else if (!isMissingClaimTableError(reconErr)) {
      throw reconErr;
    }

    const apps = appsRaw.sort((a, b) => {
      const ta = Date.parse(String(a.forwarded_at || a.updated_at || a.created_at || '')) || 0;
      const tb = Date.parse(String(b.forwarded_at || b.updated_at || b.created_at || '')) || 0;
      return tb - ta;
    });

    const unifiedItems: MedicalClaimItem[] = [];
    for (const app of apps) {
      const appStatus = String(app.status || 'Forwarded') as WriterClaimStatus;
      const rawCoy =
        String(app.writer_coy || '').trim() ||
        fallbackProfileCoyMap.get(String(app.writer_user_id || '').trim()) ||
        '';
      const actualCoyName = formatWriterCoyLabel(rawCoy);
      const isReturned = appStatus === 'Returned';
      const mappedStatus: MedicalClaimStatus =
        appStatus === 'Accepted'
          ? 'Accepted by Unit'
          : appStatus === 'Under Review'
            ? 'Pending Verification'
            : appStatus === 'Returned'
              ? 'Returned'
              : 'Forwarded';
      const dynamicRemarks = isReturned
        ? extractWriterReturnReason(app)
        : actualCoyName
          ? `Forwarded by ${actualCoyName}.`
          : 'Forwarded by Writer.';
      const updatedAt = String(app.forwarded_at || app.updated_at || app.created_at || '');

      const expanded = expandWriterAppClaimItems(app);
      for (const item of expanded) {
        if (!doesRowCisfMatchInput(item.cisfNo, normCisf)) continue;
        if (reconciledIds.has(item.claimId)) continue;

        unifiedItems.push({
          id: item.claimId,
          srNo: 0,
          subBillNo: '',
          cisfNo: item.cisfNo,
          rank: item.rank,
          personnelName: item.personnelName,
          patientRelation: item.patientRelation,
          amountClaimed: item.amountClaimed,
          amountPassed: 0,
          amountPending: isReturned ? 0 : item.amountClaimed,
          claimStatus: mappedStatus,
          pendingStatus: mappedStatus,
          pendingOrNotPassedAmount: isReturned ? 0 : item.amountClaimed,
          amountClassification: isReturned ? 'Returned' : item.amountClaimed > 0 ? 'Pending' : 'None',
          includeInPendingSection: !isReturned && item.amountClaimed > 0,
          claimRef: actualCoyName ? `Coy Forwarded (${actualCoyName})` : 'Coy Forwarded',
          remarks: dynamicRemarks,
          hospitalName: item.hospitalName,
          sourceRow: 0,
          updatedAt,
          sourceType: 'writer',
          writerCoy: actualCoyName,
          writerStatus: appStatus,
          isReconciled: false,
        });
      }
    }

    return unifiedItems;
  }

  // ---------- PUBLIC PERSONNEL VERIFICATION ("Check Your Medical Claim Status") ----------
  app.post('/api/claims/verify', setNoStore, async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(503).json({
        error: 'Claim verification service is temporarily unavailable.',
      });
      return;
    }

    try {
      const settings = await loadPublicClaimSecuritySettings(admin);
      const floodCap = Math.max(VERIFY_MAX_PER_IP, settings.maxAttempts + 40);
      const ipFloodCheck = checkRateLimit(verifyIpWindow, ip, floodCap, VERIFY_WINDOW_MS, true);
      if (!ipFloodCheck.allowed) {
        res.status(429).json({
          error: `Too many verification requests. Please try again after ${formatRemainingLockoutDuration(
            ipFloodCheck.retryAfterSeconds
          )}.`,
          locked: true,
          retryAfterSeconds: ipFloodCheck.retryAfterSeconds,
        });
        return;
      }

      const { cisfNo, accountLast4, accountNo } = req.body as {
        cisfNo?: string;
        accountLast4?: string;
        accountNo?: string;
      };
      const rawCisfInput = String(cisfNo ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '');
      const rawLast4Input = String(accountLast4 ?? accountNo ?? '').replace(
        /[\u200B-\u200D\uFEFF]/g,
        ''
      );

      if (!/^\d{9}$/.test(rawCisfInput)) {
        res.status(400).json({ error: 'CISF Number must contain exactly 9 digits.' });
        return;
      }
      if (!/^\d{4}$/.test(rawLast4Input)) {
        res.status(400).json({
          error: 'Please enter the last 4 digits of your registered Bank Account Number.',
        });
        return;
      }

      const normCisf = normalizeCisfNo(rawCisfInput);
      const normLast4 = rawLast4Input.trim();
      const cisfTrackerKey = hashClaimTrackerKey('cisf', normCisf, serviceRoleKey);

      const verifyOutcome = await withTrackerKeysLock([cisfTrackerKey], async () => {
        // Re-check individual CISF lockout atomically inside the lock before querying claim data
        const lockCheck = await checkAndEnforceClaimLockout(
          admin,
          cisfTrackerKey,
          null,
          settings
        );
        if (!lockCheck.allowed) {
          void recordPortalAccessEvent(admin, {
            eventType: 'verify_failed',
            outcome: 'blocked',
            cisfNo: normCisf,
            userAgent: req.headers['user-agent'],
          });
          return {
            status: 429 as const,
            body: {
              error: buildClaimLockoutMessage(lockCheck.retryAfterSeconds),
              locked: true,
              retryAfterSeconds: lockCheck.retryAfterSeconds,
            },
          };
        }

        const { scopedRows, matchedRows, activeMatchHash, activeLast4Hash } =
          await findMatchedClaimRowsForCredentials(admin, normCisf, normLast4, serviceRoleKey);

        const existsInMasterRegister = scopedRows.length > 0;
        let nominalMatch: {
          matched: boolean;
          personnel: ClaimPersonnelInfo | null;
          activeMatchHash: string;
          activeLast4Hash: string;
        } = { matched: false, personnel: null, activeMatchHash: '', activeLast4Hash: '' };

        // Strictly verify against Nominal Roll ONLY when the individual is NOT in the Master Medical Register.
        // Never allow Nominal Roll to bypass a failed Master Register verification.
        if (!existsInMasterRegister) {
          nominalMatch = await findMatchedNominalRollForCredentials(
            admin,
            normCisf,
            normLast4,
            serviceRoleKey
          );
        }

        if (matchedRows.length === 0 && !nominalMatch.matched) {
          const outcome = await recordClaimVerifyOutcome(
            admin,
            cisfTrackerKey,
            null,
            false,
            settings,
            { cisfNo: normCisf }
          );

          void recordPortalAccessEvent(admin, {
            eventType: 'verify_failed',
            outcome: outcome.locked || outcome.alreadyLocked ? 'blocked' : 'failed',
            cisfNo: normCisf,
            attemptsUsed: outcome.failCount,
            userAgent: req.headers['user-agent'],
          });

          if (!settings.enabled) {
            return {
              status: 404 as const,
              body: {
                error: 'Invalid CISF Number or Bank Account last 4 digits combination.',
              },
            };
          }

          if (outcome.alreadyLocked) {
            return {
              status: 429 as const,
              body: {
                error: buildClaimLockoutMessage(outcome.retryAfterSeconds),
                locked: true,
                retryAfterSeconds: outcome.retryAfterSeconds,
              },
            };
          }

          if (outcome.locked) {
            return {
              status: 429 as const,
              body: {
                error: `Invalid CISF Number or Bank Account last 4 digits combination. (${outcome.failCount}/${outcome.maxAttempts} attempts used.) ${buildClaimLockoutMessage(
                  outcome.retryAfterSeconds
                )}`,
                locked: true,
                attemptsUsed: outcome.failCount,
                maxAttempts: outcome.maxAttempts,
                retryAfterSeconds: outcome.retryAfterSeconds,
              },
            };
          }

          const finalAttemptHint =
            outcome.maxAttempts > 1 && outcome.failCount === outcome.maxAttempts - 1
              ? ' Warning: 1 final attempt remaining before temporary verification lock.'
              : '';

          return {
            status: 404 as const,
            body: {
              error: `Invalid CISF Number or Bank Account last 4 digits combination. (${outcome.failCount}/${outcome.maxAttempts} attempts used.)${finalAttemptHint}`,
              attemptsUsed: outcome.failCount,
              maxAttempts: outcome.maxAttempts,
            },
          };
        }

        await recordClaimVerifyOutcome(admin, cisfTrackerKey, null, true, settings);

        const matchedHashes = Array.from(
          new Set(matchedRows.map((r) => String(r.account_hash || '')).filter(Boolean))
        );
        const tokenHashBind =
          matchedHashes[0] || activeMatchHash || nominalMatch.activeMatchHash;
        const tokenLast4Bind = activeLast4Hash || nominalMatch.activeLast4Hash;
        const { token, expiresAt, jti } = signClaimSessionToken(
          normCisf,
          tokenHashBind,
          serviceRoleKey,
          tokenLast4Bind
        );

        const writerClaims = await loadUnreconciledWriterClaimsForCisf(admin, normCisf);
        const verificationSource: 'master' | 'nominal_roll' =
          matchedRows.length > 0 ? 'master' : 'nominal_roll';
        const { personnel, summary, claims } = summarizeClaimsForClient(
          matchedRows,
          writerClaims,
          nominalMatch.personnel,
          verificationSource
        );

        void recordPortalAccessEvent(admin, {
          eventType: 'status_check',
          outcome: 'success',
          cisfNo: normCisf,
          rank: personnel?.rank || '',
          name: personnel?.name || '',
          sessionJti: jti,
          userAgent: req.headers['user-agent'],
        });

        return {
          status: 200 as const,
          body: {
            ok: true,
            sessionToken: token,
            expiresAt,
            ttlSeconds: CLAIM_SESSION_TTL_SECONDS,
            personnel,
            summary,
            claims,
          },
        };
      });

      res.status(verifyOutcome.status).json(verifyOutcome.body);
    } catch (err) {
      console.error('Claim verification error:', err);
      res.status(500).json({ error: 'Unable to verify claim details at this time.' });
    }
  });

  async function resolveVerifiedSessionClaims(
    admin: SupabaseClient,
    verified: VerifiedClaimSessionPayload,
    serviceRoleKey?: string
  ): Promise<{
    rows: Array<Record<string, unknown>>;
    nominalPerson: ClaimPersonnelInfo | null;
  }> {
    const allForCisf = await loadClaimsForCisf(admin, verified.sub);
    const scopedMasterRows = allForCisf.filter((r) =>
      doesRowCisfMatchInput(r.cisf_no_norm || r.cisf_no, verified.sub)
    );
    const directOrLast4Rows = scopedMasterRows.filter((r) =>
      doesSessionLast4MatchRow(r, verified.sub, verified.ah, verified.l4, serviceRoleKey)
    );

    const legacyMatchedRows: Array<Record<string, unknown>> = [];
    if (verified.l4) {
      const legacyUnknownRows = scopedMasterRows.filter(
        (r) =>
          !directOrLast4Rows.includes(r) &&
          String(r.account_last4_hash || '').trim() === '' &&
          !/^\d{4}$/.test(extractLast4FromMaskedAccount(r.masked_account))
      );
      if (legacyUnknownRows.length > 0) {
        const nominalRows = await loadNominalRollRowsForCisf(admin, verified.sub);
        const nominalWithLast4 = nominalRows.filter(
          (nr) =>
            String(nr.account_last4_hash || '').trim() !== '' ||
            /^\d{4}$/.test(extractLast4FromMaskedAccount(nr.masked_account))
        );
        if (nominalWithLast4.length > 0) {
          for (const row of legacyUnknownRows) {
            const rowAcctHash = String(row.account_hash || '').trim();
            const linkedNominal = rowAcctHash
              ? nominalWithLast4.find((nr) =>
                  constantTimeHexEqual(String(nr.account_hash || ''), rowAcctHash)
                )
              : undefined;
            if (linkedNominal) {
              if (
                doesSessionLast4MatchRow(
                  linkedNominal,
                  verified.sub,
                  '',
                  verified.l4,
                  serviceRoleKey
                )
              ) {
                legacyMatchedRows.push(row);
              }
            } else if (
              nominalWithLast4.some((nr) =>
                doesSessionLast4MatchRow(nr, verified.sub, '', verified.l4, serviceRoleKey)
              )
            ) {
              legacyMatchedRows.push(row);
            }
          }
        }
      }
    }

    const nominalPerson =
      scopedMasterRows.length === 0
        ? await verifyNominalRollSessionHash(
            admin,
            verified.sub,
            verified.ah,
            verified.l4,
            serviceRoleKey
          )
        : null;

    return { rows: [...directOrLast4Rows, ...legacyMatchedRows], nominalPerson };
  }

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
      const { rows, nominalPerson } = await resolveVerifiedSessionClaims(
        admin,
        verified,
        serviceRoleKey
      );

      if (rows.length === 0 && !nominalPerson) {
        res.status(404).json({ error: 'No claim records found for the verified personnel.' });
        return;
      }

      const writerClaims = await loadUnreconciledWriterClaimsForCisf(admin, verified.sub);
      const verificationSource: 'master' | 'nominal_roll' =
        rows.length > 0 ? 'master' : 'nominal_roll';
      const { personnel, summary, claims } = summarizeClaimsForClient(
        rows,
        writerClaims,
        nominalPerson,
        verificationSource
      );

      void recordPortalAccessEvent(admin, {
        eventType: 'status_check',
        outcome: 'success',
        cisfNo: verified.sub,
        rank: personnel?.rank || '',
        name: personnel?.name || '',
        sessionJti: verified.jti,
        userAgent: req.headers['user-agent'],
      });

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
      const { rows, nominalPerson } = await resolveVerifiedSessionClaims(
        admin,
        verified,
        serviceRoleKey
      );

      if (rows.length === 0 && !nominalPerson) {
        res.status(404).json({ error: 'Claim record not found for your verified session.' });
        return;
      }

      const writerClaims = await loadUnreconciledWriterClaimsForCisf(admin, verified.sub);
      const { claims } = summarizeClaimsForClient(
        rows,
        writerClaims,
        nominalPerson,
        rows.length > 0 ? 'master' : 'nominal_roll'
      );

      const matchedClaim = claims.find((c) => c.id === claimId);
      if (!matchedClaim) {
        res.status(404).json({ error: 'Claim record not found for your verified session.' });
        return;
      }

      void recordPortalAccessEvent(admin, {
        eventType: 'detail_view',
        outcome: 'success',
        cisfNo: verified.sub,
        rank: matchedClaim.rank,
        name: matchedClaim.personnelName,
        sessionJti: verified.jti,
        detailRef: claimId,
        userAgent: req.headers['user-agent'],
      });

      res.json({ ok: true, claim: matchedClaim });
    } catch (err) {
      console.error('Claim detail fetch error:', err);
      res.status(500).json({ error: 'Unable to fetch claim details.' });
    }
  });

  // ---------- STAFF: WRITER RECONCILIATION SUMMARY & CONFIRMATION QUEUE ----------
  app.get(
    '/api/writer/claims/reconciliation-summary',
    setNoStore,
    requireSupabaseAuth,
    rejectWriterFromClaimRegister,
    async (_req: ClaimPortalAuthedRequest, res: Response) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Reconciliation service is temporarily unavailable.' });
        return;
      }

      try {
        const visibleStatuses: WriterClaimStatus[] = [
          'Forwarded',
          'Under Review',
          'Accepted',
          'Returned',
        ];
        const { data: wcRows, error: wcErr } = await admin
          .from('writer_claims')
          .select('*')
          .in('status', visibleStatuses);

        if (wcErr && !isMissingClaimTableError(wcErr)) {
          throw wcErr;
        }

        let apps: Array<Record<string, unknown>> = [];
        if (!wcErr) {
          apps = (wcRows || []) as Array<Record<string, unknown>>;
        } else if (isMissingClaimTableError(wcErr)) {
          const { data: workRows } = await admin
            .from('user_work')
            .select('id, content, updated_at')
            .ilike('id', '__writer_claim__::%');
          for (const w of (workRows || []) as Array<{ content?: Record<string, unknown> }>) {
            const c = w.content;
            if (!c || typeof c !== 'object') continue;
            const status = String(c.status || '') as WriterClaimStatus;
            if (!visibleStatuses.includes(status)) continue;
            apps.push({
              id: c.id,
              writer_user_id: c.writerUserId ?? c.writer_user_id,
              writer_coy: c.writerCoy ?? c.writer_coy,
              writer_name: c.writerName ?? c.writer_name,
              writer_username: c.writerUsername ?? c.writer_username,
              cisf_no: c.cisfNo ?? c.cisf_no,
              rank: c.rank,
              personnel_name: c.personnelName ?? c.personnel_name,
              hospital_name: c.hospitalName ?? c.hospital_name,
              patient_relation: c.patientRelation ?? c.patient_relation,
              amount_claimed: c.amountClaimed ?? c.amount_claimed,
              claim_items: c.claimItems ?? c.claim_items,
              status: c.status,
              unit_remarks: c.unitRemarks ?? c.unit_remarks,
              status_history: c.statusHistory ?? c.status_history,
              forwarded_at: c.forwardedAt ?? c.forwarded_at,
              created_at: c.createdAt ?? c.created_at,
              updated_at: c.updatedAt ?? c.updated_at,
            });
          }
        }

        await hydrateWriterFallbackClaimItems(admin, apps);
        const fallbackCoyMap = await resolveMissingWriterCoyMap(admin, apps);

        const appById = new Map<string, Record<string, unknown>>();
        const itemByClaimId = new Map<
          string,
          ReturnType<typeof expandWriterAppClaimItems>[number] & {
            coy: string;
            writerName: string;
            forwardedAt: string;
            status: WriterClaimStatus;
          }
        >();

        let totalClaims = 0;
        let activeClaimsCount = 0;
        let acceptedClaimsCount = 0;
        let pendingVerificationClaimsCount = 0;
        let returnedClaimsCount = 0;
        const uniquePersonnelSet = new Set<string>();

        for (const app of apps) {
          const appId = String(app.id || '');
          if (!appId) continue;
          appById.set(appId, app);
          const appStatus = String(app.status || 'Forwarded') as WriterClaimStatus;
          const rawCoy =
            String(app.writer_coy || '').trim() ||
            fallbackCoyMap.get(String(app.writer_user_id || '').trim()) ||
            '';
          const coy = formatWriterCoyLabel(rawCoy);
          const writerName = String(app.writer_name || app.writer_username || '').trim();
          const forwardedAt = String(app.forwarded_at || app.updated_at || app.created_at || '');
          const items = expandWriterAppClaimItems(app);
          for (const item of items) {
            totalClaims += 1;
            uniquePersonnelSet.add(item.cisfNo);
            if (appStatus === 'Returned') {
              returnedClaimsCount += 1;
            } else {
              activeClaimsCount += 1;
              if (appStatus === 'Accepted') {
                acceptedClaimsCount += 1;
              } else {
                pendingVerificationClaimsCount += 1;
              }
            }
            itemByClaimId.set(item.claimId, {
              ...item,
              coy,
              writerName,
              forwardedAt,
              status: appStatus,
            });
          }
        }

        // Lookup which unique forwarded personnel exist in Master Medical Register
        const personnelNotInMasterSet = new Set<string>();
        const uniquePersonnelList = Array.from(uniquePersonnelSet);
        if (uniquePersonnelList.length > 0) {
          const masterCisfFound = new Set<string>();
          const lookupVariants = Array.from(
            new Set(uniquePersonnelList.flatMap((c) => buildCisfLookupVariants(c)))
          );
          let medicalTableMissing = false;
          for (let i = 0; i < lookupVariants.length; i += 250) {
            const slice = lookupVariants.slice(i, i + 250);
            const { data: mcCisfRows, error: mcErr } = await admin
              .from('medical_claims')
              .select('cisf_no_norm, cisf_no')
              .in('cisf_no_norm', slice);
            if (mcErr) {
              if (!isMissingClaimTableError(mcErr)) throw mcErr;
              medicalTableMissing = true;
              break;
            }
            for (const mr of (mcCisfRows || []) as Array<Record<string, unknown>>) {
              const norm = normalizeCisfNo(String(mr.cisf_no_norm || mr.cisf_no || ''));
              if (norm) masterCisfFound.add(norm);
            }
          }

          if (medicalTableMissing) {
            const [adminBuckets, userBuckets] = await Promise.all([
              fallbackLoadClaimBuckets(admin, WORK_CLAIM_PREFIX),
              fallbackLoadClaimBuckets(admin, `${WORK_USER_ROOT_PREFIX}%::cisf::`),
            ]);
            for (const b of [...adminBuckets, ...userBuckets]) {
              const bucketClaims = Array.isArray(b.content?.claims) ? b.content.claims : [];
              for (const mc of bucketClaims) {
                const norm = normalizeCisfNo(String(mc.cisf_no_norm || mc.cisf_no || ''));
                if (norm) masterCisfFound.add(norm);
              }
            }
          }

          for (const cisf of uniquePersonnelList) {
            const variants = buildCisfLookupVariants(cisf);
            if (!variants.some((v) => masterCisfFound.has(v))) {
              personnelNotInMasterSet.add(cisf);
            }
          }
        }

        const reconciledSet = new Set<string>();
        const { data: reconRows, error: reconErr } = await admin
          .from('writer_claim_reconciliations')
          .select('claim_id');
        if (!reconErr) {
          for (const r of (reconRows || []) as Array<{ claim_id?: string }>) {
            if (r.claim_id) reconciledSet.add(String(r.claim_id));
          }
        } else if (!isMissingClaimTableError(reconErr)) {
          throw reconErr;
        }

        let reconciledClaimsCount = 0;
        let unreconciledActiveCount = 0;
        for (const [claimId, meta] of itemByClaimId.entries()) {
          if (meta.status === 'Returned') continue;
          if (reconciledSet.has(claimId)) {
            reconciledClaimsCount += 1;
          } else {
            unreconciledActiveCount += 1;
          }
        }

        const pendingReviews: WriterReconciliationReviewItem[] = [];
        const { data: revRows, error: revErr } = await admin
          .from('writer_claim_reconciliation_reviews')
          .select('*')
          .eq('review_status', 'pending_staff_confirmation')
          .order('created_at', { ascending: false })
          .limit(100);

        if (!revErr && Array.isArray(revRows) && revRows.length > 0) {
          const masterKeys = Array.from(
            new Set(
              (revRows as Array<Record<string, unknown>>)
                .map((r) => String(r.medical_claim_key || ''))
                .filter(Boolean)
            )
          );
          const masterByKey = new Map<string, Record<string, unknown>>();
          for (let i = 0; i < masterKeys.length; i += 200) {
            const { data: mcRows } = await admin
              .from('medical_claims')
              .select(
                'claim_key, sub_bill_no, cisf_no, rank, personnel_name, hospital_name, patient_relation, amount_claimed, amount_passed, remarks, batch_id, created_at'
              )
              .in('claim_key', masterKeys.slice(i, i + 200));
            for (const mc of (mcRows || []) as Array<Record<string, unknown>>) {
              const k = String(mc.claim_key || '');
              if (k) masterByKey.set(k, mc);
            }
          }

          for (const r of revRows as Array<Record<string, unknown>>) {
            const claimId = String(r.claim_id || '');
            const masterKey = String(r.medical_claim_key || '');
            const wItem = itemByClaimId.get(claimId);
            const mRow = masterByKey.get(masterKey);
            if (!wItem || !mRow) continue;

            pendingReviews.push({
              id: String(r.id || ''),
              claimId,
              applicationId: String(r.application_id || ''),
              itemId: String(r.item_id || ''),
              cisfNoNorm: String(r.cisf_no_norm || ''),
              medicalClaimKey: masterKey,
              medicalBatchId: String(r.medical_batch_id || ''),
              uncertaintyReason: String(
                r.uncertainty_reason || 'multiple_master_candidates'
              ) as WriterReconciliationUncertaintyReason,
              reviewStatus: 'pending_staff_confirmation',
              createdAt: String(r.created_at || ''),
              writerClaim: {
                coy: wItem.coy,
                writerName: wItem.writerName,
                cisfNo: wItem.cisfNo,
                rank: wItem.rank,
                personnelName: wItem.personnelName,
                hospitalName: wItem.hospitalName,
                patientRelation: wItem.patientRelation,
                amountClaimed: wItem.amountClaimed,
                forwardedAt: wItem.forwardedAt,
              },
              masterClaim: {
                subBillNo: String(mRow.sub_bill_no || ''),
                cisfNo: String(mRow.cisf_no || ''),
                rank: String(mRow.rank || '-'),
                personnelName: String(mRow.personnel_name || ''),
                hospitalName: String(mRow.hospital_name || ''),
                patientRelation: String(mRow.patient_relation || 'Self'),
                amountClaimed: roundCurrency(Number(mRow.amount_claimed) || 0),
                amountPassed: roundCurrency(Number(mRow.amount_passed) || 0),
                remarks: String(mRow.remarks || ''),
                batchId: String(mRow.batch_id || ''),
                createdAt: String(mRow.created_at || ''),
              },
            });
          }
        } else if (revErr && !isMissingClaimTableError(revErr)) {
          throw revErr;
        }

        const summary: WriterReconciliationSummaryCounters = {
          totalApplications: apps.length,
          totalClaims,
          activeClaimsCount,
          acceptedClaimsCount,
          pendingVerificationClaimsCount,
          returnedClaimsCount,
          reconciledClaimsCount,
          unreconciledActiveCount,
          uniquePersonnelForwarded: uniquePersonnelList.length,
          personnelNotInMasterRegister: personnelNotInMasterSet.size,
          pendingConfirmationCount: pendingReviews.length,
        };

        res.json({ ok: true, summary, pendingReviews });
      } catch (err) {
        console.error('Writer reconciliation summary error:', err);
        res.status(500).json({ error: 'Unable to load Writer reconciliation summary.' });
      }
    }
  );

  app.post(
    '/api/writer/claims/reconcile/run',
    setNoStore,
    requireSupabaseAuth,
    rejectWriterFromClaimRegister,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Reconciliation service is temporarily unavailable.' });
        return;
      }
      try {
        const { data, error } = await admin.rpc('reconcile_writer_claims_with_master', {
          p_staff_user_id: req.sbAuth!.uid,
          p_target_batch_id: null,
        });
        if (error) {
          if (isRpcMissingError(error)) {
            res.status(503).json({
              error:
                'Database reconciliation RPC is not installed yet. Please execute supabase_unified_public_claim_status.sql.',
            });
            return;
          }
          throw error;
        }
        res.json({ ok: true, ...(typeof data === 'object' && data ? data : {}) });
      } catch (err) {
        console.error('Manual writer reconcile run error:', err);
        res.status(500).json({ error: 'Failed to run Writer claim reconciliation.' });
      }
    }
  );

  app.post(
    '/api/writer/claims/reconciliation-reviews/:reviewId/resolve',
    setNoStore,
    requireSupabaseAuth,
    rejectWriterFromClaimRegister,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      const reviewId = String(req.params.reviewId || '').trim();
      const decision = String((req.body as { decision?: string })?.decision || '')
        .trim()
        .toLowerCase();

      if (!/^[0-9a-f-]{36}$/i.test(reviewId)) {
        res.status(400).json({ error: 'Valid reconciliation review ID is required.' });
        return;
      }
      if (decision !== 'confirm' && decision !== 'dismiss') {
        res.status(400).json({ error: 'Decision must be "confirm" or "dismiss".' });
        return;
      }

      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Reconciliation service is temporarily unavailable.' });
        return;
      }

      try {
        const { data, error } = await admin.rpc('resolve_writer_claim_reconciliation', {
          p_review_id: reviewId,
          p_decision: decision,
          p_staff_user_id: req.sbAuth!.uid,
        });
        if (error) {
          if (isRpcMissingError(error)) {
            res.status(503).json({
              error:
                'Reconciliation confirmation RPC is not installed yet. Please execute supabase_unified_public_claim_status.sql.',
            });
            return;
          }
          throw error;
        }

        const resultObj = (data && typeof data === 'object' ? data : {}) as {
          ok?: boolean;
          error?: string;
        };
        if (resultObj.ok === false) {
          res.status(400).json({
            error: resultObj.error || 'Unable to resolve reconciliation candidate.',
          });
          return;
        }

        await admin.from('audit_logs').insert({
          user_id: req.sbAuth!.uid,
          username: req.sbAuth!.profile.username,
          action:
            decision === 'confirm'
              ? 'WRITER_CLAIM_RECONCILIATION_CONFIRMED'
              : 'WRITER_CLAIM_RECONCILIATION_DISMISSED',
          details: `Staff ${decision}ed reconciliation review ${reviewId}`,
          device: 'Web Browser',
        });

        res.json({ ok: true, ...resultObj });
      } catch (err) {
        console.error('Resolve reconciliation review error:', err);
        res.status(500).json({ error: 'Failed to resolve reconciliation review.' });
      }
    }
  );

  async function loadAnalyticsClaimRowsFromStore(admin: SupabaseClient): Promise<{
    sanitizedRows: AnalyticsClaimInputRow[];
    latestHistoryTs: string;
  }> {
    const [primaryRes, latestHistRes] = await Promise.all([
      fetchAllPrimaryMedicalClaims(
        admin,
        'claim_key, cisf_no_norm, sub_bill_no, amount_claimed, amount_passed, claim_status_override, remarks, created_at, updated_at, batch_id'
      ).catch((err) => ({
        rows: [] as Array<Record<string, unknown>>,
        tableMissing: isMissingClaimColumnOrTableError(err),
      })),
      (async () => {
        try {
          const r = await admin
            .from('claim_import_history')
            .select('created_at')
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();
          return (r.data as { created_at?: string } | null)?.created_at || null;
        } catch {
          return null;
        }
      })(),
    ]);

    let sanitizedRows: AnalyticsClaimInputRow[] = [];
    let latestHistoryTs = latestHistRes ? String(latestHistRes) : '';

    if (!primaryRes.tableMissing) {
      sanitizedRows = primaryRes.rows.map((r) => ({
        batchId: String(r.batch_id || ''),
        claimKey: String(r.claim_key || ''),
        cisfNoNorm: normalizeCisfNo(String(r.cisf_no_norm || '')),
        subBillNo: String(r.sub_bill_no || ''),
        amountClaimed: paiseToRupees(Math.max(0, toPaise(r.amount_claimed))),
        amountPassed: paiseToRupees(Math.max(0, toPaise(r.amount_passed))),
        claimStatusOverride: String(r.claim_status_override || ''),
        remarks: String(r.remarks || ''),
        createdAt: String(r.created_at || ''),
        updatedAt: String(r.updated_at || r.created_at || ''),
      }));
    } else {
      // Fallback user_work buckets: strip all PII immediately on read
      const [adminBuckets, userBuckets, histWork] = await Promise.all([
        fallbackLoadClaimBuckets(admin, WORK_CLAIM_PREFIX),
        fallbackLoadClaimBuckets(admin, `${WORK_USER_ROOT_PREFIX}%::cisf::`),
        Promise.all([
          admin
            .from('user_work')
            .select('created_at, content')
            .like('id', `${WORK_HISTORY_PREFIX}%`)
            .order('created_at', { ascending: false })
            .limit(1),
          admin
            .from('user_work')
            .select('created_at, content')
            .like('id', `${WORK_USER_ROOT_PREFIX}%::history::%`)
            .order('created_at', { ascending: false })
            .limit(1),
        ]),
      ]);

      const histCandidates = [...(histWork[0].data || []), ...(histWork[1].data || [])]
        .map((row: Record<string, unknown>) =>
          String((row.content as { created_at?: string } | null)?.created_at || row.created_at || '')
        )
        .filter(Boolean)
        .sort((a, b) => Date.parse(b) - Date.parse(a));
      if (histCandidates[0]) {
        latestHistoryTs = histCandidates[0];
      }

      for (const bucket of [...adminBuckets, ...userBuckets]) {
        const claims = Array.isArray(bucket.content?.claims) ? bucket.content.claims : [];
        for (const c of claims) {
          sanitizedRows.push({
            claimKey: String(c.claim_key || c.id || ''),
            cisfNoNorm: normalizeCisfNo(
              String(c.cisf_no_norm || bucket.content?.cisfNoNorm || '')
            ),
            subBillNo: String(c.sub_bill_no || ''),
            amountClaimed: paiseToRupees(Math.max(0, toPaise(c.amount_claimed))),
            amountPassed: paiseToRupees(Math.max(0, toPaise(c.amount_passed))),
            claimStatusOverride: String(c.claim_status_override || ''),
            remarks: String(c.remarks || ''),
            createdAt: String(c.created_at || bucket.created_at || ''),
            updatedAt: String(c.updated_at || c.created_at || bucket.updated_at || ''),
          });
        }
      }
    }

    return { sanitizedRows, latestHistoryTs };
  }

  // ---------- AUTHENTICATED ADMIN & AUTHORIZED USER: CLAIM REGISTER RECONCILIATION STATUS ----------
  app.get(
    '/api/claims/register/reconciliation',
    setNoStore,
    requireSupabaseAuth,
    rejectWriterFromClaimRegister,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      const role = req.sbAuth?.profile.role;
      if (role !== 'admin' && role !== 'user') {
        res.status(403).json({
          error: 'Access denied. Only Administrators and Authorized Users can view reconciliation status.',
        });
        return;
      }

      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.json({
          ok: true,
          reconciliation: {
            isComplete: true,
            classifiedClaims: 0,
            totalClaims: 0,
            unclassifiedCount: 0,
            unclassifiedAmountClaimed: 0,
            unclassifiedAmountPending: 0,
            grandTotalClaimedAmount: 0,
            pendingCategoriesAmount: 0,
            partialPassedPendingAmount: 0,
            overPassedExcessAmount: 0,
            pendingAmountReconciled: true,
            requiresReconciliation: false,
            reconciliationMessage: 'Data Reconciled Successfully — Excel and Portal Records Matched.',
          },
          lastUpdated: null,
        });
        return;
      }

      try {
        const [{ sanitizedRows, latestHistoryTs }, lastStateSaved] = await Promise.all([
          loadAnalyticsClaimRowsFromStore(admin),
          loadReconciliationStateSnapshot(admin),
        ]);
        const analytics = computeClaimRegisterAnalytics(
          sanitizedRows,
          { year: 'all', month: 'all' },
          latestHistoryTs || null,
          lastStateSaved
        );
        res.json({
          ok: true,
          reconciliation: analytics.reconciliation,
          lastUpdated: analytics.lastUpdated,
        });
      } catch (err) {
        console.error('Claim register reconciliation status error:', err);
        res.status(500).json({ error: 'Unable to load claim register reconciliation status.' });
      }
    }
  );

  // ---------- PUBLIC AGGREGATE MEDICAL CLAIM ANALYTICS (NO PII / NO RAW ROWS / NO RECONCILIATION WARNINGS) ----------
  app.get('/api/claims/analytics', setNoStore, async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    const rateCheck = checkRateLimit(
      analyticsIpWindow,
      ip,
      ANALYTICS_MAX_PER_IP,
      ANALYTICS_WINDOW_MS,
      true
    );
    if (!rateCheck.allowed) {
      res.status(429).json({
        error: 'Too many analytics requests. Please wait a moment and try again.',
        retryAfterSeconds: rateCheck.retryAfterSeconds,
      });
      return;
    }

    const rawYear = String(req.query.year ?? 'all').trim().toLowerCase();
    const rawMonth = String(req.query.month ?? 'all').trim().toLowerCase();

    let yearFilter: number | 'all' = 'all';
    if (rawYear && rawYear !== 'all') {
      if (!/^\d{4}$/.test(rawYear)) {
        res.status(400).json({ error: 'Invalid calendar year filter.' });
        return;
      }
      const parsedYear = Number(rawYear);
      if (parsedYear < 2000 || parsedYear > 2100) {
        res.status(400).json({ error: 'Invalid calendar year filter.' });
        return;
      }
      yearFilter = parsedYear;
    }

    let monthFilter: number | 'all' = 'all';
    if (rawMonth && rawMonth !== 'all') {
      if (!/^\d{1,2}$/.test(rawMonth)) {
        res.status(400).json({ error: 'Invalid month filter.' });
        return;
      }
      const parsedMonth = Number(rawMonth);
      if (parsedMonth < 1 || parsedMonth > 12) {
        res.status(400).json({ error: 'Invalid month filter.' });
        return;
      }
      monthFilter = parsedMonth;
    }

    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.json({
        ok: true,
        filters: { year: yearFilter, month: monthFilter },
        availableYears: [],
        availableMonths: [],
        summary: { totalClaims: 0, totalClaimed: 0, totalPassed: 0, totalPending: 0 },
        breakdown: [],
        managementPendingBreakdown: [
          {
            key: 'ipd',
            label: 'IPD Claims',
            count: 0,
            amountClaimed: 0,
            amountPassed: 0,
            amountPending: 0,
            claimSharePct: 0,
            amountSharePct: 0,
          },
          {
            key: 'opd',
            label: 'OPD Claims',
            count: 0,
            amountClaimed: 0,
            amountPassed: 0,
            amountPending: 0,
            claimSharePct: 0,
            amountSharePct: 0,
          },
        ],
        writerPendingUnitClaims: { count: 0, totalAmount: 0 },
        lastUpdated: null,
        source: 'Medical Register (Excel Upload)',
      } satisfies PublicClaimAnalyticsResponse);
      return;
    }

    try {
      const [{ sanitizedRows, latestHistoryTs }, writerPendingRes] = await Promise.all([
        loadAnalyticsClaimRowsFromStore(admin),
        fetchPendingUnitWriterClaimsAnalytics(admin, hydrateWriterFallbackClaimItems, {
          year: yearFilter,
          month: monthFilter,
        }),
      ]);

      const analytics = computeClaimRegisterAnalytics(
        sanitizedRows,
        { year: yearFilter, month: monthFilter },
        latestHistoryTs || null
      );

      if (writerPendingRes.years.length > 0) {
        analytics.availableYears = Array.from(
          new Set([...analytics.availableYears, ...writerPendingRes.years])
        ).sort((a, b) => b - a);
      }
      if (writerPendingRes.months.length > 0) {
        analytics.availableMonths = Array.from(
          new Set([...(analytics.availableMonths || []), ...writerPendingRes.months])
        ).sort((a, b) => a - b);
      }
      analytics.writerPendingUnitClaims = writerPendingRes.summary;

      // Count invalid Excel entries separately from booked medical claims. Never
      // expose import errors, identifiers, or other personnel data in this API.
      try {
        const batchIds = [...new Set(sanitizedRows.map(row => row.batchId).filter((id): id is string => Boolean(id)))];
        const histories: Array<{id?: unknown; rejected_count?: unknown; error_summary?: unknown}> = [];
        for (let i = 0; i < batchIds.length; i += 100) {
          const { data, error } = await admin.from('claim_import_history')
            .select('id, rejected_count, error_summary').in('id', batchIds.slice(i, i + 100));
          if (error) throw error;
          histories.push(...(data || []));
        }
        const rejected = summarizeRejectedImportRows(sanitizedRows, histories,
          {year: yearFilter, month: monthFilter}, extractAnalyticsRemarksDateYearMonth);
        if (sanitizedRows.some(row => !row.batchId)) rejected.summary.complete = false;
        analytics.rejectedImportSummary = rejected.summary;
        analytics.availableYears = [...new Set([...analytics.availableYears, ...rejected.years])].sort((a,b) => b-a);
        analytics.availableMonths = [...new Set([...(analytics.availableMonths || []), ...rejected.months])].sort((a,b) => a-b);
      } catch {
        // A history lookup failure must not take the currently working site down.
        analytics.rejectedImportSummary = {count: 0, reportedClaimedAmount: 0, amountKnownCount: 0, complete: false};
      }

      const { reconciliation: _internalReconciliation, ...publicAnalytics } = analytics;
      res.json(publicAnalytics);
    } catch (err) {
      console.error('Public claim analytics error:', err);
      res.status(500).json({ error: 'Unable to load medical claim analytics at this time.' });
    }
  });

  // ---------- AUTHORIZED ADMIN & USER ONLY: MANAGEMENT PENDING IPD / OPD CLAIM DETAILS ----------
  app.get(
    '/api/claims/analytics/management-details',
    setNoStore,
    requireSupabaseAuth,
    rejectWriterFromClaimRegister,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      const role = req.sbAuth?.profile.role;
      const status = req.sbAuth?.profile.status;
      if ((role !== 'admin' && role !== 'user') || status !== 'active') {
        res.status(403).json({
          error:
            'Access denied. Only active Administrators and Authorized Users can view individual claim details.',
        });
        return;
      }

      const rawType = String(req.query.type ?? '').trim().toLowerCase();
      if (rawType !== 'ipd' && rawType !== 'opd') {
        res.status(400).json({ error: 'Invalid claim type filter. Expected ipd or opd.' });
        return;
      }
      const claimType: ManagementPendingSubType = rawType;

      const rawYear = String(req.query.year ?? 'all').trim().toLowerCase();
      const rawMonth = String(req.query.month ?? 'all').trim().toLowerCase();

      let yearFilter: number | 'all' = 'all';
      if (rawYear && rawYear !== 'all') {
        if (!/^\d{4}$/.test(rawYear)) {
          res.status(400).json({ error: 'Invalid calendar year filter.' });
          return;
        }
        const parsedYear = Number(rawYear);
        if (parsedYear < 2000 || parsedYear > 2100) {
          res.status(400).json({ error: 'Invalid calendar year filter.' });
          return;
        }
        yearFilter = parsedYear;
      }

      let monthFilter: number | 'all' = 'all';
      if (rawMonth && rawMonth !== 'all') {
        if (!/^\d{1,2}$/.test(rawMonth)) {
          res.status(400).json({ error: 'Invalid month filter.' });
          return;
        }
        const parsedMonth = Number(rawMonth);
        if (parsedMonth < 1 || parsedMonth > 12) {
          res.status(400).json({ error: 'Invalid month filter.' });
          return;
        }
        monthFilter = parsedMonth;
      }

      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.json({
          ok: true,
          claimType,
          filters: { year: yearFilter, month: monthFilter },
          totalCount: 0,
          totalAmount: 0,
          claims: [],
        } satisfies ManagementPendingDetailsResponse);
        return;
      }

      try {
        // Fetch ONLY non-account claim register fields — NEVER account_hash or bank digits
        const primaryRes = await fetchAllPrimaryMedicalClaims(
          admin,
          'claim_key, sub_bill_no, cisf_no, rank, personnel_name, patient_relation, hospital_name, amount_claimed, amount_passed, claim_status_override, remarks, created_at, updated_at'
        ).catch((err) => ({
          rows: [] as Array<Record<string, unknown>>,
          tableMissing: isMissingClaimColumnOrTableError(err),
        }));

        const detailInputs: ManagementPendingDetailInputRow[] = [];
        if (!primaryRes.tableMissing) {
          for (const r of primaryRes.rows) {
            detailInputs.push({
              claimKey: String(r.claim_key || ''),
              subBillNo: String(r.sub_bill_no || ''),
              cisfNo: String(r.cisf_no || ''),
              rank: String(r.rank || ''),
              personnelName: String(r.personnel_name || ''),
              patientRelation: String(r.patient_relation || ''),
              hospitalName: String(r.hospital_name || ''),
              amountClaimed: Number(r.amount_claimed) || 0,
              amountPassed: Number(r.amount_passed) || 0,
              claimStatusOverride: String(r.claim_status_override || ''),
              remarks: String(r.remarks || ''),
              createdAt: String(r.created_at || ''),
              updatedAt: String(r.updated_at || r.created_at || ''),
            });
          }
        } else {
          const [adminBuckets, userBuckets] = await Promise.all([
            fallbackLoadClaimBuckets(admin, WORK_CLAIM_PREFIX),
            fallbackLoadClaimBuckets(admin, `${WORK_USER_ROOT_PREFIX}%::cisf::`),
          ]);
          for (const bucket of [...adminBuckets, ...userBuckets]) {
            const claims = Array.isArray(bucket.content?.claims) ? bucket.content.claims : [];
            for (const c of claims) {
              detailInputs.push({
                claimKey: String(c.claim_key || c.id || ''),
                subBillNo: String(c.sub_bill_no || ''),
                cisfNo: String(c.cisf_no || ''),
                rank: String(c.rank || ''),
                personnelName: String(c.personnel_name || ''),
                patientRelation: String(c.patient_relation || ''),
                hospitalName: String(c.hospital_name || ''),
                amountClaimed: Number(c.amount_claimed) || 0,
                amountPassed: Number(c.amount_passed) || 0,
                claimStatusOverride: String(c.claim_status_override || ''),
                remarks: String(c.remarks || ''),
                createdAt: String(c.created_at || bucket.created_at || ''),
                updatedAt: String(c.updated_at || c.created_at || bucket.updated_at || ''),
              });
            }
          }
        }

        const result = computeManagementPendingDetailRows(detailInputs, claimType, {
          year: yearFilter,
          month: monthFilter,
        });

        res.json({
          ok: true,
          claimType,
          filters: { year: yearFilter, month: monthFilter },
          totalCount: result.totalCount,
          totalAmount: result.totalAmount,
          claims: result.claims,
        } satisfies ManagementPendingDetailsResponse);
      } catch (err) {
        console.error('Management pending claim details error:', err);
        res.status(500).json({ error: 'Unable to load management pending claim details.' });
      }
    }
  );

  // ---------- WRITER READ-ONLY COY MEDICAL CLAIM STATUS & DASHBOARD ----------
  app.get(
    '/api/writer/coy-claim-status',
    setNoStore,
    requireSupabaseAuth,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      const auth = req.sbAuth!;
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      const reader = admin || auth.client;

      const assignedCoy = normalizeCoyLabel((auth.profile as { coy?: unknown }).coy);
      if (auth.profile.role !== 'writer' || auth.profile.status !== 'active' || !assignedCoy) {
        try {
          await reader.from('audit_logs').insert({
            user_id: auth.uid,
            username: auth.profile.username,
            action: 'UNAUTHORIZED_COY_CLAIMS_ACCESS',
            details: `Denied Coy Medical Claim Status access to ${auth.profile.username} (role=${auth.profile.role}, status=${auth.profile.status})`,
            device: 'Web Browser',
          });
        } catch {
          // ignore non-fatal audit log error
        }
        res.status(403).json({
          error: 'Access denied. Active Company Writer privileges with an assigned Coy are required.',
        });
        return;
      }

      // Enforce strict server-side Coy isolation — block any cross-Coy query attempts
      const rawRequestedCoy = String(req.query.coy || '').trim();
      if (rawRequestedCoy) {
        const requestedCoy = normalizeCoyLabel(rawRequestedCoy);
        if (!requestedCoy || requestedCoy !== assignedCoy) {
          try {
            await reader.from('audit_logs').insert({
              user_id: auth.uid,
              username: auth.profile.username,
              action: 'UNAUTHORIZED_COY_CLAIMS_ACCESS',
              details: `Writer ${auth.profile.username} (${assignedCoy}) attempted cross-Coy access for "${rawRequestedCoy}"`,
              device: 'Web Browser',
            });
          } catch {
            // ignore non-fatal audit log error
          }
          res.status(403).json({
            error: `Access denied. You are only authorized to view medical claim status for ${assignedCoy}.`,
          });
          return;
        }
      }

      const rawYear = String(req.query.year ?? 'all').trim().toLowerCase();
      let yearFilter: number | 'all' = 'all';
      if (rawYear && rawYear !== 'all') {
        if (!/^\d{4}$/.test(rawYear)) {
          res.status(400).json({ error: 'Invalid calendar year filter.' });
          return;
        }
        const parsedYear = Number(rawYear);
        if (parsedYear < 2000 || parsedYear > 2100) {
          res.status(400).json({ error: 'Invalid calendar year filter.' });
          return;
        }
        yearFilter = parsedYear;
      }

      try {
        const coyPersonnel = await loadCoyNominalRollPersonnel(reader, assignedCoy);

        // Build lookup variants for all Coy CISF Nos. (preserves leading-zero and legacy matches)
        const variantToCanonical = new Map<string, string>();
        for (const p of coyPersonnel) {
          const variants = buildCisfLookupVariants(p.cisfNo);
          for (const v of variants) {
            if (!variantToCanonical.has(v)) {
              variantToCanonical.set(v, p.cisfNo);
            }
          }
        }
        const allVariants = Array.from(variantToCanonical.keys());

        // Select ONLY non-account columns from medical_claims — NEVER account_hash
        const rawClaims: Array<Record<string, unknown>> = [];
        let primaryTableMissing = false;

        if (allVariants.length > 0) {
          const chunkSize = 250;
          for (let i = 0; i < allVariants.length; i += chunkSize) {
            const chunk = allVariants.slice(i, i + chunkSize);
            let offset = 0;
            const pageSize = 1000;
            while (true) {
              const { data, error } = await reader
                .from('medical_claims')
                .select(
                  'id, claim_key, sub_bill_no, cisf_no, cisf_no_norm, rank, personnel_name, patient_relation, amount_claimed, amount_passed, claim_ref, claim_status_override, remarks, hospital_name, source_row, created_at, updated_at'
                )
                .in('cisf_no_norm', chunk)
                .range(offset, offset + pageSize - 1);

              if (error) {
                if (isMissingClaimColumnOrTableError(error) || isMissingClaimTableError(error)) {
                  primaryTableMissing = true;
                  break;
                }
                throw error;
              }
              const batch = (data || []) as Array<Record<string, unknown>>;
              rawClaims.push(...batch);
              if (batch.length < pageSize) break;
              offset += pageSize;
            }
            if (primaryTableMissing) break;
          }

          // Fallback to user_work buckets if primary medical_claims table is unavailable
          if (primaryTableMissing) {
            const [adminBuckets, userBuckets] = await Promise.all([
              fallbackLoadClaimBuckets(reader, WORK_CLAIM_PREFIX),
              fallbackLoadClaimBuckets(reader, `${WORK_USER_ROOT_PREFIX}%::cisf::`),
            ]);
            for (const bucket of [...adminBuckets, ...userBuckets]) {
              const claimsArr = Array.isArray(bucket.content?.claims) ? bucket.content.claims : [];
              for (const c of claimsArr) {
                const cisfNorm = normalizeCisfNo(String(c.cisf_no_norm || c.cisf_no || ''));
                if (!variantToCanonical.has(cisfNorm)) continue;
                rawClaims.push({
                  id: c.id || c.claim_key || '',
                  claim_key: c.claim_key || c.id || '',
                  sub_bill_no: c.sub_bill_no || '',
                  cisf_no: c.cisf_no || cisfNorm,
                  cisf_no_norm: cisfNorm,
                  rank: c.rank || '-',
                  personnel_name: c.personnel_name || '',
                  patient_relation: c.patient_relation || '',
                  amount_claimed: Number(c.amount_claimed) || 0,
                  amount_passed: Number(c.amount_passed) || 0,
                  claim_ref: c.claim_ref || '',
                  claim_status_override: c.claim_status_override || '',
                  remarks: c.remarks || '',
                  hospital_name: c.hospital_name || '',
                  source_row: Number(c.source_row) || 0,
                  created_at: c.created_at || bucket.created_at || '',
                  updated_at: c.updated_at || c.created_at || bucket.updated_at || '',
                });
              }
            }
          }
        }

        let latestHistoryTs: string | null = null;
        try {
          const histRes = await reader
            .from('claim_import_history')
            .select('created_at')
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();
          if (histRes.data && (histRes.data as { created_at?: string }).created_at) {
            latestHistoryTs = String((histRes.data as { created_at?: string }).created_at);
          }
        } catch {
          // ignore if claim_import_history hasn't been migrated yet
        }

        const payload = buildCoyMedicalClaimStatusResponse(
          assignedCoy,
          coyPersonnel,
          rawClaims,
          yearFilter,
          latestHistoryTs
        );

        res.json(payload);
      } catch (err) {
        console.error('Coy medical claim status error:', err);
        res.status(500).json({
          error: `Unable to load medical claim status for ${assignedCoy}.`,
        });
      }
    }
  );

  // ---------- ADMIN & AUTHORIZED USER READ-ONLY UNIT MEDICAL CLAIM STATUS ----------
  app.get(
    '/api/claims/unit-claim-status',
    setNoStore,
    requireSupabaseAuth,
    async (req: ClaimPortalAuthedRequest, res: Response) => {
      const auth = req.sbAuth!;
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      const reader = admin || auth.client;

      const role = auth.profile.role;
      const status = auth.profile.status;
      if ((role !== 'admin' && role !== 'user') || status !== 'active') {
        try {
          await reader.from('audit_logs').insert({
            user_id: auth.uid,
            username: auth.profile.username,
            action: 'UNAUTHORIZED_UNIT_CLAIMS_ACCESS',
            details: `Denied Unit Medical Claim Status access to ${auth.profile.username} (role=${role}, status=${status})`,
            device: 'Web Browser',
          });
        } catch {
          // ignore non-fatal audit log error
        }
        res.status(403).json({
          error:
            'Access denied. Active Administrator or Authorized User privileges are required to view Unit Medical Claim Status.',
        });
        return;
      }

      const rawYear = String(req.query.year ?? 'all').trim().toLowerCase();
      let yearFilter: number | 'all' = 'all';
      if (rawYear && rawYear !== 'all') {
        if (!/^\d{4}$/.test(rawYear)) {
          res.status(400).json({ error: 'Invalid calendar year filter.' });
          return;
        }
        const parsedYear = Number(rawYear);
        if (parsedYear < 2000 || parsedYear > 2100) {
          res.status(400).json({ error: 'Invalid calendar year filter.' });
          return;
        }
        yearFilter = parsedYear;
      }

      try {
        const unitPersonnel = await loadAllUnitNominalRollPersonnel(reader);

        // Select ONLY non-account columns from medical_claims — NEVER account_hash
        const claimSelectCols =
          'id, claim_key, sub_bill_no, cisf_no, cisf_no_norm, rank, personnel_name, patient_relation, amount_claimed, amount_passed, claim_ref, claim_status_override, remarks, hospital_name, source_row, created_at, updated_at';

        const primaryRes = await fetchAllPrimaryMedicalClaims(reader, claimSelectCols).catch(
          (err) => ({
            rows: [] as Array<Record<string, unknown>>,
            tableMissing: isMissingClaimColumnOrTableError(err) || isMissingClaimTableError(err),
          })
        );

        let rawClaims: Array<Record<string, unknown>> = [];
        if (!primaryRes.tableMissing) {
          rawClaims = primaryRes.rows;
        } else {
          const [adminBuckets, userBuckets] = await Promise.all([
            fallbackLoadClaimBuckets(reader, WORK_CLAIM_PREFIX),
            fallbackLoadClaimBuckets(reader, `${WORK_USER_ROOT_PREFIX}%::cisf::`),
          ]);
          for (const bucket of [...adminBuckets, ...userBuckets]) {
            const claimsArr = Array.isArray(bucket.content?.claims) ? bucket.content.claims : [];
            for (const c of claimsArr) {
              const cisfNorm = normalizeCisfNo(String(c.cisf_no_norm || c.cisf_no || ''));
              rawClaims.push({
                id: c.id || c.claim_key || '',
                claim_key: c.claim_key || c.id || '',
                sub_bill_no: c.sub_bill_no || '',
                cisf_no: c.cisf_no || cisfNorm,
                cisf_no_norm: cisfNorm,
                rank: c.rank || '-',
                personnel_name: c.personnel_name || '',
                patient_relation: c.patient_relation || '',
                amount_claimed: Number(c.amount_claimed) || 0,
                amount_passed: Number(c.amount_passed) || 0,
                claim_ref: c.claim_ref || '',
                claim_status_override: c.claim_status_override || '',
                remarks: c.remarks || '',
                hospital_name: c.hospital_name || '',
                source_row: Number(c.source_row) || 0,
                created_at: c.created_at || bucket.created_at || '',
                updated_at: c.updated_at || c.created_at || bucket.updated_at || '',
              });
            }
          }
        }

        let latestHistoryTs: string | null = null;
        try {
          const histRes = await reader
            .from('claim_import_history')
            .select('created_at')
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();
          if (histRes.data && (histRes.data as { created_at?: string }).created_at) {
            latestHistoryTs = String((histRes.data as { created_at?: string }).created_at);
          }
        } catch {
          // ignore if claim_import_history hasn't been migrated yet
        }

        const payload = buildUnitMedicalClaimStatusResponse(
          unitPersonnel,
          rawClaims,
          yearFilter,
          latestHistoryTs
        );

        res.json(payload);
      } catch (err) {
        console.error('Unit medical claim status error:', err);
        res.status(500).json({
          error: 'Unable to load Unit medical claim status.',
        });
      }
    }
  );
}

export interface AnalyticsClaimInputRow {
  batchId?: string;
  claimKey?: string;
  cisfNoNorm?: string;
  subBillNo?: string;
  amountClaimed: number;
  amountPassed: number;
  claimStatusOverride?: string;
  remarks?: string;
  createdAt?: string;
  updatedAt?: string;
}

const REMARKS_DT_DATE_REGEX =
  /(?:^|[^a-z])dt\.?\s*[:\-]?\s*(\d{1,2})\.(\d{1,2})\.(\d{2}|\d{4})(?!\d|\.\d)/gi;

function parseValidatedAnalyticsDate(
  dayRaw: string,
  monthRaw: string,
  yearRaw: string
): { year: number; month: number; day: number } | null {
  const day = Number(dayRaw);
  const month = Number(monthRaw);
  const yearToken = String(yearRaw || '').trim();
  if (!yearToken || (yearToken.length !== 2 && yearToken.length !== 4)) {
    return null;
  }
  const year = yearToken.length === 2 ? 2000 + Number(yearToken) : Number(yearToken);

  if (
    !Number.isInteger(day) ||
    !Number.isInteger(month) ||
    !Number.isInteger(year) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    year < 2000 ||
    year > 2100
  ) {
    return null;
  }

  const utcCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    utcCheck.getUTCFullYear() !== year ||
    utcCheck.getUTCMonth() !== month - 1 ||
    utcCheck.getUTCDate() !== day
  ) {
    return null;
  }

  return { year, month, day };
}

export function extractRemarksDateYearMonth(
  remarks?: string
): { year: number; month: number } | null {
  const text = String(remarks || '').trim();
  if (!text) return null;

  REMARKS_DT_DATE_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = REMARKS_DT_DATE_REGEX.exec(text)) !== null) {
    const parsed = parseValidatedAnalyticsDate(match[1], match[2], match[3]);
    if (parsed) {
      return { year: parsed.year, month: parsed.month };
    }
  }

  return null;
}

const ANALYTICS_REMARKS_DT_DATE_FLEX_REGEX =
  /(?:^|[^a-z])(?:dt\.?|dtd\.?|dated)\s*[:\-]?\s*(\d{1,2})([./-])(\d{1,2})\2(\d{2}|\d{4})(?!\d|[./-]\d)/gi;

const ANALYTICS_PREF_REF_BARE_DATE_REGEX =
  /(?:^|[\s,;(\[])(?:IPD|OPD|BILL|REF|MRC|CGHS|SL|LETTER|L\.?\s*NO\.?)(?:[\s./-]+(?:no\.?|#))?[\s./:-]*(\d{1,8}(?:[/-]\d{1,4})?)\s*(?:[,/\-\s]|\()\s*(\d{1,2})([./-])(\d{1,2})\3(\d{2}|\d{4})(?!\d|[./-]\d)/gi;

export function extractAnalyticsRemarksDateYearMonth(
  remarks?: string
): { year: number; month: number } | null {
  const text = String(remarks || '').replace(/\s+/g, ' ').trim();
  if (!text) return null;

  ANALYTICS_REMARKS_DT_DATE_FLEX_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ANALYTICS_REMARKS_DT_DATE_FLEX_REGEX.exec(text)) !== null) {
    const parsed = parseValidatedAnalyticsDate(match[1], match[3], match[4]);
    if (parsed) {
      return { year: parsed.year, month: parsed.month };
    }
  }

  ANALYTICS_PREF_REF_BARE_DATE_REGEX.lastIndex = 0;
  while ((match = ANALYTICS_PREF_REF_BARE_DATE_REGEX.exec(text)) !== null) {
    if (!/[1-9]/.test(match[1])) continue;
    const parsed = parseValidatedAnalyticsDate(match[2], match[4], match[5]);
    if (parsed) {
      return { year: parsed.year, month: parsed.month };
    }
  }

  return null;
}

const CLAIM_ANALYTICS_LABELS: Record<ClaimAnalyticsStatusKey, string> = {
  unit_pending: 'Unit Level Pending',
  management_pending: 'Pending with Management',
  passed: 'Passed',
  returned: 'Returned / Objection',
};

function hasUnitLevelPendingIndicator(overrideLower: string, remarksRaw: string): boolean {
  const normalizedRemarks = String(remarksRaw || '').replace(/\s+/g, ' ').trim();
  const combined = `${overrideLower} ${normalizedRemarks}`.trim();
  if (!combined) return false;

  if (/\bdep(?:endency)?[\s._-]*(?:chk|check(?:ing)?|verif(?:ication)?)\b/i.test(combined)) {
    return true;
  }

  if (
    /\b(?:pending[\s._-]*(?:at|in|with)?[\s._-]*)?unit[\s._-]*(?:lvl|level)\b(?:\s*[-:]?\s*\d+)?/i.test(
      combined
    )
  ) {
    return true;
  }

  if (/\b(?:pending[\s._-]*)?lvl[\s._:-]*[1-9]\d*\b/i.test(combined)) {
    return true;
  }

  if (/\b(?:pending[\s._-]*(?:at|in|with)?[\s._-]*)?level[\s._:-]*[123]\b/i.test(combined)) {
    return true;
  }

  if (
    /\b(?:pending[\s._-]*(?:at|in|with)[\s._-]*unit|unit[\s._-]*level[\s._-]*pending|pending[\s._-]*unit|unit[\s._-]*pending|unit[\s._-]*scrutiny|unit[\s._-]*verif(?:ication)?)\b/i.test(
      combined
    )
  ) {
    return true;
  }

  return false;
}

const MANAGEMENT_REF_DT_REGEX =
  /(?:^|[\s,;(\[])(?:([A-Za-z]{1,12}(?:[\s./-]+(?:no\.?|#))?)[\s./:-]*)?(\d{1,8}(?:[/-]\d{1,4})?)\s*(?:dt\.?|dtd\.?|dated)\s*[:\-]?\s*(\d{1,2})([./-])(\d{1,2})\4(\d{2}|\d{4})(?!\d|[./-]\d)/gi;

function hasManagementReferenceAndDate(remarksRaw: string): boolean {
  const text = String(remarksRaw || '').replace(/\s+/g, ' ').trim();
  if (!text) return false;

  MANAGEMENT_REF_DT_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MANAGEMENT_REF_DT_REGEX.exec(text)) !== null) {
    const prefixToken = String(match[1] || '').trim().toLowerCase();
    const refToken = String(match[2] || '').trim();
    if (!/[1-9]/.test(refToken)) continue;
    if (/^(?:lvl|level)$/i.test(prefixToken)) continue;
    const parsed = parseValidatedAnalyticsDate(match[3], match[5], match[6]);
    if (parsed) {
      return true;
    }
  }

  ANALYTICS_PREF_REF_BARE_DATE_REGEX.lastIndex = 0;
  while ((match = ANALYTICS_PREF_REF_BARE_DATE_REGEX.exec(text)) !== null) {
    const refToken = String(match[1] || '').trim();
    if (!/[1-9]/.test(refToken)) continue;
    const parsed = parseValidatedAnalyticsDate(match[2], match[4], match[5]);
    if (parsed) {
      return true;
    }
  }

  return false;
}

export type ClassifiedClaimAnalyticsResult = {
  key: ClaimAnalyticsStatusKey;
  status: string;
};

export function classifyClaimAnalyticsStatus(row: {
  amountClaimed: number;
  amountPassed: number;
  claimStatusOverride?: string;
  remarks?: string;
}): ClassifiedClaimAnalyticsResult {
  const passed = roundCurrency(Math.max(0, Number(row.amountPassed) || 0));
  const override = String(row.claimStatusOverride || '').trim().toLowerCase();
  const remarksRaw = String(row.remarks || '').trim();

  // Priority 1: Explicit Returned / Objection (with passed <= 0, preserving financial rules)
  if (
    passed <= 0 &&
    (override === 'rejected' ||
      override === 'returned' ||
      /\b(returned|return|objection|rejected|reject|disallowed|declined|cancelled)\b/i.test(
        override
      ) ||
      /\b(returned|return|objection|rejected|reject|disallowed|declined|cancelled)\b/i.test(
        remarksRaw
      ))
  ) {
    return { key: 'returned', status: CLAIM_ANALYTICS_LABELS.returned };
  }

  // Priority 2: Explicit Passed status & positive passed amount (takes priority over pending/ref-date)
  if (
    passed > 0 ||
    override === 'passed' ||
    override === 'paid' ||
    override === 'partially passed'
  ) {
    return { key: 'passed', status: CLAIM_ANALYTICS_LABELS.passed };
  }

  // Priority 3: Explicit Unit Level Pending indicators
  if (hasUnitLevelPendingIndicator(override, remarksRaw)) {
    return { key: 'unit_pending', status: CLAIM_ANALYTICS_LABELS.unit_pending };
  }

  // Priority 4: Pending with Management (reference/bill number + valid calendar date in Remarks)
  if (hasManagementReferenceAndDate(remarksRaw)) {
    return { key: 'management_pending', status: CLAIM_ANALYTICS_LABELS.management_pending };
  }

  // Fallback (Analytics-only): Classify all remaining unmatched pending claims, blank remarks,
  // unrecognized pending statuses, and uncategorized records as Unit Level Pending
  return { key: 'unit_pending', status: CLAIM_ANALYTICS_LABELS.unit_pending };
}

const MANAGEMENT_IPD_REMARKS_REGEX = /(?:^|[^a-z])i[.\s/-]*p[.\s/-]*d\.?(?=$|[^a-z])/i;

export function classifyManagementPendingClaimType(remarks?: string): ManagementPendingSubType {
  const normalized = String(remarks || '').replace(/\s+/g, ' ').trim();
  if (!normalized) return 'opd';
  return MANAGEMENT_IPD_REMARKS_REGEX.test(normalized) ? 'ipd' : 'opd';
}

export interface ManagementPendingDetailInputRow extends AnalyticsClaimInputRow {
  subBillNo?: string;
  cisfNo?: string;
  rank?: string;
  personnelName?: string;
  patientRelation?: string;
  hospitalName?: string;
}

function dedupeAndFilterAnalyticsRows<T extends AnalyticsClaimInputRow>(
  inputRows: T[],
  yearFilter: number | 'all',
  monthFilter: number | 'all'
): { allUniqueRows: T[]; filteredRows: T[] } {
  const dedupedMap = new Map<string, T>();
  const anonymousRows: T[] = [];

  for (const row of inputRows) {
    const key = String(row.claimKey || '').trim();
    if (!key) {
      anonymousRows.push(row);
      continue;
    }
    const existing = dedupedMap.get(key);
    if (!existing) {
      dedupedMap.set(key, row);
    } else {
      const prevTs = Date.parse(String(existing.updatedAt || existing.createdAt || '')) || 0;
      const nextTs = Date.parse(String(row.updatedAt || row.createdAt || '')) || 0;
      const prevPassed = Number(existing.amountPassed) || 0;
      const nextPassed = Number(row.amountPassed) || 0;
      if (nextTs > prevTs || (nextTs === prevTs && nextPassed > prevPassed)) {
        dedupedMap.set(key, row);
      }
    }
  }

  const allUniqueRows = [...dedupedMap.values(), ...anonymousRows];
  const filteredRows = allUniqueRows.filter((row) => {
    if (yearFilter === 'all' && monthFilter === 'all') return true;
    const ym = extractAnalyticsRemarksDateYearMonth(row.remarks);
    if (!ym) return false;
    if (yearFilter !== 'all' && ym.year !== yearFilter) return false;
    if (monthFilter !== 'all' && ym.month !== monthFilter) return false;
    return true;
  });

  return { allUniqueRows, filteredRows };
}

export function computeManagementPendingDetailRows(
  inputRows: ManagementPendingDetailInputRow[],
  claimType: ManagementPendingSubType,
  filters: { year?: number | 'all'; month?: number | 'all' } = {}
): {
  totalCount: number;
  totalAmount: number;
  claims: ManagementPendingClaimDetailRow[];
} {
  const yearFilter: number | 'all' =
    typeof filters.year === 'number' && Number.isFinite(filters.year) ? filters.year : 'all';
  const monthFilter: number | 'all' =
    typeof filters.month === 'number' && Number.isFinite(filters.month) ? filters.month : 'all';

  const { filteredRows } = dedupeAndFilterAnalyticsRows(inputRows, yearFilter, monthFilter);
  const claims: ManagementPendingClaimDetailRow[] = [];
  let totalAmountPaise = 0;

  for (const row of filteredRows) {
    const claimedP = Math.max(0, toPaise(row.amountClaimed));
    const passedP = Math.max(0, toPaise(row.amountPassed));
    const pendingP = Math.max(0, claimedP - passedP);
    const claimed = paiseToRupees(claimedP);
    const passed = paiseToRupees(passedP);
    const pending = paiseToRupees(pendingP);
    const classified = classifyClaimAnalyticsStatus({
      amountClaimed: claimed,
      amountPassed: passed,
      claimStatusOverride: row.claimStatusOverride,
      remarks: row.remarks,
    });
    if (classified.key !== 'management_pending') continue;
    if (classifyManagementPendingClaimType(row.remarks) !== claimType) continue;

    totalAmountPaise += pendingP;
    claims.push({
      claimKey: String(row.claimKey || ''),
      subBillNo: String(row.subBillNo || '').trim() || '-',
      cisfNo: String(row.cisfNo || '').trim() || '-',
      rank: String(row.rank || '').trim() || '-',
      personnelName: String(row.personnelName || '').trim() || '-',
      patientRelation: String(row.patientRelation || '').trim() || '-',
      hospitalName: String(row.hospitalName || '').trim() || '-',
      amountClaimed: claimed,
      amountPassed: passed,
      amountPending: pending,
      remarks: String(row.remarks || '').trim() || '-',
    });
  }

  return {
    totalCount: claims.length,
    totalAmount: paiseToRupees(totalAmountPaise),
    claims,
  };
}

export function computeClaimRegisterAnalytics(
  inputRows: AnalyticsClaimInputRow[],
  filters: { year?: number | 'all'; month?: number | 'all' } = {},
  latestImportCreatedAt: string | null = null,
  lastReconcileState: AdminReconciliationStateSnapshot | null = null
): PublicClaimAnalyticsResponse {
  const yearFilter: number | 'all' =
    typeof filters.year === 'number' && Number.isFinite(filters.year) ? filters.year : 'all';
  const monthFilter: number | 'all' =
    typeof filters.month === 'number' && Number.isFinite(filters.month) ? filters.month : 'all';

  const { allUniqueRows, filteredRows } = dedupeAndFilterAnalyticsRows(
    inputRows,
    yearFilter,
    monthFilter
  );
  const yearsSet = new Set<number>();
  const monthsSet = new Set<number>();
  let latestRowMs = 0;

  for (const row of allUniqueRows) {
    const ym = extractAnalyticsRemarksDateYearMonth(row.remarks);
    if (ym && ym.year >= 2000 && ym.year <= 2100) {
      yearsSet.add(ym.year);
      if (yearFilter === 'all' || ym.year === yearFilter) {
        monthsSet.add(ym.month);
      }
    }
    const dateStr = String(row.updatedAt || row.createdAt || '').trim();
    const ms = Date.parse(dateStr);
    if (Number.isFinite(ms) && ms > latestRowMs) {
      latestRowMs = ms;
    }
  }

  if (latestImportCreatedAt) {
    const histMs = Date.parse(latestImportCreatedAt);
    if (Number.isFinite(histMs) && histMs > latestRowMs) {
      latestRowMs = histMs;
    }
  }

  const bucketPaiseMap = new Map<
    ClaimAnalyticsStatusKey,
    {
      key: ClaimAnalyticsStatusKey;
      status: string;
      count: number;
      claimedP: number;
      passedP: number;
      pendingP: number;
    }
  >();

  const STATUS_ORDER: ClaimAnalyticsStatusKey[] = [
    'unit_pending',
    'management_pending',
    'passed',
    'returned',
  ];
  for (const k of STATUS_ORDER) {
    bucketPaiseMap.set(k, {
      key: k,
      status: CLAIM_ANALYTICS_LABELS[k],
      count: 0,
      claimedP: 0,
      passedP: 0,
      pendingP: 0,
    });
  }

  let eligibleClaimedPaise = 0;
  let returnedClaimedPaise = 0;
  let grossClaimedPaise = 0;
  let eligiblePassedPaise = 0;
  let eligiblePendingPaise = 0;
  let overPassedExcessPaise = 0;

  let classifiedClaims = 0;
  let unclassifiedCount = 0;
  let unclassifiedClaimedPaise = 0;
  let unclassifiedPendingPaise = 0;

  const mgmtSubPaiseBuckets: Record<
    ManagementPendingSubType,
    { count: number; claimedP: number; passedP: number; pendingP: number }
  > = {
    ipd: { count: 0, claimedP: 0, passedP: 0, pendingP: 0 },
    opd: { count: 0, claimedP: 0, passedP: 0, pendingP: 0 },
  };

  for (const row of filteredRows) {
    const claimedP = Math.max(0, toPaise(row.amountClaimed));
    const passedP = Math.max(0, toPaise(row.amountPassed));
    const pendingP = Math.max(0, claimedP - passedP);
    const overPassedP = Math.max(0, passedP - claimedP);
    const classified = classifyClaimAnalyticsStatus({
      amountClaimed: paiseToRupees(claimedP),
      amountPassed: paiseToRupees(passedP),
      claimStatusOverride: row.claimStatusOverride,
      remarks: row.remarks,
    });

    grossClaimedPaise += claimedP;
    if (classified.key !== 'returned') {
      eligibleClaimedPaise += claimedP;
      eligiblePendingPaise += pendingP;
      overPassedExcessPaise += overPassedP;
    } else {
      returnedClaimedPaise += claimedP;
    }
    eligiblePassedPaise += passedP;

    const bucket = bucketPaiseMap.get(classified.key);
    if (!bucket) {
      unclassifiedCount += 1;
      unclassifiedClaimedPaise += claimedP;
      unclassifiedPendingPaise += pendingP;
      continue;
    }

    classifiedClaims += 1;
    bucket.count += 1;
    bucket.claimedP += claimedP;
    bucket.passedP += passedP;
    bucket.pendingP += pendingP;

    if (classified.key === 'management_pending') {
      const subType = classifyManagementPendingClaimType(row.remarks);
      const subBucket = mgmtSubPaiseBuckets[subType];
      subBucket.count += 1;
      subBucket.claimedP += claimedP;
      subBucket.passedP += passedP;
      subBucket.pendingP += pendingP;
    }
  }

  const totalClaims = filteredRows.length;
  const totalClaimed = paiseToRupees(eligibleClaimedPaise);
  const grossClaimed = paiseToRupees(grossClaimedPaise);
  const returnedAmount = paiseToRupees(returnedClaimedPaise);
  const totalPassed = paiseToRupees(eligiblePassedPaise);
  const totalPending = paiseToRupees(eligiblePendingPaise);

  const breakdown: ClaimAnalyticsBreakdownItem[] =
    totalClaims === 0
      ? []
      : STATUS_ORDER.map((key) => {
          const b = bucketPaiseMap.get(key)!;
          return {
            key: b.key,
            status: b.status,
            count: b.count,
            amountClaimed: paiseToRupees(b.claimedP),
            amountPassed: paiseToRupees(b.passedP),
            amountPending: paiseToRupees(b.pendingP),
            claimSharePct:
              totalClaims > 0 ? Number(((b.count / totalClaims) * 100).toFixed(1)) : 0,
            amountSharePct:
              grossClaimedPaise > 0
                ? Number(((b.claimedP / grossClaimedPaise) * 100).toFixed(1))
                : 0,
          };
        });

  const unitPendingBucket = bucketPaiseMap.get('unit_pending')!;
  const mgmtPendingBucket = bucketPaiseMap.get('management_pending')!;
  const passedBucket = bucketPaiseMap.get('passed')!;
  const returnedBucket = bucketPaiseMap.get('returned')!;

  const mgmtSubtotalCount = mgmtPendingBucket.count;
  const mgmtSubtotalClaimedP = mgmtPendingBucket.claimedP;
  const managementPendingBreakdown: ManagementPendingSubBreakdownItem[] = [
    {
      key: 'ipd',
      label: 'IPD Claims',
      count: mgmtSubPaiseBuckets.ipd.count,
      amountClaimed: paiseToRupees(mgmtSubPaiseBuckets.ipd.claimedP),
      amountPassed: paiseToRupees(mgmtSubPaiseBuckets.ipd.passedP),
      amountPending: paiseToRupees(mgmtSubPaiseBuckets.ipd.pendingP),
      claimSharePct:
        mgmtSubtotalCount > 0
          ? Number(((mgmtSubPaiseBuckets.ipd.count / mgmtSubtotalCount) * 100).toFixed(1))
          : 0,
      amountSharePct:
        mgmtSubtotalClaimedP > 0
          ? Number(
              ((mgmtSubPaiseBuckets.ipd.claimedP / mgmtSubtotalClaimedP) * 100).toFixed(1)
            )
          : 0,
    },
    {
      key: 'opd',
      label: 'OPD Claims',
      count: mgmtSubPaiseBuckets.opd.count,
      amountClaimed: paiseToRupees(mgmtSubPaiseBuckets.opd.claimedP),
      amountPassed: paiseToRupees(mgmtSubPaiseBuckets.opd.passedP),
      amountPending: paiseToRupees(mgmtSubPaiseBuckets.opd.pendingP),
      claimSharePct:
        mgmtSubtotalCount > 0
          ? Number(((mgmtSubPaiseBuckets.opd.count / mgmtSubtotalCount) * 100).toFixed(1))
          : 0,
      amountSharePct:
        mgmtSubtotalClaimedP > 0
          ? Number(
              ((mgmtSubPaiseBuckets.opd.claimedP / mgmtSubtotalClaimedP) * 100).toFixed(1)
            )
          : 0,
    },
  ];

  const bucketCountSum = STATUS_ORDER.reduce((sum, key) => sum + bucketPaiseMap.get(key)!.count, 0);
  const bucketClaimedPaiseSum = STATUS_ORDER.reduce(
    (sum, key) => sum + bucketPaiseMap.get(key)!.claimedP,
    0
  );
  const bucketPassedPaiseSum = STATUS_ORDER.reduce(
    (sum, key) => sum + bucketPaiseMap.get(key)!.passedP,
    0
  );

  const pendingCategoriesPaise = unitPendingBucket.pendingP + mgmtPendingBucket.pendingP;
  const partialPassedPendingPaise = passedBucket.pendingP;
  const expectedTotalPendingPaise =
    pendingCategoriesPaise + partialPassedPendingPaise + unclassifiedPendingPaise;

  const pendingAmountReconciled = eligiblePendingPaise === expectedTotalPendingPaise;
  const claimedAmountReconciled = grossClaimedPaise === bucketClaimedPaiseSum;
  const passedAmountReconciled = eligiblePassedPaise === bucketPassedPaiseSum;
  const eligibleEquationReconciled =
    eligibleClaimedPaise - eligiblePassedPaise + overPassedExcessPaise === eligiblePendingPaise;
  const mgmtSubCountReconciled =
    mgmtSubPaiseBuckets.ipd.count + mgmtSubPaiseBuckets.opd.count === mgmtPendingBucket.count;
  const mgmtSubAmountReconciled =
    mgmtSubPaiseBuckets.ipd.claimedP + mgmtSubPaiseBuckets.opd.claimedP ===
    mgmtPendingBucket.claimedP;
  const totalSharePct = breakdown.reduce((acc, b) => acc + b.claimSharePct, 0);
  const sharePctReconciled = totalClaims === 0 || Math.abs(totalSharePct - 100) <= 0.3;

  const persistedReconcileMismatch = Boolean(
    lastReconcileState &&
      lastReconcileState.requiresReconciliation &&
      yearFilter === 'all' &&
      monthFilter === 'all'
  );

  const integrityReport = buildClaimIntegrityReport({
    rawRowCount: yearFilter === 'all' && monthFilter === 'all' ? inputRows.length : filteredRows.length,
    uniqueRows: yearFilter === 'all' && monthFilter === 'all' ? allUniqueRows : filteredRows,
    breakdown,
    ipdCount: mgmtSubPaiseBuckets.ipd.count,
    opdCount: mgmtSubPaiseBuckets.opd.count,
    grossClaimedPaise,
    eligibleClaimedPaise,
    returnedClaimedPaise,
    eligiblePassedPaise,
    eligiblePendingPaise,
    overPassedExcessPaise,
    persistedReconcileMismatch,
    persistedReconcileReason: lastReconcileState?.reconciliationMessage,
    deps: getAnalyticsClassifierDeps(),
  });

  const isComplete =
    unclassifiedCount === 0 &&
    classifiedClaims === totalClaims &&
    bucketCountSum === totalClaims &&
    claimedAmountReconciled &&
    passedAmountReconciled &&
    pendingAmountReconciled &&
    eligibleEquationReconciled &&
    mgmtSubCountReconciled &&
    mgmtSubAmountReconciled;

  const reconciliation: ClaimAnalyticsReconciliation = {
    isComplete,
    classifiedClaims,
    totalClaims,
    unclassifiedCount,
    unclassifiedAmountClaimed: paiseToRupees(unclassifiedClaimedPaise),
    unclassifiedAmountPending: paiseToRupees(unclassifiedPendingPaise),
    grandTotalClaimedAmount: grossClaimed,
    eligibleClaimedAmount: totalClaimed,
    returnedClaimedAmount: returnedAmount,
    pendingCategoriesAmount: paiseToRupees(pendingCategoriesPaise),
    partialPassedPendingAmount: paiseToRupees(partialPassedPendingPaise),
    overPassedExcessAmount: paiseToRupees(overPassedExcessPaise),
    pendingAmountReconciled,
    eligibleEquationReconciled,
    ipdOpdReconciled: mgmtSubCountReconciled && mgmtSubAmountReconciled,
    sharePctReconciled,
    duplicateKeysDetected: integrityReport.duplicateKeyCount,
    potentialDuplicatesDetected: integrityReport.potentialDuplicateCount,
    requiresReconciliation: !isComplete || integrityReport.requiresReconciliation,
    reconciliationMessage:
      isComplete && !integrityReport.requiresReconciliation
        ? 'Data Reconciled Successfully — Excel and Portal Records Matched.'
        : 'Data Reconciliation Required — Medical Register and Portal figures do not match.',
    integrityChecks: integrityReport.checks,
    lastSuccessfulReconciliationAt: lastReconcileState?.lastReconciledAt || null,
    lastSuccessfulReconciliationBy: lastReconcileState?.lastReconciledBy || null,
  };

  return {
    ok: true,
    filters: {
      year: yearFilter,
      month: monthFilter,
    },
    availableYears: Array.from(yearsSet).sort((a, b) => b - a),
    availableMonths: Array.from(monthsSet).sort((a, b) => a - b),
    summary: {
      totalClaims,
      totalClaimed,
      totalPassed,
      totalPending,
      grossClaimed,
      returnedCount: returnedBucket.count,
      returnedAmount,
    },
    breakdown,
    managementPendingBreakdown,
    reconciliation,
    lastUpdated: latestRowMs > 0 ? new Date(latestRowMs).toISOString() : null,
    source: 'Medical Register (Excel Upload)',
  };
}

const ELIGIBLE_WRITER_UNIT_PENDING_STATUSES = new Set([
  'forwarded',
  'under review',
  'accepted',
]);

function extractIsoYearMonthIst(tsRaw: unknown): { year: number; month: number } | null {
  const str = String(tsRaw || '').trim();
  if (!str) return null;
  const ms = Date.parse(str);
  if (!Number.isFinite(ms)) return null;
  const ist = new Date(ms + 330 * 60 * 1000);
  const year = ist.getUTCFullYear();
  const month = ist.getUTCMonth() + 1;
  if (year < 2000 || year > 2100 || month < 1 || month > 12) return null;
  return { year, month };
}

export function computePendingUnitWriterClaimsSummary(
  writerApps: Array<Record<string, unknown>>,
  confirmedExportClaimIds: Set<string>,
  reconciledClaimIds: Set<string>,
  filters: { year?: number | 'all'; month?: number | 'all' } = {}
): {
  summary: PublicWriterPendingUnitSummary;
  years: number[];
  months: number[];
} {
  const yearFilter: number | 'all' =
    typeof filters.year === 'number' && Number.isFinite(filters.year) ? filters.year : 'all';
  const monthFilter: number | 'all' =
    typeof filters.month === 'number' && Number.isFinite(filters.month) ? filters.month : 'all';

  const seenGlobalClaimIds = new Set<string>();
  const yearsSet = new Set<number>();
  const monthsSet = new Set<number>();
  let count = 0;
  let totalAmount = 0;

  for (const app of writerApps) {
    if (!app || typeof app !== 'object') continue;
    const appId = String(app.id || '').trim();
    if (!appId) continue;

    const statusNorm = String(app.status || '').trim().toLowerCase();
    if (!ELIGIBLE_WRITER_UNIT_PENDING_STATUSES.has(statusNorm)) continue;

    const ym = extractIsoYearMonthIst(
      app.forwarded_at ??
        app.forwardedAt ??
        app.updated_at ??
        app.updatedAt ??
        app.created_at ??
        app.createdAt
    );

    const rawItems = Array.isArray(app.claim_items ?? app.claimItems)
      ? ((app.claim_items ?? app.claimItems) as unknown[])
      : [];
    const sourceItems =
      rawItems.length > 0
        ? rawItems
        : [
            {
              id: `${appId}-1`,
              cisfNo: app.cisf_no ?? app.cisfNo,
              amountClaimed: app.amount_claimed ?? app.amountClaimed,
            },
          ];

    const seenItemIdsInApp = new Set<string>();
    for (let idx = 0; idx < sourceItems.length; idx += 1) {
      const raw = sourceItems[idx];
      if (!raw || typeof raw !== 'object') continue;
      const obj = raw as Record<string, unknown>;
      const ord = idx + 1;
      const baseId = String(obj.id || `${appId}-${ord}`).trim() || `${appId}-${ord}`;
      const effectiveItemId = seenItemIdsInApp.has(baseId) ? `${baseId}-${ord}` : baseId;
      seenItemIdsInApp.add(effectiveItemId);

      const cisfNo = normalizeCisfNo(String(obj.cisfNo ?? obj.cisf_no ?? ''));
      const amountClaimed = roundCurrency(
        Math.max(0, Number(obj.amountClaimed ?? obj.amount_claimed ?? 0) || 0)
      );
      if (!cisfNo || amountClaimed <= 0) continue;

      const claimId = `${appId}::${effectiveItemId}`;
      if (seenGlobalClaimIds.has(claimId)) continue;
      seenGlobalClaimIds.add(claimId);

      if (confirmedExportClaimIds.has(claimId) || reconciledClaimIds.has(claimId)) {
        continue;
      }

      if (ym) {
        yearsSet.add(ym.year);
        if (yearFilter === 'all' || ym.year === yearFilter) {
          monthsSet.add(ym.month);
        }
      }

      if (yearFilter !== 'all' || monthFilter !== 'all') {
        if (!ym) continue;
        if (yearFilter !== 'all' && ym.year !== yearFilter) continue;
        if (monthFilter !== 'all' && ym.month !== monthFilter) continue;
      }

      count += 1;
      totalAmount = roundCurrency(totalAmount + amountClaimed);
    }
  }

  return {
    summary: { count, totalAmount },
    years: Array.from(yearsSet).sort((a, b) => b - a),
    months: Array.from(monthsSet).sort((a, b) => a - b),
  };
}

async function fetchPendingUnitWriterClaimsAnalytics(
  admin: SupabaseClient,
  hydrateItemsFn: (client: SupabaseClient, apps: Array<Record<string, unknown>>) => Promise<void>,
  filters: { year?: number | 'all'; month?: number | 'all' }
): Promise<{
  summary: PublicWriterPendingUnitSummary;
  years: number[];
  months: number[];
}> {
  const PAGE_SIZE = 1000;
  const ELIGIBLE_DB_STATUSES: WriterClaimStatus[] = ['Forwarded', 'Under Review', 'Accepted'];

  try {
    const loadEligibleApps = async (): Promise<Array<Record<string, unknown>>> => {
      const apps: Array<Record<string, unknown>> = [];
      let offset = 0;
      let tableMissing = false;

      while (true) {
        const { data, error } = await admin
          .from('writer_claims')
          .select(
            'id, status, claim_items, amount_claimed, cisf_no, forwarded_at, created_at, updated_at'
          )
          .in('status', ELIGIBLE_DB_STATUSES)
          .range(offset, offset + PAGE_SIZE - 1);

        if (error) {
          if (isMissingClaimTableError(error)) {
            tableMissing = true;
            break;
          }
          throw error;
        }

        const batch = (data || []) as Array<Record<string, unknown>>;
        apps.push(...batch);
        if (batch.length < PAGE_SIZE) break;
        offset += PAGE_SIZE;
      }

      if (tableMissing) {
        let wOffset = 0;
        while (true) {
          const { data: workRows, error: workErr } = await admin
            .from('user_work')
            .select('id, content, updated_at')
            .ilike('id', '__writer_claim__::%')
            .range(wOffset, wOffset + PAGE_SIZE - 1);
          if (workErr) throw workErr;
          const batch = (workRows || []) as Array<{
            id?: string;
            content?: Record<string, unknown>;
            updated_at?: string;
          }>;
          for (const w of batch) {
            const c = w.content;
            if (!c || typeof c !== 'object') continue;
            const status = String(c.status || '') as WriterClaimStatus;
            if (!ELIGIBLE_DB_STATUSES.includes(status)) continue;
            apps.push({
              id: c.id,
              status: c.status,
              claim_items: c.claimItems ?? c.claim_items,
              amount_claimed: c.amountClaimed ?? c.amount_claimed,
              cisf_no: c.cisfNo ?? c.cisf_no,
              forwarded_at: c.forwardedAt ?? c.forwarded_at,
              created_at: c.createdAt ?? c.created_at,
              updated_at: c.updatedAt ?? c.updated_at ?? w.updated_at,
            });
          }
          if (batch.length < PAGE_SIZE) break;
          wOffset += PAGE_SIZE;
        }
      }

      if (apps.length > 0) {
        await hydrateItemsFn(admin, apps);
      }
      return apps;
    };

    const loadConfirmedExportClaimIds = async (): Promise<Set<string>> => {
      const confirmed = new Set<string>();
      let offset = 0;
      let tableMissing = false;

      while (true) {
        const { data, error } = await admin
          .from('writer_exported_claims')
          .select('claim_id, import_status')
          .eq('import_status', 'confirmed')
          .range(offset, offset + PAGE_SIZE - 1);

        if (error) {
          if (isMissingClaimTableError(error)) {
            tableMissing = true;
            break;
          }
          throw error;
        }

        const batch = (data || []) as Array<{ claim_id?: string; import_status?: string }>;
        for (const row of batch) {
          const cid = String(row.claim_id || '').trim();
          if (cid && row.import_status === 'confirmed') {
            confirmed.add(cid);
          }
        }
        if (batch.length < PAGE_SIZE) break;
        offset += PAGE_SIZE;
      }

      if (tableMissing) {
        let wOffset = 0;
        const prefix = '__writer_export_claim__::';
        while (true) {
          const { data: workRows, error: workErr } = await admin
            .from('user_work')
            .select('id, content')
            .ilike('id', `${prefix}%`)
            .range(wOffset, wOffset + PAGE_SIZE - 1);
          if (workErr) break;
          const batch = (workRows || []) as Array<{
            id?: string;
            content?: Record<string, unknown>;
          }>;
          for (const w of batch) {
            const c = w.content || {};
            const importStatus = String(c.importStatus ?? c.import_status ?? '').trim();
            if (importStatus !== 'confirmed') continue;
            const rawId = String(w.id || '');
            const cid = String(
              c.claimId ??
                c.claim_id ??
                (rawId.startsWith(prefix) ? rawId.slice(prefix.length) : '')
            ).trim();
            if (cid) confirmed.add(cid);
          }
          if (batch.length < PAGE_SIZE) break;
          wOffset += PAGE_SIZE;
        }
      }

      return confirmed;
    };

    const loadReconciledClaimIds = async (): Promise<Set<string>> => {
      const reconciled = new Set<string>();
      let offset = 0;

      while (true) {
        const { data, error } = await admin
          .from('writer_claim_reconciliations')
          .select('claim_id')
          .range(offset, offset + PAGE_SIZE - 1);

        if (error) {
          if (isMissingClaimTableError(error)) {
            break;
          }
          throw error;
        }

        const batch = (data || []) as Array<{ claim_id?: string }>;
        for (const row of batch) {
          const cid = String(row.claim_id || '').trim();
          if (cid) reconciled.add(cid);
        }
        if (batch.length < PAGE_SIZE) break;
        offset += PAGE_SIZE;
      }

      return reconciled;
    };

    const [apps, confirmedIds, reconciledIds] = await Promise.all([
      loadEligibleApps(),
      loadConfirmedExportClaimIds(),
      loadReconciledClaimIds(),
    ]);

    return computePendingUnitWriterClaimsSummary(apps, confirmedIds, reconciledIds, filters);
  } catch (err) {
    console.warn(
      'Pending unit writer claims analytics skipped:',
      err instanceof Error ? err.message : 'Unexpected query error'
    );
    return {
      summary: { count: 0, totalAmount: 0 },
      years: [],
      months: [],
    };
  }
}

function extractClaimDisplayDateAndYear(
  remarks: string,
  createdAt?: string,
  updatedAt?: string
): { claimDate: string; claimYear: number | null } {
  const ym = extractRemarksDateYearMonth(remarks);
  if (ym && ym.year >= 2000 && ym.year <= 2100) {
    const dtMatch = remarks.match(/(?:^|[^a-z])dt\.?\s*[:\-]?\s*(\d{1,2})\.(\d{1,2})\.(\d{2}|\d{4})(?!\d|\.\d)/i);
    const formattedDate = dtMatch
      ? `${dtMatch[1].padStart(2, '0')}.${dtMatch[2].padStart(2, '0')}.${ym.year}`
      : String(createdAt || updatedAt || '').slice(0, 10);
    return { claimDate: formattedDate, claimYear: ym.year };
  }

  const tsRaw = String(createdAt || updatedAt || '').trim();
  const ms = Date.parse(tsRaw);
  if (Number.isFinite(ms)) {
    const d = new Date(ms);
    const yr = d.getUTCFullYear();
    return {
      claimDate: tsRaw,
      claimYear: yr >= 2000 && yr <= 2100 ? yr : null,
    };
  }
  return { claimDate: '-', claimYear: null };
}

export function buildCoyMedicalClaimStatusResponse(
  coy: CoyName,
  coyPersonnel: NominalRollEntry[],
  rawClaims: Array<Record<string, unknown>>,
  yearFilter: number | 'all' = 'all',
  latestImportCreatedAt: string | null = null
): CoyMedicalClaimStatusResponse {
  // Deduplicate Nominal Roll personnel strictly by canonical 9-digit CISF No.
  const personnelMap = new Map<string, NominalRollEntry>();
  const variantToCanonical = new Map<string, string>();
  for (const p of coyPersonnel) {
    const cleanCisf = normalizeCisfNineDigitsStrict(p.cisfNo);
    if (!cleanCisf) continue;
    if (!personnelMap.has(cleanCisf)) {
      personnelMap.set(cleanCisf, { ...p, cisfNo: cleanCisf, coy });
    }
    for (const v of buildCisfLookupVariants(cleanCisf)) {
      if (!variantToCanonical.has(v)) {
        variantToCanonical.set(v, cleanCisf);
      }
    }
  }

  // Deduplicate medical claims defensively by claim_key (never double-count)
  const dedupedClaims = new Map<string, Record<string, unknown>>();
  const anonymousClaims: Array<Record<string, unknown>> = [];
  for (const row of rawClaims) {
    const key = String(row.claim_key || row.id || '').trim();
    if (!key) {
      anonymousClaims.push(row);
      continue;
    }
    const existing = dedupedClaims.get(key);
    if (!existing) {
      dedupedClaims.set(key, row);
    } else {
      const prevTs = Date.parse(String(existing.updated_at || existing.created_at || '')) || 0;
      const nextTs = Date.parse(String(row.updated_at || row.created_at || '')) || 0;
      const prevPassed = Number(existing.amount_passed) || 0;
      const nextPassed = Number(row.amount_passed) || 0;
      if (nextTs > prevTs || (nextTs === prevTs && nextPassed > prevPassed)) {
        dedupedClaims.set(key, row);
      }
    }
  }

  const allUniqueClaims = [...dedupedClaims.values(), ...anonymousClaims];
  const yearsSet = new Set<number>();
  let latestMs = 0;

  if (latestImportCreatedAt) {
    const histMs = Date.parse(latestImportCreatedAt);
    if (Number.isFinite(histMs) && histMs > latestMs) latestMs = histMs;
  }

  const claimsByPersonnel = new Map<string, CoyMedicalClaimDetailItem[]>();

  for (const row of allUniqueClaims) {
    const norm = normalizeCisfNo(String(row.cisf_no_norm || row.cisf_no || ''));
    const canonicalCisf = variantToCanonical.get(norm);
    if (!canonicalCisf) continue;

    const remarks = String(row.remarks || '').trim();
    const override = String(row.claim_status_override || '').trim();
    const createdAt = String(row.created_at || '');
    const updatedAt = String(row.updated_at || createdAt || '');
    const rowMs = Date.parse(updatedAt || createdAt);
    if (Number.isFinite(rowMs) && rowMs > latestMs) latestMs = rowMs;

    const { claimDate, claimYear } = extractClaimDisplayDateAndYear(remarks, createdAt, updatedAt);
    if (claimYear !== null) {
      yearsSet.add(claimYear);
    }

    if (yearFilter !== 'all' && claimYear !== yearFilter) {
      continue;
    }

    const amountClaimed = roundCurrency(Math.max(0, Number(row.amount_claimed) || 0));
    const amountPassed = roundCurrency(Math.max(0, Number(row.amount_passed) || 0));
    const evalRes = evaluatePortalClaimStatusAndAmounts(amountClaimed, amountPassed, override, remarks);

    let detailStatus: CoyMedicalClaimDetailItem['status'];
    if (evalRes.claimStatus === 'Returned') {
      detailStatus = 'Returned';
    } else if (evalRes.claimStatus === 'Passed') {
      detailStatus = 'Passed';
    } else if (
      amountPassed <= 0 &&
      (override.toLowerCase() === 'under process' || /\bunder\s*(?:review|process|verification)\b/i.test(remarks))
    ) {
      detailStatus = 'Under Review';
    } else {
      detailStatus = 'Pending';
    }

    const remainingAmount =
      detailStatus === 'Returned'
        ? 0
        : roundCurrency(Math.max(0, amountClaimed - amountPassed));

    const detail: CoyMedicalClaimDetailItem = {
      id: String(row.id || row.claim_key || `${canonicalCisf}-${row.source_row || 0}`),
      subBillNo: String(row.sub_bill_no || row.claim_ref || '-').trim() || '-',
      hospitalName: String(row.hospital_name || '').trim() || '-',
      patientRelation: String(row.patient_relation || '').trim() || '-',
      amountClaimed,
      amountPassed,
      remainingAmount,
      status: detailStatus,
      claimDate,
      claimYear,
      remarks: remarks || '-',
    };

    const list = claimsByPersonnel.get(canonicalCisf) || [];
    list.push(detail);
    claimsByPersonnel.set(canonicalCisf, list);
  }

  let personnelWithClaims = 0;
  let totalMedicalClaims = 0;
  let activeMedicalClaims = 0;
  let totalClaimedPaise = 0;
  let totalPassedPaise = 0;
  let totalPendingPaise = 0;
  let totalReturnedClaims = 0;

  const personnelRows: CoyPersonnelClaimSummaryRow[] = [];

  for (const p of personnelMap.values()) {
    const pMs = Date.parse(String(p.updatedAt || ''));
    if (Number.isFinite(pMs) && pMs > latestMs) latestMs = pMs;

    const claims = claimsByPersonnel.get(p.cisfNo) || [];
    const returnedClaims = claims.filter((c) => c.status === 'Returned');
    const activeClaims = claims.filter((c) => c.status !== 'Returned');

    const claimedPaise = activeClaims.reduce((sum, c) => sum + toPaise(c.amountClaimed), 0);
    const passedPaise = activeClaims.reduce((sum, c) => sum + toPaise(c.amountPassed), 0);
    const pendingPaise = activeClaims.reduce((sum, c) => sum + toPaise(c.remainingAmount), 0);
    const claimedAmount = paiseToRupees(claimedPaise);
    const passedAmount = paiseToRupees(passedPaise);
    const pendingAmount = paiseToRupees(pendingPaise);

    let status: CoyPersonnelClaimStatus;
    if (claims.length === 0) {
      status = 'No Claims';
    } else if (activeClaims.length === 0 && returnedClaims.length > 0) {
      status = 'Returned';
    } else if (pendingPaise > 0) {
      const allUnderReview =
        passedPaise <= 0 && activeClaims.every((c) => c.status === 'Under Review');
      status = allUnderReview ? 'Under Review' : 'Pending';
    } else if (passedPaise > 0 || activeClaims.every((c) => c.status === 'Passed')) {
      status = 'Passed';
    } else {
      status = 'Pending';
    }

    if (claims.length > 0) personnelWithClaims += 1;
    totalMedicalClaims += claims.length;
    activeMedicalClaims += activeClaims.length;
    totalReturnedClaims += returnedClaims.length;
    totalClaimedPaise += claimedPaise;
    totalPassedPaise += passedPaise;
    totalPendingPaise += pendingPaise;

    personnelRows.push({
      cisfNo: p.cisfNo,
      rank: p.rank || '-',
      fullName: p.fullName || '-',
      coy,
      ...(p.isNewArrival ? { isNewArrival: true } : {}),
      totalClaims: claims.length,
      returnedClaimsCount: returnedClaims.length,
      claimedAmount,
      passedAmount,
      pendingAmount,
      status,
      claims,
    });
  }

  return {
    ok: true,
    coy,
    availableYears: Array.from(yearsSet).sort((a, b) => b - a),
    selectedYear: yearFilter,
    summary: {
      coy,
      totalCoyPersonnel: personnelRows.length,
      personnelWithClaims,
      totalMedicalClaims,
      activeMedicalClaims,
      totalClaimedAmount: paiseToRupees(totalClaimedPaise),
      totalPassedAmount: paiseToRupees(totalPassedPaise),
      totalPendingAmount: paiseToRupees(totalPendingPaise),
      totalReturnedClaims,
    },
    personnel: personnelRows,
    lastUpdated: latestMs > 0 ? new Date(latestMs).toISOString() : null,
  };
}

export function buildUnitMedicalClaimStatusResponse(
  unitPersonnel: NominalRollEntry[],
  rawClaims: Array<Record<string, unknown>>,
  yearFilter: number | 'all' = 'all',
  latestImportCreatedAt: string | null = null
): UnitMedicalClaimStatusResponse {
  // Deduplicate Nominal Roll personnel strictly by canonical 9-digit CISF No., preserving latest Coy mapping
  const personnelMap = new Map<string, NominalRollEntry & { coy: string }>();
  const variantToCanonical = new Map<string, string>();
  for (const p of unitPersonnel) {
    const cleanCisf = normalizeCisfNineDigitsStrict(p.cisfNo);
    if (!cleanCisf) continue;
    const resolvedCoy = resolveUnitPersonnelCoyLabel(p.coy);
    const existing = personnelMap.get(cleanCisf);
    if (!existing) {
      personnelMap.set(cleanCisf, { ...p, cisfNo: cleanCisf, coy: resolvedCoy });
    } else {
      const prevTs = Date.parse(String(existing.updatedAt || '')) || 0;
      const nextTs = Date.parse(String(p.updatedAt || '')) || 0;
      if (
        (existing.coy === 'Unassigned' && resolvedCoy !== 'Unassigned') ||
        (nextTs > prevTs && resolvedCoy !== 'Unassigned')
      ) {
        personnelMap.set(cleanCisf, { ...p, cisfNo: cleanCisf, coy: resolvedCoy });
      }
    }
    for (const v of buildCisfLookupVariants(cleanCisf)) {
      if (!variantToCanonical.has(v)) {
        variantToCanonical.set(v, cleanCisf);
      }
    }
  }

  // Deduplicate medical claims defensively by claim_key (never double-count)
  const dedupedClaims = new Map<string, Record<string, unknown>>();
  const anonymousClaims: Array<Record<string, unknown>> = [];
  for (const row of rawClaims) {
    const key = String(row.claim_key || row.id || '').trim();
    if (!key) {
      anonymousClaims.push(row);
      continue;
    }
    const existing = dedupedClaims.get(key);
    if (!existing) {
      dedupedClaims.set(key, row);
    } else {
      const prevTs = Date.parse(String(existing.updated_at || existing.created_at || '')) || 0;
      const nextTs = Date.parse(String(row.updated_at || row.created_at || '')) || 0;
      const prevPassed = Number(existing.amount_passed) || 0;
      const nextPassed = Number(row.amount_passed) || 0;
      if (nextTs > prevTs || (nextTs === prevTs && nextPassed > prevPassed)) {
        dedupedClaims.set(key, row);
      }
    }
  }

  const allUniqueClaims = [...dedupedClaims.values(), ...anonymousClaims];
  const yearsSet = new Set<number>();
  let latestMs = 0;

  if (latestImportCreatedAt) {
    const histMs = Date.parse(latestImportCreatedAt);
    if (Number.isFinite(histMs) && histMs > latestMs) latestMs = histMs;
  }

  const claimsByPersonnel = new Map<string, CoyMedicalClaimDetailItem[]>();

  for (const row of allUniqueClaims) {
    const norm = normalizeCisfNo(String(row.cisf_no_norm || row.cisf_no || ''));
    const canonicalCisf = variantToCanonical.get(norm);
    if (!canonicalCisf) continue;

    const remarks = String(row.remarks || '').trim();
    const override = String(row.claim_status_override || '').trim();
    const createdAt = String(row.created_at || '');
    const updatedAt = String(row.updated_at || createdAt || '');
    const rowMs = Date.parse(updatedAt || createdAt);
    if (Number.isFinite(rowMs) && rowMs > latestMs) latestMs = rowMs;

    const { claimDate, claimYear } = extractClaimDisplayDateAndYear(remarks, createdAt, updatedAt);
    if (claimYear !== null) {
      yearsSet.add(claimYear);
    }

    if (yearFilter !== 'all' && claimYear !== yearFilter) {
      continue;
    }

    const amountClaimed = roundCurrency(Math.max(0, Number(row.amount_claimed) || 0));
    const amountPassed = roundCurrency(Math.max(0, Number(row.amount_passed) || 0));
    const evalRes = evaluatePortalClaimStatusAndAmounts(amountClaimed, amountPassed, override, remarks);

    let detailStatus: CoyMedicalClaimDetailItem['status'];
    if (evalRes.claimStatus === 'Returned') {
      detailStatus = 'Returned';
    } else if (evalRes.claimStatus === 'Passed') {
      detailStatus = 'Passed';
    } else if (
      amountPassed <= 0 &&
      (override.toLowerCase() === 'under process' || /\bunder\s*(?:review|process|verification)\b/i.test(remarks))
    ) {
      detailStatus = 'Under Review';
    } else {
      detailStatus = 'Pending';
    }

    const remainingAmount =
      detailStatus === 'Returned'
        ? 0
        : roundCurrency(Math.max(0, amountClaimed - amountPassed));

    const detail: CoyMedicalClaimDetailItem = {
      id: String(row.id || row.claim_key || `${canonicalCisf}-${row.source_row || 0}`),
      subBillNo: String(row.sub_bill_no || row.claim_ref || '-').trim() || '-',
      hospitalName: String(row.hospital_name || '').trim() || '-',
      patientRelation: String(row.patient_relation || '').trim() || '-',
      amountClaimed,
      amountPassed,
      remainingAmount,
      status: detailStatus,
      claimDate,
      claimYear,
      remarks: remarks || '-',
    };

    const list = claimsByPersonnel.get(canonicalCisf) || [];
    list.push(detail);
    claimsByPersonnel.set(canonicalCisf, list);
  }

  let personnelWithClaims = 0;
  let totalMedicalClaims = 0;
  let activeMedicalClaims = 0;
  let totalClaimedPaise = 0;
  let totalPassedPaise = 0;
  let totalPendingPaise = 0;
  let totalReturnedClaims = 0;

  const coyPresence = new Set<string>();
  const personnelRows: CoyPersonnelClaimSummaryRow[] = [];

  for (const p of personnelMap.values()) {
    const pMs = Date.parse(String(p.updatedAt || ''));
    if (Number.isFinite(pMs) && pMs > latestMs) latestMs = pMs;

    const claims = claimsByPersonnel.get(p.cisfNo) || [];
    const returnedClaims = claims.filter((c) => c.status === 'Returned');
    const activeClaims = claims.filter((c) => c.status !== 'Returned');

    const claimedPaise = activeClaims.reduce((sum, c) => sum + toPaise(c.amountClaimed), 0);
    const passedPaise = activeClaims.reduce((sum, c) => sum + toPaise(c.amountPassed), 0);
    const pendingPaise = activeClaims.reduce((sum, c) => sum + toPaise(c.remainingAmount), 0);
    const claimedAmount = paiseToRupees(claimedPaise);
    const passedAmount = paiseToRupees(passedPaise);
    const pendingAmount = paiseToRupees(pendingPaise);

    let status: CoyPersonnelClaimStatus;
    if (claims.length === 0) {
      status = 'No Claims';
    } else if (activeClaims.length === 0 && returnedClaims.length > 0) {
      status = 'Returned';
    } else if (pendingPaise > 0) {
      const allUnderReview =
        passedPaise <= 0 && activeClaims.every((c) => c.status === 'Under Review');
      status = allUnderReview ? 'Under Review' : 'Pending';
    } else if (passedPaise > 0 || activeClaims.every((c) => c.status === 'Passed')) {
      status = 'Passed';
    } else {
      status = 'Pending';
    }

    if (claims.length > 0) personnelWithClaims += 1;
    totalMedicalClaims += claims.length;
    activeMedicalClaims += activeClaims.length;
    totalReturnedClaims += returnedClaims.length;
    totalClaimedPaise += claimedPaise;
    totalPassedPaise += passedPaise;
    totalPendingPaise += pendingPaise;

    coyPresence.add(p.coy);

    personnelRows.push({
      cisfNo: p.cisfNo,
      rank: p.rank || '-',
      fullName: p.fullName || '-',
      coy: p.coy,
      ...(p.isNewArrival ? { isNewArrival: true } : {}),
      totalClaims: claims.length,
      returnedClaimsCount: returnedClaims.length,
      claimedAmount,
      passedAmount,
      pendingAmount,
      status,
      claims,
    });
  }

  const canonicalOrderedCoys = (WRITER_COY_OPTIONS as readonly string[]).filter((c) =>
    coyPresence.has(c)
  );
  const canonicalSet = new Set<string>(WRITER_COY_OPTIONS as readonly string[]);
  const extraCoys = Array.from(coyPresence)
    .filter((c) => c !== 'Unassigned' && !canonicalSet.has(c))
    .sort((a, b) => a.localeCompare(b));
  const availableCoys = [
    ...canonicalOrderedCoys,
    ...extraCoys,
    ...(coyPresence.has('Unassigned') ? ['Unassigned'] : []),
  ];

  return {
    ok: true,
    availableCoys,
    availableYears: Array.from(yearsSet).sort((a, b) => b - a),
    selectedYear: yearFilter,
    summary: {
      totalUnitPersonnel: personnelRows.length,
      personnelWithClaims,
      totalMedicalClaims,
      activeMedicalClaims,
      totalClaimedAmount: paiseToRupees(totalClaimedPaise),
      totalPassedAmount: paiseToRupees(totalPassedPaise),
      totalPendingAmount: paiseToRupees(totalPendingPaise),
      totalReturnedClaims,
    },
    personnel: personnelRows,
    lastUpdated: latestMs > 0 ? new Date(latestMs).toISOString() : null,
  };
}


