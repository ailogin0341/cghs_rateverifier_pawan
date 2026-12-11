import crypto from 'node:crypto';
import os from 'node:os';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Express, Request, Response } from 'express';
import {
  isSupabaseConfiguredOnServer,
  verifySupabaseSessionIfConfigured,
} from './supabaseServer.ts';

export type MobileConnectionStatus =
  | 'waiting'
  | 'connecting'
  | 'camera_permission_required'
  | 'connected'
  | 'live_streaming'
  | 'interrupted'
  | 'reconnecting'
  | 'disconnected'
  | 'expired';

export interface IceServerEntry {
  urls: string | string[];
  username?: string;
  credential?: string;
}

interface AuthedScanRequest extends Request {
  sbAuth?: {
    uid: string;
    email: string;
    accessToken: string;
    profile: {
      id: string;
      username: string;
      fullName: string;
      email: string;
      role: 'admin' | 'user' | 'writer';
      status: string;
    };
  };
}

interface CameraScanRow {
  id: string;
  owner_user_id: string;
  owner_username: string;
  owner_full_name: string;
  authorized_participant_id: string | null;
  draft_session_id: number;
  bill_ref: string;
  qr_token_hash: string;
  pair_code_hash: string;
  qr_token_used: boolean;
  pair_failed_attempts: number;
  status: MobileConnectionStatus;
  mobile_device_label: string;
  qr_expires_at: string;
  expires_at: string;
}

const QR_TTL_MS = 5 * 60 * 1000; // 5 minutes pairing token TTL
const SESSION_IDLE_TTL_MS = 30 * 60 * 1000; // 30 minutes active session TTL
const SAFE_HOST_REGEX = /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/;
const ALLOWED_STATUS_UPDATES = new Set<MobileConnectionStatus>([
  'waiting',
  'connecting',
  'camera_permission_required',
  'connected',
  'live_streaming',
  'interrupted',
  'reconnecting',
  'expired',
  'disconnected',
]);

// Local non-Supabase preview fallback store (metadata only, zero images)
const localModeSessions = new Map<string, CameraScanRow>();
const pairIpRateWindow = new Map<string, { count: number; resetAt: number }>();

function getClientIp(req: Request): string {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || String(req.ip || req.socket.remoteAddress || 'unknown');
}

function checkPairIpRateLimit(ip: string): boolean {
  const now = Date.now();
  if (pairIpRateWindow.size > 3000) {
    for (const [k, v] of pairIpRateWindow.entries()) {
      if (v.resetAt <= now) pairIpRateWindow.delete(k);
    }
  }
  const entry = pairIpRateWindow.get(ip);
  if (!entry || entry.resetAt <= now) {
    pairIpRateWindow.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });
    return true;
  }
  if (entry.count >= 25) return false;
  entry.count += 1;
  return true;
}

function getSigningSecret(): string {
  const explicit = String(
    process.env.CLAIM_SESSION_SECRET ||
      process.env.CLAIM_HASH_SECRET ||
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
      ''
  ).trim();
  if (explicit) return explicit;
  return 'cghs-local-dev-ephemeral-camera-key';
}

function hashPairingSecret(raw: string): string {
  return crypto
    .createHmac('sha256', getSigningSecret())
    .update(String(raw || '').trim())
    .digest('hex');
}

