import 'dotenv/config';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { attachMobileScannerServer } from './mobileScanServer.ts';
import { attachSupabaseServer, verifySupabaseSessionIfConfigured } from './supabaseServer.ts';
import { attachSystemScannerServer } from './systemScanServer.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;

interface UploadedFilePayload {
  name: string;
  type: string;
  data: string;
}

interface ExtractedBillItem {
  srNo: number;
  billPage: number;
  date: string;
  treatment: string;
  qty: number;
  unitRate: number;
  tariffAmount?: number;
  amount: number;
  discount: number;
  netAmount: number;
  sectionName?: string;
  rawText?: string;
}

function parseDataUrl(dataUrl: string, fallbackMime: string): { mimeType: string; base64: string } {
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (match) {
    return { mimeType: match[1], base64: match[2] };
  }
  return { mimeType: fallbackMime || 'image/jpeg', base64: dataUrl };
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

function getGeminiApiKey(): string {
  const candidates = [
    process.env.GEMINI_API_KEY,
    process.env.GOOGLE_API_KEY,
    process.env.GOOGLE_GEMINI_API_KEY,
    process.env.GOOGLE_GENERATIVE_AI_API_KEY,
  ];
  for (const raw of candidates) {
    const cleaned = cleanEnvValue(raw);
    if (cleaned && cleaned !== 'MY_GEMINI_API_KEY') {
      return cleaned;
    }
  }
  return '';
}

function createGeminiClient(): GoogleGenAI {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    const err = new Error(
      'GEMINI_API_KEY is not configured on the server. Add GEMINI_API_KEY in Vercel Project Settings -> Environment Variables (Production & Preview) and Redeploy, or check Settings > Secrets.'
    ) as Error & { status?: number };
    err.status = 503;
    throw err;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      timeout: 90000,
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

const BILL_ITEM_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    billMeta: {
      type: Type.OBJECT,
      description: 'Bill header metadata ONLY if clearly printed on this page. Use empty string "" if missing or uncertain — NEVER invent values.',
      properties: {
        patientName: { type: Type.STRING, description: 'Printed patient name, else "".' },
        hospitalName: { type: Type.STRING, description: 'Printed hospital/clinic name, else "".' },
        billNumber: { type: Type.STRING, description: 'Printed bill/invoice number, else "".' },
        billDate: { type: Type.STRING, description: 'Printed bill date (YYYY-MM-DD or as printed), else "".' },
      },
    },
    items: {
      type: Type.ARRAY,
      description: 'Line items strictly in top-to-bottom printed serial order.',
      items: {
        type: Type.OBJECT,
        properties: {
          srNo: {
            type: Type.INTEGER,
            description: 'Printed serial number (1, 2, 3...).',
          },
          date: {
            type: Type.STRING,
            description: 'Item date if printed, else empty string.',
          },
          sectionName: {
            type: Type.STRING,
            description: 'Printed section heading above this row (e.g. ANAESTHESIA, CLINICAL PATHOLOGY, GEN UNITS), else "".',
          },
          treatment: {
            type: Type.STRING,
            description: 'Exact treatment/investigation/medicine name as printed.',
          },
          qty: {
            type: Type.NUMBER,
            description: 'Numeric quantity (default 1). Extract from "2Days", "2 Nos", Qty column, etc.',
          },
          unitRate: {
            type: Type.NUMBER,
            description: 'Printed unit rate per qty if shown, else 0.',
          },
          tariffAmount: {
            type: Type.NUMBER,
            description: 'Printed Tariff Amount column if present, else 0.',
          },
          discount: {
            type: Type.NUMBER,
            description: 'Discount / Concession amount if printed, else 0.',
          },
          netAmount: {
            type: Type.NUMBER,
            description: 'Final billed amount (₹) as a plain number.',
          },
        },
        required: ['srNo', 'treatment', 'qty', 'netAmount'],
      },
    },
  },
  required: ['items'],
};

