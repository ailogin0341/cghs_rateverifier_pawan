import crypto from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Express, NextFunction, Request, Response } from 'express';
import {
  attachAdminRecoveryServer,
  isTokenRevokedForUser,
  registerPostResetSessionId,
} from './adminRecoveryServer.ts';
import { attachClaimPortalServer } from './claimPortalServer.ts';
import { attachMedicalFormsServer } from './medicalFormsServer.ts';
import { attachNominalRollServer, lookupNominalRollEntry } from './nominalRollServer.ts';
import { attachPortalMonitoringServer } from './portalMonitoringServer.ts';
import { attachPortalUpdatesServer } from './portalUpdatesServer.ts';
import { attachWriterExcelExportServer } from './writerExcelExportServer.ts';
import {
  isValidEmailFormat,
  isValidEmailOtp,
  PORTAL_ACCESS_DENIED_ERROR as SHARED_PORTAL_ACCESS_DENIED_ERROR,
  REGISTRATION_PENDING_MESSAGE,
  REGISTRATION_REJECTED_MESSAGE,
} from './src/utils/authz.ts';
import {
  computeEntryCeiling,
  computeEntryDeduction,
  computeEntryPayable,
  isEntryMedicineAllowed,
  resolveCghsOmReference,
  resolveEntryClassification,
  summarizeAuditEntries,
  validateAndNormalizeBillEntriesServer,
} from './src/utils/medicineAudit.ts';

export const VALID_WRITER_COYS = [
  'HQrs-Coy',
  'OPS-Coy',
  'A-Coy',
  'B-Coy',
  'C-Coy',
  'Tower-Coy',
] as const;

export type WriterCoy = (typeof VALID_WRITER_COYS)[number];

export interface ApprovalHistoryRecord {
  decision: 'approved' | 'rejected' | 'status_updated';
  by: string;
  at: string;
  remarks?: string;
}

export interface SupabaseAuthContext {
  uid: string;
  email: string;
  accessToken: string;
  profile: {
    id: string;
    username: string;
    fullName: string;
    email: string;
    mobile?: string;
    role: 'admin' | 'user' | 'writer';
    status: 'active' | 'inactive' | 'pending' | 'rejected';
    cisfNo?: string;
    rank?: string;
    coy?: WriterCoy | string;
    contactConsent?: boolean;
    rejectionRemarks?: string | null;
    approvalHistory?: ApprovalHistoryRecord[];
    mustChangePassword: boolean;
    registeredVia: 'self' | 'admin';
    reviewedAt?: string | null;
    reviewedBy?: string | null;
    lastLogin: string | null;
    createdAt: string;
  };
  client: SupabaseClient;
}

interface AuthedRequest extends Request {
  sbAuth?: SupabaseAuthContext;
}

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

function getSupabaseEnv() {
  const rawUrl = cleanEnvValue(
    process.env.SUPABASE_URL ||
      process.env.VITE_SUPABASE_URL ||
      process.env.NEXT_PUBLIC_SUPABASE_URL
  ).replace(/\/+$/, '');
  const url =
    rawUrl && !/^https?:\/\//i.test(rawUrl) ? `https://${rawUrl}` : rawUrl;
  const anonKey = cleanEnvValue(
    process.env.SUPABASE_ANON_KEY ||
      process.env.VITE_SUPABASE_ANON_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
      process.env.SUPABASE_PUBLISHABLE_KEY ||
      process.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
  );
  const serviceRoleKey = cleanEnvValue(
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
      process.env.SUPABASE_SECRET_KEY ||
      process.env.SUPABASE_SERVICE_KEY
  );
  const initialAdminEmail = cleanEnvValue(process.env.INITIAL_ADMIN_EMAIL).toLowerCase();
  return { url, anonKey, serviceRoleKey, initialAdminEmail };
}

function createAnonClient(url: string, anonKey: string): SupabaseClient {
  return createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function createUserClient(url: string, anonKey: string, accessToken: string): SupabaseClient {
  return createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
  });
}

function createAdminClient(url: string, serviceRoleKey: string): SupabaseClient | null {
  if (!url || !serviceRoleKey) return null;
  return createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function getBearer(req: Request): string {
  const header = req.headers.authorization || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

type ProfileApprovalStatus = 'active' | 'inactive' | 'pending' | 'rejected';

const WRITER_META_WORK_PREFIX = '__writer_meta__::';
const WRITER_CLAIM_WORK_PREFIX = '__writer_claim__::';
const WRITER_CLAIM_ITEMS_WORK_PREFIX = '__writer_claim_items__::';

function normalizeWriterCoy(raw: unknown): WriterCoy | null {
  const val = String(raw || '').trim();
  return (VALID_WRITER_COYS as readonly string[]).includes(val) ? (val as WriterCoy) : null;
}

function normalizeCisfNineDigits(raw: unknown): string | null {
  const cleaned = String(raw || '').replace(/\s+/g, '').trim();
  return /^\d{9}$/.test(cleaned) ? cleaned : null;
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
    msg.includes('constraint') ||
    msg.includes('check constraint') ||
    msg.includes('does not exist') ||
    msg.includes('schema cache')
  );
}

function parseApprovalHistory(raw: unknown): ApprovalHistoryRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: ApprovalHistoryRecord[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const decision =
      rec.decision === 'approved' || rec.decision === 'rejected' || rec.decision === 'status_updated'
        ? rec.decision
        : null;
    const by = typeof rec.by === 'string' ? rec.by.trim() : '';
    const at = typeof rec.at === 'string' ? rec.at.trim() : '';
    if (!decision || !by || !at) continue;
    const remarks = typeof rec.remarks === 'string' && rec.remarks.trim() ? rec.remarks.trim() : undefined;
    out.push({ decision, by, at, ...(remarks ? { remarks } : {}) });
  }
  return out;
}

async function loadWriterMetaMap(admin: SupabaseClient | null): Promise<Map<string, Record<string, unknown>>> {
  const map = new Map<string, Record<string, unknown>>();
  if (!admin) return map;
  try {
    const { data, error } = await admin
      .from('user_work')
      .select('id, user_id, content')
      .like('id', `${WRITER_META_WORK_PREFIX}%`);
    if (error || !Array.isArray(data)) return map;
    for (const row of data) {
      const uid = String((row as Record<string, unknown>).user_id || '').trim();
      const content = (row as Record<string, unknown>).content;
      if (uid && content && typeof content === 'object') {
        map.set(uid, content as Record<string, unknown>);
      }
    }
  } catch {
    // ignore fallback read errors
  }
  return map;
}

async function loadWriterMetaForUid(
  client: SupabaseClient | null,
  uid: string
): Promise<Record<string, unknown> | null> {
  if (!client || !uid) return null;
  try {
    const { data, error } = await client
      .from('user_work')
      .select('content')
      .eq('id', `${WRITER_META_WORK_PREFIX}${uid}`)
      .maybeSingle();
    if (error || !data || typeof data.content !== 'object' || !data.content) return null;
    return data.content as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function saveWriterMetaWorkBestEffort(
  writer: SupabaseClient | null,
  uid: string,
  meta: Record<string, unknown>
) {
  if (!writer || !uid) return;
  try {
    await writer.from('user_work').upsert(
      {
        id: `${WRITER_META_WORK_PREFIX}${uid}`,
        user_id: uid,
        title: '__WRITER_ACCOUNT_META__',
        content: meta,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'id' }
    );
  } catch {
    // non-fatal
  }
}

function mapProfileRow(
  row: Record<string, unknown>,
  fallbackMobile?: string,
  authApprovalMeta?: unknown,
  authUserMeta?: Record<string, unknown>,
  writerMetaFallback?: Record<string, unknown> | null
) {
  const rowMobile = typeof row.mobile === 'string' && row.mobile.trim() ? row.mobile.trim() : '';
  const workMobile =
    typeof writerMetaFallback?.mobile === 'string' && writerMetaFallback.mobile.trim()
      ? writerMetaFallback.mobile.trim()
      : '';
  const mobile = rowMobile || fallbackMobile || workMobile || '';
  const rawStatus = String(row.status || '').toLowerCase();
  const rowApproval = String(row.approval_status || '').toLowerCase();
  const metaApproval = String(
    authApprovalMeta ?? authUserMeta?.approval_status ?? writerMetaFallback?.approvalStatus ?? ''
  ).toLowerCase();
  const registeredVia = (row.registered_via === 'admin' ? 'admin' : 'self') as 'self' | 'admin';
  const lastLogin = typeof row.last_login === 'string' ? row.last_login : null;

  let status: ProfileApprovalStatus = 'inactive';
  if (rowApproval === 'pending' || rowApproval === 'rejected') {
    status = rowApproval;
  } else if (rawStatus === 'active') {
    status = 'active';
  } else if (rawStatus === 'pending') {
    status = 'pending';
  } else if (rawStatus === 'rejected') {
    status = 'rejected';
  } else if (rawStatus === 'inactive') {
    if (metaApproval === 'pending') {
      status = 'pending';
    } else if (metaApproval === 'rejected') {
      status = 'rejected';
    } else if (registeredVia === 'self' && !lastLogin && rowApproval !== 'approved' && metaApproval !== 'approved') {
      status = 'pending';
    } else {
      status = 'inactive';
    }
  }

  const rawRole = String(row.role || '').toLowerCase();
  const trustedWriterMetaRole = String(writerMetaFallback?.role || '').toLowerCase();
  const metaRole = (trustedWriterMetaRole || String(authUserMeta?.account_role || '')).toLowerCase();
  const role: 'admin' | 'user' | 'writer' =
    rawRole === 'admin'
      ? 'admin'
      : rawRole === 'writer' || metaRole === 'writer'
        ? 'writer'
        : 'user';

  const cisfNo =
    (typeof row.cisf_no === 'string' && row.cisf_no.trim()) ||
    (typeof writerMetaFallback?.cisfNo === 'string' && writerMetaFallback.cisfNo.trim()) ||
    (typeof authUserMeta?.cisf_no === 'string' && authUserMeta.cisf_no.trim()) ||
    '';
  const rank =
    (typeof row.rank === 'string' && row.rank.trim()) ||
    (typeof writerMetaFallback?.rank === 'string' && writerMetaFallback.rank.trim()) ||
    (typeof authUserMeta?.rank === 'string' && authUserMeta.rank.trim()) ||
    '';
  const coy =
    normalizeWriterCoy(row.coy) ||
    normalizeWriterCoy(writerMetaFallback?.coy) ||
    normalizeWriterCoy(authUserMeta?.coy) ||
    '';
  const contactConsent = Boolean(
    row.contact_consent ?? writerMetaFallback?.contactConsent ?? authUserMeta?.contact_consent
  );
  const rejectionRemarks =
    (typeof row.rejection_remarks === 'string' && row.rejection_remarks.trim()) ||
    (typeof writerMetaFallback?.rejectionRemarks === 'string' &&
      writerMetaFallback.rejectionRemarks.trim()) ||
    (typeof authUserMeta?.rejection_remarks === 'string' && authUserMeta.rejection_remarks.trim()) ||
    null;
  const rowHistory = parseApprovalHistory(row.approval_history);
  const workHistory = parseApprovalHistory(writerMetaFallback?.approvalHistory);
  const metaHistory = parseApprovalHistory(authUserMeta?.approval_history);
  const approvalHistory =
    rowHistory.length >= workHistory.length && rowHistory.length >= metaHistory.length
      ? rowHistory
      : workHistory.length >= metaHistory.length
        ? workHistory
        : metaHistory;

  const reviewedAt =
    (typeof row.reviewed_at === 'string' && row.reviewed_at) ||
    (typeof writerMetaFallback?.reviewedAt === 'string' && writerMetaFallback.reviewedAt) ||
    (typeof authUserMeta?.reviewed_at === 'string' && authUserMeta.reviewed_at) ||
    null;
  const reviewedBy =
    (typeof row.reviewed_by === 'string' && row.reviewed_by) ||
    (typeof writerMetaFallback?.reviewedBy === 'string' && writerMetaFallback.reviewedBy) ||
    (typeof authUserMeta?.reviewed_by === 'string' && authUserMeta.reviewed_by) ||
    null;

  return {
    id: String(row.id || ''),
    username: String(row.username || ''),
    fullName: String(row.full_name || row.username || 'User'),
    email: String(row.email || ''),
    ...(mobile ? { mobile } : {}),
    role,
    status,
    ...(cisfNo ? { cisfNo } : {}),
    ...(rank ? { rank } : {}),
    ...(coy ? { coy } : {}),
    ...(role === 'writer' || contactConsent ? { contactConsent } : {}),
    ...(rejectionRemarks ? { rejectionRemarks } : {}),
    ...(approvalHistory.length > 0 ? { approvalHistory } : {}),
    mustChangePassword: Boolean(row.must_change_password),
    registeredVia,
    reviewedAt,
    reviewedBy,
    lastLogin,
    createdAt: typeof row.created_at === 'string' ? row.created_at : new Date().toISOString(),
  };
}

async function setProfileApprovalStatusBestEffort(
  writer: SupabaseClient,
  admin: SupabaseClient | null,
  uid: string,
  targetStatus: ProfileApprovalStatus,
  reviewerUsername?: string,
  extraProfileUpdates: Record<string, unknown> = {},
  options?: {
    rejectionRemarks?: string | null;
    decision?: 'approved' | 'rejected' | 'status_updated';
  }
) {
  const approvalLabel =
    targetStatus === 'active'
      ? 'approved'
      : targetStatus === 'pending'
        ? 'pending'
        : targetStatus === 'rejected'
          ? 'rejected'
          : 'approved';
  const nowIso = new Date().toISOString();

  const { data: currentProf } = await writer
    .from('profiles')
    .select('*')
    .eq('id', uid)
    .maybeSingle();

  let existingAuthMeta: Record<string, unknown> = {};
  if (admin && uid) {
    try {
      const { data: existingAuth } = await admin.auth.admin.getUserById(uid);
      existingAuthMeta = (existingAuth?.user?.user_metadata || {}) as Record<string, unknown>;
    } catch {
      existingAuthMeta = {};
    }
  }
  const existingWorkMeta = await loadWriterMetaForUid(admin || writer, uid);

  const prevHistory =
    parseApprovalHistory(currentProf?.approval_history).length > 0
      ? parseApprovalHistory(currentProf?.approval_history)
      : parseApprovalHistory(existingWorkMeta?.approvalHistory).length > 0
        ? parseApprovalHistory(existingWorkMeta?.approvalHistory)
        : parseApprovalHistory(existingAuthMeta?.approval_history);

  const nextHistory = [...prevHistory];
  if (reviewerUsername && options?.decision) {
    nextHistory.push({
      decision: options.decision,
      by: reviewerUsername,
      at: nowIso,
      ...(options.rejectionRemarks ? { remarks: options.rejectionRemarks } : {}),
    });
  }

  const nextRejectionRemarks =
    options?.rejectionRemarks !== undefined
      ? options.rejectionRemarks || null
      : targetStatus === 'active'
        ? null
        : (currentProf?.rejection_remarks as string | null | undefined) ?? null;

  if (admin && uid) {
    try {
      await admin.auth.admin.updateUserById(uid, {
        ...(targetStatus === 'active' ? { email_confirm: true } : {}),
        user_metadata: {
          ...existingAuthMeta,
          approval_status: approvalLabel,
          ...(reviewerUsername ? { reviewed_at: nowIso, reviewed_by: reviewerUsername } : {}),
          ...(options?.rejectionRemarks !== undefined || targetStatus === 'active'
            ? { rejection_remarks: nextRejectionRemarks }
            : {}),
          ...(nextHistory.length > 0 ? { approval_history: nextHistory } : {}),
          ...(extraProfileUpdates.role ? { account_role: extraProfileUpdates.role } : {}),
          ...(extraProfileUpdates.coy !== undefined ? { coy: extraProfileUpdates.coy } : {}),
          ...(extraProfileUpdates.cisf_no !== undefined ? { cisf_no: extraProfileUpdates.cisf_no } : {}),
          ...(extraProfileUpdates.rank !== undefined ? { rank: extraProfileUpdates.rank } : {}),
        },
      });
    } catch {
      // ignore metadata sync error
    }
  }

  if (
    existingWorkMeta ||
    extraProfileUpdates.role === 'writer' ||
    String(currentProf?.role || '').toLowerCase() === 'writer' ||
    String(existingAuthMeta?.account_role || '').toLowerCase() === 'writer'
  ) {
    await saveWriterMetaWorkBestEffort(admin || writer, uid, {
      ...(existingWorkMeta || {}),
      role: String(
        extraProfileUpdates.role ||
          currentProf?.role ||
          existingAuthMeta?.account_role ||
          existingWorkMeta?.role ||
          'writer'
      ),
      ...(extraProfileUpdates.coy !== undefined ? { coy: extraProfileUpdates.coy } : {}),
      ...(extraProfileUpdates.cisf_no !== undefined ? { cisfNo: extraProfileUpdates.cisf_no } : {}),
      ...(extraProfileUpdates.rank !== undefined ? { rank: extraProfileUpdates.rank } : {}),
      approvalStatus: approvalLabel,
      reviewedAt: reviewerUsername ? nowIso : existingWorkMeta?.reviewedAt || null,
      reviewedBy: reviewerUsername || existingWorkMeta?.reviewedBy || null,
      rejectionRemarks: nextRejectionRemarks,
      approvalHistory: nextHistory,
    });
  }

  const richUpdate: Record<string, unknown> = {
    ...extraProfileUpdates,
    status: targetStatus,
    approval_status: approvalLabel,
    ...(reviewerUsername ? { reviewed_at: nowIso, reviewed_by: reviewerUsername } : {}),
    ...(options?.rejectionRemarks !== undefined || targetStatus === 'active'
      ? { rejection_remarks: nextRejectionRemarks }
      : {}),
    ...(nextHistory.length > 0 ? { approval_history: nextHistory } : {}),
  };

  const { data: richData, error: richErr } = await writer
    .from('profiles')
    .update(richUpdate)
    .eq('id', uid)
    .select('*')
    .maybeSingle();

  if (!richErr && richData) {
    return richData as Record<string, unknown>;
  }

  // Fallback for live databases where profiles_status_check, profiles_role_check, or new columns haven't been migrated yet
  const legacyStatus = targetStatus === 'active' ? 'active' : 'inactive';
  const legacyUpdate: Record<string, unknown> = {
    ...(typeof extraProfileUpdates.full_name === 'string'
      ? { full_name: extraProfileUpdates.full_name }
      : {}),
    ...(typeof extraProfileUpdates.email === 'string' ? { email: extraProfileUpdates.email } : {}),
    ...(extraProfileUpdates.role === 'admin' || extraProfileUpdates.role === 'user'
      ? { role: extraProfileUpdates.role }
      : extraProfileUpdates.role === 'writer'
        ? { role: 'user' }
        : {}),
    status: legacyStatus,
  };
  const { data: legacyData, error: legacyErr } = await writer
    .from('profiles')
    .update(legacyUpdate)
    .eq('id', uid)
    .select('*')
    .maybeSingle();

  if (legacyErr) throw legacyErr;
  return (legacyData || null) as Record<string, unknown> | null;
}

async function hasAnyAdmin(admin: SupabaseClient | null): Promise<{ known: boolean; exists: boolean }> {
  if (!admin) return { known: false, exists: true };
  try {
    const { count: roleCount, error: roleErr } = await admin
      .from('admin_roles')
      .select('id', { count: 'exact' })
      .limit(1);
    if (!roleErr) {
      if ((roleCount ?? 0) > 0) return { known: true, exists: true };
    }
  } catch {
    // admin_roles table may not be created yet
  }
  try {
    const { count: profCount, error: profErr } = await admin
      .from('profiles')
      .select('id', { count: 'exact' })
      .eq('role', 'admin')
      .limit(1);
    if (!profErr) {
      return { known: true, exists: (profCount ?? 0) > 0 };
    }
  } catch {
    // ignore
  }
  return { known: false, exists: true };
}

async function syncAdminRoleBestEffort(
  admin: SupabaseClient | null,
  uid: string,
  isAdmin: boolean
) {
  if (!admin || !uid) return;
  try {
    if (isAdmin) {
      await admin
        .from('admin_roles')
        .upsert({ user_id: uid, role: 'admin' }, { onConflict: 'user_id' });
    } else {
      await admin.from('admin_roles').delete().eq('user_id', uid);
    }
  } catch {
    // ignore if admin_roles table has not been migrated yet
  }
}

function normalizeMobileNumber(raw: string): string | null {
  const cleaned = String(raw || '').replace(/[\s\-().]/g, '');
  if (!cleaned) return null;
  if (/^[6-9]\d{9}$/.test(cleaned)) return `+91${cleaned}`;
  if (/^0[6-9]\d{9}$/.test(cleaned)) return `+91${cleaned.slice(1)}`;
  if (/^91[6-9]\d{9}$/.test(cleaned)) return `+${cleaned}`;
  if (/^\+[1-9]\d{7,14}$/.test(cleaned)) return cleaned;
  return null;
}

function getSmsConfig() {
  const textbeeKey = String(process.env.TEXTBEE_API_KEY || '').trim();
  const textbeeDeviceId = String(process.env.TEXTBEE_DEVICE_ID || '').trim();
  const authkeyKey = String(process.env.AUTHKEY_API_KEY || '').trim();
  const authkeySid = String(process.env.AUTHKEY_SID || '').trim();
  const fast2smsKey = String(process.env.FAST2SMS_API_KEY || '').trim();
  const twilioSid = String(process.env.TWILIO_ACCOUNT_SID || '').trim();
  const twilioToken = String(process.env.TWILIO_AUTH_TOKEN || '').trim();
  const twilioFrom = String(process.env.TWILIO_FROM_NUMBER || '').trim();
  const webhookUrl = String(process.env.SMS_WEBHOOK_URL || '').trim();
  const webhookSecret = String(process.env.SMS_WEBHOOK_SECRET || '').trim();

  if (textbeeKey) {
    return {
      configured: true,
      provider: 'textbee' as const,
      textbeeKey,
      textbeeDeviceId,
    };
  }
  if (authkeyKey) {
    return {
      configured: true,
      provider: 'authkey' as const,
      authkeyKey,
      authkeySid,
    };
  }
  if (fast2smsKey) {
    return { configured: true, provider: 'fast2sms' as const, fast2smsKey };
  }
  if (twilioSid && twilioToken && twilioFrom) {
    return {
      configured: true,
      provider: 'twilio' as const,
      twilioSid,
      twilioToken,
      twilioFrom,
    };
  }
  if (webhookUrl) {
    return {
      configured: true,
      provider: 'webhook' as const,
      webhookUrl,
      webhookSecret,
    };
  }
  return { configured: false, provider: null };
}

function getBrevoConfig() {
  const apiKey = String(process.env.BREVO_API_KEY || '').trim();
  const senderEmail = String(process.env.BREVO_SENDER_EMAIL || '').trim();
  if (apiKey && senderEmail) {
    return { configured: true, apiKey, senderEmail };
  }
  return { configured: false, apiKey: '', senderEmail: '' };
}

function isBlockedPrivateWebhookHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === 'localhost' || lower === '127.0.0.1' || lower === '::1') return true;
  if (/^10\./.test(lower) || /^192\.168\./.test(lower) || /^169\.254\./.test(lower)) return true;
  const m = lower.match(/^172\.(\d+)\./);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  return false;
}

async function sendOtpSms(normalizedMobile: string, otp: string): Promise<void> {
  const cfg = getSmsConfig();
  const textMessage = `Your CISF CGHS Rate Verifier password reset OTP is ${otp}. Valid for 5 minutes. Do not share this code.`;

  if (cfg.provider === 'textbee') {
    const endpoint = cfg.textbeeDeviceId
      ? `https://api.textbee.dev/api/v1/gateway/devices/${encodeURIComponent(cfg.textbeeDeviceId)}/send-sms`
      : 'https://api.textbee.dev/api/v1/gateway/send-sms';
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'x-api-key': cfg.textbeeKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        recipients: [normalizedMobile],
        message: textMessage,
      }),
    });
    if (!resp.ok) {
      throw new Error('TextBee SMS gateway rejected the OTP request.');
    }
    return;
  }

  if (cfg.provider === 'authkey') {
    const tenDigit = normalizedMobile.replace(/^\+91/, '').replace(/^\+/, '');
    const params = new URLSearchParams({
      authkey: cfg.authkeyKey,
      mobile: tenDigit,
      country_code: '91',
      ...(cfg.authkeySid ? { sid: cfg.authkeySid, otp } : { sms: textMessage }),
    });
    const resp = await fetch(`https://api.authkey.io/request?${params.toString()}`, {
      method: 'GET',
    });
    if (!resp.ok) {
      throw new Error('Authkey SMS gateway rejected the OTP request.');
    }
    return;
  }

  if (cfg.provider === 'fast2sms') {
    const tenDigit = normalizedMobile.replace(/^\+91/, '');
    const resp = await fetch('https://www.fast2sms.com/dev/bulkV2', {
      method: 'POST',
      headers: {
        authorization: cfg.fast2smsKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        route: 'otp',
        variables_values: otp,
        numbers: tenDigit,
      }),
    });
    if (!resp.ok) {
      throw new Error('SMS provider rejected the OTP request.');
    }
    return;
  }

  if (cfg.provider === 'twilio') {
    const authHeader = Buffer.from(`${cfg.twilioSid}:${cfg.twilioToken}`).toString('base64');
    const params = new URLSearchParams({
      To: normalizedMobile,
      From: cfg.twilioFrom,
      Body: textMessage,
    });
    const resp = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(cfg.twilioSid)}/Messages.json`,
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${authHeader}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: params.toString(),
      }
    );
    if (!resp.ok) {
      throw new Error('Twilio SMS delivery failed.');
    }
    return;
  }

  if (cfg.provider === 'webhook') {
    const parsed = new URL(cfg.webhookUrl);
    if (parsed.protocol !== 'https:' || isBlockedPrivateWebhookHost(parsed.hostname)) {
      throw new Error('Invalid SMS webhook URL configuration.');
    }
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (cfg.webhookSecret) {
      headers.Authorization = `Bearer ${cfg.webhookSecret}`;
    }
    const resp = await fetch(parsed.toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        mobile: normalizedMobile,
        otp,
        message: textMessage,
      }),
    });
    if (!resp.ok) {
      throw new Error('SMS webhook delivery failed.');
    }
    return;
  }

  throw new Error('No SMS OTP gateway is configured on the server.');
}

async function sendOtpEmailBrevo(recipientEmail: string, fullName: string, otp: string): Promise<void> {
  const brevo = getBrevoConfig();
  if (!brevo.configured) {
    throw new Error('Brevo email OTP gateway is not configured.');
  }
  const resp = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': brevo.apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      sender: { name: 'CISF CGHS Rate Verifier', email: brevo.senderEmail },
      to: [{ email: recipientEmail, name: fullName || recipientEmail }],
      subject: 'Password Reset OTP - CISF CGHS Rate Verifier',
      textContent: `Your 6-digit password reset OTP is: ${otp}. It expires in 5 minutes. Do not share this code with anyone.`,
    }),
  });
  if (!resp.ok) {
    throw new Error('Brevo email OTP delivery failed.');
  }
}

function getSafeAppRedirectUrl(req: Request): string | undefined {
  const envUrl = String(process.env.APP_URL || '').trim();
  if (envUrl) {
    try {
      const parsed = new URL(envUrl);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return parsed.origin;
      }
    } catch {
      // ignore invalid APP_URL
    }
  }
  const host = String(req.get('host') || '').trim();
  if (host && /^[a-zA-Z0-9.-]+(:\d+)?$/.test(host)) {
    const proto = host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https';
    return `${proto}://${host}`;
  }
  return undefined;
}

async function findActiveAccountByRegisteredMobile(
  admin: SupabaseClient,
  normalizedMobile: string,
  optionalIdentifier?: string
): Promise<{ uid: string; username: string; fullName: string; email: string; mobile: string } | null> {
  const cleanId = String(optionalIdentifier || '').trim();
  const { data: authUsersData } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
  const matchedUsers = (authUsersData?.users || []).filter((u) => {
    const metaMob = normalizeMobileNumber(String(u.user_metadata?.mobile || u.phone || ''));
    return metaMob === normalizedMobile;
  });

  let candidateUid = matchedUsers[0]?.id || '';
  let candidateMetaMob = candidateUid ? normalizedMobile : '';
  let candidateEmail = matchedUsers[0]?.email ? String(matchedUsers[0].email).toLowerCase() : '';

  if (!candidateUid) {
    try {
      const { data: profByMob } = await admin
        .from('profiles')
        .select('*')
        .eq('mobile', normalizedMobile)
        .maybeSingle();
      if (profByMob?.id) {
        candidateUid = String(profByMob.id);
        candidateMetaMob = normalizedMobile;
        candidateEmail = String(profByMob.email || '').toLowerCase();
      }
    } catch {
      // ignore if mobile column does not exist yet on profiles
    }
  }

  if (!candidateUid || revokedDeletedUids.has(candidateUid)) return null;

  const { data: profRow } = await admin
    .from('profiles')
    .select('*')
    .eq('id', candidateUid)
    .maybeSingle();

  if (!profRow || profRow.status !== 'active') return null;

  // Administrator accounts must recover via registered Email OTP only — never mobile recovery
  const rawProfRole = String(profRow.role || '').trim().toLowerCase();
  let isAdminAccount = rawProfRole === 'admin';
  if (!isAdminAccount) {
    try {
      const { data: adminRoleRow } = await admin
        .from('admin_roles')
        .select('role')
        .eq('user_id', candidateUid)
        .maybeSingle();
      if (adminRoleRow?.role === 'admin') {
        isAdminAccount = true;
      }
    } catch {
      // ignore if admin_roles table has not been migrated yet
    }
  }
  if (isAdminAccount) {
    return null;
  }

  const profUsername = String(profRow.username || '');
  const profEmail = String(profRow.email || candidateEmail || '').toLowerCase();
  if (cleanId) {
    const lowerId = cleanId.toLowerCase();
    if (profUsername.toLowerCase() !== lowerId && profEmail !== lowerId) {
      return null;
    }
  }

  return {
    uid: candidateUid,
    username: profUsername,
    fullName: String(profRow.full_name || profUsername || 'User'),
    email: profEmail,
    mobile: candidateMetaMob,
  };
}

