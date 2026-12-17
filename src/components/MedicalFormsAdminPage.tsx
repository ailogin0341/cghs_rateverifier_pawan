import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Edit3,
  Eye,
  EyeOff,
  FileDown,
  FileText,
  Globe,
  Lock,
  Plus,
  RefreshCw,
  Replace,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { AdminMedicalClaimFormItem, ToastType } from '../types/cghs';
import { extractSafeApiError, safeParseJsonResponse } from '../utils/safeJson';
import { notifyPortalUpdatesChanged } from './LatestPortalUpdatesTicker';

export const MEDICAL_FORMS_EVENT_NAME = 'cisf:medical-forms-changed';
export const MEDICAL_FORMS_CHANNEL_NAME = 'cisf-medical-forms';

export function notifyMedicalFormsChanged(): void {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new Event(MEDICAL_FORMS_EVENT_NAME));
  } catch {
    // ignore DOM event errors
  }
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const ch = new BroadcastChannel(MEDICAL_FORMS_CHANNEL_NAME);
      ch.postMessage({ updatedAt: Date.now() });
      ch.close();
    } catch {
      // ignore BroadcastChannel errors
    }
  }
}

const MAX_PDF_BYTES = 10 * 1024 * 1024; // 10 MB
const DIRECT_JSON_UPLOAD_MAX_BYTES = 2.5 * 1024 * 1024; // Above 2.5 MB uses signed upload URL for serverless compatibility

const MEDICAL_FORMS_SETUP_SQL = `-- Run once in Supabase SQL Editor (creates public.medical_claim_forms + private 10MB PDF bucket + strict RLS)
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS public.medical_claim_forms (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 2 AND 140),
  description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
  file_name TEXT NOT NULL CHECK (char_length(btrim(file_name)) BETWEEN 5 AND 180),
  storage_path TEXT NOT NULL UNIQUE,
  file_size_bytes INTEGER NOT NULL CHECK (file_size_bytes > 0 AND file_size_bytes <= 10485760),
  mime_type TEXT NOT NULL DEFAULT 'application/pdf' CHECK (mime_type = 'application/pdf'),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  download_count INTEGER NOT NULL DEFAULT 0 CHECK (download_count >= 0),
  display_order INTEGER NOT NULL DEFAULT 10 CHECK (display_order >= 0 AND display_order <= 9999),
  published_at TIMESTAMPTZ,
  created_by TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_medical_claim_forms_public
  ON public.medical_claim_forms (status, display_order ASC, published_at DESC, updated_at DESC);

ALTER TABLE public.medical_claim_forms ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS medical_claim_forms_public_read ON public.medical_claim_forms;
CREATE POLICY medical_claim_forms_public_read ON public.medical_claim_forms
  FOR SELECT TO anon, authenticated
  USING (status = 'published');

DROP POLICY IF EXISTS medical_claim_forms_admin_all ON public.medical_claim_forms;
CREATE POLICY medical_claim_forms_admin_all ON public.medical_claim_forms
  FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

REVOKE ALL ON public.medical_claim_forms FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  id, title, description, file_name, file_size_bytes,
  version, download_count, display_order, published_at, updated_at
) ON public.medical_claim_forms TO anon, authenticated;
GRANT ALL ON public.medical_claim_forms TO service_role;

CREATE OR REPLACE FUNCTION public.increment_medical_form_download(p_form_id UUID)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_next INTEGER;
BEGIN
  UPDATE public.medical_claim_forms
     SET download_count = download_count + 1
   WHERE id = p_form_id
     AND status = 'published'
  RETURNING download_count INTO v_next;
  RETURN COALESCE(v_next, 0);
END;
$$;

REVOKE ALL ON FUNCTION public.increment_medical_form_download(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_medical_form_download(UUID) TO service_role;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('medical-claim-forms', 'medical-claim-forms', FALSE, 10485760, ARRAY['application/pdf'])
ON CONFLICT (id) DO UPDATE SET
  public = FALSE,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

DROP POLICY IF EXISTS medical_claim_forms_storage_public_read ON storage.objects;
CREATE POLICY medical_claim_forms_storage_public_read ON storage.objects
  FOR SELECT TO anon, authenticated
  USING (
    bucket_id = 'medical-claim-forms'
    AND EXISTS (
      SELECT 1 FROM public.medical_claim_forms f
       WHERE f.status = 'published' AND f.storage_path = storage.objects.name
    )
  );

DROP POLICY IF EXISTS medical_claim_forms_storage_admin_all ON storage.objects;
CREATE POLICY medical_claim_forms_storage_admin_all ON storage.objects
  FOR ALL TO authenticated
  USING (bucket_id = 'medical-claim-forms' AND public.is_admin())
  WITH CHECK (bucket_id = 'medical-claim-forms' AND public.is_admin());

SELECT pg_notify('pgrst', 'reload schema');`;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatIstDateTime(iso: string | null): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  try {
    return (
      new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      }).format(new Date(ms)) + ' IST'
    );
  } catch {
    return iso;
  }
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      if (!result) {
        reject(new Error('Unable to read selected PDF file.'));
        return;
      }
      resolve(result);
    };
    reader.onerror = () => reject(new Error('Failed to read PDF file from disk.'));
    reader.readAsDataURL(file);
  });
}

