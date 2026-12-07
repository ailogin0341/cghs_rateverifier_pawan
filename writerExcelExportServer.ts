import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Express, NextFunction, Request, Response } from 'express';
import * as XLSX from 'xlsx';

export type WriterExcelBatchStatus = 'pending_confirmation' | 'confirmed';
export type WriterExportedClaimStatus = 'exported_pending' | 'confirmed';

export interface AcceptedExportClaimRow {
  claimId: string;
  applicationId: string;
  itemId: string;
  cisfNo: string;
  rank: string;
  personnelName: string;
  hospitalName: string;
  patientRelation: string;
  amountClaimed: number;
  acceptedOrderTs: number;
}

export interface WriterExcelExportBatchRecord {
  id: string;
  batchCode: string;
  status: WriterExcelBatchStatus;
  recordCount: number;
  totalAmount: number;
  claimIds: string[];
  exportedBy: string;
  exportedAt: string;
  confirmedBy: string | null;
  confirmedAt: string | null;
}

export interface WriterExcelExportClaimRecord {
  claimId: string;
  applicationId: string;
  itemId: string;
  batchId: string;
  cisfNo: string;
  rank: string;
  personnelName: string;
  hospitalName: string;
  patientRelation: string;
  amountClaimed: number;
  importStatus: WriterExportedClaimStatus;
  exportedAt: string;
  confirmedAt: string | null;
  confirmedBy: string | null;
}

interface AuthedUserContext {
  uid: string;
  profile: {
    username: string;
    fullName: string;
    role: 'admin' | 'user' | 'writer';
    status: string;
  };
  client: SupabaseClient;
}

interface AuthedReq extends Request {
  sbAuth?: AuthedUserContext;
}

interface AttachWriterExcelExportDeps {
  getSupabaseEnv: () => { url: string; anonKey: string; serviceRoleKey: string };
  createAdminClient: (url: string, serviceRoleKey: string) => SupabaseClient | null;
  requireSupabaseAuth: (req: Request, res: Response, next: NextFunction) => Promise<void> | void;
  requireUnitStaffRole: (req: Request, res: Response, next: NextFunction) => void;
}

const WRITER_CLAIM_WORK_PREFIX = '__writer_claim__::';
const WRITER_CLAIM_ITEMS_WORK_PREFIX = '__writer_claim_items__::';
const WRITER_EXPORT_BATCH_WORK_PREFIX = '__writer_export_batch__::';
const WRITER_EXPORT_CLAIM_WORK_PREFIX = '__writer_export_claim__::';

let fallbackBatchLockTail: Promise<void> = Promise.resolve();

async function runWithExportBatchLock<T>(task: () => Promise<T>): Promise<T> {
  const prev = fallbackBatchLockTail;
  let release!: () => void;
  fallbackBatchLockTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    return await task();
  } finally {
    release();
  }
}

function roundTwo(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.round(val * 100) / 100;
}

function safeTimestamp(raw: unknown): number {
  if (!raw) return 0;
  const ms = new Date(String(raw)).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function isSchemaOrRpcMissingError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = String((err as { code?: unknown }).code || '').toUpperCase();
  const msg = String((err as { message?: unknown }).message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === '42883' ||
    code === '42703' ||
    code === 'PGRST202' ||
    code === 'PGRST204' ||
    code === 'PGRST205' ||
    msg.includes('could not find the table') ||
    msg.includes('could not find the function') ||
    msg.includes('could not find the column') ||
    (msg.includes('relation') && msg.includes('does not exist')) ||
    (msg.includes('function') && msg.includes('does not exist')) ||
    (msg.includes('column') && msg.includes('does not exist')) ||
    msg.includes('schema cache')
  );
}

function summarizeErrorForLog(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    const msg = (err as { message?: unknown }).message;
    if (msg) return `${code ? `[${String(code)}] ` : ''}${String(msg)}`;
  }
  return String(err || 'Unknown error');
}

async function writeAuditLogBestEffort(
  db: SupabaseClient,
  entry: {
    user_id: string;
    username: string;
    action: string;
    details: string;
    device: string;
  }
): Promise<void> {
  try {
    await db.from('audit_logs').insert(entry);
  } catch {
    // non-fatal audit log write
  }
}

function formatExportPersistenceError(
  err: unknown,
  fallbackMessage: string
): { status: number; error: string } {
  if (!err || typeof err !== 'object') {
    return { status: 500, error: fallbackMessage };
  }
  const code = String((err as { code?: unknown }).code || '').toUpperCase();
  const msg = String((err as { message?: unknown }).message || '');
  const lower = msg.toLowerCase();

  if (isSchemaOrRpcMissingError(err)) {
    return {
      status: 503,
      error:
        'Master Excel export database tables or RPC functions are missing in Supabase. Please execute the SQL migration first.',
    };
  }

  if (code === '42501' || lower.includes('access denied') || lower.includes('row-level security')) {
    return {
      status: 403,
      error: 'Access denied: active Admin or Unit User privileges are required.',
    };
  }

  if (code === '23505' || lower.includes('pending_confirmation')) {
    return {
      status: 409,
      error:
        'An unconfirmed export batch is already pending confirmation. Please re-download it or confirm it before creating a new batch.',
    };
  }

  if (code === 'P0001' || code === '22023') {
    return {
      status: 400,
      error: msg || fallbackMessage,
    };
  }

  return {
    status: 500,
    error: fallbackMessage,
  };
}

