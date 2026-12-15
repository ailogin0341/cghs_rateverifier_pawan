import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Express, NextFunction, Request, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';

export type PortalUpdateCategory =
  | 'Portal Feature'
  | 'Security'
  | 'Performance'
  | 'Service'
  | 'UI Enhancement';

export type PortalUpdateStatus = 'draft' | 'published' | 'hidden';

export interface PortalUpdatesAuthedRequest extends Request {
  sbAuth?: {
    uid: string;
    email?: string;
    profile: {
      username: string;
      role: string;
      status: string;
    };
  };
}

export interface PortalUpdatesDeps {
  getSupabaseEnv(): {
    url: string;
    anonKey: string;
    serviceRoleKey: string;
    initialAdminEmail: string;
  };
  createAdminClient(url: string, serviceRoleKey: string): SupabaseClient | null;
  requireSupabaseAuth(
    req: PortalUpdatesAuthedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> | void;
  requireAdminRole(req: PortalUpdatesAuthedRequest, res: Response, next: NextFunction): void;
  setNoStore(req: Request, res: Response, next: NextFunction): void;
  logAdminAudit?: (entry: {
    actorUsername: string;
    action: string;
    details: string;
  }) => Promise<void> | void;
}

interface RawPortalUpdateRow {
  id: string;
  title: string;
  category: PortalUpdateCategory;
  status: PortalUpdateStatus;
  priority: number;
  is_auto_draft: boolean;
  source_ref: string;
  internal_notes: string;
  published_at: string | null;
  expires_at: string | null;
  created_by: string;
  approved_by: string;
  created_at: string;
  updated_at: string;
}

const VALID_CATEGORIES = new Set<PortalUpdateCategory>([
  'Portal Feature',
  'Security',
  'Performance',
  'Service',
  'UI Enhancement',
]);

const VALID_STATUSES = new Set<PortalUpdateStatus>(['draft', 'published', 'hidden']);
const NEW_INDICATOR_MS = 7 * 24 * 60 * 60 * 1000;
const PUBLIC_FEED_LIMIT = 5;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Guardrail against leaking internal infrastructure, secrets, SQL, routes, or commit hashes publicly
const CONFIDENTIAL_PUBLIC_TEXT_RE =
  /\b(?:supabase|postgres|postgresql|pg_cron|rls|service_role|anon_key|jwt|oauth|smtp|api\/|select\s+\*|insert\s+into|delete\s+from|drop\s+table|commit\s+[0-9a-f]{6,}|stack\s*trace|error\s*log|\.tsx?|\.sql|\.env|process\.env|localstorage|sessionstorage|admin_recovery|portal_updates|portal_visitor_locations|portal_access_logs|medical_claims|nominal_roll|password\s*hash)\b|<script|javascript:/i;

function isMissingPortalUpdatesTableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; message?: string };
  const code = String(e.code || '').trim();
  const msg = String(e.message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    (msg.includes('portal_updates') && msg.includes('does not exist')) ||
    msg.includes('could not find the table')
  );
}

function isDuplicateTitleError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; message?: string };
  return (
    String(e.code || '') === '23505' ||
    String(e.message || '').toLowerCase().includes('duplicate key')
  );
}

function cleanAnnouncementTitle(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function validatePublicAnnouncementTitle(raw: unknown): {
  ok: boolean;
  title: string;
  error?: string;
} {
  const title = cleanAnnouncementTitle(raw);
  if (title.length < 4 || title.length > 180) {
    return {
      ok: false,
      title,
      error: 'Announcement text must be between 4 and 180 characters.',
    };
  }
  if (CONFIDENTIAL_PUBLIC_TEXT_RE.test(title)) {
    return {
      ok: false,
      title,
      error:
        'Public announcements cannot reference internal database tables, API paths, source files, secrets, or technical logs.',
    };
  }
  return { ok: true, title };
}

function formatIstDateLabel(isoStr: string | null): string {
  if (!isoStr) return '';
  const ms = Date.parse(isoStr);
  if (!Number.isFinite(ms)) return '';
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    }).format(new Date(ms));
  } catch {
    return '';
  }
}

function isWithinNewWindow(publishedAt: string | null, nowMs = Date.now()): boolean {
  if (!publishedAt) return false;
  const pubMs = Date.parse(publishedAt);
  if (!Number.isFinite(pubMs) || pubMs > nowMs) return false;
  return nowMs - pubMs <= NEW_INDICATOR_MS;
}

