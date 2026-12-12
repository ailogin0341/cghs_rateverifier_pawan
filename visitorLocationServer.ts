import crypto from 'node:crypto';
import type { Express, NextFunction, Request, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';

export type VisitorDeviceType = 'Mobile' | 'Desktop' | 'Tablet' | 'Other';

export interface VisitorLocationDeps {
  getSupabaseEnv(): {
    url: string;
    anonKey: string;
    serviceRoleKey: string;
    initialAdminEmail: string;
  };
  createAdminClient(url: string, serviceRoleKey: string): SupabaseClient | null;
  requireSupabaseAuth(req: Request, res: Response, next: NextFunction): Promise<void> | void;
  requireAdminRole(req: Request, res: Response, next: NextFunction): void;
  setNoStore(req: Request, res: Response, next: NextFunction): void;
  getIstDateParts(date?: Date): { istDate: string; istMonth: string; istYear: string };
  parseUserAgentDevice(userAgent?: string): { deviceType: VisitorDeviceType; browserFamily: string };
}

export interface RawVisitorLocationRow {
  id: string;
  city: string;
  state: string;
  country: string;
  device_type: VisitorDeviceType;
  visited_at: string;
}

export interface VisitorCitySummaryItem {
  city: string;
  state: string;
  country: string;
  visits: number;
  sharePct: number;
}

export interface RecentVisitorRecordItem {
  slNo: number;
  id: string;
  city: string;
  state: string;
  country: string;
  visitDate: string;
  visitTimeIst: string;
  deviceType: VisitorDeviceType;
  visitedAt: string;
}

export interface VisitorLocationCronStatus {
  verified: boolean;
  tableExists: boolean;
  rlsEnabled: boolean;
  adminSelectPolicyExists: boolean;
  pgCronInstalled: boolean;
  cronJobConfigured: boolean;
  cronJobActive: boolean;
  cronJobName: string;
  cronSchedule: string | null;
  cronLastRunStatus: string | null;
  cronLastRunAt: string | null;
  verificationError?: string;
}

export const RETENTION_HOURS = 120;
const RETENTION_MS = RETENTION_HOURS * 60 * 60 * 1000;
const UNKNOWN_LOCATION = 'Unknown Location';

const INDIA_STATE_CODES: Record<string, string> = {
  AN: 'Andaman and Nicobar Islands',
  AP: 'Andhra Pradesh',
  AR: 'Arunachal Pradesh',
  AS: 'Assam',
  BR: 'Bihar',
  CH: 'Chandigarh',
  CG: 'Chhattisgarh',
  CT: 'Chhattisgarh',
  DD: 'Dadra and Nagar Haveli and Daman and Diu',
  DN: 'Dadra and Nagar Haveli and Daman and Diu',
  DH: 'Dadra and Nagar Haveli and Daman and Diu',
  DL: 'Delhi',
  GA: 'Goa',
  GJ: 'Gujarat',
  HP: 'Himachal Pradesh',
  HR: 'Haryana',
  JH: 'Jharkhand',
  JK: 'Jammu and Kashmir',
  KA: 'Karnataka',
  KL: 'Kerala',
  LA: 'Ladakh',
  LD: 'Lakshadweep',
  MH: 'Maharashtra',
  ML: 'Meghalaya',
  MN: 'Manipur',
  MP: 'Madhya Pradesh',
  MZ: 'Mizoram',
  NL: 'Nagaland',
  OD: 'Odisha',
  OR: 'Odisha',
  PB: 'Punjab',
  PY: 'Puducherry',
  RJ: 'Rajasthan',
  SK: 'Sikkim',
  TN: 'Tamil Nadu',
  TR: 'Tripura',
  TG: 'Telangana',
  TS: 'Telangana',
  UK: 'Uttarakhand',
  UT: 'Uttarakhand',
  UP: 'Uttar Pradesh',
  WB: 'West Bengal',
};

const countryDisplayNames = (() => {
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' });
  } catch {
    return null;
  }
})();

// Ephemeral in-memory rate limit and burst dedupe maps (never persisted to DB or logs)
const visitorIpRateWindow = new Map<string, { count: number; resetAt: number }>();
const visitorBurstWindow = new Map<string, number>();

