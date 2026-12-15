import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  Check,
  CheckCircle2,
  Copy,
  Edit3,
  Eye,
  EyeOff,
  Megaphone,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type {
  AdminPortalUpdateItem,
  PortalUpdateCategory,
  PortalUpdateStatus,
  PublicPortalUpdateItem,
  ToastType,
} from '../types/cghs';
import { extractSafeApiError, safeParseJsonResponse } from '../utils/safeJson';
import {
  LatestPortalUpdatesTicker,
  notifyPortalUpdatesChanged,
} from './LatestPortalUpdatesTicker';

const PORTAL_UPDATES_SETUP_SQL = `-- Run once in Supabase SQL Editor (creates public.portal_updates + strict RLS)
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS public.portal_updates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 4 AND 180),
  category TEXT NOT NULL DEFAULT 'Portal Feature' CHECK (
    category IN ('Portal Feature', 'Security', 'Performance', 'Service', 'UI Enhancement')
  ),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'hidden')),
  priority INTEGER NOT NULL DEFAULT 10 CHECK (priority >= 0 AND priority <= 999),
  is_auto_draft BOOLEAN NOT NULL DEFAULT FALSE,
  source_ref TEXT NOT NULL DEFAULT '',
  internal_notes TEXT NOT NULL DEFAULT '',
  published_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  created_by TEXT NOT NULL DEFAULT '',
  approved_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_portal_updates_public_feed
  ON public.portal_updates (status, priority DESC, published_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_portal_updates_unique_active_title
  ON public.portal_updates (LOWER(BTRIM(title)))
  WHERE status IN ('draft', 'published');

ALTER TABLE public.portal_updates ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS portal_updates_public_read ON public.portal_updates;
CREATE POLICY portal_updates_public_read ON public.portal_updates
  FOR SELECT TO anon, authenticated
  USING (
    status = 'published'
    AND published_at IS NOT NULL
    AND published_at <= NOW()
    AND (expires_at IS NULL OR expires_at > NOW())
  );

DROP POLICY IF EXISTS portal_updates_admin_all ON public.portal_updates;
CREATE POLICY portal_updates_admin_all ON public.portal_updates
  FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

REVOKE ALL ON public.portal_updates FROM PUBLIC, anon, authenticated;
GRANT SELECT (id, title, category, priority, published_at, expires_at)
  ON public.portal_updates TO anon, authenticated;
GRANT ALL ON public.portal_updates TO service_role;
SELECT pg_notify('pgrst', 'reload schema');`;

const CATEGORIES: PortalUpdateCategory[] = [
  'Portal Feature',
  'Service',
  'UI Enhancement',
  'Performance',
  'Security',
];

const QUICK_SAFE_TEMPLATES: Array<{ title: string; category: PortalUpdateCategory }> = [
  { title: 'Medical Claim Analytics Improved.', category: 'Portal Feature' },
  { title: 'Public Claim Tracking Enhanced.', category: 'Service' },
  { title: 'Homepage Experience Enhanced.', category: 'UI Enhancement' },
  { title: 'Portal Security Enhanced.', category: 'Security' },
  { title: 'Portal Performance Optimised.', category: 'Performance' },
  { title: 'Writer Services Enhanced.', category: 'Service' },
  { title: 'User Services Improved.', category: 'Service' },
];

