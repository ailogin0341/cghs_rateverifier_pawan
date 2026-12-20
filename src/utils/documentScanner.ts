import { jsPDF } from 'jspdf';

export interface Point2D {
  x: number; // normalized [0..1]
  y: number; // normalized [0..1]
}

// Ordered: Top-Left, Top-Right, Bottom-Right, Bottom-Left
export type QuadCorners = [Point2D, Point2D, Point2D, Point2D];

export type ScanFilterMode = 'color' | 'grayscale' | 'bw';

export const DEFAULT_QUAD: QuadCorners = [
  { x: 0.06, y: 0.06 },
  { x: 0.94, y: 0.06 },
  { x: 0.94, y: 0.94 },
  { x: 0.06, y: 0.94 },
];

export const FULL_QUAD: QuadCorners = [
  { x: 0, y: 0 },
  { x: 1, y: 0 },
  { x: 1, y: 1 },
  { x: 0, y: 1 },
];

function getSourceDimensions(
  source: HTMLImageElement | HTMLCanvasElement | HTMLVideoElement
): { width: number; height: number } {
  if (source instanceof HTMLVideoElement) {
    return { width: source.videoWidth || 1280, height: source.videoHeight || 720 };
  }
  if (source instanceof HTMLImageElement) {
    return { width: source.naturalWidth || source.width, height: source.naturalHeight || source.height };
  }
  return { width: source.width, height: source.height };
}

/**
 * Automatically detects probable rectangular document boundaries in a camera frame or image
 * using downscaled luminance gradients + paper contrast segmentation.
 */