function pruneExpiringMap<T>(
  map: Map<string, T>,
  isExpired: (val: T, now: number) => boolean,
  now: number,
  maxSize = 5000
) {
  if (map.size < maxSize) return;
  for (const [k, v] of map.entries()) {
    if (isExpired(v, now)) map.delete(k);
  }
  if (map.size >= maxSize) {
    const excess = map.size - Math.floor(maxSize * 0.75);
    let removed = 0;
    for (const k of map.keys()) {
      map.delete(k);
      removed += 1;
      if (removed >= excess) break;
    }
  }
}

function getEphemeralClientIp(req: Request): string {
  const fwd = String(req.headers['x-forwarded-for'] || '')
    .split(',')[0]
    .trim();
  return fwd || String(req.ip || req.socket?.remoteAddress || 'unknown');
}

export function consumeVisitorRateLimit(
  ip: string,
  maxRequests = 20,
  windowMs = 15 * 60 * 1000,
  now = Date.now()
): { allowed: boolean; retryAfterSec: number } {
  pruneExpiringMap(visitorIpRateWindow, (v, t) => v.resetAt <= t, now);
  const key = `vis:${ip}`;
  const entry = visitorIpRateWindow.get(key);
  if (!entry || entry.resetAt <= now) {
    visitorIpRateWindow.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSec: 0 };
  }
  if (entry.count >= maxRequests) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }
  entry.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

export function consumeVisitorBurstDedupe(
  ip: string,
  userAgent: string,
  burstMs = 8000,
  now = Date.now()
): boolean {
  pruneExpiringMap(visitorBurstWindow, (exp, t) => exp <= t, now);
  const digest = crypto.createHash('sha256').update(`${ip}|${userAgent}`).digest('hex');
  const expiresAt = visitorBurstWindow.get(digest) || 0;
  if (expiresAt > now) {
    return false;
  }
  visitorBurstWindow.set(digest, now + burstMs);
  return true;
}

export function decodeLocationHeaderValue(raw: unknown): string {
  const strVal = Array.isArray(raw) ? String(raw[0] ?? '') : String(raw ?? '');
  let cleaned = strVal.trim();
  if (!cleaned) return '';

  const plusNormalized = cleaned.replace(/\+/g, ' ');
  try {
    cleaned = decodeURIComponent(plusNormalized);
  } catch {
    cleaned = plusNormalized;
  }

  cleaned = cleaned
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);

  if (!cleaned) return '';
  const lower = cleaned.toLowerCase();
  if (
    lower === 'unknown' ||
    lower === 'unknown location' ||
    lower === 'n/a' ||
    lower === 'na' ||
    lower === 'null' ||
    lower === 'undefined' ||
    lower === '-' ||
    lower === '--' ||
    lower === '??'
  ) {
    return '';
  }
  return cleaned;
}

function normalizeCountryName(rawCountry: unknown): { code: string; name: string } {
  const decoded = decodeLocationHeaderValue(rawCountry);
  if (!decoded) return { code: '', name: UNKNOWN_LOCATION };

  const upper = decoded.toUpperCase();
  if (/^[A-Z]{2}$/.test(upper)) {
    const resolved = countryDisplayNames?.of(upper);
    if (resolved && resolved.toUpperCase() !== upper) {
      return { code: upper, name: resolved };
    }
    if (upper === 'IN') return { code: 'IN', name: 'India' };
    return { code: upper, name: upper };
  }

  return {
    code: decoded.toLowerCase() === 'india' ? 'IN' : '',
    name: decoded,
  };
}

function normalizeRegionName(rawRegion: unknown, countryCode: string): string {
  const decoded = decodeLocationHeaderValue(rawRegion);
  if (!decoded) return UNKNOWN_LOCATION;

  const upper = decoded.toUpperCase();
  if (countryCode === 'IN' && INDIA_STATE_CODES[upper]) {
    return INDIA_STATE_CODES[upper];
  }
  if (/^[A-Z]{2,3}$/.test(upper) && INDIA_STATE_CODES[upper] && !countryCode) {
    return INDIA_STATE_CODES[upper];
  }
  return decoded;
}