function safeHashEqual(expectedHex: string, candidateRaw: string): boolean {
  if (!expectedHex || !candidateRaw) return false;
  const candidateHex = hashPairingSecret(candidateRaw);
  const a = Buffer.from(expectedHex, 'hex');
  const b = Buffer.from(candidateHex, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function getAdminDbClient(): SupabaseClient | null {
  const url = String(
    process.env.SUPABASE_URL ||
      process.env.VITE_SUPABASE_URL ||
      process.env.NEXT_PUBLIC_SUPABASE_URL ||
      ''
  )
    .trim()
    .replace(/\/+$/, '');
  const serviceKey = String(
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
      process.env.SUPABASE_SECRET_KEY ||
      process.env.SUPABASE_SERVICE_KEY ||
      ''
  ).trim();
  if (!url || !serviceKey) return null;
  const fullUrl = /^https?:\/\//i.test(url) ? url : `https://${url}`;
  return createClient(fullUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function getLanIpv4Addresses(): string[] {
  const nets = os.networkInterfaces();
  const preferred: string[] = [];
  const fallback: string[] = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal && !net.address.startsWith('169.254.')) {
        if (
          net.address.startsWith('192.168.') ||
          net.address.startsWith('10.') ||
          /^172\.(1[6-9]|2\d|3[01])\./.test(net.address)
        ) {
          preferred.push(net.address);
        } else {
          fallback.push(net.address);
        }
      }
    }
  }
  return [...preferred, ...fallback];
}

export function buildPublicOrigin(req: Request): string {
  const configuredAppUrl = String(process.env.APP_URL || '').trim();
  if (configuredAppUrl && configuredAppUrl !== 'MY_APP_URL') {
    try {
      const parsed = new URL(configuredAppUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        const cfgHost = parsed.host;
        const isCfgLocal = cfgHost.startsWith('localhost') || cfgHost.startsWith('127.0.0.1');
        if (!isCfgLocal) {
          return parsed.origin;
        }
      }
    } catch {
      // fall through
    }
  }

  const rawHostHeader = String(req.get('host') || '').trim();
  const safeHost = SAFE_HOST_REGEX.test(rawHostHeader) ? rawHostHeader : 'localhost:3000';
  let host = safeHost;

  const isLocal = host.startsWith('localhost') || host.startsWith('127.0.0.1');
  if (isLocal) {
    const lanIps = getLanIpv4Addresses();
    if (lanIps.length > 0) {
      const portPart = host.includes(':') ? `:${host.split(':')[1]}` : '';
      host = `${lanIps[0]}${portPart}`;
    }
  }

  const rawFwdProto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const proto =
    rawFwdProto === 'http' || rawFwdProto === 'https'
      ? rawFwdProto
      : isLocal
        ? req.protocol === 'https'
          ? 'https'
          : 'http'
        : 'https';
  return `${proto}://${host}`;
}

export function buildIceServersForUser(userKey: string): IceServerEntry[] {
  const servers: IceServerEntry[] = [
    {
      urls: [
        'stun:stun.l.google.com:19302',
        'stun:stun1.l.google.com:19302',
      ],
    },
  ];

  const turnUrlsRaw = String(process.env.TURN_URLS || '').trim();
  if (!turnUrlsRaw) {
    return servers;
  }

  const urls = turnUrlsRaw
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);
  if (urls.length === 0) {
    return servers;
  }

  // Prefer time-limited ephemeral REST credentials using TURN_SHARED_SECRET (coturn / standard HMAC-SHA1)
  const sharedSecret = String(process.env.TURN_SHARED_SECRET || '').trim();
  if (sharedSecret) {
    const ttlSeconds = 3600;
    const expiry = Math.floor(Date.now() / 1000) + ttlSeconds;
    const safeUser = userKey.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'cghs';
    const username = `${expiry}:${safeUser}`;
    const credential = crypto
      .createHmac('sha1', sharedSecret)
      .update(username)
      .digest('base64');
    servers.push({ urls, username, credential });
    return servers;
  }

  const turnUser = String(process.env.TURN_USERNAME || '').trim();
  const turnCred = String(process.env.TURN_CREDENTIAL || '').trim();
  if (turnUser && turnCred) {
    servers.push({ urls, username: turnUser, credential: turnCred });
  }
  return servers;
}

function sanitizeDbError(err: unknown): { isMissingTable: boolean; message: string } {
  const rec = (err || {}) as { code?: string; message?: string };
  const msg = String(rec.message || '');
  const code = String(rec.code || '');
  const isMissingTable =
    code === '42P01' ||
    code === 'PGRST205' ||
    msg.toLowerCase().includes('camera_scan_sessions');
  return {
    isMissingTable,
    message: isMissingTable
      ? 'Camera scan table missing. Run the latest supabase_schema.sql migration in Supabase SQL Editor.'
      : 'Unable to access camera scanning session store.',
  };
}

function getAuthenticatedUserClient(req: AuthedScanRequest): SupabaseClient | null {
  const admin = getAdminDbClient();
  if (admin) return admin;
  const anyReq = req as AuthedScanRequest & { sbAuth?: { client?: SupabaseClient } };
  return anyReq.sbAuth?.client || null;
}

