import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Express, NextFunction, Request, Response } from 'express';
import { isValidEmailFormat, isValidEmailOtp } from './src/utils/authz.ts';

export const ADMIN_RECOVERY_OTP_TTL_SECONDS = 300; // 5 minutes
export const ADMIN_RECOVERY_AUTH_TTL_SECONDS = 300; // 5 minutes
export const ADMIN_RECOVERY_RESEND_SECONDS = 60; // 60 seconds
export const ADMIN_RECOVERY_MAX_ATTEMPTS = 3;
export const ADMIN_RECOVERY_LOCKOUT_SECONDS = 900; // 15 minutes
export const ADMIN_RECOVERY_MIN_PASSWORD_LENGTH = 8;

const WORK_CHALLENGE_PREFIX = '__admin_recovery__::ch::';
const WORK_LOCKOUT_PREFIX = '__admin_recovery__::lock::';
const WORK_RATELIMIT_PREFIX = '__admin_recovery__::rl::';
const WORK_SESSION_REV_PREFIX = '__admin_recovery__::srev::';

export interface ActiveAdminRecord {
  uid: string;
  username: string;
  fullName: string;
  authEmail: string;
}

export interface AdminRecoveryDeps {
  getSupabaseEnv: () => {
    url: string;
    anonKey: string;
    serviceRoleKey: string;
    initialAdminEmail: string;
  };
  createAnonClient: (url: string, anonKey: string) => SupabaseClient;
  createAdminClient: (url: string, serviceRoleKey: string) => SupabaseClient | null;
  getOtpSigningSecret: () => string;
  getRequestIp: (req: Request) => string;
  isStrongPassword: (password: string) => string | null;
  findActiveAdminByEmail: (
    admin: SupabaseClient,
    initialAdminEmail: string,
    rawEmail: string
  ) => Promise<ActiveAdminRecord | null>;
  findActiveAdminByUid: (
    admin: SupabaseClient,
    uid: string
  ) => Promise<ActiveAdminRecord | null>;
  requireSupabaseConfigured: (req: Request, res: Response, next: NextFunction) => void;
  requireSupabaseAuth: (req: Request, res: Response, next: NextFunction) => Promise<void>;
  requireAdminRole: (req: Request, res: Response, next: NextFunction) => void;
  onAdminPasswordResetSuccess?: (adminRecord: ActiveAdminRecord, clientIp: string) => void;
}

export interface SessionRevocationRecord {
  revokedBeforeMs: number;
  allowedSessionIds: string[];
}

// Fast local backup cache synced alongside persistent DB storage
const memorySessionRevocations = new Map<string, SessionRevocationRecord>();
const memoryAlertRateLimit = new Map<string, number>();

export function formatIstTimestamp(date: Date = new Date()): string {
  try {
    const formatted = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    }).format(date);
    return `${formatted} IST`;
  } catch {
    return `${date.toISOString()} UTC`;
  }
}

export function maskEmailAddress(email: string): string {
  const clean = String(email || '').trim().toLowerCase();
  const atIdx = clean.indexOf('@');
  if (atIdx <= 0) return '***';
  const local = clean.slice(0, atIdx);
  const domain = clean.slice(atIdx + 1);
  const prefix = local.slice(0, Math.min(2, local.length));
  return `${prefix}***@${domain || '***'}`;
}

export function decodeJwtClaimsUnsafe(token: string): {
  sub?: string;
  iat?: number;
  sessionId?: string;
} {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return {};
    const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      sub?: unknown;
      iat?: unknown;
      session_id?: unknown;
    };
    return {
      sub: typeof parsed.sub === 'string' ? parsed.sub : undefined,
      iat: typeof parsed.iat === 'number' && Number.isFinite(parsed.iat) ? parsed.iat : undefined,
      sessionId: typeof parsed.session_id === 'string' ? parsed.session_id : undefined,
    };
  } catch {
    return {};
  }
}