export function buildAcceptedClaimsWorkbookBuffer(
  rows: Array<{
    cisfNo: string;
    rank: string;
    personnelName: string;
    hospitalName: string;
    patientRelation: string;
    amountClaimed: number;
  }>
): Buffer {
  const ws: XLSX.WorkSheet = {};

  const headers = [
    'CISF No',
    'Rank',
    'Name',
    'Name of Hospital/Laboratory',
    'Patient Name & Relation',
    'Amount',
  ];

  for (let c = 0; c < headers.length; c += 1) {
    const addr = XLSX.utils.encode_cell({ r: 0, c });
    ws[addr] = { t: 's', v: headers[c] };
  }

  for (let i = 0; i < rows.length; i += 1) {
    const r = i + 1;
    const item = rows[i];

    // Column A: CISF No as strict text format preserving leading zeros
    ws[XLSX.utils.encode_cell({ r, c: 0 })] = {
      t: 's',
      v: String(item.cisfNo || '').trim(),
      z: '@',
    };

    // Column B: Rank
    ws[XLSX.utils.encode_cell({ r, c: 1 })] = {
      t: 's',
      v: String(item.rank || '').trim(),
    };

    // Column C: Name
    ws[XLSX.utils.encode_cell({ r, c: 2 })] = {
      t: 's',
      v: String(item.personnelName || '').trim(),
    };

    // Column D: Name of Hospital/Laboratory
    ws[XLSX.utils.encode_cell({ r, c: 3 })] = {
      t: 's',
      v: String(item.hospitalName || '').trim(),
    };

    // Column E: Patient Name & Relation
    ws[XLSX.utils.encode_cell({ r, c: 4 })] = {
      t: 's',
      v: String(item.patientRelation || '').trim(),
    };

    // Column F: Amount as numeric value with two decimal places
    const numericAmount = roundTwo(Number(item.amountClaimed) || 0);
    ws[XLSX.utils.encode_cell({ r, c: 5 })] = {
      t: 'n',
      v: numericAmount,
      z: '0.00',
    };
  }

  ws['!ref'] = XLSX.utils.encode_range({
    s: { r: 0, c: 0 },
    e: { r: rows.length, c: 5 },
  });
  ws['!cols'] = [
    { wch: 15 },
    { wch: 14 },
    { wch: 26 },
    { wch: 36 },
    { wch: 26 },
    { wch: 14 },
  ];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Accepted Claims');

  const out = XLSX.write(wb, {
    type: 'buffer',
    bookType: 'xlsx',
    cellStyles: false,
  }) as Buffer;

  return Buffer.isBuffer(out) ? out : Buffer.from(out);
}

function extractAcceptedClaimItemsFromApp(
  appRow: Record<string, unknown>
): AcceptedExportClaimRow[] {
  const status = String(appRow.status || '');
  if (status !== 'Accepted') return [];

  const appId = String(appRow.id || '').trim();
  if (!appId) return [];

  const acceptedOrderTs =
    safeTimestamp(appRow.reviewed_at ?? appRow.reviewedAt) ||
    safeTimestamp(appRow.forwarded_at ?? appRow.forwardedAt) ||
    safeTimestamp(appRow.created_at ?? appRow.createdAt);

  const rawColItems = Array.isArray(appRow.claim_items ?? appRow.claimItems)
    ? ((appRow.claim_items ?? appRow.claimItems) as Array<Record<string, unknown>>)
    : [];
  const sourceItems =
    rawColItems.length > 0
      ? rawColItems
      : [
          {
            id: `${appId}-1`,
            cisfNo: appRow.cisf_no ?? appRow.cisfNo,
            rank: appRow.rank,
            personnelName: appRow.personnel_name ?? appRow.personnelName,
            hospitalName: appRow.hospital_name ?? appRow.hospitalName,
            patientRelation: appRow.patient_relation ?? appRow.patientRelation,
            amountClaimed: appRow.amount_claimed ?? appRow.amountClaimed,
          },
        ];

  const out: AcceptedExportClaimRow[] = [];
  const seenItemKeys = new Set<string>();

  for (let i = 0; i < sourceItems.length; i += 1) {
    const it = sourceItems[i];
    if (!it || typeof it !== 'object') continue;
    let itemId = String(it.id || `${appId}-${i + 1}`).trim();
    if (!itemId) itemId = `${appId}-${i + 1}`;
    let claimId = `${appId}::${itemId}`;
    if (seenItemKeys.has(claimId)) {
      itemId = `${itemId}-${i + 1}`;
      claimId = `${appId}::${itemId}`;
    }
    seenItemKeys.add(claimId);

    const cisfNo = String(it.cisfNo ?? it.cisf_no ?? '').trim();
    const personnelName = String(it.personnelName ?? it.personnel_name ?? '').trim();
    const hospitalName = String(it.hospitalName ?? it.hospital_name ?? '').trim();
    if (!cisfNo && !personnelName && !hospitalName) continue;

    out.push({
      claimId,
      applicationId: appId,
      itemId,
      cisfNo,
      rank: String(it.rank || '').trim(),
      personnelName,
      hospitalName,
      patientRelation:
        String(it.patientRelation ?? it.patient_relation ?? 'Self').trim() || 'Self',
      amountClaimed: roundTwo(Number(it.amountClaimed ?? it.amount_claimed) || 0),
      acceptedOrderTs,
    });
  }

  return out;
}