async function findActiveAdminByEmail(
  admin: SupabaseClient,
  initialAdminEmail: string,
  rawEmail: string
): Promise<{ uid: string; username: string; fullName: string; authEmail: string } | null> {
  const targetEmail = String(rawEmail || '').trim().toLowerCase();
  if (!isValidEmailFormat(targetEmail)) return null;

  let candidateUid = '';
  let profRow: Record<string, unknown> | null = null;
  let authUser: { id: string; email?: string; user_metadata?: Record<string, unknown> } | null = null;

  try {
    const { data: profRows } = await admin
      .from('profiles')
      .select('*')
      .ilike('email', targetEmail)
      .limit(5);
    const matchedProf = Array.isArray(profRows)
      ? profRows.find((r) => String((r as Record<string, unknown>).email || '').trim().toLowerCase() === targetEmail)
      : null;
    if (matchedProf && typeof matchedProf === 'object' && (matchedProf as Record<string, unknown>).id) {
      profRow = matchedProf as Record<string, unknown>;
      candidateUid = String(profRow.id);
    }
  } catch {
    // ignore and try auth.users lookup below
  }

  if (candidateUid) {
    try {
      const { data: userRes } = await admin.auth.admin.getUserById(candidateUid);
      if (userRes?.user) {
        authUser = {
          id: userRes.user.id,
          email: userRes.user.email,
          user_metadata: (userRes.user.user_metadata || {}) as Record<string, unknown>,
        };
      }
    } catch {
      authUser = null;
    }
  }

  if (!authUser || String(authUser.email || '').trim().toLowerCase() !== targetEmail) {
    try {
      const { data: authUsersData } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
      const foundUser = (authUsersData?.users || []).find(
        (u) => String(u.email || '').trim().toLowerCase() === targetEmail
      );
      if (!foundUser) return null;
      candidateUid = foundUser.id;
      authUser = {
        id: foundUser.id,
        email: foundUser.email,
        user_metadata: (foundUser.user_metadata || {}) as Record<string, unknown>,
      };
      if (!profRow || String(profRow.id || '') !== candidateUid) {
        const { data: profById } = await admin
          .from('profiles')
          .select('*')
          .eq('id', candidateUid)
          .maybeSingle();
        profRow = (profById || null) as Record<string, unknown> | null;
      }
    } catch {
      return null;
    }
  }

  if (!candidateUid || !authUser || !profRow || revokedDeletedUids.has(candidateUid)) {
    return null;
  }

  const authEmail = String(authUser.email || '').trim();
  if (authEmail.toLowerCase() !== targetEmail) {
    return null;
  }

  const adminRoleResult = await admin
    .from('admin_roles')
    .select('role')
    .eq('user_id', candidateUid)
    .maybeSingle();

  const mapped = mapProfileRow(
    profRow,
    undefined,
    authUser.user_metadata?.approval_status,
    authUser.user_metadata,
    null
  );

  if (mapped.status !== 'active') {
    return null;
  }

  // Strictly enforce active Admin role in profiles + admin_roles; INITIAL_ADMIN_EMAIL never overrides inactive or demoted admins
  const effectiveRole = !adminRoleResult.error
    ? adminRoleResult.data?.role === 'admin' && mapped.role === 'admin'
      ? 'admin'
      : 'user'
    : mapped.role;

  if (effectiveRole !== 'admin') {
    return null;
  }

  return {
    uid: candidateUid,
    username: mapped.username,
    fullName: mapped.fullName,
    authEmail,
  };
}

async function findActiveAdminByUid(
  admin: SupabaseClient,
  uid: string
): Promise<{ uid: string; username: string; fullName: string; authEmail: string } | null> {
  if (!uid || revokedDeletedUids.has(uid)) return null;
  try {
    const [{ data: userRes }, { data: profRow }, adminRoleResult] = await Promise.all([
      admin.auth.admin.getUserById(uid),
      admin.from('profiles').select('*').eq('id', uid).maybeSingle(),
      admin.from('admin_roles').select('role').eq('user_id', uid).maybeSingle(),
    ]);
    const authEmail = String(userRes?.user?.email || '').trim();
    if (!userRes?.user || !profRow || !authEmail) return null;

    const authMeta = (userRes.user.user_metadata || {}) as Record<string, unknown>;
    const mapped = mapProfileRow(
      profRow as Record<string, unknown>,
      undefined,
      authMeta.approval_status,
      authMeta,
      null
    );
    if (mapped.status !== 'active') return null;

    const effectiveRole = !adminRoleResult.error
      ? adminRoleResult.data?.role === 'admin' && mapped.role === 'admin'
        ? 'admin'
        : 'user'
      : mapped.role;
    if (effectiveRole !== 'admin') return null;

    return {
      uid,
      username: mapped.username,
      fullName: mapped.fullName,
      authEmail,
    };
  } catch {
    return null;
  }
}

async function setProfileMobileBestEffort(
  admin: SupabaseClient | null,
  uid: string,
  normalizedMobile: string
) {
  if (!admin || !normalizedMobile) return;
  try {
    await admin.from('profiles').update({ mobile: normalizedMobile }).eq('id', uid);
  } catch {
    // profiles.mobile column may not be added yet; user_metadata.mobile still holds the verified number
  }
}

const MAX_RATE_LIMIT_MAP_SIZE = 5000;

interface RateWindowEntry {
  count: number;
  resetAt: number;
}

const loginIpRateWindow = new Map<string, RateWindowEntry>();
const loginFailTrackers = new Map<string, { fails: number; lockedUntil: number; updatedAt: number }>();
const registerIpRateWindow = new Map<string, RateWindowEntry>();
const refreshIpRateWindow = new Map<string, RateWindowEntry>();
const mobileVerifyRateWindow = new Map<string, RateWindowEntry>();

function pruneMapIfNeeded<V>(map: Map<string, V>, isExpired: (v: V, now: number) => boolean, now: number) {
  if (map.size < MAX_RATE_LIMIT_MAP_SIZE) return;
  for (const [k, v] of map.entries()) {
    if (isExpired(v, now)) map.delete(k);
  }
  if (map.size >= MAX_RATE_LIMIT_MAP_SIZE) {
    const excess = map.size - Math.floor(MAX_RATE_LIMIT_MAP_SIZE * 0.8);
    let removed = 0;
    for (const k of map.keys()) {
      map.delete(k);
      removed += 1;
      if (removed >= excess) break;
    }
  }
}

function getRequestIp(req: Request): string {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || String(req.ip || req.socket.remoteAddress || 'unknown');
}

function consumeIpRateLimit(
  map: Map<string, RateWindowEntry>,
  key: string,
  maxRequests: number,
  windowMs: number
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  pruneMapIfNeeded(map, (v, t) => v.resetAt <= t, now);
  const entry = map.get(key);
  if (!entry || entry.resetAt <= now) {
    map.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSec: 0 };
  }
  if (entry.count >= maxRequests) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
  }
  entry.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

let cachedAuthPolicy: { maxAttempts: number; lockoutMinutes: number; expiresAt: number } = {
  maxAttempts: 5,
  lockoutMinutes: 15,
  expiresAt: 0,
};

async function getLoginLockoutPolicy(admin: SupabaseClient | null): Promise<{ maxAttempts: number; lockoutMinutes: number }> {
  const now = Date.now();
  if (cachedAuthPolicy.expiresAt > now) {
    return { maxAttempts: cachedAuthPolicy.maxAttempts, lockoutMinutes: cachedAuthPolicy.lockoutMinutes };
  }
  if (admin) {
    try {
      const { data } = await admin
        .from('system_config')
        .select('max_attempts, lockout_duration')
        .eq('id', 1)
        .maybeSingle();
      if (data) {
        const maxAttempts = Math.min(20, Math.max(3, Number(data.max_attempts) || 5));
        const lockoutMinutes = Math.min(120, Math.max(5, Number(data.lockout_duration) || 15));
        cachedAuthPolicy = { maxAttempts, lockoutMinutes, expiresAt: now + 60_000 };
        return { maxAttempts, lockoutMinutes };
      }
    } catch {
      // fall through to defaults
    }
  }
  cachedAuthPolicy = { maxAttempts: 5, lockoutMinutes: 15, expiresAt: now + 30_000 };
  return { maxAttempts: 5, lockoutMinutes: 15 };
}

const EPHEMERAL_OTP_SIGNING_SECRET = crypto.randomBytes(32).toString('hex');

function getOtpSigningSecret(): string {
  return (
    cleanEnvValue(process.env.OTP_SECRET) ||
    cleanEnvValue(process.env.CLAIM_SESSION_SECRET) ||
    EPHEMERAL_OTP_SIGNING_SECRET
  );
}

function hashOtpChallenge(uid: string, mobile: string, otp: string): string {
  return crypto
    .createHmac('sha256', getOtpSigningSecret())
    .update(`${uid}:${mobile}:${otp}`)
    .digest('hex');
}

interface PendingOtpChallenge {
  uid: string;
  username: string;
  mobile: string;
  digest: string;
  expiresAt: number;
  attempts: number;
  lastSentAt: number;
}

const pendingPasswordOtps = new Map<string, PendingOtpChallenge>();
const otpIpRateWindow = new Map<string, RateWindowEntry>();

interface PendingMobileResetToken {
  uid: string;
  username: string;
  mobile: string;
  digest: string;
  expiresAt: number;
}

const pendingMobileResetTokens = new Map<string, PendingMobileResetToken>();
const resetIpRateWindow = new Map<string, RateWindowEntry>();

function hashMobileResetToken(uid: string, mobile: string, token: string): string {
  return crypto
    .createHmac('sha256', getOtpSigningSecret())
    .update(`mobile-reset:${uid}:${mobile}:${token}`)
    .digest('hex');
}

function isStrongPassword(password: string): string | null {
  if (password.length < 8) return 'Password must be at least 8 characters.';
  if (!/[A-Z]/.test(password)) return 'Password must include an uppercase letter.';
  if (!/[a-z]/.test(password)) return 'Password must include a lowercase letter.';
  if (!/[0-9]/.test(password)) return 'Password must include a number.';
  if (!/[!@#$%^&*(),.?":{}|<>_\-+=[\]\\/~`;]/.test(password)) {
    return 'Password must include a special character.';
  }
  return null;
}

function isSecretKeyFormat(key: string): boolean {
  if (!key) return false;
  if (key.startsWith('sb_secret_')) return true;
  if (key.split('.').length === 3) {
    try {
      const payload = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString('utf8')) as {
        role?: string;
      };
      return payload.role === 'service_role';
    } catch {
      return false;
    }
  }
  return false;
}

export function isSupabaseConfiguredOnServer(): boolean {
  const { url, anonKey } = getSupabaseEnv();
  return Boolean(url && anonKey && !isSecretKeyFormat(anonKey));
}

const revokedDeletedUids = new Set<string>();
const deletingSelfAccounts = new Set<string>();

async function resolveAuthenticatedContext(req: AuthedRequest, res: Response): Promise<boolean> {
  const { url, anonKey, serviceRoleKey } = getSupabaseEnv();
  if (!url || !anonKey || isSecretKeyFormat(anonKey)) {
    res.status(503).json({ error: 'Supabase is not configured.' });
    return false;
  }

  const token = getBearer(req);
  if (!token) {
    res.status(401).json({ error: 'Authentication required. Please sign in.' });
    return false;
  }

  try {
    const anon = createAnonClient(url, anonKey);
    const { data: userData, error: userErr } = await anon.auth.getUser(token);
    if (userErr || !userData.user) {
      res.status(401).json({ error: 'Session expired or invalid. Please sign in again.' });
      return false;
    }
    if (revokedDeletedUids.has(userData.user.id)) {
      res.status(401).json({ error: 'This account has been deleted and login access has been permanently revoked.' });
      return false;
    }

    const userClient = createUserClient(url, anonKey, token);
    const adminClient = createAdminClient(url, serviceRoleKey);
    const revokedByReset = await isTokenRevokedForUser(
      adminClient,
      userData.user.id,
      token,
      (userData.user.user_metadata || {}) as Record<string, unknown>
    );
    if (revokedByReset) {
      res.status(401).json({
        error: 'Your previous session was revoked after a security password reset. Please sign in again.',
        code: 'SESSION_REVOKED',
      });
      return false;
    }
    const reader = adminClient || userClient;

    const [profResult, adminRoleResult] = await Promise.all([
      reader.from('profiles').select('*').eq('id', userData.user.id).maybeSingle(),
      adminClient
        ? adminClient
            .from('admin_roles')
            .select('role')
            .eq('user_id', userData.user.id)
            .maybeSingle()
        : Promise.resolve({ data: null, error: { code: 'SKIP' } }),
    ]);

    const { data: profileRow, error: profErr } = profResult;
    if (profErr || !profileRow) {
      res.status(403).json({ error: 'User profile not found. Please register first.' });
      return false;
    }

    const writerMeta = await loadWriterMetaForUid(reader, userData.user.id);
    const metaMobile = normalizeMobileNumber(
      String(userData.user.user_metadata?.mobile || userData.user.phone || '')
    );
    const profile = mapProfileRow(
      profileRow as Record<string, unknown>,
      metaMobile || undefined,
      userData.user.user_metadata?.approval_status,
      (userData.user.user_metadata || {}) as Record<string, unknown>,
      writerMeta
    );

    if (adminClient && profile.role === 'admin' && !adminRoleResult.error) {
      profile.role = adminRoleResult.data?.role === 'admin' ? 'admin' : 'user';
    }

    if (profile.status !== 'active') {
      const denialMsg =
        profile.role === 'writer'
          ? profile.status === 'pending'
            ? 'Your Writer Registration is Pending Approval. Please contact your Unit Administration.'
            : profile.status === 'rejected'
              ? 'Your Writer Registration has been rejected. Please contact your Unit Administration.'
              : 'Your Writer Account is currently inactive. Please contact your Unit Administration.'
          : profile.status === 'pending'
            ? 'Your account is Pending Administrator Approval.'
            : profile.status === 'rejected'
              ? 'Your registration request was rejected by an Administrator.'
              : 'Account is inactive. Contact Administrator.';
      res.status(403).json({ error: denialMsg });
      return false;
    }

    req.sbAuth = {
      uid: userData.user.id,
      email: String(userData.user.email || profile.email),
      accessToken: token,
      profile,
      client: userClient,
    };
    return true;
  } catch {
    res.status(401).json({ error: 'Unable to verify authentication session.' });
    return false;
  }
}

export async function verifySupabaseSessionIfConfigured(
  req: AuthedRequest,
  res: Response,
  next: NextFunction
) {
  if (!isSupabaseConfiguredOnServer()) {
    next();
    return;
  }
  const ok = await resolveAuthenticatedContext(req, res);
  if (ok) next();
}

