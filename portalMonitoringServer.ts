import crypto from 'node:crypto';
import type { Express, NextFunction, Request, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { attachVisitorLocationServer } from './visitorLocationServer.ts';

export type PortalMonitoringEventType = 'status_check' | 'detail_view' | 'verify_failed';
export type PortalMonitoringOutcome = 'success' | 'failed' | 'blocked';
export type PortalDeviceType = 'Mobile' | 'Desktop' | 'Tablet' | 'Other';

export interface PortalMonitoringAuthedRequest extends Request {
  sbAuth?: {
    uid: string;
    email?: string;
    accessToken?: string;
    client?: SupabaseClient;
    profile: {
      username: string;
      role: string;
      status: string;
    };
  };
}

export interface PortalMonitoringDeps {
  getSupabaseEnv(): {
    url: string;
    anonKey: string;
    serviceRoleKey: string;
    initialAdminEmail: string;
  };
  createAdminClient(url: string, serviceRoleKey: string): SupabaseClient | null;
  requireSupabaseAuth(
    req: PortalMonitoringAuthedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> | void;
  requireAdminRole(req: PortalMonitoringAuthedRequest, res: Response, next: NextFunction): void;
}

export interface RecordPortalAccessEventInput {
  eventType: PortalMonitoringEventType;
  outcome: PortalMonitoringOutcome;
  cisfNo: string;
  rank?: string;
  name?: string;
  sessionJti?: string;
  detailRef?: string;
  attemptsUsed?: number;
  userAgent?: string;
}

interface NominalPersonMeta {
  cisfNo: string;
  rank: string;
  fullName: string;
  coy: string;
}

interface RawAccessLogRow {
  id: string;
  event_type: PortalMonitoringEventType;
  outcome: PortalMonitoringOutcome;
  cisf_no: string;
  personnel_rank: string;
  personnel_name: string;
  coy: string;
  session_jti: string;
  device_type: PortalDeviceType;
  browser_family: string;
  ist_date: string;
  ist_month: string;
  created_at: string;
}

interface RawDailyAnalyticsRow {
  ist_date: string;
  ist_month: string;
  total_status_checks: number;
  unique_personnel_count: number;
  first_time_users_count: number;
  repeat_users_count: number;
  detailed_claim_views: number;
  failed_verifications: number;
  blocked_attempts: number;
  mobile_checks: number;
  desktop_checks: number;
  other_device_checks: number;
  coy_breakdown: Record<string, { checks?: number; unique?: number }> | null;
}

const KNOWN_COYS = ['HQrs-Coy', 'OPS-Coy', 'A-Coy', 'B-Coy', 'C-Coy', 'Tower-Coy'] as const;
const RETENTION_DAYS = 180;
const WORK_LOCKOUT_PREFIX = '__claim_portal__::lockout::';
const WORK_SECURITY_SETTINGS_ID = '__claim_portal__::security_settings';
const COY_MAP_WORK_PREFIX = '__coy_map__::';
const NOMINAL_ROLL_WORK_PREFIX = '__nominal_roll__::';

// In-memory short-window dedupe guard to prevent rapid retry/double-POST counting
const recentVerifyBurstMap = new Map<string, number>();
let lastRetentionRunMs = 0;

function normalizeCisf(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, '')
    .trim();
}

function normalizeCoyName(raw: unknown): string {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/-/g, ' ')
    .replace(/\s+/g, ' ')
    .toLowerCase();
  if (!cleaned) return '';
  if (
    cleaned === 'hqrs coy' ||
    cleaned === 'hqrs' ||
    cleaned === 'hq coy' ||
    cleaned === 'hqr coy' ||
    cleaned === 'headquarters coy'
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
  return '';
}

export function getIstDateParts(date: Date = new Date()): {
  istDate: string;
  istMonth: string;
  istYear: string;
} {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const istDate = fmt.format(date); // YYYY-MM-DD
  return {
    istDate,
    istMonth: istDate.slice(0, 7),
    istYear: istDate.slice(0, 4),
  };
}

function addDaysIst(istDate: string, deltaDays: number): string {
  const [y, m, d] = istDate.split('-').map(Number);
  const utcMs = Date.UTC(y, (m || 1) - 1, (d || 1) + deltaDays);
  return new Date(utcMs).toISOString().slice(0, 10);
}

function formatShortDateLabel(istDate: string): string {
  const [y, m, d] = istDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'UTC',
    day: '2-digit',
    month: 'short',
  }).format(dt);
}

function formatMonthLabel(istMonth: string): string {
  const [y, m] = istMonth.split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, 1));
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'UTC',
    month: 'short',
    year: '2-digit',
  }).format(dt);
}

export function parseUserAgentDevice(userAgent?: string): {
  deviceType: PortalDeviceType;
  browserFamily: string;
} {
  const ua = String(userAgent || '').trim();
  if (!ua) return { deviceType: 'Desktop', browserFamily: 'Other' };

  const lower = ua.toLowerCase();
  let deviceType: PortalDeviceType = 'Desktop';
  if (/ipad|tablet|playbook|silk|(android(?!.*mobile))/i.test(lower)) {
    deviceType = 'Tablet';
  } else if (
    /mobile|iphone|ipod|android.*mobile|blackberry|iemobile|opera mini|windows phone/i.test(
      lower
    )
  ) {
    deviceType = 'Mobile';
  } else if (/bot|crawler|spider|curl|wget|headless/i.test(lower)) {
    deviceType = 'Other';
  }

  let browserFamily = 'Other';
  if (lower.includes('edg/') || lower.includes('edge/')) browserFamily = 'Edge';
  else if (lower.includes('opr/') || lower.includes('opera')) browserFamily = 'Opera';
  else if (lower.includes('chrome/') || lower.includes('crios/')) browserFamily = 'Chrome';
  else if (lower.includes('firefox/') || lower.includes('fxios/')) browserFamily = 'Firefox';
  else if (lower.includes('safari/') && !lower.includes('chrome')) browserFamily = 'Safari';

  return { deviceType, browserFamily };
}

function isMissingMonitoringTableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; message?: string };
  const code = String(e.code || '').trim();
  const msg = String(e.message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    msg.includes('portal_access_logs') && msg.includes('does not exist') ||
    msg.includes('portal_daily_analytics') && msg.includes('does not exist') ||
    msg.includes('could not find the table')
  );
}

function isUniqueViolationError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; message?: string };
  return (
    String(e.code || '') === '23505' ||
    String(e.message || '').toLowerCase().includes('duplicate key')
  );
}

