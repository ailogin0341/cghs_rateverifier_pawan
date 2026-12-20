import { createWorker, PSM, type Page, type Worker } from 'tesseract.js';
import type {
  AuditEntry,
  BillDocumentType,
  ExcludedMetadataItem,
  OtherChargeItem,
  SectionReconciliation,
  SourceBBox,
  UploadedBillFile,
} from '../types/cghs';
import {
  DATE_TOKEN_RE,
  evaluateLineRelevance,
  normalizeBillDate,
  parseRawBillTextToStructured,
  structureAndValidateExtractedRows,
  type CandidateExtractedRow,
  type PrintedSectionTotal,
} from './billExtraction';
import { isIrrelevantBillLine } from './calculations';

export type OcrStageLabel =
  | 'Preparing Image'
  | 'Enhancing Document'
  | `Extracting Page ${number} of ${number}`
  | 'Recognizing Text'
  | 'Structuring Bill Items'
  | 'Recovering Missing Rows'
  | 'Matching CGHS Rates'
  | 'Extraction Completed';

export interface LocalBillMeta {
  patientName?: string;
  patientRelationship?: string;
  hospitalName?: string;
  billNumber?: string;
  billDate?: string;
  claimType?: 'IPD' | 'OPD' | '';
  treatmentPeriod?: string;
}

export interface DetectedTableRegion {
  page: number;
  startY: number;
  endY: number;
  headerRowText?: string;
  columnsDetected: string[];
  skewCorrectedDeg?: number;
}

export interface PageQualityInfo {
  page: number;
  blurVariance: number;
  isBlurry: boolean;
  rotatedDeg: number;
  skewAngleDeg: number;
}

export interface LocalOcrResult {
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
  languagesUsed: string;
  uncertainCount: number;
  pageQuality?: PageQualityInfo[];
}

export interface PositionedWord {
  text: string;
  confidence: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  cx: number;
  cy: number;
}

export interface ReconstructedLine {
  y0: number;
  y1: number;
  cy: number;
  words: PositionedWord[];
  text: string;
  confidence: number;
}

export interface RawPixelBuffer {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

interface ColumnLayout {
  dateMaxX: number | null;
  srNoMaxX: number | null;
  descMinX: number;
  descMaxX: number;
  qtyRange: [number, number] | null;
  rateOrTariffRange: [number, number] | null;
  concessionRange: [number, number] | null;
  amountRange: [number, number] | null;
  numericColCenters: number[];
  columnsDetected: string[];
}

const DATE_PATTERN = DATE_TOKEN_RE;
const UNIT_ONLY_RE =
  /^(?:days?|nos?\.?|tabs?\.?|tablets?|caps?\.?|capsules?|units?|hrs?\.?|hours?|vials?|amps?\.?|ampoules?|bottles?|strips?|pcs?\.?|pieces?|sessions?|visits?|kits?|sets?|tests?)$/i;
const UNIT_SUFFIX_RE =
  /(?:days?|nos?\.?|tabs?\.?|tablets?|caps?\.?|capsules?|units?|hrs?\.?|hours?|vials?|amps?\.?|ampoules?|bottles?|strips?|pcs?\.?|pieces?|sessions?|visits?|kits?|sets?|tests?)$/i;

const FOOTER_START_RE =
  /(?:^[\s\\/|"'`“”¢©.,-]*(?:[A-Za-z]{1,2}[\s\\/|.,-]+){0,2}(?:continues\.{0,3}|continued\s+(?:on\s+)?next\s+page|scan\s+to\s+pay|reimbursement\s+section|finance\s*(?:&|and)\s*accounts\s+department|terms\s*(?:&|and)\s*conditions|authorized\s+signatory|authorised\s*signatory|for\s+christian\s+medical|thank\s+you|e\.?\s*&\s*o\.?\s*e\.?)\b|\bcontinues\.{1,3}(?:\s|$|\|)|\breimbursement\s+section,\s*finance\b|\bscan\s+to\s+pay\b|\bpage\s*no\.?\s*[:\-]?\s*\d+\b|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b(?:vellore|ranipet|chittoor)\s+campus\s*[-–:]\s*0\d{2,4})/i;

const TABLE_HEADER_STRONG_RE =
  /\b(?:particulars|description|service\s*name|item\s*name|item\s*description|procedure)\b.*\b(?:amount|tariff|rate|concession|qty|quantity|net)\b/i;

// ---------------------------------------------------------------------------
// 1. PURE TYPESCRIPT IMAGE PREPROCESSING (DESKEW + SHADOW/WATERMARK REMOVAL)
// ---------------------------------------------------------------------------

function toGrayscale(rgba: Uint8ClampedArray, width: number, height: number): Uint8Array {
  const n = width * height;
  const gray = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    gray[i] = Math.round(0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]);
  }
  return gray;
}

/**
 * Estimates small tilt/skew angle (-6.0 to +6.0 degrees) by maximizing
 * horizontal projection variance on a downscaled dark-ink map.
 */
export function estimateSkewAngleDeg(
  gray: Uint8Array,
  width: number,
  height: number
): number {
  const targetW = Math.min(480, width);
  const scale = targetW / Math.max(1, width);
  const dw = Math.max(40, Math.round(width * scale));
  const dh = Math.max(40, Math.round(height * scale));

  const ds = new Uint8Array(dw * dh);
  let sum = 0;
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(height - 1, Math.floor(y / scale));
    for (let x = 0; x < dw; x++) {
      const sx = Math.min(width - 1, Math.floor(x / scale));
      const v = gray[sy * width + sx];
      ds[y * dw + x] = v;
      sum += v;
    }
  }

  const mean = sum / (dw * dh);
  const darkCutoff = Math.max(45, Math.min(185, mean * 0.78));
  const ptsX: number[] = [];
  const ptsY: number[] = [];
  const yStart = Math.floor(dh * 0.12);
  const yEnd = Math.floor(dh * 0.88);
  const xStart = Math.floor(dw * 0.08);
  const xEnd = Math.floor(dw * 0.92);

  for (let y = yStart; y < yEnd; y++) {
    for (let x = xStart; x < xEnd; x++) {
      if (ds[y * dw + x] < darkCutoff) {
        ptsX.push(x - dw * 0.5);
        ptsY.push(y - dh * 0.5);
      }
    }
  }

  if (ptsX.length < 150) return 0;

  let bestAngle = 0;
  let bestScore = -1;
  const bins = new Float64Array(dh + 20);

  // Coarse 0.5° sweep (-6° .. +6°), then fine 0.15° sweep around best
  const evaluateAngle = (deg: number): number => {
    const rad = (deg * Math.PI) / 180;
    const sinA = Math.sin(rad);
    const cosA = Math.cos(rad);
    bins.fill(0);
    const halfH = dh * 0.5;
    for (let i = 0; i < ptsX.length; i++) {
      const ry = Math.round(ptsX[i] * sinA + ptsY[i] * cosA + halfH);
      if (ry >= 0 && ry < bins.length) {
        bins[ry] += 1;
      }
    }
    let energy = 0;
    for (let b = 0; b < bins.length; b++) {
      energy += bins[b] * bins[b];
    }
    return energy;
  };

  for (let deg = -6.0; deg <= 6.01; deg += 0.5) {
    const sc = evaluateAngle(deg);
    if (sc > bestScore) {
      bestScore = sc;
      bestAngle = deg;
    }
  }

  const fineCenter = bestAngle;
  for (let deg = fineCenter - 0.6; deg <= fineCenter + 0.61; deg += 0.15) {
    const sc = evaluateAngle(deg);
    if (sc > bestScore) {
      bestScore = sc;
      bestAngle = deg;
    }
  }

  // Rotation to apply to straighten image is +bestAngle in screen y-down coords
  // (since ry = x*sin(a) + y*cos(a) aligns rows when a == bestAngle).
  return Math.abs(bestAngle) < 0.2 ? 0 : Number(bestAngle.toFixed(2));
}

function rotateGrayscaleBilinear(
  gray: Uint8Array,
  width: number,
  height: number,
  angleDeg: number
): Uint8Array {
  if (Math.abs(angleDeg) < 0.2) return gray;
  const out = new Uint8Array(width * height);
  out.fill(255);

  const rad = (angleDeg * Math.PI) / 180;
  const cosA = Math.cos(rad);
  const sinA = Math.sin(rad);
  const cx = width * 0.5;
  const cy = height * 0.5;

  for (let y = 0; y < height; y++) {
    const dy = y - cy;
    for (let x = 0; x < width; x++) {
      const dx = x - cx;
      // Inverse map from destination (x,y) to source
      const sx = dx * cosA + dy * sinA + cx;
      const sy = -dx * sinA + dy * cosA + cy;

      if (sx < 0 || sx >= width - 1 || sy < 0 || sy >= height - 1) {
        continue;
      }
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      const idx = y0 * width + x0;
      const v =
        gray[idx] * (1 - fx) * (1 - fy) +
        gray[idx + 1] * fx * (1 - fy) +
        gray[idx + width] * (1 - fx) * fy +
        gray[idx + width + 1] * fx * fy;
      out[y * width + x] = Math.max(0, Math.min(255, Math.round(v)));
    }
  }
  return out;
}

/**
 * Estimates local paper brightness on a coarse grid using 85th-percentile block values
 * and bilinearly interpolates back to full size.
 * Dividing pixel luminance by local paper white removes camera shadows, uneven lighting,
 * and faint watermarks without erasing thin characters or decimal points.
 */
function suppressShadowsAndWatermark(
  gray: Uint8Array,
  width: number,
  height: number
): Uint8Array {
  const cellSize = Math.max(24, Math.round(Math.min(width, height) / 36));
  const gw = Math.max(4, Math.ceil(width / cellSize));
  const gh = Math.max(4, Math.ceil(height / cellSize));
  const grid = new Float32Array(gw * gh);

  const sampleHist = new Int32Array(256);
  for (let gy = 0; gy < gh; gy++) {
    const y0 = Math.min(height - 1, gy * cellSize);
    const y1 = Math.min(height, y0 + cellSize);
    for (let gx = 0; gx < gw; gx++) {
      const x0 = Math.min(width - 1, gx * cellSize);
      const x1 = Math.min(width, x0 + cellSize);
      sampleHist.fill(0);
      let count = 0;
      for (let y = y0; y < y1; y += 2) {
        const rowOff = y * width;
        for (let x = x0; x < x1; x += 2) {
          sampleHist[gray[rowOff + x]]++;
          count++;
        }
      }
      const target = Math.max(1, Math.floor(count * 0.85));
      let acc = 0;
      let p85 = 235;
      for (let v = 0; v < 256; v++) {
        acc += sampleHist[v];
        if (acc >= target) {
          p85 = v;
          break;
        }
      }
      grid[gy * gw + gx] = Math.max(70, p85);
    }
  }

  // Smooth the coarse paper grid 3x3 to prevent block seams
  const smoothGrid = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      let s = 0;
      let c = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = Math.max(0, Math.min(gh - 1, gy + dy));
        for (let dx = -1; dx <= 1; dx++) {
          const nx = Math.max(0, Math.min(gw - 1, gx + dx));
          s += grid[ny * gw + nx];
          c++;
        }
      }
      smoothGrid[gy * gw + gx] = s / c;
    }
  }

  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const fyGrid = Math.max(0, Math.min(gh - 1.001, (y + 0.5) / cellSize - 0.5));
    const gy0 = Math.floor(fyGrid);
    const gy1 = Math.min(gh - 1, gy0 + 1);
    const ty = fyGrid - gy0;
    const rowOff = y * width;

    for (let x = 0; x < width; x++) {
      const fxGrid = Math.max(0, Math.min(gw - 1.001, (x + 0.5) / cellSize - 0.5));
      const gx0 = Math.floor(fxGrid);
      const gx1 = Math.min(gw - 1, gx0 + 1);
      const tx = fxGrid - gx0;

      const bg =
        smoothGrid[gy0 * gw + gx0] * (1 - tx) * (1 - ty) +
        smoothGrid[gy0 * gw + gx1] * tx * (1 - ty) +
        smoothGrid[gy1 * gw + gx0] * (1 - tx) * ty +
        smoothGrid[gy1 * gw + gx1] * tx * ty;

      const normalized = (gray[rowOff + x] / Math.max(55, bg)) * 255;
      // Gently push light paper/watermark (>=212 -> 255) while sharpening printed dark ink
      let enhanced: number;
      if (normalized >= 214) {
        enhanced = 255;
      } else if (normalized <= 75) {
        enhanced = Math.max(0, Math.round(normalized * 0.72));
      } else {
        enhanced = Math.max(
          0,
          Math.min(255, Math.round(((normalized - 75) / (214 - 75)) * (255 - 54) + 54))
        );
      }
      out[rowOff + x] = enhanced;
    }
  }

  return out;
}

