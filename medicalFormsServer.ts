import crypto from 'node:crypto';
import zlib from 'node:zlib';
import type { Express, NextFunction, Request, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { validatePublicAnnouncementTitle } from './portalUpdatesServer.ts';

export type MedicalClaimFormStatus = 'draft' | 'published';

export interface MedicalFormsAuthedRequest extends Request {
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

export interface MedicalFormsDeps {
  getSupabaseEnv(): {
    url: string;
    anonKey: string;
    serviceRoleKey: string;
    initialAdminEmail: string;
  };
  createAdminClient(url: string, serviceRoleKey: string): SupabaseClient | null;
  requireSupabaseAuth(
    req: MedicalFormsAuthedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> | void;
  requireAdminRole(req: MedicalFormsAuthedRequest, res: Response, next: NextFunction): void;
  setNoStore(req: Request, res: Response, next: NextFunction): void;
  logAdminAudit?: (entry: {
    actorUsername: string;
    action: string;
    details: string;
  }) => Promise<void> | void;
}

interface RawMedicalFormRow {
  id: string;
  title: string;
  description: string;
  file_name: string;
  storage_path: string;
  file_size_bytes: number;
  mime_type: string;
  status: MedicalClaimFormStatus;
  version: number;
  download_count: number;
  display_order: number;
  published_at: string | null;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

export const MEDICAL_FORMS_BUCKET_ID = 'medical-claim-forms';
export const MAX_MEDICAL_FORM_PDF_BYTES = 10 * 1024 * 1024; // 10 MB

const PRIMARY_FORM_ANNOUNCEMENT =
  'NEW — Medical Claim Form is now available for online download. No login required.';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STAGING_PATH_RE = /^staging\/[a-f0-9-]{8,64}\/\d{10,16}-[A-Za-z0-9._-]+\.pdf$/;

const SUSPICIOUS_FILENAME_OR_TITLE_RE =
  /\b(?:filled|completed|patient|discharge[\s_-]*summary|diagnostic[\s_-]*report|pathology[\s_-]*report|lab[\s_-]*report|nominal[\s_-]*roll|claim[\s_-]*register|tax[\s_-]*invoice|aadhaar|pan[\s_-]*card|salary[\s_-]*slip|confidential|top[\s_-]*secret|secret[\s_-]*record|bank[\s_-]*passbook)\b/i;

const DANGEROUS_PDF_ACTION_RE = /\/(?:JavaScript|JS|Launch|ImportData|RichMedia)\b/;

function isMissingFormsTableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; message?: string };
  const code = String(e.code || '').trim();
  const msg = String(e.message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    (msg.includes('medical_claim_forms') && msg.includes('does not exist')) ||
    msg.includes('could not find the table')
  );
}

function cleanFormTitle(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanFormDescription(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

function sanitizePdfFileName(rawName: unknown, fallbackTitle = 'CISF_Medical_Claim_Form'): string {
  const baseInput = String(rawName || '')
    .replace(/^.*[/\\]/, '')
    .trim();
  const stem = (baseInput || fallbackTitle)
    .replace(/\.pdf$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_{2,}/g, '_')
    .slice(0, 120);
  const safeStem = stem && stem.length >= 2 ? stem : 'CISF_Medical_Claim_Form';
  return `${safeStem}.pdf`;
}

function parseBase64PdfBuffer(raw: unknown): Buffer | null {
  const str = String(raw || '').trim();
  if (!str) return null;
  const match = str.match(/^data:([^;]+);base64,(.+)$/i);
  if (match) {
    const mime = match[1].trim().toLowerCase();
    if (mime !== 'application/pdf') return null;
    return Buffer.from(match[2].trim(), 'base64');
  }
  return Buffer.from(str, 'base64');
}

function extractInspectablePdfText(buffer: Buffer): string {
  const chunks: string[] = [];
  let totalBytes = 0;
  const MAX_INSPECT_BYTES = 1024 * 1024; // Cap inspection memory at 1 MB

  const latinText = buffer.toString('latin1');
  const rawSample = latinText.slice(0, Math.min(latinText.length, 300_000));
  chunks.push(rawSample);
  totalBytes += rawSample.length;

  // Also decompress FlateDecode PDF content streams cleanly with bounded output
  let pos = 0;
  while (pos < buffer.length && totalBytes < MAX_INSPECT_BYTES) {
    const streamIdx = buffer.indexOf('stream', pos, 'latin1');
    if (streamIdx === -1) break;
    let dataStart = streamIdx + 6;
    if (buffer[dataStart] === 0x0d && buffer[dataStart + 1] === 0x0a) {
      dataStart += 2;
    } else if (buffer[dataStart] === 0x0a || buffer[dataStart] === 0x0d) {
      dataStart += 1;
    }
    const endIdx = buffer.indexOf('endstream', dataStart, 'latin1');
    if (endIdx === -1) break;

    let sliceEnd = endIdx;
    if (sliceEnd > dataStart && buffer[sliceEnd - 1] === 0x0a) sliceEnd -= 1;
    if (sliceEnd > dataStart && buffer[sliceEnd - 1] === 0x0d) sliceEnd -= 1;

    const headerWindow = buffer
      .subarray(Math.max(0, streamIdx - 220), streamIdx)
      .toString('latin1');

    if (headerWindow.includes('/FlateDecode') && sliceEnd > dataStart) {
      const compressed = buffer.subarray(dataStart, sliceEnd);
      if (compressed.length <= 2 * 1024 * 1024) {
        try {
          const inflated = zlib.inflateSync(compressed, { maxOutputLength: 262_144 });
          const text = inflated.toString('latin1');
          chunks.push(text);
          totalBytes += text.length;
        } catch {
          try {
            const inflatedRaw = zlib.inflateRawSync(compressed, { maxOutputLength: 262_144 });
            const text = inflatedRaw.toString('latin1');
            chunks.push(text);
            totalBytes += text.length;
          } catch {
            // Skip unreadable compressed object stream cleanly
          }
        }
      }
    }
    pos = endIdx + 9;
  }

  return chunks.join('\n');
}

function validateBlankMedicalFormPdf(params: {
  buffer: Buffer;
  fileName: string;
  mimeType?: string;
  title: string;
}): { ok: boolean; status: number; error?: string } {
  const { buffer, fileName, mimeType, title } = params;

  if (!buffer || buffer.length < 64) {
    return { ok: false, status: 400, error: 'Uploaded PDF file is empty or corrupted.' };
  }
  if (buffer.length > MAX_MEDICAL_FORM_PDF_BYTES) {
    return {
      ok: false,
      status: 413,
      error: 'PDF file exceeds the maximum allowed size of 10 MB.',
    };
  }

  if (mimeType && mimeType.trim().toLowerCase() !== 'application/pdf') {
    return {
      ok: false,
      status: 400,
      error: 'Only valid PDF documents (application/pdf) are permitted.',
    };
  }
  if (!/\.pdf$/i.test(fileName)) {
    return { ok: false, status: 400, error: 'Uploaded file must have a .pdf extension.' };
  }

  const head = buffer.subarray(0, 1024).toString('latin1').replace(/^\uFEFF/, '').trimStart();
  if (!/^%PDF-[12]\.\d/.test(head)) {
    return {
      ok: false,
      status: 400,
      error: 'Invalid file signature. Only authentic PDF files are allowed.',
    };
  }

  const tail = buffer.subarray(Math.max(0, buffer.length - 4096)).toString('latin1');
  const rawFullSample = buffer.subarray(0, Math.min(buffer.length, 262_144)).toString('latin1');
  if (!tail.includes('%%EOF') && !rawFullSample.includes('%%EOF')) {
    return {
      ok: false,
      status: 400,
      error: 'Uploaded PDF appears incomplete or truncated (missing PDF end marker).',
    };
  }
  if (!rawFullSample.includes('obj') || !rawFullSample.includes('endobj')) {
    return {
      ok: false,
      status: 400,
      error: 'Uploaded file does not contain valid PDF document objects.',
    };
  }

  if (SUSPICIOUS_FILENAME_OR_TITLE_RE.test(fileName) || SUSPICIOUS_FILENAME_OR_TITLE_RE.test(title)) {
    return {
      ok: false,
      status: 400,
      error:
        'Only blank official medical claim forms may be uploaded. Completed claims, patient bills, personal records, or confidential documents are prohibited.',
    };
  }

  const rawBytesLatin = buffer.toString('latin1');
  if (DANGEROUS_PDF_ACTION_RE.test(rawBytesLatin)) {
    return {
      ok: false,
      status: 400,
      error:
        'PDF files containing embedded scripts, launch actions, or active executable content are blocked for security.',
    };
  }

  // Extract readable PDF strings & decompressed streams to detect completed claims / PII
  const inspected = extractInspectablePdfText(buffer);

  // Normalize PDF literal strings "(...)" to plain searchable text while also checking /V (filled values)
  const filledAcroMatches = inspected.match(/\/V\s*\(([^)]{4,120})\)/g) || [];
  const meaningfulFilledValues = filledAcroMatches.filter((m) => {
    const inner = m.replace(/^\/V\s*\(/, '').replace(/\)$/, '').trim();
    if (!inner || /^[_\-.\s/]+$/.test(inner)) return false;
    if (/^(?:yes|no|off|on|male|female|nil|na|n\/a)$/i.test(inner)) return false;
    return true;
  });
  if (meaningfulFilledValues.length >= 2) {
    return {
      ok: false,
      status: 400,
      error:
        'This PDF contains filled form data. Only blank medical claim form templates can be published publicly.',
    };
  }

  // Collapse PDF text rendering operators cleanly to catch split literal runs
  const flattenedText = inspected
    .replace(/\\\(/g, '(')
    .replace(/\\\)/g, ')')
    .replace(/[^\x20-\x7E\n]/g, ' ')
    .replace(/\s+/g, ' ');

  const hasFilledCisfId = /\bCISF\s*(?:No\.?|Number|ID)\s*[:\-]\s*\d{9}\b/i.test(flattenedText);
  const hasAadhaar = /\b(?:Aadhaar|UIDAI|UID\s*No\.?)\s*[:\-]\s*\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/i.test(
    flattenedText
  );
  const hasPan = /\bPAN\s*(?:No\.?|Number)?\s*[:\-]\s*[A-Z]{5}\d{4}[A-Z]\b/i.test(flattenedText);
  const hasBankIfsc =
    /\b(?:Account|A\/C)\s*(?:No\.?|Number)\s*[:\-]\s*\d{9,18}\b/i.test(flattenedText) &&
    /\b[A-Z]{4}0[A-Z0-9]{6}\b/.test(flattenedText);
  const hasFilledMedicalInvoice =
    /\b(?:UHID|MR\s*No\.?|IPD\s*No\.?|Bill\s*No\.?|Invoice\s*No\.?)\s*[:\-]\s*[A-Z0-9\/-]{4,}\b/i.test(
      flattenedText
    ) &&
    /\b(?:Total\s*Billed|Net\s*Payable|Grand\s*Total|Amount\s*Passed)\s*[:\-]?\s*(?:Rs\.?|INR)?\s*\d{3,}/i.test(
      flattenedText
    );
  const hasConfidentialDocHeader =
    /\b(?:DISCHARGE\s+SUMMARY|PATHOLOGY\s+REPORT|DIAGNOSTIC\s+REPORT|STRICTLY\s+CONFIDENTIAL|TOP\s+SECRET)\b/i.test(
      flattenedText
    );

  if (
    hasFilledCisfId ||
    hasAadhaar ||
    hasPan ||
    hasBankIfsc ||
    hasFilledMedicalInvoice ||
    hasConfidentialDocHeader
  ) {
    return {
      ok: false,
      status: 400,
      error:
        'Upload rejected: Personal records, completed medical claims, hospital bills, or confidential documents cannot be uploaded here. Please upload a blank medical claim form PDF.',
    };
  }

  return { ok: true, status: 200 };
}

async function ensureMedicalFormsBucket(admin: SupabaseClient): Promise<void> {
  try {
    const { error } = await admin.storage.getBucket(MEDICAL_FORMS_BUCKET_ID);
    if (!error) return;
    await admin.storage.createBucket(MEDICAL_FORMS_BUCKET_ID, {
      public: false,
      fileSizeLimit: MAX_MEDICAL_FORM_PDF_BYTES,
      allowedMimeTypes: ['application/pdf'],
    });
  } catch {
    // Non-fatal; storage upload call below surfaces authoritative error if still missing
  }
}

function mapPublicFormRow(row: RawMedicalFormRow) {
  return {
    id: String(row.id),
    title: cleanFormTitle(row.title),
    description: cleanFormDescription(row.description),
    fileName: sanitizePdfFileName(row.file_name, row.title),
    fileSizeBytes: Number(row.file_size_bytes) || 0,
    version: Math.max(1, Number(row.version) || 1),
    downloadCount: Math.max(0, Number(row.download_count) || 0),
    publishedAt: row.published_at || null,
    updatedAt: row.updated_at || row.created_at,
  };
}

function mapAdminFormRow(row: RawMedicalFormRow) {
  return {
    ...mapPublicFormRow(row),
    status: (row.status === 'published' ? 'published' : 'draft') as MedicalClaimFormStatus,
    displayOrder: Number(row.display_order) || 10,
    createdBy: String(row.created_by || ''),
    updatedBy: String(row.updated_by || ''),
    createdAt: row.created_at,
  };
}

async function syncPortalUpdateForMedicalForms(
  admin: SupabaseClient,
  actor: string,
  event: {
    action: 'publish' | 'replace' | 'unpublish' | 'delete';
    formId: string;
    formTitle: string;
    version: number;
  }
): Promise<void> {
  try {
    const { count: publishedCount, error: countErr } = await admin
      .from('medical_claim_forms')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'published');

    if (countErr) return;
    const totalPublished = publishedCount ?? 0;

    if (totalPublished <= 0) {
      await admin
        .from('portal_updates')
        .update({
          status: 'hidden',
          updated_at: new Date().toISOString(),
        })
        .like('source_ref', 'medical_form:%');
      return;
    }

    const nowIso = new Date().toISOString();
    const { data: existingRows, error: fetchErr } = await admin
      .from('portal_updates')
      .select('id, title, status, source_ref');

    if (fetchErr) return; // portal_updates table not created yet — fail gracefully

    const rows = Array.isArray(existingRows) ? existingRows : [];
    const primaryLower = PRIMARY_FORM_ANNOUNCEMENT.toLowerCase();
    const primaryRow = rows.find(
      (r) =>
        String(r.source_ref || '') === 'medical_form:primary' ||
        cleanFormTitle(r.title).toLowerCase() === primaryLower
    );

    const ensurePrimaryPublished = async () => {
      if (primaryRow) {
        if (primaryRow.status !== 'published') {
          await admin
            .from('portal_updates')
            .update({
              title: PRIMARY_FORM_ANNOUNCEMENT,
              category: 'Portal Feature',
              status: 'published',
              priority: 40,
              published_at: nowIso,
              approved_by: actor,
              updated_at: nowIso,
            })
            .eq('id', primaryRow.id);
        }
        return;
      }

      const validPrimary = validatePublicAnnouncementTitle(PRIMARY_FORM_ANNOUNCEMENT);
      if (!validPrimary.ok) return;

      await admin.from('portal_updates').insert({
        title: validPrimary.title,
        category: 'Portal Feature',
        status: 'published',
        priority: 40,
        is_auto_draft: true,
        source_ref: 'medical_form:primary',
        internal_notes: 'Automatically published when a Medical Claim Form PDF became live.',
        published_at: nowIso,
        created_by: actor,
        approved_by: actor,
      });
    };

    if (event.action === 'publish') {
      // Ensure mandatory canonical announcement appears on publication
      const wasPrimaryActive = primaryRow && primaryRow.status === 'published';
      await ensurePrimaryPublished();

      if (wasPrimaryActive && totalPublished > 1) {
        const safeTitle = cleanFormTitle(event.formTitle).slice(0, 95);
        const candidateTitle = `NEW — ${safeTitle} is now available for online download. No login required.`;
        const check = validatePublicAnnouncementTitle(candidateTitle);
        if (check.ok) {
          const refKey = `medical_form:item:${event.formId}`;
          const existingFormUpdate = rows.find(
            (r) =>
              String(r.source_ref || '') === refKey ||
              cleanFormTitle(r.title).toLowerCase() === check.title.toLowerCase()
          );
          if (existingFormUpdate) {
            await admin
              .from('portal_updates')
              .update({
                title: check.title,
                status: 'published',
                priority: 36,
                published_at: nowIso,
                approved_by: actor,
                updated_at: nowIso,
              })
              .eq('id', existingFormUpdate.id);
          } else {
            await admin.from('portal_updates').insert({
              title: check.title,
              category: 'Portal Feature',
              status: 'published',
              priority: 36,
              is_auto_draft: true,
              source_ref: refKey,
              internal_notes: `Auto-generated for newly published form "${safeTitle}".`,
              published_at: nowIso,
              created_by: actor,
              approved_by: actor,
            });
          }
        }
      }
      return;
    }

    if (event.action === 'replace') {
      await ensurePrimaryPublished();
      const safeTitle = cleanFormTitle(event.formTitle).slice(0, 88);
      const updateText = `Updated ${safeTitle} (v${event.version}) is now available for online download. No login required.`;
      const check = validatePublicAnnouncementTitle(updateText);
      if (!check.ok) return;

      const refKey = `medical_form:update:${event.formId}`;
      const existingUpdateRow = rows.find((r) => String(r.source_ref || '') === refKey);
      const dupTitleRow = rows.find(
        (r) =>
          cleanFormTitle(r.title).toLowerCase() === check.title.toLowerCase() &&
          (!existingUpdateRow || r.id !== existingUpdateRow.id)
      );

      if (existingUpdateRow && !dupTitleRow) {
        await admin
          .from('portal_updates')
          .update({
            title: check.title,
            category: 'Portal Feature',
            status: 'published',
            priority: 38,
            published_at: nowIso,
            approved_by: actor,
            updated_at: nowIso,
          })
          .eq('id', existingUpdateRow.id);
      } else if (!existingUpdateRow && !dupTitleRow) {
        await admin.from('portal_updates').insert({
          title: check.title,
          category: 'Portal Feature',
          status: 'published',
          priority: 38,
          is_auto_draft: true,
          source_ref: refKey,
          internal_notes: `Auto-generated when "${safeTitle}" PDF was updated to v${event.version}.`,
          published_at: nowIso,
          created_by: actor,
          approved_by: actor,
        });
      }
      return;
    }

    if (event.action === 'unpublish' || event.action === 'delete') {
      await admin
        .from('portal_updates')
        .update({
          status: 'hidden',
          updated_at: nowIso,
        })
        .in('source_ref', [
          `medical_form:item:${event.formId}`,
          `medical_form:update:${event.formId}`,
        ]);
    }
  } catch {
    // Non-fatal: form operation should not fail if portal_updates table hasn't been set up yet
  }
}

export function attachMedicalFormsServer(app: Express, deps: MedicalFormsDeps) {
  const {
    getSupabaseEnv,
    createAdminClient,
    requireSupabaseAuth,
    requireAdminRole,
    setNoStore,
    logAdminAudit,
  } = deps;

  // ---------- 1. PUBLIC LIST OF PUBLISHED BLANK MEDICAL CLAIM FORMS ----------
  app.get('/api/public/medical-forms', setNoStore, async (_req: Request, res: Response) => {
    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.json({ ok: true, forms: [] });
      return;
    }

    try {
      const { data, error } = await admin
        .from('medical_claim_forms')
        .select(
          'id, title, description, file_name, file_size_bytes, version, download_count, display_order, published_at, created_at, updated_at'
        )
        .eq('status', 'published')
        .order('display_order', { ascending: true })
        .order('published_at', { ascending: false })
        .order('updated_at', { ascending: false });

      if (error) {
        if (isMissingFormsTableError(error)) {
          res.json({ ok: true, forms: [], migrationRequired: true });
          return;
        }
        throw error;
      }

      const forms = ((data || []) as RawMedicalFormRow[]).map(mapPublicFormRow);
      res.json({ ok: true, forms });
    } catch (err) {
      console.error('Public medical forms list error:', err);
      res.status(500).json({ error: 'Unable to load available medical claim forms.' });
    }
  });

  // ---------- 2. PUBLIC DOWNLOAD / PREVIEW STREAM FOR PUBLISHED PDF ONLY ----------
  app.get('/api/public/medical-forms/:id/file', setNoStore, async (req: Request, res: Response) => {
    const id = String(req.params.id || '').trim();
    if (!UUID_RE.test(id)) {
      res.status(400).json({ error: 'Invalid medical claim form ID.' });
      return;
    }

    const dispositionParam = String(req.query.disposition || 'attachment').toLowerCase();
    const disposition = dispositionParam === 'inline' ? 'inline' : 'attachment';

    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(503).json({ error: 'Document service is temporarily unavailable.' });
      return;
    }

    try {
      const { data: formRow, error: findErr } = await admin
        .from('medical_claim_forms')
        .select('*')
        .eq('id', id)
        .eq('status', 'published')
        .maybeSingle();

      if (findErr) {
        if (isMissingFormsTableError(findErr)) {
          res.status(404).json({ error: 'Medical claim forms service is not initialized yet.' });
          return;
        }
        throw findErr;
      }

      if (!formRow) {
        res.status(404).json({ error: 'Requested medical claim form is not available publicly.' });
        return;
      }

      const row = formRow as RawMedicalFormRow;
      const { data: fileBlob, error: dlErr } = await admin.storage
        .from(MEDICAL_FORMS_BUCKET_ID)
        .download(row.storage_path);

      if (dlErr || !fileBlob) {
        res.status(404).json({ error: 'Medical claim form PDF file could not be retrieved.' });
        return;
      }

      const arrayBuf = await fileBlob.arrayBuffer();
      const pdfBuffer = Buffer.from(arrayBuf);

      if (disposition === 'attachment') {
        try {
          const { error: rpcErr } = await admin.rpc('increment_medical_form_download', {
            p_form_id: id,
          });
          if (rpcErr) {
            await admin
              .from('medical_claim_forms')
              .update({ download_count: (Number(row.download_count) || 0) + 1 })
              .eq('id', id);
          }
        } catch {
          // Non-fatal: still serve the PDF to personnel
        }
      }

      const downloadName = sanitizePdfFileName(row.file_name, row.title);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader(
        'Content-Disposition',
        `${disposition}; filename="${downloadName}"; filename*=UTF-8''${encodeURIComponent(downloadName)}`
      );
      res.setHeader('Content-Length', String(pdfBuffer.length));
      res.send(pdfBuffer);
    } catch (err) {
      console.error('Public medical form file download error:', err);
      res.status(500).json({ error: 'Failed to download the medical claim form PDF.' });
    }
  });

  // ---------- 3. ADMIN-ONLY LIST ALL MEDICAL CLAIM FORMS ----------
  app.get(
    '/api/admin/medical-forms',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (_req: MedicalFormsAuthedRequest, res: Response) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Supabase service role is required for form management.' });
        return;
      }

      try {
        const { data, error } = await admin
          .from('medical_claim_forms')
          .select('*')
          .order('display_order', { ascending: true })
          .order('updated_at', { ascending: false });

        if (error) {
          if (isMissingFormsTableError(error)) {
            res.json({ ok: true, migrationRequired: true, forms: [] });
            return;
          }
          throw error;
        }

        const forms = ((data || []) as RawMedicalFormRow[]).map(mapAdminFormRow);
        res.json({ ok: true, migrationRequired: false, forms });
      } catch (err) {
        console.error('Admin medical forms fetch error:', err);
        res.status(500).json({ error: 'Failed to load medical claim forms.' });
      }
    }
  );

  // ---------- 4. ADMIN-ONLY SIGNED STAGING UPLOAD URL (FOR LARGE PDFs UP TO 10 MB ON SERVERLESS) ----------
  app.post(
    '/api/admin/medical-forms/upload-url',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: MedicalFormsAuthedRequest, res: Response) => {
      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Storage service is temporarily unavailable.' });
        return;
      }

      const rawFileName = String(req.body?.fileName || '').trim();
      const fileSize = Number(req.body?.fileSize || 0);
      const mimeType = String(req.body?.mimeType || '').trim().toLowerCase();
      const title = cleanFormTitle(req.body?.title || rawFileName);

      if (!rawFileName.toLowerCase().endsWith('.pdf')) {
        res.status(400).json({ error: 'Only .pdf files can be uploaded.' });
        return;
      }
      if (mimeType && mimeType !== 'application/pdf') {
        res.status(400).json({ error: 'Only application/pdf MIME type is accepted.' });
        return;
      }
      if (!Number.isFinite(fileSize) || fileSize < 64 || fileSize > MAX_MEDICAL_FORM_PDF_BYTES) {
        res.status(fileSize > MAX_MEDICAL_FORM_PDF_BYTES ? 413 : 400).json({
          error: 'PDF file size must be between 64 bytes and 10 MB.',
        });
        return;
      }
      if (SUSPICIOUS_FILENAME_OR_TITLE_RE.test(rawFileName) || SUSPICIOUS_FILENAME_OR_TITLE_RE.test(title)) {
        res.status(400).json({
          error:
            'Only blank official medical claim forms may be uploaded. Completed claims or personal documents are rejected.',
        });
        return;
      }

      try {
        await ensureMedicalFormsBucket(admin);
        const safeName = sanitizePdfFileName(rawFileName, title || 'Medical_Claim_Form');
        const uid = String(req.sbAuth?.uid || 'admin').replace(/[^a-f0-9-]/gi, '').slice(0, 64) || 'admin';
        const stagingPath = `staging/${uid}/${Date.now()}-${safeName}`;

        const { data, error } = await admin.storage
          .from(MEDICAL_FORMS_BUCKET_ID)
          .createSignedUploadUrl(stagingPath);

        if (error || !data?.signedUrl) {
          throw error || new Error('Failed to issue upload URL.');
        }

        res.json({
          ok: true,
          stagingPath,
          signedUrl: data.signedUrl,
          token: data.token,
        });
      } catch (err) {
        console.error('Create medical form upload URL error:', err);
        res.status(500).json({ error: 'Failed to initialize secure PDF upload.' });
      }
    }
  );

  // ---------- 5. ADMIN-ONLY CREATE OR REPLACE FORM VIA DIRECT OR STAGED UPLOAD ----------
  const handleCreateOrCompleteForm = async (req: MedicalFormsAuthedRequest, res: Response) => {
    const { url, serviceRoleKey } = getSupabaseEnv();
    const admin = createAdminClient(url, serviceRoleKey);
    if (!admin) {
      res.status(503).json({ error: 'Storage service is temporarily unavailable.' });
      return;
    }

    const actor = req.sbAuth?.profile?.username || 'admin';
    const replaceFormId = req.body?.replaceFormId ? String(req.body.replaceFormId).trim() : '';
    const stagingPath = req.body?.stagingPath ? String(req.body.stagingPath).trim() : '';
    const publishImmediately = Boolean(req.body?.publishImmediately);
    const title = cleanFormTitle(req.body?.title);
    const description = cleanFormDescription(req.body?.description);

    if (replaceFormId && !UUID_RE.test(replaceFormId)) {
      res.status(400).json({ error: 'Invalid form ID for PDF replacement.' });
      return;
    }

    let existingForm: RawMedicalFormRow | null = null;
    if (replaceFormId) {
      const { data: found, error: findErr } = await admin
        .from('medical_claim_forms')
        .select('*')
        .eq('id', replaceFormId)
        .maybeSingle();
      if (findErr) {
        if (isMissingFormsTableError(findErr)) {
          res.status(400).json({
            error: 'Please run the medical_claim_forms SQL migration first.',
            migrationRequired: true,
          });
          return;
        }
        res.status(500).json({ error: 'Failed to verify existing form record.' });
        return;
      }
      if (!found) {
        res.status(404).json({ error: 'Target medical claim form not found.' });
        return;
      }
      existingForm = found as RawMedicalFormRow;
    } else if (title.length < 2 || title.length > 140) {
      res.status(400).json({ error: 'Form name must be between 2 and 140 characters.' });
      return;
    }

    const effectiveTitle = existingForm ? cleanFormTitle(title || existingForm.title) : title;
    const rawFileName = String(req.body?.fileName || '').trim();
    const mimeType = String(req.body?.mimeType || '').trim();
    const safeFileName = sanitizePdfFileName(rawFileName, effectiveTitle);

    let pdfBuffer: Buffer | null = null;
    let stagedToCleanup = '';

    try {
      await ensureMedicalFormsBucket(admin);

      if (stagingPath) {
        const expectedUid =
          String(req.sbAuth?.uid || 'admin')
            .replace(/[^a-f0-9-]/gi, '')
            .slice(0, 64) || 'admin';
        if (
          !STAGING_PATH_RE.test(stagingPath) ||
          stagingPath.includes('..') ||
          !stagingPath.startsWith(`staging/${expectedUid}/`)
        ) {
          res.status(400).json({ error: 'Invalid staged PDF upload reference.' });
          return;
        }
        stagedToCleanup = stagingPath;
        const { data: dlBlob, error: dlErr } = await admin.storage
          .from(MEDICAL_FORMS_BUCKET_ID)
          .download(stagingPath);
        if (dlErr || !dlBlob) {
          res.status(400).json({ error: 'Uploaded staging PDF could not be retrieved for verification.' });
          return;
        }
        pdfBuffer = Buffer.from(await dlBlob.arrayBuffer());
      } else {
        pdfBuffer = parseBase64PdfBuffer(req.body?.fileBase64 || req.body?.fileDataUrl);
      }

      if (!pdfBuffer) {
        res.status(400).json({ error: 'Valid PDF file content is required.' });
        return;
      }

      const validation = validateBlankMedicalFormPdf({
        buffer: pdfBuffer,
        fileName: rawFileName || safeFileName,
        mimeType: mimeType || 'application/pdf',
        title: effectiveTitle,
      });

      if (!validation.ok) {
        res.status(validation.status).json({ error: validation.error });
        return;
      }

      const nowIso = new Date().toISOString();

      if (existingForm) {
        const nextVersion = Math.max(1, Number(existingForm.version) || 1) + 1;
        const finalPath = `forms/${existingForm.id}/v${nextVersion}-${Date.now()}-${safeFileName}`;

        const { error: upErr } = await admin.storage
          .from(MEDICAL_FORMS_BUCKET_ID)
          .upload(finalPath, pdfBuffer, {
            contentType: 'application/pdf',
            upsert: false,
          });
        if (upErr) throw upErr;

        const nextStatus = existingForm.status;
        const { data: updated, error: updErr } = await admin
          .from('medical_claim_forms')
          .update({
            file_name: safeFileName,
            storage_path: finalPath,
            file_size_bytes: pdfBuffer.length,
            version: nextVersion,
            published_at: nextStatus === 'published' ? nowIso : existingForm.published_at,
            updated_by: actor,
            updated_at: nowIso,
          })
          .eq('id', existingForm.id)
          .select('*')
          .single();

        if (updErr) {
          await admin.storage.from(MEDICAL_FORMS_BUCKET_ID).remove([finalPath]);
          throw updErr;
        }

        if (existingForm.storage_path && existingForm.storage_path !== finalPath) {
          await admin.storage.from(MEDICAL_FORMS_BUCKET_ID).remove([existingForm.storage_path]);
        }

        if (nextStatus === 'published') {
          await syncPortalUpdateForMedicalForms(admin, actor, {
            action: 'replace',
            formId: existingForm.id,
            formTitle: existingForm.title,
            version: nextVersion,
          });
        }

        await logAdminAudit?.({
          actorUsername: actor,
          action: 'Replace Medical Claim Form PDF',
          details: `Replaced PDF for "${existingForm.title}" (v${nextVersion}, ${safeFileName})`,
        });

        res.json({ ok: true, form: mapAdminFormRow(updated as RawMedicalFormRow) });
        return;
      }

      // Create new form entry
      const newFormId = crypto.randomUUID();
      const finalPath = `forms/${newFormId}/v1-${Date.now()}-${safeFileName}`;
      const status: MedicalClaimFormStatus = publishImmediately ? 'published' : 'draft';

      const { error: upErr } = await admin.storage
        .from(MEDICAL_FORMS_BUCKET_ID)
        .upload(finalPath, pdfBuffer, {
          contentType: 'application/pdf',
          upsert: false,
        });
      if (upErr) throw upErr;

      const { data: inserted, error: insErr } = await admin
        .from('medical_claim_forms')
        .insert({
          id: newFormId,
          title: effectiveTitle,
          description,
          file_name: safeFileName,
          storage_path: finalPath,
          file_size_bytes: pdfBuffer.length,
          mime_type: 'application/pdf',
          status,
          version: 1,
          download_count: 0,
          display_order: 10,
          published_at: status === 'published' ? nowIso : null,
          created_by: actor,
          updated_by: actor,
        })
        .select('*')
        .single();

      if (insErr) {
        await admin.storage.from(MEDICAL_FORMS_BUCKET_ID).remove([finalPath]);
        if (isMissingFormsTableError(insErr)) {
          res.status(400).json({
            error: 'Please run the medical_claim_forms SQL migration first.',
            migrationRequired: true,
          });
          return;
        }
        throw insErr;
      }

      if (status === 'published') {
        await syncPortalUpdateForMedicalForms(admin, actor, {
          action: 'publish',
          formId: newFormId,
          formTitle: effectiveTitle,
          version: 1,
        });
      }

      await logAdminAudit?.({
        actorUsername: actor,
        action: status === 'published' ? 'Upload & Publish Medical Claim Form' : 'Upload Medical Claim Form Draft',
        details: `"${effectiveTitle}" (${safeFileName}, ${Math.round(pdfBuffer.length / 1024)} KB)`,
      });

      res.status(201).json({ ok: true, form: mapAdminFormRow(inserted as RawMedicalFormRow) });
    } catch (err) {
      console.error('Medical claim form upload error:', err);
      res.status(500).json({ error: 'Failed to save medical claim form PDF.' });
    } finally {
      if (stagedToCleanup) {
        try {
          await admin.storage.from(MEDICAL_FORMS_BUCKET_ID).remove([stagedToCleanup]);
        } catch {
          // Ignore cleanup errors
        }
      }
    }
  };

  app.post(
    '/api/admin/medical-forms',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    handleCreateOrCompleteForm
  );

  app.post(
    '/api/admin/medical-forms/complete-upload',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    handleCreateOrCompleteForm
  );

  // ---------- 6. ADMIN-ONLY REPLACE PDF VIA DEDICATED ROUTE ----------
  app.post(
    '/api/admin/medical-forms/:id/replace',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: MedicalFormsAuthedRequest, res: Response) => {
      const id = String(req.params.id || '').trim();
      if (!UUID_RE.test(id)) {
        res.status(400).json({ error: 'Invalid medical claim form ID.' });
        return;
      }
      req.body = { ...(req.body || {}), replaceFormId: id };
      await handleCreateOrCompleteForm(req, res);
    }
  );

  // ---------- 7. ADMIN-ONLY UPDATE METADATA OR PUBLISH / UNPUBLISH ----------
  app.put(
    '/api/admin/medical-forms/:id',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: MedicalFormsAuthedRequest, res: Response) => {
      const id = String(req.params.id || '').trim();
      if (!UUID_RE.test(id)) {
        res.status(400).json({ error: 'Invalid medical claim form ID.' });
        return;
      }

      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Document service is temporarily unavailable.' });
        return;
      }

      const actor = req.sbAuth?.profile?.username || 'admin';

      try {
        const { data: existing, error: findErr } = await admin
          .from('medical_claim_forms')
          .select('*')
          .eq('id', id)
          .maybeSingle();

        if (findErr || !existing) {
          res.status(404).json({ error: 'Medical claim form not found.' });
          return;
        }

        const curr = existing as RawMedicalFormRow;
        let nextTitle = curr.title;
        if (req.body?.title !== undefined) {
          const cleaned = cleanFormTitle(req.body.title);
          if (cleaned.length < 2 || cleaned.length > 140) {
            res.status(400).json({ error: 'Form name must be between 2 and 140 characters.' });
            return;
          }
          if (SUSPICIOUS_FILENAME_OR_TITLE_RE.test(cleaned)) {
            res.status(400).json({
              error: 'Form title cannot reference completed claims or confidential records.',
            });
            return;
          }
          nextTitle = cleaned;
        }

        const nextDescription =
          req.body?.description !== undefined
            ? cleanFormDescription(req.body.description)
            : curr.description;

        let nextStatus = curr.status;
        if (req.body?.status !== undefined) {
          const reqStatus = String(req.body.status).trim();
          if (reqStatus !== 'draft' && reqStatus !== 'published') {
            res.status(400).json({ error: 'Invalid form status.' });
            return;
          }
          nextStatus = reqStatus;
        }

        const nextDisplayOrder =
          req.body?.displayOrder !== undefined && Number.isFinite(Number(req.body.displayOrder))
            ? Math.max(0, Math.min(9999, Math.trunc(Number(req.body.displayOrder))))
            : curr.display_order;

        const nowIso = new Date().toISOString();
        const nextPublishedAt =
          nextStatus === 'published'
            ? curr.status === 'published'
              ? curr.published_at || nowIso
              : nowIso
            : curr.published_at;

        const { data: updated, error: updErr } = await admin
          .from('medical_claim_forms')
          .update({
            title: nextTitle,
            description: nextDescription,
            status: nextStatus,
            display_order: nextDisplayOrder,
            published_at: nextPublishedAt,
            updated_by: actor,
            updated_at: nowIso,
          })
          .eq('id', id)
          .select('*')
          .single();

        if (updErr) throw updErr;

        if (nextStatus === 'published' && curr.status !== 'published') {
          await syncPortalUpdateForMedicalForms(admin, actor, {
            action: 'publish',
            formId: id,
            formTitle: nextTitle,
            version: curr.version,
          });
        } else if (nextStatus === 'draft' && curr.status === 'published') {
          await syncPortalUpdateForMedicalForms(admin, actor, {
            action: 'unpublish',
            formId: id,
            formTitle: nextTitle,
            version: curr.version,
          });
        }

        await logAdminAudit?.({
          actorUsername: actor,
          action:
            nextStatus !== curr.status
              ? nextStatus === 'published'
                ? 'Publish Medical Claim Form'
                : 'Unpublish Medical Claim Form'
              : 'Update Medical Claim Form Details',
          details: `"${nextTitle}" [${nextStatus}]`,
        });

        res.json({ ok: true, form: mapAdminFormRow(updated as RawMedicalFormRow) });
      } catch (err) {
        console.error('Update medical claim form error:', err);
        res.status(500).json({ error: 'Failed to update medical claim form.' });
      }
    }
  );

  // ---------- 8. ADMIN-ONLY PREVIEW / DOWNLOAD PRIVATE OR PUBLISHED PDF ----------
  app.get(
    '/api/admin/medical-forms/:id/file',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: MedicalFormsAuthedRequest, res: Response) => {
      const id = String(req.params.id || '').trim();
      if (!UUID_RE.test(id)) {
        res.status(400).json({ error: 'Invalid medical claim form ID.' });
        return;
      }

      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Document service is temporarily unavailable.' });
        return;
      }

      try {
        const { data: formRow, error: findErr } = await admin
          .from('medical_claim_forms')
          .select('*')
          .eq('id', id)
          .maybeSingle();

        if (findErr || !formRow) {
          res.status(404).json({ error: 'Medical claim form not found.' });
          return;
        }

        const row = formRow as RawMedicalFormRow;
        const { data: fileBlob, error: dlErr } = await admin.storage
          .from(MEDICAL_FORMS_BUCKET_ID)
          .download(row.storage_path);

        if (dlErr || !fileBlob) {
          res.status(404).json({ error: 'PDF file not found in storage.' });
          return;
        }

        const pdfBuffer = Buffer.from(await fileBlob.arrayBuffer());
        const fileName = sanitizePdfFileName(row.file_name, row.title);
        const disposition =
          String(req.query.disposition || 'inline').toLowerCase() === 'attachment'
            ? 'attachment'
            : 'inline';

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader(
          'Content-Disposition',
          `${disposition}; filename="${fileName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`
        );
        res.setHeader('Content-Length', String(pdfBuffer.length));
        res.send(pdfBuffer);
      } catch (err) {
        console.error('Admin medical form file fetch error:', err);
        res.status(500).json({ error: 'Failed to retrieve medical claim form PDF.' });
      }
    }
  );

  // ---------- 9. ADMIN-ONLY DELETE FORM & STORAGE FILE ----------
  app.delete(
    '/api/admin/medical-forms/:id',
    setNoStore,
    requireSupabaseAuth,
    requireAdminRole,
    async (req: MedicalFormsAuthedRequest, res: Response) => {
      const id = String(req.params.id || '').trim();
      if (!UUID_RE.test(id)) {
        res.status(400).json({ error: 'Invalid medical claim form ID.' });
        return;
      }

      const { url, serviceRoleKey } = getSupabaseEnv();
      const admin = createAdminClient(url, serviceRoleKey);
      if (!admin) {
        res.status(503).json({ error: 'Document service is temporarily unavailable.' });
        return;
      }

      const actor = req.sbAuth?.profile?.username || 'admin';

      try {
        const { data: existing } = await admin
          .from('medical_claim_forms')
          .select('*')
          .eq('id', id)
          .maybeSingle();

        if (!existing) {
          res.status(404).json({ error: 'Medical claim form not found.' });
          return;
        }

        const row = existing as RawMedicalFormRow;
        const { error: delErr } = await admin.from('medical_claim_forms').delete().eq('id', id);
        if (delErr) throw delErr;

        if (row.storage_path) {
          await admin.storage.from(MEDICAL_FORMS_BUCKET_ID).remove([row.storage_path]);
        }

        await syncPortalUpdateForMedicalForms(admin, actor, {
          action: 'delete',
          formId: id,
          formTitle: row.title,
          version: row.version,
        });

        await logAdminAudit?.({
          actorUsername: actor,
          action: 'Delete Medical Claim Form',
          details: `Deleted "${row.title}" (${row.file_name})`,
        });

        res.json({ ok: true });
      } catch (err) {
        console.error('Delete medical claim form error:', err);
        res.status(500).json({ error: 'Failed to delete medical claim form.' });
      }
    }
  );
}
