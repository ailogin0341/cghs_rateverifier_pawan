import crypto from 'crypto';
import type { IncomingMessage } from 'http';
import type http from 'http';
import os from 'os';
import path from 'path';
import type { Duplex } from 'stream';
import type { Express, Request, Response } from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import {
  isSupabaseConfiguredOnServer,
  verifySupabaseSessionIfConfigured,
} from './supabaseServer.ts';

export type MobileConnectionStatus =
  | 'waiting'
  | 'connected'
  | 'scanning'
  | 'uploading'
  | 'uploaded'
  | 'disconnected'
  | 'expired';

export interface MobileScannedDocument {
  id: string;
  name: string;
  type: string;
  size: number;
  dataUrl: string;
  pageCount: number;
  uploadedAt: string;
}

export interface MobileUploadProgress {
  current: number;
  total: number;
  percent: number;
}

interface MobileScanSession {
  sessionId: string;
  ownerUsername: string;
  ownerFullName: string;
  draftSessionId: number;
  billRef: string;
  desktopTokenHash: string;
  qrTokenHash: string;
  pairCodeHash: string;
  pairFailedAttempts: number;
  qrTokenUsed: boolean;
  qrExpiresAt: number;
  mobileTokenHash: string | null;
  connectionStatus: MobileConnectionStatus;
  mobileDeviceLabel: string;
  documents: MobileScannedDocument[];
  totalBytes: number;
  uploadProgress: MobileUploadProgress | null;
  createdAt: number;
  lastActivityAt: number;
  expiresAt: number;
  desktopSockets: Set<WebSocket>;
  mobileSockets: Set<WebSocket>;
}