export function extractVercelVisitorLocation(
  headers: Record<string, string | string[] | undefined>
): { city: string; state: string; country: string } {
  const normalizedHeaders: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(headers || {})) {
    normalizedHeaders[k.toLowerCase()] = v;
  }

  const countryInfo = normalizeCountryName(normalizedHeaders['x-vercel-ip-country']);
  const state = normalizeRegionName(
    normalizedHeaders['x-vercel-ip-country-region'],
    countryInfo.code
  );
  const cityDecoded = decodeLocationHeaderValue(normalizedHeaders['x-vercel-ip-city']);

  return {
    city: cityDecoded || UNKNOWN_LOCATION,
    state: state || UNKNOWN_LOCATION,
    country: countryInfo.name || UNKNOWN_LOCATION,
  };
}

const BOT_OR_AUTOMATION_UA_RE =
  /bot|crawler|spider|slurp|bingpreview|duckduckbot|baiduspider|yandex|sogou|exabot|facebookexternalhit|whatsapp|telegrambot|slackbot|discordbot|linkedinbot|twitterbot|applebot|semrush|ahrefs|mj12bot|dotbot|petalbot|bytespider|gptbot|claudebot|anthropic|ccbot|googlebot|adsbot|mediapartners|lighthouse|pagespeed|pingdom|uptimerobot|statuscake|datadog|newrelic|headless|phantomjs|puppeteer|playwright|selenium|webdriver|curl\/|wget\/|python-requests|python-urllib|httpx|aiohttp|axios\/|node-fetch|undici|go-http-client|java\/|okhttp|postmanruntime|insomnia|vercel-screenshot|vercel-cron|healthcheck|kube-probe|elb-healthchecker/i;

export function isAutomatedVisitorRequest(
  headers: Record<string, string | string[] | undefined>
): boolean {
  const getH = (name: string): string => {
    const val = headers[name] ?? headers[name.toLowerCase()];
    return Array.isArray(val) ? String(val[0] || '') : String(val || '');
  };

  const ua = getH('user-agent').trim();
  if (!ua || BOT_OR_AUTOMATION_UA_RE.test(ua)) {
    return true;
  }

  if (getH('x-vercel-cron')) return true;
  if (getH('x-middleware-prefetch')) return true;

  const purpose = `${getH('purpose')} ${getH('sec-purpose')}`.toLowerCase();
  if (purpose.includes('prefetch') || purpose.includes('prerender')) {
    return true;
  }

  return false;
}

export function formatIstVisitorDate(isoOrDate: string | Date): string {
  const ms = typeof isoOrDate === 'string' ? Date.parse(isoOrDate) : isoOrDate.getTime();
  if (!Number.isFinite(ms)) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(new Date(ms));
}

export function formatIstVisitorTime(isoOrDate: string | Date): string {
  const ms = typeof isoOrDate === 'string' ? Date.parse(isoOrDate) : isoOrDate.getTime();
  if (!Number.isFinite(ms)) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  }).format(new Date(ms));
}