export function attachSupabaseServer(app: Express) {
  app.get('/api/supabase/status', async (_req: Request, res: Response) => {
    const { url, anonKey, serviceRoleKey } = getSupabaseEnv();
    const sms = getSmsConfig();
    const brevo = getBrevoConfig();
    const otpChannel = sms.configured
      ? 'sms'
      : brevo.configured
        ? 'email_otp'
        : 'supabase_recovery';

    const anonIsSecret = isSecretKeyFormat(anonKey);
    const serviceIsPublishable = serviceRoleKey.startsWith('sb_publishable_');
    const safeAnonKey = anonIsSecret ? '' : anonKey;
    const enabled = Boolean(url && safeAnonKey);
    const effectiveServiceKey = anonIsSecret && serviceIsPublishable ? '' : serviceRoleKey;
    const admin = enabled && effectiveServiceKey ? createAdminClient(url, effectiveServiceKey) : null;
    const adminCheck = enabled && admin ? await hasAnyAdmin(admin) : { known: false, exists: true };
    const missingEnvVars: string[] = [];
    if (!url) missingEnvVars.push('SUPABASE_URL');
    if (!anonKey) missingEnvVars.push('SUPABASE_ANON_KEY');
    if (!serviceRoleKey) missingEnvVars.push('SUPABASE_SERVICE_ROLE_KEY');

    res.json({
      enabled,
      isProduction: process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL),
      hasServiceRole: Boolean(serviceRoleKey),
      keysSwapped: Boolean(anonIsSecret && serviceIsPublishable),
      anonIsSecretOnly: Boolean(anonIsSecret && !serviceIsPublishable),
      missingEnvVars,
      url: enabled ? url : '',
      anonKey: enabled ? safeAnonKey : '',
      needsInitialAdmin: Boolean(enabled && admin && adminCheck.known && !adminCheck.exists),
      smsConfigured: sms.configured,
      otpChannel,
    });
  });

  const requireSupabaseConfigured = (_req: Request, res: Response, next: NextFunction) => {
    const { url, anonKey } = getSupabaseEnv();
    if (!url || !anonKey) {
      res.status(500).json({
        error:
          'Supabase is not configured yet. Add SUPABASE_URL and SUPABASE_ANON_KEY in Settings > Secrets.',
      });
      return;
    }
    next();
  };

  const requireSupabaseAuth = async (req: AuthedRequest, res: Response, next: NextFunction) => {
    const ok = await resolveAuthenticatedContext(req, res);
    if (ok) next();
  };

  const requireAdminRole = (req: AuthedRequest, res: Response, next: NextFunction) => {
    if (!req.sbAuth || req.sbAuth.profile.role !== 'admin') {
      res.status(403).json({ error: 'Administrator privileges required.' });
      return;
    }
    next();
  };

  const rejectWriterRole = (req: AuthedRequest, res: Response, next: NextFunction) => {
    if (!req.sbAuth || req.sbAuth.profile.role === 'writer') {
      res.status(403).json({ error: 'Access denied for Writer accounts.' });
      return;
    }
    next();
  };

  const requireUnitStaffRole = (req: AuthedRequest, res: Response, next: NextFunction) => {
    if (!req.sbAuth || (req.sbAuth.profile.role !== 'admin' && req.sbAuth.profile.role !== 'user')) {
      res.status(403).json({ error: 'Unit Administration or User privileges required.' });
      return;
    }
    next();
  };

  app.get('/api/supabase/health', requireSupabaseAuth, requireAdminRole, async (_req: Request, res: Response) => {
    const { url, anonKey, serviceRoleKey } = getSupabaseEnv();
    if (!url || !anonKey) {
      res.status(503).json({
        connected: false,
        error: 'Supabase secrets are not configured.',
      });
      return;
    }

    const adminClient = createAdminClient(url, serviceRoleKey);
    const anonClient = createAnonClient(url, anonKey);
    const inspectKeyMeta = (key: string) => {
      if (!key) return { present: false };
      const isJwt = key.split('.').length === 3;
      if (isJwt) {
        try {
          const payload = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString('utf8')) as {
            role?: string;
            ref?: string;
          };
          const urlRef = (() => {
            try {
              return new URL(url).hostname.split('.')[0] || '';
            } catch {
              return '';
            }
          })();
          return {
            present: true,
            format: 'jwt',
            role: payload.role || 'unknown',
            refMatchesUrl: Boolean(urlRef && payload.ref === urlRef),
          };
        } catch {
          return { present: true, format: 'jwt_invalid' };
        }
      }
      if (key.startsWith('sb_secret_')) return { present: true, format: 'sb_secret' };
      if (key.startsWith('sb_publishable_')) return { present: true, format: 'sb_publishable' };
      return { present: true, format: 'other' };
    };

    const anonIsSecret = isSecretKeyFormat(anonKey);
    const serviceIsPublishable = serviceRoleKey.startsWith('sb_publishable_');
    const keysSwapped = Boolean(anonIsSecret && serviceIsPublishable);

    let serviceRoleValid = false;
    let serviceRoleError: string | undefined;
    if (adminClient) {
      try {
        const { error: listErr } = await adminClient.auth.admin.listUsers({ page: 1, perPage: 1 });
        serviceRoleValid = !listErr;
        if (listErr) {
          serviceRoleError = 'Service role key verification failed.';
        }
      } catch {
        serviceRoleValid = false;
        serviceRoleError = 'Service role check failed.';
      }
    }

    const client = serviceRoleValid && adminClient ? adminClient : anonClient;
    const tableNames = [
      'profiles',
      'admin_roles',
      'user_work',
      'cghs_rates',
      'bills',
      'user_drafts',
      'import_history',
      'system_config',
      'audit_logs',
      'login_history',
      'medical_claims',
      'claim_import_history',
    ] as const;

    const tables: Record<string, { ok: boolean; count?: number | null; error?: string }> = {};
    for (const table of tableNames) {
      try {
        const { count, error } = await client
          .from(table)
          .select('*', { count: 'exact' })
          .limit(0);
        if (error) {
          tables[table] = { ok: false, error: `Query failed (${error.code || 'unknown'})` };
        } else {
          tables[table] = { ok: true, count: count ?? 0 };
        }
      } catch {
        tables[table] = { ok: false, error: 'Query failed' };
      }
    }

    let resolveEmailRpcOk = false;
    let resolveEmailRpcError: string | undefined;
    try {
      const { error } = await anonClient.rpc('resolve_login_email', {
        p_identifier: '__healthcheck_probe__',
      });
      if (error) {
        resolveEmailRpcError = 'RPC probe failed';
      } else {
        resolveEmailRpcOk = true;
      }
    } catch {
      resolveEmailRpcError = 'RPC failed';
    }

    const coreTablesOk = (
      ['profiles', 'cghs_rates', 'bills', 'user_drafts', 'import_history', 'system_config', 'audit_logs', 'login_history'] as const
    ).every((t) => tables[t]?.ok);

    res.status(coreTablesOk ? 200 : 500).json({
      connected: coreTablesOk,
      hasServiceRole: Boolean(serviceRoleKey),
      serviceRoleValid,
      keysSwapped,
      ...(serviceRoleError ? { serviceRoleError } : {}),
      keyDiagnostics: {
        anonKey: inspectKeyMeta(anonKey),
        serviceRoleKey: inspectKeyMeta(serviceRoleKey),
      },
      tables,
      storage: {
        enabled: false,
        mode: 'text-only-ocr',
      },
      resolveEmailRpc: { ok: resolveEmailRpcOk, ...(resolveEmailRpcError ? { error: resolveEmailRpcError } : {}) },
    });
  });

  // ---------- ONE-TIME INITIAL ADMIN SETUP ----------
  app.post('/api/supabase/auth/setup-admin', requireSupabaseConfigured, async (req: Request, res: Response) => {
    const ipLimit = consumeIpRateLimit(registerIpRateWindow, `setup:${getRequestIp(req)}`, 10, 15 * 60 * 1000);
    if (!ipLimit.allowed) {
      res.status(429).json({ error: 'Too many setup attempts. Please wait and try again.' });
      return;
    }

    const { url, anonKey, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(503).json({
        error: 'SUPABASE_SERVICE_ROLE_KEY is required for initial Administrator setup.',
      });
      return;
    }

    try {
      const adminCheck = await hasAnyAdmin(admin);
      if (!adminCheck.known) {
        res.status(503).json({
          error: 'Could not verify database status. Run supabase_schema.sql and verify SUPABASE_SERVICE_ROLE_KEY first.',
        });
        return;
      }
      if (adminCheck.exists) {
        res.status(403).json({
          error: 'Initial Administrator account already exists. Unauthorized admin creation is blocked.',
        });
        return;
      }

      const { fullName, username, email, mobile, password } = req.body as {
        fullName?: string;
        username?: string;
        email?: string;
        mobile?: string;
        password?: string;
      };

      const cleanName = String(fullName || '').trim();
      const cleanUsername = String(username || '').trim();
      const cleanEmail = String(email || '').trim().toLowerCase();
      const normalizedMobile = normalizeMobileNumber(String(mobile || ''));
      const rawPassword = String(password || '');

      if (!cleanName || !cleanUsername || !cleanEmail || !normalizedMobile || !rawPassword) {
        res.status(400).json({
          error: 'Full name, username, email, mobile number, and password are required.',
        });
        return;
      }
      if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(cleanUsername)) {
        res.status(400).json({
          error: 'Username must be 3-32 characters (letters, numbers, ., _, -).',
        });
        return;
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        res.status(400).json({ error: 'Enter a valid email address.' });
        return;
      }
      const pwdErr = isStrongPassword(rawPassword);
      if (pwdErr) {
        res.status(400).json({ error: pwdErr });
        return;
      }

      const { data: created, error: createErr } = await admin.auth.admin.createUser({
        email: cleanEmail,
        password: rawPassword,
        email_confirm: true,
        user_metadata: {
          username: cleanUsername,
          full_name: cleanName,
          mobile: normalizedMobile,
        },
      });
      if (createErr || !created.user) {
        console.error('Setup admin createUser error:', createErr);
        res.status(400).json({ error: 'Unable to create Administrator account. Verify input fields and try again.' });
        return;
      }

      const { data: profileRow, error: profErr } = await admin
        .from('profiles')
        .upsert(
          {
            id: created.user.id,
            username: cleanUsername,
            full_name: cleanName,
            email: cleanEmail,
            role: 'admin',
            status: 'active',
            registered_via: 'admin',
          },
          { onConflict: 'id' }
        )
        .select('*')
        .maybeSingle();

      if (profErr || !profileRow) {
        console.error('Setup admin profile upsert error:', profErr);
        res.status(500).json({ error: 'Failed to save admin profile.' });
        return;
      }

      await setProfileMobileBestEffort(admin, created.user.id, normalizedMobile);
      await syncAdminRoleBestEffort(admin, created.user.id, true);

      const anon = createAnonClient(url, anonKey);
      const { data: loginData } = await anon.auth.signInWithPassword({
        email: cleanEmail,
        password: rawPassword,
      });

      await admin.from('audit_logs').insert({
        user_id: created.user.id,
        username: cleanUsername,
        action: 'ADMIN_INITIAL_SETUP',
        details: `One-time initial Administrator account ${cleanUsername} created`,
        device: 'Web Browser',
      });

      res.json({
        ok: true,
        accessToken: loginData.session?.access_token || '',
        refreshToken: loginData.session?.refresh_token || '',
        expiresAt: loginData.session?.expires_at || 0,
        user: mapProfileRow(profileRow as Record<string, unknown>, normalizedMobile),
      });
    } catch (err) {
      console.error('Initial admin setup error:', err);
      res.status(500).json({ error: 'Failed to complete initial Administrator setup.' });
    }
  });

  // ---------- AUTH ROUTES ----------
  app.post('/api/supabase/auth/register', requireSupabaseConfigured, async (req: Request, res: Response) => {
    const ipLimit = consumeIpRateLimit(registerIpRateWindow, `reg:${getRequestIp(req)}`, 10, 15 * 60 * 1000);
    if (!ipLimit.allowed) {
      res.status(429).json({
        error: `Too many registration requests. Please try again after ${Math.ceil(ipLimit.retryAfterSec / 60)} minute(s).`,
      });
      return;
    }

    const { url, anonKey, serviceRoleKey, initialAdminEmail } = getSupabaseEnv();
    const { fullName, username, email, mobile, password } = req.body as {
      fullName?: string;
      username?: string;
      email?: string;
      mobile?: string;
      password?: string;
    };

    const cleanName = String(fullName || '').trim();
    const cleanUsername = String(username || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    const normalizedMobile = normalizeMobileNumber(String(mobile || ''));
    const rawPassword = String(password || '');

    if (!cleanName || !cleanUsername || !cleanEmail || !mobile || !rawPassword) {
      res.status(400).json({
        error: 'Full name, username, email, mobile number, and password are required.',
      });
      return;
    }
    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(cleanUsername)) {
      res.status(400).json({
        error: 'Username must be 3-32 characters (letters, numbers, ., _, -).',
      });
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      res.status(400).json({ error: 'Enter a valid email address.' });
      return;
    }
    if (!normalizedMobile) {
      res.status(400).json({
        error: 'Enter a valid 10-digit Indian mobile number (or E.164 format like +919876543210).',
      });
      return;
    }
    const pwdErr = isStrongPassword(rawPassword);
    if (pwdErr) {
      res.status(400).json({ error: pwdErr });
      return;
    }

    const anon = createAnonClient(url, anonKey);
    const admin = createAdminClient(url, serviceRoleKey);

    try {
      let createdUserId = '';
      let needsEmailConfirm = false;

      if (admin) {
        const { data: existingUsername } = await admin
          .from('profiles')
          .select('id')
          .ilike('username', cleanUsername)
          .maybeSingle();
        if (existingUsername) {
          res.status(409).json({ error: 'Username already exists. Choose a different username.' });
          return;
        }
        const { data: authUsersData } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
        const existingEmail = (authUsersData?.users || []).some(
          (u) => String(u.email || '').toLowerCase() === cleanEmail
        );
        if (existingEmail) {
          res.status(409).json({
            error: 'An account with this email already exists. Please sign in instead.',
          });
          return;
        }
        const duplicateMobile = (authUsersData?.users || []).some((u) => {
          const metaMob = normalizeMobileNumber(String(u.user_metadata?.mobile || u.phone || ''));
          return metaMob === normalizedMobile;
        });
        if (duplicateMobile) {
          res.status(409).json({
            error: 'This mobile number is already registered with another account.',
          });
          return;
        }

        const { data: created, error: createErr } = await admin.auth.admin.createUser({
          email: cleanEmail,
          password: rawPassword,
          email_confirm: true,
          user_metadata: {
            username: cleanUsername,
            full_name: cleanName,
            mobile: normalizedMobile,
            approval_status: 'pending',
          },
        });
        if (createErr || !created.user) {
          console.error('Register createUser error:', createErr);
          res.status(400).json({ error: 'Unable to create account with provided details.' });
          return;
        }
        createdUserId = created.user.id;
      } else {
        const { data: signUpData, error: signUpErr } = await anon.auth.signUp({
          email: cleanEmail,
          password: rawPassword,
          options: {
            data: {
              username: cleanUsername,
              full_name: cleanName,
              mobile: normalizedMobile,
              approval_status: 'pending',
            },
          },
        });

        if (signUpErr) {
          console.error('Register signUp error:', signUpErr);
          res.status(400).json({ error: 'Unable to register account. Check inputs or sign in if already registered.' });
          return;
        }
        if (!signUpData.user) {
          res.status(400).json({ error: 'Unable to create account. Please try again.' });
          return;
        }
        if (Array.isArray(signUpData.user.identities) && signUpData.user.identities.length === 0) {
          res.status(409).json({
            error: 'An account with this email already exists. Please sign in instead.',
          });
          return;
        }
        createdUserId = signUpData.user.id;
        needsEmailConfirm = !signUpData.session;
      }

      await setProfileMobileBestEffort(admin, createdUserId, normalizedMobile);

      // Promote to active admin ONLY if INITIAL_ADMIN_EMAIL matches and no admin exists yet
      let promotedAsInitialAdmin = false;
      if (admin) {
        const adminCheck = await hasAnyAdmin(admin);
        const shouldPromote = adminCheck.known && !adminCheck.exists && Boolean(initialAdminEmail && cleanEmail === initialAdminEmail);
        if (shouldPromote) {
          promotedAsInitialAdmin = true;
          await admin
            .from('profiles')
            .upsert(
              {
                id: createdUserId,
                username: cleanUsername,
                full_name: cleanName,
                email: cleanEmail,
                role: 'admin',
                status: 'active',
                registered_via: 'admin',
              },
              { onConflict: 'id' }
            );
          await setProfileApprovalStatusBestEffort(admin, admin, createdUserId, 'active');
          await setProfileMobileBestEffort(admin, createdUserId, normalizedMobile);
          await syncAdminRoleBestEffort(admin, createdUserId, true);
        } else {
          // Ensure every newly self-registered account always starts with Pending Approval status
          await admin
            .from('profiles')
            .upsert(
              {
                id: createdUserId,
                username: cleanUsername,
                full_name: cleanName,
                email: cleanEmail,
                role: 'user',
                status: 'inactive',
                registered_via: 'self',
              },
              { onConflict: 'id' }
            );
          await setProfileApprovalStatusBestEffort(admin, admin, createdUserId, 'pending');
          await setProfileMobileBestEffort(admin, createdUserId, normalizedMobile);
        }
      }

      if (admin && !promotedAsInitialAdmin) {
        await admin.from('audit_logs').insert({
          user_id: createdUserId,
          username: cleanUsername,
          action: 'USER_REGISTER_PENDING',
          details: `New registration request submitted by ${cleanUsername} (Pending Admin Approval)`,
          device: 'Web Browser',
        });
      }

      res.json({
        ok: true,
        needsEmailConfirm,
        requireApproval: !promotedAsInitialAdmin,
        approvalStatus: promotedAsInitialAdmin ? 'approved' : 'pending',
        message: promotedAsInitialAdmin
          ? 'Initial Administrator account registered! You can now sign in.'
          : 'Registration submitted! Your account is Pending Administrator Approval. You cannot sign in until an Administrator approves your request.',
      });
    } catch (err) {
      console.error('Supabase register error:', err);
      res.status(500).json({ error: 'Failed to register user account.' });
    }
  });

  // ---------- WRITER REGISTRATION ----------
  app.post('/api/supabase/auth/register-writer', requireSupabaseConfigured, async (req: Request, res: Response) => {
    const ipLimit = consumeIpRateLimit(registerIpRateWindow, `regw:${getRequestIp(req)}`, 10, 15 * 60 * 1000);
    if (!ipLimit.allowed) {
      res.status(429).json({
        error: `Too many registration requests. Please try again after ${Math.ceil(ipLimit.retryAfterSec / 60)} minute(s).`,
      });
      return;
    }

    const { url, anonKey, serviceRoleKey } = getSupabaseEnv();
    const {
      cisfNo,
      rank,
      fullName,
      coy,
      mobile,
      email,
      username,
      password,
      confirmPassword,
      contactConsent,
    } = req.body as {
      cisfNo?: string;
      rank?: string;
      fullName?: string;
      coy?: string;
      mobile?: string;
      email?: string;
      username?: string;
      password?: string;
      confirmPassword?: string;
      contactConsent?: boolean;
    };

    const cleanCisfNo = normalizeCisfNineDigits(cisfNo);
    const cleanRank = String(rank || '').trim();
    const cleanName = String(fullName || '').trim();
    const cleanCoy = normalizeWriterCoy(coy);
    const normalizedMobile = normalizeMobileNumber(String(mobile || ''));
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanUsername = String(username || '').trim();
    const rawPassword = String(password || '');
    const rawConfirm = String(confirmPassword || '');

    if (!cleanCisfNo) {
      res.status(400).json({ error: 'CISF Number must be an exact 9-digit number.' });
      return;
    }
    if (!cleanRank || cleanRank.length < 2) {
      res.status(400).json({ error: 'Rank is required.' });
      return;
    }
    if (!cleanName || cleanName.length < 2) {
      res.status(400).json({ error: 'Full Name is required.' });
      return;
    }
    if (!cleanCoy) {
      res.status(400).json({
        error: 'Coy must be selected from HQrs-Coy, OPS-Coy, A-Coy, B-Coy, C-Coy, or Tower-Coy.',
      });
      return;
    }
    if (!normalizedMobile) {
      res.status(400).json({
        error: 'Enter a valid 10-digit Indian mobile number (or E.164 format like +919876543210).',
      });
      return;
    }
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      res.status(400).json({ error: 'Enter a valid email address.' });
      return;
    }
    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(cleanUsername)) {
      res.status(400).json({
        error: 'Username must be 3-32 characters (letters, numbers, ., _, -).',
      });
      return;
    }
    const pwdErr = isStrongPassword(rawPassword);
    if (pwdErr) {
      res.status(400).json({ error: pwdErr });
      return;
    }
    if (rawConfirm && rawPassword !== rawConfirm) {
      res.status(400).json({ error: 'Password and confirm password do not match.' });
      return;
    }
    if (contactConsent !== true) {
      res.status(400).json({
        error:
          'You must accept the consent notice confirming your Name, Coy, and Mobile Number will be displayed on the Home Page after approval.',
      });
      return;
    }

    const anon = createAnonClient(url, anonKey);
    const admin = createAdminClient(url, serviceRoleKey);

    try {
      let createdUserId = '';
      let needsEmailConfirm = false;

      if (admin) {
        const [{ data: existingUsername }, { data: authUsersData }, writerMetaMap] = await Promise.all([
          admin.from('profiles').select('id').ilike('username', cleanUsername).maybeSingle(),
          admin.auth.admin.listUsers({ page: 1, perPage: 1000 }),
          loadWriterMetaMap(admin),
        ]);

        if (existingUsername) {
          res.status(409).json({ error: 'Username already exists. Choose a different username.' });
          return;
        }
        const existingEmail = (authUsersData?.users || []).some(
          (u) => String(u.email || '').toLowerCase() === cleanEmail
        );
        if (existingEmail) {
          res.status(409).json({
            error: 'An account with this email already exists. Please sign in instead.',
          });
          return;
        }
        const duplicateMobile = (authUsersData?.users || []).some((u) => {
          const metaMob = normalizeMobileNumber(String(u.user_metadata?.mobile || u.phone || ''));
          return metaMob === normalizedMobile;
        });
        if (duplicateMobile) {
          res.status(409).json({
            error: 'This mobile number is already registered with another account.',
          });
          return;
        }
        const duplicateCisfInMeta = (authUsersData?.users || []).some(
          (u) => normalizeCisfNineDigits(u.user_metadata?.cisf_no) === cleanCisfNo
        );
        let duplicateCisfInProfiles = false;
        try {
          const { data: profByCisf } = await admin
            .from('profiles')
            .select('id')
            .eq('cisf_no', cleanCisfNo)
            .maybeSingle();
          duplicateCisfInProfiles = Boolean(profByCisf?.id);
        } catch {
          duplicateCisfInProfiles = false;
        }
        const duplicateCisfInWork = Array.from(writerMetaMap.values()).some(
          (wm) => normalizeCisfNineDigits(wm.cisfNo) === cleanCisfNo
        );
        if (duplicateCisfInMeta || duplicateCisfInProfiles || duplicateCisfInWork) {
          res.status(409).json({
            error: 'An account with this 9-digit CISF Number is already registered.',
          });
          return;
        }

        const { data: created, error: createErr } = await admin.auth.admin.createUser({
          email: cleanEmail,
          password: rawPassword,
          email_confirm: true,
          user_metadata: {
            username: cleanUsername,
            full_name: cleanName,
            mobile: normalizedMobile,
            account_role: 'writer',
            cisf_no: cleanCisfNo,
            rank: cleanRank,
            coy: cleanCoy,
            contact_consent: true,
            approval_status: 'pending',
          },
        });
        if (createErr || !created.user) {
          console.error('Register writer createUser error:', createErr);
          res.status(400).json({ error: 'Unable to create Writer account with provided details.' });
          return;
        }
        createdUserId = created.user.id;
      } else {
        const { data: signUpData, error: signUpErr } = await anon.auth.signUp({
          email: cleanEmail,
          password: rawPassword,
          options: {
            data: {
              username: cleanUsername,
              full_name: cleanName,
              mobile: normalizedMobile,
              account_role: 'writer',
              cisf_no: cleanCisfNo,
              rank: cleanRank,
              coy: cleanCoy,
              contact_consent: true,
              approval_status: 'pending',
            },
          },
        });
        if (signUpErr || !signUpData.user) {
          res.status(400).json({ error: 'Unable to register Writer account. Verify inputs and try again.' });
          return;
        }
        if (Array.isArray(signUpData.user.identities) && signUpData.user.identities.length === 0) {
          res.status(409).json({ error: 'An account with this email already exists.' });
          return;
        }
        createdUserId = signUpData.user.id;
        needsEmailConfirm = !signUpData.session;
      }

      if (admin) {
        const writerProfilePayload = {
          id: createdUserId,
          username: cleanUsername,
          full_name: cleanName,
          email: cleanEmail,
          mobile: normalizedMobile,
          role: 'writer',
          status: 'pending',
          approval_status: 'pending',
          registered_via: 'self',
          cisf_no: cleanCisfNo,
          rank: cleanRank,
          coy: cleanCoy,
          contact_consent: true,
        };
        const { error: richUpsertErr } = await admin
          .from('profiles')
          .upsert(writerProfilePayload, { onConflict: 'id' });

        if (richUpsertErr && isSchemaFallbackError(richUpsertErr)) {
          await admin.from('profiles').upsert(
            {
              id: createdUserId,
              username: cleanUsername,
              full_name: cleanName,
              email: cleanEmail,
              role: 'user',
              status: 'inactive',
              registered_via: 'self',
            },
            { onConflict: 'id' }
          );
        }

        await saveWriterMetaWorkBestEffort(admin, createdUserId, {
          role: 'writer',
          cisfNo: cleanCisfNo,
          rank: cleanRank,
          coy: cleanCoy,
          mobile: normalizedMobile,
          contactConsent: true,
          approvalStatus: 'pending',
          approvalHistory: [],
        });

        await setProfileApprovalStatusBestEffort(admin, admin, createdUserId, 'pending', undefined, {
          role: 'writer',
          cisf_no: cleanCisfNo,
          rank: cleanRank,
          coy: cleanCoy,
          contact_consent: true,
        });
        await setProfileMobileBestEffort(admin, createdUserId, normalizedMobile);

        await admin.from('audit_logs').insert({
          user_id: createdUserId,
          username: cleanUsername,
          action: 'WRITER_REGISTER_PENDING',
          details: `New Writer registration submitted by ${cleanUsername} (${cleanCoy}) - Pending Approval`,
          device: 'Web Browser',
        });
      }

      res.json({
        ok: true,
        needsEmailConfirm,
        requireApproval: true,
        approvalStatus: 'pending',
        message:
          'Writer Registration submitted! Your account is Pending Approval. You can sign in after approval by Admin or Unit User.',
      });
    } catch (err) {
      console.error('Supabase writer register error:', err);
      res.status(500).json({ error: 'Failed to register Writer account.' });
    }
  });

  // ---------- PUBLIC COY-WISE WRITER CONTACT DETAILS ----------
  app.get('/api/public/writers/contacts', async (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.json({
        ok: true,
        writersByCoy: VALID_WRITER_COYS.map((coy) => ({ coy, writers: [] })),
        writers: [],
      });
      return;
    }

    try {
      const [{ data: profRows, error: profErr }, { data: authUsersData }, writerMetaMap] =
        await Promise.all([
          admin.from('profiles').select('*').order('full_name', { ascending: true }),
          admin.auth.admin.listUsers({ page: 1, perPage: 1000 }),
          loadWriterMetaMap(admin),
        ]);

      if (profErr) throw profErr;

      const authMetaByUid = new Map<string, Record<string, unknown>>();
      const mobileByUid = new Map<string, string>();
      for (const au of authUsersData?.users || []) {
        authMetaByUid.set(au.id, (au.user_metadata || {}) as Record<string, unknown>);
        const mob = normalizeMobileNumber(String(au.user_metadata?.mobile || au.phone || ''));
        if (mob) mobileByUid.set(au.id, mob);
      }

      const activeWriters: Array<{ fullName: string; coy: WriterCoy; mobile: string }> = [];
      for (const row of profRows || []) {
        const uid = String((row as Record<string, unknown>).id || '');
        const authMeta = authMetaByUid.get(uid);
        const mapped = mapProfileRow(
          row as Record<string, unknown>,
          mobileByUid.get(uid),
          authMeta?.approval_status,
          authMeta,
          writerMetaMap.get(uid) || null
        );
        const validCoy = normalizeWriterCoy(mapped.coy);
        if (mapped.role === 'writer' && mapped.status === 'active' && validCoy && mapped.mobile) {
          activeWriters.push({
            fullName: mapped.fullName,
            coy: validCoy,
            mobile: mapped.mobile,
          });
        }
      }

      const writersByCoy = VALID_WRITER_COYS.map((coy) => ({
        coy,
        writers: activeWriters
          .filter((w) => w.coy === coy)
          .sort((a, b) => a.fullName.localeCompare(b.fullName)),
      }));

      res.json({
        ok: true,
        writersByCoy,
        writers: activeWriters,
      });
    } catch (err) {
      console.error('Public writer contacts fetch error:', err);
      res.status(500).json({ error: 'Unable to load Coy-wise Writer contact details.' });
    }
  });

  const PORTAL_ACCESS_DENIED_ERROR = SHARED_PORTAL_ACCESS_DENIED_ERROR;

  app.post('/api/supabase/auth/login', requireSupabaseConfigured, async (req: Request, res: Response) => {
    const clientIp = getRequestIp(req);
    const ipLimit = consumeIpRateLimit(loginIpRateWindow, clientIp, 25, 15 * 60 * 1000);
    if (!ipLimit.allowed) {
      res.status(429).json({
        error: `Too many sign-in attempts from this network. Please try again after ${Math.ceil(ipLimit.retryAfterSec / 60)} minute(s).`,
      });
      return;
    }

    const { url, anonKey, serviceRoleKey, initialAdminEmail } = getSupabaseEnv();
    const { identifier, password, device, loginMode } = req.body as {
      identifier?: string;
      password?: string;
      device?: string;
      loginMode?: 'admin' | 'user' | 'writer' | 'mobile_scanner';
    };

    const rawIdentifier = String(identifier || '').trim();
    const rawPassword = String(password || '');
    const cleanDevice = String(device || 'Web Browser').slice(0, 100);
    const validPortalMode =
      loginMode === 'admin' ||
      loginMode === 'user' ||
      loginMode === 'writer' ||
      loginMode === 'mobile_scanner'
        ? loginMode
        : null;

    if (!validPortalMode) {
      res.status(400).json({ error: 'Invalid or missing login portal selection.' });
      return;
    }

    if (!rawIdentifier || !rawPassword) {
      res.status(400).json({ error: 'Email/username and password are required.' });
      return;
    }

    const anon = createAnonClient(url, anonKey);
    const admin = createAdminClient(url, serviceRoleKey);
    const lockoutPolicy = await getLoginLockoutPolicy(admin);
    const failKey = `${clientIp}:${rawIdentifier.toLowerCase()}`;
    const now = Date.now();
    pruneMapIfNeeded(loginFailTrackers, (v, t) => v.lockedUntil < t && t - v.updatedAt > 30 * 60 * 1000, now);
    const existingTracker = loginFailTrackers.get(failKey);
    if (existingTracker && existingTracker.lockedUntil > now) {
      const waitMin = Math.max(1, Math.ceil((existingTracker.lockedUntil - now) / 60_000));
      res.status(429).json({
        error: `Too many failed sign-in attempts. Account login temporarily locked for ${waitMin} minute(s).`,
      });
      return;
    }

    const recordLoginFail = () => {
      const tNow = Date.now();
      const prev = loginFailTrackers.get(failKey);
      const nextFails = (!prev || prev.lockedUntil < tNow && tNow - prev.updatedAt > lockoutPolicy.lockoutMinutes * 60_000)
        ? 1
        : prev.fails + 1;
      const lockedUntil =
        nextFails >= lockoutPolicy.maxAttempts
          ? tNow + lockoutPolicy.lockoutMinutes * 60_000
          : 0;
      loginFailTrackers.set(failKey, { fails: nextFails, lockedUntil, updatedAt: tNow });
      return { lockedUntil, fails: nextFails };
    };

    try {
      let loginEmail = rawIdentifier;

      if (!rawIdentifier.includes('@')) {
        if (admin) {
          const { data: prof } = await admin
            .from('profiles')
            .select('email')
            .ilike('username', rawIdentifier)
            .maybeSingle();
          if (!prof?.email) {
            recordLoginFail();
            res.status(401).json({ error: 'Invalid username/email or password.' });
            return;
          }
          loginEmail = String(prof.email);
        } else {
          const { data: resolvedEmail, error: rpcErr } = await anon.rpc('resolve_login_email', {
            p_identifier: rawIdentifier,
          });
          if (rpcErr || !resolvedEmail) {
            recordLoginFail();
            res.status(401).json({
              error:
                rpcErr
                  ? 'Please sign in using your registered email address (or ask Admin to run latest SQL setup).'
                  : 'Invalid username/email or password.',
            });
            return;
          }
          loginEmail = String(resolvedEmail);
        }
      }

      const { data: authData, error: authErr } = await anon.auth.signInWithPassword({
        email: loginEmail.toLowerCase(),
        password: rawPassword,
      });

      if (authErr || !authData.session || !authData.user) {
        const lockInfo = recordLoginFail();
        if (admin) {
          await admin.from('login_history').insert({
            username: rawIdentifier,
            success: false,
            reason: lockInfo.lockedUntil > 0 ? 'Account temporarily locked after failed attempts' : 'Invalid credentials',
            device: cleanDevice,
          });
        }
        const msg = (authErr?.message || '').toLowerCase();
        if (msg.includes('email not confirmed')) {
          res.status(403).json({
            error: 'Please confirm your email address using the link sent to your inbox before signing in.',
          });
          return;
        }
        if (lockInfo.lockedUntil > 0) {
          res.status(429).json({
            error: `Too many failed sign-in attempts. Please wait ${lockoutPolicy.lockoutMinutes} minute(s) before trying again.`,
          });
          return;
        }
        res.status(401).json({ error: 'Invalid email/username or password.' });
        return;
      }

      loginFailTrackers.delete(failKey);

      const accessToken = authData.session.access_token;
      const userClient = createUserClient(url, anonKey, accessToken);
      let sessionTerminated = false;
      const terminateUnauthorizedSession = async () => {
        if (sessionTerminated) return;
        sessionTerminated = true;
        await Promise.allSettled([
          userClient.auth.signOut(),
          ...(admin ? [admin.auth.admin.signOut(accessToken, 'global')] : []),
        ]);
      };

      try {
        const reader = admin || userClient;

        const [profResult, adminRoleResult] = await Promise.all([
          reader.from('profiles').select('*').eq('id', authData.user.id).maybeSingle(),
          admin
            ? admin
                .from('admin_roles')
                .select('role')
                .eq('user_id', authData.user.id)
                .maybeSingle()
            : Promise.resolve({ data: null, error: { code: 'SKIP' } }),
        ]);

        let { data: profileRow, error: profErr } = profResult;

        const userEmailLower = String(authData.user.email || '').trim().toLowerCase();
        // INITIAL_ADMIN_EMAIL may ONLY bootstrap a missing profile when zero admins exist in the database.
        // It must never reactivate an inactive/rejected account or re-promote a former/demoted administrator.
        if (admin && !profileRow && initialAdminEmail && userEmailLower === initialAdminEmail) {
          const adminCheck = await hasAnyAdmin(admin);
          if (adminCheck.known && !adminCheck.exists) {
            const fallbackUsername =
              String(authData.user.user_metadata?.username || '').trim() ||
              userEmailLower.split('@')[0] ||
              'admin';
            const fallbackName =
              String(authData.user.user_metadata?.full_name || '').trim() || 'Administrator';
            const { data: createdAdmin } = await admin
              .from('profiles')
              .upsert(
                {
                  id: authData.user.id,
                  username: fallbackUsername,
                  full_name: fallbackName,
                  email: userEmailLower,
                  role: 'admin',
                  status: 'active',
                  registered_via: 'admin',
                },
                { onConflict: 'id' }
              )
              .select('*')
              .maybeSingle();
            if (createdAdmin) {
              profileRow = createdAdmin;
              profErr = null;
              await syncAdminRoleBestEffort(admin, authData.user.id, true);
              adminRoleResult.data = { role: 'admin' };
              adminRoleResult.error = null;
            }
          }
        }

        if (profErr || !profileRow) {
          await terminateUnauthorizedSession();
          res.status(403).json({
            error: 'User account profile is missing. Please sign up first.',
          });
          return;
        }

        const writerMeta = await loadWriterMetaForUid(reader, authData.user.id);
        const metaMobile = normalizeMobileNumber(
          String(authData.user.user_metadata?.mobile || authData.user.phone || '')
        );
        const profile = mapProfileRow(
          profileRow as Record<string, unknown>,
          metaMobile || undefined,
          authData.user.user_metadata?.approval_status,
          (authData.user.user_metadata || {}) as Record<string, unknown>,
          writerMeta
        );

        if (admin && profile.role === 'admin' && !adminRoleResult.error) {
          profile.role = adminRoleResult.data?.role === 'admin' ? 'admin' : 'user';
        }

        // Strict 1:1 portal role check BEFORE exposing account approval/status details
        const roleMatchesPortal =
          validPortalMode === 'mobile_scanner'
            ? profile.role === 'admin' || profile.role === 'user'
            : profile.role === validPortalMode;

        if (!roleMatchesPortal) {
          await Promise.allSettled([
            (admin || userClient).from('login_history').insert({
              user_id: authData.user.id,
              username: profile.username,
              success: false,
              reason: `Unauthorized portal login attempt (${profile.role} -> ${validPortalMode})`,
              device: cleanDevice,
            }),
            (admin || userClient).from('audit_logs').insert({
              user_id: authData.user.id,
              username: profile.username,
              action: 'ACCESS_DENIED',
              details: `Blocked ${profile.role} account ${profile.username} from signing in via ${validPortalMode} login portal`,
              device: cleanDevice,
            }),
            terminateUnauthorizedSession(),
          ]);
          res.status(403).json({
            error: PORTAL_ACCESS_DENIED_ERROR,
            code: 'PORTAL_ROLE_MISMATCH',
          });
          return;
        }

        if (profile.status !== 'active') {
          const denial = buildNonActiveLoginDenialPayload(profile, validPortalMode);
          await Promise.allSettled([
            (admin || userClient).from('login_history').insert({
              user_id: authData.user.id,
              username: profile.username,
              success: false,
              reason: denial.auditReason,
              device: cleanDevice,
            }),
            terminateUnauthorizedSession(),
          ]);
          res.status(403).json(denial.body);
          return;
        }

        const nowIso = new Date().toISOString();
        await Promise.allSettled([
          (admin || userClient)
            .from('profiles')
            .update({ last_login: nowIso })
            .eq('id', authData.user.id),
          userClient.from('login_history').insert({
            user_id: authData.user.id,
            username: profile.username,
            success: true,
            reason: 'Success',
            device: cleanDevice,
          }),
          userClient.from('audit_logs').insert({
            user_id: authData.user.id,
            username: profile.username,
            action: 'LOGIN_SUCCESS',
            details: `${profile.role === 'writer' ? 'Writer' : profile.role === 'admin' ? 'Administrator' : 'User'} ${profile.username} signed in via ${validPortalMode} portal`,
            device: cleanDevice,
          }),
        ]);

        if (profile.role === 'admin') {
          await registerPostResetSessionId(admin, authData.user.id, accessToken);
        }

        res.json({
          accessToken,
          refreshToken: authData.session.refresh_token,
          expiresAt: authData.session.expires_at,
          user: {
            ...profile,
            lastLogin: nowIso,
          },
        });
      } catch (innerErr) {
        await terminateUnauthorizedSession();
        throw innerErr;
      }
    } catch (err) {
      console.error('Supabase login error:', err);
      res.status(500).json({ error: 'Unable to sign in right now.' });
    }
  });

  app.post('/api/supabase/auth/refresh', requireSupabaseConfigured, async (req: Request, res: Response) => {
    const ipLimit = consumeIpRateLimit(refreshIpRateWindow, `ref:${getRequestIp(req)}`, 40, 15 * 60 * 1000);
    if (!ipLimit.allowed) {
      res.status(429).json({ error: 'Too many token refresh requests. Please wait briefly.' });
      return;
    }

    const { url, anonKey, serviceRoleKey } = getSupabaseEnv();
    const { refreshToken } = req.body as { refreshToken?: string };
    if (!refreshToken) {
      res.status(400).json({ error: 'Missing refresh token.' });
      return;
    }
    try {
      const anon = createAnonClient(url, anonKey);
      const { data, error } = await anon.auth.refreshSession({ refresh_token: refreshToken });
      if (error || !data.session || !data.user) {
        res.status(401).json({ error: 'Session refresh expired. Please sign in again.' });
        return;
      }

      const admin = createAdminClient(url, serviceRoleKey);
      const userClient = createUserClient(url, anonKey, data.session.access_token);
      const terminateRefreshedSession = async () => {
        await Promise.allSettled([
          userClient.auth.signOut(),
          ...(admin ? [admin.auth.admin.signOut(data.session!.access_token, 'global')] : []),
        ]);
      };

      if (revokedDeletedUids.has(data.user.id)) {
        await terminateRefreshedSession();
        res.status(401).json({ error: 'This account has been deleted and login access has been permanently revoked.' });
        return;
      }

      const revokedByReset = await isTokenRevokedForUser(
        admin,
        data.user.id,
        data.session.access_token,
        (data.user.user_metadata || {}) as Record<string, unknown>
      );
      if (revokedByReset) {
        await terminateRefreshedSession();
        res.status(401).json({
          error: 'Your session was revoked after a security password reset. Please sign in again.',
          code: 'SESSION_REVOKED',
        });
        return;
      }

      const [profResult, adminRoleResult] = await Promise.all([
        (admin || userClient)
          .from('profiles')
          .select('*')
          .eq('id', data.user.id)
          .maybeSingle(),
        admin
          ? admin
              .from('admin_roles')
              .select('role')
              .eq('user_id', data.user.id)
              .maybeSingle()
          : Promise.resolve({ data: null, error: { code: 'SKIP' } }),
      ]);

      const profRow = profResult.data;
      if (profResult.error || !profRow) {
        await terminateRefreshedSession();
        res.status(403).json({ error: 'Account profile not found.' });
        return;
      }

      const writerMeta = await loadWriterMetaForUid(admin || userClient, data.user.id);
      const profile = mapProfileRow(
        profRow as Record<string, unknown>,
        undefined,
        data.user.user_metadata?.approval_status,
        (data.user.user_metadata || {}) as Record<string, unknown>,
        writerMeta
      );

      if (admin && profile.role === 'admin' && !adminRoleResult.error) {
        profile.role = adminRoleResult.data?.role === 'admin' ? 'admin' : 'user';
      }

      if (profile.status !== 'active') {
        await terminateRefreshedSession();
        res.status(403).json({
          error:
            profile.role === 'writer'
              ? profile.status === 'pending'
                ? 'Your Writer Registration is Pending Approval. Please contact your Unit Administration.'
                : profile.status === 'rejected'
                  ? 'Your Writer Registration has been rejected. Please contact your Unit Administration.'
                  : 'Your Writer Account is currently inactive. Please contact your Unit Administration.'
              : profile.status === 'pending'
                ? 'Your account is Pending Administrator Approval.'
                : profile.status === 'rejected'
                  ? 'Your registration request was rejected by an Administrator.'
                  : 'Account is inactive.',
        });
        return;
      }

      res.json({
        accessToken: data.session.access_token,
        refreshToken: data.session.refresh_token,
        expiresAt: data.session.expires_at,
      });
    } catch {
      res.status(401).json({ error: 'Session refresh failed.' });
    }
  });

  app.post('/api/supabase/auth/change-password', requireSupabaseAuth, async (req: AuthedRequest, res: Response) => {
    const { url, anonKey, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    const { currentPassword, newPassword } = req.body as {
      currentPassword?: string;
      newPassword?: string;
    };
    if (!currentPassword || !newPassword) {
      res.status(400).json({ error: 'Current and new passwords are required.' });
      return;
    }
    const pwdErr = isStrongPassword(newPassword);
    if (pwdErr) {
      res.status(400).json({ error: pwdErr });
      return;
    }

    try {
      const anon = createAnonClient(url, anonKey);
      const { data: checkData, error: checkErr } = await anon.auth.signInWithPassword({
        email: req.sbAuth!.email,
        password: currentPassword,
      });
      if (checkErr || !checkData.session) {
        res.status(400).json({ error: 'Current password is incorrect.' });
        return;
      }

      if (admin) {
        const { error: updErr } = await admin.auth.admin.updateUserById(req.sbAuth!.uid, {
          password: newPassword,
        });
        if (updErr) {
          console.error('Admin update password error:', updErr);
          res.status(400).json({ error: 'Unable to update password. Please choose a different strong password.' });
          return;
        }
        try {
          await admin
            .from('profiles')
            .update({ must_change_password: false })
            .eq('id', req.sbAuth!.uid);
        } catch {
          // column may not exist on older schema
        }
      } else {
        const authedClient = createAnonClient(url, anonKey);
        await authedClient.auth.setSession({
          access_token: checkData.session.access_token,
          refresh_token: checkData.session.refresh_token,
        });
        const { error: updErr } = await authedClient.auth.updateUser({
          password: newPassword,
        });
        if (updErr) {
          console.error('Self update password error:', updErr);
          res.status(400).json({ error: 'Unable to update password. Please choose a different strong password.' });
          return;
        }
      }

      // Sign in with the new password so client receives fresh, valid tokens immediately
      const { data: freshLogin } = await anon.auth.signInWithPassword({
        email: req.sbAuth!.email,
        password: newPassword,
      });

      if (req.sbAuth!.profile.role === 'admin' && freshLogin.session?.access_token) {
        await registerPostResetSessionId(admin, req.sbAuth!.uid, freshLogin.session.access_token);
      }

      await (admin || req.sbAuth!.client).from('audit_logs').insert({
        user_id: req.sbAuth!.uid,
        username: req.sbAuth!.profile.username,
        action: 'PASSWORD_CHANGE',
        details: `User ${req.sbAuth!.profile.username} updated password in Supabase Auth`,
        device: 'Web Browser',
      });

      res.json({
        ok: true,
        accessToken: freshLogin.session?.access_token || '',
        refreshToken: freshLogin.session?.refresh_token || '',
        expiresAt: freshLogin.session?.expires_at || 0,
      });
    } catch (err) {
      console.error('Change password error:', err);
      res.status(500).json({ error: 'Failed to update password in Supabase Auth.' });
    }
  });

  app.post('/api/supabase/auth/first-password-change', requireSupabaseAuth, async (req: AuthedRequest, res: Response) => {
    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    const { newPassword } = req.body as { newPassword?: string };
    const rawNewPwd = String(newPassword || '');
    const pwdErr = isStrongPassword(rawNewPwd);
    if (pwdErr) {
      res.status(400).json({ error: pwdErr });
      return;
    }
    if (!admin) {
      res.status(503).json({ error: 'Server admin credentials required to complete password update.' });
      return;
    }
    try {
      const { error } = await admin.auth.admin.updateUserById(req.sbAuth!.uid, {
        password: rawNewPwd,
      });
      if (error) {
        console.error('First password change error:', error);
        res.status(400).json({ error: 'Unable to update initial password.' });
        return;
      }
      try {
        await admin
          .from('profiles')
          .update({ must_change_password: false })
          .eq('id', req.sbAuth!.uid);
      } catch {
        // ignore if column not migrated yet
      }
      await admin.from('audit_logs').insert({
        user_id: req.sbAuth!.uid,
        username: req.sbAuth!.profile.username,
        action: 'PASSWORD_CHANGE',
        details: `User ${req.sbAuth!.profile.username} completed forced initial password change`,
        device: 'Web Browser',
      });
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Failed to update password in Supabase Auth.' });
    }
  });

  // ---------- VOLUNTARY SELF ACCOUNT DELETION (AUTHENTICATED USERS & WRITERS ONLY) ----------
  const handleSelfDeleteAccount = async (req: AuthedRequest, res: Response) => {
    const auth = req.sbAuth!;
    const uid = auth.uid;
    const role = auth.profile.role;

    // Never allow Administrator self-deletion or deleting any other user's account
    if (role !== 'user' && role !== 'writer') {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (admin) {
        await admin.from('audit_logs').insert({
          user_id: uid,
          username: auth.profile.username,
          action: 'ACCESS_DENIED',
          details: `Blocked disallowed self-deletion attempt by ${role} account ${auth.profile.username}`,
          device: 'Web Browser',
        });
      }
      res.status(403).json({
        error: 'Self-account deletion is restricted to approved Users and Writers. Administrator accounts cannot be self-deleted.',
      });
      return;
    }

    const body = (req.body || {}) as {
      acknowledged?: unknown;
      confirmText?: unknown;
      currentPassword?: unknown;
      targetUserId?: unknown;
      targetUsername?: unknown;
    };

    // Reject explicit cross-account deletion attempts if a client tries to pass another identifier
    if (
      (typeof body.targetUserId === 'string' && body.targetUserId.trim() && body.targetUserId.trim() !== uid) ||
      (typeof body.targetUsername === 'string' &&
        body.targetUsername.trim() &&
        body.targetUsername.trim().toLowerCase() !== auth.profile.username.toLowerCase())
    ) {
      res.status(403).json({ error: 'Unauthorized: You may only delete your own authenticated account.' });
      return;
    }

    if (body.acknowledged !== true) {
      res.status(400).json({
        error: 'You must confirm the mandatory acknowledgment checkbox before deleting your account.',
      });
      return;
    }

    if (String(body.confirmText || '').trim() !== 'DELETE') {
      res.status(400).json({
        error: 'Please type DELETE in uppercase to confirm permanent account deletion.',
      });
      return;
    }

    const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
    if (!currentPassword) {
      res.status(400).json({
        error: 'Current password reauthentication is required before deleting your account.',
      });
      return;
    }

    if (deletingSelfAccounts.has(uid)) {
      res.status(409).json({ error: 'Account deletion is already being processed.' });
      return;
    }

    const { url, anonKey, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(503).json({
        error: 'SUPABASE_SERVICE_ROLE_KEY is required on the server for secure account deletion.',
      });
      return;
    }

    deletingSelfAccounts.add(uid);
    try {
      // 1. Reauthenticate active user identity directly against Supabase Auth
      const anon = createAnonClient(url, anonKey);
      const { data: reauthData, error: reauthErr } = await anon.auth.signInWithPassword({
        email: auth.email,
        password: currentPassword,
      });
      if (reauthErr || !reauthData.session || !reauthData.user || reauthData.user.id !== uid) {
        res.status(401).json({
          error: 'Current password verification failed. Please enter your valid current password.',
        });
        return;
      }

      // 2. Preserve all official administrative, claim, nominal roll, and bill records by detaching user_id FKs cleanly
      const preserveChecks: Array<{
        table: string;
        action: () => PromiseLike<{ error: { message?: string; code?: string } | null }>;
      }> = [
        {
          table: 'writer_claims',
          action: () =>
            admin
              .from('writer_claims')
              .update({ writer_user_id: null })
              .eq('writer_user_id', uid),
        },
        {
          table: 'bills',
          action: () => admin.from('bills').update({ user_id: null }).eq('user_id', uid),
        },
        {
          table: 'bill_documents',
          action: () => admin.from('bill_documents').update({ user_id: null }).eq('user_id', uid),
        },
        {
          table: 'user_work',
          action: () =>
            admin
              .from('user_work')
              .update({ user_id: null })
              .eq('user_id', uid)
              .neq('id', `${WRITER_META_WORK_PREFIX}${uid}`)
              .neq('id', `active-draft-${uid}`),
        },
      ];

      for (const check of preserveChecks) {
        const { error: detachErr } = await check.action();
        if (detachErr && !isSchemaFallbackError(detachErr)) {
          console.error(`Self-delete official record preservation failed on ${check.table}:`, detachErr);
          res.status(409).json({
            error:
              'Account deletion paused to protect existing official records. Please ask your Administrator to run the non-destructive SQL migration (supabase_self_account_deletion.sql).',
          });
          return;
        }
      }

      // 3. Remove only active login/profile/draft/auth-metadata rows (never official claims/bills/nominal roll/exports)
      await Promise.allSettled([
        admin.from('user_work').delete().eq('id', `${WRITER_META_WORK_PREFIX}${uid}`),
        admin.from('user_work').delete().eq('id', `active-draft-${uid}`),
        admin.from('user_drafts').delete().eq('user_id', uid),
        admin.from('camera_scan_sessions').delete().eq('owner_user_id', uid),
      ]);

      const nowIso = new Date().toISOString();
      const roleLabel = role === 'writer' ? 'Writer' : 'User';
      const coyNote = auth.profile.coy ? `, ${auth.profile.coy}` : '';

      // 4. Write minimal audit history (account identifier, role, deletion timestamp, voluntary self-deletion action)
      await admin.from('audit_logs').insert({
        user_id: null,
        username: auth.profile.username,
        action: 'SELF_ACCOUNT_DELETE',
        details: `Voluntary self-account deletion by ${roleLabel} ${auth.profile.username}${coyNote} at ${nowIso}. Existing official records preserved.`,
        device: 'Web Browser',
      });

      try {
        await admin.from('deleted_accounts_audit').insert({
          deleted_user_id: uid,
          account_identifier: auth.profile.username,
          role,
          coy: auth.profile.coy || null,
          action: 'SELF_ACCOUNT_DELETE',
          deleted_at: nowIso,
        });
      } catch {
        // Optional audit table if migration has not created deleted_accounts_audit yet
      }

      // 5. Delete profile and revoke active sessions + Supabase Auth credentials
      const { error: profDelErr } = await admin.from('profiles').delete().eq('id', uid);
      if (profDelErr) throw profDelErr;

      revokedDeletedUids.add(uid);

      try {
        await admin.auth.admin.signOut(auth.accessToken, 'global');
      } catch {
        // Ignore if session signOut already invalidated
      }
      try {
        await admin.auth.admin.signOut(reauthData.session.access_token, 'global');
      } catch {
        // Ignore
      }

      const { error: authDelErr } = await admin.auth.admin.deleteUser(uid);
      if (authDelErr) {
        console.error('Self-delete auth.admin.deleteUser error:', authDelErr);
        res.status(500).json({
          error: 'Profile access removed, but credential cleanup failed. Please contact Administrator.',
        });
        return;
      }

      res.json({
        ok: true,
        deleted: true,
        deletedAt: nowIso,
        message:
          'Your account has been permanently deleted and login access has been revoked. Previously submitted official records remain preserved.',
      });
    } catch (err) {
      console.error('Self-account deletion error:', err);
      res.status(500).json({ error: 'Unable to delete account right now. Please try again.' });
    } finally {
      deletingSelfAccounts.delete(uid);
    }
  };

  app.post('/api/supabase/auth/self-delete', requireSupabaseAuth, handleSelfDeleteAccount);
  app.delete('/api/supabase/auth/self-delete', requireSupabaseAuth, handleSelfDeleteAccount);

  // ---------- FORGOT PASSWORD VIA REGISTERED MOBILE MATCH (NO OTP REQUIRED) ----------
  app.post('/api/supabase/auth/forgot/verify-mobile', requireSupabaseConfigured, async (req: Request, res: Response) => {
    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(500).json({
        error: 'Server admin credentials are required for mobile password recovery.',
      });
      return;
    }

    const clientIp = getRequestIp(req);
    const ipLimit = consumeIpRateLimit(otpIpRateWindow, clientIp, 6, 15 * 60 * 1000);
    if (!ipLimit.allowed) {
      res.status(429).json({ error: 'Too many verification attempts. Please try again in 15 minutes.' });
      return;
    }

    const { identifier, mobile } = req.body as { identifier?: string; mobile?: string };
    const rawIdentifier = String(identifier || '').trim();
    const normalizedMobile = normalizeMobileNumber(String(mobile || ''));

    if (!normalizedMobile) {
      res.status(400).json({
        error: 'Enter the exact valid mobile number registered during signup (e.g. 9876543210).',
      });
      return;
    }

    const mobLimit = consumeIpRateLimit(mobileVerifyRateWindow, normalizedMobile, 4, 15 * 60 * 1000);
    if (!mobLimit.allowed) {
      res.status(429).json({ error: 'Too many recovery attempts for this mobile number. Try again in 15 minutes.' });
      return;
    }

    try {
      const matchedAccount = await findActiveAccountByRegisteredMobile(
        admin,
        normalizedMobile,
        rawIdentifier || undefined
      );

      if (!matchedAccount) {
        res.status(400).json({
          error:
            'Verification failed. Check that the registered mobile number and account details are correct.',
        });
        return;
      }

      const now = Date.now();
      for (const [k, v] of pendingMobileResetTokens.entries()) {
        if (v.expiresAt < now) pendingMobileResetTokens.delete(k);
      }
      pruneMapIfNeeded(pendingMobileResetTokens, (v, t) => v.expiresAt < t, now);

      const resetToken = crypto.randomBytes(24).toString('hex');
      const digest = hashMobileResetToken(matchedAccount.uid, normalizedMobile, resetToken);

      pendingMobileResetTokens.set(matchedAccount.uid, {
        uid: matchedAccount.uid,
        username: matchedAccount.username,
        mobile: normalizedMobile,
        digest,
        expiresAt: now + 5 * 60 * 1000,
      });

      try {
        await admin.from('audit_logs').insert({
          user_id: matchedAccount.uid,
          username: matchedAccount.username,
          action: 'MOBILE_RECOVERY_VERIFIED',
          details: `Registered mobile verified for recovery from IP ${clientIp}`,
          device: 'Web Browser',
        });
      } catch {
        // non-fatal audit write
      }

      res.json({
        ok: true,
        resetToken,
        message: 'Registered mobile number verified. Enter your new password below.',
      });
    } catch (err) {
      console.error('Mobile verification error:', err);
      res.status(500).json({ error: 'Failed to verify registered mobile number.' });
    }
  });

  app.post('/api/supabase/auth/forgot/reset-password', requireSupabaseConfigured, async (req: Request, res: Response) => {
    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(500).json({
        error: 'Server admin credentials are required for mobile password recovery.',
      });
      return;
    }

    const clientIp = getRequestIp(req);
    const ipLimit = consumeIpRateLimit(resetIpRateWindow, clientIp, 8, 15 * 60 * 1000);
    if (!ipLimit.allowed) {
      res.status(429).json({ error: 'Too many password reset attempts. Please try again in 15 minutes.' });
      return;
    }

    const { identifier, mobile, resetToken, newPassword } = req.body as {
      identifier?: string;
      mobile?: string;
      resetToken?: string;
      newPassword?: string;
    };

    const rawIdentifier = String(identifier || '').trim();
    const normalizedMobile = normalizeMobileNumber(String(mobile || ''));
    const cleanToken = String(resetToken || '').trim();
    const rawNewPwd = String(newPassword || '');
    const now = Date.now();

    if (!normalizedMobile || !/^[a-f0-9]{48}$/.test(cleanToken)) {
      res.status(401).json({
        error: 'Invalid or missing mobile verification session. Please verify your registered mobile number again.',
      });
      return;
    }

    const pwdErr = isStrongPassword(rawNewPwd);
    if (pwdErr) {
      res.status(400).json({ error: pwdErr });
      return;
    }

    try {
      const matchedAccount = await findActiveAccountByRegisteredMobile(
        admin,
        normalizedMobile,
        rawIdentifier || undefined
      );

      if (!matchedAccount) {
        res.status(401).json({
          error: 'Verification session is invalid or expired.',
        });
        return;
      }

      const challenge = pendingMobileResetTokens.get(matchedAccount.uid);
      if (!challenge || challenge.expiresAt < now || challenge.mobile !== normalizedMobile) {
        pendingMobileResetTokens.delete(matchedAccount.uid);
        res.status(401).json({
          error: 'Mobile verification expired. Please verify your registered mobile number again.',
        });
        return;
      }

      const candidateDigest = hashMobileResetToken(challenge.uid, normalizedMobile, cleanToken);
      const candBuf = Buffer.from(candidateDigest, 'hex');
      const storedBuf = Buffer.from(challenge.digest, 'hex');
      const valid = candBuf.length === storedBuf.length && crypto.timingSafeEqual(candBuf, storedBuf);

      pendingMobileResetTokens.delete(matchedAccount.uid);

      if (!valid) {
        res.status(401).json({
          error: 'Invalid mobile verification token. Please verify your registered mobile number again.',
        });
        return;
      }

      const { error: updErr } = await admin.auth.admin.updateUserById(challenge.uid, {
        password: rawNewPwd,
      });
      if (updErr) {
        console.error('Mobile reset updateUserById error:', updErr);
        res.status(400).json({ error: 'Unable to update password. Please choose a different strong password.' });
        return;
      }

      await admin.from('audit_logs').insert({
        user_id: challenge.uid,
        username: challenge.username,
        action: 'PASSWORD_RESET_MOBILE',
        details: `User ${challenge.username} reset password via registered mobile verification`,
        device: 'Web Browser',
      });

      res.json({
        ok: true,
        message: 'Password reset successfully. You can now sign in with your new password.',
      });
    } catch (err) {
      console.error('Mobile password reset error:', err);
      res.status(500).json({ error: 'Failed to reset password.' });
    }
  });

  // ---------- ADMIN FORGOT PASSWORD VIA 3-STEP EMAIL OTP RECOVERY ----------
  attachAdminRecoveryServer(app, {
    getSupabaseEnv,
    createAnonClient,
    createAdminClient,
    getOtpSigningSecret,
    getRequestIp,
    isStrongPassword,
    findActiveAdminByEmail,
    findActiveAdminByUid,
    requireSupabaseConfigured,
    requireSupabaseAuth,
    requireAdminRole,
    onAdminPasswordResetSuccess: (matchedAdmin, clientIp) => {
      loginFailTrackers.delete(`${clientIp}:${matchedAdmin.authEmail.toLowerCase()}`);
      loginFailTrackers.delete(`${clientIp}:${matchedAdmin.username.toLowerCase()}`);
    },
  });

  // ---------- FORGOT PASSWORD VIA REGISTERED MOBILE VERIFICATION + FREE OTP ----------
  app.post('/api/supabase/auth/forgot/request-otp', requireSupabaseConfigured, async (req: Request, res: Response) => {
    const { url, anonKey, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(500).json({
        error: 'Server admin credentials are required for OTP password recovery.',
      });
      return;
    }

    const clientIp = String(req.ip || req.socket.remoteAddress || 'unknown');
    const now = Date.now();
    const ipEntry = otpIpRateWindow.get(clientIp);
    if (ipEntry && ipEntry.resetAt > now) {
      if (ipEntry.count >= 8) {
        res.status(429).json({ error: 'Too many OTP requests. Please try again in 15 minutes.' });
        return;
      }
      ipEntry.count += 1;
    } else {
      otpIpRateWindow.set(clientIp, { count: 1, resetAt: now + 15 * 60 * 1000 });
    }

    const { identifier, mobile } = req.body as { identifier?: string; mobile?: string };
    const rawIdentifier = String(identifier || '').trim();
    const normalizedMobile = normalizeMobileNumber(String(mobile || ''));

    if (!normalizedMobile) {
      res.status(400).json({
        error: 'Enter the exact valid mobile number registered during signup (e.g. 9876543210).',
      });
      return;
    }

    try {
      const matchedAccount = await findActiveAccountByRegisteredMobile(
        admin,
        normalizedMobile,
        rawIdentifier || undefined
      );

      if (!matchedAccount) {
        res.status(400).json({
          error:
            'No active account matches this registered mobile number. Only the mobile number given during registration can reset the password.',
        });
        return;
      }

      const challengeKey = `${matchedAccount.uid}:${normalizedMobile}`;
      const existingChallenge = pendingPasswordOtps.get(challengeKey);
      if (existingChallenge && now - existingChallenge.lastSentAt < 60_000) {
        const waitSec = Math.ceil((60_000 - (now - existingChallenge.lastSentAt)) / 1000);
        res.status(429).json({
          error: `Please wait ${waitSec}s before requesting another reset.`,
        });
        return;
      }

      const smsCfg = getSmsConfig();
      const brevoCfg = getBrevoConfig();

      if (smsCfg.configured) {
        const otp = String(crypto.randomInt(100000, 1000000));
        const digest = hashOtpChallenge(matchedAccount.uid, normalizedMobile, otp);
        await sendOtpSms(normalizedMobile, otp);

        pendingPasswordOtps.set(challengeKey, {
          uid: matchedAccount.uid,
          username: matchedAccount.username,
          mobile: normalizedMobile,
          digest,
          expiresAt: now + 5 * 60 * 1000,
          attempts: 0,
          lastSentAt: now,
        });

        const maskedMobile = `${normalizedMobile.slice(0, 3)}******${normalizedMobile.slice(-4)}`;
        res.json({
          ok: true,
          mode: 'otp',
          channel: 'sms',
          message: `Registered mobile verified! A 6-digit OTP has been sent via SMS to ${maskedMobile}. Valid for 5 minutes.`,
        });
        return;
      }

      if (brevoCfg.configured && matchedAccount.email) {
        const otp = String(crypto.randomInt(100000, 1000000));
        const digest = hashOtpChallenge(matchedAccount.uid, normalizedMobile, otp);
        await sendOtpEmailBrevo(matchedAccount.email, matchedAccount.fullName, otp);

        pendingPasswordOtps.set(challengeKey, {
          uid: matchedAccount.uid,
          username: matchedAccount.username,
          mobile: normalizedMobile,
          digest,
          expiresAt: now + 5 * 60 * 1000,
          attempts: 0,
          lastSentAt: now,
        });

        const [localPart, domainPart] = matchedAccount.email.split('@');
        const maskedEmail = `${localPart.slice(0, 2)}***@${domainPart || '***'}`;
        res.json({
          ok: true,
          mode: 'otp',
          channel: 'email',
          message: `Registered mobile verified! A 6-digit OTP has been sent to your registered email (${maskedEmail}). Valid for 5 minutes.`,
        });
        return;
      }

      // Free built-in Supabase Auth recovery after strictly verifying the registered mobile number
      if (!matchedAccount.email) {
        res.status(400).json({
          error: 'This account has no registered email for free recovery delivery.',
        });
        return;
      }

      const anon = createAnonClient(url, anonKey);
      const redirectTo = getSafeAppRedirectUrl(req);
      const { error: resetErr } = await anon.auth.resetPasswordForEmail(
        matchedAccount.email,
        redirectTo ? { redirectTo } : undefined
      );
      if (resetErr) {
        console.error('Supabase resetPasswordForEmail error:', resetErr);
        res.status(500).json({ error: 'Failed to send password reset email.' });
        return;
      }

      pendingPasswordOtps.set(challengeKey, {
        uid: matchedAccount.uid,
        username: matchedAccount.username,
        mobile: normalizedMobile,
        digest: '',
        expiresAt: now + 5 * 60 * 1000,
        attempts: 0,
        lastSentAt: now,
      });

      const [localPart, domainPart] = matchedAccount.email.split('@');
      const maskedEmail = `${localPart.slice(0, 2)}***@${domainPart || '***'}`;
      res.json({
        ok: true,
        mode: 'recovery_link',
        channel: 'supabase',
        message: `Registered mobile number verified! A free password reset link has been sent to your registered email (${maskedEmail}). Click the link in your email to set your new password.`,
      });
    } catch (err) {
      console.error('OTP request error:', err);
      res.status(500).json({
        error: 'Failed to send reset verification.',
      });
    }
  });

  app.post('/api/supabase/auth/forgot/verify-otp', requireSupabaseConfigured, async (req: Request, res: Response) => {
    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(500).json({
        error: 'Server admin credentials are required for OTP password recovery.',
      });
      return;
    }

    const { identifier, mobile, otp, newPassword } = req.body as {
      identifier?: string;
      mobile?: string;
      otp?: string;
      newPassword?: string;
    };

    const rawIdentifier = String(identifier || '').trim();
    const normalizedMobile = normalizeMobileNumber(String(mobile || ''));
    const cleanOtp = String(otp || '').trim();
    const rawNewPwd = String(newPassword || '');

    if (!normalizedMobile || !/^\d{6}$/.test(cleanOtp)) {
      res.status(400).json({ error: 'Valid registered mobile number and 6-digit OTP are required.' });
      return;
    }
    const pwdErr = isStrongPassword(rawNewPwd);
    if (pwdErr) {
      res.status(400).json({ error: pwdErr });
      return;
    }

    try {
      const matchedAccount = await findActiveAccountByRegisteredMobile(
        admin,
        normalizedMobile,
        rawIdentifier || undefined
      );

      if (!matchedAccount) {
        res.status(400).json({ error: 'Invalid or expired OTP challenge.' });
        return;
      }

      const challengeKey = `${matchedAccount.uid}:${normalizedMobile}`;
      const challenge = pendingPasswordOtps.get(challengeKey);
      if (!challenge || !challenge.digest || challenge.expiresAt < Date.now()) {
        pendingPasswordOtps.delete(challengeKey);
        res.status(400).json({ error: 'OTP expired or not requested. Please request a new OTP.' });
        return;
      }

      if (challenge.attempts >= 5) {
        pendingPasswordOtps.delete(challengeKey);
        res.status(429).json({ error: 'Too many invalid OTP attempts. Please request a new OTP.' });
        return;
      }

      const candidateDigest = hashOtpChallenge(challenge.uid, normalizedMobile, cleanOtp);
      const valid = crypto.timingSafeEqual(
        Buffer.from(candidateDigest, 'hex'),
        Buffer.from(challenge.digest, 'hex')
      );

      if (!valid) {
        challenge.attempts += 1;
        res.status(400).json({
          error: `Incorrect OTP. ${Math.max(0, 5 - challenge.attempts)} attempt(s) remaining.`,
        });
        return;
      }

      const { error: updErr } = await admin.auth.admin.updateUserById(challenge.uid, {
        password: rawNewPwd,
      });
      if (updErr) {
        console.error('OTP verify updateUserById error:', updErr);
        res.status(400).json({ error: 'Unable to update password.' });
        return;
      }

      pendingPasswordOtps.delete(challengeKey);

      await admin.from('audit_logs').insert({
        user_id: challenge.uid,
        username: challenge.username,
        action: 'PASSWORD_RESET_OTP',
        details: `User ${challenge.username} reset password via verified registered mobile OTP`,
        device: 'Web Browser',
      });

      res.json({ ok: true, message: 'Password reset successfully. You can now sign in.' });
    } catch (err) {
      console.error('OTP verify error:', err);
      res.status(500).json({ error: 'Failed to reset password.' });
    }
  });

  app.post('/api/supabase/auth/recovery-update-password', requireSupabaseAuth, async (req: AuthedRequest, res: Response) => {
    if (req.sbAuth!.profile.role === 'admin') {
      res.status(400).json({
        error: 'Administrators must recover passwords via registered Email OTP verification.',
      });
      return;
    }
    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    const { newPassword } = req.body as { newPassword?: string };
    const rawNewPwd = String(newPassword || '');
    const pwdErr = isStrongPassword(rawNewPwd);
    if (pwdErr) {
      res.status(400).json({ error: pwdErr });
      return;
    }

    try {
      if (admin) {
        const { error } = await admin.auth.admin.updateUserById(req.sbAuth!.uid, {
          password: rawNewPwd,
        });
        if (error) {
          console.error('Recovery update password error:', error);
          res.status(400).json({ error: 'Unable to update password.' });
          return;
        }
      } else {
        const { error } = await req.sbAuth!.client.auth.updateUser({ password: rawNewPwd });
        if (error) {
          console.error('Recovery user password error:', error);
          res.status(400).json({ error: 'Unable to update password.' });
          return;
        }
      }

      await req.sbAuth!.client.from('audit_logs').insert({
        user_id: req.sbAuth!.uid,
        username: req.sbAuth!.profile.username,
        action: 'PASSWORD_RESET_RECOVERY',
        details: `User ${req.sbAuth!.profile.username} completed mobile-verified password recovery`,
        device: 'Web Browser',
      });

      res.json({ ok: true, message: 'Password updated successfully. You can now sign in.' });
    } catch {
      res.status(500).json({ error: 'Failed to update password.' });
    }
  });

  const mapCghsRateRow = (r: Record<string, unknown>) => {
    const numRate =
      r.rate !== null && r.rate !== undefined && r.rate !== '' && !Number.isNaN(Number(r.rate))
        ? Number(r.rate)
        : (r.rate ?? null);
    return {
      id: r.id,
      sno: r.sno || '',
      procedure_name: r.procedure_name || '',
      speciality_classification: r.speciality_classification || '',
      tier: r.tier || '',
      facility: r.facility || '',
      ward: r.ward || '',
      cghs_code: r.cghs_code || '',
      rate: numRate,
      source_file: r.source_file || undefined,
      import_date: r.import_date || undefined,
    };
  };

  const fetchAllCghsRates = async (client: SupabaseClient): Promise<Array<Record<string, unknown>>> => {
    const pageSize = 1000;
    const { data: firstBatch, count, error: firstErr } = await client
      .from('cghs_rates')
      .select('*', { count: 'exact' })
      .range(0, pageSize - 1);
    if (firstErr) throw firstErr;
    if (!firstBatch || firstBatch.length === 0) return [];

    const total = typeof count === 'number' && count > 0 ? Math.min(count, 20000) : firstBatch.length;
    if (firstBatch.length < pageSize && total <= pageSize) {
      return firstBatch.map((r) => mapCghsRateRow(r as Record<string, unknown>));
    }

    const chunkPromises: Array<PromiseLike<{ data: unknown[] | null; error: unknown }>> = [];
    for (let offset = pageSize; offset < total; offset += pageSize) {
      chunkPromises.push(
        client
          .from('cghs_rates')
          .select('*')
          .range(offset, offset + pageSize - 1)
      );
    }

    const chunkResults = await Promise.all(chunkPromises);
    const out: Array<Record<string, unknown>> = firstBatch.map((r) =>
      mapCghsRateRow(r as Record<string, unknown>)
    );
    for (const chunkRes of chunkResults) {
      if (chunkRes.error) throw chunkRes.error;
      for (const row of chunkRes.data || []) {
        out.push(mapCghsRateRow(row as Record<string, unknown>));
      }
    }
    return out;
  };

  // ---------- DEDICATED PARALLEL CGHS RATES MASTER ENDPOINT ----------
  app.get('/api/supabase/rates', requireSupabaseAuth, rejectWriterRole, async (req: AuthedRequest, res: Response) => {
    try {
      const cghsMaster = await fetchAllCghsRates(req.sbAuth!.client);
      res.json({ ok: true, cghsMaster });
    } catch (err) {
      console.error('Supabase rates fetch error:', err);
      res.status(500).json({ error: 'Failed to load CGHS rate master from Supabase.' });
    }
  });

  // ---------- BOOTSTRAP ALL PERSISTED WORKSPACE DATA ----------
  app.get('/api/supabase/bootstrap', requireSupabaseAuth, async (req: AuthedRequest, res: Response) => {
    const auth = req.sbAuth!;
    const client = auth.client;
    const isAdmin = auth.profile.role === 'admin';
    const isWriter = auth.profile.role === 'writer';
    const skipRates = req.query.skipRates === '1' || req.query.skipRates === 'true';

    if (isWriter) {
      res.json({
        profile: auth.profile,
        bills: [],
        cghsMaster: [],
        config: null,
        importHistory: [],
        users: [auth.profile],
        auditLog: [],
        loginHistory: [],
        savedDraft: null,
      });
      return;
    }

    try {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const adminClient = createAdminClient(url, serviceRoleKey);

      const [
        cghsMaster,
        billsRes,
        cfgRes,
        draftRes,
        importRes,
        adminData,
        writerData,
        billWorkRes,
        synonymsRes,
      ] = await Promise.all([
        skipRates ? Promise.resolve<Array<Record<string, unknown>> | null>(null) : fetchAllCghsRates(client),
        client.from('bills').select('*').order('audit_date', { ascending: false }),
        client.from('system_config').select('*').eq('id', 1).maybeSingle(),
        client.from('user_drafts').select('*').eq('user_id', auth.uid).maybeSingle(),
        client.from('import_history').select('*').order('created_at', { ascending: false }).limit(50),
        isAdmin
          ? Promise.all([
              client.from('profiles').select('*').order('created_at', { ascending: false }),
              client.from('audit_logs').select('*').order('created_at', { ascending: false }).limit(500),
              client.from('login_history').select('*').order('created_at', { ascending: false }).limit(500),
              adminClient
                ? adminClient.auth.admin.listUsers({ page: 1, perPage: 1000 })
                : Promise.resolve({ data: null }),
              loadWriterMetaMap(adminClient),
            ])
          : Promise.resolve(null),
        !isAdmin && adminClient
          ? Promise.all([
              adminClient.from('profiles').select('*').order('created_at', { ascending: false }),
              adminClient.auth.admin.listUsers({ page: 1, perPage: 1000 }),
              loadWriterMetaMap(adminClient),
            ])
          : Promise.resolve(null),
        Promise.resolve(
          client.from('user_work').select('id, content').like('id', 'bill-%')
        ).catch(() => ({ data: null })),
        Promise.resolve(
          client.from('medical_synonyms').select('*').order('approval_timestamp', { ascending: false }).limit(2000)
        ).catch(() => ({ data: null })),
      ]);

      if (billsRes.error) throw billsRes.error;
      if (cfgRes.error) throw cfgRes.error;

      const billMetaById = new Map<string, Record<string, unknown>>();
      const workRows = (billWorkRes as { data?: Array<{ id?: string; content?: Record<string, unknown> }> } | null)?.data || [];
      for (const wr of workRows) {
        if (wr.id && wr.content && typeof wr.content === 'object') {
          billMetaById.set(String(wr.id).replace(/^bill-/, ''), wr.content);
        }
      }

      const bills = (billsRes.data || []).map((b: Record<string, unknown>) => {
        const billId = String(b.id);
        const entries = Array.isArray(b.entries) ? b.entries : [];
        const computedSummary = summarizeAuditEntries(entries);
        const workMeta = billMetaById.get(billId) || {};
        return {
          id: billId,
          userId: String(b.user_id || ''),
          billRef: String(b.bill_ref || ''),
          empName: String(b.emp_name || ''),
          empRank: String(b.emp_rank ?? workMeta.empRank ?? ''),
          cisfNo: String(b.cisf_no || ''),
          patientName: String(b.patient_name ?? workMeta.patientName ?? ''),
          patientRelationship: String(b.patient_relationship ?? workMeta.patientRelationship ?? ''),
          hospital: String(b.hospital || ''),
          hospitalBillNo: String(b.hospital_bill_no ?? workMeta.hospitalBillNo ?? ''),
          hospitalBillDate: String(b.hospital_bill_date ?? workMeta.hospitalBillDate ?? ''),
          treatmentPeriod: String(b.treatment_period ?? workMeta.treatmentPeriod ?? ''),
          claimType: String(b.claim_type ?? workMeta.claimType ?? '') as 'IPD' | 'OPD' | '',
          cghsRateEffectiveDate: String(
            b.cghs_rate_effective_date ??
              workMeta.cghsRateEffectiveDate ??
              resolveCghsOmReference(
                String(b.treatment_period ?? workMeta.treatmentPeriod ?? ''),
                String(workMeta.hospitalBillDate ?? ''),
                entries
              )
          ),
          city: String(b.city || ''),
          cityClass: String(b.city_class || 'Y-City'),
          tier: String(b.tier || 'TIER II'),
          facility: String(b.facility || 'NABH'),
          ward: String(b.ward || 'GENERAL WARD'),
          basicPay: Number(b.basic_pay) || 0,
          entries,
          totalBilled: computedSummary.billed,
          grossBilledAmount: computedSummary.grossBilled,
          billAdjustmentsAmount: computedSummary.billAdjustments,
          totalPayable: computedSummary.payable,
          totalDeduction: computedSummary.deduction,
          cghsMatchedAmount: computedSummary.cghsMatchedAmount,
          medicineAllowedAmount: computedSummary.medicineAllowedAmount,
          consumablesAllowedAmount: computedSummary.consumablesAllowedAmount,
          cghsCeilingDeduction: computedSummary.cghsCeilingDeduction,
          nonAdmissibleAmount: computedSummary.nonAdmissibleAmount,
          includedInPackageAmount: computedSummary.includedInPackageAmount,
          pendingVerificationAmount: computedSummary.pendingVerificationAmount,
          totalAdmissibleAmount: computedSummary.totalAdmissibleAmount,
          status: b.status === 'Draft' ? 'Draft' : 'Finalized',
          auditDate: String(b.audit_date || new Date().toISOString()),
          auditedBy: String(b.audited_by || ''),
          createdAt: String(b.created_at || b.audit_date || new Date().toISOString()),
          updatedAt: String(b.updated_at || b.audit_date || new Date().toISOString()),
          documents: [],
        };
      });

      const configRow = cfgRes.data as Record<string, unknown> | null;
      const config = configRow
        ? {
            ocrMode: configRow.ocr_mode === 'optional_ai' ? 'optional_ai' : 'local',
            aiAssistanceEnabled: Boolean(configRow.ai_assistance_enabled),
            slab1: Number(configRow.slab1) || 47600,
            slab2: Number(configRow.slab2) || 63100,
            sessionTimeout: Number(configRow.session_timeout) || 30,
            maxAttempts: Number(configRow.max_attempts) || 5,
            lockoutDuration: Number(configRow.lockout_duration) || 15,
            requireRegistrationApproval: Boolean(configRow.require_registration_approval),
          }
        : null;

      const importHistory = (importRes.data || []).map((h: Record<string, unknown>) => ({
        date: String(h.created_at || new Date().toISOString()),
        fileName: String(h.file_name || ''),
        records: Number(h.records) || 0,
        user: String(h.imported_by || ''),
        status: String(h.status || 'Success'),
      }));

      let users: Array<Record<string, unknown>> = [auth.profile];
      let auditLog: Array<Record<string, unknown>> = [];
      let loginHistory: Array<Record<string, unknown>> = [];

      if (isAdmin && adminData) {
        const [usersRes, auditRes, loginRes, authListRes, writerMetaMap] = adminData;
        const mobileByUid = new Map<string, string>();
        const approvalByUid = new Map<string, unknown>();
        const authMetaByUid = new Map<string, Record<string, unknown>>();
        for (const au of authListRes?.data?.users || []) {
          authMetaByUid.set(au.id, (au.user_metadata || {}) as Record<string, unknown>);
          const mob = normalizeMobileNumber(String(au.user_metadata?.mobile || au.phone || ''));
          if (mob) mobileByUid.set(au.id, mob);
          if (au.user_metadata?.approval_status !== undefined) {
            approvalByUid.set(au.id, au.user_metadata.approval_status);
          }
        }
        if (usersRes.data) {
          users = usersRes.data.map((u: Record<string, unknown>) => {
            const uid = String(u.id || '');
            return mapProfileRow(
              u,
              mobileByUid.get(uid),
              approvalByUid.get(uid),
              authMetaByUid.get(uid),
              writerMetaMap.get(uid) || null
            );
          });
        }
        if (auditRes.data) {
          auditLog = auditRes.data.map((a: Record<string, unknown>) => ({
            timestamp: String(a.created_at || ''),
            user: String(a.username || ''),
            action: String(a.action || ''),
            details: String(a.details || ''),
            device: String(a.device || ''),
          }));
        }
        if (loginRes.data) {
          loginHistory = loginRes.data.map((l: Record<string, unknown>) => ({
            timestamp: String(l.created_at || ''),
            username: String(l.username || ''),
            success: Boolean(l.success),
            reason: String(l.reason || ''),
            device: String(l.device || ''),
          }));
        }
      } else if (!isAdmin && writerData) {
        const [usersRes, authListRes, writerMetaMap] = writerData;
        const mobileByUid = new Map<string, string>();
        const approvalByUid = new Map<string, unknown>();
        const authMetaByUid = new Map<string, Record<string, unknown>>();
        for (const au of authListRes?.data?.users || []) {
          authMetaByUid.set(au.id, (au.user_metadata || {}) as Record<string, unknown>);
          const mob = normalizeMobileNumber(String(au.user_metadata?.mobile || au.phone || ''));
          if (mob) mobileByUid.set(au.id, mob);
          if (au.user_metadata?.approval_status !== undefined) {
            approvalByUid.set(au.id, au.user_metadata.approval_status);
          }
        }
        if (usersRes.data) {
          const writerOnly = usersRes.data
            .map((u: Record<string, unknown>) => {
              const uid = String(u.id || '');
              return mapProfileRow(
                u,
                mobileByUid.get(uid),
                approvalByUid.get(uid),
                authMetaByUid.get(uid),
                writerMetaMap.get(uid) || null
              );
            })
            .filter((u) => u.role === 'writer');
          users = [auth.profile, ...writerOnly.filter((w) => w.id !== auth.profile.id)];
        }
      }

      const draftRow = draftRes.data as Record<string, unknown> | null;
      let savedDraft: Record<string, unknown> | null = draftRow
        ? {
            ...(typeof draftRow.draft_data === 'object' && draftRow.draft_data
              ? (draftRow.draft_data as Record<string, unknown>)
              : {}),
            files: [],
          }
        : null;

      if (!savedDraft) {
        try {
          const { data: workRow } = await client
            .from('user_work')
            .select('*')
            .eq('id', `active-draft-${auth.uid}`)
            .maybeSingle();
          if (workRow && typeof workRow.content === 'object' && workRow.content) {
            savedDraft = { ...(workRow.content as Record<string, unknown>), files: [] };
          }
        } catch {
          // ignore if user_work table has not been migrated yet
        }
      }

      if (savedDraft) {
        savedDraft = { ...savedDraft, files: [] };
      }

      const synonymRows = (synonymsRes as { data?: Array<Record<string, unknown>> } | null)?.data;
      const medicalSynonyms = Array.isArray(synonymRows)
        ? synonymRows.map((s) => ({
            id: String(s.id || ''),
            originalDescription: String(s.original_description || ''),
            normalizedDescription: String(s.normalized_description || ''),
            cghsProcedureName: String(s.cghs_procedure_name || ''),
            cghsCode: String(s.cghs_code || ''),
            itemCategory: String(s.item_category || 'CGHS_PROCEDURE'),
            verificationStatus: s.verification_status === 'revoked' ? 'revoked' : 'approved',
            approvedBy: String(s.approved_by || ''),
            approvalTimestamp: String(s.approval_timestamp || s.created_at || new Date().toISOString()),
          }))
        : [];

      res.json({
        profile: auth.profile,
        bills,
        ...(skipRates ? { ratesSkipped: true } : { cghsMaster: cghsMaster || [] }),
        medicalSynonyms,
        config,
        importHistory,
        users,
        auditLog,
        loginHistory,
        savedDraft,
      });
    } catch (err) {
      console.error('Supabase bootstrap error:', err);
      res.status(500).json({ error: 'Failed to load workspace data from Supabase.' });
    }
  });

  // ---------- IMAGE STORAGE DISABLED (MEMORY-ONLY OCR; TEXT-ONLY PERSISTENCE) ----------
  app.post('/api/supabase/documents/upload', requireSupabaseAuth, (_req: AuthedRequest, res: Response) => {
    res.status(410).json({
      error:
        'Image storage upload is disabled. Uploaded documents are processed temporarily in memory for OCR extraction only.',
    });
  });

  app.get('/api/supabase/documents/:docId/url', requireSupabaseAuth, (_req: AuthedRequest, res: Response) => {
    res.status(410).json({
      error: 'Original document images are not stored on the server.',
    });
  });

  app.delete('/api/supabase/documents/:docId', requireSupabaseAuth, (_req: AuthedRequest, res: Response) => {
    res.json({ ok: true });
  });

  // ---------- USER IN-PROGRESS WORK / DRAFT TEXT-ONLY SYNC ----------
  app.put('/api/supabase/draft', requireSupabaseAuth, rejectWriterRole, async (req: AuthedRequest, res: Response) => {
    const auth = req.sbAuth!;
    const { draft } = req.body as { draft?: Record<string, unknown> };
    if (!draft || typeof draft !== 'object') {
      res.status(400).json({ error: 'Invalid draft payload.' });
      return;
    }

    try {
      // Never store uploaded images or file payloads in draft storage; retain text & audit data only
      const draftWithoutFiles = { ...draft };
      delete draftWithoutFiles.files;
      if (Array.isArray(draftWithoutFiles.entries)) {
        const validatedDraft = validateAndNormalizeBillEntriesServer(
          draftWithoutFiles.entries,
          auth.profile.username,
          auth.profile.role
        );
        if (!validatedDraft.ok) {
          res.status(400).json({ error: validatedDraft.error || 'Invalid Medicine entry in draft.' });
          return;
        }
        draftWithoutFiles.entries = validatedDraft.entries;
      }
      const nowIso = new Date().toISOString();

      const { error } = await auth.client.from('user_drafts').upsert(
        {
          user_id: auth.uid,
          draft_data: draftWithoutFiles,
          files_data: [],
          updated_at: nowIso,
        },
        { onConflict: 'user_id' }
      );
      if (error) throw error;

      // Mirror cleanly into user_work with deterministic ID to avoid duplicate rows
      try {
        const title =
          String(draft.billRef || '').trim() ||
          String(draft.empName || '').trim() ||
          'Active Audit Draft';
        await auth.client.from('user_work').upsert(
          {
            id: `active-draft-${auth.uid}`,
            user_id: auth.uid,
            title,
            content: { ...draftWithoutFiles, files: [] },
            updated_at: nowIso,
          },
          { onConflict: 'id' }
        );
      } catch {
        // non-fatal if user_work table has not been migrated yet
      }

      res.json({ ok: true, updatedAt: nowIso });
    } catch (err) {
      console.error('Supabase draft save error:', err);
      res.status(500).json({ error: 'Failed to save work draft to Supabase.' });
    }
  });

  // ---------- BILLS CRUD (UID-PRESERVING; TEXT & AUDIT DATA ONLY — NO IMAGE STORAGE) ----------
  app.post('/api/supabase/bills', requireSupabaseAuth, rejectWriterRole, async (req: AuthedRequest, res: Response) => {
    const auth = req.sbAuth!;
    const { bill } = req.body as { bill?: Record<string, unknown> };
    if (!bill || !bill.id || !bill.billRef) {
      res.status(400).json({ error: 'Valid bill record is required.' });
      return;
    }

    const billId = String(bill.id).trim();
    const { url, serviceRoleKey } = getSupabaseEnv();
    const adminClient = createAdminClient(url, serviceRoleKey);

    try {
      // Preserve original owner user_id & created_at when updating an existing bill
      const lookupClient = adminClient || auth.client;
      const { data: existingBill, error: findErr } = await lookupClient
        .from('bills')
        .select('*')
        .eq('id', billId)
        .maybeSingle();
      if (findErr) throw findErr;

      if (
        existingBill &&
        existingBill.user_id !== auth.uid &&
        auth.profile.role !== 'admin'
      ) {
        res.status(403).json({ error: 'Forbidden: you cannot modify another user\'s bill.' });
        return;
      }

      const rawEntries = Array.isArray(bill.entries) ? bill.entries : [];
      const existingEntries = Array.isArray(existingBill?.entries)
        ? existingBill.entries
        : undefined;
      const validated = validateAndNormalizeBillEntriesServer(
        rawEntries,
        auth.profile.username,
        auth.profile.role,
        existingEntries
      );
      if (!validated.ok) {
        res.status(400).json({ error: validated.error || 'Invalid bill entries.' });
        return;
      }

      const ownerUid = existingBill ? String(existingBill.user_id) : auth.uid;
      const nowIso = new Date().toISOString();
      const computed = validated.summary;

      const coreBaseRow = {
        id: billId,
        user_id: ownerUid,
        bill_ref: String(bill.billRef),
        emp_name: String(bill.empName || 'Unknown'),
        cisf_no: String(bill.cisfNo || ''),
        hospital: String(bill.hospital || 'Unknown'),
        city: String(bill.city || ''),
        city_class: String(bill.cityClass || 'Y-City'),
        tier: String(bill.tier || 'TIER II'),
        facility: String(bill.facility || 'NABH'),
        ward: String(bill.ward || 'GENERAL WARD'),
        basic_pay: Number(bill.basicPay) || 0,
        entries: validated.entries,
        total_billed: computed.billed,
        total_payable: computed.payable,
        total_deduction: computed.deduction,
        status: bill.status === 'Draft' ? 'Draft' : 'Finalized',
        audit_date: String(bill.auditDate || nowIso),
        audited_by: String(bill.auditedBy || auth.profile.username),
        updated_at: nowIso,
      };
      const extendedBaseRow = {
        ...coreBaseRow,
        cghs_matched_amount: computed.cghsMatchedAmount,
        medicine_allowed_amount: computed.medicineAllowedAmount,
        total_admissible_amount: computed.totalAdmissibleAmount,
      };
      const rowWithCreatedAt = {
        ...extendedBaseRow,
        created_at: existingBill?.created_at
          ? String(existingBill.created_at)
          : String(bill.auditDate || nowIso),
      };

      let row: Record<string, unknown> = rowWithCreatedAt;
      let { error } = await auth.client.from('bills').upsert(row, { onConflict: 'id' });
      if (
        error &&
        (String(error.message || '').toLowerCase().includes('created_at') ||
          String(error.message || '').toLowerCase().includes('cghs_matched_amount') ||
          String(error.message || '').toLowerCase().includes('medicine_allowed_amount') ||
          String(error.message || '').toLowerCase().includes('total_admissible_amount'))
      ) {
        row = {
          ...coreBaseRow,
          ...(existingBill?.created_at || !String(error.message || '').toLowerCase().includes('created_at')
            ? { created_at: existingBill?.created_at ? String(existingBill.created_at) : String(bill.auditDate || nowIso) }
            : {}),
        };
        const retryRes = await auth.client.from('bills').upsert(row, { onConflict: 'id' });
        if (
          retryRes.error &&
          String(retryRes.error.message || '').toLowerCase().includes('created_at')
        ) {
          row = coreBaseRow;
          const retryCore = await auth.client.from('bills').upsert(row, { onConflict: 'id' });
          error = retryCore.error;
        } else {
          error = retryRes.error;
        }
      }
      if (error) throw error;

      const extraMeta = {
        empRank: String(bill.empRank || ''),
        patientName: String(bill.patientName || ''),
        patientRelationship: String(bill.patientRelationship || ''),
        hospitalBillNo: String(bill.hospitalBillNo || ''),
        hospitalBillDate: String(bill.hospitalBillDate || ''),
        treatmentPeriod: String(bill.treatmentPeriod || ''),
        claimType: String(bill.claimType || '') as 'IPD' | 'OPD' | '',
        cghsRateEffectiveDate: String(
          bill.cghsRateEffectiveDate ||
            resolveCghsOmReference(
              String(bill.treatmentPeriod || ''),
              String(bill.hospitalBillDate || ''),
              validated.entries
            )
        ),
      };

      // Sync normalized line items (including all 8 classification fields) non-fatally if bill_entries is migrated
      try {
        const entryWriter =
          ownerUid === auth.uid ? auth.client : adminClient || auth.client;
        await entryWriter.from('bill_entries').delete().eq('bill_id', billId);
        if (validated.entries.length > 0) {
          const entryRows = validated.entries.map((entry, idx) => {
            const cls = resolveEntryClassification(entry);
            const isMed = isEntryMedicineAllowed(entry);
            const isSpecial = cls !== 'CGHS_PROCEDURE' && cls !== 'MANUAL_VERIFICATION';
            const ceiling = computeEntryCeiling(entry);
            const payable = computeEntryPayable(entry, ceiling);
            const deduction = computeEntryDeduction(entry, ceiling);
            return {
              id: `${billId}::${idx + 1}`,
              bill_id: billId,
              user_id: ownerUid,
              sr_no: idx + 1,
              entry_date: entry.date || '',
              treatment: entry.treatment || '',
              cghs_name: entry.cghsName || '',
              qty: Number(entry.qty) || 1,
              billed_amount: Number(entry.billedAmount) || 0,
              cghs_code: isSpecial ? 'N/A' : entry.cghsCode || '',
              cghs_rate: isSpecial
                ? cls === 'INCLUDED_IN_PACKAGE' || cls === 'NON_ADMISSIBLE'
                  ? '0'
                  : 'N/A'
                : entry.cghsRate === null || entry.cghsRate === undefined
                  ? null
                  : String(entry.cghsRate),
              classification: cls,
              ceiling_amount: ceiling,
              deduction_amount: deduction,
              payable_amount: payable,
              status: entry.status,
              remarks: entry.remarks || '',
              is_medicine_allowed: isMed,
              medicine_approved_amount:
                isMed || cls === 'CONSUMABLE' ? Number(entry.medicine_approved_amount) || 0 : 0,
              medicine_approved_by: isSpecial
                ? entry.medicine_approved_by || auth.profile.username
                : null,
              medicine_approved_at: isSpecial ? entry.medicine_approved_at || nowIso : null,
              medicine_approval_remarks: isSpecial ? entry.medicine_approval_remarks || '' : '',
              previous_cghs_match: entry.previousCghsMatch ?? entry.previous_cghs_match ?? null,
              updated_at: nowIso,
            };
          });
          const { error: entryInsErr } = await entryWriter.from('bill_entries').insert(entryRows);
          if (entryInsErr && /classification|check/i.test(String(entryInsErr.message || ''))) {
            const legacyRows = entryRows.map((r) => ({
              ...r,
              classification: r.is_medicine_allowed ? 'MEDICINE' : 'CGHS',
            }));
            await entryWriter.from('bill_entries').insert(legacyRows);
          }
        }
      } catch {
        // non-fatal if bill_entries table has not been migrated yet
      }

      // Persist extracted text & audit snapshot in user_work cleanly keyed by bill id (never store images)
      try {
        const workWriter =
          ownerUid === auth.uid ? auth.client : adminClient || auth.client;
        await workWriter.from('user_work').upsert(
          {
            id: `bill-${row.id}`,
            user_id: ownerUid,
            title: `${row.bill_ref} · ${row.emp_name}`,
            content: { ...row, ...extraMeta, documents: [] },
            updated_at: nowIso,
          },
          { onConflict: 'id' }
        );
        await auth.client.from('user_work').delete().eq('id', `active-draft-${auth.uid}`);
      } catch {
        // non-fatal if user_work table has not been migrated yet
      }

      // Clear saved active draft after saving bill
      await auth.client.from('user_drafts').delete().eq('user_id', auth.uid);

      res.json({
        ok: true,
        bill: {
          id: row.id,
          userId: row.user_id,
          billRef: row.bill_ref,
          empName: row.emp_name,
          empRank: extraMeta.empRank,
          cisfNo: row.cisf_no,
          patientName: extraMeta.patientName,
          patientRelationship: extraMeta.patientRelationship,
          hospital: row.hospital,
          hospitalBillNo: extraMeta.hospitalBillNo,
          hospitalBillDate: extraMeta.hospitalBillDate,
          treatmentPeriod: extraMeta.treatmentPeriod,
          claimType: extraMeta.claimType,
          cghsRateEffectiveDate: extraMeta.cghsRateEffectiveDate,
          city: row.city,
          cityClass: row.city_class,
          tier: row.tier,
          facility: row.facility,
          ward: row.ward,
          basicPay: row.basic_pay,
          entries: row.entries,
          totalBilled: computed.billed,
          grossBilledAmount: computed.grossBilled,
          billAdjustmentsAmount: computed.billAdjustments,
          totalPayable: computed.payable,
          totalDeduction: computed.deduction,
          cghsMatchedAmount: computed.cghsMatchedAmount,
          medicineAllowedAmount: computed.medicineAllowedAmount,
          consumablesAllowedAmount: computed.consumablesAllowedAmount,
          cghsCeilingDeduction: computed.cghsCeilingDeduction,
          nonAdmissibleAmount: computed.nonAdmissibleAmount,
          includedInPackageAmount: computed.includedInPackageAmount,
          pendingVerificationAmount: computed.pendingVerificationAmount,
          totalAdmissibleAmount: computed.totalAdmissibleAmount,
          status: row.status,
          auditDate: row.audit_date,
          auditedBy: row.audited_by,
          createdAt: row.created_at || row.audit_date,
          updatedAt: row.updated_at,
          documents: [],
        },
      });
    } catch (err) {
      console.error('Supabase save bill error:', err);
      res.status(500).json({ error: 'Failed to save bill to Supabase.' });
    }
  });

  app.delete('/api/supabase/bills/:id', requireSupabaseAuth, rejectWriterRole, async (req: AuthedRequest, res: Response) => {
    const auth = req.sbAuth!;
    const billId = String(req.params.id || '').trim();
    if (!billId) {
      res.status(400).json({ error: 'Bill ID is required.' });
      return;
    }
    try {
      const { data: deletedRows, error } = await auth.client
        .from('bills')
        .delete()
        .eq('id', billId)
        .select('id');
      if (error) throw error;
      if (!deletedRows || deletedRows.length === 0) {
        res.status(404).json({ error: 'Bill not found or access denied.' });
        return;
      }

      try {
        await auth.client.from('user_work').delete().eq('id', `bill-${billId}`);
      } catch {
        // non-fatal if user_work table has not been migrated yet
      }
      res.json({ ok: true });
    } catch (err) {
      console.error('Supabase delete bill error:', err);
      res.status(500).json({ error: 'Failed to delete bill.' });
    }
  });

  // ---------- EXCEL MASTER IMPORT & HISTORY (ADMIN) ----------
  app.post('/api/supabase/master-import', requireSupabaseAuth, requireAdminRole, async (req: AuthedRequest, res: Response) => {
    const auth = req.sbAuth!;
    const { records, fileName } = req.body as {
      records?: Array<Record<string, unknown>>;
      fileName?: string;
    };

    if (!Array.isArray(records) || records.length === 0) {
      res.status(400).json({ error: 'No CGHS rate records provided.' });
      return;
    }

    try {
      // Clear existing master list cleanly and insert fresh Excel records in 500-row batches
      const { error: delErr } = await auth.client.from('cghs_rates').delete().neq('id', '');
      if (delErr) throw delErr;

      const chunkSize = 500;
      for (let i = 0; i < records.length; i += chunkSize) {
        const batch = records.slice(i, i + chunkSize).map((r, idx) => ({
          id: String(r.id || `rate-${i + idx + 1}`),
          sno: String(r.sno || ''),
          procedure_name: String(r.procedure_name || ''),
          speciality_classification: String(r.speciality_classification || ''),
          tier: String(r.tier || ''),
          facility: String(r.facility || ''),
          ward: String(r.ward || ''),
          cghs_code: String(r.cghs_code || ''),
          rate: r.rate !== null && r.rate !== undefined ? String(r.rate) : null,
          source_file: String(fileName || r.source_file || 'MASTER LIST.xlsx'),
          import_date: String(r.import_date || new Date().toISOString()),
        }));
        const { error: insErr } = await auth.client.from('cghs_rates').upsert(batch, { onConflict: 'id' });
        if (insErr) throw insErr;
      }

      await auth.client.from('import_history').insert({
        file_name: String(fileName || 'MASTER LIST.xlsx'),
        records: records.length,
        imported_by: auth.profile.username,
        status: 'Success',
      });

      res.json({ ok: true, count: records.length });
    } catch (err) {
      console.error('Supabase master import error:', err);
      res.status(500).json({ error: 'Failed to save Excel master rates to Supabase.' });
    }
  });

  app.delete('/api/supabase/master', requireSupabaseAuth, requireAdminRole, async (req: AuthedRequest, res: Response) => {
    try {
      const { error } = await req.sbAuth!.client.from('cghs_rates').delete().neq('id', '');
      if (error) throw error;
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Failed to clear CGHS master rates.' });
    }
  });

  // ---------- SYSTEM CONFIG & AUDIT LOGS ----------
  app.put('/api/supabase/config', requireSupabaseAuth, requireAdminRole, async (req: AuthedRequest, res: Response) => {
    const { config } = req.body as { config?: Record<string, unknown> };
    if (!config) {
      res.status(400).json({ error: 'Missing config payload.' });
      return;
    }
    const aiAssistanceEnabled = Boolean(config.aiAssistanceEnabled);
    const ocrMode = aiAssistanceEnabled && config.ocrMode === 'optional_ai' ? 'optional_ai' : 'local';
    const basePayload = {
      id: 1,
      slab1: Number(config.slab1) || 47600,
      slab2: Number(config.slab2) || 63100,
      session_timeout: Number(config.sessionTimeout) || 30,
      max_attempts: Number(config.maxAttempts) || 5,
      lockout_duration: Number(config.lockoutDuration) || 15,
      require_registration_approval: Boolean(config.requireRegistrationApproval),
      updated_at: new Date().toISOString(),
    };
    try {
      const { error } = await req.sbAuth!.client
        .from('system_config')
        .upsert(
          {
            ...basePayload,
            ocr_mode: ocrMode,
            ai_assistance_enabled: aiAssistanceEnabled,
          },
          { onConflict: 'id' }
        );
      if (error) {
        if (isSchemaFallbackError(error)) {
          const { error: fallbackErr } = await req.sbAuth!.client
            .from('system_config')
            .upsert(basePayload, { onConflict: 'id' });
          if (fallbackErr) throw fallbackErr;
        } else {
          throw error;
        }
      }
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Failed to update system configuration.' });
    }
  });

  // ---------- SELF-LEARNING VERIFIED MEDICAL DICTIONARY ----------
  const SYNONYM_WORK_PREFIX = '__med_synonym__::';
  const containsPotentialPii = (text: string): boolean => {
    const clean = String(text || '').trim();
    if (!clean) return false;
    if (/\b\d{9,16}\b/.test(clean)) return true; // CISF no, phone, bank account
    if (/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(clean)) return true;
    if (/\b(?:uhid|mrn|ipd\s*no|opd\s*no|patient\s*name|s\/o|w\/o|d\/o)\b/i.test(clean)) return true;
    return false;
  };
  const normalizeDictionaryKey = (text: string): string =>
    String(text || '')
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  app.get('/api/supabase/medical-synonyms', requireSupabaseAuth, rejectWriterRole, async (req: AuthedRequest, res: Response) => {
    const client = req.sbAuth!.client;
    try {
      const { data, error } = await client
        .from('medical_synonyms')
        .select('*')
        .order('approval_timestamp', { ascending: false })
        .limit(2000);
      if (!error && Array.isArray(data)) {
        res.json({
          ok: true,
          synonyms: data.map((s: Record<string, unknown>) => ({
            id: String(s.id || ''),
            originalDescription: String(s.original_description || ''),
            normalizedDescription: String(s.normalized_description || ''),
            cghsProcedureName: String(s.cghs_procedure_name || ''),
            cghsCode: String(s.cghs_code || ''),
            itemCategory: String(s.item_category || 'CGHS_PROCEDURE'),
            verificationStatus: s.verification_status === 'revoked' ? 'revoked' : 'approved',
            approvedBy: String(s.approved_by || ''),
            approvalTimestamp: String(s.approval_timestamp || s.created_at || new Date().toISOString()),
          })),
        });
        return;
      }
      if (error && !isSchemaFallbackError(error)) throw error;

      // Fallback via user_work if SQL migration hasn't been applied yet
      const { url, serviceRoleKey } = getSupabaseEnv();
      const reader = createAdminClient(url, serviceRoleKey) || client;
      const { data: workRows } = await reader
        .from('user_work')
        .select('id, content')
        .like('id', `${SYNONYM_WORK_PREFIX}%`);
      const synonyms = (workRows || [])
        .map((r) => r.content as Record<string, unknown>)
        .filter((c) => c && typeof c === 'object');
      res.json({ ok: true, synonyms });
    } catch {
      res.status(500).json({ error: 'Failed to load verified medical dictionary.' });
    }
  });

  app.post('/api/supabase/medical-synonyms', requireSupabaseAuth, rejectWriterRole, async (req: AuthedRequest, res: Response) => {
    const auth = req.sbAuth!;
    const body = (req.body || {}) as Record<string, unknown>;
    const originalDescription = String(body.originalDescription || '').replace(/\s+/g, ' ').trim();
    const normalizedDescription = normalizeDictionaryKey(
      String(body.normalizedDescription || originalDescription)
    );
    const cghsProcedureName = String(body.cghsProcedureName || '').replace(/\s+/g, ' ').trim();
    const cghsCode = String(body.cghsCode || '').trim().toUpperCase();
    const itemCategory = String(body.itemCategory || 'CGHS_PROCEDURE').trim();
    const verificationStatus = body.verificationStatus === 'revoked' ? 'revoked' : 'approved';

    if (!originalDescription || !normalizedDescription || normalizedDescription.length < 2) {
      res.status(400).json({ error: 'Valid medical item description is required.' });
      return;
    }
    if (containsPotentialPii(originalDescription) || containsPotentialPii(cghsProcedureName)) {
      res.status(400).json({
        error: 'Medical dictionary rejects patient identifiers, phone numbers, emails, or account numbers.',
      });
      return;
    }

    const allowedCategories = new Set([
      'CGHS_PROCEDURE',
      'CGHS',
      'MEDICINE',
      'VACCINE',
      'CONSUMABLE',
      'INCLUDED_IN_PACKAGE',
      'NON_ADMISSIBLE',
      'MANUAL_VERIFICATION',
      'BILL_ADJUSTMENT',
    ]);
    const safeCategory = allowedCategories.has(itemCategory) ? itemCategory : 'CGHS_PROCEDURE';
    const id = String(
      body.id ||
        `ms_${crypto.createHash('sha256').update(`${normalizedDescription}::${cghsCode}`).digest('hex').slice(0, 16)}`
    );
    const nowIso = new Date().toISOString();

    const record = {
      id,
      originalDescription,
      normalizedDescription,
      cghsProcedureName,
      cghsCode,
      itemCategory: safeCategory,
      verificationStatus,
      approvedBy: auth.profile.username,
      approvalTimestamp: nowIso,
    };

    try {
      const { error } = await auth.client.from('medical_synonyms').upsert(
        {
          id: record.id,
          original_description: record.originalDescription,
          normalized_description: record.normalizedDescription,
          cghs_procedure_name: record.cghsProcedureName,
          cghs_code: record.cghsCode,
          item_category: record.itemCategory,
          verification_status: record.verificationStatus,
          approved_by: record.approvedBy,
          approval_timestamp: record.approvalTimestamp,
        },
        { onConflict: 'id' }
      );
      if (error) {
        if (isSchemaFallbackError(error)) {
          await auth.client.from('user_work').upsert(
            {
              id: `${SYNONYM_WORK_PREFIX}${record.id}`,
              user_id: auth.uid,
              content: record,
            },
            { onConflict: 'id' }
          );
        } else {
          throw error;
        }
      }
      res.json({ ok: true, synonym: record });
    } catch {
      res.status(500).json({ error: 'Failed to save verified medical dictionary mapping.' });
    }
  });

  app.delete('/api/supabase/medical-synonyms/:id', requireSupabaseAuth, requireAdminRole, async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id || '').trim();
    if (!id) {
      res.status(400).json({ error: 'Synonym ID is required.' });
      return;
    }
    try {
      const { error } = await req.sbAuth!.client.from('medical_synonyms').delete().eq('id', id);
      if (error && !isSchemaFallbackError(error)) throw error;
      if (error && isSchemaFallbackError(error)) {
        await req.sbAuth!.client.from('user_work').delete().eq('id', `${SYNONYM_WORK_PREFIX}${id}`);
      }
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Failed to delete dictionary mapping.' });
    }
  });

  app.post('/api/supabase/audit-log', requireSupabaseAuth, async (req: AuthedRequest, res: Response) => {
    const auth = req.sbAuth!;
    const { action, details, device } = req.body as {
      action?: string;
      details?: string;
      device?: string;
    };
    if (!action) {
      res.status(400).json({ error: 'Action is required.' });
      return;
    }
    try {
      await auth.client.from('audit_logs').insert({
        user_id: auth.uid,
        username: auth.profile.username,
        action: String(action).slice(0, 80),
        details: String(details || '').slice(0, 500),
        device: String(device || 'Web Browser').slice(0, 100),
      });
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Failed to write audit log.' });
    }
  });

  // ---------- ADMIN USER MANAGEMENT & ROLE-SCOPED WRITER APPROVALS ----------
  async function handleAccountDecision(
    req: AuthedRequest,
    res: Response,
    decision: 'approve' | 'reject',
    writerEndpointOnly: boolean
  ) {
    const targetUsername = String(req.params.username || '').trim();
    if (!targetUsername) {
      res.status(400).json({ error: 'Target username is required.' });
      return;
    }

    const { remarks } = (req.body || {}) as { remarks?: string };
    const cleanRemarks = typeof remarks === 'string' ? remarks.trim().slice(0, 400) : '';

    if (targetUsername.toLowerCase() === req.sbAuth!.profile.username.toLowerCase()) {
      res.status(403).json({ error: 'Self-approval or self-rejection is not permitted.' });
      return;
    }

    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    const writer = admin || req.sbAuth!.client;

    try {
      const [{ data: targetRow, error: findErr }, writerMetaMap] = await Promise.all([
        writer.from('profiles').select('*').ilike('username', targetUsername).maybeSingle(),
        loadWriterMetaMap(admin),
      ]);
      if (findErr) throw findErr;
      if (!targetRow) {
        res.status(404).json({ error: 'Account not found.' });
        return;
      }

      if (String(targetRow.id) === req.sbAuth!.uid) {
        res.status(403).json({ error: 'Self-approval or self-rejection is not permitted.' });
        return;
      }

      let targetAuthMeta: Record<string, unknown> = {};
      if (admin) {
        try {
          const { data: au } = await admin.auth.admin.getUserById(String(targetRow.id));
          targetAuthMeta = (au?.user?.user_metadata || {}) as Record<string, unknown>;
        } catch {
          // ignore
        }
      }
      const mappedTarget = mapProfileRow(
        targetRow as Record<string, unknown>,
        undefined,
        targetAuthMeta?.approval_status,
        targetAuthMeta,
        writerMetaMap.get(String(targetRow.id)) || null
      );

      if (writerEndpointOnly && mappedTarget.role !== 'writer') {
        res.status(403).json({
          error: 'Access denied. Users can only approve or reject Writer registration requests.',
        });
        return;
      }

      if (req.sbAuth!.profile.role !== 'admin' && req.sbAuth!.profile.role !== 'user') {
        res.status(403).json({ error: 'Access denied.' });
        return;
      }

      if (req.sbAuth!.profile.role === 'user' && mappedTarget.role !== 'writer') {
        res.status(403).json({
          error: 'Access denied. Authenticated users can only review Writer registration requests.',
        });
        return;
      }

      if (decision === 'reject' && String(targetRow.username || '').toLowerCase() === 'admin') {
        res.status(400).json({ error: 'Cannot reject primary system admin.' });
        return;
      }

      const nextStatus: ProfileApprovalStatus = decision === 'approve' ? 'active' : 'rejected';
      const updatedRow = await setProfileApprovalStatusBestEffort(
        writer,
        admin,
        String(targetRow.id),
        nextStatus,
        req.sbAuth!.profile.username,
        mappedTarget.role === 'writer' ? { role: 'writer' } : {},
        {
          decision: decision === 'approve' ? 'approved' : 'rejected',
          rejectionRemarks: decision === 'reject' ? cleanRemarks || null : null,
        }
      );

      if (admin) {
        await syncAdminRoleBestEffort(
          admin,
          String(targetRow.id),
          decision === 'approve' && mappedTarget.role === 'admin'
        );
      }

      const auditAction =
        mappedTarget.role === 'writer'
          ? decision === 'approve'
            ? 'WRITER_APPROVE'
            : 'WRITER_REJECT'
          : decision === 'approve'
            ? 'USER_APPROVE'
            : 'USER_REJECT';
      const actorLabel = req.sbAuth!.profile.role === 'admin' ? 'Administrator' : 'User';
      const remarksNote = decision === 'reject' && cleanRemarks ? ` (Remarks: ${cleanRemarks})` : '';

      await (admin || writer).from('audit_logs').insert({
        user_id: req.sbAuth!.uid,
        username: req.sbAuth!.profile.username,
        action: auditAction,
        details: `${actorLabel} ${req.sbAuth!.profile.username} ${decision}d ${mappedTarget.role} registration for ${String(targetRow.username)}${remarksNote}`,
        device: 'Web Browser',
      });

      const finalUser = mapProfileRow(
        updatedRow || (targetRow as Record<string, unknown>),
        mappedTarget.mobile,
        nextStatus === 'active' ? 'approved' : 'rejected',
        {
          ...targetAuthMeta,
          account_role: mappedTarget.role,
          cisf_no: mappedTarget.cisfNo,
          rank: mappedTarget.rank,
          coy: mappedTarget.coy,
          contact_consent: mappedTarget.contactConsent,
          rejection_remarks: decision === 'reject' ? cleanRemarks || null : null,
        },
        await loadWriterMetaForUid(admin || writer, String(targetRow.id))
      );

      res.json({ ok: true, user: finalUser });
    } catch (err) {
      console.error(`Account ${decision} error:`, err);
      res.status(500).json({ error: `Failed to ${decision} registration request.` });
    }
  }

  app.get('/api/supabase/writers/requests', requireSupabaseAuth, requireUnitStaffRole, async (req: AuthedRequest, res: Response) => {
    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    const reader = admin || req.sbAuth!.client;

    try {
      const [{ data: rows, error }, authListRes, writerMetaMap] = await Promise.all([
        reader.from('profiles').select('*').order('created_at', { ascending: false }),
        admin
          ? admin.auth.admin.listUsers({ page: 1, perPage: 1000 })
          : Promise.resolve({ data: null }),
        loadWriterMetaMap(admin),
      ]);
      if (error) throw error;

      const mobileByUid = new Map<string, string>();
      const approvalByUid = new Map<string, unknown>();
      const authMetaByUid = new Map<string, Record<string, unknown>>();
      for (const au of authListRes?.data?.users || []) {
        authMetaByUid.set(au.id, (au.user_metadata || {}) as Record<string, unknown>);
        const mob = normalizeMobileNumber(String(au.user_metadata?.mobile || au.phone || ''));
        if (mob) mobileByUid.set(au.id, mob);
        if (au.user_metadata?.approval_status !== undefined) {
          approvalByUid.set(au.id, au.user_metadata.approval_status);
        }
      }

      const writers = (rows || [])
        .map((r: Record<string, unknown>) => {
          const uid = String(r.id || '');
          return mapProfileRow(
            r,
            mobileByUid.get(uid),
            approvalByUid.get(uid),
            authMetaByUid.get(uid),
            writerMetaMap.get(uid) || null
          );
        })
        .filter((u) => u.role === 'writer');

      res.json({ ok: true, writers });
    } catch (err) {
      console.error('Fetch writer requests error:', err);
      res.status(500).json({ error: 'Failed to load Writer registration requests.' });
    }
  });

  app.post('/api/supabase/writers/:username/approve', requireSupabaseAuth, requireUnitStaffRole, async (req: AuthedRequest, res: Response) => {
    await handleAccountDecision(req, res, 'approve', true);
  });

  app.post('/api/supabase/writers/:username/reject', requireSupabaseAuth, requireUnitStaffRole, async (req: AuthedRequest, res: Response) => {
    await handleAccountDecision(req, res, 'reject', true);
  });

  app.post('/api/supabase/admin/users', requireSupabaseAuth, requireAdminRole, async (req: AuthedRequest, res: Response) => {
    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(503).json({
        error: 'SUPABASE_SERVICE_ROLE_KEY is required for Administrator user creation.',
      });
      return;
    }

    const { username, fullName, email, mobile, password, role, status, coy, cisfNo, rank } = req.body as {
      username?: string;
      fullName?: string;
      email?: string;
      mobile?: string;
      password?: string;
      role?: 'admin' | 'user' | 'writer';
      status?: ProfileApprovalStatus;
      coy?: string;
      cisfNo?: string;
      rank?: string;
    };

    const cleanUsername = String(username || '').trim();
    const cleanName = String(fullName || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    const normalizedMobile = normalizeMobileNumber(String(mobile || ''));
    const rawPassword = String(password || '');
    const targetRole: 'admin' | 'user' | 'writer' =
      role === 'admin' ? 'admin' : role === 'writer' ? 'writer' : 'user';
    const cleanCoy = normalizeWriterCoy(coy);
    const cleanCisfNo = cisfNo ? normalizeCisfNineDigits(cisfNo) : null;
    const cleanRank = String(rank || '').trim();

    if (!cleanUsername || !cleanName || !cleanEmail || !normalizedMobile || !rawPassword) {
      res.status(400).json({
        error: 'Username, full name, email, valid mobile number, and password are required.',
      });
      return;
    }
    if (targetRole === 'writer' && !cleanCoy) {
      res.status(400).json({
        error: 'Valid Coy selection is required for Writer accounts.',
      });
      return;
    }
    if (cisfNo && !cleanCisfNo) {
      res.status(400).json({ error: 'CISF Number must be 9 digits.' });
      return;
    }
    const pwdErr = isStrongPassword(rawPassword);
    if (pwdErr) {
      res.status(400).json({ error: pwdErr });
      return;
    }

    try {
      const targetStatus: ProfileApprovalStatus =
        status === 'inactive' || status === 'pending' || status === 'rejected'
          ? status
          : 'active';
      const { data: created, error: createErr } = await admin.auth.admin.createUser({
        email: cleanEmail,
        password: rawPassword,
        email_confirm: true,
        user_metadata: {
          username: cleanUsername,
          full_name: cleanName,
          mobile: normalizedMobile,
          account_role: targetRole,
          ...(cleanCoy ? { coy: cleanCoy } : {}),
          ...(cleanCisfNo ? { cisf_no: cleanCisfNo } : {}),
          ...(cleanRank ? { rank: cleanRank } : {}),
          ...(targetRole === 'writer' ? { contact_consent: true } : {}),
          approval_status:
            targetStatus === 'pending'
              ? 'pending'
              : targetStatus === 'rejected'
                ? 'rejected'
                : 'approved',
        },
      });
      if (createErr || !created.user) {
        console.error('Admin createUser error:', createErr);
        res.status(400).json({ error: 'Unable to create user account. Username or email may already exist.' });
        return;
      }

      const { error: profErr } = await admin.from('profiles').upsert(
        {
          id: created.user.id,
          username: cleanUsername,
          full_name: cleanName,
          email: cleanEmail,
          role: targetRole,
          status: targetStatus === 'active' ? 'active' : 'inactive',
          registered_via: 'admin',
          ...(cleanCoy ? { coy: cleanCoy } : {}),
          ...(cleanCisfNo ? { cisf_no: cleanCisfNo } : {}),
          ...(cleanRank ? { rank: cleanRank } : {}),
          ...(targetRole === 'writer' ? { contact_consent: true } : {}),
        },
        { onConflict: 'id' }
      );
      if (profErr && isSchemaFallbackError(profErr)) {
        const { error: fallbackErr } = await admin.from('profiles').upsert(
          {
            id: created.user.id,
            username: cleanUsername,
            full_name: cleanName,
            email: cleanEmail,
            role: targetRole === 'admin' ? 'admin' : 'user',
            status: targetStatus === 'active' ? 'active' : 'inactive',
            registered_via: 'admin',
          },
          { onConflict: 'id' }
        );
        if (fallbackErr) throw fallbackErr;
      } else if (profErr) {
        throw profErr;
      }

      if (targetRole === 'writer') {
        await saveWriterMetaWorkBestEffort(admin, created.user.id, {
          role: 'writer',
          cisfNo: cleanCisfNo || '',
          rank: cleanRank,
          coy: cleanCoy,
          mobile: normalizedMobile,
          contactConsent: true,
          approvalStatus: targetStatus === 'active' ? 'approved' : targetStatus,
        });
      }

      await setProfileApprovalStatusBestEffort(
        admin,
        admin,
        created.user.id,
        targetStatus,
        req.sbAuth!.profile.username,
        {
          role: targetRole,
          ...(cleanCoy ? { coy: cleanCoy } : {}),
          ...(cleanCisfNo ? { cisf_no: cleanCisfNo } : {}),
          ...(cleanRank ? { rank: cleanRank } : {}),
        }
      );
      await setProfileMobileBestEffort(admin, created.user.id, normalizedMobile);
      await syncAdminRoleBestEffort(admin, created.user.id, targetRole === 'admin' && targetStatus === 'active');

      res.json({ ok: true, id: created.user.id });
    } catch (err) {
      console.error('Admin create user error:', err);
      res.status(500).json({ error: 'Failed to create user in Supabase.' });
    }
  });

  app.post('/api/supabase/admin/users/:username/approve', requireSupabaseAuth, requireAdminRole, async (req: AuthedRequest, res: Response) => {
    await handleAccountDecision(req, res, 'approve', false);
  });

  app.post('/api/supabase/admin/users/:username/reject', requireSupabaseAuth, requireAdminRole, async (req: AuthedRequest, res: Response) => {
    await handleAccountDecision(req, res, 'reject', false);
  });

  app.put('/api/supabase/admin/users/:username', requireSupabaseAuth, requireAdminRole, async (req: AuthedRequest, res: Response) => {
    const targetUsername = String(req.params.username || '').trim();
    const { role, status, fullName, email, mobile, coy, cisfNo, rank } = req.body as {
      role?: 'admin' | 'user' | 'writer';
      status?: ProfileApprovalStatus;
      fullName?: string;
      email?: string;
      mobile?: string;
      coy?: string;
      cisfNo?: string;
      rank?: string;
    };
    if (!targetUsername) {
      res.status(400).json({ error: 'Target username is required.' });
      return;
    }

    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    const writer = admin || req.sbAuth!.client;

    try {
      const { data: existingProf, error: findErr } = await writer
        .from('profiles')
        .select('*')
        .ilike('username', targetUsername)
        .maybeSingle();
      if (findErr) throw findErr;
      if (!existingProf) {
        res.status(404).json({ error: 'User not found.' });
        return;
      }

      const extraUpdates: Record<string, unknown> = {};
      if (role === 'admin' || role === 'user' || role === 'writer') extraUpdates.role = role;
      if (typeof fullName === 'string' && fullName.trim()) extraUpdates.full_name = fullName.trim();
      if (typeof email === 'string' && email.trim()) extraUpdates.email = email.trim().toLowerCase();
      if (typeof coy === 'string' && coy.trim()) {
        const cleanCoy = normalizeWriterCoy(coy);
        if (!cleanCoy) {
          res.status(400).json({ error: 'Invalid Coy selection.' });
          return;
        }
        extraUpdates.coy = cleanCoy;
      }
      if (typeof cisfNo === 'string' && cisfNo.trim()) {
        const cleanCisf = normalizeCisfNineDigits(cisfNo);
        if (!cleanCisf) {
          res.status(400).json({ error: 'CISF Number must be 9 digits.' });
          return;
        }
        extraUpdates.cisf_no = cleanCisf;
      }
      if (typeof rank === 'string' && rank.trim()) {
        extraUpdates.rank = rank.trim();
      }

      let updatedProf: Record<string, unknown> | null = existingProf as Record<string, unknown>;
      if (status === 'active' || status === 'inactive' || status === 'pending' || status === 'rejected') {
        updatedProf = await setProfileApprovalStatusBestEffort(
          writer,
          admin,
          String(existingProf.id),
          status,
          req.sbAuth!.profile.username,
          extraUpdates,
          { decision: 'status_updated' }
        );
      } else if (Object.keys(extraUpdates).length > 0) {
        const { data: upd, error: updErr } = await writer
          .from('profiles')
          .update(extraUpdates)
          .eq('id', existingProf.id)
          .select('*')
          .maybeSingle();
        if (updErr && !isSchemaFallbackError(updErr)) throw updErr;
        if (upd) updatedProf = upd as Record<string, unknown>;

        if (admin) {
          const existingWorkMeta = await loadWriterMetaForUid(admin, String(existingProf.id));
          if (existingWorkMeta || extraUpdates.role === 'writer' || existingProf.role === 'writer') {
            await saveWriterMetaWorkBestEffort(admin, String(existingProf.id), {
              ...(existingWorkMeta || {}),
              ...(extraUpdates.role ? { role: extraUpdates.role } : {}),
              ...(extraUpdates.coy !== undefined ? { coy: extraUpdates.coy } : {}),
              ...(extraUpdates.cisf_no !== undefined ? { cisfNo: extraUpdates.cisf_no } : {}),
              ...(extraUpdates.rank !== undefined ? { rank: extraUpdates.rank } : {}),
            });
          }
          try {
            const { data: existingAuth } = await admin.auth.admin.getUserById(String(existingProf.id));
            await admin.auth.admin.updateUserById(String(existingProf.id), {
              user_metadata: {
                ...(existingAuth?.user?.user_metadata || {}),
                ...(extraUpdates.role ? { account_role: extraUpdates.role } : {}),
                ...(extraUpdates.coy !== undefined ? { coy: extraUpdates.coy } : {}),
                ...(extraUpdates.cisf_no !== undefined ? { cisf_no: extraUpdates.cisf_no } : {}),
                ...(extraUpdates.rank !== undefined ? { rank: extraUpdates.rank } : {}),
              },
            });
          } catch {
            // ignore
          }
        }
      }

      if (admin && updatedProf?.id && (role === 'admin' || role === 'user' || role === 'writer' || status)) {
        const effectiveRole = role || updatedProf.role;
        const effectiveStatus = status || updatedProf.status;
        await syncAdminRoleBestEffort(
          admin,
          String(updatedProf.id),
          effectiveRole === 'admin' && effectiveStatus === 'active'
        );
      }

      const normalizedMobile = typeof mobile === 'string' ? normalizeMobileNumber(mobile) : null;
      if (admin && updatedProf?.id && normalizedMobile) {
        const { data: existingAuth } = await admin.auth.admin.getUserById(String(updatedProf.id));
        await admin.auth.admin.updateUserById(String(updatedProf.id), {
          user_metadata: {
            ...(existingAuth?.user?.user_metadata || {}),
            mobile: normalizedMobile,
          },
        });
        await setProfileMobileBestEffort(admin, String(updatedProf.id), normalizedMobile);
        const existingWorkMeta = await loadWriterMetaForUid(admin, String(updatedProf.id));
        if (existingWorkMeta) {
          await saveWriterMetaWorkBestEffort(admin, String(updatedProf.id), {
            ...existingWorkMeta,
            mobile: normalizedMobile,
          });
        }
      }

      res.json({ ok: true });
    } catch (err) {
      console.error('Admin update user error:', err);
      res.status(500).json({ error: 'Failed to update user account.' });
    }
  });

  app.put('/api/supabase/admin/users/:username/password', requireSupabaseAuth, requireAdminRole, async (req: AuthedRequest, res: Response) => {
    const targetUsername = String(req.params.username || '').trim();
    const { newPassword } = req.body as { newPassword?: string };
    const rawPwd = String(newPassword || '');
    const pwdErr = isStrongPassword(rawPwd);
    if (!targetUsername || pwdErr) {
      res.status(400).json({ error: pwdErr || 'Valid username and password are required.' });
      return;
    }

    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(503).json({
        error: 'SUPABASE_SERVICE_ROLE_KEY is required to reset user passwords.',
      });
      return;
    }

    try {
      const { data: prof } = await admin
        .from('profiles')
        .select('id')
        .eq('username', targetUsername)
        .maybeSingle();
      if (!prof?.id) {
        res.status(404).json({ error: 'User not found.' });
        return;
      }
      const { error: updErr } = await admin.auth.admin.updateUserById(String(prof.id), {
        password: rawPwd,
      });
      if (updErr) {
        console.error('Admin reset password error:', updErr);
        res.status(400).json({ error: 'Unable to update user password.' });
        return;
      }
      await admin.from('audit_logs').insert({
        user_id: req.sbAuth!.uid,
        username: req.sbAuth!.profile.username,
        action: 'PASSWORD_RESET_BY_ADMIN',
        details: `Administrator ${req.sbAuth!.profile.username} reset password for ${targetUsername}`,
        device: 'Web Browser',
      });
      res.json({ ok: true });
    } catch (err) {
      console.error('Admin password reset error:', err);
      res.status(500).json({ error: 'Failed to reset user password.' });
    }
  });

  app.delete('/api/supabase/admin/users/:username', requireSupabaseAuth, requireAdminRole, async (req: AuthedRequest, res: Response) => {
    const targetUsername = String(req.params.username || '').trim();
    if (
      !targetUsername ||
      targetUsername.toLowerCase() === req.sbAuth!.profile.username.toLowerCase() ||
      targetUsername.toLowerCase() === 'admin'
    ) {
      res.status(400).json({ error: 'Cannot delete this user.' });
      return;
    }

    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(503).json({
        error: 'SUPABASE_SERVICE_ROLE_KEY is required to delete user accounts.',
      });
      return;
    }

    try {
      const { data: prof } = await admin
        .from('profiles')
        .select('id, username')
        .ilike('username', targetUsername)
        .maybeSingle();

      if (prof?.id) {
        if (String(prof.id) === req.sbAuth!.uid) {
          res.status(400).json({ error: 'Cannot delete your own active Administrator account.' });
          return;
        }
        await syncAdminRoleBestEffort(admin, String(prof.id), false);
        try {
          await admin.from('user_work').delete().eq('id', `${WRITER_META_WORK_PREFIX}${String(prof.id)}`);
        } catch {
          // ignore
        }
        await admin.from('profiles').delete().eq('id', String(prof.id));
        await admin.auth.admin.deleteUser(String(prof.id));
        await admin.from('audit_logs').insert({
          user_id: req.sbAuth!.uid,
          username: req.sbAuth!.profile.username,
          action: 'USER_DELETE',
          details: `Administrator ${req.sbAuth!.profile.username} deleted user ${String(prof.username || targetUsername)}`,
          device: 'Web Browser',
        });
      }
      res.json({ ok: true });
    } catch (err) {
      console.error('Admin delete user error:', err);
      res.status(500).json({ error: 'Failed to delete user account.' });
    }
  });

  // ---------- WRITER CLAIM INTAKE & UNIT ADMINISTRATION FORWARDING ----------
  const writerSubmissionCache = new Map<string, { claim: Record<string, unknown>; at: number }>();
  const writerInflightKeys = new Set<string>();

  const sanitizeWriterClaimItemsRaw = (
    rawList: unknown,
    fallbackIdPrefix: string
  ): Array<{
    id: string;
    cisfNo: string;
    rank: string;
    personnelName: string;
    hospitalName: string;
    patientRelation: string;
    amountClaimed: number;
  }> => {
    if (!Array.isArray(rawList)) return [];
    const items: Array<{
      id: string;
      cisfNo: string;
      rank: string;
      personnelName: string;
      hospitalName: string;
      patientRelation: string;
      amountClaimed: number;
    }> = [];
    for (let i = 0; i < rawList.length; i++) {
      const it = rawList[i];
      if (!it || typeof it !== 'object') continue;
      const obj = it as Record<string, unknown>;
      const amt = Number(obj.amountClaimed ?? obj.amount_claimed);
      items.push({
        id: String(obj.id || `${fallbackIdPrefix}-${i + 1}`),
        cisfNo: String(obj.cisfNo ?? obj.cisf_no ?? ''),
        rank: String(obj.rank || ''),
        personnelName: String(obj.personnelName ?? obj.personnel_name ?? ''),
        hospitalName: String(obj.hospitalName ?? obj.hospital_name ?? ''),
        patientRelation: String(obj.patientRelation ?? obj.patient_relation ?? 'Self'),
        amountClaimed: Number.isFinite(amt) ? Math.round(amt * 100) / 100 : 0,
      });
    }
    return items;
  };

  const mapWriterClaimRow = (
    row: Record<string, unknown>,
    fallbackItems?: Array<{
      id: string;
      cisfNo: string;
      rank: string;
      personnelName: string;
      hospitalName: string;
      patientRelation: string;
      amountClaimed: number;
    }>
  ) => {
    const id = String(row.id || '');
    const rawColItems = sanitizeWriterClaimItemsRaw(row.claim_items ?? row.claimItems, id);
    const baseItem = {
      id: `${id || 'claim'}-1`,
      cisfNo: String(row.cisf_no ?? row.cisfNo ?? ''),
      rank: String(row.rank || ''),
      personnelName: String(row.personnel_name ?? row.personnelName ?? ''),
      hospitalName: String(row.hospital_name ?? row.hospitalName ?? ''),
      patientRelation: String(row.patient_relation ?? row.patientRelation ?? 'Self'),
      amountClaimed: Number(row.amount_claimed ?? row.amountClaimed) || 0,
    };
    const claimItems =
      rawColItems.length > 0
        ? rawColItems
        : fallbackItems && fallbackItems.length > 0
          ? fallbackItems
          : baseItem.cisfNo || baseItem.personnelName || baseItem.hospitalName
            ? [baseItem]
            : [];
    const grandTotal =
      claimItems.length > 0
        ? Math.round(claimItems.reduce((s, it) => s + (Number(it.amountClaimed) || 0), 0) * 100) / 100
        : Number(row.amount_claimed ?? row.amountClaimed) || 0;

    const statusHistory = Array.isArray(row.status_history ?? row.statusHistory)
      ? ((row.status_history ?? row.statusHistory) as Array<Record<string, unknown>>)
      : [];
    const status = String(row.status || 'Received');

    let verificationDeclaration: Record<string, unknown> | null = null;
    for (let i = statusHistory.length - 1; i >= 0; i -= 1) {
      const entry = statusHistory[i];
      if (!entry || typeof entry !== 'object') continue;
      if (entry.declarationInvalidated === true) {
        verificationDeclaration = null;
        break;
      }
      if (entry.verificationDeclaration && typeof entry.verificationDeclaration === 'object') {
        verificationDeclaration = entry.verificationDeclaration as Record<string, unknown>;
        break;
      }
    }
    if (!verificationDeclaration && status !== 'Received') {
      const rawDecl = row.verification_declaration ?? row.verificationDeclaration;
      if (rawDecl && typeof rawDecl === 'object') {
        verificationDeclaration = rawDecl as Record<string, unknown>;
      }
    }

    return {
      id,
      writerUserId: String(row.writer_user_id ?? row.writerUserId ?? ''),
      writerUsername: String(row.writer_username ?? row.writerUsername ?? ''),
      writerName: String(row.writer_name ?? row.writerName ?? ''),
      writerCoy: String(row.writer_coy ?? row.writerCoy ?? ''),
      cisfNo: claimItems[0]?.cisfNo || baseItem.cisfNo,
      rank: claimItems[0]?.rank || baseItem.rank,
      personnelName: claimItems[0]?.personnelName || baseItem.personnelName,
      patientRelation: claimItems[0]?.patientRelation || baseItem.patientRelation,
      hospitalName: claimItems[0]?.hospitalName || baseItem.hospitalName,
      billNo: String(row.bill_no ?? row.billNo ?? ''),
      billDate: String(row.bill_date ?? row.billDate ?? ''),
      treatmentDetails: String(row.treatment_details ?? row.treatmentDetails ?? ''),
      amountClaimed: grandTotal,
      claimItems,
      totalClaims: claimItems.length,
      clientSubmissionId: String(row.client_submission_id ?? row.clientSubmissionId ?? '') || undefined,
      remarks: String(row.remarks || ''),
      status,
      unitRemarks: String(row.unit_remarks ?? row.unitRemarks ?? ''),
      reviewedBy: (row.reviewed_by ?? row.reviewedBy ?? null) as string | null,
      reviewedAt: (row.reviewed_at ?? row.reviewedAt ?? null) as string | null,
      forwardedAt: (row.forwarded_at ?? row.forwardedAt ?? null) as string | null,
      verificationDeclaration,
      statusHistory,
      createdAt: String(row.created_at ?? row.createdAt ?? new Date().toISOString()),
      updatedAt: String(row.updated_at ?? row.updatedAt ?? new Date().toISOString()),
    };
  };

  const validateAndBuildVerificationDeclaration = (
    rawDecl: unknown,
    items: ReturnType<typeof sanitizeWriterClaimItemsRaw>,
    auth: NonNullable<AuthedRequest['sbAuth']>,
    writerCoy: string,
    nowIso: string
  ):
    | { ok: true; declaration: Record<string, unknown> }
    | { ok: false; status: number; error: string } => {
    if (!rawDecl || typeof rawDecl !== 'object' || Array.isArray(rawDecl)) {
      return {
        ok: false,
        status: 400,
        error:
          'Bulk Verification & Declaration is mandatory before forwarding medical claims.',
      };
    }

    const declObj = rawDecl as Record<string, unknown>;
    const checklist =
      declObj.checklist && typeof declObj.checklist === 'object' && !Array.isArray(declObj.checklist)
        ? (declObj.checklist as Record<string, unknown>)
        : null;

    if (!checklist) {
      return {
        ok: false,
        status: 400,
        error: 'Verification declaration checklist is missing.',
      };
    }

    if (
      checklist.individualSignatureAvailable !== true ||
      checklist.amountTalliedWithBills !== true ||
      checklist.billSummaryAvailable !== true ||
      checklist.originalDocumentsAttached !== true
    ) {
      return {
        ok: false,
        status: 400,
        error:
          'All 4 mandatory Bulk Verification & Declaration checkboxes must be confirmed before forwarding.',
      };
    }

    const expectedIds = items.map((it) => it.id);
    if (Number(declObj.totalClaimCount) !== items.length) {
      return {
        ok: false,
        status: 400,
        error:
          'Claim count changed since verification. Please re-confirm the Bulk Verification & Declaration before forwarding.',
      };
    }

    if (!Array.isArray(declObj.verifiedClaimIds) || declObj.verifiedClaimIds.length !== items.length) {
      return {
        ok: false,
        status: 400,
        error:
          'Verified claim list mismatch. Please review your claims and re-confirm the Bulk Verification & Declaration.',
      };
    }

    const submittedIds = declObj.verifiedClaimIds.map((id) => String(id || '').trim());
    const submittedSet = new Set(submittedIds);
    if (
      submittedSet.size !== expectedIds.length ||
      expectedIds.some((id) => !submittedSet.has(id))
    ) {
      return {
        ok: false,
        status: 400,
        error:
          'Claims were modified after verification. Please re-confirm the Bulk Verification & Declaration before forwarding.',
      };
    }

    return {
      ok: true,
      declaration: {
        statement: `I hereby certify that I have individually verified all ${items.length} medical claims being forwarded and confirm the following:`,
        checklist: {
          individualSignatureAvailable: true,
          amountTalliedWithBills: true,
          billSummaryAvailable: true,
          originalDocumentsAttached: true,
          coupleCaseDeclarationsSubmitted: Boolean(checklist.coupleCaseDeclarationsSubmitted),
        },
        mandatoryConfirmed: true,
        writerUserId: auth.uid,
        writerUsername: auth.profile.username,
        writerName: auth.profile.fullName,
        writerCoy,
        verifiedClaimIds: expectedIds,
        totalClaimCount: items.length,
        declaredAt: nowIso,
        forwardedAt: nowIso,
      },
    };
  };

  const hydrateFallbackItemsMap = async (
    reader: SupabaseClient,
    rows: Array<Record<string, unknown>>
  ): Promise<Map<string, ReturnType<typeof sanitizeWriterClaimItemsRaw>>> => {
    const out = new Map<string, ReturnType<typeof sanitizeWriterClaimItemsRaw>>();
    const needIds = rows
      .filter((r) => !Array.isArray(r.claim_items) || r.claim_items.length === 0)
      .map((r) => `${WRITER_CLAIM_ITEMS_WORK_PREFIX}${String(r.id || '')}`)
      .filter((id) => id !== WRITER_CLAIM_ITEMS_WORK_PREFIX);
    if (needIds.length === 0) return out;
    try {
      for (let i = 0; i < needIds.length; i += 200) {
        const chunk = needIds.slice(i, i + 200);
        const { data: itemRows } = await reader
          .from('user_work')
          .select('id, content')
          .in('id', chunk);
        for (const w of itemRows || []) {
          const wId = String((w as { id?: unknown }).id || '');
          const claimId = wId.startsWith(WRITER_CLAIM_ITEMS_WORK_PREFIX)
            ? wId.slice(WRITER_CLAIM_ITEMS_WORK_PREFIX.length)
            : '';
          const content = (w as { content?: unknown }).content as Record<string, unknown> | null;
          if (claimId && content && Array.isArray(content.claimItems)) {
            out.set(claimId, sanitizeWriterClaimItemsRaw(content.claimItems, claimId));
          }
        }
      }
    } catch {
      // ignore fallback hydration errors
    }
    return out;
  };

  const validateAndBuildWriterClaimItems = async (
    writer: SupabaseClient,
    rawList: Array<Record<string, unknown>>,
    claimIdPrefix: string
  ): Promise<
    | { ok: true; items: ReturnType<typeof sanitizeWriterClaimItemsRaw>; grandTotal: number }
    | { ok: false; status: number; error: string }
  > => {
    if (!Array.isArray(rawList) || rawList.length === 0) {
      return { ok: false, status: 400, error: 'At least one claim record is required in the application.' };
    }
    if (rawList.length > 100) {
      return { ok: false, status: 400, error: 'Maximum 100 claim records are allowed per application.' };
    }

    const nominalCache = new Map<string, { cisfNo: string; rank: string; fullName: string }>();
    const items: ReturnType<typeof sanitizeWriterClaimItemsRaw> = [];
    let sum = 0;

    for (let i = 0; i < rawList.length; i++) {
      const raw = rawList[i] || {};
      const cleanCisf = normalizeCisfNineDigits(raw.cisfNo ?? raw.cisf_no);
      const cleanHospital = String(raw.hospitalName ?? raw.hospital_name ?? '')
        .replace(/\s+/g, ' ')
        .trim();
      const cleanPatientRelation = String(raw.patientRelation ?? raw.patient_relation ?? '')
        .replace(/\s+/g, ' ')
        .trim();
      const parsedAmount = Number(raw.amountClaimed ?? raw.amount_claimed ?? raw.amount);

      if (!cleanCisf) {
        return {
          ok: false,
          status: 400,
          error: `Claim #${i + 1}: CISF No. must be a 9-digit number.`,
        };
      }
      if (!cleanHospital || cleanHospital.length < 2 || cleanHospital.length > 200) {
        return {
          ok: false,
          status: 400,
          error: `Claim #${i + 1}: Name of Hospital/Laboratory must be between 2 and 200 characters.`,
        };
      }
      if (!cleanPatientRelation || cleanPatientRelation.length < 2 || cleanPatientRelation.length > 160) {
        return {
          ok: false,
          status: 400,
          error: `Claim #${i + 1}: Patient Name & Relation must be between 2 and 160 characters.`,
        };
      }
      if (!Number.isFinite(parsedAmount) || parsedAmount <= 0 || parsedAmount > 100_000_000) {
        return {
          ok: false,
          status: 400,
          error: `Claim #${i + 1}: Amount must be a valid positive number.`,
        };
      }

      let nominalEntry = nominalCache.get(cleanCisf);
      if (!nominalEntry) {
        const fetched = await lookupNominalRollEntry(writer, cleanCisf).catch(() => null);
        if (!fetched || !fetched.rank || !fetched.fullName) {
          return {
            ok: false,
            status: 400,
            error: `CISF No. not found in Nominal Roll. Please contact Admin/User. (CISF ${cleanCisf})`,
          };
        }
        nominalEntry = {
          cisfNo: fetched.cisfNo,
          rank: fetched.rank,
          fullName: fetched.fullName,
        };
        nominalCache.set(cleanCisf, nominalEntry);
      }

      const roundedAmount = Math.round(parsedAmount * 100) / 100;
      sum += roundedAmount;
      const rawItemId = String(raw.id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
      items.push({
        id: rawItemId || `${claimIdPrefix}-${i + 1}`,
        cisfNo: nominalEntry.cisfNo,
        rank: nominalEntry.rank,
        personnelName: nominalEntry.fullName,
        hospitalName: cleanHospital,
        patientRelation: cleanPatientRelation,
        amountClaimed: roundedAmount,
      });
    }

    return {
      ok: true,
      items,
      grandTotal: Math.round(sum * 100) / 100,
    };
  };

  app.get('/api/writer/claims', requireSupabaseAuth, async (req: AuthedRequest, res: Response) => {
    const auth = req.sbAuth!;
    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    const reader = admin || auth.client;

    try {
      let query = reader.from('writer_claims').select('*').order('updated_at', { ascending: false });
      if (auth.profile.role === 'writer') {
        query = query.eq('writer_user_id', auth.uid);
      } else {
        query = query.neq('status', 'Received');
      }
      const { data, error } = await query;
      if (!error) {
        const rows = (data || []) as Array<Record<string, unknown>>;
        const fallbackMap = await hydrateFallbackItemsMap(reader, rows);
        res.json({
          ok: true,
          claims: rows.map((r) => mapWriterClaimRow(r, fallbackMap.get(String(r.id || '')))),
        });
        return;
      }
      if (!isSchemaFallbackError(error)) throw error;

      // Fallback using user_work when writer_claims table hasn't been migrated yet
      let workQ = reader
        .from('user_work')
        .select('id, user_id, content, updated_at')
        .like('id', `${WRITER_CLAIM_WORK_PREFIX}%`)
        .order('updated_at', { ascending: false });
      if (auth.profile.role === 'writer') {
        workQ = workQ.eq('user_id', auth.uid);
      }
      const { data: workRows, error: workErr } = await workQ;
      if (workErr) throw workErr;
      const claims = (workRows || [])
        .map((w) => mapWriterClaimRow(((w as Record<string, unknown>).content || {}) as Record<string, unknown>))
        .filter((c) => (auth.profile.role === 'writer' ? c.writerUserId === auth.uid : c.status !== 'Received'));
      res.json({ ok: true, claims });
    } catch (err) {
      console.error('Fetch writer claims error:', err);
      res.status(500).json({ error: 'Failed to load Writer medical claim submissions.' });
    }
  });

  app.post('/api/writer/claims', requireSupabaseAuth, async (req: AuthedRequest, res: Response) => {
    const auth = req.sbAuth!;
    if (auth.profile.role !== 'writer') {
      res.status(403).json({ error: 'Only active Writer accounts can log individual medical bill intakes.' });
      return;
    }

    const body = req.body as {
      claims?: Array<Record<string, unknown>>;
      clientSubmissionId?: string;
      cisfNo?: string;
      rank?: string;
      personnelName?: string;
      patientRelation?: string;
      hospitalName?: string;
      billNo?: string;
      billDate?: string;
      treatmentDetails?: string;
      amountClaimed?: number | string;
      remarks?: string;
      forwardImmediately?: boolean;
      verificationDeclaration?: unknown;
    };

    const cleanSubId = String(body.clientSubmissionId || '')
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 80);
    const dedupKey = cleanSubId ? `${auth.uid}:${cleanSubId}` : '';

    // Prune stale in-memory submission cache entries (> 10 minutes)
    const nowMs = Date.now();
    if (writerSubmissionCache.size > 500) {
      for (const [k, v] of writerSubmissionCache.entries()) {
        if (nowMs - v.at > 10 * 60 * 1000) writerSubmissionCache.delete(k);
      }
    }

    if (dedupKey) {
      const cached = writerSubmissionCache.get(dedupKey);
      if (cached && nowMs - cached.at <= 10 * 60 * 1000) {
        res.json({ ok: true, claim: cached.claim, duplicatePrevented: true });
        return;
      }
      if (writerInflightKeys.has(dedupKey)) {
        res.status(409).json({ error: 'Application submission is already in progress. Please wait.' });
        return;
      }
      writerInflightKeys.add(dedupKey);
    }

    try {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      const writer = admin || auth.client;

      if (cleanSubId) {
        const { data: dupRow, error: dupErr } = await writer
          .from('writer_claims')
          .select('*')
          .eq('writer_user_id', auth.uid)
          .eq('client_submission_id', cleanSubId)
          .maybeSingle();
        if (!dupErr && dupRow) {
          const mappedDup = mapWriterClaimRow(dupRow as Record<string, unknown>);
          writerSubmissionCache.set(dedupKey, { claim: mappedDup, at: Date.now() });
          res.json({ ok: true, claim: mappedDup, duplicatePrevented: true });
          return;
        }
      }

      const claimId = `wclaim-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      const rawItems: Array<Record<string, unknown>> =
        Array.isArray(body.claims) && body.claims.length > 0
          ? body.claims
          : [
              {
                cisfNo: body.cisfNo,
                hospitalName: body.hospitalName,
                patientRelation: body.patientRelation,
                amountClaimed: body.amountClaimed,
              },
            ];

      const validation = await validateAndBuildWriterClaimItems(writer, rawItems, claimId);
      if (validation.ok === false) {
        res.status(validation.status).json({ error: validation.error });
        return;
      }

      const { items, grandTotal } = validation;
      const primary = items[0];
      const writerCoy = normalizeWriterCoy(auth.profile.coy) || String(auth.profile.coy || '').trim();
      if (auth.profile.role === 'writer' && !writerCoy) {
        res.status(400).json({
          error: 'Your Writer profile does not have a Company (Coy) assigned. Please contact Unit Admin.',
        });
        return;
      }
      const nowIso = new Date().toISOString();
      let verificationDeclaration: Record<string, unknown> | null = null;
      if (body.forwardImmediately) {
        const declValidation = validateAndBuildVerificationDeclaration(
          body.verificationDeclaration,
          items,
          auth,
          writerCoy,
          nowIso
        );
        if (declValidation.ok === false) {
          res.status(declValidation.status).json({ error: declValidation.error });
          return;
        }
        verificationDeclaration = declValidation.declaration;
      }

      const autoAppRef =
        String(body.billNo || '').trim() ||
        `APP-${nowIso.slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
      const cleanBillDate = String(body.billDate || '').trim() || nowIso.slice(0, 10);
      const cleanTreatment = String(body.treatmentDetails || '').trim();
      const cleanRemarks = String(body.remarks || '').trim();
      const initialStatus = body.forwardImmediately ? 'Forwarded' : 'Received';
      const history = [
        {
          status: 'Received',
          by: auth.profile.username,
          at: nowIso,
          remarks:
            items.length > 1
              ? `Application created with ${items.length} medical claims`
              : 'Medical claim received by Coy Writer',
        },
        ...(body.forwardImmediately
          ? [
              {
                status: 'Forwarded',
                by: auth.profile.username,
                at: nowIso,
                remarks: `Forwarded to Unit Administration (${items.length} claim${items.length === 1 ? '' : 's'}) with Bulk Verification & Declaration`,
                verificationDeclaration,
              },
            ]
          : []),
      ];

      const baseRecord = {
        id: claimId,
        writer_user_id: auth.uid,
        writer_username: auth.profile.username,
        writer_name: auth.profile.fullName,
        writer_coy: writerCoy,
        cisf_no: primary.cisfNo,
        rank: primary.rank,
        personnel_name: primary.personnelName,
        patient_relation: primary.patientRelation,
        hospital_name: primary.hospitalName,
        bill_no: autoAppRef,
        bill_date: cleanBillDate,
        treatment_details: cleanTreatment,
        amount_claimed: grandTotal,
        remarks: cleanRemarks,
        status: initialStatus,
        unit_remarks: '',
        reviewed_by: null,
        reviewed_at: null,
        forwarded_at: body.forwardImmediately ? nowIso : null,
        status_history: history,
        created_at: nowIso,
        updated_at: nowIso,
      };

      const fullRecord = {
        ...baseRecord,
        claim_items: items,
        ...(cleanSubId ? { client_submission_id: cleanSubId } : {}),
      };

      let savedClaim: ReturnType<typeof mapWriterClaimRow> | null = null;
      const { error: fullErr } = await writer.from('writer_claims').insert(fullRecord);
      if (!fullErr) {
        savedClaim = mapWriterClaimRow(fullRecord);
      } else if (!isSchemaFallbackError(fullErr)) {
        // Handle unique constraint collision on client_submission_id gracefully
        if (cleanSubId && String((fullErr as { code?: unknown }).code || '') === '23505') {
          const { data: existingDup } = await writer
            .from('writer_claims')
            .select('*')
            .eq('writer_user_id', auth.uid)
            .eq('client_submission_id', cleanSubId)
            .maybeSingle();
          if (existingDup) {
            const mappedDup = mapWriterClaimRow(existingDup as Record<string, unknown>);
            writerSubmissionCache.set(dedupKey, { claim: mappedDup, at: Date.now() });
            res.json({ ok: true, claim: mappedDup, duplicatePrevented: true });
            return;
          }
        }
        throw fullErr;
      } else {
        // Retry core writer_claims columns + store claim_items in user_work metadata
        const { error: baseErr } = await writer.from('writer_claims').insert(baseRecord);
        if (!baseErr) {
          await writer.from('user_work').upsert(
            {
              id: `${WRITER_CLAIM_ITEMS_WORK_PREFIX}${claimId}`,
              user_id: auth.uid,
              title: `${autoAppRef} (${items.length} claims)`,
              content: { claimItems: items, clientSubmissionId: cleanSubId },
              updated_at: nowIso,
            },
            { onConflict: 'id' }
          );
          savedClaim = mapWriterClaimRow(baseRecord, items);
        } else if (!isSchemaFallbackError(baseErr)) {
          throw baseErr;
        } else {
          const { error: workErr } = await writer.from('user_work').upsert(
            {
              id: `${WRITER_CLAIM_WORK_PREFIX}${claimId}`,
              user_id: auth.uid,
              title: `${autoAppRef} · ${primary.cisfNo}`,
              content: fullRecord,
              updated_at: nowIso,
            },
            { onConflict: 'id' }
          );
          if (workErr) throw workErr;
          savedClaim = mapWriterClaimRow(fullRecord);
        }
      }

      if (dedupKey && savedClaim) {
        writerSubmissionCache.set(dedupKey, { claim: savedClaim, at: Date.now() });
      }

      await writer.from('audit_logs').insert({
        user_id: auth.uid,
        username: auth.profile.username,
        action: body.forwardImmediately ? 'WRITER_CLAIM_FORWARD' : 'WRITER_CLAIM_RECEIVE',
        details: `Writer ${auth.profile.username} (${writerCoy}) ${body.forwardImmediately ? 'forwarded' : 'logged'} application ${autoAppRef} (${items.length} claim${items.length === 1 ? '' : 's'}, INR ${grandTotal.toFixed(2)})`,
        device: 'Web Browser',
      });

      res.json({ ok: true, claim: savedClaim });
    } catch (err) {
      console.error('Create writer claim error:', err);
      res.status(500).json({ error: 'Failed to save Writer medical claim.' });
    } finally {
      if (dedupKey) writerInflightKeys.delete(dedupKey);
    }
  });

  app.put('/api/writer/claims/:id', requireSupabaseAuth, async (req: AuthedRequest, res: Response) => {
    const auth = req.sbAuth!;
    const claimId = String(req.params.id || '').trim();
    if (!claimId) {
      res.status(400).json({ error: 'Claim ID is required.' });
      return;
    }

    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    const writer = admin || auth.client;
    const forwardLockKey = `forward:${claimId}`;

    try {
      let existingRow: Record<string, unknown> | null = null;
      let usingWorkFallback = false;

      const { data: tableRow, error: tableErr } = await writer
        .from('writer_claims')
        .select('*')
        .eq('id', claimId)
        .maybeSingle();

      if (!tableErr) {
        existingRow = (tableRow as Record<string, unknown> | null) || null;
      } else if (isSchemaFallbackError(tableErr)) {
        usingWorkFallback = true;
        const { data: workRow } = await writer
          .from('user_work')
          .select('content')
          .eq('id', `${WRITER_CLAIM_WORK_PREFIX}${claimId}`)
          .maybeSingle();
        if (workRow?.content && typeof workRow.content === 'object') {
          existingRow = workRow.content as Record<string, unknown>;
        }
      } else {
        throw tableErr;
      }

      if (!existingRow) {
        res.status(404).json({ error: 'Medical claim submission not found.' });
        return;
      }

      const fallbackMap = usingWorkFallback
        ? new Map()
        : await hydrateFallbackItemsMap(writer, [existingRow]);
      const current = mapWriterClaimRow(existingRow, fallbackMap.get(claimId));
      const nowIso = new Date().toISOString();
      const body = req.body as Record<string, unknown>;

      if (auth.profile.role === 'writer') {
        if (current.writerUserId !== auth.uid) {
          res.status(403).json({ error: 'You can only manage your own Writer claim submissions.' });
          return;
        }
        const action = String(body.action || 'save');
        if (action === 'forward') {
          if (current.status === 'Forwarded') {
            res.json({ ok: true, claim: current, duplicatePrevented: true });
            return;
          }
          if (current.status !== 'Received' && current.status !== 'Returned') {
            res.status(400).json({ error: 'Only Received or Returned applications can be forwarded.' });
            return;
          }
          if (writerInflightKeys.has(forwardLockKey)) {
            res.status(409).json({ error: 'Forwarding is already in progress. Please wait.' });
            return;
          }
          writerInflightKeys.add(forwardLockKey);
          try {
            const currentItems =
              current.claimItems && current.claimItems.length > 0
                ? current.claimItems
                : [
                    {
                      id: `${claimId}-1`,
                      cisfNo: current.cisfNo,
                      rank: current.rank,
                      personnelName: current.personnelName,
                      hospitalName: current.hospitalName,
                      patientRelation: current.patientRelation || 'Self',
                      amountClaimed: current.amountClaimed,
                    },
                  ];
            const validation = await validateAndBuildWriterClaimItems(
              writer,
              currentItems as unknown as Array<Record<string, unknown>>,
              claimId
            );
            if (validation.ok === false) {
              res.status(validation.status).json({ error: validation.error });
              return;
            }
            const { items, grandTotal } = validation;
            const primary = items[0];
            const currentCoy =
              normalizeWriterCoy(current.writerCoy) || String(current.writerCoy || '').trim();
            const actorCoy =
              normalizeWriterCoy(auth.profile.coy) || String(auth.profile.coy || '').trim();
            // Capture the active Coy when forwarding from Received; preserve original forwarding Coy afterward
            const preservedForwardCoy =
              current.forwardedAt && currentCoy
                ? currentCoy
                : current.status === 'Returned' && currentCoy
                  ? currentCoy
                  : actorCoy || currentCoy;

            const declValidation = validateAndBuildVerificationDeclaration(
              body.verificationDeclaration,
              items,
              auth,
              preservedForwardCoy,
              nowIso
            );
            if (declValidation.ok === false) {
              res.status(declValidation.status).json({ error: declValidation.error });
              return;
            }

            const nextHistory = [
              ...current.statusHistory,
              {
                status: 'Forwarded',
                by: auth.profile.username,
                at: nowIso,
                remarks: `Forwarded to Unit Administration (${items.length} claim${items.length === 1 ? '' : 's'}) with Bulk Verification & Declaration`,
                verificationDeclaration: declValidation.declaration,
              },
            ];
            const baseUpdates = {
              ...(preservedForwardCoy ? { writer_coy: preservedForwardCoy } : {}),
              cisf_no: primary.cisfNo,
              rank: primary.rank,
              personnel_name: primary.personnelName,
              hospital_name: primary.hospitalName,
              patient_relation: primary.patientRelation,
              amount_claimed: grandTotal,
              status: 'Forwarded',
              forwarded_at: current.forwardedAt || nowIso,
              status_history: nextHistory,
              updated_at: nowIso,
            };
            const fullUpdates = { ...baseUpdates, claim_items: items };
            if (usingWorkFallback) {
              await writer.from('user_work').upsert(
                {
                  id: `${WRITER_CLAIM_WORK_PREFIX}${claimId}`,
                  user_id: current.writerUserId,
                  title: `${current.billNo || claimId} · ${primary.cisfNo}`,
                  content: { ...existingRow, ...fullUpdates },
                  updated_at: nowIso,
                },
                { onConflict: 'id' }
              );
            } else {
              const { error: updErr } = await writer
                .from('writer_claims')
                .update(fullUpdates)
                .eq('id', claimId);
              if (updErr) {
                if (!isSchemaFallbackError(updErr)) throw updErr;
                const { error: baseUpdErr } = await writer
                  .from('writer_claims')
                  .update(baseUpdates)
                  .eq('id', claimId);
                if (baseUpdErr) throw baseUpdErr;
                await writer.from('user_work').upsert(
                  {
                    id: `${WRITER_CLAIM_ITEMS_WORK_PREFIX}${claimId}`,
                    user_id: current.writerUserId,
                    title: `${current.billNo || claimId} (${items.length} claims)`,
                    content: { claimItems: items },
                    updated_at: nowIso,
                  },
                  { onConflict: 'id' }
                );
              }
            }
            await writer.from('audit_logs').insert({
              user_id: auth.uid,
              username: auth.profile.username,
              action: 'WRITER_CLAIM_FORWARD',
              details: `Writer ${auth.profile.username} forwarded application ${current.billNo || claimId} (${items.length} claim${items.length === 1 ? '' : 's'}, INR ${grandTotal.toFixed(2)})`,
              device: 'Web Browser',
            });
            res.json({ ok: true, claim: mapWriterClaimRow({ ...existingRow, ...fullUpdates }, items) });
            return;
          } finally {
            writerInflightKeys.delete(forwardLockKey);
          }
        }

        if (current.status !== 'Received' && current.status !== 'Returned') {
          res.status(400).json({ error: 'Forwarded claims cannot be edited unless returned by Unit Office.' });
          return;
        }

        const rawItems: Array<Record<string, unknown>> =
          Array.isArray(body.claims) && body.claims.length > 0
            ? (body.claims as Array<Record<string, unknown>>)
            : [
                {
                  cisfNo: body.cisfNo !== undefined ? body.cisfNo : current.cisfNo,
                  hospitalName: body.hospitalName !== undefined ? body.hospitalName : current.hospitalName,
                  patientRelation:
                    body.patientRelation !== undefined ? body.patientRelation : current.patientRelation,
                  amountClaimed:
                    body.amountClaimed !== undefined ? body.amountClaimed : current.amountClaimed,
                },
              ];

        const validation = await validateAndBuildWriterClaimItems(writer, rawItems, claimId);
        if (validation.ok === false) {
          res.status(validation.status).json({ error: validation.error });
          return;
        }
        const { items, grandTotal } = validation;
        const primary = items[0];

        const nextHistory = current.verificationDeclaration
          ? [
              ...current.statusHistory,
              {
                status: current.status,
                by: auth.profile.username,
                at: nowIso,
                remarks:
                  'Application claims edited; prior verification declaration invalidated pending re-verification',
                declarationInvalidated: true,
              },
            ]
          : current.statusHistory;

        const baseUpdates = {
          cisf_no: primary.cisfNo,
          rank: primary.rank,
          personnel_name: primary.personnelName,
          patient_relation: primary.patientRelation,
          hospital_name: primary.hospitalName,
          bill_no:
            typeof body.billNo === 'string' && body.billNo.trim() ? body.billNo.trim() : current.billNo,
          bill_date:
            typeof body.billDate === 'string' && body.billDate.trim()
              ? body.billDate.trim()
              : current.billDate,
          treatment_details:
            typeof body.treatmentDetails === 'string'
              ? body.treatmentDetails.trim()
              : current.treatmentDetails,
          amount_claimed: grandTotal,
          remarks: typeof body.remarks === 'string' ? body.remarks.trim() : current.remarks,
          status_history: nextHistory,
          updated_at: nowIso,
        };
        const fullUpdates = { ...baseUpdates, claim_items: items };
        if (usingWorkFallback) {
          await writer.from('user_work').upsert(
            {
              id: `${WRITER_CLAIM_WORK_PREFIX}${claimId}`,
              user_id: current.writerUserId,
              title: `${baseUpdates.bill_no || claimId} · ${primary.cisfNo}`,
              content: { ...existingRow, ...fullUpdates },
              updated_at: nowIso,
            },
            { onConflict: 'id' }
          );
        } else {
          const { error: updErr } = await writer
            .from('writer_claims')
            .update(fullUpdates)
            .eq('id', claimId);
          if (updErr) {
            if (!isSchemaFallbackError(updErr)) throw updErr;
            const { error: baseUpdErr } = await writer
              .from('writer_claims')
              .update(baseUpdates)
              .eq('id', claimId);
            if (baseUpdErr) throw baseUpdErr;
            await writer.from('user_work').upsert(
              {
                id: `${WRITER_CLAIM_ITEMS_WORK_PREFIX}${claimId}`,
                user_id: current.writerUserId,
                title: `${baseUpdates.bill_no || claimId} (${items.length} claims)`,
                content: { claimItems: items },
                updated_at: nowIso,
              },
              { onConflict: 'id' }
            );
          }
        }
        res.json({ ok: true, claim: mapWriterClaimRow({ ...existingRow, ...fullUpdates }, items) });
        return;
      }

      // Admin or Active Unit User reviewing forwarded claim status
      if (auth.profile.role !== 'admin' && auth.profile.role !== 'user') {
        res.status(403).json({ error: 'Active Admin or Unit User privileges are required to review forwarded claims.' });
        return;
      }
      if (current.status === 'Accepted') {
        res.status(409).json({ error: 'Accepted applications are locked and cannot be reverted or modified.' });
        return;
      }
      if (current.status !== 'Forwarded' && current.status !== 'Under Review') {
        res.status(400).json({ error: 'Only Forwarded or Under Review applications can be updated by Unit Administration.' });
        return;
      }
      const nextStatus = String(body.status || '').trim();
      if (nextStatus !== 'Under Review' && nextStatus !== 'Accepted' && nextStatus !== 'Returned') {
        res.status(400).json({ error: 'Unit Administration status must be Under Review, Accepted, or Returned.' });
        return;
      }
      const unitRemarks = typeof body.unitRemarks === 'string' ? body.unitRemarks.trim().slice(0, 400) : '';
      const nextHistory = [
        ...current.statusHistory,
        {
          status: nextStatus,
          by: auth.profile.username,
          at: nowIso,
          ...(unitRemarks ? { remarks: unitRemarks } : {}),
        },
      ];
      const updates = {
        status: nextStatus,
        unit_remarks: unitRemarks,
        reviewed_by: auth.profile.username,
        reviewed_at: nowIso,
        status_history: nextHistory,
        updated_at: nowIso,
      };
      if (usingWorkFallback) {
        await writer.from('user_work').upsert(
          {
            id: `${WRITER_CLAIM_WORK_PREFIX}${claimId}`,
            user_id: current.writerUserId || null,
            title: `${current.cisfNo} · ${current.personnelName}`,
            content: { ...existingRow, ...updates },
            updated_at: nowIso,
          },
          { onConflict: 'id' }
        );
      } else {
        const { error: updErr } = await writer.from('writer_claims').update(updates).eq('id', claimId);
        if (updErr) throw updErr;
      }
      await writer.from('audit_logs').insert({
        user_id: auth.uid,
        username: auth.profile.username,
        action: 'UNIT_WRITER_CLAIM_STATUS',
        details: `${auth.profile.username} updated forwarded Writer application ${current.billNo || claimId} (${current.totalClaims || 1} claim${(current.totalClaims || 1) === 1 ? '' : 's'}) to ${nextStatus}`,
        device: 'Web Browser',
      });
      res.json({ ok: true, claim: mapWriterClaimRow({ ...existingRow, ...updates }, current.claimItems) });
    } catch (err) {
      console.error('Update writer claim error:', err);
      res.status(500).json({ error: 'Failed to update Writer claim status.' });
    }
  });

  const WRITER_EXPORT_BATCH_WORK_PREFIX = '__writer_export_batch__::';
  const WRITER_EXPORT_CLAIM_WORK_PREFIX = '__writer_export_claim__::';
  const ALREADY_INCLUDED_IN_REGISTER_ERROR =
    'This claim has already been included in the Medical Claim Register. Please correct the corresponding register record before deleting this claim.';
  let writerClaimDeleteLockTail: Promise<void> = Promise.resolve();
  const runWithWriterClaimDeleteLock = async <T>(task: () => Promise<T>): Promise<T> => {
    const prev = writerClaimDeleteLockTail;
    let release!: () => void;
    writerClaimDeleteLockTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await task();
    } finally {
      release();
    }
  };

  app.delete(
    '/api/writer/claims/:applicationId/items/:claimItemId',
    requireSupabaseAuth,
    requireUnitStaffRole,
    async (req: AuthedRequest, res: Response) => {
      const auth = req.sbAuth!;
      if (
        auth.profile.status !== 'active' ||
        (auth.profile.role !== 'admin' && auth.profile.role !== 'user')
      ) {
        res.status(403).json({
          error: 'Only active, approved Administrators or Unit Users can permanently delete claims.',
        });
        return;
      }

      const applicationId = String(req.params.applicationId || '').trim();
      const claimItemId = String(req.params.claimItemId || '').trim();
      if (!/^[a-zA-Z0-9._-]{3,120}$/.test(applicationId) || !/^[a-zA-Z0-9._:-]{3,160}$/.test(claimItemId)) {
        res.status(400).json({ error: 'Invalid application ID or claim ID.' });
        return;
      }

      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const reason = String(body.reason || '')
        .replace(/\s+/g, ' ')
        .trim();
      const confirmed = body.confirmed === true;

      if (!confirmed) {
        res.status(400).json({ error: 'Please check the mandatory deletion confirmation box.' });
        return;
      }
      if (reason.length < 1 || reason.length > 500) {
        res.status(400).json({ error: 'Reason for deletion is mandatory (up to 500 characters).' });
        return;
      }

      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      const db = admin || auth.client;
      const compositeClaimId = `${applicationId}::${claimItemId}`;
      const nowIso = new Date().toISOString();

      const clearSubmissionCacheForApp = () => {
        for (const [k, v] of writerSubmissionCache.entries()) {
          if (String(v.claim?.id || '') === applicationId) {
            writerSubmissionCache.delete(k);
          }
        }
      };

      const checkWorkFallbackImported = async (): Promise<boolean> => {
        try {
          const { data: wcWork } = await db
            .from('user_work')
            .select('id, content')
            .eq('id', `${WRITER_EXPORT_CLAIM_WORK_PREFIX}${compositeClaimId}`)
            .maybeSingle();
          const wcContent = (wcWork?.content || null) as Record<string, unknown> | null;
          if (
            wcContent &&
            String(wcContent.importStatus ?? wcContent.import_status ?? '').trim() === 'confirmed'
          ) {
            return true;
          }

          const { data: batchWorks } = await db
            .from('user_work')
            .select('id, content')
            .like('id', `${WRITER_EXPORT_BATCH_WORK_PREFIX}%`);
          for (const bw of (batchWorks || []) as Array<{ content?: Record<string, unknown> }>) {
            const c = bw.content;
            if (!c || String(c.status || '') !== 'confirmed') continue;
            const ids = Array.isArray(c.claimIds ?? c.claim_ids)
              ? ((c.claimIds ?? c.claim_ids) as unknown[]).map((x) => String(x || ''))
              : [];
            if (ids.includes(compositeClaimId)) return true;
          }
        } catch {
          // ignore fallback check errors if table/rows absent
        }
        return false;
      };

      const cleanupWorkFallbackUnconfirmedExport = async () => {
        try {
          const claimWorkId = `${WRITER_EXPORT_CLAIM_WORK_PREFIX}${compositeClaimId}`;
          const { data: wcWork } = await db
            .from('user_work')
            .select('id, content')
            .eq('id', claimWorkId)
            .maybeSingle();
          const wcContent = (wcWork?.content || null) as Record<string, unknown> | null;
          if (wcContent && String(wcContent.importStatus ?? wcContent.import_status ?? '') !== 'confirmed') {
            const batchId = String(wcContent.batchId ?? wcContent.batch_id ?? '').trim();
            await db.from('user_work').delete().eq('id', claimWorkId);
            if (batchId) {
              const batchWorkId = `${WRITER_EXPORT_BATCH_WORK_PREFIX}${batchId}`;
              const { data: bw } = await db
                .from('user_work')
                .select('id, user_id, title, content')
                .eq('id', batchWorkId)
                .maybeSingle();
              const bwContent = (bw?.content || null) as Record<string, unknown> | null;
              if (bwContent && String(bwContent.status || '') === 'pending_confirmation') {
                const { data: remWorkClaims } = await db
                  .from('user_work')
                  .select('id, content')
                  .like('id', `${WRITER_EXPORT_CLAIM_WORK_PREFIX}%`);
                const remainingInBatch = ((remWorkClaims || []) as Array<{ content?: Record<string, unknown> }>)
                  .map((r) => r.content)
                  .filter(
                    (c): c is Record<string, unknown> =>
                      Boolean(c) && String(c?.batchId ?? c?.batch_id ?? '') === batchId
                  );
                if (remainingInBatch.length === 0) {
                  await db.from('user_work').delete().eq('id', batchWorkId);
                } else {
                  const nextClaimIds = remainingInBatch.map((c) => String(c.claimId ?? c.claim_id ?? ''));
                  const nextTotal =
                    Math.round(
                      remainingInBatch.reduce(
                        (s, c) => s + (Number(c.amountClaimed ?? c.amount_claimed) || 0),
                        0
                      ) * 100
                    ) / 100;
                  await db
                    .from('user_work')
                    .update({
                      content: {
                        ...bwContent,
                        recordCount: remainingInBatch.length,
                        totalAmount: nextTotal,
                        claimIds: nextClaimIds,
                      },
                      updated_at: nowIso,
                    })
                    .eq('id', batchWorkId);
                }
              }
            }
          }
        } catch {
          // best-effort fallback export cleanup
        }
      };

      const writeMinimalDeletionAudit = async (params: {
        billNo: string;
        amount: number;
      }) => {
        try {
          const claimRef = params.billNo ? `${params.billNo} (${claimItemId})` : `${applicationId} (${claimItemId})`;
          await db.from('audit_logs').insert({
            user_id: auth.uid,
            username: auth.profile.username,
            action: 'WRITER_CLAIM_PERMANENT_DELETE',
            details: `Permanently deleted claim ${claimRef} | Amount: INR ${params.amount.toFixed(2)} | Reason: ${reason} | Authority: ${auth.profile.username} (${auth.profile.role}) | Timestamp: ${nowIso}`,
            device: 'Web Browser',
          });
        } catch {
          // non-fatal audit log write
        }
      };

      try {
        if (await checkWorkFallbackImported()) {
          res.status(409).json({ error: ALREADY_INCLUDED_IN_REGISTER_ERROR });
          return;
        }

        const { data: rpcData, error: rpcErr } = await db.rpc('delete_writer_claim_item', {
          p_application_id: applicationId,
          p_claim_item_id: claimItemId,
          p_actor_username: auth.profile.username,
          p_actor_role: auth.profile.role,
          p_reason: reason,
          p_actor_user_id: auth.uid,
        });

        if (!rpcErr) {
          const rpcResult = (rpcData || {}) as {
            ok?: boolean;
            code?: string;
            error?: string;
            billNo?: string;
            deletedAmount?: number;
            applicationDeleted?: boolean;
            updatedClaim?: Record<string, unknown> | null;
          };

          if (rpcResult.ok !== true) {
            const status =
              rpcResult.code === 'CLAIM_ALREADY_IMPORTED'
                ? 409
                : rpcResult.code === 'NOT_FOUND' || rpcResult.code === 'ITEM_NOT_FOUND'
                  ? 404
                  : 400;
            res.status(status).json({
              error:
                rpcResult.code === 'CLAIM_ALREADY_IMPORTED'
                  ? ALREADY_INCLUDED_IN_REGISTER_ERROR
                  : rpcResult.error || 'Unable to permanently delete this medical claim.',
            });
            return;
          }

          await cleanupWorkFallbackUnconfirmedExport();
          clearSubmissionCacheForApp();

          const updatedClaim =
            rpcResult.applicationDeleted || !rpcResult.updatedClaim
              ? null
              : mapWriterClaimRow(rpcResult.updatedClaim);

          await writeMinimalDeletionAudit({
            billNo: String(rpcResult.billNo || ''),
            amount: Number(rpcResult.deletedAmount) || 0,
          });

          res.json({
            ok: true,
            applicationId,
            deletedClaimItemId: claimItemId,
            applicationDeleted: Boolean(rpcResult.applicationDeleted),
            updatedClaim,
          });
          return;
        }

        if (!isSchemaFallbackError(rpcErr)) {
          throw rpcErr;
        }

        // Schema/RPC fallback path when delete_writer_claim_item RPC is not installed yet
        const outcome = await runWithWriterClaimDeleteLock(async () => {
          // 1. Check reconciliation & export tables (ignore missing tables)
          const { data: reconRows, error: reconErr } = await db
            .from('writer_claim_reconciliations')
            .select('claim_id')
            .or(`claim_id.eq.${compositeClaimId},and(application_id.eq.${applicationId},item_id.eq.${claimItemId})`)
            .limit(1);
          if (!reconErr && Array.isArray(reconRows) && reconRows.length > 0) {
            return { status: 409 as const, body: { error: ALREADY_INCLUDED_IN_REGISTER_ERROR } };
          }
          if (reconErr && !isSchemaFallbackError(reconErr)) throw reconErr;

          const { data: revConfRows, error: revConfErr } = await db
            .from('writer_claim_reconciliation_reviews')
            .select('id')
            .eq('review_status', 'confirmed')
            .or(`claim_id.eq.${compositeClaimId},and(application_id.eq.${applicationId},item_id.eq.${claimItemId})`)
            .limit(1);
          if (!revConfErr && Array.isArray(revConfRows) && revConfRows.length > 0) {
            return { status: 409 as const, body: { error: ALREADY_INCLUDED_IN_REGISTER_ERROR } };
          }
          if (revConfErr && !isSchemaFallbackError(revConfErr)) throw revConfErr;

          const { data: expRows, error: expErr } = await db
            .from('writer_exported_claims')
            .select('claim_id, import_status, batch_id')
            .or(`claim_id.eq.${compositeClaimId},and(application_id.eq.${applicationId},item_id.eq.${claimItemId})`);
          if (!expErr && Array.isArray(expRows) && expRows.length > 0) {
            const hasConfirmed = expRows.some(
              (r) => String((r as { import_status?: unknown }).import_status || '') === 'confirmed'
            );
            if (hasConfirmed) {
              return { status: 409 as const, body: { error: ALREADY_INCLUDED_IN_REGISTER_ERROR } };
            }
            // Pending export row exists in SQL table without updated trigger/RPC
            return {
              status: 503 as const,
              body: {
                error:
                  'Please execute the supabase_writer_claim_delete.sql migration in Supabase to safely delete unimported exported claims.',
              },
            };
          }
          if (expErr && !isSchemaFallbackError(expErr)) throw expErr;

          // 2. Load parent writer_claims or user_work fallback
          let existingRow: Record<string, unknown> | null = null;
          let usingWorkFallback = false;
          const { data: tableRow, error: tableErr } = await db
            .from('writer_claims')
            .select('*')
            .eq('id', applicationId)
            .maybeSingle();

          if (!tableErr) {
            existingRow = (tableRow as Record<string, unknown> | null) || null;
          } else if (isSchemaFallbackError(tableErr)) {
            usingWorkFallback = true;
            const { data: workRow } = await db
              .from('user_work')
              .select('content')
              .eq('id', `${WRITER_CLAIM_WORK_PREFIX}${applicationId}`)
              .maybeSingle();
            if (workRow?.content && typeof workRow.content === 'object') {
              existingRow = workRow.content as Record<string, unknown>;
            }
          } else {
            throw tableErr;
          }

          if (!existingRow) {
            return { status: 404 as const, body: { error: 'Medical claim application not found.' } };
          }

          const fallbackMap = usingWorkFallback
            ? new Map()
            : await hydrateFallbackItemsMap(db, [existingRow]);
          const current = mapWriterClaimRow(existingRow, fallbackMap.get(applicationId));

          if (
            current.status !== 'Forwarded' &&
            current.status !== 'Under Review' &&
            current.status !== 'Returned' &&
            current.status !== 'Accepted'
          ) {
            return {
              status: 400 as const,
              body: { error: 'Only Forwarded, Under Review, Returned, or Accepted claims can be deleted here.' },
            };
          }

          const items =
            current.claimItems && current.claimItems.length > 0
              ? current.claimItems
              : [
                  {
                    id: `${applicationId}-1`,
                    cisfNo: current.cisfNo,
                    rank: current.rank,
                    personnelName: current.personnelName,
                    hospitalName: current.hospitalName,
                    patientRelation: current.patientRelation || 'Self',
                    amountClaimed: current.amountClaimed,
                  },
                ];

          const targetIdx = items.findIndex((it, idx) => (it.id || `${applicationId}-${idx + 1}`) === claimItemId);
          if (targetIdx === -1) {
            return {
              status: 404 as const,
              body: { error: 'Selected individual medical claim was not found in this application.' },
            };
          }

          const deletedItem = items[targetIdx];
          const remainingItems = items.filter((_, idx) => idx !== targetIdx);

          // Best-effort cleanup of pending/dismissed reconciliation reviews
          try {
            await db
              .from('writer_claim_reconciliation_reviews')
              .delete()
              .in('review_status', ['pending_staff_confirmation', 'dismissed'])
              .or(`claim_id.eq.${compositeClaimId},and(application_id.eq.${applicationId},item_id.eq.${claimItemId})`);
          } catch {
            // ignore if table missing
          }

          await cleanupWorkFallbackUnconfirmedExport();

          if (remainingItems.length === 0) {
            if (usingWorkFallback) {
              const { error: delWorkErr } = await db
                .from('user_work')
                .delete()
                .in('id', [
                  `${WRITER_CLAIM_WORK_PREFIX}${applicationId}`,
                  `${WRITER_CLAIM_ITEMS_WORK_PREFIX}${applicationId}`,
                ]);
              if (delWorkErr) throw delWorkErr;
            } else {
              const { error: delErr } = await db.from('writer_claims').delete().eq('id', applicationId);
              if (delErr) {
                const msg = String((delErr as { message?: unknown }).message || '');
                if (msg.toLowerCase().includes('accepted medical claim')) {
                  return {
                    status: 503 as const,
                    body: {
                      error:
                        'Please execute the supabase_writer_claim_delete.sql migration in Supabase to enable deleting unimported Accepted claims.',
                    },
                  };
                }
                throw delErr;
              }
              await db
                .from('user_work')
                .delete()
                .in('id', [
                  `${WRITER_CLAIM_WORK_PREFIX}${applicationId}`,
                  `${WRITER_CLAIM_ITEMS_WORK_PREFIX}${applicationId}`,
                ]);
            }

            clearSubmissionCacheForApp();
            await writeMinimalDeletionAudit({
              billNo: current.billNo,
              amount: Number(deletedItem.amountClaimed) || 0,
            });

            return {
              status: 200 as const,
              body: {
                ok: true,
                applicationId,
                deletedClaimItemId: claimItemId,
                applicationDeleted: true,
                updatedClaim: null,
              },
            };
          }

          const newTotal =
            Math.round(
              remainingItems.reduce((s, it) => s + (Number(it.amountClaimed) || 0), 0) * 100
            ) / 100;
          const primary = remainingItems[0];
          const baseUpdates = {
            cisf_no: primary.cisfNo,
            rank: primary.rank,
            personnel_name: primary.personnelName,
            hospital_name: primary.hospitalName,
            patient_relation: primary.patientRelation,
            amount_claimed: newTotal,
            updated_at: nowIso,
          };
          const fullUpdates = { ...baseUpdates, claim_items: remainingItems };

          if (usingWorkFallback) {
            const { error: updWorkErr } = await db.from('user_work').upsert(
              {
                id: `${WRITER_CLAIM_WORK_PREFIX}${applicationId}`,
                user_id: current.writerUserId || null,
                title: `${current.billNo || applicationId} · ${primary.cisfNo}`,
                content: { ...existingRow, ...fullUpdates },
                updated_at: nowIso,
              },
              { onConflict: 'id' }
            );
            if (updWorkErr) throw updWorkErr;
          } else {
            const { error: updErr } = await db
              .from('writer_claims')
              .update(fullUpdates)
              .eq('id', applicationId);
            if (updErr) {
              const msg = String((updErr as { message?: unknown }).message || '');
              if (msg.toLowerCase().includes('accepted medical claim')) {
                return {
                  status: 503 as const,
                  body: {
                    error:
                      'Please execute the supabase_writer_claim_delete.sql migration in Supabase to enable deleting unimported Accepted claims.',
                  },
                };
              }
              if (!isSchemaFallbackError(updErr)) throw updErr;
              const { error: baseUpdErr } = await db
                .from('writer_claims')
                .update(baseUpdates)
                .eq('id', applicationId);
              if (baseUpdErr) throw baseUpdErr;
              await db.from('user_work').upsert(
                {
                  id: `${WRITER_CLAIM_ITEMS_WORK_PREFIX}${applicationId}`,
                  user_id: current.writerUserId || null,
                  title: `${current.billNo || applicationId} (${remainingItems.length} claims)`,
                  content: { claimItems: remainingItems },
                  updated_at: nowIso,
                },
                { onConflict: 'id' }
              );
            }
          }

          const updatedClaim = mapWriterClaimRow({ ...existingRow, ...fullUpdates }, remainingItems);
          clearSubmissionCacheForApp();
          await writeMinimalDeletionAudit({
            billNo: current.billNo,
            amount: Number(deletedItem.amountClaimed) || 0,
          });

          return {
            status: 200 as const,
            body: {
              ok: true,
              applicationId,
              deletedClaimItemId: claimItemId,
              applicationDeleted: false,
              updatedClaim,
            },
          };
        });

        res.status(outcome.status).json(outcome.body);
      } catch (err) {
        console.error('Delete writer claim item error:', err);
        const msg = err && typeof err === 'object' ? String((err as { message?: unknown }).message || '') : '';
        if (msg.toLowerCase().includes('access denied') || (err as { code?: unknown })?.code === '42501') {
          res.status(403).json({
            error: 'Only active, approved Administrators or Unit Users can permanently delete claims.',
          });
          return;
        }
        res.status(500).json({ error: 'Failed to permanently delete medical claim.' });
      }
    }
  );

  attachNominalRollServer(app, {
    getSupabaseEnv,
    createAdminClient,
    requireSupabaseAuth,
    requireUnitStaffRole,
  });

  attachWriterExcelExportServer(app, {
    getSupabaseEnv,
    createAdminClient,
    requireSupabaseAuth,
    requireUnitStaffRole,
  });

  attachClaimPortalServer(app, {
    getSupabaseEnv,
    createAdminClient,
    requireSupabaseAuth,
    requireAdminRole,
  });

  attachPortalMonitoringServer(app, {
    getSupabaseEnv,
    createAdminClient,
    requireSupabaseAuth,
    requireAdminRole,
  });

  attachPortalUpdatesServer(app, {
    getSupabaseEnv,
    createAdminClient,
    requireSupabaseAuth,
    requireAdminRole,
    setNoStore: (_req: Request, res: Response, next: NextFunction) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      next();
    },
    logAdminAudit: async ({ actorUsername, action, details }) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) return;
      try {
        await admin.from('audit_logs').insert({
          username: actorUsername,
          action,
          details,
          device: 'Web Browser',
        });
      } catch {
        // Ignore audit insert failure
      }
    },
  });

  attachMedicalFormsServer(app, {
    getSupabaseEnv,
    createAdminClient,
    requireSupabaseAuth,
    requireAdminRole,
    setNoStore: (_req: Request, res: Response, next: NextFunction) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      next();
    },
    logAdminAudit: async ({ actorUsername, action, details }) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) return;
      try {
        await admin.from('audit_logs').insert({
          username: actorUsername,
          action,
          details,
          device: 'Web Browser',
        });
      } catch {
        // Ignore audit insert failure
      }
    },
  });
}

