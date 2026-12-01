import { createWorker, PSM, type Page, type Worker } from 'tesseract.js';
import type { AuditEntry, UploadedBillFile } from '../types/cghs';

export type OcrStageLabel =
  | 'Preparing Image'
  | 'Enhancing Document'
  | `Extracting Page ${number} of ${number}`
  | 'Recognizing Text'
  | 'Structuring Bill Items'
  | 'Matching CGHS Rates'
  | 'Extraction Completed';

export interface LocalBillMeta {
  patientName?: string;
  hospitalName?: string;
  billNumber?: string;
  billDate?: string;
}

export interface LocalOcrResult {
  entries: AuditEntry[];
  billMeta: LocalBillMeta;
  rawText: string;
  languagesUsed: string;
  uncertainCount: number;
}

interface PositionedWord {
  text: string;
  confidence: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  cx: number;
  cy: number;
}

interface ReconstructedLine {
  y0: number;
  y1: number;
  cy: number;
  words: PositionedWord[];
  text: string;
  confidence: number;
}

const HEADER_OR_SUMMARY_RE =
  /^(?:s\.?\s*no|sr\.?\s*no\.?|sr\.?\s*#|serial|particulars|description|service\s*name|item\s*name|qty|quantity|rate|unit\s*rate|amount|net\s*amount|total|sub\s*total|subtotal|grand\s*total|gross\s*total|bill\s*total|balance|net\s*payable|amount\s*payable|discount|gst|cgst|sgst|tax|round\s*off|authorized|signature|for\s+hospital|thank\s+you)\b/i;

const DATE_PATTERN = /\b(\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|\d{4}[-/]\d{1,2}[-/]\d{1,2})\b/;

async function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Unable to decode captured image in browser memory.'));
    img.src = src;
  });
}

/**
 * Enhances an image purely in temporary browser canvas memory for sharper Tesseract OCR
 * (grayscale normalization + crisp contrast + safe 1800px+ upscale for small bills).
 */
async function renderOcrEnhancedCanvas(file: UploadedBillFile): Promise<HTMLCanvasElement> {
  const img = await loadImageElement(file.data);
  const srcW = img.naturalWidth || img.width || 1200;
  const srcH = img.naturalHeight || img.height || 1600;

  // Upscale small/medium phone captures cleanly so small printed numbers recognize reliably
  const minTargetW = 1500;
  const maxTargetDim = 2400;
  let scale = 1;
  if (Math.max(srcW, srcH) < minTargetW) {
    scale = Math.min(2, minTargetW / Math.max(srcW, srcH));
  } else if (Math.max(srcW, srcH) > maxTargetDim) {
    scale = maxTargetDim / Math.max(srcW, srcH);
  }

  const outW = Math.max(100, Math.round(srcW * scale));
  const outH = Math.max(100, Math.round(srcH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new Error('Browser canvas 2D context unavailable for local OCR.');
  }

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, outW, outH);
  ctx.drawImage(img, 0, 0, outW, outH);

  // Subtle grayscale contrast stretch so faint hospital thermal/dot-matrix prints sharpen
  const imgData = ctx.getImageData(0, 0, outW, outH);
  const d = imgData.data;
  const len = outW * outH;
  let minL = 255;
  let maxL = 0;
  const gray = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    const p = i * 4;
    const g = Math.round(0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2]);
    gray[i] = g;
    if (i % 4 === 0) {
      if (g < minL) minL = g;
      if (g > maxL) maxL = g;
    }
  }
  const range = Math.max(48, maxL - minL);
  for (let i = 0; i < len; i++) {
    const norm = ((gray[i] - minL) / range) * 255;
    // Slight gamma / contrast boost around dark ink
    const boosted = Math.max(0, Math.min(255, Math.round((norm - 135) * 1.25 + 145)));
    const p = i * 4;
    d[p] = boosted;
    d[p + 1] = boosted;
    d[p + 2] = boosted;
    d[p + 3] = 255;
  }
  ctx.putImageData(imgData, 0, 0);
  return canvas;
}