export function detectDocumentQuad(
  source: HTMLImageElement | HTMLCanvasElement | HTMLVideoElement
): QuadCorners {
  const { width: srcW, height: srcH } = getSourceDimensions(source);
  if (srcW < 20 || srcH < 20) return DEFAULT_QUAD;

  const analysisW = 240;
  const analysisH = Math.max(120, Math.round((srcH / srcW) * analysisW));

  const canvas = document.createElement('canvas');
  canvas.width = analysisW;
  canvas.height = analysisH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return DEFAULT_QUAD;

  ctx.drawImage(source, 0, 0, analysisW, analysisH);
  const { data } = ctx.getImageData(0, 0, analysisW, analysisH);

  const n = analysisW * analysisH;
  const lum = new Float32Array(n);
  let sumLum = 0;
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    const v = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    lum[i] = v;
    sumLum += v;
  }

  // Sobel edge strength map
  const edges = new Float32Array(n);
  let edgeSum = 0;
  let edgeCount = 0;
  for (let y = 1; y < analysisH - 1; y++) {
    const row = y * analysisW;
    for (let x = 1; x < analysisW - 1; x++) {
      const idx = row + x;
      const gx =
        -lum[idx - analysisW - 1] +
        lum[idx - analysisW + 1] -
        2 * lum[idx - 1] +
        2 * lum[idx + 1] -
        lum[idx + analysisW - 1] +
        lum[idx + analysisW + 1];
      const gy =
        -lum[idx - analysisW - 1] -
        2 * lum[idx - analysisW] -
        lum[idx - analysisW + 1] +
        lum[idx + analysisW - 1] +
        2 * lum[idx + analysisW] +
        lum[idx + analysisW + 1];
      const mag = Math.hypot(gx, gy);
      edges[idx] = mag;
      edgeSum += mag;
      edgeCount++;
    }
  }

  const meanEdge = edgeCount > 0 ? edgeSum / edgeCount : 0;
  const edgeThreshold = Math.max(48, meanEdge * 2.1);
  const meanLum = sumLum / n;

  // Score candidate corners by maximizing paper interior vs border contrast + edge support
  // Divide image into 4 quadrants and find the strongest outermost document corner in each
  const marginX = Math.max(4, Math.floor(analysisW * 0.02));
  const marginY = Math.max(4, Math.floor(analysisH * 0.02));
  const midX = Math.floor(analysisW * 0.5);
  const midY = Math.floor(analysisH * 0.5);

  // Collect strong edge points located near bright-vs-darker boundary or clear contrast
  const strongPoints: Array<{ x: number; y: number; score: number }> = [];
  for (let y = marginY; y < analysisH - marginY; y++) {
    for (let x = marginX; x < analysisW - marginX; x++) {
      const idx = y * analysisW + x;
      if (edges[idx] >= edgeThreshold) {
        // Check local luminance contrast across small radius
        const innerBright = lum[idx] > meanLum * 0.78 ? 1.25 : 0.9;
        strongPoints.push({ x, y, score: edges[idx] * innerBright });
      }
    }
  }

  if (strongPoints.length < 30) {
    return DEFAULT_QUAD;
  }

  // Find extreme corners using diagonal projections (x+y and x-y) weighted towards outer page edges
  let tl = { x: marginX, y: marginY, best: -Infinity };
  let tr = { x: analysisW - marginX, y: marginY, best: -Infinity };
  let br = { x: analysisW - marginX, y: analysisH - marginY, best: -Infinity };
  let bl = { x: marginX, y: analysisH - marginY, best: -Infinity };

  for (const pt of strongPoints) {
    // Only consider points in respective quadrant neighborhoods
    if (pt.x < midX * 1.15 && pt.y < midY * 1.15) {
      const s = -(pt.x + pt.y) + Math.min(40, pt.score * 0.08);
      if (s > tl.best) tl = { x: pt.x, y: pt.y, best: s };
    }
    if (pt.x > midX * 0.85 && pt.y < midY * 1.15) {
      const s = pt.x - pt.y + Math.min(40, pt.score * 0.08);
      if (s > tr.best) tr = { x: pt.x, y: pt.y, best: s };
    }
    if (pt.x > midX * 0.85 && pt.y > midY * 0.85) {
      const s = pt.x + pt.y + Math.min(40, pt.score * 0.08);
      if (s > br.best) br = { x: pt.x, y: pt.y, best: s };
    }
    if (pt.x < midX * 1.15 && pt.y > midY * 0.85) {
      const s = -pt.x + pt.y + Math.min(40, pt.score * 0.08);
      if (s > bl.best) bl = { x: pt.x, y: pt.y, best: s };
    }
  }

  if (
    tl.best === -Infinity ||
    tr.best === -Infinity ||
    br.best === -Infinity ||
    bl.best === -Infinity
  ) {
    return DEFAULT_QUAD;
  }

  // Validate detected quad spans a meaningful area (> 20% width & > 20% height)
  const topW = Math.hypot(tr.x - tl.x, tr.y - tl.y);
  const botW = Math.hypot(br.x - bl.x, br.y - bl.y);
  const leftH = Math.hypot(bl.x - tl.x, bl.y - tl.y);
  const rightH = Math.hypot(br.x - tr.x, br.y - tr.y);

  if (
    Math.min(topW, botW) < analysisW * 0.25 ||
    Math.min(leftH, rightH) < analysisH * 0.25
  ) {
    return DEFAULT_QUAD;
  }

  const clamp01 = (v: number) => Math.max(0.01, Math.min(0.99, v));
  return [
    { x: clamp01(tl.x / analysisW), y: clamp01(tl.y / analysisH) },
    { x: clamp01(tr.x / analysisW), y: clamp01(tr.y / analysisH) },
    { x: clamp01(br.x / analysisW), y: clamp01(br.y / analysisH) },
    { x: clamp01(bl.x / analysisW), y: clamp01(bl.y / analysisH) },
  ];
}

/**
 * Solves 8x8 linear system for projective homography mapping destination unit/pixel rect
 * (0,0), (w,0), (w,h), (0,h) -> source quad [TL, TR, BR, BL].
 */