async function hydrateFallbackClaimItems(
  client: SupabaseClient,
  appRows: Array<Record<string, unknown>>
): Promise<void> {
  const needApps = appRows.filter((row) => {
    const existingItems = row.claim_items ?? row.claimItems;
    return (!Array.isArray(existingItems) || existingItems.length === 0) && String(row.id || '').trim() !== '';
  });
  if (needApps.length === 0) return;

  try {
    const workIds = needApps.map(
      (row) => `${WRITER_CLAIM_ITEMS_WORK_PREFIX}${String(row.id || '').trim()}`
    );
    const itemsByAppId = new Map<string, unknown[]>();
    for (let i = 0; i < workIds.length; i += 200) {
      const { data, error } = await client
        .from('user_work')
        .select('id, content')
        .in('id', workIds.slice(i, i + 200));
      if (error || !Array.isArray(data)) continue;
      for (const w of data as Array<{ id?: string; content?: Record<string, unknown> }>) {
        const wId = String(w.id || '');
        const appId = wId.startsWith(WRITER_CLAIM_ITEMS_WORK_PREFIX)
          ? wId.slice(WRITER_CLAIM_ITEMS_WORK_PREFIX.length)
          : '';
        if (appId && w.content && Array.isArray(w.content.claimItems)) {
          itemsByAppId.set(appId, w.content.claimItems);
        }
      }
    }
    for (const app of needApps) {
      const found = itemsByAppId.get(String(app.id || '').trim());
      if (found && found.length > 0) {
        app.claim_items = found;
      }
    }
  } catch {
    // non-fatal hydration fallback
  }
}

async function fetchAllAcceptedClaimRows(
  client: SupabaseClient
): Promise<AcceptedExportClaimRow[]> {
  let appRows: Array<Record<string, unknown>> = [];

  const { data: tableApps, error: tableErr } = await client
    .from('writer_claims')
    .select('*')
    .eq('status', 'Accepted');

  if (!tableErr) {
    appRows = (tableApps || []) as Array<Record<string, unknown>>;
  } else if (isSchemaOrRpcMissingError(tableErr)) {
    const { data: workRows, error: workErr } = await client
      .from('user_work')
      .select('id, content, updated_at')
      .like('id', `${WRITER_CLAIM_WORK_PREFIX}%`);
    if (workErr) throw workErr;
    for (const w of (workRows || []) as Array<{ id?: string; content?: unknown }>) {
      if (!w.content || typeof w.content !== 'object') continue;
      const c = w.content as Record<string, unknown>;
      if (String(c.status || '') === 'Accepted') {
        const wKey = String(w.id || '');
        const fallbackId = wKey.startsWith(WRITER_CLAIM_WORK_PREFIX)
          ? wKey.slice(WRITER_CLAIM_WORK_PREFIX.length)
          : '';
        appRows.push(!c.id && fallbackId ? { ...c, id: fallbackId } : c);
      }
    }
  } else {
    throw tableErr;
  }

  await hydrateFallbackClaimItems(client, appRows);

  const allClaims: AcceptedExportClaimRow[] = [];
  for (const app of appRows) {
    allClaims.push(...extractAcceptedClaimItemsFromApp(app));
  }

  allClaims.sort((a, b) => {
    if (a.acceptedOrderTs !== b.acceptedOrderTs) return a.acceptedOrderTs - b.acceptedOrderTs;
    return a.claimId.localeCompare(b.claimId);
  });

  return allClaims;
}

function mapBatchRow(raw: Record<string, unknown>): WriterExcelExportBatchRecord {
  const claimIdsRaw = raw.claim_ids ?? raw.claimIds;
  const claimIds = Array.isArray(claimIdsRaw)
    ? claimIdsRaw.map((id) => String(id || '')).filter(Boolean)
    : [];
  const status: WriterExcelBatchStatus =
    String(raw.status || '') === 'confirmed' ? 'confirmed' : 'pending_confirmation';

  return {
    id: String(raw.id || ''),
    batchCode: String(raw.batch_code ?? raw.batchCode ?? raw.id ?? ''),
    status,
    recordCount: Math.max(0, Number(raw.record_count ?? raw.recordCount ?? claimIds.length) || 0),
    totalAmount: roundTwo(Number(raw.total_amount ?? raw.totalAmount) || 0),
    claimIds,
    exportedBy: String(raw.exported_by ?? raw.exportedBy ?? ''),
    exportedAt: String(
      raw.exported_at ?? raw.exportedAt ?? raw.created_at ?? new Date().toISOString()
    ),
    confirmedBy: (raw.confirmed_by ?? raw.confirmedBy ?? null) as string | null,
    confirmedAt: (raw.confirmed_at ?? raw.confirmedAt ?? null) as string | null,
  };
}