export function summarizeVisitorLocationRows(
  rows: RawVisitorLocationRow[],
  getIstDateParts: (date?: Date) => { istDate: string; istMonth: string; istYear: string },
  now = new Date()
) {
  const nowMs = now.getTime();
  const cutoffMs = nowMs - RETENTION_MS;
  const { istDate: todayIst } = getIstDateParts(now);

  // Independently exclude any records older than 120 hours (even before cron runs)
  const activeRows = rows
    .filter((r) => {
      const ts = Date.parse(r.visited_at);
      return Number.isFinite(ts) && ts >= cutoffMs && ts <= nowMs + 60_000;
    })
    .sort((a, b) => Date.parse(b.visited_at) - Date.parse(a.visited_at));

  let todayVisits = 0;
  const knownCities = new Set<string>();
  const knownStates = new Set<string>();
  const cityGroupMap = new Map<
    string,
    { city: string; state: string; country: string; visits: number }
  >();
  const deviceStats = { mobile: 0, desktop: 0, tablet: 0, other: 0, total: activeRows.length };

  for (const r of activeRows) {
    const city = (r.city || '').trim() || UNKNOWN_LOCATION;
    const state = (r.state || '').trim() || UNKNOWN_LOCATION;
    const country = (r.country || '').trim() || UNKNOWN_LOCATION;

    const visitIstDate = getIstDateParts(new Date(Date.parse(r.visited_at))).istDate;
    if (visitIstDate === todayIst) {
      todayVisits += 1;
    }

    if (city !== UNKNOWN_LOCATION) knownCities.add(city.toLowerCase());
    if (state !== UNKNOWN_LOCATION) knownStates.add(state.toLowerCase());

    const groupKey = `${city.toLowerCase()}|${state.toLowerCase()}|${country.toLowerCase()}`;
    const existing = cityGroupMap.get(groupKey);
    if (existing) {
      existing.visits += 1;
    } else {
      cityGroupMap.set(groupKey, { city, state, country, visits: 1 });
    }

    if (r.device_type === 'Mobile') deviceStats.mobile += 1;
    else if (r.device_type === 'Tablet') deviceStats.tablet += 1;
    else if (r.device_type === 'Other') deviceStats.other += 1;
    else deviceStats.desktop += 1;
  }

  const totalVisits = activeRows.length;
  const citySummary: VisitorCitySummaryItem[] = Array.from(cityGroupMap.values())
    .sort((a, b) => {
      if (b.visits !== a.visits) return b.visits - a.visits;
      return a.city.localeCompare(b.city);
    })
    .map((item) => ({
      ...item,
      sharePct: totalVisits > 0 ? Math.round((item.visits / totalVisits) * 1000) / 10 : 0,
    }));

  const recentRecords: RecentVisitorRecordItem[] = activeRows.slice(0, 200).map((r, idx) => ({
    slNo: idx + 1,
    id: r.id,
    city: (r.city || '').trim() || UNKNOWN_LOCATION,
    state: (r.state || '').trim() || UNKNOWN_LOCATION,
    country: (r.country || '').trim() || UNKNOWN_LOCATION,
    visitDate: formatIstVisitorDate(r.visited_at),
    visitTimeIst: formatIstVisitorTime(r.visited_at),
    deviceType: r.device_type || 'Desktop',
    visitedAt: r.visited_at,
  }));

  return {
    todayIstDate: todayIst,
    cutoffIso: new Date(cutoffMs).toISOString(),
    kpis: {
      todayVisits,
      last5DaysVisits: totalVisits,
      citiesCovered: knownCities.size,
      statesCovered: knownStates.size,
    },
    deviceStats,
    citySummary,
    recentRecords,
  };
}

function isMissingVisitorLocationTableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; message?: string };
  const code = String(e.code || '').trim();
  const msg = String(e.message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    (msg.includes('portal_visitor_locations') && msg.includes('does not exist')) ||
    msg.includes('could not find the table')
  );
}

async function checkVisitorCronSetup(
  admin: SupabaseClient,
  tableExistsFallback: boolean
): Promise<VisitorLocationCronStatus> {
  const fallback: VisitorLocationCronStatus = {
    verified: false,
    tableExists: tableExistsFallback,
    rlsEnabled: false,
    adminSelectPolicyExists: false,
    pgCronInstalled: false,
    cronJobConfigured: false,
    cronJobActive: false,
    cronJobName: 'cleanup-portal-visitor-locations-120h',
    cronSchedule: null,
    cronLastRunStatus: null,
    cronLastRunAt: null,
  };

  try {
    const { data, error } = await admin.rpc('verify_portal_visitor_locations_setup');
    if (error || !data || typeof data !== 'object') {
      return {
        ...fallback,
        verificationError:
          error?.message || 'Verification function verify_portal_visitor_locations_setup() is not yet installed.',
      };
    }

    const d = data as Record<string, unknown>;
    const tableExists = Boolean(d.tableExists);
    const rlsEnabled = Boolean(d.rlsEnabled);
    const adminSelectPolicyExists = Boolean(d.adminSelectPolicyExists);
    const pgCronInstalled = Boolean(d.pgCronInstalled);
    const cronJobConfigured = Boolean(d.cronJobConfigured);
    const cronJobActive = Boolean(d.cronJobActive);
    const cronSchedule = typeof d.cronSchedule === 'string' ? d.cronSchedule : null;

    return {
      verified:
        tableExists &&
        rlsEnabled &&
        adminSelectPolicyExists &&
        pgCronInstalled &&
        cronJobConfigured &&
        cronJobActive &&
        cronSchedule === '* * * * *',
      tableExists,
      rlsEnabled,
      adminSelectPolicyExists,
      pgCronInstalled,
      cronJobConfigured,
      cronJobActive,
      cronJobName:
        typeof d.cronJobName === 'string'
          ? d.cronJobName
          : 'cleanup-portal-visitor-locations-120h',
      cronSchedule,
      cronLastRunStatus: typeof d.cronLastRunStatus === 'string' ? d.cronLastRunStatus : null,
      cronLastRunAt: typeof d.cronLastRunAt === 'string' ? d.cronLastRunAt : null,
    };
  } catch {
    return {
      ...fallback,
      verificationError: 'Unable to verify pg_cron cleanup status.',
    };
  }
}