function computeHomographyFromRectToQuad(
  dstW: number,
  dstH: number,
  srcPts: [{ x: number; y: number }, { x: number; y: number }, { x: number; y: number }, { x: number; y: number }]
): number[] {
  const rectPts = [
    { x: 0, y: 0 },
    { x: dstW, y: 0 },
    { x: dstW, y: dstH },
    { x: 0, y: dstH },
  ];

  const A: number[][] = [];
  const b: number[] = [];

  for (let i = 0; i < 4; i++) {
    const sx = rectPts[i].x;
    const sy = rectPts[i].y;
    const dx = srcPts[i].x;
    const dy = srcPts[i].y;

    A.push([sx, sy, 1, 0, 0, 0, -dx * sx, -dx * sy]);
    b.push(dx);

    A.push([0, 0, 0, sx, sy, 1, -dy * sx, -dy * sy]);
    b.push(dy);
  }

  // Gaussian elimination with partial pivoting
  const n = 8;
  for (let col = 0; col < n; col++) {
    let maxRow = col;
    for (let row = col + 1; row < n; row++) {
      if (Math.abs(A[row][col]) > Math.abs(A[maxRow][col])) {
        maxRow = row;
      }
    }
    [A[col], A[maxRow]] = [A[maxRow], A[col]];
    [b[col], b[maxRow]] = [b[maxRow], b[col]];

    const pivot = A[col][col];
    if (Math.abs(pivot) < 1e-10) continue;

    for (let row = col + 1; row < n; row++) {
      const factor = A[row][col] / pivot;
      for (let k = col; k < n; k++) {
        A[row][k] -= factor * A[col][k];
      }
      b[row] -= factor * b[col];
    }
  }

  const h = new Array<number>(9).fill(0);
  h[8] = 1;
  for (let row = n - 1; row >= 0; row--) {
    let sum = b[row];
    for (let k = row + 1; k < n; k++) {
      sum -= A[row][k] * h[k];
    }
    h[row] = Math.abs(A[row][row]) > 1e-10 ? sum / A[row][row] : 0;
  }

  return h;
}

/**
 * Applies Color, Grayscale, or Adaptive Black & White document enhancement in-place on ImageData.
 */
function applyDocumentEnhancement(imgData: ImageData, mode: ScanFilterMode): void {
  const { width, height, data } = imgData;
  const n = width * height;

  if (mode === 'grayscale') {
    let minL = 255;
    let maxL = 0;
    const gray = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const p = i * 4;
      const g = Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
      gray[i] = g;
      if (g < minL) minL = g;
      if (g > maxL) maxL = g;
    }
    const range = Math.max(40, maxL - minL);
    for (let i = 0; i < n; i++) {
      const stretched = Math.max(0, Math.min(255, Math.round(((gray[i] - minL) / range) * 255)));
      const p = i * 4;
      data[p] = stretched;
      data[p + 1] = stretched;
      data[p + 2] = stretched;
      data[p + 3] = 255;
    }
    return;
  }

  if (mode === 'bw') {
    // Bradley-Roth adaptive thresholding using an integral image
    const gray = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const p = i * 4;
      gray[i] = Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
    }

    const integral = new Float64Array((width + 1) * (height + 1));
    const stride = width + 1;
    for (let y = 1; y <= height; y++) {
      let rowSum = 0;
      for (let x = 1; x <= width; x++) {
        rowSum += gray[(y - 1) * width + (x - 1)];
        integral[y * stride + x] = integral[(y - 1) * stride + x] + rowSum;
      }
    }

    const halfWin = Math.max(12, Math.round(Math.min(width, height) / 28));
    const tBias = 0.13; // pixels darker than 87% of local neighborhood become crisp black ink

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
        const val = gray[idx] * count < sum * (1 - tBias) ? 18 : 255;
        const p = idx * 4;
        data[p] = val;
        data[p + 1] = val;
        data[p + 2] = val;
        data[p + 3] = 255;
      }
    }
    return;
  }

  // 'color' enhanced scan mode: gentle contrast & brightness balance so ink & stamps pop
  let sumR = 0,
    sumG = 0,
    sumB = 0;
  let sampleCount = 0;
  for (let i = 0; i < n; i += 8) {
    const p = i * 4;
    if (data[p] > 160 && data[p + 1] > 160 && data[p + 2] > 160) {
      sumR += data[p];
      sumG += data[p + 1];
      sumB += data[p + 2];
      sampleCount++;
    }
  }
  const paperWhiteR = sampleCount > 20 ? sumR / sampleCount : 240;
  const paperWhiteG = sampleCount > 20 ? sumG / sampleCount : 240;
  const paperWhiteB = sampleCount > 20 ? sumB / sampleCount : 240;

  const gainR = Math.min(1.35, 250 / Math.max(150, paperWhiteR));
  const gainG = Math.min(1.35, 250 / Math.max(150, paperWhiteG));
  const gainB = Math.min(1.35, 250 / Math.max(150, paperWhiteB));

  for (let i = 0; i < n; i++) {
    const p = i * 4;
    // Slight S-curve contrast + white-paper normalization
    const r = Math.max(0, Math.min(255, (data[p] * gainR - 128) * 1.12 + 128));
    const g = Math.max(0, Math.min(255, (data[p + 1] * gainG - 128) * 1.12 + 128));
    const b = Math.max(0, Math.min(255, (data[p + 2] * gainB - 128) * 1.12 + 128));
    data[p] = r;
    data[p + 1] = g;
    data[p + 2] = b;
    data[p + 3] = 255;
  }
}