async function lookupPersonnelMetaForMonitoring(
  admin: SupabaseClient,
  normCisf: string
): Promise<NominalPersonMeta | null> {
  if (!normCisf) return null;
  try {
    let { data, error } = await admin
      .from('nominal_roll')
      .select('cisf_no, rank, full_name, coy')
      .eq('cisf_no', normCisf)
      .maybeSingle();

    if (error) {
      const retry = await admin
        .from('nominal_roll')
        .select('cisf_no, rank, full_name')
        .eq('cisf_no', normCisf)
        .maybeSingle();
      data = retry.data as typeof data;
      error = retry.error;
    }

    let coy = data ? normalizeCoyName((data as Record<string, unknown>).coy) : '';
    let rank = data ? String((data as Record<string, unknown>).rank || '').trim() : '';
    let fullName = data ? String((data as Record<string, unknown>).full_name || '').trim() : '';

    if (!coy || !data) {
      const { data: overlayRows } = await admin
        .from('user_work')
        .select('id, content')
        .in('id', [`${COY_MAP_WORK_PREFIX}${normCisf}`, `${NOMINAL_ROLL_WORK_PREFIX}${normCisf}`]);
      for (const w of (overlayRows || []) as Array<{ id?: string; content?: Record<string, unknown> }>) {
        const c = w.content || {};
        if (!coy) coy = normalizeCoyName(c.coy);
        if (!rank && typeof c.rank === 'string') rank = c.rank.trim();
        if (!fullName && typeof c.fullName === 'string') fullName = c.fullName.trim();
      }
    }

    if (!rank && !fullName && !coy) return null;
    return { cisfNo: normCisf, rank, fullName, coy };
  } catch {
    return null;
  }
}

async function loadAllNominalRollMap(
  admin: SupabaseClient
): Promise<Map<string, NominalPersonMeta>> {
  const map = new Map<string, NominalPersonMeta>();

  try {
    let hasCoyColumn = true;
    for (let from = 0; ; from += 1000) {
      const cols = hasCoyColumn
        ? 'cisf_no, rank, full_name, coy'
        : 'cisf_no, rank, full_name';
      const { data, error } = await admin
        .from('nominal_roll')
        .select(cols)
        .range(from, from + 999);

      if (error) {
        if (hasCoyColumn && String((error as { message?: string }).message || '').toLowerCase().includes('coy')) {
          hasCoyColumn = false;
          from -= 1000;
          continue;
        }
        break;
      }
      const rows = (data || []) as unknown as Array<Record<string, unknown>>;
      for (const r of rows) {
        const cisfNo = normalizeCisf(r.cisf_no);
        if (!cisfNo) continue;
        map.set(cisfNo, {
          cisfNo,
          rank: String(r.rank || '').trim(),
          fullName: String(r.full_name || '').trim(),
          coy: normalizeCoyName(r.coy),
        });
      }
      if (rows.length < 1000) break;
    }
  } catch {
    // Non-fatal if nominal_roll is empty/unavailable
  }

  try {
    const workPrefixes = [COY_MAP_WORK_PREFIX, NOMINAL_ROLL_WORK_PREFIX];
    for (const prefix of workPrefixes) {
      for (let from = 0; ; from += 1000) {
        const { data, error } = await admin
          .from('user_work')
          .select('id, content')
          .ilike('id', `${prefix}%`)
          .range(from, from + 999);
        if (error) break;
        const rows = (data || []) as Array<{ id?: string; content?: Record<string, unknown> }>;
        for (const w of rows) {
          const c = w.content || {};
          const cisfNo = normalizeCisf(
            c.cisfNo ||
              String(w.id || '')
                .replace(COY_MAP_WORK_PREFIX, '')
                .replace(NOMINAL_ROLL_WORK_PREFIX, '')
          );
          if (!cisfNo) continue;
          const existing = map.get(cisfNo);
          const coy = normalizeCoyName(c.coy) || existing?.coy || '';
          const rank = String(c.rank || existing?.rank || '').trim();
          const fullName = String(c.fullName || existing?.fullName || '').trim();
          if (existing || (rank && fullName)) {
            map.set(cisfNo, { cisfNo, rank, fullName, coy });
          }
        }
        if (rows.length < 1000) break;
      }
    }
  } catch {
    // ignore overlay read failure
  }

  return map;
}

/**
 * Safe, non-blocking analytics event recorder.
 * Never throws, never blocks or breaks verification/claim status operations,
 * and never logs banking credentials, account numbers, last-4 digits, or medical details.
 */
export async function recordPortalAccessEvent(
  admin: SupabaseClient | null,
  input: RecordPortalAccessEventInput
): Promise<void> {
  if (!admin) return;
  try {
    const normCisf = normalizeCisf(input.cisfNo);
    const { deviceType, browserFamily } = parseUserAgentDevice(input.userAgent);
    const now = new Date();
    const { istDate, istMonth } = getIstDateParts(now);

    let dedupeKey: string | null = null;
    if (input.eventType === 'status_check') {
      if (input.sessionJti) {
        dedupeKey = `status_check:${input.sessionJti}`;
      } else {
        // Fallback short-window dedupe if no JTI provided
        dedupeKey = `status_check:${normCisf}:${Math.floor(now.getTime() / 5000)}`;
      }
      // Also guard rapid duplicate POST /api/claims/verify retries within 5 seconds
      if (recentVerifyBurstMap.size > 2000) {
        const cutoff = now.getTime() - 10_000;
        for (const [k, ts] of recentVerifyBurstMap.entries()) {
          if (ts < cutoff) recentVerifyBurstMap.delete(k);
        }
      }
      if (input.sessionJti) {
        const burstKey = `${normCisf}:${deviceType}`;
        const prevTs = recentVerifyBurstMap.get(burstKey);
        if (prevTs && now.getTime() - prevTs < 5000) {
          // Allow `/api/claims/me` with same JTI to skip gracefully via unique dedupe_key,
          // and skip a second verify burst within 5s for the exact same CISF + device.
          const { data: existingJti } = await admin
            .from('portal_access_logs')
            .select('id')
            .eq('dedupe_key', dedupeKey)
            .maybeSingle();
          if (!existingJti) {
            // Another JTI was already recorded <5s ago for this CISF+device; suppress burst duplicate
            return;
          }
          return;
        }
        recentVerifyBurstMap.set(burstKey, now.getTime());
      }
    } else if (input.eventType === 'detail_view') {
      const refHash = crypto
        .createHash('sha256')
        .update(String(input.detailRef || 'claim'))
        .digest('hex')
        .slice(0, 24);
      dedupeKey = input.sessionJti
        ? `detail_view:${input.sessionJti}:${refHash}`
        : `detail_view:${normCisf}:${refHash}:${Math.floor(now.getTime() / 5000)}`;
    } else if (input.eventType === 'verify_failed') {
      const windowSec = input.outcome === 'blocked' ? 15000 : 4000;
      dedupeKey = `verify_failed:${input.outcome}:${normCisf || 'unknown'}:${Math.floor(
        now.getTime() / windowSec
      )}:${input.attemptsUsed ?? 0}`;
    }

    const meta = await lookupPersonnelMetaForMonitoring(admin, normCisf);
    const resolvedRank = String(input.rank || meta?.rank || '').trim();
    const resolvedName = String(input.name || meta?.fullName || '').trim();
    const resolvedCoy = meta?.coy || '';

    const { error: insErr } = await admin.from('portal_access_logs').insert({
      event_type: input.eventType,
      outcome: input.outcome,
      cisf_no: normCisf,
      personnel_rank: resolvedRank,
      personnel_name: resolvedName,
      coy: resolvedCoy,
      session_jti: String(input.sessionJti || '').slice(0, 80),
      dedupe_key: dedupeKey,
      device_type: deviceType,
      browser_family: browserFamily,
      ist_date: istDate,
      ist_month: istMonth,
    });

    if (insErr) {
      if (isUniqueViolationError(insErr) || isMissingMonitoringTableError(insErr)) {
        return;
      }
      return;
    }

    // Refresh daily aggregate row atomically on the server
    try {
      await admin.rpc('refresh_portal_daily_analytics_for_date', { p_ist_date: istDate });
    } catch {
      // Non-fatal if RPC isn't present yet
    }

    // Periodic 180-day retention rollup & prune (runs at most once per 12 hours)
    if (now.getTime() - lastRetentionRunMs > 12 * 60 * 60 * 1000) {
      lastRetentionRunMs = now.getTime();
      try {
        await admin.rpc('rollup_and_prune_portal_access_logs', {
          p_retention_days: RETENTION_DAYS,
        });
      } catch {
        // Non-fatal
      }
    }
  } catch {
    // Never interrupt primary portal workflows
  }
}