function parseOptionalExpiryIso(raw: unknown): {
  ok: boolean;
  iso: string | null;
  error?: string;
} {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { ok: true, iso: null };
  }
  const parsedMs = Date.parse(String(raw).trim());
  if (!Number.isFinite(parsedMs)) {
    return { ok: false, iso: null, error: 'Invalid expiry date format.' };
  }
  return { ok: true, iso: new Date(parsedMs).toISOString() };
}

function parsePriority(raw: unknown, fallback = 10): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(999, Math.trunc(num)));
}

function parseCategory(raw: unknown): PortalUpdateCategory {
  const val = String(raw || '').trim() as PortalUpdateCategory;
  return VALID_CATEGORIES.has(val) ? val : 'Portal Feature';
}

interface SuggestedDraftCandidate {
  title: string;
  category: PortalUpdateCategory;
  priority: number;
  sourceRef: string;
  internalNotes: string;
}

function mapInternalSignalToPublicCandidate(
  signalText: string,
  sourceRef: string
): SuggestedDraftCandidate | null {
  const lower = signalText.toLowerCase();
  if (!lower.trim()) return null;

  if (/\b(claim|analytics|pie|chart|reconciliation|passed|pending)\b/.test(lower)) {
    return {
      title: 'Medical Claim Analytics Improved.',
      category: 'Portal Feature',
      priority: 30,
      sourceRef,
      internalNotes: 'Suggested from claim analytics improvement release signal.',
    };
  }
  if (/\b(claim status|verify|cisf|tracking|public)\b/.test(lower)) {
    return {
      title: 'Public Claim Tracking Enhanced.',
      category: 'Service',
      priority: 28,
      sourceRef,
      internalNotes: 'Suggested from public claim verification enhancement release signal.',
    };
  }
  if (/\b(security|auth|otp|recovery|rls|lockout|csrf|session)\b/.test(lower)) {
    return {
      title: 'Portal Security Enhanced.',
      category: 'Security',
      priority: 26,
      sourceRef,
      internalNotes: 'Suggested from security & authentication release signal.',
    };
  }
  if (/\b(writer|coy|forwarded)\b/.test(lower)) {
    return {
      title: 'Writer Services Enhanced.',
      category: 'Service',
      priority: 24,
      sourceRef,
      internalNotes: 'Suggested from writer workflow enhancement release signal.',
    };
  }
  if (/\b(admin|monitoring|nominal|upload|dashboard)\b/.test(lower)) {
    return {
      title: 'Administrative Dashboard Enhanced.',
      category: 'Portal Feature',
      priority: 22,
      sourceRef,
      internalNotes: 'Suggested from administrative workspace improvement release signal.',
    };
  }
  if (/\b(mobile|responsive|ui|ux|homepage|hero|ticker|layout|design)\b/.test(lower)) {
    return {
      title: 'Homepage Experience Enhanced.',
      category: 'UI Enhancement',
      priority: 20,
      sourceRef,
      internalNotes: 'Suggested from homepage UI and mobile responsiveness release signal.',
    };
  }
  if (/\b(perf|optim|speed|cache|fix|bug)\b/.test(lower)) {
    return {
      title: 'Portal Performance Optimised.',
      category: 'Performance',
      priority: 18,
      sourceRef,
      internalNotes: 'Suggested from performance and stability release signal.',
    };
  }
  return null;
}