function releaseCanvas(canvas: HTMLCanvasElement | null) {
  if (!canvas) return;
  try {
    const ctx = canvas.getContext('2d');
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
    canvas.width = 0;
    canvas.height = 0;
  } catch {
    // ignore cleanup failure
  }
}

function collectWordsFromPage(page: Page): PositionedWord[] {
  const words: PositionedWord[] = [];
  const blocks = page.blocks || [];
  for (const block of blocks) {
    for (const para of block.paragraphs || []) {
      for (const line of para.lines || []) {
        for (const w of line.words || []) {
          const text = String(w.text || '').trim();
          if (!text) continue;
          const b = w.bbox || line.bbox;
          if (!b) continue;
          words.push({
            text,
            confidence: Number(w.confidence) || 0,
            x0: b.x0,
            y0: b.y0,
            x1: b.x1,
            y1: b.y1,
            cx: (b.x0 + b.x1) / 2,
            cy: (b.y0 + b.y1) / 2,
          });
        }
      }
    }
  }
  return words;
}

function reconstructVisualRows(page: Page): ReconstructedLine[] {
  const words = collectWordsFromPage(page);
  if (words.length === 0) {
    return String(page.text || '')
      .split(/\r?\n/)
      .map((l, idx) => ({
        y0: idx * 20,
        y1: idx * 20 + 16,
        cy: idx * 20 + 8,
        words: [],
        text: l.trim(),
        confidence: Number(page.confidence) || 65,
      }))
      .filter((r) => r.text.length > 0);
  }

  // Sort top-to-bottom then left-to-right
  words.sort((a, b) => a.cy - b.cy || a.x0 - b.x0);

  const heights = words.map((w) => Math.max(8, w.y1 - w.y0)).sort((a, b) => a - b);
  const medianH = heights[Math.floor(heights.length / 2)] || 18;
  const rowThreshold = Math.max(8, medianH * 0.58);

  const rows: ReconstructedLine[] = [];
  for (const w of words) {
    let targetRow = rows.find((r) => Math.abs(r.cy - w.cy) <= rowThreshold);
    if (!targetRow) {
      targetRow = {
        y0: w.y0,
        y1: w.y1,
        cy: w.cy,
        words: [w],
        text: w.text,
        confidence: w.confidence,
      };
      rows.push(targetRow);
    } else {
      targetRow.words.push(w);
      targetRow.y0 = Math.min(targetRow.y0, w.y0);
      targetRow.y1 = Math.max(targetRow.y1, w.y1);
      targetRow.cy =
        targetRow.words.reduce((acc, item) => acc + item.cy, 0) / targetRow.words.length;
    }
  }

  rows.sort((a, b) => a.cy - b.cy);
  for (const row of rows) {
    row.words.sort((a, b) => a.x0 - b.x0);
    row.text = row.words.map((w) => w.text).join(' ').replace(/\s+/g, ' ').trim();
    row.confidence =
      row.words.reduce((acc, w) => acc + w.confidence, 0) / Math.max(1, row.words.length);
  }

  return rows.filter((r) => r.text.length > 0);
}

function extractNumericToken(raw: string): number | null {
  const cleaned = raw
    .replace(/[₹Rs.\s]/gi, '')
    .replace(/,(?=\d{2,3}(?:,|\b|\.))/g, '')
    .replace(/,/g, '');
  if (!/^\d+(?:\.\d{1,2})?$/.test(cleaned)) return null;
  const val = parseFloat(cleaned);
  return Number.isFinite(val) ? val : null;
}