const EXTRACTION_SYSTEM_INSTRUCTION = `Extract EVERY billed line item from the Indian medical bill strictly in exact top-to-bottom printed serial order (S. No. 1, 2, 3...).
- Never group, sort, reorder, merge, or invent rows. Preserve exact line sequence from top to bottom (including bed/ICU charges, doctor visits, lab investigations, scans, admission, registration, billing adjustments, nursing, surgeries, implants, consumables, and medicines).
- STRICTLY EXCLUDE non-billable/irrelevant lines: hospital headers/addresses/phone/email/GSTIN/PAN, patient demographics (UHID, MR No, IPD/OPD No, Age/Sex, DOA/DOD), table column headings ("S.No", "Particulars", "Qty", "Rate", "Amount"), pure section sub-headers, tax summary rows (CGST/SGST/IGST/Taxable Value), bill summary totals ("Sub-Total", "Grand Total", "Net Payable", "Advance Paid", "Balance Due", "Round Off", "Amount in Words"), and signatures/footers.
- IMPORTANT: Keep genuine clinical tests/procedures that contain "Total", such as "Total Bilirubin", "Total Protein", "Total Cholesterol", "Total WBC/Leukocyte Count", or "Total Hip/Knee Replacement".
- Keep full item description as printed (do NOT drop prefixes like "SURGERY FEES SCODE:..." or "OG3:2Days-PROF CHARGES"). Extract numeric qty accurately ("2Days" -> 2, "10 x 15" -> qty 10 & unitRate 15, "5 Nos" -> 5, "3 Tabs" -> 3) and netAmount ("13,000.00" -> 13000) as plain numbers.
- For billMeta (patientName, hospitalName, billNumber, billDate) and item date/unitRate/tariffAmount/sectionName: extract ONLY if clearly printed on the bill; leave "" or 0 if not printed.`;