function isParticipant(row: CameraScanRow, uid: string): boolean {
  if (!uid) return false;
  return row.owner_user_id === uid || (Boolean(row.authorized_participant_id) && row.authorized_participant_id === uid);
}

export function attachMobileScannerServer(app: Express) {
  // 1. Create a short-lived, single-use pairing session (metadata only, zero images)
  app.post(
    '/api/mobile-scan/sessions',
    verifySupabaseSessionIfConfigured,
    async (req: AuthedScanRequest, res: Response) => {
      try {
        const sbConfigured = isSupabaseConfiguredOnServer();
        const { username, fullName, draftSessionId, billRef, authorizedParticipant } = (req.body ||
          {}) as {
          username?: string;
          fullName?: string;
          draftSessionId?: number;
          billRef?: string;
          authorizedParticipant?: string;
        };

        const ownerUid = sbConfigured ? String(req.sbAuth?.uid || '').trim() : 'local-dev-user';
        const ownerUsername = sbConfigured
          ? String(req.sbAuth?.profile?.username || '').trim()
          : String(username || '').trim() || 'local-user';
        const ownerFullName = sbConfigured
          ? String(req.sbAuth?.profile?.fullName || ownerUsername).trim()
          : String(fullName || ownerUsername).trim();

        if (!ownerUid || !ownerUsername) {
          res.status(401).json({
            error: 'Authentication is required to start a mobile camera scanning session.',
          });
          return;
        }
        if (sbConfigured && req.sbAuth?.profile?.role === 'writer') {
          res.status(403).json({ error: 'Access denied for Writer accounts.' });
          return;
        }

        const nowMs = Date.now();
        const sessionId = crypto.randomUUID();
        const qrToken = crypto.randomBytes(32).toString('hex');
        const pairCode = String(crypto.randomInt(100000, 1000000));
        const qrExpiresAtIso = new Date(nowMs + QR_TTL_MS).toISOString();
        const expiresAtIso = new Date(nowMs + SESSION_IDLE_TTL_MS).toISOString();
        const cleanBillRef = String(billRef || '').slice(0, 80).trim();
        const cleanDraftId = Math.max(1, Number(draftSessionId) || 1);

        let authorizedParticipantId: string | null = null;

        if (sbConfigured) {
          const db = getAuthenticatedUserClient(req);
          if (!db) {
            res.status(503).json({ error: 'Database client unavailable for camera sessions.' });
            return;
          }

          const cleanParticipant = String(authorizedParticipant || '').trim().toLowerCase();
          if (cleanParticipant && cleanParticipant !== ownerUsername.toLowerCase()) {
            const admin = getAdminDbClient();
            if (admin) {
              const { data: partProf } = await admin
                .from('profiles')
                .select('id, status')
                .or(`username.ilike.${cleanParticipant},email.ilike.${cleanParticipant}`)
                .maybeSingle();
              if (partProf?.id && partProf.status === 'active') {
                authorizedParticipantId = String(partProf.id);
              }
            }
          }

          // Mark previous waiting sessions by same owner expired cleanly
          await db
            .from('camera_scan_sessions')
            .update({ status: 'expired', qr_token_used: true })
            .eq('owner_user_id', ownerUid)
            .eq('status', 'waiting')
            .lt('qr_expires_at', new Date(nowMs).toISOString());

          const { error: insertErr } = await db.from('camera_scan_sessions').insert({
            id: sessionId,
            owner_user_id: ownerUid,
            owner_username: ownerUsername,
            owner_full_name: ownerFullName,
            authorized_participant_id: authorizedParticipantId,
            draft_session_id: cleanDraftId,
            bill_ref: cleanBillRef,
            qr_token_hash: hashPairingSecret(qrToken),
            pair_code_hash: hashPairingSecret(pairCode),
            qr_token_used: false,
            pair_failed_attempts: 0,
            status: 'waiting',
            mobile_device_label: '',
            qr_expires_at: qrExpiresAtIso,
            expires_at: expiresAtIso,
          });

          if (insertErr) {
            const info = sanitizeDbError(insertErr);
            res.status(info.isMissingTable ? 503 : 500).json({ error: info.message });
            return;
          }
        } else {
          // Non-Supabase local preview fallback
          for (const [k, s] of localModeSessions.entries()) {
            if (Date.parse(s.expires_at) <= nowMs) localModeSessions.delete(k);
          }
          localModeSessions.set(sessionId, {
            id: sessionId,
            owner_user_id: ownerUid,
            owner_username: ownerUsername,
            owner_full_name: ownerFullName,
            authorized_participant_id: ownerUid,
            draft_session_id: cleanDraftId,
            bill_ref: cleanBillRef,
            qr_token_hash: hashPairingSecret(qrToken),
            pair_code_hash: hashPairingSecret(pairCode),
            qr_token_used: false,
            pair_failed_attempts: 0,
            status: 'waiting',
            mobile_device_label: '',
            qr_expires_at: qrExpiresAtIso,
            expires_at: expiresAtIso,
          });
        }

        const origin = buildPublicOrigin(req);
        const scanUrl = `${origin}/mobile?sid=${encodeURIComponent(sessionId)}&t=${encodeURIComponent(qrToken)}`;
        const mobilePortalUrl = `${origin}/mobile`;

        res.json({
          sessionId,
          pairCode,
          scanUrl,
          mobilePortalUrl,
          realtimeTopic: `camera-scan:${sessionId}`,
          qrExpiresAt: Date.parse(qrExpiresAtIso),
          expiresAt: Date.parse(expiresAtIso),
          status: 'waiting' as MobileConnectionStatus,
          iceServers: buildIceServersForUser(ownerUid),
        });
      } catch {
        res.status(500).json({ error: 'Unable to initialize mobile camera pairing session.' });
      }
    }
  );

  // 2. Pair authenticated mobile device via single-use QR token OR 6-digit pairing code
  app.post(
    '/api/mobile-scan/pair',
    verifySupabaseSessionIfConfigured,
    async (req: AuthedScanRequest, res: Response) => {
      try {
        const clientIp = getClientIp(req);
        if (!checkPairIpRateLimit(clientIp)) {
          res.status(429).json({
            error: 'Too many pairing attempts. Please wait 15 minutes and try again.',
          });
          return;
        }

        const sbConfigured = isSupabaseConfiguredOnServer();
        const mobileUid = sbConfigured ? String(req.sbAuth?.uid || '').trim() : 'local-dev-user';
        if (!mobileUid) {
          res.status(401).json({
            error: 'Sign in required on mobile device to pair with this audit session.',
          });
          return;
        }
        if (sbConfigured && req.sbAuth?.profile?.role === 'writer') {
          res.status(403).json({ error: 'Access denied for Writer accounts.' });
          return;
        }

        const { sessionId, token, pairCode, deviceLabel } = (req.body || {}) as {
          sessionId?: string;
          token?: string;
          pairCode?: string;
          deviceLabel?: string;
        };

        const cleanSid = String(sessionId || '').trim();
        const cleanToken = String(token || '').trim();
        const cleanCode = String(pairCode || '').replace(/\D/g, '');
        const cleanDeviceLabel = String(deviceLabel || 'Mobile Browser').slice(0, 80);
        const nowMs = Date.now();
        const nextExpiresIso = new Date(nowMs + SESSION_IDLE_TTL_MS).toISOString();

        if (!((cleanSid && cleanToken) || cleanCode.length === 6)) {
          res.status(400).json({ error: 'Provide a valid QR link or 6-digit connection code.' });
          return;
        }

        if (sbConfigured) {
          const admin = getAdminDbClient();
          const db = admin || getAuthenticatedUserClient(req);
          if (!db) {
            res.status(503).json({ error: 'Database client unavailable for pairing.' });
            return;
          }

          let session: CameraScanRow | null = null;
          if (cleanSid && cleanToken) {
            const { data, error } = await db
              .from('camera_scan_sessions')
              .select('*')
              .eq('id', cleanSid)
              .maybeSingle();
            if (error) {
              const info = sanitizeDbError(error);
              res.status(info.isMissingTable ? 503 : 500).json({ error: info.message });
              return;
            }
            session = (data as CameraScanRow | null) || null;
          } else {
            const targetCodeHash = hashPairingSecret(cleanCode);
            const { data, error } = await db
              .from('camera_scan_sessions')
              .select('*')
              .eq('pair_code_hash', targetCodeHash)
              .eq('qr_token_used', false)
              .eq('status', 'waiting')
              .gt('qr_expires_at', new Date(nowMs).toISOString())
              .order('created_at', { ascending: false })
              .limit(1)
              .maybeSingle();
            if (error) {
              const info = sanitizeDbError(error);
              res.status(info.isMissingTable ? 503 : 500).json({ error: info.message });
              return;
            }
            session = (data as CameraScanRow | null) || null;
          }

          if (!session) {
            res.status(404).json({
              error: 'Invalid or expired QR code / pairing code. Generate a fresh QR code on your computer.',
            });
            return;
          }

          if (session.status === 'disconnected' || session.status === 'expired') {
            res.status(410).json({
              error: 'This scanning session has ended. Please generate a new QR code.',
            });
            return;
          }

          if (Date.parse(session.qr_expires_at) <= nowMs) {
            await db
              .from('camera_scan_sessions')
              .update({ status: 'expired', qr_token_used: true })
              .eq('id', session.id);
            res.status(410).json({
              error: 'This QR code has expired (5-minute limit). Generate a new QR code on your computer.',
            });
            return;
          }

          if (session.qr_token_used) {
            res.status(403).json({
              error: 'This QR pairing token has already been used. Generate a new QR code to reconnect.',
            });
            return;
          }

          // Strict participant authorization check: prevents cross-user hijacking
          if (!isParticipant(session, mobileUid)) {
            res.status(403).json({
              error: 'Unauthorized device pairing: sign in with the same user account that created the QR code on desktop.',
            });
            return;
          }

          // Validate QR token or 6-digit code timing-safely
          const secretValid =
            cleanSid && cleanToken
              ? safeHashEqual(session.qr_token_hash, cleanToken)
              : safeHashEqual(session.pair_code_hash, cleanCode);

          if (!secretValid) {
            const nextFails = (session.pair_failed_attempts || 0) + 1;
            await db
              .from('camera_scan_sessions')
              .update({
                pair_failed_attempts: nextFails,
                ...(nextFails >= 5 ? { status: 'expired', qr_token_used: true } : {}),
              })
              .eq('id', session.id);
            res.status(401).json({ error: 'Invalid QR pairing token or pairing code.' });
            return;
          }

          // Atomically consume single-use token (prevents concurrent replay race)
          const { data: updatedRow, error: updErr } = await db
            .from('camera_scan_sessions')
            .update({
              qr_token_used: true,
              status: 'connecting',
              mobile_device_label: cleanDeviceLabel,
              expires_at: nextExpiresIso,
            })
            .eq('id', session.id)
            .eq('qr_token_used', false)
            .select('*')
            .maybeSingle();

          if (updErr || !updatedRow) {
            res.status(403).json({
              error: 'This QR pairing link was already claimed. Generate a new QR code.',
            });
            return;
          }

          const claimed = updatedRow as CameraScanRow;
          res.json({
            ok: true,
            realtimeTopic: `camera-scan:${claimed.id}`,
            iceServers: buildIceServersForUser(mobileUid),
            sessionInfo: {
              sessionId: claimed.id,
              ownerUsername: claimed.owner_username,
              ownerFullName: claimed.owner_full_name,
              draftSessionId: claimed.draft_session_id,
              billRef: claimed.bill_ref,
              expiresAt: Date.parse(claimed.expires_at),
              realtimeTopic: `camera-scan:${claimed.id}`,
            },
          });
          return;
        }

        // Local non-Supabase fallback
        let localSession: CameraScanRow | undefined;
        if (cleanSid && cleanToken) {
          localSession = localModeSessions.get(cleanSid);
        } else {
          const targetHash = hashPairingSecret(cleanCode);
          for (const s of localModeSessions.values()) {
            if (!s.qr_token_used && s.status === 'waiting' && s.pair_code_hash === targetHash) {
              localSession = s;
              break;
            }
          }
        }
        if (!localSession || localSession.status === 'disconnected' || localSession.status === 'expired') {
          res.status(404).json({ error: 'Invalid or expired QR code. Generate a new QR code on your computer.' });
          return;
        }
        if (Date.parse(localSession.qr_expires_at) <= nowMs) {
          localSession.status = 'expired';
          localSession.qr_token_used = true;
          res.status(410).json({ error: 'QR pairing session expired.' });
          return;
        }
        if (localSession.qr_token_used) {
          res.status(403).json({ error: 'This QR pairing token has already been used.' });
          return;
        }
        const okSecret =
          cleanSid && cleanToken
            ? safeHashEqual(localSession.qr_token_hash, cleanToken)
            : safeHashEqual(localSession.pair_code_hash, cleanCode);
        if (!okSecret) {
          res.status(401).json({ error: 'Invalid QR pairing token or code.' });
          return;
        }
        localSession.qr_token_used = true;
        localSession.status = 'connecting';
        localSession.mobile_device_label = cleanDeviceLabel;
        localSession.expires_at = nextExpiresIso;

        res.json({
          ok: true,
          realtimeTopic: `camera-scan:${localSession.id}`,
          iceServers: buildIceServersForUser(mobileUid),
          sessionInfo: {
            sessionId: localSession.id,
            ownerUsername: localSession.owner_username,
            ownerFullName: localSession.owner_full_name,
            draftSessionId: localSession.draft_session_id,
            billRef: localSession.bill_ref,
            expiresAt: Date.parse(localSession.expires_at),
            realtimeTopic: `camera-scan:${localSession.id}`,
          },
        });
      } catch {
        res.status(500).json({ error: 'Unable to pair mobile device.' });
      }
    }
  );

  // 3. Authenticated ICE server endpoint (STUN + optional server-side ephemeral TURN credentials)
  app.get(
    '/api/mobile-scan/ice-servers',
    verifySupabaseSessionIfConfigured,
    (req: AuthedScanRequest, res: Response) => {
      const sbConfigured = isSupabaseConfiguredOnServer();
      const uid = sbConfigured ? String(req.sbAuth?.uid || '').trim() : 'local-dev-user';
      if (!uid) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      res.json({ iceServers: buildIceServersForUser(uid) });
    }
  );

  // 4. Read metadata-only session status (no images ever stored or returned)
  app.get(
    '/api/mobile-scan/sessions/:sid/status',
    verifySupabaseSessionIfConfigured,
    async (req: AuthedScanRequest, res: Response) => {
      try {
        const sid = String(req.params.sid || '').trim();
        const sbConfigured = isSupabaseConfiguredOnServer();
        const uid = sbConfigured ? String(req.sbAuth?.uid || '').trim() : 'local-dev-user';
        if (!uid) {
          res.status(401).json({ error: 'Authentication required.' });
          return;
        }

        if (sbConfigured) {
          const db = getAuthenticatedUserClient(req);
          if (!db) {
            res.status(503).json({ error: 'Database unavailable.' });
            return;
          }
          const { data, error } = await db
            .from('camera_scan_sessions')
            .select('*')
            .eq('id', sid)
            .maybeSingle();
          if (error) {
            const info = sanitizeDbError(error);
            res.status(info.isMissingTable ? 503 : 500).json({ error: info.message });
            return;
          }
          const row = data as CameraScanRow | null;
          if (!row) {
            res.status(404).json({ error: 'Scanning session not found.' });
            return;
          }
          if (!isParticipant(row, uid)) {
            res.status(403).json({ error: 'Forbidden: unauthorized session access.' });
            return;
          }

          let effectiveStatus = row.status;
          const nowMs = Date.now();
          if (
            effectiveStatus !== 'disconnected' &&
            effectiveStatus !== 'expired' &&
            ((!row.qr_token_used && Date.parse(row.qr_expires_at) <= nowMs) ||
              Date.parse(row.expires_at) <= nowMs)
          ) {
            effectiveStatus = 'expired';
            await db
              .from('camera_scan_sessions')
              .update({ status: 'expired', qr_token_used: true })
              .eq('id', row.id);
          }

          res.json({
            sessionId: row.id,
            status: effectiveStatus,
            mobileDeviceLabel: row.mobile_device_label,
            qrExpiresAt: Date.parse(row.qr_expires_at),
            expiresAt: Date.parse(row.expires_at),
            realtimeTopic: `camera-scan:${row.id}`,
          });
          return;
        }

        const local = localModeSessions.get(sid);
        if (!local) {
          res.status(404).json({ error: 'Scanning session not found.' });
          return;
        }
        res.json({
          sessionId: local.id,
          status: local.status,
          mobileDeviceLabel: local.mobile_device_label,
          qrExpiresAt: Date.parse(local.qr_expires_at),
          expiresAt: Date.parse(local.expires_at),
          realtimeTopic: `camera-scan:${local.id}`,
        });
      } catch {
        res.status(500).json({ error: 'Unable to fetch scanning session status.' });
      }
    }
  );

  // 5. Update metadata-only session status (no image data accepted)
  app.post(
    '/api/mobile-scan/sessions/:sid/status',
    verifySupabaseSessionIfConfigured,
    async (req: AuthedScanRequest, res: Response) => {
      try {
        const sid = String(req.params.sid || '').trim();
        const { status, mobileDeviceLabel } = (req.body || {}) as {
          status?: MobileConnectionStatus;
          mobileDeviceLabel?: string;
        };
        const sbConfigured = isSupabaseConfiguredOnServer();
        const uid = sbConfigured ? String(req.sbAuth?.uid || '').trim() : 'local-dev-user';
        if (!uid) {
          res.status(401).json({ error: 'Authentication required.' });
          return;
        }
        if (!status || !ALLOWED_STATUS_UPDATES.has(status)) {
          res.status(400).json({ error: 'Invalid camera session status value.' });
          return;
        }

        if (sbConfigured) {
          const db = getAuthenticatedUserClient(req);
          if (!db) {
            res.status(503).json({ error: 'Database unavailable.' });
            return;
          }
          const { data } = await db
            .from('camera_scan_sessions')
            .select('*')
            .eq('id', sid)
            .maybeSingle();
          const row = data as CameraScanRow | null;
          if (!row) {
            res.status(404).json({ error: 'Scanning session not found.' });
            return;
          }
          if (!isParticipant(row, uid)) {
            res.status(403).json({ error: 'Forbidden: unauthorized session access.' });
            return;
          }
          const patch: Record<string, unknown> = {
            status,
            expires_at: new Date(Date.now() + SESSION_IDLE_TTL_MS).toISOString(),
          };
          if (typeof mobileDeviceLabel === 'string' && mobileDeviceLabel.trim()) {
            patch.mobile_device_label = mobileDeviceLabel.trim().slice(0, 80);
          }
          await db.from('camera_scan_sessions').update(patch).eq('id', row.id);
          res.json({ ok: true, status });
          return;
        }

        const local = localModeSessions.get(sid);
        if (!local) {
          res.status(404).json({ error: 'Scanning session not found.' });
          return;
        }
        local.status = status;
        if (typeof mobileDeviceLabel === 'string' && mobileDeviceLabel.trim()) {
          local.mobile_device_label = mobileDeviceLabel.trim().slice(0, 80);
        }
        res.json({ ok: true, status });
      } catch {
        res.status(500).json({ error: 'Unable to update session status.' });
      }
    }
  );

  // 6. Disconnect & invalidate session cleanly
  app.post(
    '/api/mobile-scan/sessions/:sid/disconnect',
    verifySupabaseSessionIfConfigured,
    async (req: AuthedScanRequest, res: Response) => {
      try {
        const sid = String(req.params.sid || '').trim();
        const sbConfigured = isSupabaseConfiguredOnServer();
        const uid = sbConfigured ? String(req.sbAuth?.uid || '').trim() : 'local-dev-user';
        if (!uid) {
          res.status(401).json({ error: 'Authentication required.' });
          return;
        }

        if (sbConfigured) {
          const db = getAuthenticatedUserClient(req);
          if (db) {
            const { data } = await db
              .from('camera_scan_sessions')
              .select('id, owner_user_id, authorized_participant_id')
              .eq('id', sid)
              .maybeSingle();
            const row = data as CameraScanRow | null;
            if (row && !isParticipant(row, uid)) {
              res.status(403).json({ error: 'Forbidden.' });
              return;
            }
            if (row) {
              await db
                .from('camera_scan_sessions')
                .update({ status: 'disconnected', qr_token_used: true })
                .eq('id', row.id);
            }
          }
          res.json({ ok: true, status: 'disconnected' });
          return;
        }

        const local = localModeSessions.get(sid);
        if (local) {
          local.status = 'disconnected';
          local.qr_token_used = true;
          localModeSessions.delete(sid);
        }
        res.json({ ok: true, status: 'disconnected' });
      } catch {
        res.json({ ok: true, status: 'disconnected' });
      }
    }
  );
}