function extractBillHeaderMeta(lines: ReconstructedLine[]): LocalBillMeta {
  const meta: LocalBillMeta = {};
  const topLines = lines.slice(0, Math.min(24, lines.length));

  for (const line of topLines) {
    const t = line.text;
    if (
      !meta.hospitalName &&
      /\b(hospital|medical\s*cent(?:er|re)|clinic|nursing\s*home|diagnostics|institute|healthcare|medicity|apollo|fortis|max|medanta|manipal)\b/i.test(
        t
      ) &&
      !/patient|name|doctor|bill|invoice|receipt/i.test(t.slice(0, 14))
    ) {
      meta.hospitalName = t.slice(0, 120);
    }
    if (!meta.patientName) {
      const m = t.match(/\bpatient(?:\s*name)?\s*[:\-–]\s*([A-Za-z.\s]{3,60})/i);
      if (m) {
        meta.patientName = m[1].replace(/\b(age|sex|gender|date|bill|ipd|opd).*$/i, '').trim();
      }
    }
    if (!meta.billNumber) {
      const m = t.match(/\b(?:bill|invoice|receipt)\s*(?:no|number|#)\.?\s*[:\-–]?\s*([A-Za-z0-9/-]{3,35})/i);
      if (m) {
        meta.billNumber = m[1].trim();
      }
    }
    if (!meta.billDate) {
      const m = t.match(/\b(?:bill\s*date|date|dt)\s*[:\-–]?\s*(\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|\d{4}[-/]\d{1,2}[-/]\d{1,2})/i);
      if (m) {
        meta.billDate = m[1].trim();
      } else {
        const anyDate = t.match(DATE_PATTERN);
        if (anyDate) meta.billDate = anyDate[1];
      }
    }
  }
  return meta;
}

function parseRowIntoAuditEntry(
  row: ReconstructedLine,
  pageNumber: number,
  fallbackDate: string,
  pageWidth: number
): AuditEntry | null {
  const rawLine = row.text.trim();
  if (!rawLine || rawLine.length < 3) return null;
  if (HEADER_OR_SUMMARY_RE.test(rawLine)) return null;
  // Skip metadata lines (phone numbers, addresses, GSTIN, header key-value lines)
  if (/\b(?:gstin|pan\s*no|uhid|mr\s*no|ipd\s*no|age\s*[:/]|phone|mobile|tel\s*:|email|www\.|http)\b/i.test(rawLine)) {
    return null;
  }

  let working = rawLine;
  // Strip optional leading serial number ("1.", "01 ", "1)")
  working = working.replace(/^\s*\d{1,3}[.)]?\s+/, '');

  // Extract date if present at start or inline
  let itemDate = fallbackDate;
  const dateMatch = working.match(DATE_PATTERN);
  if (dateMatch) {
    itemDate = dateMatch[1];
    working = working.replace(dateMatch[0], ' ').replace(/\s+/g, ' ').trim();
  }

  // Prefer bounding-box right-aligned numeric columns when words have spatial coordinates
  const tokens =
    row.words.length > 0
      ? row.words
          .filter((w) => !/^\d{1,3}[.)]?$/.test(w.text) || w.x0 > pageWidth * 0.2)
          .map((w) => w.text)
      : working.split(/\s+/);

  // Scan trailing numeric tokens from the right: e.g. [...treatment words...] [qty?] [rate?] [amount]
  const cleanTokens = working.split(/\s+/).filter(Boolean);
  const trailingNumbers: number[] = [];
  let cutIdx = cleanTokens.length;

  for (let i = cleanTokens.length - 1; i >= 0 && trailingNumbers.length < 4; i--) {
    const tok = cleanTokens[i];
    // Ignore currency symbol alone ("Rs", "₹", "INR")
    if (/^(?:₹|rs\.?|inr|\/-)$/i.test(tok)) {
      cutIdx = i;
      continue;
    }
    const strippedUnit = tok.replace(/(?:days?|nos?|tabs?|caps?|units?|hrs?)$/i, '');
    const num = extractNumericToken(strippedUnit);
    if (num !== null) {
      trailingNumbers.unshift(num);
      cutIdx = i;
    } else {
      break;
    }
  }

  // Check regex fallback when number glued to currency/text (e.g., "CBC Test ₹450.00")
  if (trailingNumbers.length === 0) {
    const endMatch = working.match(/^(.+?)\s+(?:₹|rs\.?\s*)?([\d,]+(?:\.\d{1,2})?)(?:\s*\/-)?$/i);
    if (endMatch) {
      const parsedVal = extractNumericToken(endMatch[2]);
      if (parsedVal !== null) {
        trailingNumbers.push(parsedVal);
        working = endMatch[1].trim();
        cutIdx = -1;
      }
    }
  } else {
    working = cleanTokens.slice(0, cutIdx).join(' ').trim();
  }

  if (trailingNumbers.length === 0) {
    return null;
  }

  // Strip stray trailing separators/punctuation from treatment name
  const treatment = working
    .replace(/^[-–—:.\s]+|[-–—:.\s]+$/g, '')
    .replace(/\b(?:@|x|\*)\s*$/i, '')
    .trim();

  if (!treatment || treatment.length < 2 || /^\d+$/.test(treatment)) {
    return null;
  }

  let qty = 1;
  let unitRate = 0;
  let billedAmount = trailingNumbers[trailingNumbers.length - 1];
  let discount = 0;

  if (trailingNumbers.length === 2) {
    const first = trailingNumbers[0];
    const last = trailingNumbers[1];
    // Heuristic: if first * last ≈ something or first <= 60 and first * rate ≈ last
    if (first > 0 && first <= 100 && last >= first) {
      if (Math.abs(first - last) < 0.01) {
        qty = 1;
        unitRate = first;
        billedAmount = last;
      } else {
        // Could be [Rate, Amount] or [Qty, Amount]
        if (first <= 31 && last / first >= 20) {
          qty = first;
          unitRate = Number((last / qty).toFixed(2));
          billedAmount = last;
        } else {
          qty = 1;
          unitRate = first;
          billedAmount = last;
        }
      }
    } else {
      unitRate = first;
      billedAmount = last;
    }
  } else if (trailingNumbers.length >= 3) {
    const maybeQty = trailingNumbers[0];
    const maybeRate = trailingNumbers[1];
    const maybeAmt = trailingNumbers[2];
    if (trailingNumbers.length === 4) {
      // [Qty, Rate, Discount, Net] or [Qty, Rate, Amount, Discount]
      qty = maybeQty > 0 && maybeQty <= 500 ? maybeQty : 1;
      unitRate = maybeRate;
      const fourth = trailingNumbers[3];
      if (fourth <= maybeAmt) {
        discount = maybeAmt > fourth ? Math.max(0, qty * unitRate - fourth) : 0;
        billedAmount = fourth;
      } else {
        billedAmount = maybeAmt;
      }
    } else if (maybeQty > 0 && maybeQty <= 500 && Math.abs(maybeQty * maybeRate - maybeAmt) <= Math.max(2, maybeAmt * 0.05)) {
      qty = maybeQty;
      unitRate = maybeRate;
      billedAmount = maybeAmt;
    } else {
      qty = maybeQty > 0 && maybeQty <= 100 ? maybeQty : 1;
      unitRate = maybeRate;
      billedAmount = maybeAmt;
    }
  } else {
    unitRate = billedAmount;
  }

  // Detect uncertain OCR confidence or suspicious decimal gaps
  const avgConf = Math.round(row.confidence || 75);
  const ocrUncertain =
    avgConf < 72 ||
    billedAmount <= 0 ||
    /[?~|]{2,}/.test(treatment) ||
    tokens.length === 0;

  return {
    srNo: 1,
    billPage: pageNumber,
    date: itemDate,
    treatment,
    cghsName: '',
    qty: qty > 0 ? qty : 1,
    billedRate: unitRate || billedAmount,
    billedAmount,
    discount,
    cghsCode: '',
    cghsRate: null,
    confidence: ocrUncertain ? `OCR ${avgConf}% (Verify)` : `OCR ${avgConf}%`,
    ocrConfidence: avgConf,
    ocrUncertain,
    status: 'Pending',
    remarks: `Page ${pageNumber} (Client Browser OCR${ocrUncertain ? ' · Verify row' : ''})`,
  };
}

