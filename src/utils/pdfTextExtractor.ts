import type {
  BillDocumentType,
  ExcludedMetadataItem,
  OtherChargeItem,
  SectionReconciliation,
} from '../types/cghs';
import type { AuditEntry, UploadedBillFile } from '../types/cghs';
import {
  type CandidateExtractedRow,
  type PrintedSectionTotal,
  structureAndValidateExtractedRows,
} from './billExtraction';
import {
  type DetectedTableRegion,
  type LocalBillMeta,
  type PositionedWord,
  type ReconstructedLine,
  parseStructuredOcrPage,
} from './localOcr';

export interface PdfStructuredExtractionResult {
  hasEmbeddedText: boolean;
  entries: AuditEntry[];
  otherCharges: OtherChargeItem[];
  excludedItems: ExcludedMetadataItem[];
  sectionReconciliations: SectionReconciliation[];
  documentType: BillDocumentType;
  hasContinuation: boolean;
  printedGrandTotal: number | null;
  detectedRegions: DetectedTableRegion[];
  billMeta: LocalBillMeta;
  rawText: string;
}

function decodeBase64DataUrlToBytes(dataUrlOrUrl: string): Uint8Array | null {
  if (!dataUrlOrUrl || typeof dataUrlOrUrl !== 'string') return null;
  const match = dataUrlOrUrl.match(/^data:[^;]+;base64,(.+)$/);
  if (!match) return null;
  const bin = atob(match[1]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

async function fetchOrDecodePdfBytes(file: UploadedBillFile): Promise<Uint8Array | null> {
  const direct = decodeBase64DataUrlToBytes(file.data);
  if (direct) return direct;
  try {
    const resp = await fetch(file.data);
    if (!resp.ok) return null;
    const ab = await resp.arrayBuffer();
    return new Uint8Array(ab);
  } catch {
    return null;
  }
}

async function inflateFlateStream(raw: Uint8Array): Promise<string> {
  if (typeof DecompressionStream === 'undefined') {
    return '';
  }
  const candidates: Uint8Array[] = [raw];
  let end = raw.length;
  if (end > 0 && raw[end - 1] === 0x0a) end--;
  if (end > 0 && raw[end - 1] === 0x0d) end--;
  if (end !== raw.length && end > 0) {
    candidates.unshift(raw.subarray(0, end));
  }

  for (const slice of candidates) {
    for (const format of ['deflate', 'deflate-raw'] as const) {
      try {
        const ds = new DecompressionStream(format);
        const writer = ds.writable.getWriter();
        const reader = ds.readable.getReader();
        const copy = new Uint8Array(slice.length);
        copy.set(slice);
        void writer.write(copy).then(() => writer.close()).catch(() => {});
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) {
            chunks.push(value);
            total += value.length;
          }
        }
        const merged = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) {
          merged.set(c, off);
          off += c.length;
        }
        return new TextDecoder('latin1').decode(merged);
      } catch {
        // try next deflate header format / trimmed slice
      }
    }
  }
  return '';
}

function unescapePdfLiteral(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[++i];
    if (next === undefined) break;
    if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === 'b') out += '\b';
    else if (next === 'f') out += '\f';
    else if (next >= '0' && next <= '7') {
      let oct = next;
      for (let k = 0; k < 2 && i + 1 < raw.length && raw[i + 1] >= '0' && raw[i + 1] <= '7'; k++) {
        oct += raw[++i];
      }
      out += String.fromCharCode(parseInt(oct, 8));
    } else {
      out += next;
    }
  }
  return out;
}

function decodeHexPdfString(hexRaw: string): string {
  const clean = hexRaw.replace(/[^0-9A-Fa-f]/g, '');
  if (clean.length < 2) return '';
  // Check UTF-16BE BOM FEFF
  if (clean.toUpperCase().startsWith('FEFF') && clean.length >= 8) {
    let out = '';
    for (let i = 4; i + 3 < clean.length; i += 4) {
      const code = parseInt(clean.slice(i, i + 4), 16);
      if (code >= 32) out += String.fromCharCode(code);
    }
    return out;
  }
  let out = '';
  for (let i = 0; i + 1 < clean.length; i += 2) {
    const code = parseInt(clean.slice(i, i + 2), 16);
    if (code >= 32 && code < 127) out += String.fromCharCode(code);
    else if (code === 10 || code === 13 || code === 9) out += ' ';
  }
  return out;
}

interface PdfTextRun {
  x: number;
  y: number;
  text: string;
}