const QR_TTL_MS = 10 * 60 * 1000; // 10 minutes to scan QR
const SESSION_IDLE_TTL_MS = 30 * 60 * 1000; // 30 minutes active session TTL
const MAX_FILE_BYTES = 15 * 1024 * 1024; // 15 MB per file
const MAX_SESSION_BYTES = 50 * 1024 * 1024; // 50 MB per session
const MAX_BATCH_FILES = 10;
const MAX_ACTIVE_SESSIONS = 200;

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'application/pdf']);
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

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function safeHashEqual(expectedHex: string, candidateRaw: string): boolean {
  if (!expectedHex || !candidateRaw || candidateRaw.length < 16) return false;
  const candidateHex = sha256Hex(candidateRaw);
  const a = Buffer.from(expectedHex, 'hex');
  const b = Buffer.from(candidateHex, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function getBearerToken(req: Request): string {
  const header = req.headers.authorization || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function sanitizeFileName(rawName: string, mimeType: string, index: number): string {
  const base = path.basename(String(rawName || `scan_${index + 1}`)).replace(/[^a-zA-Z0-9._-]/g, '_');
  const extMap: Record<string, string> = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'application/pdf': '.pdf',
  };
  const expectedExt = extMap[mimeType] || '.jpg';
  const stripped = base.replace(/\.(jpg|jpeg|png|pdf)$/i, '') || `mobile_scan_${index + 1}`;
  return `${stripped.slice(0, 64)}${expectedExt}`;
}

function validateDataUrlContent(
  dataUrl: string,
  declaredMime: string
): { ok: true; mimeType: string; sizeBytes: number } | { ok: false; error: string } {
  const match = String(dataUrl || '').match(/^data:([^;]+);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) {
    return { ok: false, error: 'Invalid base64 data URL format.' };
  }
  const mimeType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
  const normalizedDeclared =
    declaredMime.toLowerCase() === 'image/jpg' ? 'image/jpeg' : declaredMime.toLowerCase();

  if (!ALLOWED_MIME_TYPES.has(mimeType) || (normalizedDeclared && mimeType !== normalizedDeclared)) {
    return { ok: false, error: `Unsupported or mismatched file type (${mimeType}). Only JPG, PNG, and PDF are allowed.` };
  }

  const base64 = match[2];
  const buffer = Buffer.from(base64, 'base64');
  if (buffer.length === 0) {
    return { ok: false, error: 'Uploaded file is empty.' };
  }
  if (buffer.length > MAX_FILE_BYTES) {
    return { ok: false, error: `File exceeds maximum allowed size of ${MAX_FILE_BYTES / (1024 * 1024)} MB.` };
  }

  // Verify magic bytes match declared MIME content
  if (mimeType === 'image/jpeg') {
    if (buffer.length < 3 || buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) {
      return { ok: false, error: 'File content is not a valid JPEG image.' };
    }
  } else if (mimeType === 'image/png') {
    const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (buffer.length < 8 || !pngSig.every((b, i) => buffer[i] === b)) {
      return { ok: false, error: 'File content is not a valid PNG image.' };
    }
  } else if (mimeType === 'application/pdf') {
    if (buffer.length < 5 || buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
      return { ok: false, error: 'File content is not a valid PDF document.' };
    }
  }

  return { ok: true, mimeType, sizeBytes: buffer.length };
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

const SAFE_HOST_REGEX = /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/;

export function buildPublicOrigin(req: Request): string {
  // Prefer configured APP_URL / VERCEL_URL outside local localhost LAN development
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
      // fall back to validated request host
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

  const rawFwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const proto = rawFwdProto === 'http' || rawFwdProto === 'https'
    ? rawFwdProto
    : (isLocal ? (req.protocol === 'https' ? 'https' : 'http') : 'https');
  return `${proto}://${host}`;
}

export function attachMobileScannerServer(app: Express, httpServer: http.Server) {
  const sessions = new Map<string, MobileScanSession>();

  const wss = new WebSocketServer({ noServer: true, maxPayload: 20 * 1024 * 1024 });

  function broadcastTo(sockets: Set<WebSocket>, event: Record<string, unknown>) {
    const payload = JSON.stringify(event);
    for (const ws of sockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(payload);
      }
    }
  }

  function broadcastAll(session: MobileScanSession, event: Record<string, unknown>) {
    broadcastTo(session.desktopSockets, event);
    broadcastTo(session.mobileSockets, event);
  }

  function terminateSession(session: MobileScanSession, status: 'disconnected' | 'expired') {
    session.connectionStatus = status;
    session.documents = [];
    session.totalBytes = 0;
    session.mobileTokenHash = null;
    session.qrTokenUsed = true;
    broadcastAll(session, {
      type: 'session:terminated',
      status,
      sessionId: session.sessionId,
    });
    for (const ws of session.desktopSockets) {
      try {
        ws.close(1000, status);
      } catch {
        // ignore close errors
      }
    }
    for (const ws of session.mobileSockets) {
      try {
        ws.close(1000, status);
      } catch {
        // ignore close errors
      }
    }
    session.desktopSockets.clear();
    session.mobileSockets.clear();
  }

  // Periodic cleanup of expired or unused QR sessions
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [sid, session] of sessions.entries()) {
      const unusedQrExpired = !session.qrTokenUsed && now > session.qrExpiresAt;
      const idleExpired = now > session.expiresAt;
      if (unusedQrExpired || idleExpired) {
        if (session.connectionStatus !== 'disconnected' && session.connectionStatus !== 'expired') {
          terminateSession(session, 'expired');
        }
        // Keep tombstone briefly or delete after 5 minutes
        if (now - session.lastActivityAt > SESSION_IDLE_TTL_MS + 5 * 60 * 1000 || unusedQrExpired) {
          sessions.delete(sid);
        }
      }
    }
  }, 30_000);
  cleanupTimer.unref();

  function authorizeDesktop(req: Request, res: Response, session: MobileScanSession): boolean {
    const token = getBearerToken(req);
    const reqUser = String(req.headers['x-cghs-user'] || '').trim();
    if (!safeHashEqual(session.desktopTokenHash, token)) {
      res.status(401).json({ error: 'Unauthorized: invalid desktop session token.' });
      return false;
    }
    if (!reqUser || reqUser.toLowerCase() !== session.ownerUsername.toLowerCase()) {
      res.status(403).json({ error: 'Forbidden: session belongs to a different user.' });
      return false;
    }
    return true;
  }

  function authorizeMobile(req: Request, res: Response, session: MobileScanSession): boolean {
    const token = getBearerToken(req);
    if (!session.mobileTokenHash || !safeHashEqual(session.mobileTokenHash, token)) {
      res.status(401).json({ error: 'Unauthorized: invalid or expired mobile session token.' });
      return false;
    }
    return true;
  }

  function getActiveSessionOrError(req: Request, res: Response): MobileScanSession | null {
    const session = sessions.get(req.params.sid);
    if (!session) {
      res.status(404).json({ error: 'Scanning session not found or expired.' });
      return null;
    }
    if (session.connectionStatus === 'disconnected' || session.connectionStatus === 'expired') {
      res.status(410).json({ error: `Scanning session has ${session.connectionStatus}.` });
      return null;
    }
    if (Date.now() > session.expiresAt) {
      terminateSession(session, 'expired');
      res.status(410).json({ error: 'Scanning session expired due to inactivity.' });
      return null;
    }
    return session;
  }

  // 1. Desktop creates a unique, short-lived QR session bound to the logged-in user & active bill draft
  app.post('/api/mobile-scan/sessions', verifySupabaseSessionIfConfigured, (req: Request, res: Response) => {
    const { username, fullName, draftSessionId, billRef } = req.body as {
      username?: string;
      fullName?: string;
      draftSessionId?: number;
      billRef?: string;
    };

    const sbAuth = (req as { sbAuth?: { profile?: { username?: string; fullName?: string } } }).sbAuth;
    const cleanUser = isSupabaseConfiguredOnServer()
      ? String(sbAuth?.profile?.username || '').trim()
      : String(username || '').trim();
    const cleanFullName = isSupabaseConfiguredOnServer()
      ? String(sbAuth?.profile?.fullName || cleanUser).trim()
      : String(fullName || cleanUser).trim();

    if (!cleanUser) {
      res.status(401).json({ error: 'Authenticated user is required to start a mobile scan session.' });
      return;
    }

    // Prune expired sessions before checking cap
    const now = Date.now();
    for (const [sid, s] of sessions.entries()) {
      if ((!s.qrTokenUsed && now > s.qrExpiresAt) || now > s.expiresAt) {
        terminateSession(s, 'expired');
        sessions.delete(sid);
      }
    }
    if (sessions.size >= MAX_ACTIVE_SESSIONS) {
      res.status(503).json({ error: 'Too many active scanning sessions. Please disconnect unused sessions and try again.' });
      return;
    }

    const sessionId = crypto.randomUUID();
    const desktopToken = crypto.randomBytes(32).toString('hex');
    const qrToken = crypto.randomBytes(32).toString('hex');
    let pairCode = String(crypto.randomInt(100000, 1000000));
    // Ensure pairCode is unique across currently waiting sessions
    const pairHash = () => sha256Hex(pairCode);
    for (let attempt = 0; attempt < 10; attempt++) {
      const collision = Array.from(sessions.values()).some(
        (s) => !s.qrTokenUsed && s.pairCodeHash === pairHash()
      );
      if (!collision) break;
      pairCode = String(crypto.randomInt(100000, 1000000));
    }

    const session: MobileScanSession = {
      sessionId,
      ownerUsername: cleanUser,
      ownerFullName: cleanFullName,
      draftSessionId: Number(draftSessionId) || 1,
      billRef: String(billRef || '').slice(0, 80).trim(),
      desktopTokenHash: sha256Hex(desktopToken),
      qrTokenHash: sha256Hex(qrToken),
      pairCodeHash: sha256Hex(pairCode),
      pairFailedAttempts: 0,
      qrTokenUsed: false,
      qrExpiresAt: now + QR_TTL_MS,
      mobileTokenHash: null,
      connectionStatus: 'waiting',
      mobileDeviceLabel: '',
      documents: [],
      totalBytes: 0,
      uploadProgress: null,
      createdAt: now,
      lastActivityAt: now,
      expiresAt: now + SESSION_IDLE_TTL_MS,
      desktopSockets: new Set(),
      mobileSockets: new Set(),
    };

    sessions.set(sessionId, session);

    const origin = buildPublicOrigin(req);
    const scanUrl = `${origin}/?mobileScan=1&sid=${encodeURIComponent(sessionId)}&t=${encodeURIComponent(qrToken)}`;
    const mobilePortalUrl = `${origin}/mobile`;

    res.json({
      sessionId,
      pairCode,
      desktopToken,
      scanUrl,
      mobilePortalUrl,
      qrExpiresAt: session.qrExpiresAt,
      expiresAt: session.expiresAt,
      status: session.connectionStatus,
    });
  });

  // 2. Mobile pairs via single-use QR token OR 6-digit Pair Code
  app.post('/api/mobile-scan/pair', (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    if (!checkPairIpRateLimit(clientIp)) {
      res.status(429).json({ error: 'Too many pairing attempts. Please wait 15 minutes and try again.' });
      return;
    }

    const { sessionId, token, pairCode, deviceLabel } = req.body as {
      sessionId?: string;
      token?: string;
      pairCode?: string;
      deviceLabel?: string;
    };

    const cleanCode = String(pairCode || '').replace(/\D/g, '');
    let session: MobileScanSession | undefined;

    if (sessionId && token) {
      session = sessions.get(String(sessionId));
      if (!session) {
        res.status(404).json({ error: 'Invalid or expired QR code. Generate a new QR code on your computer.' });
        return;
      }
      if (session.connectionStatus === 'disconnected' || session.connectionStatus === 'expired') {
        res.status(410).json({ error: 'This scanning session has ended. Please generate a new QR code.' });
        return;
      }
      if (session.qrTokenUsed) {
        res.status(403).json({
          error: 'This QR code has already been used by a device. Generate a new QR code to connect another device.',
        });
        return;
      }
      if (Date.now() > session.qrExpiresAt) {
        terminateSession(session, 'expired');
        res.status(410).json({ error: 'This QR code has expired. Generate a fresh QR code on the computer.' });
        return;
      }
      if (!safeHashEqual(session.qrTokenHash, String(token).trim())) {
        res.status(401).json({ error: 'Invalid QR pairing token.' });
        return;
      }
    } else if (cleanCode.length === 6) {
      const targetHash = sha256Hex(cleanCode);
      const now = Date.now();
      for (const s of sessions.values()) {
        if (
          !s.qrTokenUsed &&
          s.connectionStatus === 'waiting' &&
          now <= s.qrExpiresAt &&
          s.pairCodeHash === targetHash
        ) {
          session = s;
          break;
        }
      }
      if (!session) {
        // Increment failure count on waiting sessions to deter brute force
        for (const s of sessions.values()) {
          if (!s.qrTokenUsed && s.connectionStatus === 'waiting') {
            s.pairFailedAttempts += 1;
            if (s.pairFailedAttempts >= 5) {
              terminateSession(s, 'expired');
            }
          }
        }
        res.status(401).json({ error: 'Invalid or expired 6-digit connection code.' });
        return;
      }
    } else {
      res.status(400).json({ error: 'Provide a valid QR link or 6-digit connection code.' });
      return;
    }

    // Consume single-use QR / Pair Code immediately
    session.qrTokenUsed = true;
    const mobileToken = crypto.randomBytes(32).toString('hex');
    session.mobileTokenHash = sha256Hex(mobileToken);
    session.connectionStatus = 'connected';
    session.mobileDeviceLabel = String(deviceLabel || 'Mobile Browser').slice(0, 80);
    session.lastActivityAt = Date.now();
    session.expiresAt = Date.now() + SESSION_IDLE_TTL_MS;

    broadcastTo(session.desktopSockets, {
      type: 'session:status',
      status: session.connectionStatus,
      mobileDeviceLabel: session.mobileDeviceLabel,
      expiresAt: session.expiresAt,
    });

    res.json({
      mobileToken,
      sessionInfo: {
        sessionId: session.sessionId,
        ownerUsername: session.ownerUsername,
        ownerFullName: session.ownerFullName,
        draftSessionId: session.draftSessionId,
        billRef: session.billRef,
        expiresAt: session.expiresAt,
      },
    });
  });

  // 3. Status & polling fallback endpoint (Desktop or Mobile)
  app.get('/api/mobile-scan/sessions/:sid/status', (req: Request, res: Response) => {
    const session = getActiveSessionOrError(req, res);
    if (!session) return;

    const hasDesktopHeader = Boolean(req.headers['x-cghs-user']);
    if (hasDesktopHeader) {
      if (!authorizeDesktop(req, res, session)) return;
    } else if (!authorizeMobile(req, res, session)) {
      return;
    }

    session.lastActivityAt = Date.now();
    res.json({
      sessionId: session.sessionId,
      status: session.connectionStatus,
      mobileDeviceLabel: session.mobileDeviceLabel,
      uploadProgress: session.uploadProgress,
      expiresAt: session.expiresAt,
      documents: hasDesktopHeader
        ? session.documents
        : session.documents.map((d) => ({
            id: d.id,
            name: d.name,
            type: d.type,
            size: d.size,
            pageCount: d.pageCount,
            uploadedAt: d.uploadedAt,
          })),
    });
  });

  // 4. Mobile updates live activity status (scanning / uploading progress)
  app.post('/api/mobile-scan/sessions/:sid/mobile-status', (req: Request, res: Response) => {
    const session = getActiveSessionOrError(req, res);
    if (!session) return;
    if (!authorizeMobile(req, res, session)) return;

    const { status, uploadProgress } = req.body as {
      status?: MobileConnectionStatus;
      uploadProgress?: MobileUploadProgress | null;
    };

    const allowedMobileStatuses: MobileConnectionStatus[] = ['connected', 'scanning', 'uploading', 'uploaded'];
    if (status && allowedMobileStatuses.includes(status)) {
      session.connectionStatus = status;
    }
    if (uploadProgress !== undefined) {
      session.uploadProgress = uploadProgress;
    }
    session.lastActivityAt = Date.now();
    session.expiresAt = Date.now() + SESSION_IDLE_TTL_MS;

    broadcastTo(session.desktopSockets, {
      type: 'session:status',
      status: session.connectionStatus,
      uploadProgress: session.uploadProgress,
      mobileDeviceLabel: session.mobileDeviceLabel,
    });

    res.json({ ok: true, status: session.connectionStatus });
  });

  // 5. Mobile uploads validated scanned documents (JPG/PNG/PDF) directly to the active desktop bill session
  app.post('/api/mobile-scan/sessions/:sid/upload', (req: Request, res: Response) => {
    const session = getActiveSessionOrError(req, res);
    if (!session) return;
    if (!authorizeMobile(req, res, session)) return;

    const { files } = req.body as {
      files?: Array<{ name?: string; type?: string; dataUrl?: string; pageCount?: number }>;
    };

    if (!Array.isArray(files) || files.length === 0) {
      res.status(400).json({ error: 'No files provided for upload.' });
      return;
    }
    if (files.length > MAX_BATCH_FILES) {
      res.status(400).json({ error: `Cannot upload more than ${MAX_BATCH_FILES} documents at once.` });
      return;
    }

    const validatedDocs: MobileScannedDocument[] = [];
    let batchBytes = 0;

    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const validation = validateDataUrlContent(String(f.dataUrl || ''), String(f.type || ''));
      if (!validation.ok) {
        res.status(400).json({ error: validation.error });
        return;
      }
      batchBytes += validation.sizeBytes;
      if (session.totalBytes + batchBytes > MAX_SESSION_BYTES) {
        res.status(413).json({ error: 'Session document size limit (50 MB) exceeded.' });
        return;
      }

      validatedDocs.push({
        id: `mdoc-${crypto.randomUUID()}`,
        name: sanitizeFileName(String(f.name || `Scanned_Bill_${session.documents.length + i + 1}`), validation.mimeType, i),
        type: validation.mimeType,
        size: validation.sizeBytes,
        dataUrl: String(f.dataUrl),
        pageCount: Math.max(1, Number(f.pageCount) || 1),
        uploadedAt: new Date().toISOString(),
      });
    }

    session.documents.push(...validatedDocs);
    session.totalBytes += batchBytes;
    session.connectionStatus = 'uploaded';
    session.uploadProgress = { current: validatedDocs.length, total: validatedDocs.length, percent: 100 };
    session.lastActivityAt = Date.now();
    session.expiresAt = Date.now() + SESSION_IDLE_TTL_MS;

    broadcastTo(session.desktopSockets, {
      type: 'documents:uploaded',
      status: session.connectionStatus,
      documents: validatedDocs,
      uploadProgress: session.uploadProgress,
    });

    broadcastTo(session.mobileSockets, {
      type: 'session:status',
      status: session.connectionStatus,
      uploadProgress: session.uploadProgress,
    });

    res.json({
      ok: true,
      status: session.connectionStatus,
      documents: validatedDocs.map((d) => ({
        id: d.id,
        name: d.name,
        type: d.type,
        size: d.size,
        pageCount: d.pageCount,
        uploadedAt: d.uploadedAt,
      })),
    });
  });

  // 6. Delete a mobile-uploaded document (synchronized between desktop and mobile)
  app.delete('/api/mobile-scan/sessions/:sid/documents/:docId', (req: Request, res: Response) => {
    const session = getActiveSessionOrError(req, res);
    if (!session) return;

    const hasDesktopHeader = Boolean(req.headers['x-cghs-user']);
    if (hasDesktopHeader) {
      if (!authorizeDesktop(req, res, session)) return;
    } else if (!authorizeMobile(req, res, session)) {
      return;
    }

    const docId = req.params.docId;
    const target = session.documents.find((d) => d.id === docId);
    if (target) {
      session.totalBytes = Math.max(0, session.totalBytes - target.size);
      session.documents = session.documents.filter((d) => d.id !== docId);
      broadcastAll(session, {
        type: 'document:deleted',
        docId,
      });
    }

    session.lastActivityAt = Date.now();
    res.json({ ok: true });
  });

  // 7. Disconnect & terminate session (clears temporary documents and invalidates tokens)
  app.post('/api/mobile-scan/sessions/:sid/disconnect', (req: Request, res: Response) => {
    const session = sessions.get(req.params.sid);
    if (!session) {
      res.json({ ok: true });
      return;
    }

    const hasDesktopHeader = Boolean(req.headers['x-cghs-user']);
    if (hasDesktopHeader) {
      if (!authorizeDesktop(req, res, session)) return;
    } else if (!authorizeMobile(req, res, session)) {
      return;
    }

    terminateSession(session, 'disconnected');
    sessions.delete(session.sessionId);
    res.json({ ok: true, status: 'disconnected' });
  });

  // WebSocket Upgrade Handling for `/ws/mobile-scanner` (does not interfere with Vite paths)
  httpServer.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const reqUrl = request.url || '';
    if (!reqUrl.startsWith('/ws/mobile-scanner')) {
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      let boundSession: MobileScanSession | null = null;
      let boundRole: 'desktop' | 'mobile' | null = null;

      // Require client to authenticate within 8 seconds of opening WebSocket
      const authTimeout = setTimeout(() => {
        if (!boundSession) {
          ws.close(4001, 'Authentication timeout');
        }
      }, 8000);

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString()) as {
            type?: string;
            sessionId?: string;
            role?: 'desktop' | 'mobile';
            token?: string;
            username?: string;
          };

          if (msg.type === 'auth') {
            clearTimeout(authTimeout);
            const session = sessions.get(String(msg.sessionId || ''));
            if (!session || session.connectionStatus === 'disconnected' || session.connectionStatus === 'expired') {
              ws.send(JSON.stringify({ type: 'auth:error', error: 'Session unavailable or expired.' }));
              ws.close(4004, 'Session unavailable');
              return;
            }

            if (msg.role === 'desktop') {
              const uname = String(msg.username || '').trim();
              if (
                !safeHashEqual(session.desktopTokenHash, String(msg.token || '')) ||
                !uname ||
                uname.toLowerCase() !== session.ownerUsername.toLowerCase()
              ) {
                ws.send(JSON.stringify({ type: 'auth:error', error: 'Unauthorized desktop socket.' }));
                ws.close(4003, 'Unauthorized');
                return;
              }
              boundSession = session;
              boundRole = 'desktop';
              session.desktopSockets.add(ws);
              session.lastActivityAt = Date.now();
              ws.send(
                JSON.stringify({
                  type: 'session:state',
                  status: session.connectionStatus,
                  mobileDeviceLabel: session.mobileDeviceLabel,
                  uploadProgress: session.uploadProgress,
                  documents: session.documents,
                  expiresAt: session.expiresAt,
                })
              );
            } else if (msg.role === 'mobile') {
              if (!session.mobileTokenHash || !safeHashEqual(session.mobileTokenHash, String(msg.token || ''))) {
                ws.send(JSON.stringify({ type: 'auth:error', error: 'Unauthorized mobile socket.' }));
                ws.close(4003, 'Unauthorized');
                return;
              }
              boundSession = session;
              boundRole = 'mobile';
              session.mobileSockets.add(ws);
              session.lastActivityAt = Date.now();
              ws.send(
                JSON.stringify({
                  type: 'session:state',
                  status: session.connectionStatus,
                  uploadProgress: session.uploadProgress,
                  documents: session.documents.map((d) => ({
                    id: d.id,
                    name: d.name,
                    type: d.type,
                    size: d.size,
                    pageCount: d.pageCount,
                    uploadedAt: d.uploadedAt,
                  })),
                  expiresAt: session.expiresAt,
                })
              );
            } else {
              ws.close(4000, 'Invalid role');
            }
          } else if (msg.type === 'ping' && boundSession) {
            boundSession.lastActivityAt = Date.now();
            ws.send(JSON.stringify({ type: 'pong' }));
          }
        } catch {
          // ignore malformed frames
        }
      });

      ws.on('close', () => {
        clearTimeout(authTimeout);
        if (!boundSession || !boundRole) return;
        if (boundRole === 'desktop') {
          boundSession.desktopSockets.delete(ws);
        } else {
          boundSession.mobileSockets.delete(ws);
        }
      });
    });
  });
}