/**
 * Runs 100% browser-local OCR using Tesseract.js WASM + Web Worker.
 * Strictly zero image data leaves the browser.
 */
export async function runLocalOcrOnFiles(
  files: UploadedBillFile[],
  options: {
    pageOffset?: number;
    signal?: AbortSignal;
    onProgress?: (stage: OcrStageLabel, detail?: string) => void;
  } = {}
): Promise<LocalOcrResult> {
  const { pageOffset = 1, signal, onProgress } = options;
  const imageFiles = files.filter((f) => f.type.startsWith('image/'));
  if (imageFiles.length === 0) {
    throw new Error('No camera image pages available for local browser OCR.');
  }

  onProgress?.('Preparing Image', 'Initializing browser OCR worker...');

  let worker: Worker | null = null;
  let languagesUsed = 'eng+hin';

  const workerOpts = {
    workerPath: '/tesseract/worker.min.js',
    corePath: '/tesseract',
    gzip: true,
  };

  try {
    try {
      worker = await createWorker(['eng', 'hin'], undefined, workerOpts);
    } catch {
      // Offline / restricted network fallback to English-only model
      languagesUsed = 'eng';
      worker = await createWorker('eng', undefined, workerOpts);
    }

    await worker.setParameters({
      tessedit_pageseg_mode: PSM.AUTO,
      preserve_interword_spaces: '1',
    });

    const allEntries: AuditEntry[] = [];
    const combinedMeta: LocalBillMeta = {};
    const pageTexts: string[] = [];

    for (let i = 0; i < imageFiles.length; i++) {
      if (signal?.aborted) {
        throw new DOMException('Scan cancelled', 'AbortError');
      }
      const pageNum = pageOffset + i;
      let canvas: HTMLCanvasElement | null = null;

      try {
        onProgress?.('Enhancing Document', `Enhancing Page ${i + 1} of ${imageFiles.length}...`);
        canvas = await renderOcrEnhancedCanvas(imageFiles[i]);
        const canvasWidth = canvas.width || 1500;

        if (signal?.aborted) {
          throw new DOMException('Scan cancelled', 'AbortError');
        }

        onProgress?.(
          `Extracting Page ${i + 1} of ${imageFiles.length}`,
          `Running local OCR (${languagesUsed.toUpperCase()})...`
        );
        onProgress?.('Recognizing Text', `Recognizing bill text on page ${i + 1}...`);

        const { data } = await worker.recognize(canvas, {}, { blocks: true, text: true });
        pageTexts.push(data.text || '');

        onProgress?.('Structuring Bill Items', `Structuring line items from page ${i + 1}...`);
        const rows = reconstructVisualRows(data);
        const pageMeta = extractBillHeaderMeta(rows);
        if (!combinedMeta.hospitalName && pageMeta.hospitalName) {
          combinedMeta.hospitalName = pageMeta.hospitalName;
        }
        if (!combinedMeta.patientName && pageMeta.patientName) {
          combinedMeta.patientName = pageMeta.patientName;
        }
        if (!combinedMeta.billNumber && pageMeta.billNumber) {
          combinedMeta.billNumber = pageMeta.billNumber;
        }
        if (!combinedMeta.billDate && pageMeta.billDate) {
          combinedMeta.billDate = pageMeta.billDate;
        }

        const fallbackDate = combinedMeta.billDate || new Date().toISOString().slice(0, 10);
        for (const r of rows) {
          const entry = parseRowIntoAuditEntry(r, pageNum, fallbackDate, canvasWidth);
          if (entry) {
            allEntries.push({
              ...entry,
              srNo: allEntries.length + 1,
            });
          }
        }
      } finally {
        releaseCanvas(canvas);
        canvas = null;
      }
    }

    const uncertainCount = allEntries.filter((e) => e.ocrUncertain).length;
    return {
      entries: allEntries,
      billMeta: combinedMeta,
      rawText: pageTexts.join('\n\n--- PAGE BREAK ---\n\n'),
      languagesUsed,
      uncertainCount,
    };
  } finally {
    if (worker) {
      try {
        await worker.terminate();
      } catch {
        // ignore worker termination errors
      }
      worker = null;
    }
  }
}