interface MedicalFormsAdminPageProps {
  supabaseEnabled: boolean;
  sbFetch: (url: string, init?: RequestInit) => Promise<Response>;
  onToast: (msg: string, type?: ToastType) => void;
}

export function MedicalFormsAdminPage({
  supabaseEnabled,
  sbFetch,
  onToast,
}: MedicalFormsAdminPageProps) {
  const [forms, setForms] = useState<AdminMedicalClaimFormItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [migrationRequired, setMigrationRequired] = useState(false);
  const [showSql, setShowSql] = useState(false);
  const [sqlCopied, setSqlCopied] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [filterTab, setFilterTab] = useState<'all' | 'published' | 'draft'>('all');

  // Upload form state
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const newFileInputRef = useRef<HTMLInputElement | null>(null);

  // Per-row action states
  const [busyFormId, setBusyFormId] = useState<string | null>(null);
  const replaceInputRef = useRef<HTMLInputElement | null>(null);
  const [replaceTargetForm, setReplaceTargetForm] = useState<AdminMedicalClaimFormItem | null>(null);

  // Edit metadata modal
  const [editingForm, setEditingForm] = useState<AdminMedicalClaimFormItem | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  // Delete confirmation modal
  const [deleteTarget, setDeleteTarget] = useState<AdminMedicalClaimFormItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Authenticated PDF Preview modal
  const [previewTarget, setPreviewTarget] = useState<AdminMedicalClaimFormItem | null>(null);
  const [previewBlobUrl, setPreviewBlobUrl] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const loadForms = useCallback(async () => {
    if (!supabaseEnabled) {
      setErrorMsg('Supabase backend is required for Medical Forms & Downloads management.');
      setLoading(false);
      return;
    }
    setLoading(true);
    setErrorMsg(null);
    try {
      const resp = await sbFetch('/api/admin/medical-forms', { cache: 'no-store' });
      const { data, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        migrationRequired?: boolean;
        forms?: AdminMedicalClaimFormItem[];
        error?: string;
      }>(resp);

      if (!resp.ok || !isJson || !data?.ok) {
        setErrorMsg(extractSafeApiError(resp, data, rawText, 'Failed to load medical claim forms.'));
        return;
      }

      setMigrationRequired(Boolean(data.migrationRequired));
      setForms(Array.isArray(data.forms) ? data.forms : []);
    } catch {
      setErrorMsg('Unable to reach the Medical Forms API.');
    } finally {
      setLoading(false);
    }
  }, [sbFetch, supabaseEnabled]);

  useEffect(() => {
    void loadForms();
  }, [loadForms]);

  useEffect(() => {
    return () => {
      if (previewBlobUrl) {
        URL.revokeObjectURL(previewBlobUrl);
      }
    };
  }, [previewBlobUrl]);

  const stats = useMemo(() => {
    const publishedCount = forms.filter((f) => f.status === 'published').length;
    const draftCount = forms.length - publishedCount;
    const totalDownloads = forms.reduce((acc, f) => acc + (Number(f.downloadCount) || 0), 0);
    return {
      totalCount: forms.length,
      publishedCount,
      draftCount,
      totalDownloads,
    };
  }, [forms]);

  const filteredForms = useMemo(() => {
    if (filterTab === 'all') return forms;
    return forms.filter((f) => f.status === filterTab);
  }, [filterTab, forms]);

  const validateClientPdfFile = (file: File | null): string | null => {
    if (!file) return 'Please select a blank PDF medical claim form.';
    const lowerName = file.name.toLowerCase();
    if (!lowerName.endsWith('.pdf') && file.type.toLowerCase() !== 'application/pdf') {
      return 'Only PDF files (.pdf) are allowed.';
    }
    if (file.size <= 64) {
      return 'The selected PDF file appears empty.';
    }
    if (file.size > MAX_PDF_BYTES) {
      return 'PDF file size must not exceed 10 MB.';
    }
    return null;
  };

  const uploadPdfToServer = async (params: {
    file: File;
    title: string;
    description: string;
    publishImmediately?: boolean;
    replaceFormId?: string;
  }) => {
    const { file, title: formTitle, description: formDesc, publishImmediately, replaceFormId } = params;

    const completeViaSignedUrl = async () => {
      const initResp = await sbFetch('/api/admin/medical-forms/upload-url', {
        method: 'POST',
        body: JSON.stringify({
          fileName: file.name,
          fileSize: file.size,
          mimeType: file.type || 'application/pdf',
          title: formTitle,
        }),
      });
      const initParsed = await safeParseJsonResponse<{
        ok?: boolean;
        stagingPath?: string;
        signedUrl?: string;
        error?: string;
      }>(initResp);

      if (!initResp.ok || !initParsed.isJson || !initParsed.data?.ok || !initParsed.data.signedUrl) {
        throw new Error(
          extractSafeApiError(
            initResp,
            initParsed.data,
            initParsed.rawText,
            'Failed to prepare secure PDF upload.'
          )
        );
      }

      const storagePut = await fetch(initParsed.data.signedUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/pdf',
        },
        body: file,
      });
      if (!storagePut.ok) {
        throw new Error('Failed to upload PDF file to secure storage.');
      }

      const doneResp = await sbFetch('/api/admin/medical-forms/complete-upload', {
        method: 'POST',
        body: JSON.stringify({
          stagingPath: initParsed.data.stagingPath,
          fileName: file.name,
          mimeType: file.type || 'application/pdf',
          title: formTitle,
          description: formDesc,
          publishImmediately,
          replaceFormId,
        }),
      });
      const doneParsed = await safeParseJsonResponse<{
        ok?: boolean;
        migrationRequired?: boolean;
        error?: string;
      }>(doneResp);
      if (!doneResp.ok || !doneParsed.isJson || !doneParsed.data?.ok) {
        if (doneParsed.data?.migrationRequired) setMigrationRequired(true);
        throw new Error(
          extractSafeApiError(
            doneResp,
            doneParsed.data,
            doneParsed.rawText,
            'PDF verification failed on the server.'
          )
        );
      }
    };

    if (file.size <= DIRECT_JSON_UPLOAD_MAX_BYTES) {
      const fileDataUrl = await readFileAsBase64(file);
      const endpoint = replaceFormId
        ? `/api/admin/medical-forms/${encodeURIComponent(replaceFormId)}/replace`
        : '/api/admin/medical-forms';
      const resp = await sbFetch(endpoint, {
        method: 'POST',
        body: JSON.stringify({
          title: formTitle,
          description: formDesc,
          fileName: file.name,
          mimeType: file.type || 'application/pdf',
          fileDataUrl,
          publishImmediately,
        }),
      });

      if (resp.status === 413) {
        await completeViaSignedUrl();
        return;
      }

      const parsed = await safeParseJsonResponse<{
        ok?: boolean;
        migrationRequired?: boolean;
        error?: string;
      }>(resp);

      if (!resp.ok || !parsed.isJson || !parsed.data?.ok) {
        if (parsed.data?.migrationRequired) setMigrationRequired(true);
        throw new Error(
          extractSafeApiError(resp, parsed.data, parsed.rawText, 'Failed to upload PDF form.')
        );
      }
      return;
    }

    await completeViaSignedUrl();
  };

  const handleUploadNewForm = async (publishImmediately: boolean) => {
    const cleanTitle = title.trim();
    if (cleanTitle.length < 2) {
      onToast('Please enter a valid form name (minimum 2 characters).', 'warning');
      return;
    }
    const fileErr = validateClientPdfFile(selectedFile);
    if (fileErr || !selectedFile) {
      onToast(fileErr || 'Please choose a PDF file.', 'warning');
      return;
    }

    setUploading(true);
    try {
      await uploadPdfToServer({
        file: selectedFile,
        title: cleanTitle,
        description: description.trim(),
        publishImmediately,
      });

      onToast(
        publishImmediately
          ? 'Medical claim form uploaded, published publicly, and added to Latest Portal Updates.'
          : 'Medical claim form uploaded securely as a private draft.',
        'success'
      );
      setTitle('');
      setDescription('');
      setSelectedFile(null);
      if (newFileInputRef.current) {
        newFileInputRef.current.value = '';
      }
      notifyMedicalFormsChanged();
      if (publishImmediately) {
        notifyPortalUpdatesChanged();
      }
      await loadForms();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to upload PDF form.', 'error');
    } finally {
      setUploading(false);
    }
  };

  const handleTogglePublish = async (form: AdminMedicalClaimFormItem) => {
    const nextStatus = form.status === 'published' ? 'draft' : 'published';
    setBusyFormId(form.id);
    try {
      const resp = await sbFetch(`/api/admin/medical-forms/${encodeURIComponent(form.id)}`, {
        method: 'PUT',
        body: JSON.stringify({ status: nextStatus }),
      });
      const { data, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        error?: string;
      }>(resp);

      if (!resp.ok || !isJson || !data?.ok) {
        onToast(
          extractSafeApiError(resp, data, rawText, 'Failed to change publication status.'),
          'error'
        );
        return;
      }

      onToast(
        nextStatus === 'published'
          ? `"${form.title}" is now published publicly and announced in Latest Portal Updates.`
          : `"${form.title}" has been unpublished and kept private.`,
        'success'
      );
      notifyMedicalFormsChanged();
      notifyPortalUpdatesChanged();
      await loadForms();
    } catch {
      onToast('Network error while updating form status.', 'error');
    } finally {
      setBusyFormId(null);
    }
  };

  const openEditModal = (form: AdminMedicalClaimFormItem) => {
    setEditingForm(form);
    setEditTitle(form.title);
    setEditDescription(form.description || '');
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingForm) return;
    const cleanTitle = editTitle.trim();
    if (cleanTitle.length < 2) {
      onToast('Form name must be at least 2 characters.', 'warning');
      return;
    }

    setSavingEdit(true);
    try {
      const resp = await sbFetch(`/api/admin/medical-forms/${encodeURIComponent(editingForm.id)}`, {
        method: 'PUT',
        body: JSON.stringify({
          title: cleanTitle,
          description: editDescription.trim(),
        }),
      });
      const { data, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        error?: string;
      }>(resp);

      if (!resp.ok || !isJson || !data?.ok) {
        onToast(extractSafeApiError(resp, data, rawText, 'Failed to update form details.'), 'error');
        return;
      }

      onToast('Medical claim form details updated.', 'success');
      setEditingForm(null);
      notifyMedicalFormsChanged();
      await loadForms();
    } catch {
      onToast('Network error while saving form details.', 'error');
    } finally {
      setSavingEdit(false);
    }
  };

  const triggerReplaceFilePicker = (form: AdminMedicalClaimFormItem) => {
    setReplaceTargetForm(form);
    if (replaceInputRef.current) {
      replaceInputRef.current.value = '';
      replaceInputRef.current.click();
    }
  };

  const handleReplaceFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] || null;
    const target = replaceTargetForm;
    setReplaceTargetForm(null);
    if (!file || !target) return;

    const fileErr = validateClientPdfFile(file);
    if (fileErr) {
      onToast(fileErr, 'warning');
      return;
    }

    setBusyFormId(target.id);
    try {
      await uploadPdfToServer({
        file,
        title: target.title,
        description: target.description,
        replaceFormId: target.id,
      });

      onToast(
        target.status === 'published'
          ? `PDF replaced for "${target.title}". Latest version is now live and announced in Latest Portal Updates.`
          : `PDF replaced for private draft "${target.title}".`,
        'success'
      );
      notifyMedicalFormsChanged();
      if (target.status === 'published') {
        notifyPortalUpdatesChanged();
      }
      await loadForms();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to replace PDF file.', 'error');
    } finally {
      setBusyFormId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const resp = await sbFetch(`/api/admin/medical-forms/${encodeURIComponent(deleteTarget.id)}`, {
        method: 'DELETE',
      });
      const { data, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        error?: string;
      }>(resp);

      if (!resp.ok || !isJson || !data?.ok) {
        onToast(extractSafeApiError(resp, data, rawText, 'Failed to delete form.'), 'error');
        return;
      }

      onToast(`Deleted "${deleteTarget.title}" permanently.`, 'success');
      setDeleteTarget(null);
      notifyMedicalFormsChanged();
      notifyPortalUpdatesChanged();
      await loadForms();
    } catch {
      onToast('Network error while deleting form.', 'error');
    } finally {
      setDeleting(false);
    }
  };

  const openAdminPreview = async (form: AdminMedicalClaimFormItem) => {
    if (previewBlobUrl) {
      URL.revokeObjectURL(previewBlobUrl);
      setPreviewBlobUrl(null);
    }
    setPreviewTarget(form);
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const resp = await sbFetch(`/api/admin/medical-forms/${encodeURIComponent(form.id)}/file?disposition=inline`, {
        cache: 'no-store',
      });
      if (!resp.ok) {
        const { data, rawText } = await safeParseJsonResponse<{ error?: string }>(resp);
        setPreviewError(extractSafeApiError(resp, data, rawText, 'Unable to load PDF preview.'));
        return;
      }
      const blob = await resp.blob();
      const objUrl = URL.createObjectURL(blob);
      setPreviewBlobUrl(objUrl);
    } catch {
      setPreviewError('Failed to retrieve PDF preview from server.');
    } finally {
      setPreviewLoading(false);
    }
  };

  const closeAdminPreview = () => {
    if (previewBlobUrl) {
      URL.revokeObjectURL(previewBlobUrl);
    }
    setPreviewBlobUrl(null);
    setPreviewTarget(null);
    setPreviewError(null);
  };

  return (
    <div className="space-y-5">
      {/* Hidden input for replacing existing PDF */}
      <input
        ref={replaceInputRef}
        type="file"
        accept="application/pdf,.pdf"
        onChange={handleReplaceFileSelected}
        className="hidden"
      />

      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-lg font-extrabold text-[#082653] flex items-center gap-2">
            <FileDown className="w-5 h-5 text-[#0759C7]" />
            <span>Medical Forms &amp; Downloads</span>
          </h2>
          <p className="text-xs text-slate-600 mt-0.5">
            Upload, preview, publish, or replace official blank medical claim forms in PDF format (max 10 MB each).
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadForms()}
          disabled={loading}
          className="self-start sm:self-auto px-3 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold inline-flex items-center gap-1.5"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {/* SQL Migration Banner */}
      {migrationRequired && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 space-y-3">
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div className="flex items-start gap-2.5 text-sm text-amber-950">
              <AlertTriangle className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
              <div>
                <div className="font-bold">
                  Database &amp; Storage Setup Required (`public.medical_claim_forms`)
                </div>
                <p className="text-xs text-amber-900 mt-0.5">
                  Run the SQL migration in Supabase SQL Editor to create the metadata table, 10 MB private PDF storage bucket, download counter RPC, and strict RLS policies.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(MEDICAL_FORMS_SETUP_SQL);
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
            <pre className="p-3 rounded-lg bg-slate-900 text-slate-100 text-[11px] overflow-x-auto max-h-64">
              {MEDICAL_FORMS_SETUP_SQL}
            </pre>
          )}
        </div>
      )}

      {errorMsg && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          {errorMsg}
        </div>
      )}

      {/* Summary KPI Row */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-xs">
          <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
            Total Formats
          </div>
          <div className="mt-1 font-display text-2xl font-extrabold text-[#082653] tabular-nums">
            {stats.totalCount}
          </div>
        </div>
        <div className="bg-white rounded-xl border border-emerald-200 p-4 shadow-xs">
          <div className="text-[11px] font-bold uppercase tracking-wider text-emerald-700">
            Published (Public)
          </div>
          <div className="mt-1 font-display text-2xl font-extrabold text-emerald-700 tabular-nums">
            {stats.publishedCount}
          </div>
        </div>
        <div className="bg-white rounded-xl border border-amber-200 p-4 shadow-xs">
          <div className="text-[11px] font-bold uppercase tracking-wider text-amber-700">
            Unpublished (Private)
          </div>
          <div className="mt-1 font-display text-2xl font-extrabold text-amber-700 tabular-nums">
            {stats.draftCount}
          </div>
        </div>
        <div className="bg-white rounded-xl border border-blue-200 p-4 shadow-xs">
          <div className="text-[11px] font-bold uppercase tracking-wider text-[#0759C7]">
            Total Downloads
          </div>
          <div className="mt-1 font-display text-2xl font-extrabold text-[#0759C7] tabular-nums">
            {stats.totalDownloads}
          </div>
        </div>
      </div>

      {/* Main Split: Upload Card (Left) + Managed Forms Table (Right) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Upload New Blank PDF Form */}
        <div className="lg:col-span-5 bg-white rounded-xl border border-slate-200 p-5 shadow-xs space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-display text-base font-extrabold text-[#082653] flex items-center gap-2">
              <Plus className="w-4 h-4 text-[#0759C7]" />
              <span>Upload Blank Medical Form (PDF)</span>
            </h3>
          </div>

          <div className="rounded-lg bg-blue-50/80 border border-blue-200 px-3 py-2 text-[11px] text-blue-950 flex items-start gap-2">
            <ShieldCheck className="w-4 h-4 text-[#0759C7] shrink-0 mt-0.5" />
            <span>
              Upload <strong>blank official claim form templates only</strong> (max 10 MB PDF). Completed medical claims, personal records, or confidential files are automatically blocked on the server.
            </span>
          </div>

          <div>
            <label htmlFor="mf-title" className="block text-xs font-bold text-slate-700 mb-1">
              Form Name *
            </label>
            <input
              id="mf-title"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={140}
              placeholder="e.g. CISF Medical Reimbursement Claim Form"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-[#0759C7] focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="mf-desc" className="block text-xs font-bold text-slate-700 mb-1">
              Description (Optional)
            </label>
            <textarea
              id="mf-desc"
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={500}
              placeholder="e.g. Blank official reimbursement format with checklist & certificate sections."
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-[#0759C7] focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="mf-file" className="block text-xs font-bold text-slate-700 mb-1">
              PDF Document (Max 10 MB) *
            </label>
            <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50/75 p-3.5 space-y-2">
              <input
                ref={newFileInputRef}
                id="mf-file"
                type="file"
                accept="application/pdf,.pdf"
                onChange={(e) => setSelectedFile(e.target.files?.[0] || null)}
                className="block w-full text-xs text-slate-700 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-bold file:bg-[#082653] file:text-white hover:file:bg-[#0759C7] cursor-pointer"
              />
              {selectedFile ? (
                <div className="flex items-center justify-between gap-2 text-xs text-slate-700 pt-1 border-t border-slate-200/80">
                  <span className="truncate font-semibold">{selectedFile.name}</span>
                  <span className="shrink-0 text-slate-500 tabular-nums">
                    {formatBytes(selectedFile.size)}
                  </span>
                </div>
              ) : (
                <p className="text-[11px] text-slate-500">
                  Accepted format: <code>.pdf</code> only &bull; Maximum file size: 10 MB
                </p>
              )}
            </div>
          </div>

          <div className="pt-1 flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              disabled={uploading}
              onClick={() => void handleUploadNewForm(false)}
              className="flex-1 min-w-[140px] py-2.5 px-3.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-bold inline-flex items-center justify-center gap-1.5 disabled:opacity-60 cursor-pointer"
            >
              <Lock className="w-3.5 h-3.5 text-amber-600" />
              <span>{uploading ? 'Uploading...' : 'Save Private Draft'}</span>
            </button>

            <button
              type="button"
              disabled={uploading}
              onClick={() => void handleUploadNewForm(true)}
              className="flex-1 min-w-[155px] py-2.5 px-3.5 rounded-lg bg-[#16A34A] hover:bg-[#15803D] text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 shadow-xs disabled:opacity-60 cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>{uploading ? 'Uploading...' : 'Upload & Publish'}</span>
            </button>
          </div>
        </div>

        {/* Forms Repository List */}
        <div className="lg:col-span-7 bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              {(['all', 'published', 'draft'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setFilterTab(tab)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold capitalize transition-colors cursor-pointer ${
                    filterTab === tab
                      ? 'bg-[#082653] text-white'
                      : 'text-slate-600 hover:bg-slate-200/70'
                  }`}
                >
                  {tab === 'all'
                    ? `All (${stats.totalCount})`
                    : tab === 'published'
                      ? `Published (${stats.publishedCount})`
                      : `Private (${stats.draftCount})`}
                </button>
              ))}
            </div>
            <span className="text-[11px] text-slate-500">
              Published forms appear immediately on Homepage
            </span>
          </div>

          {loading ? (
            <div className="p-8 text-center text-sm text-slate-500">
              Loading medical claim forms...
            </div>
          ) : filteredForms.length === 0 ? (
            <div className="p-8 text-center space-y-2">
              <FileText className="w-9 h-9 text-slate-300 mx-auto" />
              <div className="text-sm font-bold text-slate-700">No medical claim forms found</div>
              <p className="text-xs text-slate-500 max-w-md mx-auto">
                Upload a blank medical claim PDF on the left to manage multiple formats, preview documents, and publish them for personnel download.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-slate-200">
              {filteredForms.map((form) => {
                const isBusy = busyFormId === form.id;
                const isPublished = form.status === 'published';
                return (
                  <div key={form.id} className="p-4 sm:p-5 space-y-3 hover:bg-slate-50/50 transition-colors">
                    <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2.5">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-extrabold ${
                              isPublished
                                ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                                : 'bg-amber-100 text-amber-900 border border-amber-200'
                            }`}
                          >
                            {isPublished ? (
                              <>
                                <Globe className="w-3 h-3" />
                                <span>Published &bull; Public</span>
                              </>
                            ) : (
                              <>
                                <Lock className="w-3 h-3" />
                                <span>Unpublished &bull; Private</span>
                              </>
                            )}
                          </span>
                          <span className="inline-flex items-center px-2 py-0.5 rounded bg-blue-50 text-[#0759C7] border border-blue-200 text-[11px] font-bold tabular-nums">
                            v{form.version}
                          </span>
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-100 text-slate-700 text-[11px] font-bold tabular-nums">
                            <Download className="w-3 h-3 text-[#0759C7]" />
                            {form.downloadCount} {form.downloadCount === 1 ? 'download' : 'downloads'}
                          </span>
                        </div>

                        <h4 className="font-display text-sm sm:text-base font-extrabold text-[#082653] break-words">
                          {form.title}
                        </h4>

                        {form.description && (
                          <p className="text-xs text-slate-600 leading-relaxed">{form.description}</p>
                        )}

                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 pt-0.5">
                          <span className="font-medium text-slate-700 break-all">{form.fileName}</span>
                          <span>&bull;</span>
                          <span className="tabular-nums">{formatBytes(form.fileSizeBytes)}</span>
                          <span>&bull;</span>
                          <span>Updated {formatIstDateTime(form.updatedAt)}</span>
                        </div>
                      </div>
                    </div>

                    {/* Action Toolbar */}
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void openAdminPreview(form)}
                        className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Eye className="w-3.5 h-3.5 text-[#0759C7]" />
                        <span>Preview</span>
                      </button>

                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleTogglePublish(form)}
                        className={`px-3 py-1.5 rounded-lg text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60 ${
                          isPublished
                            ? 'border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900'
                            : 'bg-[#16A34A] hover:bg-[#15803D] text-white'
                        }`}
                      >
                        {isPublished ? (
                          <>
                            <EyeOff className="w-3.5 h-3.5" />
                            <span>Unpublish</span>
                          </>
                        ) : (
                          <>
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>Publish</span>
                          </>
                        )}
                      </button>

                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => openEditModal(form)}
                        className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Edit3 className="w-3.5 h-3.5 text-slate-600" />
                        <span>Edit Info</span>
                      </button>

                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => triggerReplaceFilePicker(form)}
                        className="px-3 py-1.5 rounded-lg border border-blue-200 bg-blue-50/70 hover:bg-blue-100/70 text-[#0759C7] text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                      >
                        <Replace className="w-3.5 h-3.5" />
                        <span>{isBusy ? 'Replacing...' : 'Replace PDF'}</span>
                      </button>

                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => setDeleteTarget(form)}
                        className="px-3 py-1.5 rounded-lg border border-red-200 bg-red-50/70 hover:bg-red-100 text-red-700 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer ml-auto"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Delete</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Edit Metadata Modal */}
      {editingForm && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={() => setEditingForm(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-md w-full overflow-hidden"
          >
            <div className="bg-gradient-to-r from-[#082653] to-[#0759C7] px-5 py-4 text-white flex items-center justify-between border-b-[3px] border-[#FFD21F]">
              <h3 className="font-display text-base font-extrabold">Edit Form Details</h3>
              <button
                type="button"
                onClick={() => setEditingForm(null)}
                className="p-1 rounded-lg text-white/80 hover:text-white hover:bg-white/15"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveEdit} className="p-5 space-y-4">
              <div>
                <label htmlFor="edit-mf-title" className="block text-xs font-bold text-slate-700 mb-1">
                  Form Name *
                </label>
                <input
                  id="edit-mf-title"
                  type="text"
                  required
                  maxLength={140}
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-[#0759C7] focus:outline-none"
                />
              </div>

              <div>
                <label htmlFor="edit-mf-desc" className="block text-xs font-bold text-slate-700 mb-1">
                  Description
                </label>
                <textarea
                  id="edit-mf-desc"
                  rows={3}
                  maxLength={500}
                  value={editDescription}
                  onChange={(e) => setEditDescription(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-[#0759C7] focus:outline-none"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingForm(null)}
                  className="px-4 py-2 rounded-lg border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingEdit}
                  className="px-4 py-2 rounded-lg bg-[#0759C7] hover:bg-[#0546A0] text-white text-xs font-bold disabled:opacity-60"
                >
                  {savingEdit ? 'Saving...' : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deleteTarget && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={() => setDeleteTarget(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-md w-full overflow-hidden"
          >
            <div className="bg-red-700 px-5 py-4 text-white flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Trash2 className="w-4 h-4" />
                <h3 className="font-display text-base font-extrabold">Confirm Form Deletion</h3>
              </div>
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="p-1 rounded-lg text-white/80 hover:text-white hover:bg-white/15"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4">
              <p className="text-sm text-slate-700 leading-relaxed">
                Are you sure you want to permanently delete <strong>{deleteTarget.title}</strong> ({deleteTarget.fileName})?
              </p>
              {deleteTarget.status === 'published' && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                  This form is currently <strong>Published</strong>. Deleting it will immediately remove it from public homepage downloads.
                </div>
              )}
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setDeleteTarget(null)}
                  className="px-4 py-2 rounded-lg border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={deleting}
                  onClick={() => void handleConfirmDelete()}
                  className="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-bold disabled:opacity-60"
                >
                  {deleting ? 'Deleting...' : 'Delete Permanently'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Authenticated PDF Preview Modal */}
      {previewTarget && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-6"
          onClick={closeAdminPreview}
        >
          <div
            role="dialog"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-4xl w-full h-[85vh] flex flex-col overflow-hidden"
          >
            <div className="bg-gradient-to-r from-[#082653] to-[#0759C7] px-5 py-3.5 text-white border-b-[3px] border-[#FFD21F] flex items-center justify-between gap-3 shrink-0">
              <div className="min-w-0">
                <div className="font-display text-sm sm:text-base font-extrabold truncate">
                  {previewTarget.title}
                </div>
                <div className="text-[11px] text-blue-100 truncate">
                  {previewTarget.fileName} &bull; v{previewTarget.version} &bull;{' '}
                  {formatBytes(previewTarget.fileSizeBytes)}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {previewBlobUrl && (
                  <a
                    href={previewBlobUrl}
                    download={previewTarget.fileName}
                    className="px-3 py-1.5 rounded-lg bg-white text-[#15803D] text-xs font-bold inline-flex items-center gap-1.5 hover:bg-emerald-50"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download</span>
                  </a>
                )}
                <button
                  type="button"
                  onClick={closeAdminPreview}
                  aria-label="Close PDF preview"
                  className="p-1.5 rounded-lg text-white/80 hover:text-white hover:bg-white/15"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            <div className="flex-1 bg-slate-100 relative overflow-hidden">
              {previewLoading ? (
                <div className="h-full flex items-center justify-center text-sm font-medium text-slate-600">
                  Loading PDF preview...
                </div>
              ) : previewError ? (
                <div className="h-full flex flex-col items-center justify-center p-6 text-center space-y-2">
                  <AlertTriangle className="w-8 h-8 text-red-600" />
                  <div className="text-sm font-bold text-slate-800">{previewError}</div>
                </div>
              ) : previewBlobUrl ? (
                <iframe
                  title={`Preview ${previewTarget.title}`}
                  src={previewBlobUrl}
                  className="w-full h-full border-0"
                />
              ) : null}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