/**
 * Applies gentle edge-preserving salt-and-pepper despeckling ONLY for single isolated dark dots
 * completely surrounded by bright white pixels (does NOT touch decimal dots >=2px).
 */
function mildIsolatedSpeckRemoval(
  gray: Uint8Array,
  width: number,
  height: number
): Uint8Array {
  const out = new Uint8Array(gray);
  for (let y = 1; y < height - 1; y++) {
    const r = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = r + x;
      const v = gray[idx];
      if (v > 180) continue;
      // Only remove 1px isolated dust speck if ALL 8 neighbors are pure paper (>=230)
      if (
        gray[idx - width - 1] >= 230 &&
        gray[idx - width] >= 230 &&
        gray[idx - width + 1] >= 230 &&
        gray[idx - 1] >= 230 &&
        gray[idx + 1] >= 230 &&
        gray[idx + width - 1] >= 230 &&
        gray[idx + width] >= 230 &&
        gray[idx + width + 1] >= 230
      ) {
        out[idx] = 255;
      }
    }
  }
  return out;
}

/**
 * Full pure-TS document preprocessing pipeline (deskew + illumination/watermark removal + crisp ink enhancement).
 * Also supports `adaptiveBinary` mode for targeted missing-section re-OCR recovery.
 */
export function preprocessDocumentBuffer(
  input: RawPixelBuffer,
  options: { deskew?: boolean; adaptiveBinary?: boolean } = {}
): {
  buffer: RawPixelBuffer;
  skewAngleDeg: number;
} {
  const { deskew = true, adaptiveBinary = false } = options;
  const { width, height, data } = input;
  const rawGray = toGrayscale(data, width, height);
  const normalized = suppressShadowsAndWatermark(rawGray, width, height);
  const skewAngleDeg = deskew ? estimateSkewAngleDeg(normalized, width, height) : 0;
  const straightened = rotateGrayscaleBilinear(normalized, width, height, skewAngleDeg);
  let processed = mildIsolatedSpeckRemoval(straightened, width, height);

  if (adaptiveBinary) {
    // Bradley-Roth local adaptive thresholding tuned to retain decimals & faint digits
    const n = width * height;
    const integral = new Float64Array((width + 1) * (height + 1));
    const stride = width + 1;
    for (let y = 1; y <= height; y++) {
      let rowSum = 0;
      for (let x = 1; x <= width; x++) {
        rowSum += processed[(y - 1) * width + (x - 1)];
        integral[y * stride + x] = integral[(y - 1) * stride + x] + rowSum;
      }
    }
    const halfWin = Math.max(10, Math.round(Math.min(width, height) / 36));
    const binary = new Uint8Array(n);
    for (let y = 0; y < height; y++) {
      const y1 = Math.max(0, y - halfWin);
      const y2 = Math.min(height - 1, y + halfWin);
      for (let x = 0; x < width; x++) {
        const x1 = Math.max(0, x - halfWin);
        const x2 = Math.min(width - 1, x + halfWin);
        const count = (x2 - x1 + 1) * (y2 - y1 + 1);
        const sum =
          integral[(y2 + 1) * stride + (x2 + 1)] -
          integral[y1 * stride + (x2 + 1)] -
          integral[(y2 + 1) * stride + x1] +
          integral[y1 * stride + x1];
        const idx = y * width + x;
        binary[idx] = processed[idx] * count < sum * 0.87 ? 15 : 255;
      }
    }
    processed = binary;
  }

  const outRgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const v = processed[i];
    const p = i * 4;
    outRgba[p] = v;
    outRgba[p + 1] = v;
    outRgba[p + 2] = v;
    outRgba[p + 3] = 255;
  }

  return {
    buffer: { width, height, data: outRgba },
    skewAngleDeg,
  };
}

async function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Unable to decode captured image in browser memory.'));
    img.src = src;
  });
}

/**
 * Computes discrete Laplacian variance on grayscale pixels to detect blurry camera captures.
 */
export function computeGrayBlurVariance(
  gray: Uint8Array,
  width: number,
  height: number
): { blurVariance: number; isBlurry: boolean } {
  const step = Math.max(1, Math.floor(Math.max(width, height) / 480));
  const w = Math.max(16, Math.floor(width / step));
  const h = Math.max(16, Math.floor(height / step));
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  for (let y = 1; y < h - 1; y++) {
    const sy = y * step;
    for (let x = 1; x < w - 1; x++) {
      const sx = x * step;
      const idx = sy * width + sx;
      const lap =
        gray[idx - step * width] +
        gray[idx + step * width] +
        gray[idx - step] +
        gray[idx + step] -
        4 * gray[idx];
      sum += lap;
      sumSq += lap * lap;
      count++;
    }
  }
  if (count === 0) return { blurVariance: 100, isBlurry: false };
  const mean = sum / count;
  const variance = Math.max(0, sumSq / count - mean * mean);
  return {
    blurVariance: Number(variance.toFixed(1)),
    isBlurry: variance < 28,
  };
}

/**
 * Compares horizontal vs vertical dark-ink projection energy to detect 90°/270° rotated phone scans.
 */
function hasStrongVerticalTextOrientation(
  gray: Uint8Array,
  width: number,
  height: number
): boolean {
  const step = Math.max(2, Math.floor(Math.max(width, height) / 360));
  const dw = Math.floor(width / step);
  const dh = Math.floor(height / step);
  if (dw < 24 || dh < 24) return false;

  const rowInk = new Float64Array(dh);
  const colInk = new Float64Array(dw);
  for (let y = 0; y < dh; y++) {
    const sy = y * step;
    for (let x = 0; x < dw; x++) {
      if (gray[sy * width + x * step] < 165) {
        rowInk[y] += 1;
        colInk[x] += 1;
      }
    }
  }

  const variance = (arr: Float64Array) => {
    let s = 0;
    for (let i = 0; i < arr.length; i++) s += arr[i];
    const m = s / arr.length;
    let v = 0;
    for (let i = 0; i < arr.length; i++) v += (arr[i] - m) * (arr[i] - m);
    return v / arr.length;
  };

  const hVar = variance(rowInk);
  const vVar = variance(colInk);
  return vVar > hVar * 1.35;
}

function rotateCanvasQuarterTurns(
  src: HTMLCanvasElement,
  angleDeg: 0 | 90 | 180 | 270
): HTMLCanvasElement {
  if (angleDeg === 0) return src;
  const turns = Math.round(angleDeg / 90) % 4;
  const out = document.createElement('canvas');
  out.width = turns % 2 === 1 ? src.height : src.width;
  out.height = turns % 2 === 1 ? src.width : src.height;
  const ctx = out.getContext('2d', { willReadFrequently: true });
  if (!ctx) return src;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.save();
  ctx.translate(out.width / 2, out.height / 2);
  ctx.rotate((turns * Math.PI) / 2);
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  ctx.restore();
  return out;
}

function makeDownscaledProbeCanvas(
  src: HTMLCanvasElement,
  angleDeg: 0 | 90 | 180 | 270,
  maxDim = 860
): HTMLCanvasElement {
  const turns = Math.round(angleDeg / 90) % 4;
  const rotW = turns % 2 === 1 ? src.height : src.width;
  const rotH = turns % 2 === 1 ? src.width : src.height;
  const scale = Math.min(1, maxDim / Math.max(rotW, rotH));
  const outW = Math.max(80, Math.round(rotW * scale));
  const outH = Math.max(80, Math.round(rotH * scale));
  const c = document.createElement('canvas');
  c.width = outW;
  c.height = outH;
  const ctx = c.getContext('2d');
  if (!ctx) return c;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, outW, outH);
  ctx.save();
  ctx.translate(outW / 2, outH / 2);
  ctx.rotate((turns * Math.PI) / 2);
  ctx.drawImage(src, -(src.width * scale) / 2, -(src.height * scale) / 2, src.width * scale, src.height * scale);
  ctx.restore();
  return c;
}

function scoreRecognizedProbeText(page: Page): number {
  const words = collectWordsFromPage(page);
  if (words.length === 0) return 0;
  let score = 0;
  for (const w of words) {
    const clean = w.text.replace(/[^a-zA-Z0-9.]/g, '');
    if (clean.length >= 2 && w.confidence >= 45) {
      score += w.confidence * (/[a-zA-Z]{2,}/.test(clean) ? 1.4 : 1.0);
    }
  }
  return score;
}

async function detectAndRotateCanvasIfNeeded(
  canvas: HTMLCanvasElement,
  worker: Worker
): Promise<{ canvas: HTMLCanvasElement; rotatedDeg: 0 | 90 | 180 | 270 }> {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { canvas, rotatedDeg: 0 };
  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const gray = toGrayscale(imgData.data, canvas.width, canvas.height);
  const verticalDominant = hasStrongVerticalTextOrientation(gray, canvas.width, canvas.height);

  const candidates: Array<0 | 90 | 180 | 270> = verticalDominant ? [90, 270] : [0, 180];

  // Fast exit: test primary orientation first; if strong upright text is recognized cleanly, skip second probe
  const firstProbe = makeDownscaledProbeCanvas(canvas, candidates[0]);
  let firstScore = 0;
  try {
    const res0 = await worker.recognize(firstProbe, {}, { blocks: true, text: false });
    firstScore = scoreRecognizedProbeText(res0.data);
    const words0 = collectWordsFromPage(res0.data);
    const meanConf0 =
      words0.length > 0 ? words0.reduce((s, w) => s + w.confidence, 0) / words0.length : 0;
    if (!verticalDominant && words0.length >= 12 && meanConf0 >= 76) {
      return { canvas, rotatedDeg: 0 };
    }
  } finally {
    releaseCanvas(firstProbe);
  }

  let bestAngle: 0 | 90 | 180 | 270 = candidates[0];
  let bestScore = firstScore;

  const secondProbe = makeDownscaledProbeCanvas(canvas, candidates[1]);
  try {
    const res1 = await worker.recognize(secondProbe, {}, { blocks: true, text: false });
    const secondScore = scoreRecognizedProbeText(res1.data);
    if (secondScore > bestScore * 1.15) {
      bestScore = secondScore;
      bestAngle = candidates[1];
    }
  } finally {
    releaseCanvas(secondProbe);
  }

  if (bestAngle === 0) return { canvas, rotatedDeg: 0 };
  const rotated = rotateCanvasQuarterTurns(canvas, bestAngle);
  if (rotated !== canvas) releaseCanvas(canvas);
  return { canvas: rotated, rotatedDeg: bestAngle };
}