function mapExportedClaimRow(raw: Record<string, unknown>): WriterExcelExportClaimRecord {
  const importStatus: WriterExportedClaimStatus =
    String(raw.import_status ?? raw.importStatus ?? '') === 'confirmed'
      ? 'confirmed'
      : 'exported_pending';

  return {
    claimId: String(raw.claim_id ?? raw.claimId ?? ''),
    applicationId: String(raw.application_id ?? raw.applicationId ?? ''),
    itemId: String(raw.item_id ?? raw.itemId ?? ''),
    batchId: String(raw.batch_id ?? raw.batchId ?? ''),
    cisfNo: String(raw.cisf_no ?? raw.cisfNo ?? ''),
    rank: String(raw.rank || ''),
    personnelName: String(raw.personnel_name ?? raw.personnelName ?? ''),
    hospitalName: String(raw.hospital_name ?? raw.hospitalName ?? ''),
    patientRelation: String(raw.patient_relation ?? raw.patientRelation ?? 'Self'),
    amountClaimed: roundTwo(Number(raw.amount_claimed ?? raw.amountClaimed) || 0),
    importStatus,
    exportedAt: String(raw.exported_at ?? raw.exportedAt ?? new Date().toISOString()),
    confirmedAt: (raw.confirmed_at ?? raw.confirmedAt ?? null) as string | null,
    confirmedBy: (raw.confirmed_by ?? raw.confirmedBy ?? null) as string | null,
  };
}

async function loadExportBatchesAndClaims(client: SupabaseClient): Promise<{
  batches: WriterExcelExportBatchRecord[];
  exportedClaims: WriterExcelExportClaimRecord[];
  tablesAvailable: boolean;
}> {
  const [batchRes, claimRes] = await Promise.all([
    client.from('writer_export_batches').select('*').order('exported_at', { ascending: false }),
    client.from('writer_exported_claims').select('*'),
  ]);

  if (!batchRes.error && !claimRes.error) {
    const batches = ((batchRes.data || []) as Array<Record<string, unknown>>).map(mapBatchRow);
    const exportedClaims = ((claimRes.data || []) as Array<Record<string, unknown>>).map(
      mapExportedClaimRow
    );
    return { batches, exportedClaims, tablesAvailable: true };
  }

  if (batchRes.error && !isSchemaOrRpcMissingError(batchRes.error)) {
    throw batchRes.error;
  }
  if (claimRes.error && !isSchemaOrRpcMissingError(claimRes.error)) {
    throw claimRes.error;
  }

  // Fallback to user_work when writer_export_batches / writer_exported_claims tables haven't been migrated yet
  const [workBatchRes, workClaimRes] = await Promise.all([
    client
      .from('user_work')
      .select('id, content, updated_at')
      .like('id', `${WRITER_EXPORT_BATCH_WORK_PREFIX}%`),
    client
      .from('user_work')
      .select('id, content, updated_at')
      .like('id', `${WRITER_EXPORT_CLAIM_WORK_PREFIX}%`),
  ]);

  if (workBatchRes.error) throw workBatchRes.error;
  if (workClaimRes.error) throw workClaimRes.error;

  const batches = ((workBatchRes.data || []) as Array<{ content?: unknown }>)
    .filter((row) => row.content && typeof row.content === 'object')
    .map((row) => mapBatchRow(row.content as Record<string, unknown>))
    .filter((b) => Boolean(b.id))
    .sort((a, b) => safeTimestamp(b.exportedAt) - safeTimestamp(a.exportedAt));

  const exportedClaims = ((workClaimRes.data || []) as Array<{ content?: unknown }>)
    .filter((row) => row.content && typeof row.content === 'object')
    .map((row) => mapExportedClaimRow(row.content as Record<string, unknown>))
    .filter((c) => Boolean(c.claimId));

  return { batches, exportedClaims, tablesAvailable: false };
}

function computeExportSnapshot(
  acceptedClaims: AcceptedExportClaimRow[],
  batches: WriterExcelExportBatchRecord[],
  exportedClaims: WriterExcelExportClaimRecord[]
) {
  const exportedMap = new Map<string, WriterExcelExportClaimRecord>();
  for (const ec of exportedClaims) {
    exportedMap.set(ec.claimId, ec);
  }

  const activeUnconfirmedBatch =
    batches.find((b) => b.status === 'pending_confirmation') || null;

  let alreadyImported = 0;
  const unexportedClaims: AcceptedExportClaimRow[] = [];

  for (const claim of acceptedClaims) {
    const rec = exportedMap.get(claim.claimId);
    if (rec?.importStatus === 'confirmed') {
      alreadyImported += 1;
    } else if (!rec) {
      unexportedClaims.push(claim);
    }
  }

  const totalAccepted = acceptedClaims.length;
  const newPendingImport = Math.max(0, totalAccepted - alreadyImported);
  const unexportedReadyAmount = roundTwo(
    unexportedClaims.reduce((sum, item) => sum + item.amountClaimed, 0)
  );

  return {
    summary: {
      totalAccepted,
      alreadyImported,
      newPendingImport,
      unexportedReadyCount: unexportedClaims.length,
      unexportedReadyAmount,
    },
    activeUnconfirmedBatch,
    unexportedClaims,
    history: batches,
  };
}