async function fetchAllAccessLogs(
  admin: SupabaseClient,
  filters?: { fromDate?: string; toDate?: string }
): Promise<{ rows: RawAccessLogRow[]; migrationRequired: boolean }> {
  const rows: RawAccessLogRow[] = [];
  for (let from = 0; ; from += 1000) {
    let q = admin
      .from('portal_access_logs')
      .select(
        'id, event_type, outcome, cisf_no, personnel_rank, personnel_name, coy, session_jti, device_type, browser_family, ist_date, ist_month, created_at'
      )
      .order('created_at', { ascending: false })
      .range(from, from + 999);

    if (filters?.fromDate) q = q.gte('ist_date', filters.fromDate);
    if (filters?.toDate) q = q.lte('ist_date', filters.toDate);

    const { data, error } = await q;
    if (error) {
      if (isMissingMonitoringTableError(error)) {
        return { rows: [], migrationRequired: true };
      }
      throw error;
    }
    const batch = (data || []) as RawAccessLogRow[];
    rows.push(...batch);
    if (batch.length < 1000) break;
  }
  return { rows, migrationRequired: false };
}

async function fetchDailyAnalyticsRows(
  admin: SupabaseClient,
  filters?: { fromDate?: string; toDate?: string }
): Promise<{ rows: RawDailyAnalyticsRow[]; migrationRequired: boolean }> {
  const rows: RawDailyAnalyticsRow[] = [];
  for (let from = 0; ; from += 1000) {
    let q = admin
      .from('portal_daily_analytics')
      .select(
        'ist_date, ist_month, total_status_checks, unique_personnel_count, first_time_users_count, repeat_users_count, detailed_claim_views, failed_verifications, blocked_attempts, mobile_checks, desktop_checks, other_device_checks, coy_breakdown'
      )
      .order('ist_date', { ascending: true })
      .range(from, from + 999);

    if (filters?.fromDate) q = q.gte('ist_date', filters.fromDate);
    if (filters?.toDate) q = q.lte('ist_date', filters.toDate);

    const { data, error } = await q;
    if (error) {
      if (isMissingMonitoringTableError(error)) {
        return { rows: [], migrationRequired: true };
      }
      throw error;
    }
    const batch = (data || []) as RawDailyAnalyticsRow[];
    rows.push(...batch);
    if (batch.length < 1000) break;
  }
  return { rows, migrationRequired: false };
}

function enrichLogRow(
  r: RawAccessLogRow,
  nominalMap: Map<string, NominalPersonMeta>
) {
  const meta = r.cisf_no ? nominalMap.get(r.cisf_no) : undefined;
  return {
    id: r.id,
    eventType: r.event_type,
    outcome: r.outcome,
    cisfNo: r.cisf_no,
    rank: r.personnel_rank || meta?.rank || '',
    name: r.personnel_name || meta?.fullName || '',
    coy: normalizeCoyName(r.coy) || meta?.coy || '',
    deviceType: r.device_type || 'Desktop',
    browserFamily: r.browser_family || 'Other',
    istDate: r.ist_date,
    createdAt: r.created_at,
  };
}

function computeLockoutMs(settings: {
  lockoutDuration: number;
  lockoutUnit: 'minutes' | 'hours' | 'days';
}): number {
  const dur = Math.max(1, Number(settings.lockoutDuration) || 30);
  if (settings.lockoutUnit === 'hours') return dur * 60 * 60 * 1000;
  if (settings.lockoutUnit === 'days') return dur * 24 * 60 * 60 * 1000;
  return dur * 60 * 1000;
}