export function attachVisitorLocationServer(app: Express, deps: VisitorLocationDeps) {
  const {
    getSupabaseEnv,
    createAdminClient,
    requireSupabaseAuth,
    requireAdminRole,
    setNoStore,
    getIstDateParts,
    parseUserAgentDevice,
  } = deps;

  // ---------- 1. PUBLIC HOMEPAGE VISITOR LOCATION TRACKING ----------
  // Privacy-friendly: reads ONLY Vercel geolocation headers & User-Agent device type.
  // Never reads GPS, never stores IP addresses, CISF numbers, accounts, or fingerprints.
  app.post('/api/public/visitor-track', setNoStore, async (req: Request, res: Response) => {
    if (isAutomatedVisitorRequest(req.headers)) {
      res.json({ ok: true, tracked: false, reason: 'ignored' });
      return;
    }

    const ip = getEphemeralClientIp(req);
    const rate = consumeVisitorRateLimit(ip, 20, 15 * 60 * 1000);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({ error: 'Too many requests.' });
      return;
    }

    const ua = String(req.get('user-agent') || '');
    if (!consumeVisitorBurstDedupe(ip, ua, 8000)) {
      res.json({ ok: true, tracked: false, reason: 'deduplicated' });
      return;
    }

    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.json({ ok: true, tracked: false });
      return;
    }

    try {
      const { city, state, country } = extractVercelVisitorLocation(req.headers);
      const { deviceType } = parseUserAgentDevice(ua);

      const { error } = await admin.from('portal_visitor_locations').insert({
        city,
        state,
        country,
        device_type: deviceType,
      });

      if (error) {
        res.json({ ok: true, tracked: false });
        return;
      }

      res.json({ ok: true, tracked: true });
    } catch {
      res.json({ ok: true, tracked: false });
    }
  });

  // ---------- 2. ADMIN-ONLY VISITOR LOCATION ANALYTICS ----------
  app.get(
    '/api/admin/monitoring/visitor-locations',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (_req: Request, res: Response) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Visitor analytics service is temporarily unavailable.' });
        return;
      }

      try {
        const now = new Date();
        const cutoffIso = new Date(now.getTime() - RETENTION_MS).toISOString();

        const rows: RawVisitorLocationRow[] = [];
        let migrationRequired = false;

        for (let from = 0; from < 10_000; from += 1000) {
          const { data, error } = await admin
            .from('portal_visitor_locations')
            .select('id, city, state, country, device_type, visited_at')
            .gte('visited_at', cutoffIso)
            .order('visited_at', { ascending: false })
            .range(from, from + 999);

          if (error) {
            if (isMissingVisitorLocationTableError(error)) {
              migrationRequired = true;
              break;
            }
            throw error;
          }

          const batch = (data || []) as RawVisitorLocationRow[];
          rows.push(...batch);
          if (batch.length < 1000) break;
        }

        const [summary, cronStatus] = await Promise.all([
          Promise.resolve(summarizeVisitorLocationRows(rows, getIstDateParts, now)),
          checkVisitorCronSetup(admin, !migrationRequired),
        ]);

        res.json({
          ok: true,
          migrationRequired,
          retentionHours: RETENTION_HOURS,
          cronStatus,
          ...summary,
        });
      } catch (err) {
        console.error('Visitor location analytics error:', err);
        res.status(500).json({ error: 'Failed to load visitor location analytics.' });
      }
    }
  );
}
