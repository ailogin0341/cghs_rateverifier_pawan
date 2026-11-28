import 'dotenv/config';
import express from 'express';
import type { Request, Response } from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { attachMobileScannerServer } from './mobileScanServer.ts';
import { attachSupabaseServer } from './supabaseServer.ts';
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
  amount: number;
  discount: number;
  netAmount: number;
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
    process.env.VITE_GEMINI_API_KEY,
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
          treatment: {
            type: Type.STRING,
            description: 'Exact treatment/investigation/medicine name as printed.',
          },
          qty: {
            type: Type.NUMBER,
            description: 'Numeric quantity (default 1).',
          },
          unitRate: {
            type: Type.NUMBER,
            description: 'Printed unit rate per qty if shown, else 0.',
          },
          discount: {
            type: Type.NUMBER,
            description: 'Discount amount if printed, else 0.',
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

const EXTRACTION_SYSTEM_INSTRUCTION = `Extract EVERY billed line item from the Indian medical bill strictly in exact top-to-bottom serial order (S. No. 1, 2, 3...).
- Never group, sort, reorder, or omit rows (include bed/ICU charges, doctor visits, scans, admission, registration, diet, nursing, lab tests, medicines).
- Keep full description as printed. Parse Qty ("2 Days" -> 2) and Amount ("13,000" -> 13000) as plain numbers. Exclude grand total/subtotal rows.
- For billMeta (patientName, hospitalName, billNumber, billDate) and item date/unitRate: extract ONLY if clearly printed on the bill; leave "" or 0 if not printed — NEVER guess or invent missing data.`;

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
  return rawItems.map((it) => {
    const qty = Number(it.qty) > 0 ? Number(it.qty) : 1;
    const netAmount = Number(it.netAmount ?? it.amount) || 0;
    const discount = Number(it.discount) || 0;
    const amount = Number(it.amount) || netAmount + discount;
    const unitRate = Number(it.unitRate) || (qty > 0 ? amount / qty : amount);

    return {
      billPage: pageNum,
      date: String(it.date || '').trim(),
      treatment: String(it.treatment || '').trim(),
      qty,
      unitRate,
      amount,
      discount,
      netAmount,
    };
  });
}

export interface CreateAppOptions {
  httpServer?: http.Server;
}

export function createApp(options: CreateAppOptions = {}) {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '50mb' }));

  if (options.httpServer) {
    attachMobileScannerServer(app, options.httpServer);
  } else {
    app.all('/api/mobile-scan/*', (_req: Request, res: Response) => {
      res.status(501).json({
        error: 'Live QR mobile-to-PC scanning requires a persistent Node server with WebSockets.',
      });
    });
  }
  attachSystemScannerServer(app);
  attachSupabaseServer(app);

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, runtime: process.env.VERCEL ? 'vercel-serverless' : 'node' });
  });

  app.post('/api/extract-bill', async (req: Request, res: Response) => {
    const startedAt = Date.now();
    try {
      const { files, rawText, pageOffset } = req.body as {
        files?: UploadedFilePayload[];
        rawText?: string;
        pageOffset?: number;
      };

      if ((!files || files.length === 0) && (!rawText || !rawText.trim())) {
        res.status(400).json({ error: 'No bill files or text provided.' });
        return;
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
      const rawMessage = err instanceof Error ? err.message : 'Failed to extract bill.';
      const message =
        status === 429
          ? 'API rate limit (429) reached temporarily on the OCR service.'
          : status === 504
            ? 'OCR timed out (504) while reading this document. Please retry or split large multi-page PDFs into smaller pages.'
            : rawMessage;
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