async function readActiveLockoutsReadOnly(
  admin: SupabaseClient,
  nominalMap: Map<string, NominalPersonMeta>
) {
  let maxAttempts = 3;
  let lockoutDuration = 30;
  let lockoutUnit: 'minutes' | 'hours' | 'days' = 'minutes';
  let enabled = true;

  try {
    const { data: cfgRow } = await admin
      .from('user_work')
      .select('content')
      .eq('id', WORK_SECURITY_SETTINGS_ID)
      .maybeSingle();
    if (cfgRow?.content && typeof cfgRow.content === 'object') {
      const c = cfgRow.content as Record<string, unknown>;
      if (typeof c.enabled === 'boolean') enabled = c.enabled;
      if (Number.isFinite(Number(c.maxAttempts))) maxAttempts = Math.max(1, Number(c.maxAttempts));
      if (Number.isFinite(Number(c.lockoutDuration))) {
        lockoutDuration = Math.max(1, Number(c.lockoutDuration));
      }
      if (c.lockoutUnit === 'minutes' || c.lockoutUnit === 'hours' || c.lockoutUnit === 'days') {
        lockoutUnit = c.lockoutUnit;
      }
    }
  } catch {
    // keep defaults
  }

  if (!enabled) return [];

  const lockoutMs = computeLockoutMs({ lockoutDuration, lockoutUnit });
  const now = Date.now();
  const entries: Array<{
    lockId: string;
    cisfNo: string;
    rank: string;
    name: string;
    coy: string;
    failCount: number;
    maxAttempts: number;
    lastFailedAt: string;
    lockedUntil: string;
    remainingSeconds: number;
  }> = [];

  try {
    const { data: lockRows } = await admin
      .from('user_work')
      .select('id, content, updated_at')
      .ilike('id', `${WORK_LOCKOUT_PREFIX}cisf::%`);

    for (const row of (lockRows || []) as Array<{
      id: string;
      content?: Record<string, unknown>;
      updated_at?: string;
    }>) {
      const c = row.content || {};
      const failCount = Math.max(0, Number(c.failCount) || 0);
      const lockedUntilMs = c.lockedUntil ? Date.parse(String(c.lockedUntil)) : 0;
      const lastFailedMs = c.lastFailedAt ? Date.parse(String(c.lastFailedAt)) : 0;
      const effectiveUntilMs =
        lockedUntilMs > 0
          ? lastFailedMs > 0
            ? Math.min(lockedUntilMs, lastFailedMs + lockoutMs)
            : lockedUntilMs
          : 0;
      if (effectiveUntilMs <= now || failCount < maxAttempts) continue;

      const cisfNo = normalizeCisf(c.cisfNo);
      const meta = cisfNo ? nominalMap.get(cisfNo) : undefined;
      entries.push({
        lockId: row.id,
        cisfNo,
        rank: meta?.rank || '',
        name: meta?.fullName || '',
        coy: meta?.coy || '',
        failCount,
        maxAttempts,
        lastFailedAt: lastFailedMs ? new Date(lastFailedMs).toISOString() : String(row.updated_at || ''),
        lockedUntil: new Date(effectiveUntilMs).toISOString(),
        remainingSeconds: Math.max(1, Math.ceil((effectiveUntilMs - now) / 1000)),
      });
    }
    entries.sort((a, b) => b.remainingSeconds - a.remainingSeconds);
  } catch {
    // non-fatal
  }

  return entries;
}