function collectReleaseDraftCandidates(): {
  isProductionRelease: boolean;
  candidates: SuggestedDraftCandidate[];
  detectionSource: string;
} {
  const vercelEnv = String(process.env.VERCEL_ENV || '').trim().toLowerCase();
  const isProductionRelease = vercelEnv === 'production';
  const candidates: SuggestedDraftCandidate[] = [];
  const seenTitles = new Set<string>();

  const pushCandidate = (c: SuggestedDraftCandidate | null) => {
    if (!c) return;
    const key = c.title.toLowerCase();
    if (seenTitles.has(key)) return;
    seenTitles.add(key);
    candidates.push(c);
  };

  // 1. Vercel production deployment metadata (only treated as live release in Vercel production)
  const vercelCommitMsg = String(process.env.VERCEL_GIT_COMMIT_MESSAGE || '').trim();
  const vercelCommitSha = String(process.env.VERCEL_GIT_COMMIT_SHA || '').trim().slice(0, 12);
  const vercelDeploymentId = String(process.env.VERCEL_DEPLOYMENT_ID || '').trim().slice(0, 24);
  if (isProductionRelease && vercelCommitMsg) {
    const ref = `vercel:prod:${vercelCommitSha || vercelDeploymentId || 'release'}`;
    pushCandidate(mapInternalSignalToPublicCandidate(vercelCommitMsg, ref));
  }

  // 2. Local repository git history (if available), mapped strictly to generalized public categories
  const gitDirExists = fs.existsSync(path.join(process.cwd(), '.git'));
  let detectionSource = isProductionRelease
    ? 'Vercel Production Release Metadata'
    : 'Manual / Release Template Suggestions';

  if (gitDirExists) {
    try {
      const output = execFileSync('git', ['log', '-n', '8', '--pretty=format:%h|%s'], {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: 2000,
      });
      const lines = output
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      for (const line of lines) {
        const sepIdx = line.indexOf('|');
        if (sepIdx <= 0) continue;
        const hash = line.slice(0, sepIdx).trim();
        const subject = line.slice(sepIdx + 1).trim();
        pushCandidate(mapInternalSignalToPublicCandidate(subject, `release:${hash}`));
      }
      if (lines.length > 0 && !isProductionRelease) {
        detectionSource = 'Repository Release History (Drafts Only)';
      }
    } catch {
      // Ignore git errors cleanly
    }
  }

  // 3. Curated standard public release templates if no git/Vercel metadata signals exist in container
  if (candidates.length === 0) {
    pushCandidate({
      title: 'Homepage Experience Enhanced.',
      category: 'UI Enhancement',
      priority: 25,
      sourceRef: 'template:homepage-enhancement',
      internalNotes: 'Standard public-safe draft prepared for Admin review.',
    });
    pushCandidate({
      title: 'Medical Claim Analytics Improved.',
      category: 'Portal Feature',
      priority: 20,
      sourceRef: 'template:claim-analytics',
      internalNotes: 'Standard public-safe draft prepared for Admin review.',
    });
    pushCandidate({
      title: 'Public Claim Tracking Enhanced.',
      category: 'Service',
      priority: 15,
      sourceRef: 'template:public-tracking',
      internalNotes: 'Standard public-safe draft prepared for Admin review.',
    });
  }

  return {
    isProductionRelease,
    candidates: candidates.slice(0, 5),
    detectionSource,
  };
}

