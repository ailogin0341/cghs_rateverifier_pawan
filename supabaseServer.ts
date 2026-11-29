import crypto from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Express, NextFunction, Request, Response } from 'express';
import { attachClaimPortalServer } from './claimPortalServer.ts';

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
    role: 'admin' | 'user';
    status: 'active' | 'inactive' | 'pending' | 'rejected';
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

function mapProfileRow(
  row: Record<string, unknown>,
  fallbackMobile?: string,
  authApprovalMeta?: unknown
) {
  const rowMobile = typeof row.mobile === 'string' && row.mobile.trim() ? row.mobile.trim() : '';
  const mobile = rowMobile || fallbackMobile || '';
  const rawStatus = String(row.status || '').toLowerCase();
  const rowApproval = String(row.approval_status || '').toLowerCase();
  const metaApproval = String(authApprovalMeta || '').toLowerCase();
  const registeredVia = (row.registered_via === 'admin' ? 'admin' : 'self') as 'self' | 'admin';
  const lastLogin = typeof row.last_login === 'string' ? row.last_login : null;

  let status: ProfileApprovalStatus = 'active';
  if (rawStatus === 'active') {
    status = 'active';
  } else if (rawStatus === 'pending') {
    status = 'pending';
  } else if (rawStatus === 'rejected') {
    status = 'rejected';
  } else if (rawStatus === 'inactive') {
    if (rowApproval === 'pending' || metaApproval === 'pending') {
      status = 'pending';
    } else if (rowApproval === 'rejected' || metaApproval === 'rejected') {
      status = 'rejected';
    } else if (registeredVia === 'self' && !lastLogin && rowApproval !== 'approved' && metaApproval !== 'approved') {
      status = 'pending';
    } else {
      status = 'inactive';
    }
  }

  return {
    id: String(row.id || ''),
    username: String(row.username || ''),
    fullName: String(row.full_name || row.username || 'User'),
    email: String(row.email || ''),
    ...(mobile ? { mobile } : {}),
    role: (row.role === 'admin' ? 'admin' : 'user') as 'admin' | 'user',
    status,
    mustChangePassword: Boolean(row.must_change_password),
    registeredVia,
    reviewedAt: typeof row.reviewed_at === 'string' ? row.reviewed_at : null,
    reviewedBy: typeof row.reviewed_by === 'string' ? row.reviewed_by : null,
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
  extraProfileUpdates: Record<string, unknown> = {}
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

  if (admin && uid) {
    try {
      const { data: existingAuth } = await admin.auth.admin.getUserById(uid);
      await admin.auth.admin.updateUserById(uid, {
        ...(targetStatus === 'active' ? { email_confirm: true } : {}),
        user_metadata: {
          ...(existingAuth?.user?.user_metadata || {}),
          approval_status: approvalLabel,
        },
      });
    } catch {
      // ignore metadata sync error
    }
  }

  const richUpdate: Record<string, unknown> = {
    ...extraProfileUpdates,
    status: targetStatus,
    approval_status: approvalLabel,
    ...(reviewerUsername ? { reviewed_at: nowIso, reviewed_by: reviewerUsername } : {}),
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

  // Fallback for live databases where profiles_status_check or approval_status hasn't been migrated yet
  const legacyStatus = targetStatus === 'active' ? 'active' : 'inactive';
  const legacyUpdate: Record<string, unknown> = {
    ...extraProfileUpdates,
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

  if (!candidateUid) return null;

  const { data: profRow } = await admin
    .from('profiles')
    .select('*')
    .eq('id', candidateUid)
    .maybeSingle();

  if (!profRow || profRow.status !== 'active') return null;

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

    const userClient = createUserClient(url, anonKey, token);
    const adminClient = createAdminClient(url, serviceRoleKey);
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

    const metaMobile = normalizeMobileNumber(
      String(userData.user.user_metadata?.mobile || userData.user.phone || '')
    );
    const profile = mapProfileRow(
      profileRow as Record<string, unknown>,
      metaMobile || undefined,
      userData.user.user_metadata?.approval_status
    );

    if (adminClient && profile.role === 'admin' && !adminRoleResult.error) {
      profile.role = adminRoleResult.data?.role === 'admin' ? 'admin' : 'user';
    }

    if (profile.status !== 'active') {
      const denialMsg =
        profile.status === 'pending'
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
      res.status(503).json({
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
    const { identifier, password, device } = req.body as {
      identifier?: string;
      password?: string;
      device?: string;
    };

    const rawIdentifier = String(identifier || '').trim();
    const rawPassword = String(password || '');
    const cleanDevice = String(device || 'Web Browser').slice(0, 100);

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
      let ensuredInitialAdmin = false;
      if (admin) {
        const shouldEnsureAdmin = Boolean(initialAdminEmail && userEmailLower === initialAdminEmail);
        if (shouldEnsureAdmin) {
          ensuredInitialAdmin = true;
          if (!profileRow) {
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
            }
          } else if (profileRow.role !== 'admin' || profileRow.status !== 'active') {
            const { data: promotedAdmin } = await admin
              .from('profiles')
              .update({ role: 'admin', status: 'active' })
              .eq('id', authData.user.id)
              .select('*')
              .maybeSingle();
            if (promotedAdmin) {
              profileRow = promotedAdmin;
            }
          }
          await syncAdminRoleBestEffort(admin, authData.user.id, true);
        }
      }

      if (profErr || !profileRow) {
        res.status(403).json({
          error: 'User account profile is missing. Please sign up first.',
        });
        return;
      }

      const metaMobile = normalizeMobileNumber(
        String(authData.user.user_metadata?.mobile || authData.user.phone || '')
      );
      const profile = mapProfileRow(
        profileRow as Record<string, unknown>,
        metaMobile || undefined,
        authData.user.user_metadata?.approval_status
      );

      if (!ensuredInitialAdmin && admin && profile.role === 'admin' && !adminRoleResult.error) {
        profile.role = adminRoleResult.data?.role === 'admin' ? 'admin' : 'user';
      }

      if (profile.status !== 'active') {
        const denyReason =
          profile.status === 'pending'
            ? 'Account pending Administrator approval'
            : profile.status === 'rejected'
              ? 'Registration request rejected'
              : 'Account deactivated';
        await (admin || userClient).from('login_history').insert({
          user_id: authData.user.id,
          username: profile.username,
          success: false,
          reason: denyReason,
          device: cleanDevice,
        });
        const denyError =
          profile.status === 'pending'
            ? 'Your account is Pending Administrator Approval. You can sign in once an Administrator approves your request.'
            : profile.status === 'rejected'
              ? 'Your registration request was rejected by an Administrator. Access denied.'
              : 'Your account has been deactivated by an Administrator.';
        const denyCode =
          profile.status === 'pending'
            ? 'PENDING_APPROVAL'
            : profile.status === 'rejected'
              ? 'ACCOUNT_REJECTED'
              : 'ACCOUNT_INACTIVE';
        res.status(403).json({
          error: denyError,
          code: denyCode,
        });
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
          details: `User ${profile.username} signed in`,
          device: cleanDevice,
        }),
      ]);

      res.json({
        accessToken,
        refreshToken: authData.session.refresh_token,
        expiresAt: authData.session.expires_at,
        user: {
          ...profile,
          lastLogin: nowIso,
        },
      });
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
      const { data: profRow } = await (admin || userClient)
        .from('profiles')
        .select('*')
        .eq('id', data.user.id)
        .maybeSingle();

      if (!profRow) {
        res.status(403).json({ error: 'Account profile not found.' });
        return;
      }
      const profile = mapProfileRow(
        profRow as Record<string, unknown>,
        undefined,
        data.user.user_metadata?.approval_status
      );
      if (profile.status !== 'active') {
        res.status(403).json({
          error:
            profile.status === 'pending'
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

  // ---------- FORGOT PASSWORD VIA REGISTERED MOBILE MATCH (NO OTP REQUIRED) ----------
  app.post('/api/supabase/auth/forgot/verify-mobile', requireSupabaseConfigured, async (req: Request, res: Response) => {
    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(503).json({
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
      res.status(503).json({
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

  // ---------- FORGOT PASSWORD VIA REGISTERED MOBILE VERIFICATION + FREE OTP ----------
  app.post('/api/supabase/auth/forgot/request-otp', requireSupabaseConfigured, async (req: Request, res: Response) => {
    const { url, anonKey, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(503).json({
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
        res.status(502).json({ error: 'Failed to send password reset email.' });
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
      res.status(502).json({
        error: 'Failed to send reset verification.',
      });
    }
  });

  app.post('/api/supabase/auth/forgot/verify-otp', requireSupabaseConfigured, async (req: Request, res: Response) => {
    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(503).json({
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
  app.get('/api/supabase/rates', requireSupabaseAuth, async (req: AuthedRequest, res: Response) => {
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
    const skipRates = req.query.skipRates === '1' || req.query.skipRates === 'true';

    try {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const adminClient = isAdmin ? createAdminClient(url, serviceRoleKey) : null;

      const [
        cghsMaster,
        billsRes,
        cfgRes,
        draftRes,
        importRes,
        adminData,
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
            ])
          : Promise.resolve(null),
      ]);

      if (billsRes.error) throw billsRes.error;
      if (cfgRes.error) throw cfgRes.error;

      const bills = (billsRes.data || []).map((b: Record<string, unknown>) => {
        const billId = String(b.id);
        return {
          id: billId,
          userId: String(b.user_id || ''),
          billRef: String(b.bill_ref || ''),
          empName: String(b.emp_name || ''),
          cisfNo: String(b.cisf_no || ''),
          hospital: String(b.hospital || ''),
          city: String(b.city || ''),
          cityClass: String(b.city_class || 'Y-City'),
          tier: String(b.tier || 'TIER II'),
          facility: String(b.facility || 'NABH'),
          ward: String(b.ward || 'GENERAL WARD'),
          basicPay: Number(b.basic_pay) || 0,
          entries: Array.isArray(b.entries) ? b.entries : [],
          totalBilled: Number(b.total_billed) || 0,
          totalPayable: Number(b.total_payable) || 0,
          totalDeduction: Number(b.total_deduction) || 0,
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
        const [usersRes, auditRes, loginRes, authListRes] = adminData;
        const mobileByUid = new Map<string, string>();
        const approvalByUid = new Map<string, unknown>();
        for (const au of authListRes?.data?.users || []) {
          const mob = normalizeMobileNumber(String(au.user_metadata?.mobile || au.phone || ''));
          if (mob) mobileByUid.set(au.id, mob);
          if (au.user_metadata?.approval_status !== undefined) {
            approvalByUid.set(au.id, au.user_metadata.approval_status);
          }
        }
        if (usersRes.data) {
          users = usersRes.data.map((u: Record<string, unknown>) =>
            mapProfileRow(
              u,
              mobileByUid.get(String(u.id || '')),
              approvalByUid.get(String(u.id || ''))
            )
          );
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

      res.json({
        profile: auth.profile,
        bills,
        ...(skipRates ? { ratesSkipped: true } : { cghsMaster: cghsMaster || [] }),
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
  app.put('/api/supabase/draft', requireSupabaseAuth, async (req: AuthedRequest, res: Response) => {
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
  app.post('/api/supabase/bills', requireSupabaseAuth, async (req: AuthedRequest, res: Response) => {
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

      const ownerUid = existingBill ? String(existingBill.user_id) : auth.uid;
      const nowIso = new Date().toISOString();

      const baseRow = {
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
        entries: Array.isArray(bill.entries) ? bill.entries : [],
        total_billed: Number(bill.totalBilled) || 0,
        total_payable: Number(bill.totalPayable) || 0,
        total_deduction: Number(bill.totalDeduction) || 0,
        status: bill.status === 'Draft' ? 'Draft' : 'Finalized',
        audit_date: String(bill.auditDate || nowIso),
        audited_by: String(bill.auditedBy || auth.profile.username),
        updated_at: nowIso,
      };
      const rowWithCreatedAt = {
        ...baseRow,
        created_at: existingBill?.created_at
          ? String(existingBill.created_at)
          : String(bill.auditDate || nowIso),
      };

      let row: Record<string, unknown> = rowWithCreatedAt;
      let { error } = await auth.client.from('bills').upsert(row, { onConflict: 'id' });
      if (
        error &&
        String(error.message || '').toLowerCase().includes('created_at')
      ) {
        row = baseRow;
        const retryRes = await auth.client.from('bills').upsert(row, { onConflict: 'id' });
        error = retryRes.error;
      }
      if (error) throw error;

      // Persist extracted text & audit snapshot in user_work cleanly keyed by bill id (never store images)
      try {
        const workWriter =
          ownerUid === auth.uid ? auth.client : adminClient || auth.client;
        await workWriter.from('user_work').upsert(
          {
            id: `bill-${row.id}`,
            user_id: ownerUid,
            title: `${row.bill_ref} · ${row.emp_name}`,
            content: { ...row, documents: [] },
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
          cisfNo: row.cisf_no,
          hospital: row.hospital,
          city: row.city,
          cityClass: row.city_class,
          tier: row.tier,
          facility: row.facility,
          ward: row.ward,
          basicPay: row.basic_pay,
          entries: row.entries,
          totalBilled: row.total_billed,
          totalPayable: row.total_payable,
          totalDeduction: row.total_deduction,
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

  app.delete('/api/supabase/bills/:id', requireSupabaseAuth, async (req: AuthedRequest, res: Response) => {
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
    try {
      const { error } = await req.sbAuth!.client
        .from('system_config')
        .upsert(
          {
            id: 1,
            slab1: Number(config.slab1) || 47600,
            slab2: Number(config.slab2) || 63100,
            session_timeout: Number(config.sessionTimeout) || 30,
            max_attempts: Number(config.maxAttempts) || 5,
            lockout_duration: Number(config.lockoutDuration) || 15,
            require_registration_approval: Boolean(config.requireRegistrationApproval),
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'id' }
        );
      if (error) throw error;
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Failed to update system configuration.' });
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

  // ---------- ADMIN USER MANAGEMENT ----------
  app.post('/api/supabase/admin/users', requireSupabaseAuth, requireAdminRole, async (req: AuthedRequest, res: Response) => {
    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(503).json({
        error: 'SUPABASE_SERVICE_ROLE_KEY is required for Administrator user creation.',
      });
      return;
    }

    const { username, fullName, email, mobile, password, role, status } = req.body as {
      username?: string;
      fullName?: string;
      email?: string;
      mobile?: string;
      password?: string;
      role?: 'admin' | 'user';
      status?: ProfileApprovalStatus;
    };

    const cleanUsername = String(username || '').trim();
    const cleanName = String(fullName || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    const normalizedMobile = normalizeMobileNumber(String(mobile || ''));
    const rawPassword = String(password || '');

    if (!cleanUsername || !cleanName || !cleanEmail || !normalizedMobile || !rawPassword) {
      res.status(400).json({
        error: 'Username, full name, email, valid mobile number, and password are required.',
      });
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
          role: role === 'admin' ? 'admin' : 'user',
          status: targetStatus === 'active' ? 'active' : 'inactive',
          registered_via: 'admin',
        },
        { onConflict: 'id' }
      );
      if (profErr) throw profErr;
      await setProfileApprovalStatusBestEffort(
        admin,
        admin,
        created.user.id,
        targetStatus,
        req.sbAuth!.profile.username
      );
      await setProfileMobileBestEffort(admin, created.user.id, normalizedMobile);
      await syncAdminRoleBestEffort(admin, created.user.id, role === 'admin' && targetStatus === 'active');

      res.json({ ok: true, id: created.user.id });
    } catch (err) {
      console.error('Admin create user error:', err);
      res.status(500).json({ error: 'Failed to create user in Supabase.' });
    }
  });

  app.post('/api/supabase/admin/users/:username/approve', requireSupabaseAuth, requireAdminRole, async (req: AuthedRequest, res: Response) => {
    const targetUsername = String(req.params.username || '').trim();
    if (!targetUsername) {
      res.status(400).json({ error: 'Target username is required.' });
      return;
    }

    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    const writer = admin || req.sbAuth!.client;

    try {
      const { data: targetRow, error: findErr } = await writer
        .from('profiles')
        .select('*')
        .ilike('username', targetUsername)
        .maybeSingle();
      if (findErr) throw findErr;
      if (!targetRow) {
        res.status(404).json({ error: 'User not found.' });
        return;
      }

      const updatedRow = await setProfileApprovalStatusBestEffort(
        writer,
        admin,
        String(targetRow.id),
        'active',
        req.sbAuth!.profile.username
      );
      if (admin && targetRow.role === 'admin') {
        await syncAdminRoleBestEffort(admin, String(targetRow.id), true);
      }
      await writer.from('audit_logs').insert({
        user_id: req.sbAuth!.uid,
        username: req.sbAuth!.profile.username,
        action: 'USER_APPROVE',
        details: `Administrator ${req.sbAuth!.profile.username} approved registration for ${String(targetRow.username)}`,
        device: 'Web Browser',
      });

      res.json({
        ok: true,
        user: mapProfileRow(updatedRow || targetRow, undefined, 'approved'),
      });
    } catch (err) {
      console.error('Admin approve user error:', err);
      res.status(500).json({ error: 'Failed to approve user account.' });
    }
  });

  app.post('/api/supabase/admin/users/:username/reject', requireSupabaseAuth, requireAdminRole, async (req: AuthedRequest, res: Response) => {
    const targetUsername = String(req.params.username || '').trim();
    if (!targetUsername) {
      res.status(400).json({ error: 'Target username is required.' });
      return;
    }
    if (targetUsername.toLowerCase() === req.sbAuth!.profile.username.toLowerCase()) {
      res.status(400).json({ error: 'Cannot reject your own active Administrator account.' });
      return;
    }

    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    const writer = admin || req.sbAuth!.client;

    try {
      const { data: targetRow, error: findErr } = await writer
        .from('profiles')
        .select('*')
        .ilike('username', targetUsername)
        .maybeSingle();
      if (findErr) throw findErr;
      if (!targetRow) {
        res.status(404).json({ error: 'User not found.' });
        return;
      }
      if (
        String(targetRow.id) === req.sbAuth!.uid ||
        String(targetRow.username || '').toLowerCase() === 'admin'
      ) {
        res.status(400).json({ error: 'Cannot reject primary system admin or your own active account.' });
        return;
      }

      const updatedRow = await setProfileApprovalStatusBestEffort(
        writer,
        admin,
        String(targetRow.id),
        'rejected',
        req.sbAuth!.profile.username
      );
      if (admin) {
        await syncAdminRoleBestEffort(admin, String(targetRow.id), false);
      }
      await writer.from('audit_logs').insert({
        user_id: req.sbAuth!.uid,
        username: req.sbAuth!.profile.username,
        action: 'USER_REJECT',
        details: `Administrator ${req.sbAuth!.profile.username} rejected registration for ${String(targetRow.username)}`,
        device: 'Web Browser',
      });

      res.json({
        ok: true,
        user: mapProfileRow(updatedRow || targetRow, undefined, 'rejected'),
      });
    } catch (err) {
      console.error('Admin reject user error:', err);
      res.status(500).json({ error: 'Failed to reject user account.' });
    }
  });

  app.put('/api/supabase/admin/users/:username', requireSupabaseAuth, requireAdminRole, async (req: AuthedRequest, res: Response) => {
    const targetUsername = String(req.params.username || '').trim();
    const { role, status, fullName, email, mobile } = req.body as {
      role?: 'admin' | 'user';
      status?: ProfileApprovalStatus;
      fullName?: string;
      email?: string;
      mobile?: string;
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
      if (role === 'admin' || role === 'user') extraUpdates.role = role;
      if (typeof fullName === 'string' && fullName.trim()) extraUpdates.full_name = fullName.trim();
      if (typeof email === 'string' && email.trim()) extraUpdates.email = email.trim().toLowerCase();

      let updatedProf: Record<string, unknown> | null = existingProf as Record<string, unknown>;
      if (status === 'active' || status === 'inactive' || status === 'pending' || status === 'rejected') {
        updatedProf = await setProfileApprovalStatusBestEffort(
          writer,
          admin,
          String(existingProf.id),
          status,
          req.sbAuth!.profile.username,
          extraUpdates
        );
      } else if (Object.keys(extraUpdates).length > 0) {
        const { data: upd, error: updErr } = await writer
          .from('profiles')
          .update(extraUpdates)
          .eq('id', existingProf.id)
          .select('*')
          .maybeSingle();
        if (updErr) throw updErr;
        if (upd) updatedProf = upd as Record<string, unknown>;
      }

      if (admin && updatedProf?.id && (role === 'admin' || role === 'user' || status)) {
        await syncAdminRoleBestEffort(
          admin,
          String(updatedProf.id),
          updatedProf.role === 'admin' && updatedProf.status === 'active'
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

  attachClaimPortalServer(app, {
    getSupabaseEnv,
    createAdminClient,
    requireSupabaseAuth,
    requireAdminRole,
  });
}