export function attachPortalMonitoringServer(app: Express, deps: PortalMonitoringDeps) {
  const { getSupabaseEnv, createAdminClient, requireSupabaseAuth, requireAdminRole } = deps;

  const setNoStore = (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    next();
  };

  attachVisitorLocationServer(app, {
    getSupabaseEnv,
    createAdminClient,
    requireSupabaseAuth,
    requireAdminRole,
    setNoStore,
    getIstDateParts,
    parseUserAgentDevice,
  });

  // ---------- 1. USAGE OVERVIEW ----------
  app.get(
    '/api/admin/monitoring/overview',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (_req: PortalMonitoringAuthedRequest, res: Response) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Monitoring service is temporarily unavailable.' });
        return;
      }

      try {
        const { istDate: todayIst } = getIstDateParts(new Date());
        const retentionCutoffDate = addDaysIst(todayIst, -RETENTION_DAYS);

        const [logsRes, dailyRes, nominalMap] = await Promise.all([
          fetchAllAccessLogs(admin),
          fetchDailyAnalyticsRows(admin),
          loadAllNominalRollMap(admin),
        ]);

        const migrationRequired = logsRes.migrationRequired || dailyRes.migrationRequired;
        const logs = logsRes.rows;

        // Combine retained logs (<180d) with older pre-cutoff portal_daily_analytics rows
        const retainedDates = new Set<string>(logs.map((l) => l.ist_date));
        const preCutoffDaily = dailyRes.rows.filter(
          (d) => d.ist_date < retentionCutoffDate && !retainedDates.has(d.ist_date)
        );

        const checksPerCisf = new Map<string, number>();
        const todayUsers = new Set<string>();
        let totalSuccessfulStatusChecks = 0;
        let todayStatusChecks = 0;
        let detailedClaimViews = 0;
        let failedVerificationAttempts = 0;
        let mobileChecks = 0;
        let desktopChecks = 0;
        let tabletChecks = 0;
        let otherChecks = 0;

        // Per-day map built directly from logs for accurate retained stats
        const dayStats = new Map<
          string,
          {
            checks: number;
            users: Set<string>;
            details: number;
            failed: number;
          }
        >();

        for (const r of logs) {
          let ds = dayStats.get(r.ist_date);
          if (!ds) {
            ds = { checks: 0, users: new Set(), details: 0, failed: 0 };
            dayStats.set(r.ist_date, ds);
          }

          if (r.event_type === 'status_check' && r.outcome === 'success') {
            totalSuccessfulStatusChecks += 1;
            ds.checks += 1;
            if (r.cisf_no) {
              checksPerCisf.set(r.cisf_no, (checksPerCisf.get(r.cisf_no) || 0) + 1);
              ds.users.add(r.cisf_no);
            }
            if (r.ist_date === todayIst) {
              todayStatusChecks += 1;
              if (r.cisf_no) todayUsers.add(r.cisf_no);
            }
            if (r.device_type === 'Mobile') mobileChecks += 1;
            else if (r.device_type === 'Tablet') tabletChecks += 1;
            else if (r.device_type === 'Other') otherChecks += 1;
            else desktopChecks += 1;
          } else if (r.event_type === 'detail_view' && r.outcome === 'success') {
            detailedClaimViews += 1;
            ds.details += 1;
          } else if (r.event_type === 'verify_failed') {
            failedVerificationAttempts += 1;
            ds.failed += 1;
          }
        }

        let firstTimeUsers = 0;
        let repeatUsers = 0;
        for (const cnt of checksPerCisf.values()) {
          if (cnt === 1) firstTimeUsers += 1;
          else if (cnt >= 2) repeatUsers += 1;
        }

        // Fold pre-180d anonymized aggregate rows so totals stay accurate after retention pruning
        for (const d of preCutoffDaily) {
          totalSuccessfulStatusChecks += Number(d.total_status_checks) || 0;
          detailedClaimViews += Number(d.detailed_claim_views) || 0;
          failedVerificationAttempts +=
            (Number(d.failed_verifications) || 0) + (Number(d.blocked_attempts) || 0);
          mobileChecks += Number(d.mobile_checks) || 0;
          desktopChecks += Number(d.desktop_checks) || 0;
          otherChecks += Number(d.other_device_checks) || 0;
        }

        // Last 30 IST days series
        const dailySeries = [];
        for (let i = 29; i >= 0; i--) {
          const dt = addDaysIst(todayIst, -i);
          const ds = dayStats.get(dt);
          const agg = dailyRes.rows.find((r) => r.ist_date === dt);
          dailySeries.push({
            date: dt,
            label: formatShortDateLabel(dt),
            statusChecks: ds ? ds.checks : Number(agg?.total_status_checks || 0),
            uniqueUsers: ds ? ds.users.size : Number(agg?.unique_personnel_count || 0),
            detailViews: ds ? ds.details : Number(agg?.detailed_claim_views || 0),
            failedAttempts: ds
              ? ds.failed
              : Number(agg?.failed_verifications || 0) + Number(agg?.blocked_attempts || 0),
          });
        }

        // Last 12 IST months series
        const monthMap = new Map<
          string,
          { checks: number; users: Set<string>; aggUniqueFallback: number; details: number; failed: number }
        >();
        const [curY, curM] = todayIst.split('-').map(Number);
        const last12Months: string[] = [];
        for (let i = 11; i >= 0; i--) {
          const d = new Date(Date.UTC(curY, (curM || 1) - 1 - i, 1));
          const mStr = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
          last12Months.push(mStr);
          monthMap.set(mStr, { checks: 0, users: new Set(), aggUniqueFallback: 0, details: 0, failed: 0 });
        }

        for (const r of logs) {
          const m = monthMap.get(r.ist_month);
          if (!m) continue;
          if (r.event_type === 'status_check' && r.outcome === 'success') {
            m.checks += 1;
            if (r.cisf_no) m.users.add(r.cisf_no);
          } else if (r.event_type === 'detail_view' && r.outcome === 'success') {
            m.details += 1;
          } else if (r.event_type === 'verify_failed') {
            m.failed += 1;
          }
        }
        for (const d of preCutoffDaily) {
          const m = monthMap.get(d.ist_month);
          if (!m) continue;
          m.checks += Number(d.total_status_checks) || 0;
          m.aggUniqueFallback += Number(d.unique_personnel_count) || 0;
          m.details += Number(d.detailed_claim_views) || 0;
          m.failed += (Number(d.failed_verifications) || 0) + (Number(d.blocked_attempts) || 0);
        }

        const monthlySeries = last12Months.map((mStr) => {
          const m = monthMap.get(mStr)!;
          return {
            month: mStr,
            label: formatMonthLabel(mStr),
            statusChecks: m.checks,
            uniqueUsers: m.users.size + m.aggUniqueFallback,
            detailViews: m.details,
            failedAttempts: m.failed,
          };
        });

        const recentActivity = logs.slice(0, 25).map((r) => enrichLogRow(r, nominalMap));

        res.json({
          ok: true,
          migrationRequired,
          retentionDays: RETENTION_DAYS,
          todayIstDate: todayIst,
          kpis: {
            totalUniquePersonnel: checksPerCisf.size,
            totalSuccessfulStatusChecks,
            todayUniqueUsers: todayUsers.size,
            todayStatusChecks,
            firstTimeUsers,
            repeatUsers,
            detailedClaimViews,
            failedVerificationAttempts,
          },
          dailySeries,
          monthlySeries,
          deviceStats: {
            mobile: mobileChecks,
            desktop: desktopChecks,
            tablet: tabletChecks,
            other: otherChecks,
            total: mobileChecks + desktopChecks + tabletChecks + otherChecks,
          },
          recentActivity,
        });
      } catch (err) {
        console.error('Portal monitoring overview error:', err);
        res.status(500).json({ error: 'Failed to load portal usage overview.' });
      }
    }
  );

  // ---------- 2. PERSONNEL ACCESS HISTORY & TIMELINE ----------
  app.get(
    '/api/admin/monitoring/personnel',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: PortalMonitoringAuthedRequest, res: Response) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Monitoring service is temporarily unavailable.' });
        return;
      }

      try {
        const search = String(req.query?.search || '').trim().toLowerCase();
        const coyFilter = String(req.query?.coy || 'all').trim();

        const [logsRes, nominalMap] = await Promise.all([
          fetchAllAccessLogs(admin),
          loadAllNominalRollMap(admin),
        ]);

        const map = new Map<
          string,
          {
            cisfNo: string;
            rank: string;
            name: string;
            coy: string;
            firstAccessAt: string;
            lastAccessAt: string;
            totalChecks: number;
            detailedClaimViews: number;
          }
        >();

        for (const r of logsRes.rows) {
          if (r.outcome !== 'success' || !r.cisf_no) continue;
          if (r.event_type !== 'status_check' && r.event_type !== 'detail_view') continue;

          const enriched = enrichLogRow(r, nominalMap);
          let cur = map.get(r.cisf_no);
          if (!cur) {
            cur = {
              cisfNo: r.cisf_no,
              rank: enriched.rank || '-',
              name: enriched.name || 'Unknown Personnel',
              coy: enriched.coy || 'Unassigned',
              firstAccessAt: r.created_at,
              lastAccessAt: r.created_at,
              totalChecks: 0,
              detailedClaimViews: 0,
            };
            map.set(r.cisf_no, cur);
          } else {
            if (Date.parse(r.created_at) < Date.parse(cur.firstAccessAt)) {
              cur.firstAccessAt = r.created_at;
            }
            if (Date.parse(r.created_at) > Date.parse(cur.lastAccessAt)) {
              cur.lastAccessAt = r.created_at;
            }
            if ((cur.rank === '-' || !cur.rank) && enriched.rank) cur.rank = enriched.rank;
            if ((cur.name === 'Unknown Personnel' || !cur.name) && enriched.name) cur.name = enriched.name;
            if (cur.coy === 'Unassigned' && enriched.coy) cur.coy = enriched.coy;
          }

          if (r.event_type === 'status_check') cur.totalChecks += 1;
          else if (r.event_type === 'detail_view') cur.detailedClaimViews += 1;
        }

        let rows = Array.from(map.values()).map((row) => ({
          ...row,
          isRepeatUser: row.totalChecks >= 2,
        }));

        if (coyFilter && coyFilter !== 'all') {
          rows = rows.filter((r) => r.coy === coyFilter);
        }
        if (search) {
          rows = rows.filter(
            (r) =>
              r.cisfNo.toLowerCase().includes(search) ||
              r.name.toLowerCase().includes(search) ||
              r.rank.toLowerCase().includes(search) ||
              r.coy.toLowerCase().includes(search)
          );
        }

        rows.sort((a, b) => Date.parse(b.lastAccessAt) - Date.parse(a.lastAccessAt));

        res.json({
          ok: true,
          migrationRequired: logsRes.migrationRequired,
          total: rows.length,
          rows,
        });
      } catch (err) {
        console.error('Portal monitoring personnel error:', err);
        res.status(500).json({ error: 'Failed to load personnel access history.' });
      }
    }
  );

  app.get(
    '/api/admin/monitoring/personnel/:cisfNo/timeline',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: PortalMonitoringAuthedRequest, res: Response) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Monitoring service is temporarily unavailable.' });
        return;
      }

      const cisfNo = normalizeCisf(req.params.cisfNo);
      if (!cisfNo) {
        res.status(400).json({ error: 'Valid CISF Number is required.' });
        return;
      }

      try {
        const [{ data, error }, meta] = await Promise.all([
          admin
            .from('portal_access_logs')
            .select(
              'id, event_type, outcome, cisf_no, personnel_rank, personnel_name, coy, session_jti, device_type, browser_family, ist_date, ist_month, created_at'
            )
            .eq('cisf_no', cisfNo)
            .order('created_at', { ascending: false })
            .limit(300),
          lookupPersonnelMetaForMonitoring(admin, cisfNo),
        ]);

        if (error) {
          if (isMissingMonitoringTableError(error)) {
            res.json({
              ok: true,
              migrationRequired: true,
              personnel: {
                cisfNo,
                rank: meta?.rank || '-',
                name: meta?.fullName || 'Unknown Personnel',
                coy: meta?.coy || 'Unassigned',
              },
              events: [],
            });
            return;
          }
          throw error;
        }

        const rawRows = (data || []) as RawAccessLogRow[];
        const dummyMap = new Map<string, NominalPersonMeta>();
        if (meta) dummyMap.set(cisfNo, meta);
        const events = rawRows.map((r) => enrichLogRow(r, dummyMap));

        const firstNamed = events.find((e) => e.name || e.rank);
        res.json({
          ok: true,
          migrationRequired: false,
          personnel: {
            cisfNo,
            rank: meta?.rank || firstNamed?.rank || '-',
            name: meta?.fullName || firstNamed?.name || 'Unknown Personnel',
            coy: meta?.coy || firstNamed?.coy || 'Unassigned',
          },
          events,
        });
      } catch (err) {
        console.error('Portal monitoring timeline error:', err);
        res.status(500).json({ error: 'Failed to load personnel activity timeline.' });
      }
    }
  );

  // ---------- 3. COY-WISE UTILIZATION ----------
  app.get(
    '/api/admin/monitoring/coy-utilization',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: PortalMonitoringAuthedRequest, res: Response) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Monitoring service is temporarily unavailable.' });
        return;
      }

      try {
        const selectedCoy = String(req.query?.coy || '').trim();
        const [logsRes, nominalMap] = await Promise.all([
          fetchAllAccessLogs(admin),
          loadAllNominalRollMap(admin),
        ]);

        const accessedCisfSet = new Set<string>();
        const checksByCoy = new Map<string, number>();
        const detailsByCoy = new Map<string, number>();

        for (const r of logsRes.rows) {
          if (r.outcome !== 'success') continue;
          const meta = r.cisf_no ? nominalMap.get(r.cisf_no) : undefined;
          const coyKey = normalizeCoyName(r.coy) || meta?.coy || 'Unassigned';

          if (r.event_type === 'status_check') {
            if (r.cisf_no) accessedCisfSet.add(r.cisf_no);
            checksByCoy.set(coyKey, (checksByCoy.get(coyKey) || 0) + 1);
          } else if (r.event_type === 'detail_view') {
            detailsByCoy.set(coyKey, (detailsByCoy.get(coyKey) || 0) + 1);
          }
        }

        const coyStrengthMap = new Map<string, NominalPersonMeta[]>();
        for (const coy of KNOWN_COYS) {
          coyStrengthMap.set(coy, []);
        }

        for (const person of nominalMap.values()) {
          const coyKey = person.coy || 'Unassigned';
          const arr = coyStrengthMap.get(coyKey) || [];
          arr.push(person);
          coyStrengthMap.set(coyKey, arr);
        }

        const orderedKeys = [...KNOWN_COYS] as string[];
        if (coyStrengthMap.has('Unassigned') && (coyStrengthMap.get('Unassigned')?.length || 0) > 0) {
          orderedKeys.push('Unassigned');
        }

        let totalStrength = 0;
        let totalAccessed = 0;
        let totalNotAccessed = 0;
        let totalStatusChecks = 0;
        let totalDetailViews = 0;

        const rows = orderedKeys.map((coy) => {
          const members = coyStrengthMap.get(coy) || [];
          const strength = members.length;
          const accessed = members.filter((m) => accessedCisfSet.has(m.cisfNo)).length;
          const notYet = Math.max(0, strength - accessed);
          const pct = strength > 0 ? Math.round((accessed / strength) * 1000) / 10 : 0;
          const checks = checksByCoy.get(coy) || 0;
          const details = detailsByCoy.get(coy) || 0;

          totalStrength += strength;
          totalAccessed += accessed;
          totalNotAccessed += notYet;
          totalStatusChecks += checks;
          totalDetailViews += details;

          return {
            coy,
            totalStrength: strength,
            uniquePersonnelAccessed: accessed,
            notYetAccessed: notYet,
            utilizationPercent: pct,
            totalStatusChecks: checks,
            totalDetailViews: details,
          };
        });

        let notAccessedList:
          | Array<{ cisfNo: string; rank: string; fullName: string; coy: string }>
          | undefined;
        if (selectedCoy) {
          const members = coyStrengthMap.get(selectedCoy) || [];
          notAccessedList = members
            .filter((m) => !accessedCisfSet.has(m.cisfNo))
            .map((m) => ({
              cisfNo: m.cisfNo,
              rank: m.rank || '-',
              fullName: m.fullName || '',
              coy: selectedCoy,
            }))
            .sort((a, b) => a.cisfNo.localeCompare(b.cisfNo));
        }

        res.json({
          ok: true,
          migrationRequired: logsRes.migrationRequired,
          totals: {
            totalStrength,
            uniquePersonnelAccessed: totalAccessed,
            notYetAccessed: totalNotAccessed,
            utilizationPercent:
              totalStrength > 0 ? Math.round((totalAccessed / totalStrength) * 1000) / 10 : 0,
            totalStatusChecks,
            totalDetailViews,
          },
          rows,
          ...(selectedCoy ? { selectedCoy, notAccessedList } : {}),
        });
      } catch (err) {
        console.error('Portal monitoring coy utilization error:', err);
        res.status(500).json({ error: 'Failed to load Coy-wise portal utilization.' });
      }
    }
  );

  // ---------- 4. SECURITY & VERIFICATION LOGS ----------
  app.get(
    '/api/admin/monitoring/security',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: PortalMonitoringAuthedRequest, res: Response) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Monitoring service is temporarily unavailable.' });
        return;
      }

      try {
        const outcomeFilter = String(req.query?.outcome || 'all').trim();
        const search = String(req.query?.search || '').trim().toLowerCase();
        const fromDate = String(req.query?.fromDate || '').trim();
        const toDate = String(req.query?.toDate || '').trim();

        const [logsRes, nominalMap] = await Promise.all([
          fetchAllAccessLogs(admin, {
            fromDate: /^\d{4}-\d{2}-\d{2}$/.test(fromDate) ? fromDate : undefined,
            toDate: /^\d{4}-\d{2}-\d{2}$/.test(toDate) ? toDate : undefined,
          }),
          loadAllNominalRollMap(admin),
        ]);

        const activeLockouts = await readActiveLockoutsReadOnly(admin, nominalMap);

        let recentUnlockLogs: Array<{
          id: string;
          adminUsername: string;
          action: string;
          details: string;
          createdAt: string;
        }> = [];
        try {
          const { data: unlockRows } = await admin
            .from('audit_logs')
            .select('id, username, action, details, created_at')
            .in('action', [
              'CLAIM_VERIFICATION_ADMIN_UNLOCK',
              'CLAIM_VERIFICATION_USER_UNLOCK',
            ])
            .order('created_at', { ascending: false })
            .limit(10);
          recentUnlockLogs = ((unlockRows || []) as Array<Record<string, unknown>>).map((r) => ({
            id: String(r.id || ''),
            adminUsername: String(r.username || ''),
            action: String(r.action || ''),
            details: String(r.details || ''),
            createdAt: String(r.created_at || ''),
          }));
        } catch {
          recentUnlockLogs = [];
        }

        const verifyEvents = logsRes.rows.filter(
          (r) => r.event_type === 'status_check' || r.event_type === 'verify_failed'
        );

        let successfulVerifications = 0;
        let failedAttempts = 0;
        let blockedAttempts = 0;

        for (const r of verifyEvents) {
          if (r.event_type === 'status_check' && r.outcome === 'success') {
            successfulVerifications += 1;
          } else if (r.event_type === 'verify_failed' && r.outcome === 'blocked') {
            blockedAttempts += 1;
          } else if (r.event_type === 'verify_failed') {
            failedAttempts += 1;
          }
        }

        let filtered = verifyEvents.map((r) => enrichLogRow(r, nominalMap));
        if (outcomeFilter && outcomeFilter !== 'all') {
          filtered = filtered.filter((r) => r.outcome === outcomeFilter);
        }
        if (search) {
          filtered = filtered.filter(
            (r) =>
              r.cisfNo.toLowerCase().includes(search) ||
              r.name.toLowerCase().includes(search) ||
              r.coy.toLowerCase().includes(search)
          );
        }

        res.json({
          ok: true,
          migrationRequired: logsRes.migrationRequired,
          summary: {
            totalAttempts: verifyEvents.length,
            successfulVerifications,
            failedAttempts,
            blockedAttempts,
            activeLockoutsCount: activeLockouts.length,
          },
          logs: filtered.slice(0, 250),
          activeLockouts,
          recentUnlockLogs,
        });
      } catch (err) {
        console.error('Portal monitoring security logs error:', err);
        res.status(500).json({ error: 'Failed to load security & verification logs.' });
      }
    }
  );

  // ---------- 5. MIS REPORTS ----------
  app.get(
    '/api/admin/monitoring/mis-report',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: PortalMonitoringAuthedRequest, res: Response) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Monitoring service is temporarily unavailable.' });
        return;
      }

      try {
        const fromDateRaw = String(req.query?.fromDate || '').trim();
        const toDateRaw = String(req.query?.toDate || '').trim();
        const monthRaw = String(req.query?.month || 'all').trim(); // 'YYYY-MM' or 'all'
        const yearRaw = String(req.query?.year || 'all').trim(); // 'YYYY' or 'all'
        const coyRaw = String(req.query?.coy || 'all').trim();

        const fromDate = /^\d{4}-\d{2}-\d{2}$/.test(fromDateRaw) ? fromDateRaw : '';
        const toDate = /^\d{4}-\d{2}-\d{2}$/.test(toDateRaw) ? toDateRaw : '';

        const [logsRes, dailyRes, nominalMap] = await Promise.all([
          fetchAllAccessLogs(admin, {
            fromDate: fromDate || undefined,
            toDate: toDate || undefined,
          }),
          fetchDailyAnalyticsRows(admin, {
            fromDate: fromDate || undefined,
            toDate: toDate || undefined,
          }),
          loadAllNominalRollMap(admin),
        ]);

        const matchesDateFilters = (istDate: string, istMonth: string) => {
          if (fromDate && istDate < fromDate) return false;
          if (toDate && istDate > toDate) return false;
          if (monthRaw !== 'all' && /^\d{4}-\d{2}$/.test(monthRaw) && istMonth !== monthRaw) {
            return false;
          }
          if (yearRaw !== 'all' && /^\d{4}$/.test(yearRaw) && !istDate.startsWith(`${yearRaw}-`)) {
            return false;
          }
          return true;
        };

        const enrichedLogs = logsRes.rows
          .map((r) => enrichLogRow(r, nominalMap))
          .filter((r) => {
            if (!matchesDateFilters(r.istDate, r.istDate.slice(0, 7))) return false;
            if (coyRaw !== 'all' && (r.coy || 'Unassigned') !== coyRaw) return false;
            return true;
          });

        const checksPerCisf = new Map<string, number>();
        const personnelMap = new Map<
          string,
          {
            cisfNo: string;
            rank: string;
            name: string;
            coy: string;
            firstAccessAt: string;
            lastAccessAt: string;
            totalChecks: number;
            detailedClaimViews: number;
          }
        >();
        const dailyMap = new Map<
          string,
          { checks: number; users: Set<string>; details: number; failed: number }
        >();
        const accessedCisfByCoy = new Map<string, Set<string>>();
        const checksByCoy = new Map<string, number>();
        const detailsByCoy = new Map<string, number>();

        let totalStatusChecks = 0;
        let detailedClaimViews = 0;
        let failedAttempts = 0;
        let blockedAttempts = 0;
        let mobileChecks = 0;
        let desktopChecks = 0;
        let otherDeviceChecks = 0;

        for (const r of enrichedLogs) {
          const coyKey = r.coy || 'Unassigned';
          let ds = dailyMap.get(r.istDate);
          if (!ds) {
            ds = { checks: 0, users: new Set(), details: 0, failed: 0 };
            dailyMap.set(r.istDate, ds);
          }

          if (r.eventType === 'status_check' && r.outcome === 'success') {
            totalStatusChecks += 1;
            ds.checks += 1;
            checksByCoy.set(coyKey, (checksByCoy.get(coyKey) || 0) + 1);
            if (r.cisfNo) {
              checksPerCisf.set(r.cisfNo, (checksPerCisf.get(r.cisfNo) || 0) + 1);
              ds.users.add(r.cisfNo);
              const set = accessedCisfByCoy.get(coyKey) || new Set();
              set.add(r.cisfNo);
              accessedCisfByCoy.set(coyKey, set);
            }
            if (r.deviceType === 'Mobile') mobileChecks += 1;
            else if (r.deviceType === 'Desktop') desktopChecks += 1;
            else otherDeviceChecks += 1;
          } else if (r.eventType === 'detail_view' && r.outcome === 'success') {
            detailedClaimViews += 1;
            ds.details += 1;
            detailsByCoy.set(coyKey, (detailsByCoy.get(coyKey) || 0) + 1);
          } else if (r.eventType === 'verify_failed') {
            ds.failed += 1;
            if (r.outcome === 'blocked') blockedAttempts += 1;
            else failedAttempts += 1;
          }

          if (r.outcome === 'success' && r.cisfNo && (r.eventType === 'status_check' || r.eventType === 'detail_view')) {
            let p = personnelMap.get(r.cisfNo);
            if (!p) {
              p = {
                cisfNo: r.cisfNo,
                rank: r.rank || '-',
                name: r.name || 'Unknown Personnel',
                coy: coyKey,
                firstAccessAt: r.createdAt,
                lastAccessAt: r.createdAt,
                totalChecks: 0,
                detailedClaimViews: 0,
              };
              personnelMap.set(r.cisfNo, p);
            } else {
              if (Date.parse(r.createdAt) < Date.parse(p.firstAccessAt)) p.firstAccessAt = r.createdAt;
              if (Date.parse(r.createdAt) > Date.parse(p.lastAccessAt)) p.lastAccessAt = r.createdAt;
            }
            if (r.eventType === 'status_check') p.totalChecks += 1;
            else p.detailedClaimViews += 1;
          }
        }

        // Fold pre-cutoff daily aggregates only when coyRaw === 'all' (and not already in dailyMap)
        const { istDate: todayIst } = getIstDateParts(new Date());
        const retentionCutoffDate = addDaysIst(todayIst, -RETENTION_DAYS);
        for (const d of dailyRes.rows) {
          if (d.ist_date >= retentionCutoffDate || dailyMap.has(d.ist_date)) continue;
          if (!matchesDateFilters(d.ist_date, d.ist_month)) continue;
          if (coyRaw === 'all') {
            totalStatusChecks += Number(d.total_status_checks) || 0;
            detailedClaimViews += Number(d.detailed_claim_views) || 0;
            failedAttempts += Number(d.failed_verifications) || 0;
            blockedAttempts += Number(d.blocked_attempts) || 0;
            mobileChecks += Number(d.mobile_checks) || 0;
            desktopChecks += Number(d.desktop_checks) || 0;
            otherDeviceChecks += Number(d.other_device_checks) || 0;
          }
        }

        let firstTimeUsers = 0;
        let repeatUsers = 0;
        for (const cnt of checksPerCisf.values()) {
          if (cnt === 1) firstTimeUsers += 1;
          else if (cnt >= 2) repeatUsers += 1;
        }

        const dailyBreakdown = Array.from(dailyMap.entries())
          .sort(([a], [b]) => b.localeCompare(a))
          .map(([date, ds]) => ({
            date,
            label: formatShortDateLabel(date),
            statusChecks: ds.checks,
            uniqueUsers: ds.users.size,
            detailViews: ds.details,
            failedAttempts: ds.failed,
          }));

        // Coy breakdown using Nominal Roll strength
        const coyKeys = coyRaw !== 'all' ? [coyRaw] : [...KNOWN_COYS];
        const strengthByCoy = new Map<string, number>();
        for (const p of nominalMap.values()) {
          const ck = p.coy || 'Unassigned';
          strengthByCoy.set(ck, (strengthByCoy.get(ck) || 0) + 1);
        }
        if (coyRaw === 'all' && (strengthByCoy.get('Unassigned') || 0) > 0) {
          coyKeys.push('Unassigned');
        }

        const coyBreakdown = coyKeys.map((coy) => {
          const strength = strengthByCoy.get(coy) || 0;
          const accessed = accessedCisfByCoy.get(coy)?.size || 0;
          const notYet = Math.max(0, strength - accessed);
          return {
            coy,
            totalStrength: strength,
            uniquePersonnelAccessed: accessed,
            notYetAccessed: notYet,
            utilizationPercent:
              strength > 0 ? Math.round((accessed / strength) * 1000) / 10 : 0,
            totalStatusChecks: checksByCoy.get(coy) || 0,
            totalDetailViews: detailsByCoy.get(coy) || 0,
          };
        });

        const personnelRows = Array.from(personnelMap.values())
          .map((p) => ({ ...p, isRepeatUser: p.totalChecks >= 2 }))
          .sort((a, b) => Date.parse(b.lastAccessAt) - Date.parse(a.lastAccessAt));

        const securityLogs = enrichedLogs
          .filter((r) => r.eventType === 'status_check' || r.eventType === 'verify_failed')
          .slice(0, 500);

        res.json({
          ok: true,
          migrationRequired: logsRes.migrationRequired || dailyRes.migrationRequired,
          generatedAt: new Date().toISOString(),
          filters: {
            fromDate,
            toDate,
            month: monthRaw,
            year: yearRaw,
            coy: coyRaw,
          },
          summary: {
            totalUniquePersonnel: checksPerCisf.size,
            totalStatusChecks,
            detailedClaimViews,
            failedAttempts,
            blockedAttempts,
            firstTimeUsers,
            repeatUsers,
            mobileChecks,
            desktopChecks,
            otherDeviceChecks,
          },
          dailyBreakdown,
          coyBreakdown,
          personnelRows,
          securityLogs,
        });
      } catch (err) {
        console.error('Portal monitoring MIS report error:', err);
        res.status(500).json({ error: 'Failed to generate MIS monitoring report.' });
      }
    }
  );
}