function toDatetimeLocalValue(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface PortalUpdatesAdminPageProps {
  supabaseEnabled: boolean;
  sbFetch: (url: string, init?: RequestInit) => Promise<Response>;
  onToast: (msg: string, type?: ToastType) => void;
}

export function PortalUpdatesAdminPage({
  supabaseEnabled,
  sbFetch,
  onToast,
}: PortalUpdatesAdminPageProps) {
  const [updates, setUpdates] = useState<AdminPortalUpdateItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [syncingDrafts, setSyncingDrafts] = useState(false);
  const [migrationRequired, setMigrationRequired] = useState(false);
  const [isProductionRelease, setIsProductionRelease] = useState(false);
  const [showSql, setShowSql] = useState(false);
  const [sqlCopied, setSqlCopied] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [filterTab, setFilterTab] = useState<'all' | 'published' | 'draft' | 'hidden'>('all');

  // Form state (create or edit)
  const [editingId, setEditingId] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState<PortalUpdateCategory>('Portal Feature');
  const [priority, setPriority] = useState<number>(20);
  const [expiresAtInput, setExpiresAtInput] = useState('');
  const [internalNotes, setInternalNotes] = useState('');

  const loadUpdates = useCallback(async () => {
    if (!supabaseEnabled) {
      setErrorMsg('Supabase backend is required for Portal Updates management.');
      setLoading(false);
      return;
    }
    setLoading(true);
    setErrorMsg(null);
    try {
      const resp = await sbFetch('/api/admin/portal-updates', { cache: 'no-store' });
      const { data, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        migrationRequired?: boolean;
        isProductionRelease?: boolean;
        updates?: AdminPortalUpdateItem[];
        error?: string;
      }>(resp);

      if (!resp.ok || !isJson || !data?.ok) {
        setErrorMsg(extractSafeApiError(resp, data, rawText, 'Failed to load portal updates.'));
        return;
      }

      setMigrationRequired(Boolean(data.migrationRequired));
      setIsProductionRelease(Boolean(data.isProductionRelease));
      setUpdates(Array.isArray(data.updates) ? data.updates : []);
    } catch {
      setErrorMsg('Unable to reach the Portal Updates API.');
    } finally {
      setLoading(false);
    }
  }, [sbFetch, supabaseEnabled]);

  useEffect(() => {
    void loadUpdates();
  }, [loadUpdates]);

  const resetForm = () => {
    setEditingId(null);
    setTitle('');
    setCategory('Portal Feature');
    setPriority(20);
    setExpiresAtInput('');
    setInternalNotes('');
  };

  const handleSave = async (targetStatus: PortalUpdateStatus) => {
    const cleanTitle = title.trim();
    if (cleanTitle.length < 4) {
      onToast('Please enter an announcement message (minimum 4 characters).', 'warning');
      return;
    }

    setSaving(true);
    try {
      const payload = {
        title: cleanTitle,
        category,
        priority: Number.isFinite(priority) ? priority : 10,
        expiresAt: expiresAtInput ? new Date(expiresAtInput).toISOString() : null,
        internalNotes: internalNotes.trim(),
        status: targetStatus,
      };

      const url = editingId
        ? `/api/admin/portal-updates/${encodeURIComponent(editingId)}`
        : '/api/admin/portal-updates';
      const method = editingId ? 'PUT' : 'POST';

      const resp = await sbFetch(url, {
        method,
        body: JSON.stringify(payload),
      });
      const { data, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        error?: string;
      }>(resp);

      if (!resp.ok || !isJson || !data?.ok) {
        onToast(
          extractSafeApiError(resp, data, rawText, 'Failed to save announcement.'),
          'error'
        );
        return;
      }

      onToast(
        targetStatus === 'published'
          ? 'Announcement approved and published to the homepage ticker.'
          : editingId
            ? 'Announcement updated.'
            : 'Announcement saved as draft for review.',
        'success'
      );
      resetForm();
      notifyPortalUpdatesChanged();
      await loadUpdates();
    } catch {
      onToast('Network error while saving announcement.', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleChangeStatus = async (item: AdminPortalUpdateItem, status: PortalUpdateStatus) => {
    try {
      const resp = await sbFetch(`/api/admin/portal-updates/${encodeURIComponent(item.id)}`, {
        method: 'PUT',
        body: JSON.stringify({ status }),
      });
      const { data, rawText, isJson } = await safeParseJsonResponse<{ ok?: boolean; error?: string }>(
        resp
      );
      if (!resp.ok || !isJson || !data?.ok) {
        onToast(extractSafeApiError(resp, data, rawText, 'Failed to update status.'), 'error');
        return;
      }
      onToast(
        status === 'published'
          ? 'Announcement published.'
          : status === 'hidden'
            ? 'Announcement hidden from homepage.'
            : 'Announcement moved to drafts.',
        'success'
      );
      notifyPortalUpdatesChanged();
      await loadUpdates();
    } catch {
      onToast('Unable to update announcement status.', 'error');
    }
  };

  const handleDelete = async (item: AdminPortalUpdateItem) => {
    try {
      const resp = await sbFetch(`/api/admin/portal-updates/${encodeURIComponent(item.id)}`, {
        method: 'DELETE',
      });
      const { data, rawText, isJson } = await safeParseJsonResponse<{ ok?: boolean; error?: string }>(
        resp
      );
      if (!resp.ok || !isJson || !data?.ok) {
        onToast(extractSafeApiError(resp, data, rawText, 'Failed to delete announcement.'), 'error');
        return;
      }
      if (editingId === item.id) resetForm();
      onToast('Announcement permanently deleted.', 'info');
      notifyPortalUpdatesChanged();
      await loadUpdates();
    } catch {
      onToast('Unable to delete announcement.', 'error');
    }
  };

  const handleSyncReleaseDrafts = async () => {
    setSyncingDrafts(true);
    try {
      const resp = await sbFetch('/api/admin/portal-updates/sync-release-drafts', {
        method: 'POST',
        body: '{}',
      });
      const { data, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        createdCount?: number;
        detectionSource?: string;
        error?: string;
      }>(resp);

      if (!resp.ok || !isJson || !data?.ok) {
        onToast(
          extractSafeApiError(resp, data, rawText, 'Unable to prepare release drafts.'),
          'error'
        );
        return;
      }

      onToast(
        data.createdCount && data.createdCount > 0
          ? `Prepared ${data.createdCount} safe draft suggestion(s) (${data.detectionSource || 'release metadata'}). Review before publishing.`
          : 'All suggested release drafts are already present.',
        'success'
      );
      await loadUpdates();
    } catch {
      onToast('Failed to prepare release draft suggestions.', 'error');
    } finally {
      setSyncingDrafts(false);
    }
  };

  const filteredUpdates = useMemo(() => {
    return updates.filter((u) => {
      if (filterTab === 'published') return u.status === 'published' && !u.isExpired;
      if (filterTab === 'draft') return u.status === 'draft';
      if (filterTab === 'hidden') return u.status === 'hidden' || u.isExpired;
      return true;
    });
  }, [updates, filterTab]);

  // Live preview of the exact top 5 announcements that public homepage visitors see
  const previewFeed: PublicPortalUpdateItem[] = useMemo(() => {
    return updates
      .filter((u) => u.status === 'published' && !u.isExpired && u.publishedAt)
      .sort((a, b) => {
        if (b.priority !== a.priority) return b.priority - a.priority;
        return Date.parse(b.publishedAt || '') - Date.parse(a.publishedAt || '');
      })
      .slice(0, 5)
      .map((u) => ({
        id: u.id,
        title: u.title,
        category: u.category,
        publishedAt: u.publishedAt || '',
        publishedDateLabel: u.publishedDateLabel || 'Today',
        isNew: u.isNew,
      }));
  }, [updates]);

  const draftPreviewItem: PublicPortalUpdateItem[] = useMemo(() => {
    if (title.trim().length >= 4) {
      return [
        {
          id: 'draft-preview',
          title: title.trim(),
          category,
          publishedAt: new Date().toISOString(),
          publishedDateLabel: 'Preview',
          isNew: true,
        },
        ...previewFeed,
      ].slice(0, 5);
    }
    return previewFeed;
  }, [title, category, previewFeed]);

  return (
    <div className="space-y-5 max-w-6xl">
      {/* Header Banner */}
      <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-xs flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-start gap-3.5">
          <div className="w-11 h-11 rounded-xl bg-[#082653] text-[#FFD21F] flex items-center justify-center shrink-0">
            <Megaphone className="w-5 h-5" />
          </div>
          <div>
            <h2 className="font-display text-lg font-extrabold text-slate-900">
              Portal Updates &amp; Release Announcements
            </h2>
            <p className="text-xs sm:text-sm text-slate-600 mt-0.5">
              Publish brief, public-safe feature announcements to the homepage floating ticker (max 5 active items; NEW badge shown for 7 days).
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void handleSyncReleaseDrafts()}
            disabled={syncingDrafts || migrationRequired}
            className="px-3.5 py-2 rounded-lg bg-amber-50 hover:bg-amber-100 border border-amber-300 text-amber-900 text-xs font-bold inline-flex items-center gap-1.5 disabled:opacity-60"
          >
            <Sparkles className={`w-3.5 h-3.5 ${syncingDrafts ? 'animate-spin' : ''}`} />
            <span>{syncingDrafts ? 'Scanning Releases...' : 'Suggest Release Drafts'}</span>
          </button>

          <button
            type="button"
            onClick={() => void loadUpdates()}
            disabled={loading}
            className="px-3 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold inline-flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Migration Notice */}
      {migrationRequired && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 space-y-3">
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div className="flex items-start gap-2.5 text-sm text-amber-950">
              <AlertTriangle className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
              <div>
                <div className="font-bold">Database Table Setup Required (`public.portal_updates`)</div>
                <p className="text-xs text-amber-900 mt-0.5">
                  Run the SQL migration in Supabase SQL Editor to enable persistent public announcements and Admin draft review.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(PORTAL_UPDATES_SETUP_SQL);
                  setSqlCopied(true);
                  setTimeout(() => setSqlCopied(false), 2000);
                }}
                className="px-3 py-1.5 rounded-lg bg-[#082653] text-white text-xs font-bold inline-flex items-center gap-1.5"
              >
                {sqlCopied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{sqlCopied ? 'Copied SQL' : 'Copy Setup SQL'}</span>
              </button>
              <button
                type="button"
                onClick={() => setShowSql((prev) => !prev)}
                className="px-3 py-1.5 rounded-lg bg-white border border-amber-300 text-amber-950 text-xs font-semibold"
              >
                {showSql ? 'Hide SQL' : 'View SQL'}
              </button>
            </div>
          </div>
          {showSql && (
            <pre className="p-3 rounded-lg bg-slate-900 text-slate-100 text-[11px] overflow-x-auto max-h-60">
              {PORTAL_UPDATES_SETUP_SQL}
            </pre>
          )}
        </div>
      )}

      {errorMsg && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          {errorMsg}
        </div>
      )}

      {/* Live Floating Ticker Preview */}
      <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-xs space-y-2.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <Eye className="w-4 h-4 text-[#0759C7]" />
            <span className="text-xs font-extrabold uppercase tracking-wider text-[#082653]">
              Live Homepage Ticker Preview
            </span>
          </div>
          <span className="text-[11px] text-slate-500">
            {draftPreviewItem.length > 0
              ? `Showing ${draftPreviewItem.length} item(s) — hidden automatically on homepage if 0 published`
              : 'Currently hidden on public homepage (no published unexpired announcements)'}
          </span>
        </div>
        {draftPreviewItem.length > 0 ? (
          <LatestPortalUpdatesTicker previewUpdates={draftPreviewItem} />
        ) : (
          <div className="rounded-lg border border-dashed border-slate-300 bg-slate-50 px-4 py-3 text-xs text-slate-500 text-center">
            Ticker preview will appear here once you type a draft above or publish an announcement.
          </div>
        )}
      </div>

      {/* Main Split: Composer (Left) + Managed List (Right) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Composer Card */}
        <div className="lg:col-span-5 bg-white rounded-xl border border-slate-200 p-5 shadow-xs space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-display text-base font-extrabold text-[#082653]">
              {editingId ? 'Edit Announcement' : 'Create Announcement'}
            </h3>
            {editingId && (
              <button
                type="button"
                onClick={resetForm}
                className="text-xs font-semibold text-slate-500 hover:text-slate-900"
              >
                Cancel Edit
              </button>
            )}
          </div>

          <div className="rounded-lg bg-blue-50/80 border border-blue-200 px-3 py-2 text-[11px] text-blue-950 flex items-start gap-2">
            <ShieldAlert className="w-4 h-4 text-[#0759C7] shrink-0 mt-0.5" />
            <span>
              Keep public text concise and general (e.g. <em>&ldquo;Medical Claim Analytics Improved.&rdquo;</em>). Never include internal workflows, database names, or technical logs.
            </span>
          </div>

          <div>
            <label htmlFor="pu-title" className="block text-xs font-bold text-slate-700 mb-1">
              Public Announcement Text *
            </label>
            <textarea
              id="pu-title"
              rows={2}
              maxLength={180}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g., Medical Claim Analytics Improved."
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-[#0759C7] focus:border-[#0759C7] outline-none"
            />
            <div className="mt-1 flex items-center justify-between text-[11px] text-slate-500">
              <span>Displayed publicly when published</span>
              <span className="tabular-nums">{title.length}/180</span>
            </div>
          </div>

          {/* Quick Public-Safe Presets */}
          <div>
            <div className="text-[11px] font-bold text-slate-600 mb-1.5">Quick Safe Templates:</div>
            <div className="flex flex-wrap gap-1.5">
              {QUICK_SAFE_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.title}
                  type="button"
                  onClick={() => {
                    setTitle(tpl.title);
                    setCategory(tpl.category);
                  }}
                  className="px-2 py-1 rounded-md border border-slate-200 bg-slate-50 hover:bg-blue-50 hover:border-blue-200 text-[11px] font-medium text-slate-700"
                >
                  {tpl.title}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="pu-category" className="block text-xs font-bold text-slate-700 mb-1">
                Category
              </label>
              <select
                id="pu-category"
                value={category}
                onChange={(e) => setCategory(e.target.value as PortalUpdateCategory)}
                className="w-full px-2.5 py-2 text-xs sm:text-sm border border-slate-300 rounded-lg bg-white"
              >
                {CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="pu-priority" className="block text-xs font-bold text-slate-700 mb-1">
                Display Priority (0–999)
              </label>
              <input
                id="pu-priority"
                type="number"
                min={0}
                max={999}
                value={priority}
                onChange={(e) => setPriority(Number(e.target.value))}
                className="w-full px-3 py-2 text-xs sm:text-sm border border-slate-300 rounded-lg tabular-nums"
              />
            </div>
          </div>

          <div>
            <label htmlFor="pu-expiry" className="block text-xs font-bold text-slate-700 mb-1">
              Optional Auto-Expiry (IST / Local)
            </label>
            <input
              id="pu-expiry"
              type="datetime-local"
              value={expiresAtInput}
              onChange={(e) => setExpiresAtInput(e.target.value)}
              className="w-full px-3 py-2 text-xs sm:text-sm border border-slate-300 rounded-lg tabular-nums"
            />
          </div>

          <div>
            <label htmlFor="pu-notes" className="block text-xs font-bold text-slate-700 mb-1">
              Internal Admin Notes (Never Shown Publicly)
            </label>
            <input
              id="pu-notes"
              type="text"
              maxLength={300}
              value={internalNotes}
              onChange={(e) => setInternalNotes(e.target.value)}
              placeholder="Optional release note for internal Admin audit only"
              className="w-full px-3 py-2 text-xs sm:text-sm border border-slate-300 rounded-lg"
            />
          </div>

          <div className="flex flex-col sm:flex-row gap-2.5 pt-1">
            <button
              type="button"
              disabled={saving || migrationRequired}
              onClick={() => void handleSave('draft')}
              className="flex-1 py-2.5 px-3 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-bold inline-flex items-center justify-center gap-1.5 disabled:opacity-60"
            >
              <Plus className="w-4 h-4" />
              <span>{editingId ? 'Save as Draft' : 'Save Draft'}</span>
            </button>

            <button
              type="button"
              disabled={saving || migrationRequired}
              onClick={() => void handleSave('published')}
              className="flex-1 py-2.5 px-3 rounded-lg bg-[#0759C7] hover:bg-[#0546A0] text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 disabled:opacity-60"
            >
              <CheckCircle2 className="w-4 h-4" />
              <span>Approve &amp; Publish</span>
            </button>
          </div>
        </div>

        {/* Announcements List */}
        <div className="lg:col-span-7 bg-white rounded-xl border border-slate-200 p-5 shadow-xs space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-2 flex-wrap">
              {(
                [
                  { id: 'all', label: `All (${updates.length})` },
                  {
                    id: 'published',
                    label: `Published (${updates.filter((u) => u.status === 'published' && !u.isExpired).length})`,
                  },
                  {
                    id: 'draft',
                    label: `Drafts (${updates.filter((u) => u.status === 'draft').length})`,
                  },
                  {
                    id: 'hidden',
                    label: `Hidden / Expired (${updates.filter((u) => u.status === 'hidden' || u.isExpired).length})`,
                  },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setFilterTab(tab.id)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors ${
                    filterTab === tab.id
                      ? 'bg-[#082653] text-white'
                      : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <span className="text-[11px] font-medium text-slate-500">
              {isProductionRelease ? 'Production Environment' : 'Preview / Staging Mode (Drafts Manual)'}
            </span>
          </div>

          {loading ? (
            <div className="py-10 text-center text-sm text-slate-500">Loading announcements...</div>
          ) : filteredUpdates.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50 p-8 text-center space-y-2">
              <Megaphone className="w-8 h-8 text-slate-400 mx-auto" />
              <div className="text-sm font-bold text-slate-700">No announcements in this view</div>
              <p className="text-xs text-slate-500">
                Create a new announcement or click &ldquo;Suggest Release Drafts&rdquo; to prepare drafts for review.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {filteredUpdates.map((item) => (
                <div
                  key={item.id}
                  className="rounded-xl border border-slate-200 p-3.5 hover:border-slate-300 transition-colors space-y-2.5"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-extrabold uppercase ${
                            item.isExpired
                              ? 'bg-red-100 text-red-800'
                              : item.status === 'published'
                                ? 'bg-emerald-100 text-emerald-800'
                                : item.status === 'draft'
                                  ? 'bg-amber-100 text-amber-900'
                                  : 'bg-slate-200 text-slate-700'
                          }`}
                        >
                          {item.isExpired ? 'Expired' : item.status}
                        </span>
                        {item.isNew && (
                          <span className="px-1.5 py-0.5 rounded bg-[#FFD21F] text-[#082653] text-[10px] font-extrabold">
                            NEW (7d)
                          </span>
                        )}
                        {item.isAutoDraft && (
                          <span className="px-1.5 py-0.5 rounded bg-blue-100 text-[#0759C7] text-[10px] font-bold">
                            Release Draft
                          </span>
                        )}
                        <span className="text-[11px] font-semibold text-slate-500">
                          {item.category} • Priority: <strong className="tabular-nums">{item.priority}</strong>
                        </span>
                      </div>

                      <div className="text-sm font-bold text-[#082653]">{item.title}</div>

                      {item.internalNotes && (
                        <div className="text-[11px] text-slate-500">
                          Internal Note: {item.internalNotes}
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-500 tabular-nums">
                        {item.publishedDateLabel && (
                          <span>Published: {item.publishedDateLabel}</span>
                        )}
                        {item.expiresAt && (
                          <span className="inline-flex items-center gap-1">
                            <CalendarClock className="w-3 h-3" />
                            Expires: {new Date(item.expiresAt).toLocaleString('en-IN')}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {item.status !== 'published' || item.isExpired ? (
                        <button
                          type="button"
                          title="Approve and publish"
                          onClick={() => void handleChangeStatus(item, 'published')}
                          className="p-1.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200"
                        >
                          <Check className="w-4 h-4" />
                        </button>
                      ) : (
                        <button
                          type="button"
                          title="Hide from homepage"
                          onClick={() => void handleChangeStatus(item, 'hidden')}
                          className="p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200"
                        >
                          <EyeOff className="w-4 h-4" />
                        </button>
                      )}

                      <button
                        type="button"
                        title="Edit announcement"
                        onClick={() => {
                          setEditingId(item.id);
                          setTitle(item.title);
                          setCategory(item.category);
                          setPriority(item.priority);
                          setExpiresAtInput(toDatetimeLocalValue(item.expiresAt));
                          setInternalNotes(item.internalNotes || '');
                        }}
                        className="p-1.5 rounded-lg bg-blue-50 hover:bg-blue-100 text-[#0759C7] border border-blue-200"
                      >
                        <Edit3 className="w-4 h-4" />
                      </button>

                      <button
                        type="button"
                        title="Delete announcement"
                        onClick={() => void handleDelete(item)}
                        className="p-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-700 border border-red-200"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