function parsePdfContentStreamRuns(streamText: string): PdfTextRun[] {
  const runs: PdfTextRun[] = [];
  const btBlocks = streamText.match(/BT[\s\S]*?ET/g) || [];
  if (btBlocks.length === 0) return runs;

  for (const block of btBlocks) {
    let x = 0;
    let y = 0;
    let leading = 14;
    // Tokenize positioning and text show operators inside BT..ET
    const opRe =
      /(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+Tm|(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(Td|TD)|(-?\d+(?:\.\d+)?)\s+TL|\bT\*|(\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]+>)\s*(Tj|'|"|TJ)|(\[(?:[^\[\]]|\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]+>)*\])\s*TJ/g;

    let m: RegExpExecArray | null;
    while ((m = opRe.exec(block)) !== null) {
      if (m[1] !== undefined) {
        // a b c d e f Tm -> position is (e, f)
        x = parseFloat(m[5]) || 0;
        y = parseFloat(m[6]) || 0;
      } else if (m[7] !== undefined) {
        const tx = parseFloat(m[7]) || 0;
        const ty = parseFloat(m[8]) || 0;
        if (m[9] === 'TD' && ty !== 0) leading = -ty;
        x += tx;
        y += ty;
      } else if (m[10] !== undefined) {
        leading = parseFloat(m[10]) || 14;
      } else if (m[0] === 'T*') {
        y -= leading;
      } else if (m[11] !== undefined) {
        const tok = m[11];
        const decoded = tok.startsWith('(')
          ? unescapePdfLiteral(tok.slice(1, -1))
          : decodeHexPdfString(tok.slice(1, -1));
        if (decoded.trim()) {
          runs.push({ x, y, text: decoded });
          x += decoded.length * 5.2;
        }
      } else if (m[13] !== undefined) {
        const arrStr = m[13];
        let joined = '';
        const itemRe = /\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]+>|-?\d+(?:\.\d+)?/g;
        let am: RegExpExecArray | null;
        while ((am = itemRe.exec(arrStr)) !== null) {
          const item = am[0];
          if (item.startsWith('(')) {
            joined += unescapePdfLiteral(item.slice(1, -1));
          } else if (item.startsWith('<')) {
            joined += decodeHexPdfString(item.slice(1, -1));
          } else {
            const kern = parseFloat(item);
            if (Number.isFinite(kern) && kern < -180 && !joined.endsWith(' ')) {
              joined += ' ';
            }
          }
        }
        if (joined.trim()) {
          runs.push({ x, y, text: joined });
          x += joined.length * 5.2;
        }
      }
    }
  }
  return runs;
}

/**
 * Attempts 100% browser-local coordinate extraction on text-based PDFs
 * (using native DecompressionStream on FlateDecode content streams).
 * If a PDF is scan-only (no embedded text operators), returns `hasEmbeddedText: false`
 * so the caller can automatically route to OCR.
 */
export async function extractTextPdfStructured(
  files: UploadedBillFile[],
  pageOffset = 1
): Promise<PdfStructuredExtractionResult | null> {
  const pdfFiles = files.filter((f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf'));
  if (pdfFiles.length === 0) return null;

  const allCandidates: CandidateExtractedRow[] = [];
  const allSectionTotals: PrintedSectionTotal[] = [];
  const detectedRegions: DetectedTableRegion[] = [];
  const combinedMeta: LocalBillMeta = {};
  const rawPageTexts: string[] = [];
  let totalEmbeddedChars = 0;

  let currentPageNum = pageOffset;

  for (const pdfFile of pdfFiles) {
    const bytes = await fetchOrDecodePdfBytes(pdfFile);
    if (!bytes || bytes.length === 0) continue;

    const latin1 = new TextDecoder('latin1').decode(bytes);
    const streamsToInspect: string[] = [];

    // Locate PDF stream blocks and inflate FlateDecode ones
    const streamRe = /<<([\s\S]*?)>>\s*stream\r?\n([\s\S]*?)\r?\n?endstream/g;
    let sm: RegExpExecArray | null;
    while ((sm = streamRe.exec(latin1)) !== null) {
      const dict = sm[1];
      const bodyStart = sm.index + sm[0].indexOf('stream') + 'stream'.length;
      const afterStreamOffset =
        latin1[bodyStart] === '\r' && latin1[bodyStart + 1] === '\n'
          ? bodyStart + 2
          : latin1[bodyStart] === '\n'
            ? bodyStart + 1
            : bodyStart;
      const bodyEnd = sm.index + sm[0].lastIndexOf('endstream');
      if (bodyEnd <= afterStreamOffset) continue;

      const rawSlice = bytes.subarray(afterStreamOffset, bodyEnd);
      if (/\/FlateDecode\b/.test(dict) && !/\/Subtype\s*\/Image\b/.test(dict)) {
        const inflated = await inflateFlateStream(rawSlice);
        if (inflated.includes('BT') && inflated.includes('ET')) {
          streamsToInspect.push(inflated);
        }
      } else if (!/\/Subtype\s*\/Image\b/.test(dict)) {
        const plain = new TextDecoder('latin1').decode(rawSlice);
        if (plain.includes('BT') && plain.includes('ET')) {
          streamsToInspect.push(plain);
        }
      }
    }

    if (streamsToInspect.length === 0) {
      currentPageNum++;
      continue;
    }

    for (const streamText of streamsToInspect) {
      const runs = parsePdfContentStreamRuns(streamText);
      const charCount = runs.reduce((s, r) => s + r.text.trim().length, 0);
      if (charCount < 25) continue;
      totalEmbeddedChars += charCount;

      const maxX = Math.max(612, ...runs.map((r) => r.x + r.text.length * 6));
      const maxY = Math.max(792, ...runs.map((r) => r.y + 18));

      // Convert PDF bottom-up Y coordinates to top-down coordinates and build a synthetic Page
      const words: PositionedWord[] = [];
      for (const run of runs) {
        const parts = run.text.trim().split(/\s+/).filter(Boolean);
        let cursorX = run.x;
        const topY = maxY - run.y;
        for (const part of parts) {
          const w = Math.max(8, part.length * 5.2);
          words.push({
            text: part,
            confidence: 99,
            x0: cursorX,
            y0: topY,
            x1: cursorX + w,
            y1: topY + 12,
            cx: cursorX + w / 2,
            cy: topY + 6,
          });
          cursorX += w + 4;
        }
      }

      const syntheticLinesMap = new Map<number, PositionedWord[]>();
      for (const wd of words) {
        const key = Math.round(wd.cy / 4) * 4;
        const arr = syntheticLinesMap.get(key) || [];
        arr.push(wd);
        syntheticLinesMap.set(key, arr);
      }

      const lines = Array.from(syntheticLinesMap.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([, wds]) => {
          wds.sort((a, b) => a.x0 - b.x0);
          return {
            text: wds.map((w) => w.text).join(' '),
            confidence: 99,
            bbox: {
              x0: wds[0].x0,
              y0: Math.min(...wds.map((w) => w.y0)),
              x1: wds[wds.length - 1].x1,
              y1: Math.max(...wds.map((w) => w.y1)),
            },
            words: wds.map((w) => ({
              text: w.text,
              confidence: w.confidence,
              bbox: { x0: w.x0, y0: w.y0, x1: w.x1, y1: w.y1 },
            })),
          };
        });

      const rawText = lines.map((l) => l.text).join('\n');
      rawPageTexts.push(rawText);

      const syntheticPage = {
        text: rawText,
        confidence: 99,
        blocks: [{ paragraphs: [{ lines }] }],
      } as unknown as Parameters<typeof parseStructuredOcrPage>[0];

      const parsedPage = parseStructuredOcrPage(
        syntheticPage,
        currentPageNum,
        maxX,
        maxY,
        0
      );
      detectedRegions.push(parsedPage.region);

      if (!combinedMeta.hospitalName && parsedPage.meta.hospitalName) {
        combinedMeta.hospitalName = parsedPage.meta.hospitalName;
      }
      if (!combinedMeta.patientName && parsedPage.meta.patientName) {
        combinedMeta.patientName = parsedPage.meta.patientName;
      }
      if (!combinedMeta.billNumber && parsedPage.meta.billNumber) {
        combinedMeta.billNumber = parsedPage.meta.billNumber;
      }
      if (!combinedMeta.billDate && parsedPage.meta.billDate) {
        combinedMeta.billDate = parsedPage.meta.billDate;
      }

      allCandidates.push(...parsedPage.candidates);
      allSectionTotals.push(...parsedPage.printedSectionTotals);
      currentPageNum++;
    }
  }

  if (totalEmbeddedChars < 40 || allCandidates.length === 0) {
    return {
      hasEmbeddedText: false,
      entries: [],
      otherCharges: [],
      excludedItems: [],
      sectionReconciliations: [],
      documentType: 'unknown',
      hasContinuation: false,
      printedGrandTotal: null,
      detectedRegions: [],
      billMeta: {},
      rawText: '',
    };
  }

  const structured = structureAndValidateExtractedRows({
    candidates: allCandidates,
    printedSectionTotals: allSectionTotals,
    rawPageTexts,
    pageCount: Math.max(1, rawPageTexts.length),
    defaultDate: combinedMeta.billDate || '',
    sourceLabel: 'PDF Coordinate Extractor',
  });

  return {
    hasEmbeddedText: true,
    entries: structured.medicalEntries,
    otherCharges: structured.otherCharges,
    excludedItems: structured.excludedItems,
    sectionReconciliations: structured.sectionReconciliations,
    documentType: structured.documentType,
    hasContinuation: structured.hasContinuation,
    printedGrandTotal: structured.printedGrandTotal,
    detectedRegions,
    billMeta: combinedMeta,
    rawText: rawPageTexts.join('\n\n--- PAGE BREAK ---\n\n'),
  };
}

export type { ReconstructedLine };