const SERVER_IRRELEVANT_EXACT_OR_PREFIX_RE =
  /^(?:(?:s\.?\s*no|sr\.?\s*no|sr\.?\s*#|serial\s*no|particulars|description|service\s*name|item\s*name|item\s*description|procedure\s*name|hsn\s*\/?\s*sac|qty|quantity|unit\s*rate|rate|amount|net\s*amount|gross\s*amount|sub[\s-]*total|subtotal|grand\s*total|gross\s*total|net\s*total|bill\s*total|total\s*(?:bill|amount|charges?|payable|claim(?:ed)?|due|discount|tax|gst|value|quantity|qty)?|net\s*(?:bill\s*)?payable|amount\s*payable|total\s*payable|balance\s*(?:due|payable|amount)?|amount\s*paid|total\s*paid|paid\s*amount|advance\s*(?:paid|received|adjusted)?|deposit\s*(?:paid|received)?|refund\s*(?:amount)?|less\s*[:\-]?\s*discount|discount\s*(?:allowed|given|amount|total)?|co[\s-]*pay(?:ment)?|patient\s*(?:share|liability|payable)|round(?:ing)?\s*off|taxable\s*(?:value|amount)|vat|service\s*tax|amount\s*in\s*words|rupees\s+.+\s+only|authorized\s*signatory|authorised\s*signatory|for\s+hospital|cashier\s*signature|patient\s*signature|thank\s*you|thanks\s*for\s*visiting|page\s+\d+\s+of\s+\d+|printed\s*(?:on|by|date))\b|(?:c|s|i|ut)?gst\b(?:\s*[@:\-]|\s*\d|\s*(?:amount|total)\b|\s*$)|e\.?\s*&?\s*o\.?\s*e\.?(?:\b|$))/i;

const SERVER_IRRELEVANT_METADATA_RE =
  /\b(?:gstin|gst\s*no|pan\s*(?:no|number)|tan\s*(?:no|number)|cin\s*(?:no|number)|uhid|mr\s*no|mrn|ipd\s*(?:no|number|id)|opd\s*(?:no|number|id)|reg(?:istration)?\s*no|bill\s*(?:no|number)|invoice\s*(?:no|number)|receipt\s*(?:no|number)|voucher\s*no|d\.?o\.?a|d\.?o\.?d|admission\s*date|discharge\s*date|patient\s*name|guardian\s*name|pin\s*code|pincode|helpline|toll\s*free)\b|\b(?:age\s*[:/]\s*\d+|(?:sex|gender)\s*[:/]|(?:bed|room|ward)\s*no\.?\s*[:\-]|(?:phone|mobile|tel)\s*(?:no\.?)?\s*[:\-]|e-?mail\s*[:\-]|www\.|https?:\/\/)/i;

const SERVER_SECTION_HEADING_RE =
  /^(?:pharmacy|medicines?|drugs?|consumables?|implants?|disposables?|pathology|biochemistry|haematology|hematology|microbiology|serology|radiology|imaging|diagnostics?|investigations?|room\s*charges?|bed\s*charges?|ward\s*charges?|doctor\s*charges?|consultation\s*charges?|OT\s*charges?|operation\s*theatre|surgery\s*charges?|nursing\s*charges?|other\s*charges?|miscellaneous|summary|bill\s*summary|breakup|details)$/i;

function isIrrelevantBillLineServer(raw: string): boolean {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!text || text.length < 2) return true;
  if (/^[\d\W_]+$/.test(text)) return true;

  if (
    /^total\s+(?:bilirubin|protein|cholesterol|triglyceride|thyroxine|t3|t4|psa|ige|iga|igg|igm|ldh|cpk|calcium|iron|tibc|count|leukocyte|leucocyte|wbc|rbc|platelet|hip|knee|joint|abdominal|parenteral|body)/i.test(
      text
    )
  ) {
    return false;
  }

  if (SERVER_IRRELEVANT_EXACT_OR_PREFIX_RE.test(text)) return true;
  if (SERVER_IRRELEVANT_METADATA_RE.test(text)) return true;
  if (SERVER_SECTION_HEADING_RE.test(text)) return true;
  if (/\b(?:sub[\s-]*total|grand\s*total|net\s*payable|amount\s*in\s*words|balance\s*due|round\s*off)\b/i.test(text)) {
    return true;
  }
  return false;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function extractErrorStatus(err: unknown): number {
  if (typeof err === 'object' && err !== null) {
    const maybeStatus = (err as { status?: unknown }).status;
    if (typeof maybeStatus === 'number') return maybeStatus;
    const maybeCode = (err as { code?: unknown }).code;
    if (typeof maybeCode === 'number') return maybeCode;
  }
  const msg = err instanceof Error ? err.message : String(err || '');
  if (msg.includes('504') || msg.includes('DEADLINE_EXCEEDED') || msg.includes('ETIMEDOUT') || msg.toLowerCase().includes('timeout')) {
    return 504;
  }
  if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED')) return 429;
  if (msg.includes('503') || msg.includes('UNAVAILABLE')) return 503;
  if (msg.includes('404') || msg.includes('NOT_FOUND')) return 404;
  if (msg.includes('403') || msg.includes('API_KEY_INVALID') || msg.includes('PERMISSION_DENIED')) {
    return 403;
  }
  return 500;
}

async function generateWithRetry(
  ai: GoogleGenAI,
  params: Omit<Parameters<GoogleGenAI['models']['generateContent']>[0], 'model'>
) {
  const models: Array<{
    name: string;
    thinkingLevel?: ThinkingLevel;
    delays: number[];
  }> = [
    { name: 'gemini-3.1-flash-lite', delays: [800] },
    { name: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW, delays: [1200] },
  ];
  let lastError: unknown;

  for (const entry of models) {
    for (let attempt = 0; attempt <= entry.delays.length; attempt++) {
      try {
        const config = entry.thinkingLevel
          ? {
              ...params.config,
              thinkingConfig: { thinkingLevel: entry.thinkingLevel },
            }
          : params.config;

        return await ai.models.generateContent({
          model: entry.name,
          contents: params.contents,
          config,
        });
      } catch (err) {
        lastError = err;
        const status = extractErrorStatus(err);
        if (status === 404) {
          break; // Try next fallback model without waiting
        }
        const isTransient =
          status === 429 ||
          status === 503 ||
          status === 504 ||
          status === 408 ||
          status === 500;
        if (!isTransient) {
          throw err;
        }
        if (attempt < entry.delays.length) {
          await sleep(entry.delays[attempt]);
          continue;
        }
      }
    }
  }

  throw lastError;
}

function mapRawItems(
  rawItems: Array<Record<string, unknown>>,
  pageNum: number
): Omit<ExtractedBillItem, 'srNo'>[] {
  const mapped: Omit<ExtractedBillItem, 'srNo'>[] = [];
  for (const it of rawItems) {
    const treatment = String(it.treatment || '').replace(/\s+/g, ' ').trim();
    if (!treatment || isIrrelevantBillLineServer(treatment)) continue;

    const rawQty = Number(it.qty);
    const qty = Number.isFinite(rawQty) && rawQty > 0 ? rawQty : 1;
    const rawNet = Number(it.netAmount ?? it.amount);
    const netAmount = Number.isFinite(rawNet) ? Math.max(0, rawNet) : 0;
    if (netAmount <= 0) continue;

    const rawDiscount = Number(it.discount);
    const discount = Number.isFinite(rawDiscount) && rawDiscount > 0 ? rawDiscount : 0;
    const rawAmount = Number(it.amount);
    const amount = Number.isFinite(rawAmount) && rawAmount > 0 ? rawAmount : netAmount + discount;
    const rawUnitRate = Number(it.unitRate);
    const unitRate =
      Number.isFinite(rawUnitRate) && rawUnitRate > 0
        ? rawUnitRate
        : qty > 0
          ? Number((amount / qty).toFixed(2))
          : amount;

    const rawTariff = Number(it.tariffAmount);
    const tariffAmount = Number.isFinite(rawTariff) && rawTariff > 0 ? rawTariff : undefined;
    const sectionName = typeof it.sectionName === 'string' ? it.sectionName.trim() : undefined;

    mapped.push({
      billPage: pageNum,
      date: String(it.date || '').trim(),
      treatment,
      qty,
      unitRate,
      tariffAmount,
      amount,
      discount,
      netAmount,
      sectionName: sectionName || undefined,
      rawText: treatment,
    });
  }
  return mapped;
}

export interface CreateAppOptions {
  httpServer?: http.Server;
}

const ALLOWED_OCR_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'application/pdf']);
const ocrRateWindow = new Map<string, { count: number; resetAt: number }>();