/**
 * Corrects perspective distortion using 4-corner homography, rotates by 0/90/180/270,
 * and enhances document legibility.
 */
export function warpPerspectiveAndEnhance(
  sourceDataUrl: string,
  corners: QuadCorners,
  rotationDeg: number,
  filterMode: ScanFilterMode,
  maxDim = 1600
): Promise<{ dataUrl: string; width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const srcW = img.naturalWidth || img.width;
        const srcH = img.naturalHeight || img.height;

        const srcCanvas = document.createElement('canvas');
        srcCanvas.width = srcW;
        srcCanvas.height = srcH;
        const srcCtx = srcCanvas.getContext('2d', { willReadFrequently: true });
        if (!srcCtx) {
          reject(new Error('Canvas context unavailable'));
          return;
        }
        srcCtx.drawImage(img, 0, 0, srcW, srcH);
        const srcImgData = srcCtx.getImageData(0, 0, srcW, srcH).data;

        const pts: [{ x: number; y: number }, { x: number; y: number }, { x: number; y: number }, { x: number; y: number }] = [
          { x: corners[0].x * srcW, y: corners[0].y * srcH },
          { x: corners[1].x * srcW, y: corners[1].y * srcH },
          { x: corners[2].x * srcW, y: corners[2].y * srcH },
          { x: corners[3].x * srcW, y: corners[3].y * srcH },
        ];

        const topW = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        const botW = Math.hypot(pts[2].x - pts[3].x, pts[2].y - pts[3].y);
        const leftH = Math.hypot(pts[3].x - pts[0].x, pts[3].y - pts[0].y);
        const rightH = Math.hypot(pts[2].x - pts[1].x, pts[2].y - pts[1].y);

        let dstW = Math.max(120, Math.round((topW + botW) / 2));
        let dstH = Math.max(120, Math.round((leftH + rightH) / 2));

        if (dstW > maxDim || dstH > maxDim) {
          const scale = maxDim / Math.max(dstW, dstH);
          dstW = Math.max(120, Math.round(dstW * scale));
          dstH = Math.max(120, Math.round(dstH * scale));
        }

        const H = computeHomographyFromRectToQuad(dstW, dstH, pts);
        const warpedCanvas = document.createElement('canvas');
        warpedCanvas.width = dstW;
        warpedCanvas.height = dstH;
        const warpedCtx = warpedCanvas.getContext('2d', { willReadFrequently: true });
        if (!warpedCtx) {
          reject(new Error('Output canvas unavailable'));
          return;
        }
        const outImgData = warpedCtx.createImageData(dstW, dstH);
        const out = outImgData.data;

        for (let y = 0; y < dstH; y++) {
          for (let x = 0; x < dstW; x++) {
            const denom = H[6] * x + H[7] * y + H[8];
            const sx = (H[0] * x + H[1] * y + H[2]) / denom;
            const sy = (H[3] * x + H[4] * y + H[5]) / denom;

            const dstIdx = (y * dstW + x) * 4;
            if (sx < 0 || sx >= srcW - 1 || sy < 0 || sy >= srcH - 1) {
              out[dstIdx] = 255;
              out[dstIdx + 1] = 255;
              out[dstIdx + 2] = 255;
              out[dstIdx + 3] = 255;
              continue;
            }

            const x0 = Math.floor(sx);
            const y0 = Math.floor(sy);
            const fx = sx - x0;
            const fy = sy - y0;
            const w00 = (1 - fx) * (1 - fy);
            const w10 = fx * (1 - fy);
            const w01 = (1 - fx) * fy;
            const w11 = fx * fy;

            const p00 = (y0 * srcW + x0) * 4;
            const p10 = p00 + 4;
            const p01 = p00 + srcW * 4;
            const p11 = p01 + 4;

            out[dstIdx] =
              srcImgData[p00] * w00 +
              srcImgData[p10] * w10 +
              srcImgData[p01] * w01 +
              srcImgData[p11] * w11;
            out[dstIdx + 1] =
              srcImgData[p00 + 1] * w00 +
              srcImgData[p10 + 1] * w10 +
              srcImgData[p01 + 1] * w01 +
              srcImgData[p11 + 1] * w11;
            out[dstIdx + 2] =
              srcImgData[p00 + 2] * w00 +
              srcImgData[p10 + 2] * w10 +
              srcImgData[p01 + 2] * w01 +
              srcImgData[p11 + 2] * w11;
            out[dstIdx + 3] = 255;
          }
        }

        applyDocumentEnhancement(outImgData, filterMode);
        warpedCtx.putImageData(outImgData, 0, 0);

        const normRot = ((rotationDeg % 360) + 360) % 360;
        let finalCanvas = warpedCanvas;
        if (normRot !== 0) {
          finalCanvas = document.createElement('canvas');
          const rot90or270 = normRot === 90 || normRot === 270;
          finalCanvas.width = rot90or270 ? dstH : dstW;
          finalCanvas.height = rot90or270 ? dstW : dstH;
          const rCtx = finalCanvas.getContext('2d');
          if (rCtx) {
            rCtx.translate(finalCanvas.width / 2, finalCanvas.height / 2);
            rCtx.rotate((normRot * Math.PI) / 180);
            rCtx.drawImage(warpedCanvas, -dstW / 2, -dstH / 2);
          }
        }

        const dataUrl = finalCanvas.toDataURL('image/jpeg', 0.88);
        resolve({
          dataUrl,
          width: finalCanvas.width,
          height: finalCanvas.height,
        });
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = () => reject(new Error('Failed to load captured image for processing'));
    img.src = sourceDataUrl;
  });
}