async function loadAuthoritativeSnapshot(client: SupabaseClient) {
  const [acceptedClaims, store] = await Promise.all([
    fetchAllAcceptedClaimRows(client),
    loadExportBatchesAndClaims(client),
  ]);
  return {
    ...computeExportSnapshot(acceptedClaims, store.batches, store.exportedClaims),
    store,
  };
}

export function attachWriterExcelExportServer(
  app: Express,
  deps: AttachWriterExcelExportDeps
) {
  const getDbClient = (req: AuthedReq) => {
    const { url, serviceRoleKey } = deps.getSupabaseEnv();
    const admin = deps.createAdminClient(url, serviceRoleKey);
    return admin || req.sbAuth!.client;
  };

  // GET summary counters, active unconfirmed batch, and export history from Supabase (with user_work schema fallback)
  app.get(
    '/api/writer/claims/export-summary',
    deps.requireSupabaseAuth,
    deps.requireUnitStaffRole,
    async (req: Request, res: Response) => {
      try {
        const db = getDbClient(req as AuthedReq);
        const snapshot = await loadAuthoritativeSnapshot(db);
        res.json({
          ok: true,
          summary: snapshot.summary,
          activeUnconfirmedBatch: snapshot.activeUnconfirmedBatch,
          history: snapshot.history,
        });
      } catch (err) {
        console.error('Writer Excel export summary error:', summarizeErrorForLog(err));
        const formatted = formatExportPersistenceError(
          err,
          'Unable to load Master Excel export status from Supabase.'
        );
        res.status(formatted.status).json({ error: formatted.error });
      }
    }
  );

  // POST atomically create a new non-overlapping export batch in Supabase via RPC (with user_work fallback)
  app.post(
    '/api/writer/claims/export-batch',
    deps.requireSupabaseAuth,
    deps.requireUnitStaffRole,
    async (req: Request, res: Response) => {
      const authedReq = req as AuthedReq;
      const auth = authedReq.sbAuth!;
      try {
        const db = getDbClient(authedReq);
        const nowIso = new Date().toISOString();
        const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
        const batchId = `exp_${Date.now()}_${rand.toLowerCase()}`;
        const batchCode = `EXP-${nowIso.slice(0, 10).replace(/-/g, '')}-${rand.slice(0, 4)}`;

        const { data: rpcData, error: rpcErr } = await db.rpc(
          'create_writer_excel_export_batch',
          {
            p_batch_id: batchId,
            p_batch_code: batchCode,
            p_exported_by: auth.profile.username,
            p_exported_by_user_id: auth.uid,
          }
        );

        if (!rpcErr) {
          const rpcResult = (rpcData || {}) as {
            ok?: boolean;
            code?: string;
            error?: string;
            batch?: Record<string, unknown>;
          };

          const snapshot = await loadAuthoritativeSnapshot(db);

          if (rpcResult.ok !== true || !rpcResult.batch) {
            const status =
              rpcResult.code === 'PENDING_BATCH_EXISTS'
                ? 409
                : rpcResult.code === 'NO_NEW_CLAIMS'
                  ? 400
                  : 500;
            res.status(status).json({
              error: rpcResult.error || 'Failed to create Master Excel export batch in Supabase.',
              summary: snapshot.summary,
              activeUnconfirmedBatch: snapshot.activeUnconfirmedBatch,
              history: snapshot.history,
            });
            return;
          }

          const batchRecord = mapBatchRow(rpcResult.batch);

          await writeAuditLogBestEffort(db, {
            user_id: auth.uid,
            username: auth.profile.username,
            action: 'WRITER_EXCEL_EXPORT_BATCH',
            details: `Created Master Excel export batch ${batchRecord.batchCode} (${batchRecord.recordCount} accepted claim${batchRecord.recordCount === 1 ? '' : 's'}, INR ${batchRecord.totalAmount.toFixed(2)})`,
            device: 'Web Browser',
          });

          res.json({
            ok: true,
            batch: batchRecord,
            summary: snapshot.summary,
            activeUnconfirmedBatch: snapshot.activeUnconfirmedBatch,
            history: snapshot.history,
          });
          return;
        }

        if (!isSchemaOrRpcMissingError(rpcErr)) {
          throw rpcErr;
        }

        // Schema/RPC fallback path (tables without RPC, or user_work fallback)
        const outcome = await runWithExportBatchLock(async () => {
          const snapshot = await loadAuthoritativeSnapshot(db);

          if (snapshot.activeUnconfirmedBatch) {
            return {
              status: 409 as const,
              body: {
                error:
                  'An unconfirmed export batch is already pending confirmation. Please re-download it or confirm it before creating a new batch.',
                summary: snapshot.summary,
                activeUnconfirmedBatch: snapshot.activeUnconfirmedBatch,
                history: snapshot.history,
              },
            };
          }

          if (snapshot.unexportedClaims.length === 0) {
            return {
              status: 400 as const,
              body: {
                error: 'No new accepted claims are pending export.',
                summary: snapshot.summary,
                activeUnconfirmedBatch: snapshot.activeUnconfirmedBatch,
                history: snapshot.history,
              },
            };
          }

          const selectedClaims = snapshot.unexportedClaims;
          const claimIds = selectedClaims.map((c) => c.claimId);
          const totalAmount = roundTwo(
            selectedClaims.reduce((sum, item) => sum + item.amountClaimed, 0)
          );

          const batchRecord: WriterExcelExportBatchRecord = {
            id: batchId,
            batchCode,
            status: 'pending_confirmation',
            recordCount: selectedClaims.length,
            totalAmount,
            claimIds,
            exportedBy: auth.profile.username,
            exportedAt: nowIso,
            confirmedBy: null,
            confirmedAt: null,
          };

          if (snapshot.store.tablesAvailable) {
            const { error: insBatchErr } = await db.from('writer_export_batches').insert({
              id: batchId,
              batch_code: batchCode,
              status: 'pending_confirmation',
              record_count: selectedClaims.length,
              total_amount: totalAmount,
              claim_ids: claimIds,
              exported_by: auth.profile.username,
              exported_by_user_id: auth.uid,
              exported_at: nowIso,
              updated_at: nowIso,
            });
            if (insBatchErr) throw insBatchErr;

            const claimPayload = selectedClaims.map((c) => ({
              claim_id: c.claimId,
              application_id: c.applicationId,
              item_id: c.itemId,
              batch_id: batchId,
              cisf_no: c.cisfNo,
              rank: c.rank,
              personnel_name: c.personnelName,
              hospital_name: c.hospitalName,
              patient_relation: c.patientRelation,
              amount_claimed: c.amountClaimed,
              import_status: 'exported_pending',
              exported_at: nowIso,
              updated_at: nowIso,
            }));
            for (let i = 0; i < claimPayload.length; i += 200) {
              const { error: insClaimsErr } = await db
                .from('writer_exported_claims')
                .insert(claimPayload.slice(i, i + 200));
              if (insClaimsErr) throw insClaimsErr;
            }
          } else {
            const { error: workBatchErr } = await db.from('user_work').upsert(
              {
                id: `${WRITER_EXPORT_BATCH_WORK_PREFIX}${batchId}`,
                user_id: auth.uid,
                title: batchCode,
                content: batchRecord,
                updated_at: nowIso,
              },
              { onConflict: 'id' }
            );
            if (workBatchErr) throw workBatchErr;

            const workClaims = selectedClaims.map((c) => {
              const claimRecord: WriterExcelExportClaimRecord = {
                claimId: c.claimId,
                applicationId: c.applicationId,
                itemId: c.itemId,
                batchId,
                cisfNo: c.cisfNo,
                rank: c.rank,
                personnelName: c.personnelName,
                hospitalName: c.hospitalName,
                patientRelation: c.patientRelation,
                amountClaimed: c.amountClaimed,
                importStatus: 'exported_pending',
                exportedAt: nowIso,
                confirmedAt: null,
                confirmedBy: null,
              };
              return {
                id: `${WRITER_EXPORT_CLAIM_WORK_PREFIX}${c.claimId}`,
                user_id: auth.uid,
                title: `${batchCode} · ${c.cisfNo}`,
                content: claimRecord,
                updated_at: nowIso,
              };
            });
            for (let i = 0; i < workClaims.length; i += 200) {
              const { error: workClaimErr } = await db
                .from('user_work')
                .upsert(workClaims.slice(i, i + 200), { onConflict: 'id' });
              if (workClaimErr) throw workClaimErr;
            }
          }

          await writeAuditLogBestEffort(db, {
            user_id: auth.uid,
            username: auth.profile.username,
            action: 'WRITER_EXCEL_EXPORT_BATCH',
            details: `Created Master Excel export batch ${batchRecord.batchCode} (${batchRecord.recordCount} accepted claim${batchRecord.recordCount === 1 ? '' : 's'}, INR ${batchRecord.totalAmount.toFixed(2)})`,
            device: 'Web Browser',
          });

          const nextSnapshot = await loadAuthoritativeSnapshot(db);
          return {
            status: 200 as const,
            body: {
              ok: true,
              batch: batchRecord,
              summary: nextSnapshot.summary,
              activeUnconfirmedBatch: nextSnapshot.activeUnconfirmedBatch,
              history: nextSnapshot.history,
            },
          };
        });

        res.status(outcome.status).json(outcome.body);
      } catch (err) {
        console.error('Create Master Excel export batch error:', summarizeErrorForLog(err));
        const formatted = formatExportPersistenceError(
          err,
          'Database persistence failed while creating the Master Excel export batch.'
        );
        res.status(formatted.status).json({ error: formatted.error });
      }
    }
  );

  // GET generate and stream .xlsx on demand for an unconfirmed batch
  app.get(
    '/api/writer/claims/export-batches/:batchId/download',
    deps.requireSupabaseAuth,
    deps.requireUnitStaffRole,
    async (req: Request, res: Response) => {
      const authedReq = req as AuthedReq;
      const auth = authedReq.sbAuth!;
      const batchId = String(req.params.batchId || '').trim();
      if (!/^[a-zA-Z0-9_-]{4,80}$/.test(batchId)) {
        res.status(400).json({ error: 'Invalid export batch ID.' });
        return;
      }

      try {
        const db = getDbClient(authedReq);
        const store = await loadExportBatchesAndClaims(db);
        const batch = store.batches.find((b) => b.id === batchId);

        if (!batch) {
          res.status(404).json({ error: 'Export batch not found.' });
          return;
        }
        if (batch.status !== 'pending_confirmation') {
          res.status(400).json({
            error:
              'This batch has already been confirmed as imported into Master Excel. Only unconfirmed batches can be downloaded again.',
          });
          return;
        }

        const claimOrderMap = new Map<string, number>();
        batch.claimIds.forEach((cid, idx) => claimOrderMap.set(cid, idx));

        const batchClaims = store.exportedClaims
          .filter((c) => c.batchId === batchId)
          .sort((a, b) => {
            const oa = claimOrderMap.get(a.claimId) ?? Number.MAX_SAFE_INTEGER;
            const ob = claimOrderMap.get(b.claimId) ?? Number.MAX_SAFE_INTEGER;
            return oa - ob;
          });

        if (batchClaims.length === 0) {
          res.status(404).json({ error: 'No claim records found in this export batch.' });
          return;
        }

        const xlsxBuffer = buildAcceptedClaimsWorkbookBuffer(batchClaims);
        const safeBatchCode = batch.batchCode.replace(/[^a-zA-Z0-9_-]/g, '') || batchId;

        await writeAuditLogBestEffort(db, {
          user_id: auth.uid,
          username: auth.profile.username,
          action: 'WRITER_EXCEL_DOWNLOAD',
          details: `Downloaded on-demand Excel file for batch ${batch.batchCode} (${batchClaims.length} claim${batchClaims.length === 1 ? '' : 's'})`,
          device: 'Web Browser',
        });

        res.setHeader(
          'Content-Type',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        );
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="cisf-accepted-claims-${safeBatchCode}.xlsx"`
        );
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        res.send(xlsxBuffer);
      } catch (err) {
        console.error('Download Master Excel batch error:', summarizeErrorForLog(err));
        const formatted = formatExportPersistenceError(
          err,
          'Failed to generate Excel file from Supabase export batch.'
        );
        res.status(formatted.status).json({ error: formatted.error });
      }
    }
  );

  // POST atomically confirm a specific downloaded batch as imported into Master Excel via RPC (with fallback)
  app.post(
    '/api/writer/claims/export-batches/:batchId/confirm',
    deps.requireSupabaseAuth,
    deps.requireUnitStaffRole,
    async (req: Request, res: Response) => {
      const authedReq = req as AuthedReq;
      const auth = authedReq.sbAuth!;
      const batchId = String(req.params.batchId || '').trim();
      if (!/^[a-zA-Z0-9_-]{4,80}$/.test(batchId)) {
        res.status(400).json({ error: 'Invalid export batch ID.' });
        return;
      }

      try {
        const db = getDbClient(authedReq);
        const { data: rpcData, error: rpcErr } = await db.rpc(
          'confirm_writer_excel_export_batch',
          {
            p_batch_id: batchId,
            p_confirmed_by: auth.profile.username,
            p_confirmed_by_user_id: auth.uid,
          }
        );

        if (!rpcErr) {
          const rpcResult = (rpcData || {}) as {
            ok?: boolean;
            alreadyConfirmed?: boolean;
            code?: string;
            error?: string;
            batch?: Record<string, unknown>;
          };

          if (rpcResult.ok !== true || !rpcResult.batch) {
            const status = rpcResult.code === 'NOT_FOUND' ? 404 : 400;
            res.status(status).json({
              error:
                rpcResult.error ||
                'Database persistence failed while confirming Master Excel import.',
            });
            return;
          }

          const updatedBatch = mapBatchRow(rpcResult.batch);

          if (!rpcResult.alreadyConfirmed) {
            await writeAuditLogBestEffort(db, {
              user_id: auth.uid,
              username: auth.profile.username,
              action: 'WRITER_EXCEL_IMPORT_CONFIRMED',
              details: `Confirmed Master Excel import for batch ${updatedBatch.batchCode} (${updatedBatch.recordCount} claim${updatedBatch.recordCount === 1 ? '' : 's'}, INR ${updatedBatch.totalAmount.toFixed(2)})`,
              device: 'Web Browser',
            });
          }

          const snapshot = await loadAuthoritativeSnapshot(db);

          res.json({
            ok: true,
            alreadyConfirmed: Boolean(rpcResult.alreadyConfirmed),
            batch: updatedBatch,
            summary: snapshot.summary,
            activeUnconfirmedBatch: snapshot.activeUnconfirmedBatch,
            history: snapshot.history,
          });
          return;
        }

        if (!isSchemaOrRpcMissingError(rpcErr)) {
          throw rpcErr;
        }

        // Schema/RPC fallback path
        const outcome = await runWithExportBatchLock(async () => {
          const store = await loadExportBatchesAndClaims(db);
          const existingBatch = store.batches.find((b) => b.id === batchId);

          if (!existingBatch) {
            return {
              status: 404 as const,
              body: { error: 'Export batch not found.' },
            };
          }

          if (existingBatch.status === 'confirmed') {
            const snapshot = await loadAuthoritativeSnapshot(db);
            return {
              status: 200 as const,
              body: {
                ok: true,
                alreadyConfirmed: true,
                batch: existingBatch,
                summary: snapshot.summary,
                activeUnconfirmedBatch: snapshot.activeUnconfirmedBatch,
                history: snapshot.history,
              },
            };
          }

          const nowIso = new Date().toISOString();
          const updatedBatch: WriterExcelExportBatchRecord = {
            ...existingBatch,
            status: 'confirmed',
            confirmedBy: auth.profile.username,
            confirmedAt: nowIso,
          };

          if (store.tablesAvailable) {
            const { error: updClaimsErr } = await db
              .from('writer_exported_claims')
              .update({
                import_status: 'confirmed',
                confirmed_at: nowIso,
                confirmed_by: auth.profile.username,
                confirmed_by_user_id: auth.uid,
                updated_at: nowIso,
              })
              .eq('batch_id', batchId)
              .eq('import_status', 'exported_pending');
            if (updClaimsErr) throw updClaimsErr;

            const { error: updBatchErr } = await db
              .from('writer_export_batches')
              .update({
                status: 'confirmed',
                confirmed_at: nowIso,
                confirmed_by: auth.profile.username,
                confirmed_by_user_id: auth.uid,
                updated_at: nowIso,
              })
              .eq('id', batchId)
              .eq('status', 'pending_confirmation');
            if (updBatchErr) throw updBatchErr;
          } else {
            const batchClaims = store.exportedClaims.filter((c) => c.batchId === batchId);
            if (batchClaims.length > 0) {
              const updatedClaimRows = batchClaims.map((c) => ({
                id: `${WRITER_EXPORT_CLAIM_WORK_PREFIX}${c.claimId}`,
                user_id: auth.uid,
                title: `${existingBatch.batchCode} · ${c.cisfNo}`,
                content: {
                  ...c,
                  importStatus: 'confirmed' as const,
                  confirmedAt: nowIso,
                  confirmedBy: auth.profile.username,
                },
                updated_at: nowIso,
              }));
              for (let i = 0; i < updatedClaimRows.length; i += 200) {
                const { error: updWorkClaimErr } = await db
                  .from('user_work')
                  .upsert(updatedClaimRows.slice(i, i + 200), { onConflict: 'id' });
                if (updWorkClaimErr) throw updWorkClaimErr;
              }
            }

            const { error: updWorkBatchErr } = await db.from('user_work').upsert(
              {
                id: `${WRITER_EXPORT_BATCH_WORK_PREFIX}${batchId}`,
                user_id: auth.uid,
                title: existingBatch.batchCode,
                content: updatedBatch,
                updated_at: nowIso,
              },
              { onConflict: 'id' }
            );
            if (updWorkBatchErr) throw updWorkBatchErr;
          }

          await writeAuditLogBestEffort(db, {
            user_id: auth.uid,
            username: auth.profile.username,
            action: 'WRITER_EXCEL_IMPORT_CONFIRMED',
            details: `Confirmed Master Excel import for batch ${updatedBatch.batchCode} (${updatedBatch.recordCount} claim${updatedBatch.recordCount === 1 ? '' : 's'}, INR ${updatedBatch.totalAmount.toFixed(2)})`,
            device: 'Web Browser',
          });

          const snapshot = await loadAuthoritativeSnapshot(db);
          return {
            status: 200 as const,
            body: {
              ok: true,
              alreadyConfirmed: false,
              batch: updatedBatch,
              summary: snapshot.summary,
              activeUnconfirmedBatch: snapshot.activeUnconfirmedBatch,
              history: snapshot.history,
            },
          };
        });

        res.status(outcome.status).json(outcome.body);
      } catch (err) {
        console.error('Confirm Master Excel batch error:', summarizeErrorForLog(err));
        const formatted = formatExportPersistenceError(
          err,
          'Database persistence failed while confirming Master Excel import.'
        );
        res.status(formatted.status).json({ error: formatted.error });
      }
    }
  );
}