export function buildNonActiveLoginDenialPayload(
  profile: {
    role: 'admin' | 'user' | 'writer';
    status: 'active' | 'inactive' | 'pending' | 'rejected';
    rejectionRemarks?: string | null;
    approvalHistory?: ApprovalHistoryRecord[];
  },
  validPortalMode: 'admin' | 'user' | 'writer' | 'mobile_scanner'
): {
  auditReason: string;
  body: {
    error: string;
    code: string;
    registrationStatus?: 'pending' | 'rejected';
    rejectionReason?: string;
  };
} {
  const isUserOrWriterPortal =
    (validPortalMode === 'user' && profile.role === 'user') ||
    (validPortalMode === 'writer' && profile.role === 'writer');

  const auditReason =
    profile.status === 'pending'
      ? profile.role === 'writer'
        ? 'Writer registration pending approval'
        : 'Account pending Administrator approval'
      : profile.status === 'rejected'
        ? profile.role === 'writer'
          ? 'Writer registration rejected'
          : 'Registration request rejected'
        : profile.role === 'writer'
          ? 'Writer account inactive'
          : 'Account deactivated';

  const denyCode =
    profile.role === 'writer'
      ? profile.status === 'pending'
        ? 'WRITER_PENDING_APPROVAL'
        : profile.status === 'rejected'
          ? 'WRITER_REJECTED'
          : 'WRITER_INACTIVE'
      : profile.status === 'pending'
        ? 'PENDING_APPROVAL'
        : profile.status === 'rejected'
          ? 'ACCOUNT_REJECTED'
          : 'ACCOUNT_INACTIVE';

  if (isUserOrWriterPortal && profile.status === 'pending') {
    return {
      auditReason,
      body: {
        error: REGISTRATION_PENDING_MESSAGE,
        code: denyCode,
        registrationStatus: 'pending',
      },
    };
  }

  if (isUserOrWriterPortal && profile.status === 'rejected') {
    const existingReason =
      (typeof profile.rejectionRemarks === 'string' && profile.rejectionRemarks.trim()) ||
      [...(profile.approvalHistory || [])]
        .reverse()
        .find(
          (entry) =>
            entry.decision === 'rejected' &&
            typeof entry.remarks === 'string' &&
            entry.remarks.trim()
        )
        ?.remarks?.trim() ||
      '';

    return {
      auditReason,
      body: {
        error: REGISTRATION_REJECTED_MESSAGE,
        code: denyCode,
        registrationStatus: 'rejected',
        ...(existingReason ? { rejectionReason: existingReason } : {}),
      },
    };
  }

  const denyError =
    profile.role === 'writer'
      ? 'Your Writer Account is currently inactive. Please contact your Unit Administration.'
      : profile.status === 'pending'
        ? 'Your account is Pending Administrator Approval. You can sign in once an Administrator approves your request.'
        : profile.status === 'rejected'
          ? 'Your registration request was rejected by an Administrator. Access denied.'
          : 'Your account has been deactivated by an Administrator.';

  return {
    auditReason,
    body: {
      error: denyError,
      code: denyCode,
    },
  };
}