async function renderOcrEnhancedCanvas(
  file: UploadedBillFile,
  worker?: Worker | null
): Promise<{
  canvas: HTMLCanvasElement;
  skewAngleDeg: number;
  rotatedDeg: number;
  blurVariance: number;
  isBlurry: boolean;
}> {
  const img = await loadImageElement(file.data);
  const srcW = img.naturalWidth || img.width || 1200;
  const srcH = img.naturalHeight || img.height || 1600;

  // Preserve crisp high resolution for decimals, colons, and multi-column tables
  const minTargetDim = 2100;
  const maxTargetDim = 2800;
  let scale = 1;
  if (Math.max(srcW, srcH) < minTargetDim) {
    scale = Math.min(2.4, minTargetDim / Math.max(srcW, srcH));
  } else if (Math.max(srcW, srcH) > maxTargetDim) {
    scale = maxTargetDim / Math.max(srcW, srcH);
  }

  const outW = Math.max(120, Math.round(srcW * scale));
  const outH = Math.max(120, Math.round(srcH * scale));

  let canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new Error('Browser canvas 2D context unavailable for local OCR.');
  }

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, outW, outH);
  ctx.drawImage(img, 0, 0, outW, outH);

  // Measure blur on original image before enhancement
  const rawImgData = ctx.getImageData(0, 0, outW, outH);
  const rawGray = toGrayscale(rawImgData.data, outW, outH);
  const blurMetrics = computeGrayBlurVariance(rawGray, outW, outH);

  // Auto-detect coarse orientation (0/90/180/270) before skew correction & OCR
  let rotatedDeg = 0;
  if (worker) {
    const orient = await detectAndRotateCanvasIfNeeded(canvas, worker);
    canvas = orient.canvas;
    rotatedDeg = orient.rotatedDeg;
  }

  const curCtx = canvas.getContext('2d', { willReadFrequently: true });
  if (!curCtx) {
    return { canvas, skewAngleDeg: 0, rotatedDeg, ...blurMetrics };
  }
  const cw = canvas.width;
  const ch = canvas.height;
  const imgData = curCtx.getImageData(0, 0, cw, ch);
  const { buffer, skewAngleDeg } = preprocessDocumentBuffer(
    { width: cw, height: ch, data: imgData.data },
    { deskew: true, adaptiveBinary: false }
  );
  imgData.data.set(buffer.data);
  curCtx.putImageData(imgData, 0, 0);
  return { canvas, skewAngleDeg, rotatedDeg, ...blurMetrics };
}

function cropAndThresholdCanvasRegion(
  sourceCanvas: HTMLCanvasElement,
  yTop: number,
  yBottom: number
): HTMLCanvasElement {
  const srcW = sourceCanvas.width;
  const srcH = sourceCanvas.height;
  const y0 = Math.max(0, Math.floor(yTop));
  const y1 = Math.min(srcH, Math.ceil(yBottom));
  const cropH = Math.max(40, y1 - y0);

  const scale = srcW < 1800 ? 1.4 : 1.15;
  const outW = Math.round(srcW * scale);
  const outH = Math.round(cropH * scale);

  const strip = document.createElement('canvas');
  strip.width = outW;
  strip.height = outH;
  const ctx = strip.getContext('2d', { willReadFrequently: true });
  if (!ctx) return strip;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, outW, outH);
  ctx.drawImage(sourceCanvas, 0, y0, srcW, cropH, 0, 0, outW, outH);

  const imgData = ctx.getImageData(0, 0, outW, outH);
  const { buffer } = preprocessDocumentBuffer(
    { width: outW, height: outH, data: imgData.data },
    { deskew: false, adaptiveBinary: true }
  );
  imgData.data.set(buffer.data);
  ctx.putImageData(imgData, 0, 0);
  return strip;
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

// ---------------------------------------------------------------------------
// 2. COORDINATE-BASED VISUAL LINE & COLUMN RECONSTRUCTION
// ---------------------------------------------------------------------------