function hashValue(secret: string, scope: string, value: string): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${scope}:${value}`)
    .digest('hex');
}

function isMissingSchemaObjectError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = String((err as { code?: unknown }).code || '').toUpperCase();
  const msg = String((err as { message?: unknown }).message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === '42883' ||
    code === 'PGRST202' ||
    code === 'PGRST205' ||
    msg.includes('does not exist') ||
    msg.includes('could not find the function') ||
    msg.includes('schema cache')
  );
}

function getSecurityEmailTransportConfig(): {
  configured: boolean;
  provider: 'brevo' | 'resend' | 'none';
  apiKey: string;
  senderEmail: string;
} {
  const brevoKey = String(process.env.BREVO_API_KEY || '').trim();
  const brevoSender = String(process.env.BREVO_SENDER_EMAIL || '').trim();
  if (brevoKey && brevoSender) {
    return {
      configured: true,
      provider: 'brevo',
      apiKey: brevoKey,
      senderEmail: brevoSender,
    };
  }
  const resendKey = String(process.env.RESEND_API_KEY || '').trim();
  const resendSender = String(process.env.RESEND_SENDER_EMAIL || '').trim();
  if (resendKey && resendSender) {
    return {
      configured: true,
      provider: 'resend',
      apiKey: resendKey,
      senderEmail: resendSender,
    };
  }
  return {
    configured: false,
    provider: 'none',
    apiKey: '',
    senderEmail: '',
  };
}

async function sendAdminSecurityAlertEmail(params: {
  recipientEmail: string;
  fullName: string;
  kind: 'password_changed' | 'recovery_locked';
  istTimestamp: string;
  unlockIstTimestamp?: string;
}): Promise<{ sent: boolean; provider: string; detail: string }> {
  const transport = getSecurityEmailTransportConfig();
  if (!transport.configured) {
    return {
      sent: false,
      provider: 'none',
      detail:
        'Custom transactional alert mailer (BREVO_API_KEY / BREVO_SENDER_EMAIL or RESEND_API_KEY / RESEND_SENDER_EMAIL) is not configured on the application server.',
    };
  }

  // Rate-limit security alert dispatches cleanly
  const throttleKey = `${params.kind}:${params.recipientEmail.toLowerCase()}`;
  const lastDispatchedAt = memoryAlertRateLimit.get(throttleKey) || 0;
  const minWindowMs = params.kind === 'recovery_locked' ? 10 * 60 * 1000 : 30 * 1000;
  if (Date.now() - lastDispatchedAt < minWindowMs) {
    return {
      sent: false,
      provider: transport.provider,
      detail: 'Alert notification throttled to prevent duplicate emails.',
    };
  }

  const subject =
    params.kind === 'password_changed'
      ? 'CISF Medical Claim Portal - Password Changed Successfully'
      : 'CISF Medical Claim Portal - Security Alert';

  const textContent =
    params.kind === 'password_changed'
      ? [
          `Dear ${params.fullName || 'Administrator'},`,
          '',
          'Your Administrator password for the CISF Medical Claim Portal was changed successfully.',
          `Date & Time: ${params.istTimestamp}`,
          '',
          'All previous active Administrator sessions across devices have been logged out.',
          '',
          'If you did not authorize this password change, immediately secure your registered email account and contact the Unit Administration / Technical Security team.',
          '',
          'Regards,',
          'CISF Medical Claim Portal Security',
        ].join('\n')
      : [
          `Dear ${params.fullName || 'Administrator'},`,
          '',
          'Security Alert: 3 consecutive incorrect Email OTP attempts were recorded during Administrator password recovery.',
          `Event Time: ${params.istTimestamp}`,
          `Temporary Lockout: Password recovery has been locked for 15 minutes and will automatically unlock at ${params.unlockIstTimestamp || 'the end of the 15-minute window'}.`,
          '',
          'If you did not initiate this password recovery request, review your Audit Log immediately and secure your registered email account.',
          '',
          'Regards,',
          'CISF Medical Claim Portal Security',
        ].join('\n');

  try {
    if (transport.provider === 'brevo') {
      const resp = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'api-key': transport.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          sender: { name: 'CISF Medical Claim Portal', email: transport.senderEmail },
          to: [{ email: params.recipientEmail, name: params.fullName || params.recipientEmail }],
          subject,
          textContent,
        }),
      });
      if (!resp.ok) {
        return {
          sent: false,
          provider: 'brevo',
          detail: `Email provider returned HTTP ${resp.status}.`,
        };
      }
      memoryAlertRateLimit.set(throttleKey, Date.now());
      return { sent: true, provider: 'brevo', detail: 'Delivered via Brevo transactional email.' };
    }

    if (transport.provider === 'resend') {
      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${transport.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: transport.senderEmail,
          to: [params.recipientEmail],
          subject,
          text: textContent,
        }),
      });
      if (!resp.ok) {
        return {
          sent: false,
          provider: 'resend',
          detail: `Email provider returned HTTP ${resp.status}.`,
        };
      }
      memoryAlertRateLimit.set(throttleKey, Date.now());
      return { sent: true, provider: 'resend', detail: 'Delivered via Resend transactional email.' };
    }
  } catch {
    return {
      sent: false,
      provider: transport.provider,
      detail: 'Network error while dispatching security notification email.',
    };
  }

  return { sent: false, provider: 'none', detail: 'No email transport available.' };
}

async function writeRecoveryAudit(
  admin: SupabaseClient | null,
  params: {
    uid?: string | null;
    username: string;
    action: string;
    details: string;
    device?: string;
  }
) {
  if (!admin) return;
  try {
    await admin.from('audit_logs').insert({
      user_id: params.uid || null,
      username: String(params.username || 'system').slice(0, 80),
      action: String(params.action).slice(0, 80),
      details: `${String(params.details || '').slice(0, 440)} (${formatIstTimestamp()})`,
      device: String(params.device || 'Web Browser').slice(0, 100),
    });
  } catch {
    // non-fatal audit logging
  }
}

// ---------- SESSION REVOCATION PERSISTENCE & VERIFICATION ----------

export async function recordAdminSessionRevocation(
  admin: SupabaseClient | null,
  uid: string,
  revokedAtIso: string
): Promise<boolean> {
  const revokedBeforeMs = Date.parse(revokedAtIso) || Date.now();
  memorySessionRevocations.set(uid, { revokedBeforeMs, allowedSessionIds: [] });
  if (!admin) return false;

  try {
    const { error } = await admin.from('admin_session_revocations').upsert(
      {
        user_id: uid,
        revoked_before: revokedAtIso,
        allowed_session_ids: [],
        reason: 'ADMIN_PASSWORD_RESET',
        updated_at: revokedAtIso,
      },
      { onConflict: 'user_id' }
    );
    if (!error) return true;
    if (!isMissingSchemaObjectError(error)) {
      console.error('admin_session_revocations upsert error:', error);
    }
  } catch {
    // try user_work fallback below
  }

  try {
    const { error: workErr } = await admin.from('user_work').upsert(
      {
        id: `${WORK_SESSION_REV_PREFIX}${uid}`,
        user_id: uid,
        title: '__ADMIN_SESSION_REVOCATION__',
        content: {
          revokedBefore: revokedAtIso,
          allowedSessionIds: [],
          reason: 'ADMIN_PASSWORD_RESET',
        },
        updated_at: revokedAtIso,
      },
      { onConflict: 'id' }
    );
    if (!workErr) return true;
  } catch {
    // fall back to in-memory revocation cache
  }
  return true;
}

export async function registerPostResetSessionId(
  admin: SupabaseClient | null,
  uid: string,
  accessToken: string
): Promise<void> {
  const { sessionId } = decodeJwtClaimsUnsafe(accessToken);
  if (!sessionId) return;

  const memEntry = memorySessionRevocations.get(uid);
  if (memEntry && !memEntry.allowedSessionIds.includes(sessionId)) {
    memEntry.allowedSessionIds = [...memEntry.allowedSessionIds.slice(-19), sessionId];
  }

  if (!admin) return;
  try {
    const { data, error } = await admin
      .from('admin_session_revocations')
      .select('revoked_before, allowed_session_ids')
      .eq('user_id', uid)
      .maybeSingle();

    if (!error && data) {
      const existing = Array.isArray(data.allowed_session_ids)
        ? data.allowed_session_ids.filter((s): s is string => typeof s === 'string')
        : [];
      if (!existing.includes(sessionId)) {
        const nextAllowed = [...existing.slice(-19), sessionId];
        await admin
          .from('admin_session_revocations')
          .update({
            allowed_session_ids: nextAllowed,
            updated_at: new Date().toISOString(),
          })
          .eq('user_id', uid);
      }
      return;
    }

    if (error && isMissingSchemaObjectError(error)) {
      const { data: workRow } = await admin
        .from('user_work')
        .select('content')
        .eq('id', `${WORK_SESSION_REV_PREFIX}${uid}`)
        .maybeSingle();
      if (workRow && typeof workRow.content === 'object' && workRow.content) {
        const content = workRow.content as Record<string, unknown>;
        const existing = Array.isArray(content.allowedSessionIds)
          ? content.allowedSessionIds.filter((s): s is string => typeof s === 'string')
          : [];
        if (!existing.includes(sessionId)) {
          await admin.from('user_work').upsert(
            {
              id: `${WORK_SESSION_REV_PREFIX}${uid}`,
              user_id: uid,
              title: '__ADMIN_SESSION_REVOCATION__',
              content: {
                ...content,
                allowedSessionIds: [...existing.slice(-19), sessionId],
              },
              updated_at: new Date().toISOString(),
            },
            { onConflict: 'id' }
          );
        }
      }
    }
  } catch {
    // non-fatal
  }
}

export async function isTokenRevokedForUser(
  admin: SupabaseClient | null,
  uid: string,
  accessToken: string,
  authUserMetadata?: Record<string, unknown>
): Promise<boolean> {
  const { iat, sessionId } = decodeJwtClaimsUnsafe(accessToken);
  if (!iat) return false;

  let record: SessionRevocationRecord | null = null;

  if (admin) {
    try {
      const { data, error } = await admin
        .from('admin_session_revocations')
        .select('revoked_before, allowed_session_ids')
        .eq('user_id', uid)
        .maybeSingle();
      if (!error && data?.revoked_before) {
        const ms = Date.parse(String(data.revoked_before));
        if (Number.isFinite(ms)) {
          record = {
            revokedBeforeMs: ms,
            allowedSessionIds: Array.isArray(data.allowed_session_ids)
              ? data.allowed_session_ids.filter((s): s is string => typeof s === 'string')
              : [],
          };
        }
      } else if (error && isMissingSchemaObjectError(error)) {
        const { data: workRow } = await admin
          .from('user_work')
          .select('content')
          .eq('id', `${WORK_SESSION_REV_PREFIX}${uid}`)
          .maybeSingle();
        const content = workRow?.content as Record<string, unknown> | undefined;
        const revStr = typeof content?.revokedBefore === 'string' ? content.revokedBefore : '';
        const ms = revStr ? Date.parse(revStr) : NaN;
        if (Number.isFinite(ms)) {
          record = {
            revokedBeforeMs: ms,
            allowedSessionIds: Array.isArray(content?.allowedSessionIds)
              ? content.allowedSessionIds.filter((s): s is string => typeof s === 'string')
              : [],
          };
        }
      }
    } catch {
      // fallback to memory/metadata check below
    }
  }

  if (!record) {
    record = memorySessionRevocations.get(uid) || null;
  }

  if (!record && authUserMetadata?.admin_session_revoked_at) {
    const ms = Date.parse(String(authUserMetadata.admin_session_revoked_at));
    if (Number.isFinite(ms)) {
      record = { revokedBeforeMs: ms, allowedSessionIds: [] };
    }
  }

  if (!record) return false;

  const revokedBeforeSec = Math.floor(record.revokedBeforeMs / 1000);
  // Any token issued prior to reset second is unconditionally invalid.
  if (iat < revokedBeforeSec) {
    return true;
  }
  // Once a revocation record exists for this Admin, only sessions created via post-reset login are valid.
  if (sessionId && !record.allowedSessionIds.includes(sessionId)) {
    return true;
  }
  // For the exact reset second without session_id, treat as pre-reset and reject.
  if (iat === revokedBeforeSec && !sessionId) {
    return true;
  }
  return false;
}

// ---------- FALLBACK WORK-TABLE PERSISTENCE IF SQL MIGRATION IS PENDING ----------

interface FallbackChallengeDoc {
  id: string;
  adminUid: string;
  email: string;
  status: 'pending' | 'verified' | 'locked' | 'invalidated' | 'completed' | 'expired';
  otpExpiresAt: string;
  resendAvailableAt: string;
  authTokenHash: string | null;
  authExpiresAt: string | null;
  ipHash: string;
  createdAt: string;
  updatedAt: string;
}

interface FallbackLockoutDoc {
  lockKey: string;
  adminUid: string | null;
  failCount: number;
  lockedUntil: string | null;
  lastFailedAt: string | null;
  autoUnlockLogged: boolean;
  lockoutNotifiedAt: string | null;
}

async function consumeRateLimitPersistent(
  admin: SupabaseClient,
  key: string,
  maxHits: number,
  windowSeconds: number
): Promise<{ allowed: boolean; retryAfterSec: number }> {
  try {
    const { data, error } = await admin.rpc('admin_recovery_consume_rate_limit', {
      p_key: key,
      p_max_hits: maxHits,
      p_window_seconds: windowSeconds,
    });
    if (!error && data && typeof data === 'object') {
      const obj = data as Record<string, unknown>;
      return {
        allowed: Boolean(obj.allowed),
        retryAfterSec: Math.max(0, Number(obj.retry_after_seconds) || 0),
      };
    }
    if (error && !isMissingSchemaObjectError(error)) {
      console.error('admin_recovery_consume_rate_limit error:', error);
    }
  } catch {
    // fallback below
  }

  const now = Date.now();
  const workId = `${WORK_RATELIMIT_PREFIX}${key}`;
  try {
    const { data: row } = await admin.from('user_work').select('user_id, content').eq('id', workId).maybeSingle();
    const content = (row?.content || {}) as { count?: number; resetAtMs?: number };
    const resetAtMs = Number(content.resetAtMs) || 0;
    const prevCount = Number(content.count) || 0;
    if (!row || resetAtMs <= now) {
      const { data: anyProf } = await admin.from('profiles').select('id').limit(1).maybeSingle();
      if (anyProf?.id) {
        await admin.from('user_work').upsert(
          {
            id: workId,
            user_id: anyProf.id,
            title: '__ADMIN_RECOVERY_RL__',
            content: { count: 1, resetAtMs: now + windowSeconds * 1000 },
            updated_at: new Date(now).toISOString(),
          },
          { onConflict: 'id' }
        );
      }
      return { allowed: true, retryAfterSec: 0 };
    }
    if (prevCount >= maxHits) {
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((resetAtMs - now) / 1000)) };
    }
    if (row.user_id) {
      await admin
        .from('user_work')
        .update({
          content: { count: prevCount + 1, resetAtMs },
          updated_at: new Date(now).toISOString(),
        })
        .eq('id', workId);
    }
    return { allowed: true, retryAfterSec: 0 };
  } catch {
    return { allowed: true, retryAfterSec: 0 };
  }
}

async function checkLockoutPersistent(
  admin: SupabaseClient,
  keys: string[]
): Promise<{
  locked: boolean;
  lockedUntil: string | null;
  retryAfterSec: number;
  failCount: number;
  autoUnlocked: boolean;
  unlockedAdminUid: string | null;
  usedFallback?: boolean;
}> {
  const cleanKeys = Array.from(new Set(keys.map((k) => k.trim()).filter(Boolean)));
  if (cleanKeys.length === 0) {
    return {
      locked: false,
      lockedUntil: null,
      retryAfterSec: 0,
      failCount: 0,
      autoUnlocked: false,
      unlockedAdminUid: null,
    };
  }

  try {
    const { data, error } = await admin.rpc('admin_recovery_check_lockout', {
      p_keys: cleanKeys,
    });
    if (!error && data && typeof data === 'object') {
      const obj = data as Record<string, unknown>;
      return {
        locked: Boolean(obj.locked),
        lockedUntil: typeof obj.locked_until === 'string' ? obj.locked_until : null,
        retryAfterSec: Math.max(0, Number(obj.retry_after_seconds) || 0),
        failCount: Math.max(0, Number(obj.fail_count) || 0),
        autoUnlocked: Boolean(obj.auto_unlocked),
        unlockedAdminUid: typeof obj.unlocked_admin_uid === 'string' ? obj.unlocked_admin_uid : null,
        usedFallback: false,
      };
    }
    if (error && !isMissingSchemaObjectError(error)) {
      console.error('admin_recovery_check_lockout error:', error);
    }
  } catch {
    // fallback below
  }

  const now = Date.now();
  let maxUntilMs = 0;
  let maxFails = 0;
  let autoUnlocked = false;
  let unlockedUid: string | null = null;

  for (const key of cleanKeys) {
    const workId = `${WORK_LOCKOUT_PREFIX}${key}`;
    const { data: row } = await admin.from('user_work').select('user_id, content').eq('id', workId).maybeSingle();
    const doc = (row?.content || null) as FallbackLockoutDoc | null;
    if (!doc) continue;

    const lockedUntilMs = doc.lockedUntil ? Date.parse(doc.lockedUntil) : 0;
    if (lockedUntilMs > now) {
      if (lockedUntilMs > maxUntilMs) maxUntilMs = lockedUntilMs;
      maxFails = Math.max(maxFails, doc.failCount || 3);
    } else if (doc.lockedUntil && lockedUntilMs <= now) {
      if (!doc.autoUnlockLogged) {
        autoUnlocked = true;
        unlockedUid = doc.adminUid || unlockedUid;
      }
      if (row?.user_id) {
        await admin.from('user_work').upsert(
          {
            id: workId,
            user_id: row.user_id,
            title: '__ADMIN_RECOVERY_LOCKOUT__',
            content: {
              ...doc,
              failCount: 0,
              lockedUntil: null,
              autoUnlockLogged: true,
              lockoutNotifiedAt: null,
            },
            updated_at: new Date(now).toISOString(),
          },
          { onConflict: 'id' }
        );
      }
    }
  }

  return {
    locked: maxUntilMs > now,
    lockedUntil: maxUntilMs > now ? new Date(maxUntilMs).toISOString() : null,
    retryAfterSec: maxUntilMs > now ? Math.max(1, Math.ceil((maxUntilMs - now) / 1000)) : 0,
    failCount: maxFails,
    autoUnlocked,
    unlockedAdminUid: unlockedUid,
    usedFallback: true,
  };
}

async function issueChallengePersistent(
  admin: SupabaseClient,
  params: {
    challengeId: string;
    adminUid: string;
    email: string;
    ipHash: string;
    lockKeys: string[];
  }
): Promise<{
  ok: boolean;
  locked?: boolean;
  lockedUntil?: string | null;
  retryAfterSec?: number;
  cooldown?: boolean;
  waitSeconds?: number;
  resendAvailableAt?: string;
  otpExpiresAt?: string;
  autoUnlocked?: boolean;
  unlockedAdminUid?: string | null;
}> {
  try {
    const { data, error } = await admin.rpc('admin_recovery_issue_challenge', {
      p_challenge_id: params.challengeId,
      p_admin_uid: params.adminUid,
      p_email: params.email,
      p_ip_hash: params.ipHash,
      p_otp_ttl_seconds: ADMIN_RECOVERY_OTP_TTL_SECONDS,
      p_resend_seconds: ADMIN_RECOVERY_RESEND_SECONDS,
      p_lock_keys: params.lockKeys,
    });
    if (!error && data && typeof data === 'object') {
      const obj = data as Record<string, unknown>;
      return {
        ok: Boolean(obj.ok),
        locked: Boolean(obj.locked),
        lockedUntil: typeof obj.locked_until === 'string' ? obj.locked_until : null,
        retryAfterSec: Math.max(0, Number(obj.retry_after_seconds) || 0),
        cooldown: Boolean(obj.cooldown),
        waitSeconds: Math.max(0, Number(obj.wait_seconds) || 0),
        resendAvailableAt:
          typeof obj.resend_available_at === 'string' ? obj.resend_available_at : undefined,
        otpExpiresAt: typeof obj.otp_expires_at === 'string' ? obj.otp_expires_at : undefined,
        autoUnlocked: Boolean(obj.auto_unlocked),
        unlockedAdminUid: typeof obj.unlocked_admin_uid === 'string' ? obj.unlocked_admin_uid : null,
      };
    }
    if (error && !isMissingSchemaObjectError(error)) {
      console.error('admin_recovery_issue_challenge error:', error);
    }
  } catch {
    // fallback below
  }

  // Fallback persistence using user_work
  const lockStatus = await checkLockoutPersistent(admin, params.lockKeys);
  if (lockStatus.locked) {
    return {
      ok: false,
      locked: true,
      lockedUntil: lockStatus.lockedUntil,
      retryAfterSec: lockStatus.retryAfterSec,
      autoUnlocked: false,
    };
  }

  const now = Date.now();
  const { data: existingRows } = await admin
    .from('user_work')
    .select('id, content')
    .eq('user_id', params.adminUid)
    .like('id', `${WORK_CHALLENGE_PREFIX}%`);

  for (const r of existingRows || []) {
    const c = (r.content || {}) as FallbackChallengeDoc;
    if (c.status === 'pending' || c.status === 'verified') {
      const resendMs = Date.parse(c.resendAvailableAt || '');
      if (Number.isFinite(resendMs) && resendMs > now) {
        return {
          ok: false,
          cooldown: true,
          waitSeconds: Math.max(1, Math.ceil((resendMs - now) / 1000)),
          resendAvailableAt: c.resendAvailableAt,
          autoUnlocked: lockStatus.autoUnlocked,
          unlockedAdminUid: lockStatus.unlockedAdminUid,
        };
      }
      await admin
        .from('user_work')
        .update({
          content: { ...c, status: 'invalidated', authTokenHash: null, updatedAt: new Date(now).toISOString() },
          updated_at: new Date(now).toISOString(),
        })
        .eq('id', r.id);
    }
  }

  const otpExpiresAt = new Date(now + ADMIN_RECOVERY_OTP_TTL_SECONDS * 1000).toISOString();
  const resendAvailableAt = new Date(now + ADMIN_RECOVERY_RESEND_SECONDS * 1000).toISOString();
  const doc: FallbackChallengeDoc = {
    id: params.challengeId,
    adminUid: params.adminUid,
    email: params.email.toLowerCase(),
    status: 'pending',
    otpExpiresAt,
    resendAvailableAt,
    authTokenHash: null,
    authExpiresAt: null,
    ipHash: params.ipHash,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
  await admin.from('user_work').upsert(
    {
      id: `${WORK_CHALLENGE_PREFIX}${params.challengeId}`,
      user_id: params.adminUid,
      title: '__ADMIN_RECOVERY_CHALLENGE__',
      content: doc,
      updated_at: doc.updatedAt,
    },
    { onConflict: 'id' }
  );

  return {
    ok: true,
    locked: false,
    otpExpiresAt,
    resendAvailableAt,
    autoUnlocked: lockStatus.autoUnlocked,
    unlockedAdminUid: lockStatus.unlockedAdminUid,
  };
}

async function getChallengeStatusPersistent(
  admin: SupabaseClient,
  challengeId: string
): Promise<{
  found: boolean;
  status: string;
  adminUid?: string;
  otpExpiresAt?: string;
}> {
  if (!challengeId) return { found: false, status: 'missing' };

  try {
    const { data, error } = await admin
      .from('admin_recovery_challenges')
      .select('id, admin_uid, status, otp_expires_at')
      .eq('id', challengeId)
      .maybeSingle();
    if (!error) {
      if (!data) return { found: false, status: 'missing' };
      return {
        found: true,
        status: String(data.status),
        adminUid: String(data.admin_uid),
        otpExpiresAt: String(data.otp_expires_at),
      };
    }
    if (!isMissingSchemaObjectError(error)) {
      console.error('getChallengeStatus error:', error);
    }
  } catch {
    // fallback below
  }

  const { data: workRow } = await admin
    .from('user_work')
    .select('content')
    .eq('id', `${WORK_CHALLENGE_PREFIX}${challengeId}`)
    .maybeSingle();
  const doc = (workRow?.content || null) as FallbackChallengeDoc | null;
  if (!doc) return { found: false, status: 'missing' };
  return {
    found: true,
    status: doc.status,
    adminUid: doc.adminUid,
    otpExpiresAt: doc.otpExpiresAt,
  };
}

async function invalidateChallengePersistent(
  admin: SupabaseClient,
  challengeId: string,
  targetStatus: 'invalidated' | 'expired' = 'invalidated'
): Promise<string | null> {
  if (!challengeId) return null;
  const nowIso = new Date().toISOString();

  try {
    const { data, error } = await admin
      .from('admin_recovery_challenges')
      .update({ status: targetStatus, auth_token_hash: null, updated_at: nowIso })
      .eq('id', challengeId)
      .in('status', ['pending', 'verified'])
      .select('admin_uid')
      .maybeSingle();
    if (!error) {
      return data?.admin_uid ? String(data.admin_uid) : null;
    }
  } catch {
    // fallback below
  }

  try {
    const workId = `${WORK_CHALLENGE_PREFIX}${challengeId}`;
    const { data: workRow } = await admin.from('user_work').select('content').eq('id', workId).maybeSingle();
    const doc = (workRow?.content || null) as FallbackChallengeDoc | null;
    if (doc && (doc.status === 'pending' || doc.status === 'verified')) {
      await admin
        .from('user_work')
        .update({
          content: { ...doc, status: targetStatus, authTokenHash: null, updatedAt: nowIso },
          updated_at: nowIso,
        })
        .eq('id', workId);
      return doc.adminUid;
    }
  } catch {
    // ignore
  }
  return null;
}

async function recordOtpFailurePersistent(
  admin: SupabaseClient,
  params: {
    keys: string[];
    adminUid: string | null;
    challengeId: string;
    fallbackOwnerUid?: string | null;
  }
): Promise<{
  locked: boolean;
  alreadyLocked: boolean;
  failCount: number;
  maxAttempts: number;
  remainingAttempts: number;
  lockedUntil: string | null;
  retryAfterSec: number;
  shouldNotifyLockout: boolean;
}> {
  const cleanKeys = Array.from(new Set(params.keys.map((k) => k.trim()).filter(Boolean)));
  try {
    const { data, error } = await admin.rpc('admin_recovery_record_otp_failure', {
      p_keys: cleanKeys,
      p_admin_uid: params.adminUid,
      p_challenge_id: params.challengeId || null,
      p_max_attempts: ADMIN_RECOVERY_MAX_ATTEMPTS,
      p_lockout_seconds: ADMIN_RECOVERY_LOCKOUT_SECONDS,
    });
    if (!error && data && typeof data === 'object') {
      const obj = data as Record<string, unknown>;
      return {
        locked: Boolean(obj.locked),
        alreadyLocked: Boolean(obj.already_locked),
        failCount: Number(obj.fail_count) || 1,
        maxAttempts: Number(obj.max_attempts) || ADMIN_RECOVERY_MAX_ATTEMPTS,
        remainingAttempts: Math.max(0, Number(obj.remaining_attempts) || 0),
        lockedUntil: typeof obj.locked_until === 'string' ? obj.locked_until : null,
        retryAfterSec: Math.max(0, Number(obj.retry_after_seconds) || 0),
        shouldNotifyLockout: Boolean(obj.should_notify_lockout),
      };
    }
    if (error && !isMissingSchemaObjectError(error)) {
      console.error('admin_recovery_record_otp_failure error:', error);
    }
  } catch {
    // fallback below
  }

  // Fallback persistence using user_work
  const now = Date.now();
  const lockCheck = await checkLockoutPersistent(admin, cleanKeys);
  if (lockCheck.locked) {
    return {
      locked: true,
      alreadyLocked: true,
      failCount: lockCheck.failCount || ADMIN_RECOVERY_MAX_ATTEMPTS,
      maxAttempts: ADMIN_RECOVERY_MAX_ATTEMPTS,
      remainingAttempts: 0,
      lockedUntil: lockCheck.lockedUntil,
      retryAfterSec: lockCheck.retryAfterSec,
      shouldNotifyLockout: false,
    };
  }

  let ownerUid = params.adminUid || params.fallbackOwnerUid || null;
  if (!ownerUid) {
    const { data: anyProf } = await admin.from('profiles').select('id').limit(1).maybeSingle();
    ownerUid = anyProf?.id ? String(anyProf.id) : null;
  }

  let maxCount = 0;
  let nextLockedUntil: string | null = null;
  let shouldNotify = false;

  for (const key of cleanKeys) {
    const workId = `${WORK_LOCKOUT_PREFIX}${key}`;
    const { data: row } = await admin.from('user_work').select('user_id, content').eq('id', workId).maybeSingle();
    const prev = (row?.content || null) as FallbackLockoutDoc | null;
    let prevCount = 0;
    if (prev && prev.lastFailedAt && Date.parse(prev.lastFailedAt) + 30 * 60 * 1000 > now && !prev.lockedUntil) {
      prevCount = prev.failCount || 0;
    }
    const nextCount = prevCount + 1;
    maxCount = Math.max(maxCount, nextCount);
    const lockedUntil =
      nextCount >= ADMIN_RECOVERY_MAX_ATTEMPTS
        ? new Date(now + ADMIN_RECOVERY_LOCKOUT_SECONDS * 1000).toISOString()
        : null;
    if (lockedUntil) {
      nextLockedUntil = nextLockedUntil || lockedUntil;
      const lastNotified = prev?.lockoutNotifiedAt ? Date.parse(prev.lockoutNotifiedAt) : 0;
      if (!lastNotified || now - lastNotified >= ADMIN_RECOVERY_LOCKOUT_SECONDS * 1000) {
        shouldNotify = true;
      }
    }
    const rowUid = ownerUid || (row?.user_id ? String(row.user_id) : null);
    if (rowUid) {
      await admin.from('user_work').upsert(
        {
          id: workId,
          user_id: rowUid,
          title: '__ADMIN_RECOVERY_LOCKOUT__',
          content: {
            lockKey: key,
            adminUid: params.adminUid,
            failCount: nextCount,
            lockedUntil,
            lastFailedAt: new Date(now).toISOString(),
            autoUnlockLogged: false,
            lockoutNotifiedAt: lockedUntil ? new Date(now).toISOString() : prev?.lockoutNotifiedAt || null,
          } satisfies FallbackLockoutDoc,
          updated_at: new Date(now).toISOString(),
        },
        { onConflict: 'id' }
      );
    }
  }

  if (maxCount >= ADMIN_RECOVERY_MAX_ATTEMPTS && params.challengeId) {
    await invalidateChallengePersistent(admin, params.challengeId, 'invalidated');
  }

  return {
    locked: maxCount >= ADMIN_RECOVERY_MAX_ATTEMPTS,
    alreadyLocked: false,
    failCount: maxCount,
    maxAttempts: ADMIN_RECOVERY_MAX_ATTEMPTS,
    remainingAttempts: Math.max(0, ADMIN_RECOVERY_MAX_ATTEMPTS - maxCount),
    lockedUntil: nextLockedUntil,
    retryAfterSec: nextLockedUntil ? ADMIN_RECOVERY_LOCKOUT_SECONDS : 0,
    shouldNotifyLockout: shouldNotify,
  };
}

async function markChallengeVerifiedPersistent(
  admin: SupabaseClient,
  params: {
    challengeId: string;
    adminUid: string;
    authTokenHash: string;
    lockKeys: string[];
  }
): Promise<{ ok: boolean; reason?: string; authExpiresAt?: string; lockedUntil?: string | null; retryAfterSec?: number }> {
  try {
    const { data, error } = await admin.rpc('admin_recovery_mark_verified', {
      p_challenge_id: params.challengeId,
      p_admin_uid: params.adminUid,
      p_auth_token_hash: params.authTokenHash,
      p_auth_ttl_seconds: ADMIN_RECOVERY_AUTH_TTL_SECONDS,
      p_lock_keys: params.lockKeys,
    });
    if (!error && data && typeof data === 'object') {
      const obj = data as Record<string, unknown>;
      return {
        ok: Boolean(obj.ok),
        reason: typeof obj.reason === 'string' ? obj.reason : undefined,
        authExpiresAt: typeof obj.auth_expires_at === 'string' ? obj.auth_expires_at : undefined,
        lockedUntil: typeof obj.locked_until === 'string' ? obj.locked_until : null,
        retryAfterSec: Math.max(0, Number(obj.retry_after_seconds) || 0),
      };
    }
    if (error && !isMissingSchemaObjectError(error)) {
      console.error('admin_recovery_mark_verified error:', error);
    }
  } catch {
    // fallback below
  }

  const lockCheck = await checkLockoutPersistent(admin, params.lockKeys);
  if (lockCheck.locked) {
    return {
      ok: false,
      reason: 'LOCKED',
      lockedUntil: lockCheck.lockedUntil,
      retryAfterSec: lockCheck.retryAfterSec,
    };
  }

  const workId = `${WORK_CHALLENGE_PREFIX}${params.challengeId}`;
  const { data: workRow } = await admin.from('user_work').select('content').eq('id', workId).maybeSingle();
  const doc = (workRow?.content || null) as FallbackChallengeDoc | null;
  if (!doc || doc.adminUid !== params.adminUid) return { ok: false, reason: 'NOT_FOUND' };
  if (doc.status !== 'pending') return { ok: false, reason: 'INVALID_STATE' };
  const now = Date.now();
  if (Date.parse(doc.otpExpiresAt) <= now) {
    await invalidateChallengePersistent(admin, params.challengeId, 'expired');
    return { ok: false, reason: 'EXPIRED' };
  }

  const authExpiresAt = new Date(now + ADMIN_RECOVERY_AUTH_TTL_SECONDS * 1000).toISOString();
  await admin
    .from('user_work')
    .update({
      content: {
        ...doc,
        status: 'verified',
        authTokenHash: params.authTokenHash,
        authExpiresAt,
        updatedAt: new Date(now).toISOString(),
      },
      updated_at: new Date(now).toISOString(),
    })
    .eq('id', workId);

  for (const key of params.lockKeys) {
    await admin.from('user_work').delete().eq('id', `${WORK_LOCKOUT_PREFIX}${key}`);
  }

  return { ok: true, authExpiresAt };
}

async function consumeRecoveryAuthPersistent(
  admin: SupabaseClient,
  challengeId: string,
  authTokenHash: string
): Promise<{ ok: boolean; reason?: string; adminUid?: string; email?: string }> {
  try {
    const { data, error } = await admin.rpc('admin_recovery_consume_auth', {
      p_challenge_id: challengeId,
      p_auth_token_hash: authTokenHash,
    });
    if (!error && data && typeof data === 'object') {
      const obj = data as Record<string, unknown>;
      return {
        ok: Boolean(obj.ok),
        reason: typeof obj.reason === 'string' ? obj.reason : undefined,
        adminUid: typeof obj.admin_uid === 'string' ? obj.admin_uid : undefined,
        email: typeof obj.email === 'string' ? obj.email : undefined,
      };
    }
    if (error && !isMissingSchemaObjectError(error)) {
      console.error('admin_recovery_consume_auth error:', error);
    }
  } catch {
    // fallback below
  }

  const workId = `${WORK_CHALLENGE_PREFIX}${challengeId}`;
  const { data: workRow } = await admin.from('user_work').select('content').eq('id', workId).maybeSingle();
  const doc = (workRow?.content || null) as FallbackChallengeDoc | null;
  if (!doc) return { ok: false, reason: 'NOT_FOUND' };
  if (doc.status !== 'verified') return { ok: false, reason: 'NOT_VERIFIED' };
  const now = Date.now();
  if (!doc.authExpiresAt || Date.parse(doc.authExpiresAt) <= now) {
    await invalidateChallengePersistent(admin, challengeId, 'expired');
    return { ok: false, reason: 'EXPIRED' };
  }
  if (!doc.authTokenHash || doc.authTokenHash !== authTokenHash) {
    return { ok: false, reason: 'TOKEN_MISMATCH' };
  }

  await admin
    .from('user_work')
    .update({
      content: {
        ...doc,
        status: 'completed',
        authTokenHash: null,
        updatedAt: new Date(now).toISOString(),
      },
      updated_at: new Date(now).toISOString(),
    })
    .eq('id', workId);

  return { ok: true, adminUid: doc.adminUid, email: doc.email };
}

export function attachAdminRecoveryServer(app: Express, deps: AdminRecoveryDeps) {
  const {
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
    onAdminPasswordResetSuccess,
  } = deps;

  const setNoStore = (res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
  };

  // ---------- STEP 1: REGISTERED ADMIN EMAIL VERIFICATION & SEND OTP ----------
  app.post('/api/supabase/auth/forgot/admin/request-otp', requireSupabaseConfigured, async (req: Request, res: Response) => {
    setNoStore(res);
    const { url, anonKey, serviceRoleKey, initialAdminEmail } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(500).json({
        error: 'Server admin credentials are required for Administrator Email OTP recovery.',
      });
      return;
    }

    const secret = getOtpSigningSecret();
    const clientIp = getRequestIp(req);
    const ipHash = hashValue(secret, 'ip', clientIp);

    const { email } = req.body as { email?: string };
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!isValidEmailFormat(cleanEmail)) {
      res.status(400).json({
        error: 'Enter a valid registered Administrator email address.',
      });
      return;
    }

    const emailHash = hashValue(secret, 'email', cleanEmail);
    const ipLockKey = `ip:${ipHash}`;
    const emailLockKey = `email:${emailHash}`;

    const ipRate = await consumeRateLimitPersistent(admin, `req_ip:${ipHash}`, 12, 15 * 60);
    if (!ipRate.allowed) {
      res.status(429).json({
        error: `Too many recovery OTP requests from this network. Please try again in ${Math.ceil(ipRate.retryAfterSec / 60)} minute(s).`,
        retryAfterSec: ipRate.retryAfterSec,
      });
      return;
    }

    const genericSuccessMessage =
      'If this email is registered to an active Administrator account, a verification OTP has been sent.';

    try {
      const matchedAdmin = await findActiveAdminByEmail(admin, initialAdminEmail, cleanEmail);
      const lockKeys = matchedAdmin
        ? [`uid:${matchedAdmin.uid}`, emailLockKey, ipLockKey]
        : [emailLockKey, ipLockKey];

      const preLock = await checkLockoutPersistent(admin, lockKeys);
      if (preLock.autoUnlocked && (matchedAdmin?.uid || preLock.unlockedAdminUid)) {
        await writeRecoveryAudit(admin, {
          uid: matchedAdmin?.uid || preLock.unlockedAdminUid,
          username: matchedAdmin?.username || 'admin',
          action: 'ADMIN_RECOVERY_AUTO_UNLOCKED',
          details: 'Administrator password recovery automatically unlocked after 15-minute lockout expiry',
        });
      }

      if (preLock.locked) {
        res.status(429).json({
          error:
            'You have entered an incorrect OTP 3 times. For your account security, password recovery has been temporarily locked.',
          code: 'RECOVERY_LOCKED',
          locked: true,
          lockedUntil: preLock.lockedUntil,
          retryAfterSec: preLock.retryAfterSec,
        });
        return;
      }

      const cooldownRate = await consumeRateLimitPersistent(
        admin,
        `resend:${emailHash}`,
        1,
        ADMIN_RECOVERY_RESEND_SECONDS
      );
      if (!cooldownRate.allowed) {
        res.status(429).json({
          error: `Please wait ${cooldownRate.retryAfterSec}s before requesting another recovery Email OTP.`,
          code: 'RESEND_COOLDOWN',
          retryAfterSec: cooldownRate.retryAfterSec,
          resendAvailableAt: new Date(Date.now() + cooldownRate.retryAfterSec * 1000).toISOString(),
        });
        return;
      }

      const emailWindowRate = await consumeRateLimitPersistent(admin, `req_email:${emailHash}`, 8, 15 * 60);
      if (!emailWindowRate.allowed) {
        res.status(429).json({
          error: 'Too many recovery OTP requests. Please try again in 15 minutes.',
          retryAfterSec: emailWindowRate.retryAfterSec,
        });
        return;
      }

      const now = Date.now();
      const challengeId = crypto.randomBytes(24).toString('hex');

      if (!matchedAdmin) {
        // Maintain indistinguishable response shape & timing window without touching Supabase Auth
        res.json({
          ok: true,
          challengeId,
          maskedEmail: maskEmailAddress(cleanEmail),
          otpExpiresAt: new Date(now + ADMIN_RECOVERY_OTP_TTL_SECONDS * 1000).toISOString(),
          resendAvailableAt: new Date(now + ADMIN_RECOVERY_RESEND_SECONDS * 1000).toISOString(),
          otpTtlSeconds: ADMIN_RECOVERY_OTP_TTL_SECONDS,
          resendCooldownSeconds: ADMIN_RECOVERY_RESEND_SECONDS,
          message: genericSuccessMessage,
        });
        return;
      }

      const issueRes = await issueChallengePersistent(admin, {
        challengeId,
        adminUid: matchedAdmin.uid,
        email: matchedAdmin.authEmail,
        ipHash,
        lockKeys,
      });

      if (issueRes.autoUnlocked) {
        await writeRecoveryAudit(admin, {
          uid: matchedAdmin.uid,
          username: matchedAdmin.username,
          action: 'ADMIN_RECOVERY_AUTO_UNLOCKED',
          details: 'Administrator password recovery automatically unlocked after 15-minute lockout expiry',
        });
      }

      if (!issueRes.ok) {
        if (issueRes.locked) {
          res.status(429).json({
            error:
              'You have entered an incorrect OTP 3 times. For your account security, password recovery has been temporarily locked.',
            code: 'RECOVERY_LOCKED',
            locked: true,
            lockedUntil: issueRes.lockedUntil,
            retryAfterSec: issueRes.retryAfterSec || ADMIN_RECOVERY_LOCKOUT_SECONDS,
          });
          return;
        }
        if (issueRes.cooldown) {
          res.status(429).json({
            error: `Please wait ${issueRes.waitSeconds || 60}s before requesting another recovery Email OTP.`,
            code: 'RESEND_COOLDOWN',
            retryAfterSec: issueRes.waitSeconds || 60,
            resendAvailableAt: issueRes.resendAvailableAt,
          });
          return;
        }
      }

      await writeRecoveryAudit(admin, {
        uid: matchedAdmin.uid,
        username: matchedAdmin.username,
        action: 'ADMIN_RECOVERY_OTP_REQUESTED',
        details: `Administrator recovery Email OTP requested for ${maskEmailAddress(matchedAdmin.authEmail)}`,
      });

      const anon = createAnonClient(url, anonKey);
      const { error: resetErr } = await anon.auth.resetPasswordForEmail(matchedAdmin.authEmail);
      if (resetErr) {
        await invalidateChallengePersistent(admin, challengeId, 'invalidated');
        const errCode = String((resetErr as { code?: string }).code || '').trim();
        const rawErrMsg = String(resetErr.message || '').trim();
        await writeRecoveryAudit(admin, {
          uid: matchedAdmin.uid,
          username: matchedAdmin.username,
          action: 'ADMIN_RECOVERY_OTP_EMAIL_FAILED',
          details: `Recovery Email OTP dispatch failed (${errCode || 'upstream error'})`,
        });

        const lowerMsg = rawErrMsg.toLowerCase();
        if (resetErr.status === 429 || /rate|limit|seconds/.test(lowerMsg)) {
          res.status(429).json({
            error: 'Please wait at least 60 seconds before requesting another recovery Email OTP.',
            code: 'RESEND_COOLDOWN',
            retryAfterSec: 60,
          });
          return;
        }

        const safeReason =
          rawErrMsg && rawErrMsg.length <= 140 && !/key|secret|password|token/i.test(rawErrMsg)
            ? rawErrMsg
            : errCode || 'Upstream recovery email rejected';
        const httpStatus = resetErr.status === 400 || resetErr.status === 422 ? 400 : 500;
        res.status(httpStatus).json({
          error: `Supabase recovery email failed (${safeReason}). Verify in Supabase Dashboard → Authentication → SMTP Settings and ensure the Reset Password template with {{ .Token }} is saved and active.`,
        });
        return;
      }

      await writeRecoveryAudit(admin, {
        uid: matchedAdmin.uid,
        username: matchedAdmin.username,
        action: 'ADMIN_RECOVERY_OTP_EMAIL_SENT',
        details: `Recovery Email OTP dispatched to ${maskEmailAddress(matchedAdmin.authEmail)}`,
      });

      res.json({
        ok: true,
        challengeId,
        maskedEmail: maskEmailAddress(matchedAdmin.authEmail),
        otpExpiresAt:
          issueRes.otpExpiresAt || new Date(now + ADMIN_RECOVERY_OTP_TTL_SECONDS * 1000).toISOString(),
        resendAvailableAt:
          issueRes.resendAvailableAt ||
          new Date(now + ADMIN_RECOVERY_RESEND_SECONDS * 1000).toISOString(),
        otpTtlSeconds: ADMIN_RECOVERY_OTP_TTL_SECONDS,
        resendCooldownSeconds: ADMIN_RECOVERY_RESEND_SECONDS,
        message: genericSuccessMessage,
      });
    } catch (err) {
      console.error('Admin Email OTP request error:', err);
      res.status(500).json({ error: 'Failed to process Administrator Email OTP request.' });
    }
  });

  // ---------- CHECK LOCKOUT / AUTO-UNLOCK COUNTDOWN STATUS ----------
  app.post('/api/supabase/auth/forgot/admin/status', requireSupabaseConfigured, async (req: Request, res: Response) => {
    setNoStore(res);
    const { url, serviceRoleKey, initialAdminEmail } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(500).json({ error: 'Server admin credentials are required.' });
      return;
    }

    const secret = getOtpSigningSecret();
    const ipHash = hashValue(secret, 'ip', getRequestIp(req));
    const cleanEmail = String((req.body as { email?: string })?.email || '').trim().toLowerCase();
    const lockKeys = [`ip:${ipHash}`];

    let matchedAdmin: ActiveAdminRecord | null = null;
    if (isValidEmailFormat(cleanEmail)) {
      lockKeys.push(`email:${hashValue(secret, 'email', cleanEmail)}`);
      matchedAdmin = await findActiveAdminByEmail(admin, initialAdminEmail, cleanEmail);
      if (matchedAdmin) {
        lockKeys.push(`uid:${matchedAdmin.uid}`);
      }
    }

    const status = await checkLockoutPersistent(admin, lockKeys);
    if (status.autoUnlocked && (matchedAdmin?.uid || status.unlockedAdminUid)) {
      await writeRecoveryAudit(admin, {
        uid: matchedAdmin?.uid || status.unlockedAdminUid,
        username: matchedAdmin?.username || 'admin',
        action: 'ADMIN_RECOVERY_AUTO_UNLOCKED',
        details: 'Administrator password recovery automatically unlocked after 15-minute lockout expiry',
      });
    }

    res.json({
      ok: true,
      locked: status.locked,
      lockedUntil: status.lockedUntil,
      retryAfterSec: status.retryAfterSec,
      unlocked: !status.locked,
      autoUnlocked: status.autoUnlocked,
    });
  });

  // ---------- INVALIDATE CHALLENGE ON CHANGE EMAIL ----------
  app.post('/api/supabase/auth/forgot/admin/invalidate', requireSupabaseConfigured, async (req: Request, res: Response) => {
    setNoStore(res);
    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    const { challengeId } = (req.body || {}) as { challengeId?: string };
    const cleanId = String(challengeId || '').trim();
    if (admin && /^[a-f0-9]{16,96}$/i.test(cleanId)) {
      const uid = await invalidateChallengePersistent(admin, cleanId, 'invalidated');
      if (uid) {
        await writeRecoveryAudit(admin, {
          uid,
          username: 'admin',
          action: 'ADMIN_RECOVERY_CHALLENGE_INVALIDATED',
          details: 'Administrator changed email and invalidated active recovery OTP challenge',
        });
      }
    }
    res.json({ ok: true });
  });

  // ---------- STEP 2: VERIFY EMAIL OTP ONLY (NO SESSION EXPOSURE, 3-ATTEMPT LOCKOUT) ----------
  app.post('/api/supabase/auth/forgot/admin/verify-otp', requireSupabaseConfigured, async (req: Request, res: Response) => {
    setNoStore(res);
    const { url, anonKey, serviceRoleKey, initialAdminEmail } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(500).json({
        error: 'Server admin credentials are required for Administrator Email OTP recovery.',
      });
      return;
    }

    const secret = getOtpSigningSecret();
    const clientIp = getRequestIp(req);
    const ipHash = hashValue(secret, 'ip', clientIp);

    const ipRate = await consumeRateLimitPersistent(admin, `verify_ip:${ipHash}`, 20, 15 * 60);
    if (!ipRate.allowed) {
      res.status(429).json({
        error: 'Too many OTP verification attempts from this network. Please try again later.',
        retryAfterSec: ipRate.retryAfterSec,
      });
      return;
    }

    const { email, otp, challengeId } = (req.body || {}) as {
      email?: string;
      otp?: string;
      challengeId?: string;
    };

    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanOtp = String(otp || '').replace(/\s+/g, '').trim();
    const cleanChallengeId = String(challengeId || '').trim();

    if (!isValidEmailFormat(cleanEmail)) {
      res.status(400).json({ error: 'Enter a valid registered Administrator email address.' });
      return;
    }
    if (!isValidEmailOtp(cleanOtp)) {
      res.status(400).json({ error: 'Enter the valid numeric Email OTP sent to your registered email.' });
      return;
    }
    if (!/^[a-f0-9]{16,96}$/i.test(cleanChallengeId)) {
      res.status(400).json({
        error: 'Recovery session not found or expired. Please request a fresh Email OTP.',
        code: 'CHALLENGE_INACTIVE',
      });
      return;
    }

    const emailHash = hashValue(secret, 'email', cleanEmail);
    const ipLockKey = `ip:${ipHash}`;
    const emailLockKey = `email:${emailHash}`;

    try {
      const matchedAdmin = await findActiveAdminByEmail(admin, initialAdminEmail, cleanEmail);
      const lockKeys = matchedAdmin
        ? [`uid:${matchedAdmin.uid}`, emailLockKey, ipLockKey]
        : [emailLockKey, ipLockKey];

      const lockCheck = await checkLockoutPersistent(admin, lockKeys);
      if (lockCheck.autoUnlocked && (matchedAdmin?.uid || lockCheck.unlockedAdminUid)) {
        await writeRecoveryAudit(admin, {
          uid: matchedAdmin?.uid || lockCheck.unlockedAdminUid,
          username: matchedAdmin?.username || 'admin',
          action: 'ADMIN_RECOVERY_AUTO_UNLOCKED',
          details: 'Administrator password recovery automatically unlocked after 15-minute lockout expiry',
        });
      }

      if (lockCheck.locked) {
        res.status(429).json({
          error:
            'You have entered an incorrect OTP 3 times. For your account security, password recovery has been temporarily locked.',
          code: 'RECOVERY_LOCKED',
          locked: true,
          lockedUntil: lockCheck.lockedUntil,
          retryAfterSec: lockCheck.retryAfterSec,
          remainingAttempts: 0,
        });
        return;
      }

      if (!matchedAdmin) {
        const failRes = await recordOtpFailurePersistent(admin, {
          keys: lockKeys,
          adminUid: null,
          challengeId: cleanChallengeId,
        });
        if (failRes.locked) {
          res.status(429).json({
            error:
              'You have entered an incorrect OTP 3 times. For your account security, password recovery has been temporarily locked.',
            code: 'RECOVERY_LOCKED',
            locked: true,
            lockedUntil: failRes.lockedUntil,
            retryAfterSec: failRes.retryAfterSec,
            remainingAttempts: 0,
          });
          return;
        }
        res.status(400).json({
          error:
            failRes.remainingAttempts === 1
              ? 'Incorrect OTP. 1 attempt remaining.'
              : `Incorrect OTP. ${failRes.remainingAttempts} attempts remaining.`,
          remainingAttempts: failRes.remainingAttempts,
          failCount: failRes.failCount,
          maxAttempts: failRes.maxAttempts,
        });
        return;
      }

      const chStatus = await getChallengeStatusPersistent(admin, cleanChallengeId);
      if (!chStatus.found || chStatus.adminUid !== matchedAdmin.uid) {
        res.status(400).json({
          error: 'Recovery OTP session is invalid or superseded. Please request a fresh Email OTP.',
          code: 'CHALLENGE_INACTIVE',
        });
        return;
      }
      if (chStatus.status === 'locked') {
        const lockedNow = await checkLockoutPersistent(admin, lockKeys);
        res.status(429).json({
          error:
            'You have entered an incorrect OTP 3 times. For your account security, password recovery has been temporarily locked.',
          code: 'RECOVERY_LOCKED',
          locked: true,
          lockedUntil: lockedNow.lockedUntil,
          retryAfterSec: lockedNow.retryAfterSec || ADMIN_RECOVERY_LOCKOUT_SECONDS,
        });
        return;
      }
      if (chStatus.status !== 'pending') {
        res.status(400).json({
          error: 'This recovery OTP challenge is no longer active. Please request a new Email OTP.',
          code: 'CHALLENGE_INACTIVE',
        });
        return;
      }
      if (chStatus.otpExpiresAt && Date.parse(chStatus.otpExpiresAt) <= Date.now()) {
        await invalidateChallengePersistent(admin, cleanChallengeId, 'expired');
        await writeRecoveryAudit(admin, {
          uid: matchedAdmin.uid,
          username: matchedAdmin.username,
          action: 'ADMIN_RECOVERY_CHALLENGE_EXPIRED',
          details: 'Administrator Email OTP expired before verification completed',
        });
        res.status(400).json({
          error: 'This Email OTP has expired. Please request a new OTP.',
          code: 'OTP_EXPIRED',
        });
        return;
      }

      const anon = createAnonClient(url, anonKey);
      const { data: verifyData, error: verifyErr } = await anon.auth.verifyOtp({
        email: matchedAdmin.authEmail,
        token: cleanOtp,
        type: 'recovery',
      });

      if (verifyErr || !verifyData.session || !verifyData.user || verifyData.user.id !== matchedAdmin.uid) {
        if (verifyData?.session?.access_token) {
          await Promise.allSettled([
            anon.auth.signOut(),
            admin.auth.admin.signOut(verifyData.session.access_token, 'global'),
          ]);
        }

        const failRes = await recordOtpFailurePersistent(admin, {
          keys: lockKeys,
          adminUid: matchedAdmin.uid,
          challengeId: cleanChallengeId,
          fallbackOwnerUid: matchedAdmin.uid,
        });

        await writeRecoveryAudit(admin, {
          uid: matchedAdmin.uid,
          username: matchedAdmin.username,
          action: 'ADMIN_RECOVERY_OTP_FAILED',
          details: `Incorrect Administrator Email OTP attempt (${failRes.failCount}/${failRes.maxAttempts})`,
        });

        if (failRes.locked) {
          const lockedUntilDate = failRes.lockedUntil ? new Date(failRes.lockedUntil) : new Date(Date.now() + 900_000);
          await writeRecoveryAudit(admin, {
            uid: matchedAdmin.uid,
            username: matchedAdmin.username,
            action: 'ADMIN_RECOVERY_LOCKED',
            details: `Administrator password recovery locked for 15 minutes after 3 failed OTP attempts (unlocks ${formatIstTimestamp(lockedUntilDate)})`,
          });

          if (failRes.shouldNotifyLockout) {
            const alertRes = await sendAdminSecurityAlertEmail({
              recipientEmail: matchedAdmin.authEmail,
              fullName: matchedAdmin.fullName,
              kind: 'recovery_locked',
              istTimestamp: formatIstTimestamp(),
              unlockIstTimestamp: formatIstTimestamp(lockedUntilDate),
            });
            await writeRecoveryAudit(admin, {
              uid: matchedAdmin.uid,
              username: matchedAdmin.username,
              action: alertRes.sent ? 'ADMIN_RECOVERY_EMAIL_ALERT_SENT' : 'ADMIN_RECOVERY_EMAIL_ALERT_SKIPPED',
              details: alertRes.sent
                ? `Temporary lockout security alert dispatched to ${maskEmailAddress(matchedAdmin.authEmail)} via ${alertRes.provider}`
                : `Temporary lockout security alert skipped: ${alertRes.detail}`,
            });
          }

          res.status(429).json({
            error:
              'You have entered an incorrect OTP 3 times. For your account security, password recovery has been temporarily locked.',
            code: 'RECOVERY_LOCKED',
            locked: true,
            lockedUntil: failRes.lockedUntil,
            retryAfterSec: failRes.retryAfterSec,
            remainingAttempts: 0,
          });
          return;
        }

        res.status(400).json({
          error:
            failRes.remainingAttempts === 1
              ? 'Incorrect OTP. 1 attempt remaining.'
              : `Incorrect OTP. ${failRes.remainingAttempts} attempts remaining.`,
          remainingAttempts: failRes.remainingAttempts,
          failCount: failRes.failCount,
          maxAttempts: failRes.maxAttempts,
        });
        return;
      }

      // Immediately terminate Supabase Auth recovery session so Step 2 never leaks dashboard/API tokens
      await Promise.allSettled([
        anon.auth.signOut(),
        admin.auth.admin.signOut(verifyData.session.access_token, 'global'),
      ]);

      const rawAuthToken = crypto.randomBytes(32).toString('hex');
      const authTokenHash = hashValue(secret, 'recovery_auth', `${cleanChallengeId}:${rawAuthToken}`);

      const markRes = await markChallengeVerifiedPersistent(admin, {
        challengeId: cleanChallengeId,
        adminUid: matchedAdmin.uid,
        authTokenHash,
        lockKeys,
      });

      if (!markRes.ok) {
        if (markRes.reason === 'LOCKED') {
          res.status(429).json({
            error:
              'You have entered an incorrect OTP 3 times. For your account security, password recovery has been temporarily locked.',
            code: 'RECOVERY_LOCKED',
            locked: true,
            lockedUntil: markRes.lockedUntil,
            retryAfterSec: markRes.retryAfterSec,
          });
          return;
        }
        res.status(400).json({
          error:
            markRes.reason === 'EXPIRED'
              ? 'This Email OTP has expired. Please request a new OTP.'
              : 'Recovery OTP session could not be verified. Please request a new OTP.',
          code: markRes.reason === 'EXPIRED' ? 'OTP_EXPIRED' : 'CHALLENGE_INACTIVE',
        });
        return;
      }

      await writeRecoveryAudit(admin, {
        uid: matchedAdmin.uid,
        username: matchedAdmin.username,
        action: 'ADMIN_RECOVERY_OTP_VERIFIED',
        details: `Administrator Email OTP verified for ${maskEmailAddress(matchedAdmin.authEmail)}`,
      });

      res.json({
        ok: true,
        challengeId: cleanChallengeId,
        recoveryAuthToken: rawAuthToken,
        authExpiresAt: markRes.authExpiresAt,
        message: 'Email OTP Verified Successfully',
      });
    } catch (err) {
      console.error('Admin verify OTP error:', err);
      res.status(500).json({ error: 'Failed to verify Administrator Email OTP.' });
    }
  });

  // ---------- STEP 3: CONSUME SINGLE-USE AUTH TOKEN, RESET PASSWORD & REVOKE ALL SESSIONS ----------
  app.post('/api/supabase/auth/forgot/admin/reset-password', requireSupabaseConfigured, async (req: Request, res: Response) => {
    setNoStore(res);
    const { url, anonKey, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(500).json({
        error: 'Server admin credentials are required for Administrator password reset.',
      });
      return;
    }

    const secret = getOtpSigningSecret();
    const clientIp = getRequestIp(req);
    const ipHash = hashValue(secret, 'ip', clientIp);

    const ipRate = await consumeRateLimitPersistent(admin, `reset_ip:${ipHash}`, 12, 15 * 60);
    if (!ipRate.allowed) {
      res.status(429).json({
        error: 'Too many password reset submissions. Please try again later.',
        retryAfterSec: ipRate.retryAfterSec,
      });
      return;
    }

    const { challengeId, recoveryAuthToken, newPassword } = (req.body || {}) as {
      challengeId?: string;
      recoveryAuthToken?: string;
      newPassword?: string;
    };

    const cleanChallengeId = String(challengeId || '').trim();
    const cleanToken = String(recoveryAuthToken || '').trim();
    const rawNewPwd = String(newPassword || '');

    if (!/^[a-f0-9]{16,96}$/i.test(cleanChallengeId) || !/^[a-f0-9]{48,96}$/i.test(cleanToken)) {
      res.status(401).json({
        error: 'Recovery authorization missing or invalid. Please complete Email OTP verification again.',
        code: 'INVALID_RECOVERY_AUTH',
      });
      return;
    }

    const pwdErr = isStrongPassword(rawNewPwd);
    if (pwdErr) {
      res.status(400).json({ error: pwdErr });
      return;
    }

    try {
      const authTokenHash = hashValue(secret, 'recovery_auth', `${cleanChallengeId}:${cleanToken}`);
      const consumed = await consumeRecoveryAuthPersistent(admin, cleanChallengeId, authTokenHash);

      if (!consumed.ok || !consumed.adminUid) {
        if (consumed.reason === 'EXPIRED') {
          await writeRecoveryAudit(admin, {
            username: 'admin',
            action: 'ADMIN_RECOVERY_CHALLENGE_EXPIRED',
            details: 'Administrator password reset authorization expired before submission',
          });
          res.status(401).json({
            error: 'Recovery authorization expired. Please verify a fresh Email OTP.',
            code: 'RECOVERY_AUTH_EXPIRED',
          });
          return;
        }
        res.status(401).json({
          error: 'Invalid or already used recovery authorization. Please verify a fresh Email OTP.',
          code: 'INVALID_RECOVERY_AUTH',
        });
        return;
      }

      // Re-validate active Admin role strictly before updating password
      const matchedAdmin = await findActiveAdminByUid(admin, consumed.adminUid);
      if (!matchedAdmin) {
        await writeRecoveryAudit(admin, {
          uid: consumed.adminUid,
          username: 'admin',
          action: 'ADMIN_PASSWORD_RESET_FAILED',
          details: 'Password reset aborted because Administrator profile is inactive or unauthorized',
        });
        res.status(401).json({
          error: 'Account is not an active authorized Administrator.',
          code: 'UNAUTHORIZED_ADMIN',
        });
        return;
      }

      const nowIso = new Date().toISOString();
      let existingUserMeta: Record<string, unknown> = {};
      try {
        const { data: au } = await admin.auth.admin.getUserById(matchedAdmin.uid);
        existingUserMeta = (au?.user?.user_metadata || {}) as Record<string, unknown>;
      } catch {
        existingUserMeta = {};
      }

      const { error: updErr } = await admin.auth.admin.updateUserById(matchedAdmin.uid, {
        password: rawNewPwd,
        user_metadata: {
          ...existingUserMeta,
          password_changed_at: nowIso,
          admin_session_revoked_at: nowIso,
        },
      });

      if (updErr) {
        const lowerMsg = String(updErr.message || '').toLowerCase();
        await writeRecoveryAudit(admin, {
          uid: matchedAdmin.uid,
          username: matchedAdmin.username,
          action: 'ADMIN_PASSWORD_RESET_FAILED',
          details: 'Supabase rejected Administrator password update',
        });
        res.status(400).json({
          error:
            lowerMsg.includes('different') || lowerMsg.includes('same')
              ? 'New password must be different from your current password.'
              : 'Unable to update Administrator password. Please choose a different strong password.',
        });
        return;
      }

      try {
        await admin
          .from('profiles')
          .update({ must_change_password: false })
          .eq('id', matchedAdmin.uid);
      } catch {
        // ignore if column does not exist
      }

      // 1) Record persistent session revocation cut-off timestamp (immediate rejection across API routes)
      let sessionsRevoked = await recordAdminSessionRevocation(admin, matchedAdmin.uid, nowIso);

      // 2) Also purge Supabase GoTrue refresh sessions via global signOut on a short-lived sign-in handle
      try {
        const anon = createAnonClient(url, anonKey);
        const { data: tmpLogin } = await anon.auth.signInWithPassword({
          email: matchedAdmin.authEmail,
          password: rawNewPwd,
        });
        if (tmpLogin?.session?.access_token) {
          await Promise.allSettled([
            anon.auth.signOut(),
            admin.auth.admin.signOut(tmpLogin.session.access_token, 'global'),
          ]);
          sessionsRevoked = true;
        }
      } catch {
        // persistent admin_session_revocations cut-off still enforces immediate server-side revocation
      }

      onAdminPasswordResetSuccess?.(matchedAdmin, clientIp);

      await writeRecoveryAudit(admin, {
        uid: matchedAdmin.uid,
        username: matchedAdmin.username,
        action: 'ADMIN_SESSIONS_REVOKED',
        details: `Previous Administrator sessions revoked across devices for ${matchedAdmin.username}`,
      });

      const alertRes = await sendAdminSecurityAlertEmail({
        recipientEmail: matchedAdmin.authEmail,
        fullName: matchedAdmin.fullName,
        kind: 'password_changed',
        istTimestamp: formatIstTimestamp(),
      });

      await writeRecoveryAudit(admin, {
        uid: matchedAdmin.uid,
        username: matchedAdmin.username,
        action: 'ADMIN_PASSWORD_RESET_SUCCESS',
        details: `Administrator ${matchedAdmin.username} reset password via 3-step Email OTP verification (alert: ${alertRes.sent ? `sent via ${alertRes.provider}` : 'not sent'})`,
      });

      res.json({
        ok: true,
        message: 'Your administrator password has been securely updated.',
        outcomes: {
          emailVerified: true,
          passwordUpdated: true,
          sessionsRevoked,
          securityNotificationSent: alertRes.sent,
          notificationProvider: alertRes.provider,
          notificationDetail: alertRes.detail,
        },
      });
    } catch (err) {
      console.error('Admin password reset error:', err);
      res.status(500).json({ error: 'Failed to update Administrator password.' });
    }
  });

  // ---------- ADMIN SECURITY SETTINGS: READ-ONLY POLICY ENDPOINT ----------
  app.get(
    '/api/admin/security/recovery-policy',
    requireSupabaseAuth,
    requireAdminRole,
    async (_req: Request, res: Response) => {
      setNoStore(res);
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      const transport = getSecurityEmailTransportConfig();

      let sqlMigrationApplied = false;
      if (admin) {
        try {
          const { error } = await admin
            .from('admin_recovery_challenges')
            .select('id', { head: true, count: 'exact' })
            .limit(1);
          sqlMigrationApplied = !error;
        } catch {
          sqlMigrationApplied = false;
        }
      }

      res.json({
        ok: true,
        policy: {
          recoveryMethod: 'Registered Email OTP',
          otpValidityMinutes: Math.round(ADMIN_RECOVERY_OTP_TTL_SECONDS / 60),
          authTokenValidityMinutes: Math.round(ADMIN_RECOVERY_AUTH_TTL_SECONDS / 60),
          maxAttempts: ADMIN_RECOVERY_MAX_ATTEMPTS,
          lockoutDurationMinutes: Math.round(ADMIN_RECOVERY_LOCKOUT_SECONDS / 60),
          automaticUnlockEnabled: true,
          resendIntervalSeconds: ADMIN_RECOVERY_RESEND_SECONDS,
          minPasswordLength: ADMIN_RECOVERY_MIN_PASSWORD_LENGTH,
          sessionRevocationOnReset: true,
          passwordChangeEmailAlertActive: transport.configured,
          passwordChangeEmailAlertProvider: transport.provider,
          sqlMigrationApplied,
        },
      });
    }
  );
}