/**
 * Combines multiple scanned page images into a single clean multi-page PDF data URL.
 */
export async function buildMultiPagePdf(
  pages: Array<{ dataUrl: string; width?: number; height?: number }>
): Promise<{ dataUrl: string; sizeBytes: number }> {
  if (pages.length === 0) {
    throw new Error('At least one scanned page is required to build a PDF.');
  }

  const loadDims = (dataUrl: string): Promise<{ w: number; h: number }> =>
    new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve({ w: img.naturalWidth || 1200, h: img.naturalHeight || 1600 });
      img.onerror = () => resolve({ w: 1200, h: 1600 });
      img.src = dataUrl;
    });

  const firstDims = await loadDims(pages[0].dataUrl);
  const firstOrientation = firstDims.w > firstDims.h ? 'l' : 'p';
  const doc = new jsPDF({
    orientation: firstOrientation,
    unit: 'mm',
    format: 'a4',
    compress: true,
  });

  for (let i = 0; i < pages.length; i++) {
    const dims = i === 0 ? firstDims : await loadDims(pages[i].dataUrl);
    const orientation = dims.w > dims.h ? 'l' : 'p';
    if (i > 0) {
      doc.addPage('a4', orientation);
    }

    const pageW = doc.internal.pageSize.getWidth();
    const pageH = doc.internal.pageSize.getHeight();
    const margin = 6;
    const availW = pageW - margin * 2;
    const availH = pageH - margin * 2;
    const scale = Math.min(availW / dims.w, availH / dims.h);
    const drawW = dims.w * scale;
    const drawH = dims.h * scale;
    const x = (pageW - drawW) / 2;
    const y = (pageH - drawH) / 2;

    const imgFormat = pages[i].dataUrl.startsWith('data:image/png') ? 'PNG' : 'JPEG';
    doc.addImage(pages[i].dataUrl, imgFormat, x, y, drawW, drawH, undefined, 'FAST');
  }

  const arrayBuffer = doc.output('arraybuffer');
  const bytes = new Uint8Array(arrayBuffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  const base64 = btoa(binary);
  return {
    dataUrl: `data:application/pdf;base64,${base64}`,
    sizeBytes: bytes.byteLength,
  };
}