export function collectWordsFromPage(page: Page): PositionedWord[] {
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
          // Drop obvious single-char border/divider noise glyphs unless alphanumeric/currency
          if (/^[|¦_~=*•·]{1,4}$/.test(text)) continue;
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

/**
 * Estimates local horizontal baseline slope (dy/dx) across 3 vertical page bands
 * from horizontal neighbor word pairs, neutralizing slight camera perspective slant.
 */
function estimateVerticalBandSlopes(
  words: PositionedWord[],
  medianH: number,
  pageWidth: number,
  pageHeight: number
): [number, number, number] {
  const bands: [number[], number[], number[]] = [[], [], []];
  const maxDy = Math.max(18, medianH * 1.65);
  const maxDx = Math.max(1200, pageWidth * 0.88);

  for (let i = 0; i < words.length; i++) {
    const a = words[i];
    if (a.y1 - a.y0 > medianH * 2.1 || a.confidence < 45) continue;
    const bandIdx = a.cy < pageHeight * 0.34 ? 0 : a.cy < pageHeight * 0.67 ? 1 : 2;
    for (let j = 0; j < words.length; j++) {
      if (i === j) continue;
      const b = words[j];
      if (b.y1 - b.y0 > medianH * 2.1 || b.confidence < 45) continue;
      const dx = b.cx - a.cx;
      if (dx < 80 || dx > maxDx) continue;
      const dy = b.cy - a.cy;
      if (Math.abs(dy) <= maxDy) {
        const slope = dy / dx;
        if (Math.abs(slope) <= 0.065) {
          bands[bandIdx].push(slope);
        }
      }
    }
  }

  const pickMedian = (arr: number[]): number => {
    if (arr.length < 4) return 0;
    const sorted = [...arr].sort((x, y) => x - y);
    return sorted[Math.floor(sorted.length / 2)];
  };

  return [pickMedian(bands[0]), pickMedian(bands[1]), pickMedian(bands[2])];
}

export function reconstructVisualRows(page: Page): ReconstructedLine[] {
  const words = collectWordsFromPage(page);
  if (words.length === 0) {
    return String(page.text || '')
      .split(/\r?\n/)
      .map((l, idx) => ({
        y0: idx * 24,
        y1: idx * 24 + 18,
        cy: idx * 24 + 9,
        words: [],
        text: l.trim(),
        confidence: Number(page.confidence) || 65,
      }))
      .filter((r) => r.text.length > 0);
  }

  const heights = words
    .map((w) => Math.max(8, w.y1 - w.y0))
    .filter((h) => h < 120)
    .sort((a, b) => a - b);
  const medianH = heights[Math.floor(heights.length / 2)] || 18;
  const pageWidth = Math.max(1000, ...words.map((w) => w.x1));
  const pageHeight = Math.max(1000, ...words.map((w) => w.y1));

  const bandSlopes = estimateVerticalBandSlopes(words, medianH, pageWidth, pageHeight);
  const adjCyOf = (w: PositionedWord): number => {
    const bandIdx = w.cy < pageHeight * 0.34 ? 0 : w.cy < pageHeight * 0.67 ? 1 : 2;
    return w.cy - bandSlopes[bandIdx] * (w.cx - pageWidth * 0.5);
  };

  const decorated = words.map((w) => ({
    w,
    adjCy: adjCyOf(w),
    isTallNoise: w.y1 - w.y0 > medianH * 2.05 && w.confidence < 70,
  }));
  decorated.sort((a, b) => a.adjCy - b.adjCy || a.w.x0 - b.w.x0);

  const rowThreshold = Math.max(8, medianH * 0.5);
  const rows: Array<{
    y0: number;
    y1: number;
    cy: number;
    adjCy: number;
    words: PositionedWord[];
    adjCys: number[];
  }> = [];

  for (const item of decorated) {
    const { w, adjCy, isTallNoise } = item;
    let targetRow: (typeof rows)[number] | undefined;
    let bestDist = Infinity;

    for (const r of rows) {
      const dist = Math.abs(r.adjCy - adjCy);
      const overlapY = Math.min(r.y1, w.y1) - Math.max(r.y0, w.y0);
      const minH = Math.min(r.y1 - r.y0, w.y1 - w.y0);
      const closeVertically =
        dist <= rowThreshold ||
        (!isTallNoise && minH > 0 && overlapY >= minH * 0.55 && dist <= medianH * 0.85);
      if (!closeVertically) continue;

      // Never merge two vertically stacked words that occupy the same X column (distinct table rows)
      const sameColumnDifferentLine = r.words.some((rw, idx) => {
        const xOverlap = Math.min(rw.x1, w.x1) - Math.max(rw.x0, w.x0);
        const minW = Math.min(rw.x1 - rw.x0, w.x1 - w.x0);
        return (
          minW > 12 &&
          xOverlap >= minW * 0.45 &&
          Math.abs(r.adjCys[idx] - adjCy) >= medianH * 0.65
        );
      });
      if (sameColumnDifferentLine) continue;

      if (dist < bestDist) {
        bestDist = dist;
        targetRow = r;
      }
    }

    if (!targetRow) {
      rows.push({
        y0: w.y0,
        y1: w.y1,
        cy: w.cy,
        adjCy,
        words: [w],
        adjCys: [adjCy],
      });
    } else {
      targetRow.words.push(w);
      targetRow.adjCys.push(adjCy);
      if (!isTallNoise) {
        targetRow.y0 = Math.min(targetRow.y0, w.y0);
        targetRow.y1 = Math.max(targetRow.y1, w.y1);
        const normalPairs = targetRow.words
          .map((rw, idx) => ({ rw, ac: targetRow.adjCys[idx] }))
          .filter((p) => !(p.rw.y1 - p.rw.y0 > medianH * 2.05 && p.rw.confidence < 70));
        if (normalPairs.length > 0) {
          targetRow.cy =
            normalPairs.reduce((s, p) => s + p.rw.cy, 0) / normalPairs.length;
          targetRow.adjCy =
            normalPairs.reduce((s, p) => s + p.ac, 0) / normalPairs.length;
        }
      }
    }
  }

  rows.sort((a, b) => a.adjCy - b.adjCy || a.y0 - b.y0);
  const finalRows: ReconstructedLine[] = rows.map((row) => {
    row.words.sort((a, b) => a.x0 - b.x0);
    const text = row.words.map((w) => w.text).join(' ').replace(/\s+/g, ' ').trim();
    const confidence =
      row.words.reduce((acc, w) => acc + w.confidence, 0) / Math.max(1, row.words.length);
    return {
      y0: row.y0,
      y1: row.y1,
      cy: row.cy,
      words: row.words,
      text,
      confidence,
    };
  });

  return finalRows.filter((r) => r.text.length > 0 && !/^[-_=.~*•|:\s]{3,}$/.test(r.text));
}

function normalizeNumericToken(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  const stripped = trimmed
    .replace(/[₹]/g, '')
    .replace(/^(?:rs\.?|inr)\s*/i, '')
    .replace(/\/-$/i, '');
  if (!/\d/.test(stripped)) return stripped;
  if (/[a-z]{2,}/i.test(stripped.replace(/[OoIlSB]/g, ''))) {
    return stripped;
  }
  return stripped
    .replace(/[Oo]/g, '0')
    .replace(/[lI|]/g, '1')
    .replace(/S/g, '5')
    .replace(/B/g, '8');
}

function extractNumericToken(raw: string): number | null {
  let s = String(raw || '').trim();
  if (!s) return null;
  let isNeg = false;
  if (/^\((.+)\)$/.test(s)) {
    isNeg = true;
    s = s.slice(1, -1).trim();
  }
  if (s.startsWith('-')) {
    isNeg = true;
    s = s.slice(1).trim();
  }
  const normalized = normalizeNumericToken(s);
  const cleaned = normalized
    .replace(/[₹Rs.\s]/gi, (m) => (m === '.' ? '.' : ''))
    .replace(/,(?=\d{2,3}(?:,|\b|\.))/g, '')
    .replace(/,/g, '');
  if (!/^\d+(?:\.\d{1,2})?$/.test(cleaned)) return null;
  const val = parseFloat(cleaned);
  if (!Number.isFinite(val)) return null;
  return isNeg ? -val : val;
}

function extractDateToken(raw: string, inDateColumn = false): string | null {
  const cleaned = raw
    .replace(/[Oo]/g, (m, idx, str) => {
      const prev = str[idx - 1] || '';
      const next = str[idx + 1] || '';
      return /\d|[-/]/.test(prev) || /\d|[-/]/.test(next) ? '0' : m;
    })
    .replace(/[lI|]/g, (m, idx, str) => {
      const prev = str[idx - 1] || '';
      const next = str[idx + 1] || '';
      return /\d|[-/]/.test(prev) || /\d|[-/]/.test(next) ? '1' : m;
    })
    .trim();
  const m = cleaned.match(/\b(\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|\d{4}[-/]\d{1,2}[-/]\d{1,2})\b/);
  if (m) return m[1];

  if (inDateColumn) {
    // Recover OCR dropped hyphens inside dedicated Date column: "10-1026", "1210-26", "141026", "14102026"
    const m1 = cleaned.match(/^(\d{2})[-/](\d{2})(\d{2,4})$/);
    if (m1) {
      const d = Number(m1[1]), mo = Number(m1[2]);
      if (d >= 1 && d <= 31 && mo >= 1 && mo <= 12) return `${m1[1]}-${m1[2]}-${m1[3]}`;
    }
    const m2 = cleaned.match(/^(\d{2})(\d{2})[-/](\d{2,4})$/);
    if (m2) {
      const d = Number(m2[1]), mo = Number(m2[2]);
      if (d >= 1 && d <= 31 && mo >= 1 && mo <= 12) return `${m2[1]}-${m2[2]}-${m2[3]}`;
    }
    const m3 = cleaned.match(/^(\d{2})(\d{2})(\d{2}|\d{4})$/);
    if (m3) {
      const d = Number(m3[1]), mo = Number(m3[2]);
      if (d >= 1 && d <= 31 && mo >= 1 && mo <= 12) return `${m3[1]}-${m3[2]}-${m3[3]}`;
    }
  }
  return null;
}

function extractBillHeaderMeta(lines: ReconstructedLine[]): LocalBillMeta {
  const meta: LocalBillMeta = {};
  const topLines = lines.slice(0, Math.min(30, lines.length));
  let doa = '';
  let dod = '';

  for (const line of topLines) {
    const t = line.text;
    if (
      !meta.hospitalName &&
      /\b(hospital|medical\s*college|medical\s*cent(?:er|re)|clinic|nursing\s*home|diagnostics|institute|healthcare|medicity|apollo|fortis|max|medanta|manipal)\b/i.test(
        t
      ) &&
      !/patient|name|doctor|bill|invoice|receipt/i.test(t.slice(0, 14))
    ) {
      meta.hospitalName = t
        .replace(/^[^A-Za-z]+/, '')
        .replace(/\s+[a-z]{1,3}$/, '')
        .slice(0, 120)
        .trim();
    }
    if (!meta.patientName) {
      const m = t.match(/\bpatient(?:\s*name)?\s*[:\-–]\s*([A-Za-z.\s]{3,60})/i);
      if (m) {
        meta.patientName = m[1]
          .replace(/\b(hospital\s*no|age|sex|gender|date|bill|ipd|opd).*$/i, '')
          .trim();
      }
    }
    if (!meta.patientRelationship) {
      const relM = t.match(/\b(?:relationship|relation)\s*[:\-–]\s*(Self|Wife|Husband|Spouse|Son|Daughter|Father|Mother|Dependent)\b/i);
      if (relM) {
        meta.patientRelationship = relM[1];
      }
    }
    if (!meta.billNumber) {
      const m = t.match(
        /\b(?:bill|invoice|receipt)\s*(?:no|number|#)\.?\s*[:\-–]?\s*([A-Za-z0-9/-]{3,35})/i
      );
      if (m) {
        meta.billNumber = m[1].trim();
      }
    }
    if (!meta.billDate) {
      const m = t.match(
        /\b(?:bill\s*date|date|dt)\s*[:\-–]?\s*(\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{4}[-/.]\d{1,2}[-/.]\d{1,2})/i
      );
      if (m) {
        meta.billDate = normalizeBillDate(m[1].trim(), '');
      }
    }
    if (!meta.claimType) {
      if (/\b(?:ipd|inpatient|admission\s*date|date\s*of\s*admission|room\s*rent)\b/i.test(t)) {
        meta.claimType = 'IPD';
      } else if (/\b(?:opd|outpatient)\b/i.test(t)) {
        meta.claimType = 'OPD';
      }
    }
    if (!doa) {
      const dm = t.match(/\b(?:d\.?o\.?a|admission\s*date|date\s*of\s*admission)\s*[:\-–]?\s*(\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{4}[-/.]\d{1,2}[-/.]\d{1,2})/i);
      if (dm) doa = normalizeBillDate(dm[1], '');
    }
    if (!dod) {
      const dm = t.match(/\b(?:d\.?o\.?d|discharge\s*date|date\s*of\s*discharge)\s*[:\-–]?\s*(\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{4}[-/.]\d{1,2}[-/.]\d{1,2})/i);
      if (dm) dod = normalizeBillDate(dm[1], '');
    }
  }
  if (doa && dod) {
    meta.treatmentPeriod = `${doa} to ${dod}`;
  } else if (doa) {
    meta.treatmentPeriod = doa;
  }
  return meta;
}

function detectTableBoundaries(
  rows: ReconstructedLine[],
  pageHeight: number
): {
  headerIdx: number;
  startIdx: number;
  endIdx: number;
  startY: number;
  endY: number;
  headerRow?: ReconstructedLine;
} {
  let headerIdx = -1;
  for (let i = 0; i < rows.length; i++) {
    const t = rows[i].text;
    if (
      TABLE_HEADER_STRONG_RE.test(t) ||
      (/\bdate\b/i.test(t) && /\bparticulars|description|service|item\b/i.test(t)) ||
      (/\bparticulars\b/i.test(t) && /\bamount|tariff|concession\b/i.test(t))
    ) {
      headerIdx = i;
      break;
    }
  }

  let startIdx = headerIdx >= 0 ? headerIdx + 1 : 0;
  if (headerIdx < 0) {
    // Adaptive fallback when thermal/pharmacy bill omits explicit header row:
    // skip header metadata lines until first line that looks like a billed line item
    for (let i = 0; i < rows.length; i++) {
      const rel = evaluateLineRelevance(rows[i].text);
      if (!rel.irrelevant && !rel.sectionHeading) {
        startIdx = i;
        break;
      }
    }
  }

  let endIdx = rows.length;
  for (let i = Math.max(startIdx, 0); i < rows.length; i++) {
    const t = rows[i].text;
    if (FOOTER_START_RE.test(t)) {
      endIdx = i;
      break;
    }
  }

  const startY =
    headerIdx >= 0
      ? rows[headerIdx].y1
      : rows[startIdx]
        ? Math.max(0, rows[startIdx].y0 - 8)
        : 0;
  const endY =
    endIdx < rows.length
      ? rows[endIdx].y0
      : rows[rows.length - 1]
        ? Math.min(pageHeight, rows[rows.length - 1].y1 + 12)
        : pageHeight;

  return {
    headerIdx,
    startIdx,
    endIdx,
    startY,
    endY,
    headerRow: headerIdx >= 0 ? rows[headerIdx] : undefined,
  };
}

function learnColumnLayout(
  headerRow: ReconstructedLine | undefined,
  tableRows: ReconstructedLine[],
  pageWidth: number
): ColumnLayout {
  let dateMaxX: number | null = null;
  let srNoMaxX: number | null = null;
  let descMinX = 0;
  let tariffCx: number | null = null;
  let concessionCx: number | null = null;
  let amountCx: number | null = null;
  let qtyCx: number | null = null;
  let rateCx: number | null = null;
  const columnsDetected: string[] = [];

  if (headerRow && headerRow.words.length > 0) {
    for (let i = 0; i < headerRow.words.length; i++) {
      const w = headerRow.words[i];
      const next = headerRow.words[i + 1];
      const upper = w.text.toUpperCase();
      const pair = next ? `${upper} ${next.text.toUpperCase()}` : upper;

      if (/^(?:SR\.?|S\.?NO\.?|SL\.?)$/.test(upper)) {
        srNoMaxX = Math.max(srNoMaxX ?? 0, w.x1 + pageWidth * 0.02);
        if (!columnsDetected.includes('Sr. No')) columnsDetected.push('Sr. No');
      } else if (/^DATE$/.test(upper)) {
        dateMaxX = Math.max(dateMaxX ?? 0, w.x1 + pageWidth * 0.045);
        descMinX = Math.max(descMinX, w.x1 + 4);
        if (!columnsDetected.includes('Date')) columnsDetected.push('Date');
      } else if (/PARTICULARS|DESCRIPTION|ITEM|SERVICE|PROCEDURE/.test(upper)) {
        descMinX = Math.min(descMinX || w.x0 - 8, w.x0 - 8);
        if (!columnsDetected.includes('Particulars')) columnsDetected.push('Particulars');
      } else if (/TARIFF/.test(upper) || /TARIFF\s+AMOUNT/.test(pair)) {
        const rightX = /TARIFF\s+AMOUNT/.test(pair) && next ? next.x1 : w.x1;
        tariffCx = rightX;
        if (!columnsDetected.includes('Tariff Amount')) columnsDetected.push('Tariff Amount');
        if (/TARIFF\s+AMOUNT/.test(pair)) i++;
      } else if (/CONCESSION|DISC(?:OUNT)?/.test(upper)) {
        concessionCx = w.x1;
        if (!columnsDetected.includes('Concession')) columnsDetected.push('Concession');
      } else if (/^(?:QTY|QNTY|QUANTITY)$/.test(upper)) {
        qtyCx = w.cx;
        if (!columnsDetected.includes('Qty')) columnsDetected.push('Qty');
      } else if (/^(?:RATE|UNIT)$/.test(upper)) {
        rateCx = w.x1;
        if (!columnsDetected.includes('Rate')) columnsDetected.push('Rate');
      } else if (/^AMOUNT$|^NET$/.test(upper) || /NET\s+AMOUNT/.test(pair)) {
        const rightX = /NET\s+AMOUNT/.test(pair) && next ? next.x1 : w.x1;
        amountCx = rightX;
        if (!columnsDetected.includes('Amount')) columnsDetected.push('Amount');
        if (/NET\s+AMOUNT/.test(pair)) i++;
      }
    }
  }

  // Right-aligned monetary columns align tightly on right edge (w.x1) across short & long numbers
  const numRightEdges: number[] = [];
  for (const r of tableRows) {
    for (const w of r.words) {
      if (w.cx < pageWidth * 0.42) continue;
      if (extractNumericToken(w.text) !== null && /\d+\.\d{2}|\d{2,}/.test(normalizeNumericToken(w.text))) {
        numRightEdges.push(w.x1);
      }
    }
  }
  numRightEdges.sort((a, b) => a - b);

  const clusters: number[][] = [];
  const mergeGap = Math.max(34, pageWidth * 0.042);
  for (const x1 of numRightEdges) {
    const last = clusters[clusters.length - 1];
    if (!last || x1 - last[last.length - 1] > mergeGap) {
      clusters.push([x1]);
    } else {
      last.push(x1);
    }
  }
  const peakRightEdges = clusters
    .filter((c) => c.length >= 2)
    .map((c) => c.reduce((s, v) => s + v, 0) / c.length)
    .sort((a, b) => a - b);

  // Refine Date column boundary from printed dates on left side
  if (dateMaxX === null) {
    const dateRightEdges: number[] = [];
    for (const r of tableRows) {
      for (const w of r.words) {
        if (w.cx < pageWidth * 0.28 && extractDateToken(w.text, true)) {
          dateRightEdges.push(w.x1);
        }
      }
    }
    if (dateRightEdges.length >= 2) {
      dateRightEdges.sort((a, b) => a - b);
      dateMaxX = dateRightEdges[Math.floor(dateRightEdges.length * 0.85)] + pageWidth * 0.015;
      descMinX = dateMaxX - 4;
      if (!columnsDetected.includes('Date')) columnsDetected.push('Date');
    }
  }

  const headerAnchors = [tariffCx, concessionCx, amountCx].filter((v): v is number => v !== null);
  const effectivePeaks =
    peakRightEdges.length >= headerAnchors.length && peakRightEdges.length > 0
      ? peakRightEdges
      : headerAnchors.length > 0
        ? headerAnchors
        : peakRightEdges;

  let rateOrTariffRange: [number, number] | null = null;
  let concessionRange: [number, number] | null = null;
  let qtyRange: [number, number] | null = null;
  let amountRange: [number, number] | null = null;

  // For right-aligned values, most digits extend LEFT of the right edge by up to ~11% of pageWidth
  const leftReach = Math.max(110, pageWidth * 0.095);
  const rightSlack = Math.max(24, pageWidth * 0.02);

  if (effectivePeaks.length >= 3) {
    const lastThree = effectivePeaks.slice(-3);
    const bound01 = (lastThree[0] + lastThree[1]) / 2 + rightSlack * 0.3;
    const bound12 = (lastThree[1] + lastThree[2]) / 2 + rightSlack * 0.3;
    rateOrTariffRange = [lastThree[0] - leftReach, bound01];
    concessionRange = [bound01, bound12];
    amountRange = [bound12, pageWidth];
    if (effectivePeaks.length >= 4 && qtyCx !== null) {
      const qEdge = effectivePeaks[0];
      qtyRange = [qEdge - leftReach * 0.7, (qEdge + lastThree[0]) / 2];
    }
  } else if (effectivePeaks.length === 2) {
    const bound = (effectivePeaks[0] + effectivePeaks[1]) / 2 + rightSlack * 0.3;
    if (qtyCx !== null && qtyCx < (rateCx ?? effectivePeaks[1])) {
      qtyRange = [effectivePeaks[0] - leftReach, bound];
    } else {
      rateOrTariffRange = [effectivePeaks[0] - leftReach, bound];
    }
    amountRange = [bound, pageWidth];
  } else if (effectivePeaks.length === 1) {
    amountRange = [effectivePeaks[0] - leftReach, pageWidth];
  }

  const firstNumericLeft =
    qtyRange?.[0] ??
    rateOrTariffRange?.[0] ??
    concessionRange?.[0] ??
    amountRange?.[0] ??
    pageWidth * 0.52;

  return {
    dateMaxX,
    srNoMaxX,
    descMinX,
    descMaxX: Math.max(pageWidth * 0.44, Math.min(pageWidth * 0.56, firstNumericLeft - 4)),
    qtyRange,
    rateOrTariffRange,
    concessionRange,
    amountRange,
    numericColCenters: effectivePeaks,
    columnsDetected,
  };
}

function cleanDescriptionPrefix(raw: string): string {
  let s = raw
    .replace(/^[|_~•*·=\s]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  // Normalize common OCR 0->O confusion in unit/firm prefix like "0G3:2Days" -> "OG3:2Days" and "SCODE:0BS26" -> "SCODE:OBS26"
  s = s.replace(/\b0+G(\d+\s*:)/gi, 'OG$1');
  s = s.replace(/\bO0G(\d+\s*:)/gi, 'OG$1');
  s = s.replace(/(:)\s*0([A-Z]{2,}[A-Z0-9]*)/g, '$1O$2');
  // Strip single-char margin speck before a word unless it's a valid hyphenated item like "-LABOUR"
  s = s.replace(/^[©£§°]\s*/, '').trim();
  return s;
}

export function buildCandidatesFromTableRows(
  rows: ReconstructedLine[],
  layout: ColumnLayout,
  pageNumber: number,
  pageWidth: number
): {
  candidates: CandidateExtractedRow[];
  printedSectionTotals: PrintedSectionTotal[];
} {
  const candidates: CandidateExtractedRow[] = [];
  const printedSectionTotals: PrintedSectionTotal[] = [];
  let activeSection = '';
  let sectionRunningSum = 0;
  let sectionItemCount = 0;
  let pendingOrphanNumeric: {
    y0: number;
    y1: number;
    tariffVal: number | null;
    concessionVal: number;
    amountVal: number;
    rawText: string;
  } | null = null;

  const inRange = (xAnchor: number, range: [number, number] | null): boolean =>
    Boolean(range && xAnchor >= range[0] && xAnchor <= range[1]);

  // Detect whether right-hand monetary columns consistently use two decimal digits (.00)
  let decimalTokCount = 0;
  let integerTokCount = 0;
  for (const r of rows) {
    for (const w of r.words) {
      if (w.cx < layout.descMaxX) continue;
      const norm = normalizeNumericToken(w.text);
      if (/^\d+(?:,\d{3})*\.\d{2}$/.test(norm)) decimalTokCount++;
      else if (/^\d{4,}$/.test(norm)) integerTokCount++;
    }
  }
  const tableUsesTwoDecimals = decimalTokCount >= 3 && decimalTokCount >= integerTokCount;

  const parseNumMaybeMissingDot = (raw: string, allowHundredDiv: boolean): number | null => {
    const val = extractNumericToken(raw);
    if (val === null) return null;
    if (
      allowHundredDiv &&
      tableUsesTwoDecimals &&
      !/\./.test(raw) &&
      val >= 1000 &&
      Number.isInteger(val) &&
      val % 100 === 0
    ) {
      return val / 100;
    }
    return val;
  };

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowText = row.text.trim();
    if (!rowText || rowText.length < 2) continue;

    // Check section header or total row first
    const rel = evaluateLineRelevance(rowText);
    if (rel.sectionHeading) {
      activeSection = rel.sectionHeading;
      sectionRunningSum = 0;
      sectionItemCount = 0;
      candidates.push({
        billPage: pageNumber,
        treatment: rowText,
        rawText: rowText,
        sectionName: activeSection,
        billedAmount: 0,
        sourceCoords: { page: pageNumber, x0: 0, y0: row.y0, x1: pageWidth, y1: row.y1 },
      });
      continue;
    }

    if (rel.isSectionTotal) {
      let totalVal = 0;
      let tariffTot = 0;
      let concTot = 0;
      let amtRaw = '';
      if (row.words.length > 0 && layout.amountRange) {
        const amtWords = row.words.filter((w) => inRange(w.x1, layout.amountRange));
        const tarWords = row.words.filter((w) => inRange(w.x1, layout.rateOrTariffRange));
        const concWords = row.words.filter((w) => inRange(w.x1, layout.concessionRange));
        for (const aw of amtWords) {
          const v = parseNumMaybeMissingDot(aw.text, true);
          if (v !== null) {
            totalVal = v;
            amtRaw = aw.text;
          }
        }
        for (const tw of tarWords) {
          const v = parseNumMaybeMissingDot(tw.text, true);
          if (v !== null) tariffTot = v;
        }
        for (const cw of concWords) {
          const v = extractNumericToken(cw.text);
          if (v !== null) concTot = v;
        }
      }
      if (totalVal <= 0) {
        const nums = rowText
          .split(/\s+/)
          .map((t) => parseNumMaybeMissingDot(t, true))
          .filter((n): n is number => n !== null);
        if (nums.length > 0) totalVal = nums[nums.length - 1];
      }
      if (tariffTot > 0 && concTot === 0 && totalVal > tariffTot * 4 && !/\./.test(amtRaw)) {
        const div = totalVal / 100;
        if (Math.abs(div - tariffTot) <= 1 || String(Math.round(div)).endsWith(String(Math.round(tariffTot)))) {
          totalVal = div;
        }
      }
      if (totalVal <= 0 && tariffTot > 0 && concTot === 0) {
        totalVal = tariffTot;
      }

      if (totalVal > 0 && !/\b(?:grand\s*total|bill\s*total|net\s*payable)\b/i.test(rowText)) {
        printedSectionTotals.push({
          billPage: pageNumber,
          sectionName: activeSection || 'SECTION',
          printedTotal: totalVal,
          tariffTotal: tariffTot || undefined,
          concessionTotal: concTot || undefined,
        });
      }
      sectionRunningSum = 0;
      sectionItemCount = 0;
      candidates.push({
        billPage: pageNumber,
        treatment: rowText,
        rawText: rowText,
        sectionName: activeSection,
        billedAmount: totalVal,
        sourceCoords: { page: pageNumber, x0: 0, y0: row.y0, x1: pageWidth, y1: row.y1 },
      });
      continue;
    }

    if (rel.irrelevant) {
      candidates.push({
        billPage: pageNumber,
        treatment: rowText,
        rawText: rowText,
        sectionName: activeSection,
        billedAmount: 0,
        sourceCoords: { page: pageNumber, x0: 0, y0: row.y0, x1: pageWidth, y1: row.y1 },
      });
      continue;
    }

    // Column-coordinate extraction when words have bboxes
    let rowDate = '';
    const descWords: PositionedWord[] = [];
    const qtyWords: PositionedWord[] = [];
    const tariffWords: PositionedWord[] = [];
    const concessionWords: PositionedWord[] = [];
    const amountWords: PositionedWord[] = [];
    const fallbackRightNums: number[] = [];

    if (row.words.length > 0) {
      for (const w of row.words) {
        if (layout.srNoMaxX !== null && w.cx <= layout.srNoMaxX && /^\d{1,3}[.)]?$/.test(w.text)) {
          continue;
        }
        if (layout.dateMaxX !== null && w.cx <= layout.dateMaxX) {
          const d = extractDateToken(w.text, true);
          if (d) {
            rowDate = d;
            // Drop any stray margin stamp chars captured to the left of the date
            while (descWords.length > 0 && descWords[descWords.length - 1].x1 <= w.x0 + 4) {
              descWords.pop();
            }
            continue;
          }
          // Skip margin speck/seal fragments in the left margin before description starts
          if (!rowDate && w.x1 < layout.descMinX + 4 && w.text.length <= 3) continue;
        }

        if (w.x0 < layout.descMaxX && w.cx < layout.descMaxX + 20) {
          if (!rowDate && w.cx < pageWidth * 0.25) {
            const d = extractDateToken(w.text, w.cx < pageWidth * 0.22);
            if (d) {
              rowDate = d;
              while (descWords.length > 0 && descWords[descWords.length - 1].x1 <= w.x0 + 4) {
                descWords.pop();
              }
              continue;
            }
          }
          descWords.push(w);
          continue;
        }

        // Right-aligned numeric column zone (match by right edge w.x1, with cx fallback for Qty)
        if (inRange(w.cx, layout.qtyRange)) {
          qtyWords.push(w);
        } else if (inRange(w.x1, layout.rateOrTariffRange)) {
          tariffWords.push(w);
        } else if (inRange(w.x1, layout.concessionRange)) {
          concessionWords.push(w);
        } else if (inRange(w.x1, layout.amountRange)) {
          amountWords.push(w);
        } else {
          const n = extractNumericToken(w.text);
          if (n !== null) fallbackRightNums.push(n);
          else if (w.cx < layout.descMaxX + pageWidth * 0.08) descWords.push(w);
        }
      }
    }

    let description = cleanDescriptionPrefix(descWords.map((w) => w.text).join(' '));
    if (!rowDate && description) {
      const leadDate = description.match(/^(\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|\d{4}[-/]\d{1,2}[-/]\d{1,2})(?:\s+(.*))?$/);
      if (leadDate && leadDate[2]) {
        rowDate = leadDate[1];
        description = cleanDescriptionPrefix(leadDate[2]);
      }
    }
    // Fallback if word bboxes were absent (e.g. text-only page)
    if (!description && row.words.length === 0) {
      const dm = rowText.match(DATE_PATTERN);
      let work = rowText;
      if (dm) {
        rowDate = dm[1];
        work = work.replace(dm[0], ' ').replace(/\s+/g, ' ').trim();
      }
      const parsed = parseRawBillTextToStructured(work, { billPage: pageNumber });
      if (parsed.medicalEntries[0] || parsed.otherCharges[0]) {
        const item = parsed.medicalEntries[0] || parsed.otherCharges[0];
        candidates.push({
          billPage: pageNumber,
          date: '',
          treatment: cleanDescriptionPrefix(item.treatment),
          rawText: rowText,
          explicitQty: item.qty,
          tariffAmount: item.tariffAmount,
          discount: item.discount,
          billedAmount: item.billedAmount,
          sectionName: activeSection,
          ocrConfidence: row.confidence,
        });
      }
      continue;
    }

    const parseWordNum = (
      wds: PositionedWord[],
      allowHundredDiv = false,
      preferRightmost = false
    ): { val: number | null; conf: number; raw: string } => {
      const ordered = preferRightmost ? [...wds].reverse() : wds;
      for (const w of ordered) {
        const n = parseNumMaybeMissingDot(w.text, allowHundredDiv);
        if (n !== null) return { val: n, conf: w.confidence, raw: w.text };
      }
      const fallbackWord = ordered[0];
      return { val: null, conf: fallbackWord?.confidence ?? 0, raw: fallbackWord?.text || '' };
    };

    const parsedQty = parseWordNum(qtyWords, false, false);
    const parsedTariff = parseWordNum(tariffWords, false, false);
    const parsedConc = parseWordNum(concessionWords, false, false);
    const parsedAmt = parseWordNum(amountWords, false, true);

    const explicitQtyVal = parsedQty.val;
    const tariffVal = parsedTariff.val;
    const concessionVal = parsedConc.val ?? 0;
    let amountVal = parsedAmt.val;

    // Recover missing decimal dot or edge-shadow OCR error using Tariff - Concession invariant
    let usedTariffFallbackForAmount = false;
    let amountRecoveredConfidently = false;

    if (tariffVal !== null && tariffVal > 0 && layout.concessionRange) {
      const expectedNet = Math.max(0, Math.round((tariffVal - concessionVal) * 100) / 100);
      if (amountVal === null) {
        amountVal = expectedNet;
        usedTariffFallbackForAmount = true;
        amountRecoveredConfidently = parsedTariff.conf >= 82;
      } else if (Math.abs(amountVal - expectedNet) > 1.0) {
        if (
          tableUsesTwoDecimals &&
          !/\./.test(parsedAmt.raw) &&
          Math.abs(amountVal / 100 - expectedNet) <= 0.5
        ) {
          amountVal = expectedNet;
          amountRecoveredConfidently = true;
        } else if (
          /^0\d{3,}$/.test(normalizeNumericToken(parsedAmt.raw)) ||
          (parsedTariff.conf >= 82 && (parsedAmt.conf < 72 || concessionWords.some((cw) => cw.confidence < 45)))
        ) {
          amountVal = expectedNet;
          usedTariffFallbackForAmount = true;
          amountRecoveredConfidently = true;
        }
      }
    } else if (amountVal === null && tariffVal !== null && tariffVal > 0) {
      amountVal = Math.max(0, tariffVal - concessionVal);
      usedTariffFallbackForAmount = true;
    }

    if (amountVal === null && fallbackRightNums.length > 0) {
      amountVal = fallbackRightNums[fallbackRightNums.length - 1];
    }

    // Check if current row is a split numeric-only/stamp-speck right half matching an adjacent description row
    const hasMeaningfulDescWord =
      /[a-zA-Z]{3,}/.test(description) ||
      /\b(?:hb|ct|us|pt|rt|x-?ray)\b/i.test(description);

    if (
      !rowDate &&
      !hasMeaningfulDescWord &&
      ((amountVal !== null && amountVal > 0) || (tariffVal !== null && tariffVal > 0))
    ) {
      const resolvedAmt =
        amountVal !== null && amountVal > 0
          ? amountVal
          : Math.max(0, (tariffVal ?? 0) - concessionVal);
      const prev = candidates[candidates.length - 1];
      if (
        prev &&
        prev.billedAmount <= 0 &&
        prev.treatment &&
        /[a-zA-Z]{3,}/.test(prev.treatment) &&
        !evaluateLineRelevance(prev.rawText || prev.treatment).irrelevant &&
        row.y0 - (prev.sourceCoords?.y1 ?? row.y0) <= 65
      ) {
        prev.tariffAmount = tariffVal ?? resolvedAmt;
        prev.discount = concessionVal;
        prev.billedAmount = resolvedAmt;
        prev.ocrUncertain = false;
        prev.rawText = `${prev.rawText || ''} ${rowText}`.trim();
        sectionRunningSum += resolvedAmt;
        sectionItemCount += 1;
        if (prev.sourceCoords) {
          prev.sourceCoords.y1 = Math.max(prev.sourceCoords.y1, row.y1);
        }
        pendingOrphanNumeric = null;
        continue;
      }
      if (resolvedAmt > 0) {
        pendingOrphanNumeric = {
          y0: row.y0,
          y1: row.y1,
          tariffVal,
          concessionVal,
          amountVal: resolvedAmt,
          rawText: rowText,
        };
      }
      continue;
    }

    // Apply preceding orphan right-column numeric slice if perspective shifted it just above this left description row
    let effectiveTariffVal = tariffVal;
    let effectiveConcVal = concessionVal;
    if (
      pendingOrphanNumeric &&
      hasMeaningfulDescWord &&
      (amountVal === null || amountVal <= 0) &&
      Math.abs(row.y0 - pendingOrphanNumeric.y0) <= 85
    ) {
      effectiveTariffVal = pendingOrphanNumeric.tariffVal ?? pendingOrphanNumeric.amountVal;
      effectiveConcVal = pendingOrphanNumeric.concessionVal;
      amountVal = pendingOrphanNumeric.amountVal;
      amountRecoveredConfidently = true;
      pendingOrphanNumeric = null;
    } else if (pendingOrphanNumeric && row.y0 - pendingOrphanNumeric.y1 > 90) {
      pendingOrphanNumeric = null;
    }

    description = description.replace(/[:\s]+$/, '').trim();

    // Handle wrapped multi-line description: line has real words in Particulars column but NO numbers
    const descWordsReal = description
      .split(/\s+/)
      .filter((tok) => /[a-zA-Z]{2,}/.test(tok) && !/^(?:eee+|ttt+|lll+|mmm+|gal|rota|total)$/i.test(tok));
    if (!amountVal && !effectiveTariffVal && descWordsReal.length > 0 && candidates.length > 0) {
      const prev = candidates[candidates.length - 1];
      if (
        prev &&
        prev.billedAmount > 0 &&
        !rowDate &&
        !/\btotal\b/i.test(prev.treatment) &&
        !/\btotal\b/i.test(description) &&
        !evaluateLineRelevance(description).irrelevant &&
        row.y0 - (prev.sourceCoords?.y1 ?? row.y0) <= 45
      ) {
        prev.treatment = `${prev.treatment} ${description}`.replace(/\s+/g, ' ').trim();
        prev.rawText = `${prev.rawText || ''} ${rowText}`.trim();
        continue;
      }
    }

    const isNegAdjustmentRow = amountVal !== null && amountVal < 0;
    if (!description || !hasMeaningfulDescWord || amountVal === null || (amountVal <= 0 && !isNegAdjustmentRow)) {
      // Discard stray 2-letter stamp specks that carry no genuine item name
      if (!hasMeaningfulDescWord && !rowDate) {
        continue;
      }
      candidates.push({
        billPage: pageNumber,
        date: '',
        treatment: description || rowText,
        rawText: rowText,
        billedAmount: amountVal ?? 0,
        sectionName: activeSection,
        ocrConfidence: row.confidence,
        ocrUncertain: true,
        sourceCoords: { page: pageNumber, x0: 0, y0: row.y0, x1: pageWidth, y1: row.y1 },
      });
      continue;
    }

    const bbox: SourceBBox = {
      page: pageNumber,
      x0: row.words[0]?.x0 ?? 0,
      y0: row.y0,
      x1: row.words[row.words.length - 1]?.x1 ?? pageWidth,
      y1: row.y1,
    };

    // Mathematical section-total invariant: catch undated dashed-rule-corrupted "TOTAL" rows (e.g. "TRG AL 29920.00")
    // whose amount equals the exact running sum of >=2 preceding items in the active section.
    if (
      !rowDate &&
      sectionItemCount >= 2 &&
      amountVal !== null &&
      amountVal > 0 &&
      description.length <= 20
    ) {
      const candidateTotal =
        tableUsesTwoDecimals &&
        !/\./.test(parsedAmt.raw) &&
        amountVal >= 1000 &&
        amountVal % 100 === 0 &&
        Math.abs(amountVal / 100 - sectionRunningSum) <= 0.1
          ? amountVal / 100
          : amountVal;
      const isExactSectionSum = Math.abs(candidateTotal - sectionRunningSum) <= 0.1;
      const alphaOnly = description.replace(/[^a-z]/gi, '');
      const looksCorruptedTotal =
        /^t.*l$/i.test(alphaOnly) ||
        description.split(/\s+/).every((tok) => tok.length <= 4);
      if (isExactSectionSum && looksCorruptedTotal) {
        printedSectionTotals.push({
          billPage: pageNumber,
          sectionName: activeSection || 'SECTION',
          printedTotal: candidateTotal,
          tariffTotal: effectiveTariffVal ?? undefined,
          concessionTotal: effectiveConcVal || undefined,
        });
        sectionRunningSum = 0;
        sectionItemCount = 0;
        candidates.push({
          billPage: pageNumber,
          treatment: `TOTAL (${description})`,
          rawText: `TOTAL ${rowText}`,
          sectionName: activeSection,
          billedAmount: candidateTotal,
          sourceCoords: { page: pageNumber, x0: 0, y0: row.y0, x1: pageWidth, y1: row.y1 },
        });
        continue;
      }
    }

    const avgDescConf =
      descWords.length > 0
        ? descWords.reduce((s, w) => s + w.confidence, 0) / descWords.length
        : row.confidence;

    candidates.push({
      billPage: pageNumber,
      date: '',
      treatment: description,
      rawText: rowText,
      explicitQty: explicitQtyVal,
      hasExplicitQtyColumn: Boolean(layout.qtyRange),
      hasUnitRateColumn: Boolean(layout.qtyRange && layout.rateOrTariffRange),
      tariffAmount: effectiveTariffVal ?? undefined,
      discount: effectiveConcVal,
      billedAmount: amountVal,
      sectionName: activeSection,
      ocrConfidence: Math.round(avgDescConf || row.confidence || 80),
      ocrUncertain:
        (avgDescConf > 0 && avgDescConf < 60 && !amountRecoveredConfidently && !usedTariffFallbackForAmount) ||
        /[?~|]{2,}/.test(description),
      sourceCoords: bbox,
    });
    sectionRunningSum += amountVal;
    sectionItemCount += 1;
  }

  return { candidates, printedSectionTotals };
}

/**
 * Parses a structured Tesseract.js Page result (with word & line bboxes) into
 * candidates, detected table boundaries, column layout, and printed section totals.
 * Works purely on data structures so both Browser OCR and Node tests execute identical logic.
 */
export function parseStructuredOcrPage(
  page: Page,
  pageNumber: number,
  pageWidth: number,
  pageHeight: number,
  skewCorrectedDeg = 0
): {
  meta: LocalBillMeta;
  region: DetectedTableRegion;
  layout: ColumnLayout;
  candidates: CandidateExtractedRow[];
  printedSectionTotals: PrintedSectionTotal[];
  rows: ReconstructedLine[];
  tableRows: ReconstructedLine[];
} {
  const rows = reconstructVisualRows(page);
  const meta = extractBillHeaderMeta(rows);
  const bounds = detectTableBoundaries(rows, pageHeight);
  const tableRows = rows.slice(bounds.startIdx, bounds.endIdx);
  const layout = learnColumnLayout(bounds.headerRow, tableRows, pageWidth);
  const { candidates, printedSectionTotals } = buildCandidatesFromTableRows(
    tableRows,
    layout,
    pageNumber,
    pageWidth
  );

  return {
    meta,
    region: {
      page: pageNumber,
      startY: Math.round(bounds.startY),
      endY: Math.round(bounds.endY),
      headerRowText: bounds.headerRow?.text,
      columnsDetected: layout.columnsDetected,
      skewCorrectedDeg,
    },
    layout,
    candidates,
    printedSectionTotals,
    rows,
    tableRows,
  };
}

/**
 * Legacy-compatible single-line helper preserved for unit tests & simple callers.
 */
export function parseRowIntoAuditEntry(
  row: ReconstructedLine,
  pageNumber: number,
  fallbackDate: string,
  pageWidth: number
): AuditEntry | null {
  const rawLine = row.text.trim();
  if (!rawLine || rawLine.length < 3) return null;
  if (isIrrelevantBillLine(rawLine)) return null;

  const filteredWords =
    row.words.length > 0
      ? row.words.filter((w, idx) => !(idx === 0 && w.x0 < pageWidth * 0.16 && /^\d{1,3}[.)]?$/.test(w.text)))
      : [];
  let working =
    filteredWords.length > 0
      ? filteredWords.map((w) => w.text).join(' ').replace(/\s+/g, ' ').trim()
      : rawLine;

  working = working
    .replace(/^\s*\d{1,3}[.)]\s+/, '')
    .replace(/^\s*\d{1,2}\s+(?!(?:mg|ml|mcg|gm|g\b|kg|hrs?|hours?|days?|tabs?|caps?|nos?|units?|x\b|\*|d\b))/i, '')
    .trim();

  if (!working || isIrrelevantBillLine(working)) return null;

  let itemDate = fallbackDate;
  const dateMatch = working.match(DATE_PATTERN);
  if (dateMatch) {
    itemDate = dateMatch[1];
    working = working.replace(dateMatch[0], ' ').replace(/\s+/g, ' ').trim();
  }

  let qty = 1;
  let unitRate = 0;
  let billedAmount = 0;
  let discount = 0;
  let matchedByMul = false;

  const mulMatch = working.match(
    /^(.+?)\s+(\d+(?:\.\d+)?)\s*(?:days?|nos?\.?|tabs?\.?|caps?\.?|units?|hrs?\.?|hours?|vials?|amps?\.?|bottles?|strips?|pcs?\.?|sessions?|visits?)?\s*(?:x|\*|@)\s*(?:₹|rs\.?\s*)?([\d,]+(?:\.\d{1,2})?)(?:\s+(?:₹|rs\.?\s*)?([\d,]+(?:\.\d{1,2})?))?(?:\s*\/-)?$/i
  );
  if (mulMatch) {
    const mQty = parseFloat(mulMatch[2]);
    const mRate = extractNumericToken(mulMatch[3]);
    const mAmt = mulMatch[4] ? extractNumericToken(mulMatch[4]) : null;
    if (Number.isFinite(mQty) && mQty > 0 && mRate !== null) {
      working = mulMatch[1].trim();
      qty = mQty;
      unitRate = mRate;
      billedAmount = mAmt !== null && mAmt > 0 ? mAmt : Number((qty * unitRate).toFixed(2));
      matchedByMul = true;
    }
  }

  const trailingNumbers: Array<{ val: number; hasUnit: boolean }> = [];
  if (!matchedByMul) {
    const cleanTokens = working.split(/\s+/).filter(Boolean);
    let cutIdx = cleanTokens.length;
    let pendingUnit = false;

    for (let i = cleanTokens.length - 1; i >= 0 && trailingNumbers.length < 4; i--) {
      const tok = cleanTokens[i];
      if (/^(?:₹|rs\.?|inr|\/-)$/i.test(tok)) {
        cutIdx = i;
        continue;
      }
      if (UNIT_ONLY_RE.test(tok) && i > 0) {
        const prevCandidate = extractNumericToken(cleanTokens[i - 1]);
        if (prevCandidate !== null) {
          pendingUnit = true;
          cutIdx = i;
          continue;
        }
      }
      const hasAttachedUnit = UNIT_SUFFIX_RE.test(tok);
      const strippedUnit = hasAttachedUnit ? tok.replace(UNIT_SUFFIX_RE, '') : tok;
      const num = extractNumericToken(strippedUnit);
      if (num !== null) {
        trailingNumbers.unshift({ val: num, hasUnit: hasAttachedUnit || pendingUnit });
        pendingUnit = false;
        cutIdx = i;
      } else {
        break;
      }
    }

    if (trailingNumbers.length === 0) {
      const endMatch = working.match(/^(.+?)\s+(?:₹|rs\.?\s*)?([\d,OoIl]{1,10}(?:\.\d{1,2})?)(?:\s*\/-)?$/i);
      if (endMatch) {
        const parsedVal = extractNumericToken(endMatch[2]);
        if (parsedVal !== null) {
          trailingNumbers.push({ val: parsedVal, hasUnit: false });
          working = endMatch[1].trim();
          cutIdx = -1;
        }
      }
    } else {
      working = cleanTokens.slice(0, cutIdx).join(' ').trim();
    }

    if (trailingNumbers.length === 0) return null;

    billedAmount = trailingNumbers[trailingNumbers.length - 1].val;
    if (trailingNumbers.length === 1) {
      unitRate = billedAmount;
    } else if (trailingNumbers.length === 2) {
      const [first, last] = trailingNumbers;
      if (first.hasUnit && first.val > 0) {
        qty = first.val;
        billedAmount = last.val;
        unitRate = Number((billedAmount / qty).toFixed(2));
      } else if (first.val > 0 && first.val <= 31 && last.val / first.val >= 20 && Math.abs(first.val - last.val) > 0.01) {
        qty = first.val;
        billedAmount = last.val;
        unitRate = Number((last.val / qty).toFixed(2));
      } else {
        unitRate = first.val;
        billedAmount = last.val;
      }
    } else if (trailingNumbers.length === 3) {
      const [a, b, c] = trailingNumbers;
      if (b.val < a.val && Math.abs(a.val - b.val - c.val) <= 2 && c.val > 0) {
        qty = 1;
        unitRate = a.val;
        discount = b.val;
        billedAmount = c.val;
      } else if (
        a.val > 0 &&
        a.val <= 500 &&
        (a.hasUnit || Math.abs(a.val * b.val - c.val) <= Math.max(2, c.val * 0.05))
      ) {
        qty = a.val;
        unitRate = b.val;
        billedAmount = c.val;
      } else {
        unitRate = b.val;
        billedAmount = c.val;
      }
    } else {
      const [a, b, c, d] = trailingNumbers;
      qty = a.val > 0 && a.val <= 500 ? a.val : 1;
      unitRate = b.val;
      const expectedGross = qty * unitRate;
      if (d.val > 0 && Math.abs(expectedGross - c.val - d.val) <= Math.max(5, expectedGross * 0.08)) {
        discount = c.val;
        billedAmount = d.val;
      } else if (c.val === 0 && d.val > 0) {
        discount = 0;
        billedAmount = d.val;
      } else {
        billedAmount = d.val > 0 ? d.val : c.val;
      }
    }
  }

  const treatment = cleanDescriptionPrefix(working)
    .replace(/\b(?:qty|nos?|days?)\s*[:\-–]?\s*$/i, '')
    .replace(/^[-–—:.\s]+|[-–—:.\s]+$/g, '')
    .replace(/\b(?:@|x|\*)\s*$/i, '')
    .trim();

  if (!treatment || treatment.length < 2 || /^\d+$/.test(treatment) || isIrrelevantBillLine(treatment)) {
    return null;
  }
  if (billedAmount <= 0) return null;
  if (
    billedAmount >= 1_000_000 &&
    Number.isInteger(billedAmount) &&
    /\b(?:call|contact|tel|ph|mobile|fax|helpline|code|pin|zip|reg|license|gstin)\b/i.test(rawLine)
  ) {
    return null;
  }

  const avgConf = Math.round(row.confidence || 75);
  const ocrUncertain = avgConf < 72 || billedAmount <= 0 || /[?~|]{2,}/.test(treatment);

  return {
    srNo: 1,
    billPage: pageNumber,
    date: '',
    treatment,
    cghsName: '',
    qty: qty > 0 ? qty : 1,
    billedRate: unitRate || (qty > 0 ? Number((billedAmount / qty).toFixed(2)) : billedAmount),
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

// ---------------------------------------------------------------------------
// 3. BROWSER-LOCAL TESSERACT OCR + MISSING SECTION RECOVERY
// ---------------------------------------------------------------------------

export async function createLocalOcrWorker(): Promise<Worker> {
  const workerOpts = {
    workerPath: '/tesseract/worker.min.js',
    corePath: '/tesseract',
    langPath: '/tesseract',
    gzip: true,
  };
  const worker = await createWorker('eng', undefined, workerOpts);
  await worker.setParameters({
    tessedit_pageseg_mode: PSM.AUTO,
    preserve_interword_spaces: '1',
  });
  return worker;
}

export interface SingleCanvasOcrOutput {
  candidates: CandidateExtractedRow[];
  printedSectionTotals: PrintedSectionTotal[];
  region: DetectedTableRegion;
  meta: LocalBillMeta;
  rawText: string;
}

/**
 * Recognizes a preprocessed or rendered HTMLCanvasElement using an existing local Tesseract Web Worker,
 * applies coordinate-based visual row/column reconstruction, and re-OCRs mismatched sections adaptively.
 */
export async function ocrCanvasWithWorker(
  worker: Worker,
  canvas: HTMLCanvasElement,
  pageNum: number,
  skewAngleDeg = 0,
  options: {
    signal?: AbortSignal;
    onProgress?: (stage: OcrStageLabel, detail?: string) => void;
  } = {}
): Promise<SingleCanvasOcrOutput> {
  const { signal, onProgress } = options;
  if (signal?.aborted) {
    throw new DOMException('Scan cancelled', 'AbortError');
  }

  const canvasWidth = canvas.width || 1800;
  const canvasHeight = canvas.height || 2400;

  onProgress?.('Recognizing Text', `Extracting bounding boxes on Page ${pageNum}...`);
  const { data } = await worker.recognize(canvas, {}, { blocks: true, text: true, tsv: true });

  onProgress?.('Structuring Bill Items', `Detecting table & columns on Page ${pageNum}...`);
  const parsedPage = parseStructuredOcrPage(
    data,
    pageNum,
    canvasWidth,
    canvasHeight,
    skewAngleDeg
  );

  const preCheck = structureAndValidateExtractedRows({
    candidates: parsedPage.candidates,
    printedSectionTotals: parsedPage.printedSectionTotals,
    rawPageTexts: [data.text || ''],
    pageCount: 1,
  });

  let finalCandidates = parsedPage.candidates;
  let finalSectionTotals = parsedPage.printedSectionTotals;

  const incompleteSections = preCheck.sectionReconciliations.filter((s) => !s.matched);
  if (incompleteSections.length > 0 && canvas) {
    onProgress?.(
      'Recovering Missing Rows',
      `Re-scanning ${incompleteSections.length} section(s) on Page ${pageNum} with adaptive thresholding...`
    );

    for (const secRec of incompleteSections) {
      if (signal?.aborted) {
        throw new DOMException('Scan cancelled', 'AbortError');
      }
      const secNameUpper = secRec.sectionName.toUpperCase();
      const secHeaderRow = parsedPage.tableRows.find(
        (r) => r.text.toUpperCase().includes(secNameUpper)
      );
      if (!secHeaderRow) continue;
      const secHeaderIdx = parsedPage.tableRows.indexOf(secHeaderRow);
      let nextBoundaryRow: ReconstructedLine | undefined;
      for (let k = secHeaderIdx + 1; k < parsedPage.tableRows.length; k++) {
        const rel = evaluateLineRelevance(parsedPage.tableRows[k].text);
        if (rel.isSectionTotal || rel.sectionHeading) {
          nextBoundaryRow = parsedPage.tableRows[k];
          if (rel.isSectionTotal) break;
        }
      }
      const stripY0 = Math.max(0, secHeaderRow.y0 - 20);
      const stripY1 = Math.min(
        canvasHeight,
        (nextBoundaryRow ? nextBoundaryRow.y1 : parsedPage.region.endY) + 25
      );

      let stripCanvas: HTMLCanvasElement | null = null;
      try {
        stripCanvas = cropAndThresholdCanvasRegion(canvas, stripY0, stripY1);
        await worker.setParameters({
          tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
          preserve_interword_spaces: '1',
        });
        const stripRes = await worker.recognize(stripCanvas, {}, { blocks: true, text: true });
        const stripRows = reconstructVisualRows(stripRes.data);
        const scaleUsed = (stripCanvas.width || canvasWidth) / Math.max(1, canvasWidth);
        const mappedRows = stripRows.map((sr) => ({
          ...sr,
          y0: sr.y0 / scaleUsed + stripY0,
          y1: sr.y1 / scaleUsed + stripY0,
          cy: sr.cy / scaleUsed + stripY0,
          words: sr.words.map((w) => ({
            ...w,
            x0: w.x0 / scaleUsed,
            x1: w.x1 / scaleUsed,
            cx: w.cx / scaleUsed,
            y0: w.y0 / scaleUsed + stripY0,
            y1: w.y1 / scaleUsed + stripY0,
            cy: w.cy / scaleUsed + stripY0,
          })),
        }));
        const recovered = buildCandidatesFromTableRows(
          mappedRows,
          parsedPage.layout,
          pageNum,
          canvasWidth
        );
        const recCheck = structureAndValidateExtractedRows({
          candidates: recovered.candidates,
          printedSectionTotals: recovered.printedSectionTotals,
          rawPageTexts: [stripRes.data.text || ''],
        });
        const recoveredSecSum =
          recCheck.medicalEntries.reduce((acc, item) => acc + (Number(item.billedAmount) || 0), 0) +
          recCheck.otherCharges.reduce((acc, item) => acc + (Number(item.billedAmount) || 0), 0);

        if (Math.abs(secRec.printedTotal - recoveredSecSum) < Math.abs(secRec.difference)) {
          const before = finalCandidates.filter(
            (c) => (c.sectionName || '').toUpperCase() !== secNameUpper
          );
          const recoveredTagged = recovered.candidates.map((c) => ({
            ...c,
            sectionName: secRec.sectionName,
          }));
          finalCandidates = [...before, ...recoveredTagged].sort(
            (a, b) => (a.sourceCoords?.y0 ?? 0) - (b.sourceCoords?.y0 ?? 0)
          );
          if (recovered.printedSectionTotals.length > 0) {
            finalSectionTotals = finalSectionTotals.filter(
              (st) => st.sectionName.toUpperCase() !== secNameUpper
            );
            finalSectionTotals.push(...recovered.printedSectionTotals);
          }
        }
      } finally {
        releaseCanvas(stripCanvas);
        stripCanvas = null;
        await worker.setParameters({
          tessedit_pageseg_mode: PSM.AUTO,
          preserve_interword_spaces: '1',
        });
      }
    }
  }

  return {
    candidates: finalCandidates,
    printedSectionTotals: finalSectionTotals,
    region: parsedPage.region,
    meta: parsedPage.meta,
    rawText: data.text || '',
  };
}

/**
 * Runs 100% browser-local OCR using Tesseract.js v7 WASM + Web Worker.
 * Uses auto-orientation + deskewing + illumination/watermark suppression + coordinate-based column parsing
 * + section total reconciliation & targeted region re-OCR recovery.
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
    throw new Error('No camera/bill image pages available for local browser OCR.');
  }

  onProgress?.('Preparing Image', 'Loading local browser OCR engine (offline WASM)...');

  let worker: Worker | null = null;
  const languagesUsed = 'eng';

  try {
    worker = await createLocalOcrWorker();

    const allCandidates: CandidateExtractedRow[] = [];
    const allSectionTotals: PrintedSectionTotal[] = [];
    const detectedRegions: DetectedTableRegion[] = [];
    const combinedMeta: LocalBillMeta = {};
    const pageTexts: string[] = [];
    const pageQuality: PageQualityInfo[] = [];

    for (let i = 0; i < imageFiles.length; i++) {
      if (signal?.aborted) {
        throw new DOMException('Scan cancelled', 'AbortError');
      }
      const pageNum = pageOffset + i;
      let canvas: HTMLCanvasElement | null = null;

      try {
        onProgress?.(
          'Enhancing Document',
          `Auto-orienting, deskewing & enhancing Page ${i + 1} of ${imageFiles.length}...`
        );
        const rendered = await renderOcrEnhancedCanvas(imageFiles[i], worker);
        canvas = rendered.canvas;

        pageQuality.push({
          page: pageNum,
          blurVariance: rendered.blurVariance,
          isBlurry: rendered.isBlurry,
          rotatedDeg: rendered.rotatedDeg,
          skewAngleDeg: rendered.skewAngleDeg,
        });

        onProgress?.(
          `Extracting Page ${i + 1} of ${imageFiles.length}`,
          `Running local OCR (${languagesUsed.toUpperCase()})...`
        );

        const pageOut = await ocrCanvasWithWorker(worker, canvas, pageNum, rendered.skewAngleDeg, {
          signal,
          onProgress,
        });
        pageTexts.push(pageOut.rawText);
        detectedRegions.push(pageOut.region);

        if (!combinedMeta.hospitalName && pageOut.meta.hospitalName) {
          combinedMeta.hospitalName = pageOut.meta.hospitalName;
        }
        if (!combinedMeta.patientName && pageOut.meta.patientName) {
          combinedMeta.patientName = pageOut.meta.patientName;
        }
        if (!combinedMeta.billNumber && pageOut.meta.billNumber) {
          combinedMeta.billNumber = pageOut.meta.billNumber;
        }
        if (!combinedMeta.billDate && pageOut.meta.billDate) {
          combinedMeta.billDate = pageOut.meta.billDate;
        }

        allCandidates.push(...pageOut.candidates);
        allSectionTotals.push(...pageOut.printedSectionTotals);
      } finally {
        releaseCanvas(canvas);
        canvas = null;
      }
    }

    const structured = structureAndValidateExtractedRows({
      candidates: allCandidates,
      printedSectionTotals: allSectionTotals,
      rawPageTexts: pageTexts,
      pageCount: imageFiles.length,
      defaultDate: '',
      sourceLabel: 'Client Browser OCR',
    });

    const uncertainCount = structured.medicalEntries.filter((e) => e.ocrUncertain).length;
    return {
      entries: structured.medicalEntries,
      otherCharges: structured.otherCharges,
      excludedItems: structured.excludedItems,
      sectionReconciliations: structured.sectionReconciliations,
      documentType: structured.documentType,
      hasContinuation: structured.hasContinuation,
      printedGrandTotal: structured.printedGrandTotal,
      detectedRegions,
      billMeta: combinedMeta,
      rawText: pageTexts.join('\n\n--- PAGE BREAK ---\n\n'),
      languagesUsed,
      uncertainCount,
      pageQuality,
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