export function attachPortalUpdatesServer(app: Express, deps: PortalUpdatesDeps) {
  const {
    getSupabaseEnv,
    createAdminClient,
    requireSupabaseAuth,
    requireAdminRole,
    setNoStore,
    logAdminAudit,
  } = deps;

  // ---------- 1. PUBLIC READ-ONLY PUBLISHED ANNOUNCEMENTS (MAX 5) ----------
  app.get('/api/public/portal-updates', setNoStore, async (_req: Request, res: Response) => {
    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.json({ ok: true, updates: [] });
      return;
    }

    try {
      const nowIso = new Date().toISOString();
      const nowMs = Date.now();

      const { data, error } = await admin
        .from('portal_updates')
        .select('id, title, category, priority, published_at, expires_at')
        .eq('status', 'published')
        .not('published_at', 'is', null)
        .lte('published_at', nowIso)
        .or(`expires_at.is.null,expires_at.gt.${nowIso}`)
        .order('priority', { ascending: false })
        .order('published_at', { ascending: false })
        .limit(PUBLIC_FEED_LIMIT);

      if (error) {
        if (isMissingPortalUpdatesTableError(error)) {
          res.json({ ok: true, updates: [], migrationRequired: true });
          return;
        }
        throw error;
      }

      const updates = (data || [])
        .filter((row) => {
          const check = validatePublicAnnouncementTitle(row.title);
          if (!check.ok) return false;
          if (row.expires_at && Date.parse(row.expires_at) <= nowMs) return false;
          return true;
        })
        .slice(0, PUBLIC_FEED_LIMIT)
        .map((row) => ({
          id: String(row.id),
          title: cleanAnnouncementTitle(row.title),
          category: parseCategory(row.category),
          publishedAt: String(row.published_at),
          publishedDateLabel: formatIstDateLabel(row.published_at),
          isNew: isWithinNewWindow(row.published_at, nowMs),
        }));

      res.json({ ok: true, updates });
    } catch (err) {
      console.error('Public portal updates fetch error:', err);
      res.json({ ok: true, updates: [] });
    }
  });

  // ---------- 2. ADMIN-ONLY LIST ALL ANNOUNCEMENTS ----------
  app.get(
    '/api/admin/portal-updates',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (_req: PortalUpdatesAuthedRequest, res: Response) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Portal updates service is temporarily unavailable.' });
        return;
      }

      try {
        const { data, error } = await admin
          .from('portal_updates')
          .select('*')
          .order('priority', { ascending: false })
          .order('updated_at', { ascending: false })
          .limit(200);

        if (error) {
          if (isMissingPortalUpdatesTableError(error)) {
            res.json({
              ok: true,
              migrationRequired: true,
              updates: [],
              isProductionRelease: String(process.env.VERCEL_ENV || '').toLowerCase() === 'production',
            });
            return;
          }
          throw error;
        }

        const nowMs = Date.now();
        const updates = ((data || []) as RawPortalUpdateRow[]).map((row) => {
          const expired = Boolean(row.expires_at && Date.parse(row.expires_at) <= nowMs);
          return {
            id: row.id,
            title: row.title,
            category: parseCategory(row.category),
            status: row.status,
            priority: row.priority,
            isAutoDraft: Boolean(row.is_auto_draft),
            sourceRef: row.source_ref || '',
            internalNotes: row.internal_notes || '',
            publishedAt: row.published_at,
            publishedDateLabel: formatIstDateLabel(row.published_at),
            expiresAt: row.expires_at,
            isExpired: expired,
            isNew: row.status === 'published' && !expired && isWithinNewWindow(row.published_at, nowMs),
            createdBy: row.created_by || '',
            approvedBy: row.approved_by || '',
            createdAt: row.created_at,
            updatedAt: row.updated_at,
          };
        });

        res.json({
          ok: true,
          migrationRequired: false,
          updates,
          isProductionRelease: String(process.env.VERCEL_ENV || '').toLowerCase() === 'production',
        });
      } catch (err) {
        console.error('Admin portal updates fetch error:', err);
        res.status(500).json({ error: 'Failed to load portal updates.' });
      }
    }
  );

  // ---------- 3. ADMIN-ONLY SYNC / PREPARE SAFE RELEASE DRAFT SUGGESTIONS ----------
  app.post(
    '/api/admin/portal-updates/sync-release-drafts',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: PortalUpdatesAuthedRequest, res: Response) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Portal updates service is temporarily unavailable.' });
        return;
      }

      try {
        const actor = req.sbAuth?.profile?.username || 'admin';
        const { isProductionRelease, candidates, detectionSource } = collectReleaseDraftCandidates();

        const { data: existingRows, error: fetchErr } = await admin
          .from('portal_updates')
          .select('id, title, status, source_ref');

        if (fetchErr) {
          if (isMissingPortalUpdatesTableError(fetchErr)) {
            res.status(400).json({
              error: 'Please run the portal_updates SQL migration first.',
              migrationRequired: true,
            });
            return;
          }
          throw fetchErr;
        }

        const existingTitles = new Set(
          (existingRows || [])
            .filter((r) => r.status === 'draft' || r.status === 'published')
            .map((r) => cleanAnnouncementTitle(r.title).toLowerCase())
        );
        const existingRefs = new Set(
          (existingRows || [])
            .map((r) => String(r.source_ref || '').trim())
            .filter(Boolean)
        );

        let createdCount = 0;
        for (const c of candidates) {
          const check = validatePublicAnnouncementTitle(c.title);
          if (!check.ok) continue;
          const normTitle = check.title.toLowerCase();
          if (existingTitles.has(normTitle)) continue;
          if (c.sourceRef && existingRefs.has(c.sourceRef)) continue;

          const { error: insertErr } = await admin.from('portal_updates').insert({
            title: check.title,
            category: c.category,
            status: 'draft',
            priority: c.priority,
            is_auto_draft: true,
            source_ref: c.sourceRef,
            internal_notes: c.internalNotes,
            created_by: actor,
          });

          if (!insertErr) {
            createdCount += 1;
            existingTitles.add(normTitle);
            if (c.sourceRef) existingRefs.add(c.sourceRef);
          }
        }

        await logAdminAudit?.({
          actorUsername: actor,
          action: 'Sync Portal Update Drafts',
          details: `Prepared ${createdCount} draft suggestion(s) from ${detectionSource}`,
        });

        res.json({
          ok: true,
          createdCount,
          isProductionRelease,
          detectionSource,
        });
      } catch (err) {
        console.error('Sync portal update drafts error:', err);
        res.status(500).json({ error: 'Failed to prepare release draft suggestions.' });
      }
    }
  );

  // ---------- 4. ADMIN-ONLY CREATE ANNOUNCEMENT ----------
  app.post(
    '/api/admin/portal-updates',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: PortalUpdatesAuthedRequest, res: Response) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Portal updates service is temporarily unavailable.' });
        return;
      }

      const actor = req.sbAuth?.profile?.username || 'admin';
      const titleValidation = validatePublicAnnouncementTitle(req.body?.title);
      if (!titleValidation.ok) {
        res.status(400).json({ error: titleValidation.error });
        return;
      }

      const category = parseCategory(req.body?.category);
      const priority = parsePriority(req.body?.priority, 10);
      const requestedStatus = String(req.body?.status || 'draft').trim() as PortalUpdateStatus;
      const status: PortalUpdateStatus = VALID_STATUSES.has(requestedStatus)
        ? requestedStatus
        : 'draft';

      const expiryCheck = parseOptionalExpiryIso(req.body?.expiresAt);
      if (!expiryCheck.ok) {
        res.status(400).json({ error: expiryCheck.error });
        return;
      }

      const internalNotes = String(req.body?.internalNotes || '').trim().slice(0, 500);

      try {
        if (status === 'draft' || status === 'published') {
          const { data: dupRows } = await admin
            .from('portal_updates')
            .select('id, title, status')
            .in('status', ['draft', 'published']);

          const duplicate = (dupRows || []).find(
            (r) => cleanAnnouncementTitle(r.title).toLowerCase() === titleValidation.title.toLowerCase()
          );
          if (duplicate) {
            res.status(409).json({
              error: 'An active or draft announcement with this exact text already exists.',
            });
            return;
          }
        }

        const nowIso = new Date().toISOString();
        const { data, error } = await admin
          .from('portal_updates')
          .insert({
            title: titleValidation.title,
            category,
            status,
            priority,
            is_auto_draft: false,
            internal_notes: internalNotes,
            published_at: status === 'published' ? nowIso : null,
            expires_at: expiryCheck.iso,
            created_by: actor,
            approved_by: status === 'published' ? actor : '',
          })
          .select('*')
          .single();

        if (error) {
          if (isMissingPortalUpdatesTableError(error)) {
            res.status(400).json({
              error: 'Please run the portal_updates SQL migration first.',
              migrationRequired: true,
            });
            return;
          }
          if (isDuplicateTitleError(error)) {
            res.status(409).json({
              error: 'An active or draft announcement with this exact text already exists.',
            });
            return;
          }
          throw error;
        }

        await logAdminAudit?.({
          actorUsername: actor,
          action: status === 'published' ? 'Publish Portal Update' : 'Create Portal Update Draft',
          details: `"${titleValidation.title}" (${category}, priority ${priority})`,
        });

        res.status(201).json({ ok: true, update: data });
      } catch (err) {
        console.error('Create portal update error:', err);
        res.status(500).json({ error: 'Failed to save portal update.' });
      }
    }
  );

  // ---------- 5. ADMIN-ONLY UPDATE / APPROVE / HIDE ANNOUNCEMENT ----------
  app.put(
    '/api/admin/portal-updates/:id',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: PortalUpdatesAuthedRequest, res: Response) => {
      const id = String(req.params.id || '').trim();
      if (!UUID_RE.test(id)) {
        res.status(400).json({ error: 'Invalid announcement ID.' });
        return;
      }

      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Portal updates service is temporarily unavailable.' });
        return;
      }

      const actor = req.sbAuth?.profile?.username || 'admin';

      try {
        const { data: existing, error: findErr } = await admin
          .from('portal_updates')
          .select('*')
          .eq('id', id)
          .single();

        if (findErr || !existing) {
          res.status(404).json({ error: 'Announcement not found.' });
          return;
        }

        const curr = existing as RawPortalUpdateRow;
        let nextTitle = curr.title;
        if (req.body?.title !== undefined) {
          const check = validatePublicAnnouncementTitle(req.body.title);
          if (!check.ok) {
            res.status(400).json({ error: check.error });
            return;
          }
          nextTitle = check.title;
        }

        const nextCategory =
          req.body?.category !== undefined ? parseCategory(req.body.category) : curr.category;
        const nextPriority =
          req.body?.priority !== undefined ? parsePriority(req.body.priority, curr.priority) : curr.priority;
        const nextInternalNotes =
          req.body?.internalNotes !== undefined
            ? String(req.body.internalNotes || '').trim().slice(0, 500)
            : curr.internal_notes;

        let nextStatus = curr.status;
        if (req.body?.status !== undefined) {
          const reqStatus = String(req.body.status).trim() as PortalUpdateStatus;
          if (!VALID_STATUSES.has(reqStatus)) {
            res.status(400).json({ error: 'Invalid announcement status.' });
            return;
          }
          nextStatus = reqStatus;
        }

        let nextExpiresAt = curr.expires_at;
        if (req.body?.expiresAt !== undefined) {
          const exp = parseOptionalExpiryIso(req.body.expiresAt);
          if (!exp.ok) {
            res.status(400).json({ error: exp.error });
            return;
          }
          nextExpiresAt = exp.iso;
        }

        if (nextStatus === 'draft' || nextStatus === 'published') {
          const { data: dupRows } = await admin
            .from('portal_updates')
            .select('id, title')
            .in('status', ['draft', 'published'])
            .neq('id', id);

          const dup = (dupRows || []).find(
            (r) => cleanAnnouncementTitle(r.title).toLowerCase() === nextTitle.toLowerCase()
          );
          if (dup) {
            res.status(409).json({
              error: 'Another active or draft announcement already uses this exact text.',
            });
            return;
          }
        }

        const nowIso = new Date().toISOString();
        const nextPublishedAt =
          nextStatus === 'published'
            ? curr.published_at || nowIso
            : curr.published_at;
        const nextApprovedBy =
          nextStatus === 'published' ? curr.approved_by || actor : curr.approved_by;

        const { data: updated, error: updErr } = await admin
          .from('portal_updates')
          .update({
            title: nextTitle,
            category: nextCategory,
            status: nextStatus,
            priority: nextPriority,
            internal_notes: nextInternalNotes,
            expires_at: nextExpiresAt,
            published_at: nextPublishedAt,
            approved_by: nextApprovedBy,
            updated_at: nowIso,
          })
          .eq('id', id)
          .select('*')
          .single();

        if (updErr) {
          if (isDuplicateTitleError(updErr)) {
            res.status(409).json({
              error: 'Another active or draft announcement already uses this exact text.',
            });
            return;
          }
          throw updErr;
        }

        await logAdminAudit?.({
          actorUsername: actor,
          action:
            nextStatus === 'published' && curr.status !== 'published'
              ? 'Approve & Publish Portal Update'
              : nextStatus === 'hidden' && curr.status === 'published'
                ? 'Hide Portal Update'
                : 'Update Portal Announcement',
          details: `"${nextTitle}" [${nextStatus}]`,
        });

        res.json({ ok: true, update: updated });
      } catch (err) {
        console.error('Update portal update error:', err);
        res.status(500).json({ error: 'Failed to update portal announcement.' });
      }
    }
  );

  // ---------- 6. ADMIN-ONLY DELETE ANNOUNCEMENT ----------
  app.delete(
    '/api/admin/portal-updates/:id',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: PortalUpdatesAuthedRequest, res: Response) => {
      const id = String(req.params.id || '').trim();
      if (!UUID_RE.test(id)) {
        res.status(400).json({ error: 'Invalid announcement ID.' });
        return;
      }

      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Portal updates service is temporarily unavailable.' });
        return;
      }

      const actor = req.sbAuth?.profile?.username || 'admin';

      try {
        const { data: existing } = await admin
          .from('portal_updates')
          .select('id, title')
          .eq('id', id)
          .maybeSingle();

        if (!existing) {
          res.status(404).json({ error: 'Announcement not found.' });
          return;
        }

        const { error: delErr } = await admin.from('portal_updates').delete().eq('id', id);
        if (delErr) throw delErr;

        await logAdminAudit?.({
          actorUsername: actor,
          action: 'Delete Portal Update',
          details: `Deleted announcement "${existing.title}"`,
        });

        res.json({ ok: true });
      } catch (err) {
        console.error('Delete portal update error:', err);
        res.status(500).json({ error: 'Failed to delete portal announcement.' });
      }
    }
  );
}