/**
 * Estimates edge sharpness via discrete Laplacian variance on downscaled luminance.
 * Very low variance (< 35) warns staff that a mobile photo may be out-of-focus / blurry.
 */
export function computeBlurVarianceFromRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): { variance: number; isBlurry: boolean } {
  const step = Math.max(1, Math.floor(Math.max(width, height) / 480));
  const w = Math.max(16, Math.floor(width / step));
  const h = Math.max(16, Math.floor(height / step));
  const lum = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(height - 1, y * step);
    for (let x = 0; x < w; x++) {
      const sx = Math.min(width - 1, x * step);
      const p = (sy * width + sx) * 4;
      lum[y * w + x] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
    }
  }
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const idx = row + x;
      const lap =
        lum[idx - w] + lum[idx + w] + lum[idx - 1] + lum[idx + 1] - 4 * lum[idx];
      sum += lap;
      sumSq += lap * lap;
      count++;
    }
  }
  if (count === 0) return { variance: 100, isBlurry: false };
  const mean = sum / count;
  const variance = Math.max(0, sumSq / count - mean * mean);
  return {
    variance: Number(variance.toFixed(1)),
    isBlurry: variance < 32,
  };
}

/**
 * Rotates an image data URL by 90/180/270 degrees and optionally applies grayscale/bw document filter in RAM.
 */
export async function reprocessBillImageDataUrl(
  sourceDataUrl: string,
  options: {
    rotateDeg?: number;
    filterMode?: ScanFilterMode;
    quad?: QuadCorners;
  } = {}
): Promise<string> {
  const { rotateDeg = 0, filterMode = 'color', quad = FULL_QUAD } = options;
  const normAngle = ((rotateDeg % 360) + 360) % 360;
  if (
    quad !== FULL_QUAD &&
    quad !== DEFAULT_QUAD
  ) {
    const warped = await warpPerspectiveAndEnhance(
      sourceDataUrl,
      quad,
      normAngle as 0 | 90 | 180 | 270,
      filterMode
    );
    return warped.dataUrl;
  }
  if (normAngle === 0 && filterMode === 'color') {
    return sourceDataUrl;
  }
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      let canvas: HTMLCanvasElement | null = null;
      try {
        const srcW = img.naturalWidth || img.width || 1200;
        const srcH = img.naturalHeight || img.height || 1600;
        const quarterTurns = Math.round(normAngle / 90) % 4;
        const outW = quarterTurns % 2 === 1 ? srcH : srcW;
        const outH = quarterTurns % 2 === 1 ? srcW : srcH;

        canvas = document.createElement('canvas');
        canvas.width = outW;
        canvas.height = outH;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) throw new Error('Canvas 2D context unavailable');

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, outW, outH);
        ctx.save();
        ctx.translate(outW / 2, outH / 2);
        ctx.rotate((quarterTurns * Math.PI) / 2);
        ctx.drawImage(img, -srcW / 2, -srcH / 2, srcW, srcH);
        ctx.restore();

        if (filterMode !== 'color') {
          const imgData = ctx.getImageData(0, 0, outW, outH);
          applyDocumentEnhancement(imgData, filterMode);
          ctx.putImageData(imgData, 0, 0);
        }
        resolve(canvas.toDataURL('image/jpeg', 0.92));
      } catch (err) {
        reject(err);
      } finally {
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
        }
      }
    };
    img.onerror = () => reject(new Error('Failed to load bill image for adjustment.'));
    img.src = sourceDataUrl;
  });
}