function getTrustedOrigins(req: Request): Set<string> {
  const trusted = new Set<string>();
  const rawHosts = [
    req.get('host'),
    typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0]
      : '',
  ];
  for (const h of rawHosts) {
    const host = String(h || '').trim();
    if (host && /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(host)) {
      trusted.add(`http://${host}`);
      trusted.add(`https://${host}`);
    }
  }
  for (const rawUrl of [
    process.env.APP_URL,
    process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '',
    process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
      : '',
    process.env.VERCEL_BRANCH_URL ? `https://${process.env.VERCEL_BRANCH_URL}` : '',
  ]) {
    const val = String(rawUrl || '').trim();
    if (!val || val === 'MY_APP_URL') continue;
    try {
      trusted.add(new URL(val).origin);
    } catch {
      // ignore invalid URL
    }
  }
  return trusted;
}

function isOriginAllowed(origin: string, req: Request): boolean {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const trusted = getTrustedOrigins(req);
    if (trusted.has(parsed.origin)) return true;
    const h = parsed.hostname.toLowerCase();
    if (h === 'localhost' || h === '127.0.0.1') return true;
    return false;
  } catch {
    return false;
  }
}

export function createApp(options: CreateAppOptions = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  // Security & search-crawler indexing headers across HTML and API responses
  app.use((req: Request, res: Response, next: NextFunction) => {
    const reqPath = (req.path || '').toLowerCase().replace(/\/+$/, '') || '/';
    if (
      reqPath === '/api' ||
      reqPath.startsWith('/api/') ||
      reqPath === '/claim-status' ||
      reqPath === '/mobile' ||
      reqPath === '/pair' ||
      req.query?.claimStatus === '1'
    ) {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    } else if (reqPath === '/robots.txt') {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    } else if (reqPath === '/sitemap.xml') {
      res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
    res.setHeader('X-XSS-Protection', '0');
    if (req.secure || req.headers['x-forwarded-proto'] === 'https' || process.env.VERCEL) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://cdn.jsdelivr.net",
        "worker-src 'self' blob: https://cdn.jsdelivr.net",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' data: https://fonts.gstatic.com",
        "img-src 'self' data: blob:",
        "media-src 'self' blob: mediastream:",
        "connect-src 'self' ws: wss: https://*.supabase.co wss://*.supabase.co https://api.openai.com https://cdn.jsdelivr.net https://tessdata.projectnaptha.com",
        "frame-src 'self' blob: data:",
        "object-src 'self' blob: data:",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'self' https://aistudio.google.com https://*.google.com https://*.usercontent.goog https://*.googleusercontent.com https://*.run.app",
      ].join('; ')
    );
    next();
  });

  // Block direct HTTP access to dotfiles, SQL schema, server sources, and config files
  app.use((req: Request, res: Response, next: NextFunction) => {
    const p = (req.path || '').toLowerCase();
    const isViteDevDep =
      process.env.NODE_ENV !== 'production' && p.startsWith('/node_modules/.vite/');
    const isHiddenDotPath =
      !isViteDevDep &&
      p.split('/').some((seg) => seg.startsWith('.') && seg !== '.well-known');
    const blockedServerFile =
      p === '/server.ts' ||
      p === '/supabaseserver.ts' ||
      p === '/claimportalserver.ts' ||
      p === '/nominalrollserver.ts' ||
      p === '/mobilescanserver.ts' ||
      p === '/systemscanserver.ts' ||
      p === '/portalmonitoringserver.ts' ||
      p === '/portalupdatesserver.ts' ||
      p === '/medicalformsserver.ts' ||
      p === '/visitorlocationserver.ts' ||
      p === '/supabase_schema.sql' ||
      p === '/walkthrough.md' ||
      p === '/package.json' ||
      p === '/package-lock.json' ||
      p === '/bun.lock' ||
      p === '/tsconfig.json' ||
      p === '/vercel.json' ||
      p.endsWith('.sql') ||
      (process.env.NODE_ENV === 'production' && (p.endsWith('.ts') || p.endsWith('.tsx')));
    if (isHiddenDotPath || blockedServerFile) {
      res.status(404).send('Not found');
      return;
    }
    next();
  });

  // Strict CORS origin validation and non-cacheable JSON behavior for API endpoints
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    const origin = String(req.headers.origin || '').trim();
    if (origin) {
      if (!isOriginAllowed(origin, req)) {
        res.status(403).json({ error: 'Cross-origin request denied by server policy.' });
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-cghs-user');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: '50mb' }));

  attachMobileScannerServer(app);
  attachSystemScannerServer(app);
  attachSupabaseServer(app);

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, runtime: process.env.VERCEL ? 'vercel-serverless' : 'node' });
  });

  app.post('/api/extract-bill', verifySupabaseSessionIfConfigured, async (req: Request, res: Response) => {
    const startedAt = Date.now();
    try {
      const rateKey =
        (req as { sbAuth?: { uid?: string } }).sbAuth?.uid ||
        String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
        req.ip ||
        'unknown';
      const now = Date.now();
      if (ocrRateWindow.size > 3000) {
        for (const [k, v] of ocrRateWindow.entries()) {
          if (v.resetAt <= now) ocrRateWindow.delete(k);
        }
      }
      const rEntry = ocrRateWindow.get(rateKey);
      if (rEntry && rEntry.resetAt > now) {
        if (rEntry.count >= 25) {
          res.status(429).json({ error: 'Too many OCR requests. Please wait a few minutes before trying again.' });
          return;
        }
        rEntry.count += 1;
      } else {
        ocrRateWindow.set(rateKey, { count: 1, resetAt: now + 15 * 60 * 1000 });
      }

      const { files, rawText, pageOffset } = req.body as {
        files?: UploadedFilePayload[];
        rawText?: string;
        pageOffset?: number;
      };

      if ((!files || files.length === 0) && (!rawText || !rawText.trim())) {
        res.status(400).json({ error: 'No bill files or text provided.' });
        return;
      }

      if (files && (!Array.isArray(files) || files.length > 25)) {
        res.status(400).json({ error: 'Maximum 25 bill files are allowed per extraction batch.' });
        return;
      }

      if (rawText && String(rawText).length > 200_000) {
        res.status(400).json({ error: 'Pasted bill text exceeds 200,000 characters limit.' });
        return;
      }

      if (files && files.length > 0) {
        for (const f of files) {
          if (!f || typeof f.data !== 'string' || !f.data.trim()) {
            res.status(400).json({ error: 'Each uploaded bill file must include valid base64 data.' });
            return;
          }
          const { mimeType, base64 } = parseDataUrl(f.data, f.type);
          const cleanMime = mimeType.toLowerCase();
          if (!ALLOWED_OCR_MIMES.has(cleanMime)) {
            res.status(400).json({ error: `Unsupported file type (${cleanMime}). Only JPEG, PNG, WEBP, or PDF are allowed.` });
            return;
          }
          const approxBytes = Math.floor((base64.length * 3) / 4);
          if (approxBytes <= 0 || approxBytes > 15 * 1024 * 1024) {
            res.status(413).json({ error: 'Each bill file must be between 1 byte and 15 MB.' });
            return;
          }
        }
      }

      const ai = createGeminiClient();
      const allItems: ExtractedBillItem[] = [];

      const mergedMeta = {
        patientName: '',
        hospitalName: '',
        billNumber: '',
        billDate: '',
      };

      const mergeMeta = (meta?: Record<string, unknown>) => {
        if (!meta) return;
        if (!mergedMeta.patientName && typeof meta.patientName === 'string' && meta.patientName.trim()) {
          mergedMeta.patientName = meta.patientName.trim();
        }
        if (!mergedMeta.hospitalName && typeof meta.hospitalName === 'string' && meta.hospitalName.trim()) {
          mergedMeta.hospitalName = meta.hospitalName.trim();
        }
        if (!mergedMeta.billNumber && typeof meta.billNumber === 'string' && meta.billNumber.trim()) {
          mergedMeta.billNumber = meta.billNumber.trim();
        }
        if (!mergedMeta.billDate && typeof meta.billDate === 'string' && meta.billDate.trim()) {
          mergedMeta.billDate = meta.billDate.trim();
        }
      };

      if (files && files.length > 0) {
        const startPage = Math.max(1, Number(pageOffset) || 1);
        const pageResults: Array<Omit<ExtractedBillItem, 'srNo'>[]> = new Array(files.length);
        const pageMetas: Array<Record<string, unknown> | undefined> = new Array(files.length);
        const concurrency = 3;
        let nextIndex = 0;

        const worker = async () => {
          while (nextIndex < files.length) {
            const idx = nextIndex++;
            const file = files[idx];
            const pageNum = startPage + idx;
            const { mimeType, base64 } = parseDataUrl(file.data, file.type);

            const response = await generateWithRetry(ai, {
              contents: {
                parts: [
                  {
                    inlineData: {
                      mimeType,
                      data: base64,
                    },
                  },
                  {
                    text: `Extract every billed line item and printed bill header metadata (only if clearly visible) from Page ${pageNum} (${file.name}) in exact top-to-bottom serial order.`,
                  },
                ],
              },
              config: {
                systemInstruction: EXTRACTION_SYSTEM_INSTRUCTION,
                responseMimeType: 'application/json',
                responseSchema: BILL_ITEM_SCHEMA,
              },
            });

            const rawJson = (response.text ?? '{"items":[]}').trim();
            const parsed = JSON.parse(rawJson) as {
              billMeta?: Record<string, unknown>;
              items?: Array<Record<string, unknown>>;
            };
            pageMetas[idx] = parsed.billMeta;
            const pageItems = Array.isArray(parsed.items) ? parsed.items : [];
            pageResults[idx] = mapRawItems(pageItems, pageNum);
          }
        };

        await Promise.all(
          Array.from({ length: Math.min(concurrency, files.length) }, () => worker())
        );

        for (const meta of pageMetas) {
          mergeMeta(meta);
        }

        for (const pageItems of pageResults) {
          if (!pageItems) continue;
          for (const item of pageItems) {
            allItems.push({
              srNo: allItems.length + 1,
              ...item,
            });
          }
        }
      } else if (rawText && rawText.trim()) {
        const response = await generateWithRetry(ai, {
          contents: `Extract every line item from this pasted medical bill text in exact serial order:\n\n${rawText}`,
          config: {
            systemInstruction: EXTRACTION_SYSTEM_INSTRUCTION,
            responseMimeType: 'application/json',
            responseSchema: BILL_ITEM_SCHEMA,
          },
        });

        const rawJson = (response.text ?? '{"items":[]}').trim();
        const parsed = JSON.parse(rawJson) as {
          billMeta?: Record<string, unknown>;
          items?: Array<Record<string, unknown>>;
        };
        mergeMeta(parsed.billMeta);
        const items = Array.isArray(parsed.items) ? parsed.items : [];
        for (const item of mapRawItems(items, 1)) {
          allItems.push({
            srNo: allItems.length + 1,
            ...item,
          });
        }
      }

      res.json({ items: allItems, billMeta: mergedMeta, elapsedMs: Date.now() - startedAt });
    } catch (err) {
      const status = extractErrorStatus(err);
      const message =
        status === 429
          ? 'API rate limit (429) reached temporarily on the OCR service.'
          : status === 504
            ? 'OCR timed out (504) while reading this document. Please retry or split large multi-page PDFs into smaller pages.'
            : status === 503
              ? 'OCR service is not configured or temporarily unavailable.'
              : 'Unable to extract bill items from the uploaded document.';
      console.error('Bill extraction error:', err);
      res.status(status).json({ error: message });
    } finally {
      // Release temporary base64 image payloads from memory immediately after OCR
      const body = req.body as { files?: UploadedFilePayload[] } | undefined;
      if (body && Array.isArray(body.files)) {
        for (const f of body.files) {
          if (f && typeof f === 'object') {
            f.data = '';
          }
        }
        body.files.length = 0;
      }
    }
  });

  // Ensure unmatched /api/* routes always return JSON (never Express HTML 404 or SPA HTML)
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Ensure JSON parser errors (400/413) and uncaught /api/* errors always return JSON
  app.use('/api', (err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    const errObj = err as {
      status?: number;
      statusCode?: number;
      type?: string;
      message?: string;
    } | null;
    const rawStatus = Number(errObj?.status || errObj?.statusCode) || 500;
    const safeStatus =
      req.path.startsWith('/supabase/') && (rawStatus === 502 || rawStatus === 503 || rawStatus === 504)
        ? 500
        : rawStatus;
    if (errObj?.type === 'entity.too.large' || safeStatus === 413) {
      res.status(413).json({
        error: 'Uploaded payload is too large. Please scan fewer pages or reduce image resolution.',
      });
      return;
    }
    if (errObj?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
      res.status(400).json({ error: 'Invalid JSON request payload.' });
      return;
    }
    console.error('Unhandled /api error:', err);
    res.status(safeStatus >= 400 && safeStatus < 600 ? safeStatus : 500).json({
      error: errObj?.message || 'Internal server error.',
    });
  });

  return app;
}

async function startServer() {
  const httpServer = http.createServer();
  const app = createApp({ httpServer });
  httpServer.on('request', app);

  if (process.env.NODE_ENV !== 'production') {
    app.use(express.static(path.resolve(__dirname, 'public')));
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  httpServer.requestTimeout = 180_000;
  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`CISF CGHS Audit server running on http://0.0.0.0:${PORT}`);
  });
}

const isDirectEntry =
  !process.env.VERCEL &&
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectEntry) {
  void startServer();
}
