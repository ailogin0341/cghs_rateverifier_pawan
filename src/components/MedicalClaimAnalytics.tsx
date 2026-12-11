import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BarChart3,
  BedDouble,
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Coins,
  FileClock,
  FileSpreadsheet,
  FileText,
  Hourglass,
  IndianRupee,
  RefreshCw,
  Stethoscope,
} from 'lucide-react';
import type {
  ClaimAnalyticsBreakdownItem,
  ClaimAnalyticsStatusKey,
  ManagementPendingSubBreakdownItem,
  ManagementPendingSubType,
  PublicClaimAnalyticsResponse,
} from '../types/cghs';
import { extractSafeApiError, safeParseJsonResponse } from '../utils/safeJson';

const ANALYTICS_EVENT_NAME = 'cisf-claims-register-updated';
const ANALYTICS_CHANNEL_NAME = 'cisf-claims-analytics-sync';
const WRITER_CLAIMS_EVENT_NAME = 'cisf:writer-claims-updated';
const WRITER_CLAIMS_CHANNEL_NAME = 'cisf-writer-claims';

export function notifyClaimsRegisterUpdated(): void {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent(ANALYTICS_EVENT_NAME));
  } catch {
    // ignore DOM event errors
  }
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel(ANALYTICS_CHANNEL_NAME);
      ch.postMessage({ type: 'updated', ts: Date.now() });
      ch.close();
    }
  } catch {
    // ignore BroadcastChannel errors
  }
}

type MetricMode = 'claims' | 'amount';

const MONTHS: Array<{ value: number; label: string }> = [
  { value: 1, label: 'January' },
  { value: 2, label: 'February' },
  { value: 3, label: 'March' },
  { value: 4, label: 'April' },
  { value: 5, label: 'May' },
  { value: 6, label: 'June' },
  { value: 7, label: 'July' },
  { value: 8, label: 'August' },
  { value: 9, label: 'September' },
  { value: 10, label: 'October' },
  { value: 11, label: 'November' },
  { value: 12, label: 'December' },
];

const STATUS_ORDER: ClaimAnalyticsStatusKey[] = [
  'unit_pending',
  'management_pending',
  'passed',
  'returned',
];

const STATUS_VISUALS: Record<
  ClaimAnalyticsStatusKey,
  {
    label: string;
    topStart: string;
    topEnd: string;
    wallStart: string;
    wallEnd: string;
    swatchClass: string;
    dotHex: string;
  }
> = {
  unit_pending: {
    label: 'Unit Level Pending',
    topStart: '#FB923C',
    topEnd: '#EA580C',
    wallStart: '#C2410C',
    wallEnd: '#9A3412',
    swatchClass: 'bg-orange-500',
    dotHex: '#EA580C',
  },
  management_pending: {
    label: 'Pending with Management',
    topStart: '#3B82F6',
    topEnd: '#1D4ED8',
    wallStart: '#1E40AF',
    wallEnd: '#172554',
    swatchClass: 'bg-blue-600',
    dotHex: '#2563EB',
  },
  passed: {
    label: 'Passed',
    topStart: '#22C55E',
    topEnd: '#15803D',
    wallStart: '#166534',
    wallEnd: '#14532D',
    swatchClass: 'bg-emerald-600',
    dotHex: '#16A34A',
  },
  returned: {
    label: 'Returned / Objection',
    topStart: '#EF4444',
    topEnd: '#B91C1C',
    wallStart: '#991B1B',
    wallEnd: '#7F1D1D',
    swatchClass: 'bg-red-600',
    dotHex: '#DC2626',
  },
};

function formatInrFull(amount: number): string {
  return `₹${(Number(amount) || 0).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatInrCompact(amount: number): string {
  const val = Number(amount) || 0;
  if (val >= 10000000) return `₹${(val / 10000000).toFixed(2)}Cr`;
  if (val >= 100000) return `₹${(val / 100000).toFixed(2)}L`;
  return `₹${Math.round(val).toLocaleString('en-IN')}`;
}

function formatLastUpdatedIst(isoStr: string | null): string {
  if (!isoStr) return 'Awaiting Upload';
  const ms = Date.parse(isoStr);
  if (!Number.isFinite(ms)) return 'Awaiting Upload';
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleString('en-IN');
  }
}

function sectorPath(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  startAngle: number,
  endAngle: number
): string {
  const x1 = cx + rx * Math.cos(startAngle);
  const y1 = cy + ry * Math.sin(startAngle);
  const x2 = cx + rx * Math.cos(endAngle);
  const y2 = cy + ry * Math.sin(endAngle);
  const largeArc = endAngle - startAngle > Math.PI ? 1 : 0;
  return `M ${cx.toFixed(2)} ${cy.toFixed(2)} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${rx} ${ry} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`;
}

function outerWallArcPath(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  depth: number,
  a0: number,
  a1: number
): string {
  const x0 = cx + rx * Math.cos(a0);
  const y0 = cy + ry * Math.sin(a0);
  const x1 = cx + rx * Math.cos(a1);
  const y1 = cy + ry * Math.sin(a1);
  const largeArc = a1 - a0 > Math.PI ? 1 : 0;
  return [
    `M ${x0.toFixed(2)} ${y0.toFixed(2)}`,
    `A ${rx} ${ry} 0 ${largeArc} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`,
    `L ${x1.toFixed(2)} ${(y1 + depth).toFixed(2)}`,
    `A ${rx} ${ry} 0 ${largeArc} 0 ${x0.toFixed(2)} ${(y0 + depth).toFixed(2)}`,
    'Z',
  ].join(' ');
}

function radialCutWallPath(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  depth: number,
  angle: number
): string {
  const px = cx + rx * Math.cos(angle);
  const py = cy + ry * Math.sin(angle);
  return `M ${cx.toFixed(2)} ${cy.toFixed(2)} L ${px.toFixed(2)} ${py.toFixed(2)} L ${px.toFixed(2)} ${(py + depth).toFixed(2)} L ${cx.toFixed(2)} ${(cy + depth).toFixed(2)} Z`;
}

// Extract front-facing [0, PI] sub-intervals for an arbitrary [start, end] angle range
function getFrontFacingIntervals(start: number, end: number): Array<[number, number]> {
  const TWO_PI = Math.PI * 2;
  const intervals: Array<[number, number]> = [];
  const baseK = Math.floor(start / TWO_PI) - 1;
  const maxK = Math.ceil(end / TWO_PI) + 1;
  for (let k = baseK; k <= maxK; k++) {
    const winStart = k * TWO_PI;
    const winEnd = winStart + Math.PI;
    const s = Math.max(start, winStart);
    const e = Math.min(end, winEnd);
    if (e - s > 1e-4) {
      intervals.push([s, e]);
    }
  }
  return intervals;
}

interface ComputedPieSlice {
  item: ClaimAnalyticsBreakdownItem;
  startAngle: number;
  endAngle: number;
  midAngle: number;
  sweep: number;
  isFullCircle: boolean;
  sharePct: number;
  value: number;
}

interface PieCalloutLayout {
  slice: ComputedPieSlice;
  isRight: boolean;
  ax: number;
  ay: number;
  elbowX: number;
  elbowY: number;
  endX: number;
  labelY: number;
}

function Pie3DChart({
  breakdown,
  totalClaims,
  metricMode,
  activeKey,
  onSelectKey,
}: {
  breakdown: ClaimAnalyticsBreakdownItem[];
  totalClaims: number;
  metricMode: MetricMode;
  activeKey: ClaimAnalyticsStatusKey | null;
  onSelectKey: (key: ClaimAnalyticsStatusKey | null) => void;
}) {
  const [entered, setEntered] = useState(false);

  useEffect(() => {
    const id = window.requestAnimationFrame(() => setEntered(true));
    return () => window.cancelAnimationFrame(id);
  }, []);

  const cx = 220;
  const cy = 132;
  const rx = 152;
  const ry = 98;
  const depth = 34;

  const slices: ComputedPieSlice[] = useMemo(() => {
    const nonZero = breakdown.filter((b) =>
      metricMode === 'amount' ? Number(b.amountClaimed) > 0 : Number(b.count) > 0
    );
    const values = nonZero.map((b) =>
      metricMode === 'amount' ? Math.max(0, b.amountClaimed) : Math.max(0, b.count)
    );
    const total = values.reduce((acc, v) => acc + v, 0);
    if (total <= 0) return [];

    let cursor = -Math.PI * 0.68;
    return nonZero.map((item, idx) => {
      const val = values[idx];
      const frac = val / total;
      const sweep = frac * Math.PI * 2;
      const startAngle = cursor;
      const endAngle = cursor + sweep;
      cursor = endAngle;
      return {
        item,
        startAngle,
        endAngle,
        midAngle: (startAngle + endAngle) / 2,
        sweep,
        isFullCircle: sweep >= Math.PI * 2 - 1e-4,
        sharePct: metricMode === 'amount' ? item.amountSharePct : item.claimSharePct,
        value: val,
      };
    });
  }, [breakdown, metricMode]);

  const frontWalls = useMemo(() => {
    const list: Array<{
      slice: ComputedPieSlice;
      a0: number;
      a1: number;
      scx: number;
      scy: number;
      isActive: boolean;
      depthOrder: number;
    }> = [];

    for (const s of slices) {
      const isActive = activeKey === s.item.key;
      const offset = isActive && !s.isFullCircle ? 10 : 0;
      const scx = cx + offset * Math.cos(s.midAngle);
      const scy = cy + offset * Math.sin(s.midAngle) - (isActive ? 4 : 0);
      const intervals = s.isFullCircle
        ? ([[0, Math.PI]] as Array<[number, number]>)
        : getFrontFacingIntervals(s.startAngle, s.endAngle);
      for (const [a0, a1] of intervals) {
        list.push({
          slice: s,
          a0,
          a1,
          scx,
          scy,
          isActive,
          depthOrder: Math.sin((a0 + a1) / 2),
        });
      }
    }
    return list.sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? 1 : -1;
      return a.depthOrder - b.depthOrder;
    });
  }, [slices, activeKey]);

  const calloutLayouts: PieCalloutLayout[] = useMemo(() => {
    const narrow = slices.filter((s) => !s.isFullCircle && s.sweep < 0.44);
    if (narrow.length === 0) return [];

    const rawLayouts: PieCalloutLayout[] = narrow.map((s) => {
      const isActive = activeKey === s.item.key;
      const offset = isActive ? 10 : 0;
      const scx = cx + offset * Math.cos(s.midAngle);
      const scy = cy + offset * Math.sin(s.midAngle) - (isActive ? 4 : 0);
      const cos = Math.cos(s.midAngle);
      const sin = Math.sin(s.midAngle);
      const isRight = cos >= 0;
      const ax = scx + (rx - 4) * cos;
      const ay = scy + (ry - 4) * sin;
      const elbowX = scx + (rx + 14) * cos;
      const elbowY = scy + (ry + 14) * sin;
      const endX = isRight ? cx + rx + 24 : cx - rx - 24;
      return {
        slice: s,
        isRight,
        ax,
        ay,
        elbowX,
        elbowY,
        endX,
        labelY: elbowY,
      };
    });

    const resolveSideSpacing = (items: PieCalloutLayout[]) => {
      const sorted = [...items].sort((a, b) => a.labelY - b.labelY);
      const minGap = 22;
      for (let i = 1; i < sorted.length; i += 1) {
        if (sorted[i].labelY - sorted[i - 1].labelY < minGap) {
          sorted[i].labelY = sorted[i - 1].labelY + minGap;
        }
      }
      for (let i = sorted.length - 1; i >= 0; i -= 1) {
        if (sorted[i].labelY > 282) {
          sorted[i].labelY = 282;
        }
        if (i > 0 && sorted[i].labelY - sorted[i - 1].labelY < minGap) {
          sorted[i - 1].labelY = sorted[i].labelY - minGap;
        }
      }
      return sorted;
    };

    const rightItems = resolveSideSpacing(rawLayouts.filter((l) => l.isRight));
    const leftItems = resolveSideSpacing(rawLayouts.filter((l) => !l.isRight));
    return [...rightItems, ...leftItems];
  }, [slices, activeKey]);

  if (slices.length === 0) return null;

  return (
    <div
      className={`relative w-full max-w-[460px] mx-auto select-none transition-all duration-500 ease-out ${
        entered ? 'opacity-100 scale-100' : 'opacity-0 scale-95'
      }`}
    >
      <div className="text-center mb-1">
        <span className="text-xs font-semibold text-slate-600">Total Medical Claims: </span>
        <span className="font-display text-base font-extrabold text-[#0A254F] tabular-nums">
          {totalClaims.toLocaleString('en-IN')}
        </span>
      </div>
      <svg
        viewBox="0 0 440 302"
        className="w-full h-auto overflow-visible"
        role="img"
        aria-label="3D Medical Claim Status Distribution Pie Chart"
      >
        <defs>
          <radialGradient id="pieFloorShadow" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#0F172A" stopOpacity="0.28" />
            <stop offset="68%" stopColor="#0F172A" stopOpacity="0.11" />
            <stop offset="100%" stopColor="#0F172A" stopOpacity="0" />
          </radialGradient>

          {(Object.keys(STATUS_VISUALS) as ClaimAnalyticsStatusKey[]).map((k) => {
            const v = STATUS_VISUALS[k];
            return (
              <React.Fragment key={k}>
                <linearGradient id={`topGrad-${k}`} x1="0" y1="0" x2="0.8" y2="1">
                  <stop offset="0%" stopColor={v.topStart} />
                  <stop offset="100%" stopColor={v.topEnd} />
                </linearGradient>
                <linearGradient id={`wallGrad-${k}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={v.wallStart} />
                  <stop offset="100%" stopColor={v.wallEnd} />
                </linearGradient>
              </React.Fragment>
            );
          })}
        </defs>

        {/* Ground Shadow */}
        <ellipse
          cx={cx}
          cy={cy + depth + 16}
          rx={rx + 18}
          ry={ry * 0.86}
          fill="url(#pieFloorShadow)"
        />

        {/* Non-active outer front cylinder walls (sorted back-to-front) */}
        {frontWalls
          .filter((w) => !w.isActive)
          .map((w, i) => (
            <path
              key={`wall-${w.slice.item.key}-${i}`}
              d={outerWallArcPath(w.scx, w.scy, rx, ry, depth, w.a0, w.a1)}
              fill={`url(#wallGrad-${w.slice.item.key})`}
              stroke="rgba(255,255,255,0.18)"
              strokeWidth="0.6"
              className="cursor-pointer transition-opacity duration-200"
              onMouseEnter={() => onSelectKey(w.slice.item.key)}
              onMouseLeave={() => onSelectKey(null)}
              onClick={() =>
                onSelectKey(activeKey === w.slice.item.key ? null : w.slice.item.key)
              }
            />
          ))}

        {/* Non-active top sector faces */}
        {slices
          .filter((s) => activeKey !== s.item.key)
          .map((s) => (
            <g
              key={`top-${s.item.key}`}
              className="cursor-pointer focus:outline-none"
              tabIndex={0}
              role="button"
              aria-label={`${STATUS_VISUALS[s.item.key].label}: ${s.item.count} claims, ${s.sharePct.toFixed(1)}%`}
              onMouseEnter={() => onSelectKey(s.item.key)}
              onMouseLeave={() => onSelectKey(null)}
              onFocus={() => onSelectKey(s.item.key)}
              onBlur={() => onSelectKey(null)}
              onClick={() => onSelectKey(s.item.key)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onSelectKey(s.item.key);
                }
              }}
            >
              {s.isFullCircle ? (
                <ellipse
                  cx={cx}
                  cy={cy}
                  rx={rx}
                  ry={ry}
                  fill={`url(#topGrad-${s.item.key})`}
                  stroke="rgba(255,255,255,0.75)"
                  strokeWidth="1.5"
                />
              ) : (
                <path
                  d={sectorPath(cx, cy, rx, ry, s.startAngle, s.endAngle)}
                  fill={`url(#topGrad-${s.item.key})`}
                  stroke="rgba(255,255,255,0.75)"
                  strokeWidth="1.5"
                  strokeLinejoin="round"
                />
              )}
            </g>
          ))}

        {/* Active / hovered slice (radial cut walls + front cylinder wall + top face) */}
        {slices
          .filter((s) => activeKey === s.item.key)
          .map((s) => {
            const offset = s.isFullCircle ? 0 : 10;
            const scx = cx + offset * Math.cos(s.midAngle);
            const scy = cy + offset * Math.sin(s.midAngle) - 4;
            const activeFrontWalls = frontWalls.filter((w) => w.isActive);
            return (
              <g
                key={`active-slice-${s.item.key}`}
                className="cursor-pointer focus:outline-none"
                tabIndex={0}
                role="button"
                aria-label={`${STATUS_VISUALS[s.item.key].label}: ${s.item.count} claims, ${s.sharePct.toFixed(1)}%`}
                onMouseLeave={() => onSelectKey(null)}
                onBlur={() => onSelectKey(null)}
                onClick={() => onSelectKey(null)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectKey(null);
                  }
                }}
              >
                {!s.isFullCircle && (
                  <>
                    <path
                      d={radialCutWallPath(scx, scy, rx, ry, depth, s.startAngle)}
                      fill={`url(#wallGrad-${s.item.key})`}
                      stroke="rgba(255,255,255,0.25)"
                      strokeWidth="0.6"
                    />
                    <path
                      d={radialCutWallPath(scx, scy, rx, ry, depth, s.endAngle)}
                      fill={`url(#wallGrad-${s.item.key})`}
                      stroke="rgba(255,255,255,0.25)"
                      strokeWidth="0.6"
                    />
                  </>
                )}
                {activeFrontWalls.map((w, idx) => (
                  <path
                    key={`active-wall-${idx}`}
                    d={outerWallArcPath(scx, scy, rx, ry, depth, w.a0, w.a1)}
                    fill={`url(#wallGrad-${s.item.key})`}
                    stroke="rgba(255,255,255,0.3)"
                    strokeWidth="0.8"
                  />
                ))}
                {s.isFullCircle ? (
                  <ellipse
                    cx={scx}
                    cy={scy}
                    rx={rx}
                    ry={ry}
                    fill={`url(#topGrad-${s.item.key})`}
                    stroke="#FFFFFF"
                    strokeWidth="2.2"
                  />
                ) : (
                  <path
                    d={sectorPath(scx, scy, rx, ry, s.startAngle, s.endAngle)}
                    fill={`url(#topGrad-${s.item.key})`}
                    stroke="#FFFFFF"
                    strokeWidth="2.2"
                    strokeLinejoin="round"
                  />
                )}
              </g>
            );
          })}

        {/* Inside-Slice Labels */}
        {slices.map((s) => {
          if (!s.isFullCircle && s.sweep < 0.44) return null;
          const isActive = activeKey === s.item.key;
          const offset = isActive && !s.isFullCircle ? 10 : 0;
          const scx = cx + offset * Math.cos(s.midAngle);
          const scy = cy + offset * Math.sin(s.midAngle) - (isActive ? 4 : 0);

          const labelR = s.isFullCircle ? 0.08 : s.sharePct < 14 ? 0.69 : 0.58;
          const lx = scx + (s.isFullCircle ? 0 : rx * labelR * Math.cos(s.midAngle));
          const ly = scy + (s.isFullCircle ? 0 : ry * labelR * Math.sin(s.midAngle));
          const primaryText =
            metricMode === 'amount'
              ? formatInrCompact(s.item.amountClaimed)
              : s.item.count.toLocaleString('en-IN');

          return (
            <g
              key={`lbl-${s.item.key}`}
              className="pointer-events-none"
              style={{ filter: 'drop-shadow(0 1px 2px rgba(15,23,42,0.55))' }}
            >
              <text
                x={lx}
                y={ly + 1}
                textAnchor="middle"
                fill="#FFFFFF"
                fontSize={metricMode === 'amount' ? '13.5' : '16'}
                fontWeight="800"
                fontFamily="Plus Jakarta Sans, Segoe UI, sans-serif"
                style={{ fontVariantNumeric: 'tabular-nums' }}
              >
                {primaryText}
              </text>
              <text
                x={lx}
                y={ly + 16}
                textAnchor="middle"
                fill="#F8FAFC"
                fontSize="11"
                fontWeight="700"
                fontFamily="Public Sans, Segoe UI, sans-serif"
                style={{ fontVariantNumeric: 'tabular-nums' }}
              >
                ({s.sharePct.toFixed(1)}%)
              </text>
            </g>
          );
        })}

        {/* External Leader Callout Labels for narrow slices */}
        {calloutLayouts.map((c) => {
          const vis = STATUS_VISUALS[c.slice.item.key];
          const primaryText =
            metricMode === 'amount'
              ? formatInrCompact(c.slice.item.amountClaimed)
              : c.slice.item.count.toLocaleString('en-IN');
          const textAnchor = c.isRight ? 'start' : 'end';
          const textX = c.isRight ? c.endX + 4 : c.endX - 4;

          return (
            <g key={`ext-lbl-${c.slice.item.key}`} className="pointer-events-none">
              <polyline
                points={`${c.ax.toFixed(1)},${c.ay.toFixed(1)} ${c.elbowX.toFixed(1)},${c.labelY.toFixed(1)} ${c.endX.toFixed(1)},${c.labelY.toFixed(1)}`}
                fill="none"
                stroke={vis.dotHex}
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <circle cx={c.ax} cy={c.ay} r="2.5" fill={vis.dotHex} />
              <text
                x={textX}
                y={c.labelY + 3.5}
                textAnchor={textAnchor}
                fill="#0F172A"
                fontSize="11.5"
                fontWeight="700"
                fontFamily="Plus Jakarta Sans, Segoe UI, sans-serif"
                paintOrder="stroke"
                stroke="#FFFFFF"
                strokeWidth="4"
                style={{ fontVariantNumeric: 'tabular-nums' }}
              >
                {`${primaryText} (${c.slice.sharePct.toFixed(1)}%)`}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function PendingUnitWriterSummaryPanel({
  count,
  totalAmount,
}: {
  count: number;
  totalAmount: number;
}) {
  return (
    <div
      aria-label="Coy Writer Claims – Not Yet Received in Unit"
      className="rounded-xl border border-dashed border-amber-400 bg-gradient-to-b from-amber-50/75 to-orange-50/75 overflow-hidden shadow-2xs"
    >
      <div className="bg-gradient-to-r from-amber-500 via-amber-500 to-orange-500 px-3.5 py-2 flex items-center gap-2">
        <FileClock className="w-4 h-4 text-amber-50 shrink-0" />
        <h4 className="font-display text-xs sm:text-sm font-bold text-white tracking-tight leading-snug">
          Coy Writer Claims – Not Yet Received in Unit
        </h4>
      </div>
      <div className="p-3 sm:p-3.5 grid grid-cols-2 gap-2.5 sm:gap-3">
        <div className="rounded-lg border border-amber-200/80 bg-white/90 px-2.5 sm:px-3 py-2.5 flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 sm:w-9 sm:h-9 rounded-lg bg-amber-100 text-amber-700 border border-amber-200/80 flex items-center justify-center shrink-0">
            <FileText className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="text-[11px] font-semibold text-amber-900/80 leading-tight">
              No. of Claims
            </div>
            <div className="mt-0.5 font-display text-base sm:text-lg font-extrabold text-amber-950 tabular-nums">
              {count.toLocaleString('en-IN')}
            </div>
          </div>
        </div>

        <div className="rounded-lg border border-orange-200/80 bg-white/90 px-2.5 sm:px-3 py-2.5 flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 sm:w-9 sm:h-9 rounded-lg bg-orange-100 text-orange-700 border border-orange-200/80 flex items-center justify-center shrink-0">
            <IndianRupee className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="text-[11px] font-semibold text-amber-900/80 leading-tight">
              Total Amount (₹)
            </div>
            <div className="mt-0.5 font-display text-base sm:text-lg font-extrabold text-orange-700 tabular-nums truncate">
              {formatInrFull(totalAmount)}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function MedicalClaimAnalytics() {
  const [selectedYear, setSelectedYear] = useState<string>('all');
  const [selectedMonth, setSelectedMonth] = useState<string>('all');
  const [metricMode, setMetricMode] = useState<MetricMode>('claims');
  const [activeKey, setActiveKey] = useState<ClaimAnalyticsStatusKey | null>(null);
  const [managementExpanded, setManagementExpanded] = useState<boolean>(false);

  const [analytics, setAnalytics] = useState<PublicClaimAnalyticsResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadAnalytics = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (opts?.silent) {
        setRefreshing(true);
      } else {
        setLoading((prev) => (analytics ? prev : true));
        setRefreshing(true);
      }
      setErrorMsg(null);

      try {
        const params = new URLSearchParams();
        params.set('year', selectedYear || 'all');
        params.set('month', selectedMonth || 'all');

        const resp = await fetch(`/api/claims/analytics?${params.toString()}`, {
          cache: 'no-store',
        });
        const { data: parsedData, rawText, isJson } =
          await safeParseJsonResponse<PublicClaimAnalyticsResponse & { error?: string }>(resp);

        if (!resp.ok || !isJson || !parsedData || !parsedData.ok) {
          setErrorMsg(
            extractSafeApiError(
              resp,
              parsedData,
              rawText,
              'Unable to load medical claim analytics.'
            )
          );
          return;
        }

        setAnalytics(parsedData);
      } catch {
        setErrorMsg('Unable to reach the medical claim analytics service.');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedYear, selectedMonth]
  );

  useEffect(() => {
    void loadAnalytics();
  }, [loadAnalytics]);

  // Live synchronization across same-tab actions, cross-tab uploads/deletes, and window refocus
  useEffect(() => {
    let lastSyncTs = 0;
    const triggerSync = () => {
      const now = Date.now();
      if (now - lastSyncTs < 800) return;
      lastSyncTs = now;
      void loadAnalytics({ silent: true });
    };

    const onCustomEvent = () => triggerSync();
    window.addEventListener(ANALYTICS_EVENT_NAME, onCustomEvent);
    window.addEventListener(WRITER_CLAIMS_EVENT_NAME, onCustomEvent);

    const onVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        triggerSync();
      }
    };
    window.addEventListener('focus', onVisibilityOrFocus);
    document.addEventListener('visibilitychange', onVisibilityOrFocus);

    let bc: BroadcastChannel | null = null;
    let writerBc: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        bc = new BroadcastChannel(ANALYTICS_CHANNEL_NAME);
        bc.onmessage = () => triggerSync();
        writerBc = new BroadcastChannel(WRITER_CLAIMS_CHANNEL_NAME);
        writerBc.onmessage = () => triggerSync();
      }
    } catch {
      bc = null;
      writerBc = null;
    }

    return () => {
      window.removeEventListener(ANALYTICS_EVENT_NAME, onCustomEvent);
      window.removeEventListener(WRITER_CLAIMS_EVENT_NAME, onCustomEvent);
      window.removeEventListener('focus', onVisibilityOrFocus);
      document.removeEventListener('visibilitychange', onVisibilityOrFocus);
      if (bc) bc.close();
      if (writerBc) writerBc.close();
    };
  }, [loadAnalytics]);

  const yearOptions = useMemo(() => {
    const years = new Set<number>(analytics?.availableYears || []);
    if (selectedYear !== 'all' && /^\d{4}$/.test(selectedYear)) {
      years.add(Number(selectedYear));
    }
    return Array.from(years).sort((a, b) => b - a);
  }, [analytics?.availableYears, selectedYear]);

  const monthOptions = useMemo(() => {
    const months = new Set<number>(analytics?.availableMonths || []);
    if (selectedMonth !== 'all' && /^\d{1,2}$/.test(selectedMonth)) {
      const m = Number(selectedMonth);
      if (m >= 1 && m <= 12) months.add(m);
    }
    return Array.from(months)
      .sort((a, b) => a - b)
      .map((m) => MONTHS.find((item) => item.value === m))
      .filter((item): item is { value: number; label: string } => Boolean(item));
  }, [analytics?.availableMonths, selectedMonth]);

  const summary = analytics?.summary || {
    totalClaims: 0,
    totalClaimed: 0,
    totalPassed: 0,
    totalPending: 0,
  };

  // Guarantee deterministic 4-category ordering and exact public category labels
  const orderedBreakdown = useMemo(() => {
    const source = analytics?.breakdown || [];
    if (summary.totalClaims === 0 && source.length === 0) return [];
    const byKey = new Map<ClaimAnalyticsStatusKey, ClaimAnalyticsBreakdownItem>();
    for (const row of source) {
      if (row && STATUS_ORDER.includes(row.key)) {
        byKey.set(row.key, {
          ...row,
          status: STATUS_VISUALS[row.key].label,
        });
      }
    }
    return STATUS_ORDER.map((key) => {
      return (
        byKey.get(key) || {
          key,
          status: STATUS_VISUALS[key].label,
          count: 0,
          amountClaimed: 0,
          amountPassed: 0,
          amountPending: 0,
          claimSharePct: 0,
          amountSharePct: 0,
        }
      );
    });
  }, [analytics?.breakdown, summary.totalClaims]);

  const activeItem = useMemo(() => {
    if (!activeKey) return null;
    return orderedBreakdown.find((b) => b.key === activeKey) || null;
  }, [activeKey, orderedBreakdown]);

  const grandTotalClaimedAmount = useMemo(() => {
    const returnedAmount =
      orderedBreakdown.find((row) => row.key === 'returned')?.amountClaimed || 0;
    const total = Math.round(((Number(summary.totalClaimed) || 0) + returnedAmount) * 100) / 100;
    if (total > 0 || summary.totalClaims > 0) return total;
    return orderedBreakdown.reduce(
      (acc, row) => Math.round((acc + (Number(row.amountClaimed) || 0)) * 100) / 100,
      0
    );
  }, [orderedBreakdown, summary.totalClaimed, summary.totalClaims]);

  const grandTotalShareText = summary.totalClaims === 0 ? '0%' : '100%';

  const writerPending = useMemo(() => {
    const rawCount = Number(analytics?.writerPendingUnitClaims?.count);
    const rawAmount = Number(analytics?.writerPendingUnitClaims?.totalAmount);
    return {
      count: Number.isFinite(rawCount) && rawCount > 0 ? Math.trunc(rawCount) : 0,
      totalAmount:
        Number.isFinite(rawAmount) && rawAmount > 0 ? Math.round(rawAmount * 100) / 100 : 0,
    };
  }, [analytics?.writerPendingUnitClaims]);

  const managementSubBreakdown = useMemo((): {
    ipd: ManagementPendingSubBreakdownItem;
    opd: ManagementPendingSubBreakdownItem;
  } => {
    const source = analytics?.managementPendingBreakdown || [];
    const findSub = (
      key: ManagementPendingSubType,
      label: string
    ): ManagementPendingSubBreakdownItem => {
      const found = source.find((item) => item.key === key);
      if (!found) {
        return {
          key,
          label,
          count: 0,
          amountClaimed: 0,
          amountPassed: 0,
          amountPending: 0,
          claimSharePct: 0,
          amountSharePct: 0,
        };
      }
      return {
        ...found,
        label,
        count: Math.max(0, Number(found.count) || 0),
        amountClaimed: Math.max(0, Number(found.amountClaimed) || 0),
        amountPassed: Math.max(0, Number(found.amountPassed) || 0),
        amountPending: Math.max(0, Number(found.amountPending) || 0),
        claimSharePct: Math.max(0, Number(found.claimSharePct) || 0),
        amountSharePct: Math.max(0, Number(found.amountSharePct) || 0),
      };
    };

    return {
      ipd: findSub('ipd', 'IPD Claims'),
      opd: findSub('opd', 'OPD Claims'),
    };
  }, [analytics?.managementPendingBreakdown]);

  const hasFilters = selectedYear !== 'all' || selectedMonth !== 'all';

  return (
    <section aria-label="Medical Claim Analytics" className="w-full">
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        {/* Top Navy Header & Controls */}
        <div className="bg-gradient-to-r from-[#0A254F] via-[#123B7A] to-[#0A254F] text-white px-4 sm:px-6 py-3.5 border-b-4 border-[#FACC15]">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            {/* Title */}
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-9 h-9 rounded-lg bg-white/15 border border-white/20 flex items-center justify-center shrink-0">
                <BarChart3 className="w-5 h-5 text-[#FACC15]" />
              </div>
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 min-w-0">
                <h3 className="font-display text-lg sm:text-xl font-extrabold tracking-tight text-white">
                  Medical Claim Analytics
                </h3>
                <span className="text-xs font-medium text-blue-100">
                  (From Medical Register)
                </span>
              </div>
            </div>

            {/* Dashboard Controls */}
            <div className="flex flex-wrap items-center gap-2">
              {/* Calendar Year Select */}
              <label className="sr-only" htmlFor="analytics-year-select">
                Calendar Year
              </label>
              <select
                id="analytics-year-select"
                value={selectedYear}
                onChange={(e) => {
                  setActiveKey(null);
                  setSelectedYear(e.target.value);
                }}
                className="bg-white text-slate-900 text-xs font-semibold px-3 py-1.5 rounded-lg border border-blue-200 focus:outline-none focus:ring-2 focus:ring-[#FACC15] cursor-pointer"
              >
                <option value="all">Year: All Years</option>
                {yearOptions.map((yr) => (
                  <option key={yr} value={String(yr)}>
                    Year: {yr}
                  </option>
                ))}
              </select>

              {/* Month Select */}
              <label className="sr-only" htmlFor="analytics-month-select">
                Month
              </label>
              <select
                id="analytics-month-select"
                value={selectedMonth}
                onChange={(e) => {
                  setActiveKey(null);
                  setSelectedMonth(e.target.value);
                }}
                className="bg-white text-slate-900 text-xs font-semibold px-3 py-1.5 rounded-lg border border-blue-200 focus:outline-none focus:ring-2 focus:ring-[#FACC15] cursor-pointer"
              >
                <option value="all">All Months</option>
                {monthOptions.map((m) => (
                  <option key={m.value} value={String(m.value)}>
                    {m.label}
                  </option>
                ))}
              </select>

              {/* Metric Mode Toggle */}
              <div
                role="group"
                aria-label="Analytics display metric"
                className="bg-white/95 p-0.5 rounded-lg border border-blue-200 inline-flex items-center"
              >
                <button
                  type="button"
                  onClick={() => setMetricMode('claims')}
                  aria-pressed={metricMode === 'claims'}
                  className={`px-2.5 py-1 rounded-md text-xs font-bold transition-colors cursor-pointer whitespace-nowrap flex items-center gap-1.5 ${
                    metricMode === 'claims'
                      ? 'bg-[#0B3E7D] text-white shadow-xs'
                      : 'text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  <span
                    className={`w-2 h-2 rounded-full ${
                      metricMode === 'claims' ? 'bg-[#FACC15]' : 'bg-slate-300'
                    }`}
                  />
                  <span>No. of Claims</span>
                </button>
                <button
                  type="button"
                  onClick={() => setMetricMode('amount')}
                  aria-pressed={metricMode === 'amount'}
                  className={`px-2.5 py-1 rounded-md text-xs font-bold transition-colors cursor-pointer whitespace-nowrap flex items-center gap-1.5 ${
                    metricMode === 'amount'
                      ? 'bg-[#0B3E7D] text-white shadow-xs'
                      : 'text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  <span
                    className={`w-2 h-2 rounded-full ${
                      metricMode === 'amount' ? 'bg-[#FACC15]' : 'bg-slate-300'
                    }`}
                  />
                  <span>Amount (₹)</span>
                </button>
              </div>

              {/* Refresh Button */}
              <button
                type="button"
                onClick={() => void loadAnalytics({ silent: true })}
                disabled={refreshing}
                aria-label="Refresh medical claim analytics"
                title="Refresh analytics"
                className="bg-[#1B56A6] hover:bg-[#2366BF] disabled:opacity-70 text-white px-2.5 py-1.5 rounded-lg border border-blue-300/40 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                <span className="hidden sm:inline">Refresh</span>
              </button>
            </div>
          </div>
        </div>

        {/* Body Content */}
        <div className="p-4 sm:p-6 bg-gradient-to-b from-white to-[#F7FAFE] space-y-5">
          {loading && !analytics ? (
            /* Loading Skeleton */
            <div className="space-y-5 animate-pulse" aria-busy="true" aria-label="Loading analytics">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
                {[0, 1, 2, 3].map((idx) => (
                  <div
                    key={idx}
                    className="h-20 rounded-xl bg-slate-100 border border-slate-200/80"
                  />
                ))}
              </div>
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-center">
                <div className="lg:col-span-6 flex justify-center py-4">
                  <div className="w-56 h-56 rounded-full bg-slate-100 border-[24px] border-slate-200/80" />
                </div>
                <div className="lg:col-span-6 space-y-2.5">
                  <div className="h-10 rounded-lg bg-slate-100" />
                  <div className="h-10 rounded-lg bg-slate-100" />
                  <div className="h-10 rounded-lg bg-slate-100" />
                  <div className="h-10 rounded-lg bg-slate-100" />
                </div>
              </div>
            </div>
          ) : (
            <>
              {errorMsg && (
                <div
                  role="alert"
                  className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs sm:text-sm text-red-800 flex items-center justify-between gap-3 flex-wrap"
                >
                  <span>{errorMsg}</span>
                  <button
                    type="button"
                    onClick={() => void loadAnalytics({ silent: true })}
                    className="px-3 py-1 rounded-md bg-white border border-red-200 text-red-800 font-semibold text-xs hover:bg-red-100 cursor-pointer"
                  >
                    Retry
                  </button>
                </div>
              )}

              {/* Four Compact Summary Cards */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
                <div className="rounded-xl border border-blue-200/80 bg-gradient-to-br from-[#F0F6FF] to-white p-4 shadow-xs flex items-center gap-3.5">
                  <div className="w-11 h-11 rounded-xl bg-blue-100 text-[#0B4D9B] border border-blue-200 flex items-center justify-center shrink-0">
                    <FileText className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-slate-600">
                      Total Medical Claims
                    </div>
                    <div className="mt-0.5 font-display text-2xl font-extrabold text-[#0A254F] tabular-nums">
                      {summary.totalClaims.toLocaleString('en-IN')}
                    </div>
                  </div>
                </div>

                <div className="rounded-xl border border-amber-200/90 bg-gradient-to-br from-[#FFF9EB] to-white p-4 shadow-xs flex items-center gap-3.5">
                  <div className="w-11 h-11 rounded-xl bg-amber-100 text-amber-700 border border-amber-200 flex items-center justify-center shrink-0">
                    <Coins className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-slate-600">
                      Total Amount Claimed
                    </div>
                    <div className="mt-0.5 font-display text-xl sm:text-2xl font-extrabold text-[#0A254F] tabular-nums truncate">
                      {formatInrFull(summary.totalClaimed)}
                    </div>
                  </div>
                </div>

                <div className="rounded-xl border border-emerald-200/90 bg-gradient-to-br from-[#EEFCF4] to-white p-4 shadow-xs flex items-center gap-3.5">
                  <div className="w-11 h-11 rounded-xl bg-emerald-100 text-emerald-700 border border-emerald-200 flex items-center justify-center shrink-0">
                    <CheckCircle2 className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-slate-600">
                      Total Amount Passed
                    </div>
                    <div className="mt-0.5 font-display text-xl sm:text-2xl font-extrabold text-emerald-700 tabular-nums truncate">
                      {formatInrFull(summary.totalPassed)}
                    </div>
                  </div>
                </div>

                <div className="rounded-xl border border-orange-200/90 bg-gradient-to-br from-[#FFF5EB] to-white p-4 shadow-xs flex items-center gap-3.5">
                  <div className="w-11 h-11 rounded-xl bg-orange-100 text-orange-700 border border-orange-200 flex items-center justify-center shrink-0">
                    <Hourglass className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-slate-600">
                      Total Amount Pending
                    </div>
                    <div className="mt-0.5 font-display text-xl sm:text-2xl font-extrabold text-orange-600 tabular-nums truncate">
                      {formatInrFull(summary.totalPending)}
                    </div>
                  </div>
                </div>
              </div>

              {/* Chart & Summary Table OR Empty State */}
              {summary.totalClaims === 0 ? (
                <div className="space-y-4">
                  <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50/70 px-6 py-10 text-center space-y-2.5">
                    <div className="w-12 h-12 rounded-full bg-blue-50 border border-blue-200 text-blue-700 flex items-center justify-center mx-auto">
                      <FileSpreadsheet className="w-6 h-6" />
                    </div>
                    <h4 className="font-display text-base font-bold text-slate-800">
                      {hasFilters
                        ? 'No Medical Claims Recorded for Selected Period'
                        : 'No Medical Register Records Uploaded Yet'}
                    </h4>
                    <p className="text-xs sm:text-sm text-slate-600 max-w-md mx-auto">
                      {hasFilters
                        ? 'Try selecting a different Calendar Year or Month, or reset the filter to view all live register claims.'
                        : 'Live claim analytics will appear automatically once an authorized administrator or user uploads the Medical Claim Register Excel file.'}
                    </p>
                    {hasFilters && (
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedYear('all');
                          setSelectedMonth('all');
                        }}
                        className="mt-2 inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#0B4D9B] hover:bg-[#083B78] text-white text-xs font-semibold cursor-pointer"
                      >
                        Show All Register Records
                      </button>
                    )}
                  </div>

                  <PendingUnitWriterSummaryPanel
                    count={writerPending.count}
                    totalAmount={writerPending.totalAmount}
                  />
                </div>
              ) : (
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                  {/* Left: 3D Pie Chart, Clean 4-Category Legend & Interactive Detail Readout */}
                  <div className="lg:col-span-6 flex flex-col items-center">
                    <Pie3DChart
                      breakdown={orderedBreakdown}
                      totalClaims={summary.totalClaims}
                      metricMode={metricMode}
                      activeKey={activeKey}
                      onSelectKey={setActiveKey}
                    />

                    {/* Clean Public Legend: Strictly Four Category Names Only */}
                    <div
                      aria-label="Claim Status Legend"
                      className="w-full max-w-[460px] mt-1 grid grid-cols-2 gap-2"
                    >
                      {STATUS_ORDER.map((key) => {
                        const vis = STATUS_VISUALS[key];
                        const isSelected = activeKey === key;
                        return (
                          <button
                            key={key}
                            type="button"
                            onMouseEnter={() => setActiveKey(key)}
                            onMouseLeave={() => setActiveKey(null)}
                            onClick={() => setActiveKey((prev) => (prev === key ? null : key))}
                            aria-pressed={isSelected}
                            className={`min-h-[38px] px-3 py-1.5 rounded-lg border text-left text-xs font-semibold transition-colors cursor-pointer flex items-center gap-2 ${
                              isSelected
                                ? 'bg-blue-50 border-blue-300 text-[#0A254F] shadow-2xs'
                                : 'bg-white border-slate-200 text-slate-800 hover:bg-slate-50'
                            }`}
                          >
                            <span
                              className={`w-3 h-3 rounded-xs shrink-0 ${vis.swatchClass}`}
                              aria-hidden="true"
                            />
                            <span className="truncate">{vis.label}</span>
                          </button>
                        );
                      })}
                    </div>

                    {/* Aggregate Hover/Tap Readout Box */}
                    <div className="w-full max-w-[460px] mt-2.5 min-h-[52px] rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 shadow-2xs flex items-center justify-between gap-3 flex-wrap text-xs">
                      {activeItem ? (
                        <>
                          <div className="flex items-center gap-2 font-bold text-slate-900">
                            <span
                              className={`w-3 h-3 rounded-xs shrink-0 ${
                                STATUS_VISUALS[activeItem.key].swatchClass
                              }`}
                            />
                            <span>{STATUS_VISUALS[activeItem.key].label}</span>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-slate-700 tabular-nums">
                            <span>
                              Claims:{' '}
                              <strong className="text-slate-900">
                                {activeItem.count.toLocaleString('en-IN')} (
                                {activeItem.claimSharePct.toFixed(1)}%)
                              </strong>
                            </span>
                            <span>
                              Claimed:{' '}
                              <strong className="text-slate-900">
                                {formatInrFull(activeItem.amountClaimed)}
                              </strong>
                            </span>
                            {activeItem.amountPassed > 0 && (
                              <span>
                                Passed:{' '}
                                <strong className="text-emerald-700">
                                  {formatInrFull(activeItem.amountPassed)}
                                </strong>
                              </span>
                            )}
                            {activeItem.amountPending > 0 && (
                              <span>
                                Pending:{' '}
                                <strong className="text-orange-700">
                                  {formatInrFull(activeItem.amountPending)}
                                </strong>
                              </span>
                            )}
                          </div>
                        </>
                      ) : (
                        <div className="w-full flex items-center justify-between gap-2 text-slate-500 flex-wrap">
                          <span>Hover or tap any chart slice or status row to inspect totals</span>
                          <span className="font-semibold text-[#0B4D9B]">
                            Mode: {metricMode === 'claims' ? 'No. of Claims' : 'Amount (₹)'}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Right: Summary Table & Register Metadata */}
                  <div className="lg:col-span-6 space-y-3 min-w-0">
                    <div className="rounded-xl border border-slate-200 bg-white overflow-hidden shadow-xs">
                      <div className="overflow-x-auto">
                        <table className="w-full text-xs sm:text-sm text-left border-collapse">
                          <thead>
                            <tr className="bg-[#EEF4FC] border-b border-slate-200 text-[#0A254F] font-bold">
                              <th scope="col" className="px-3.5 py-3">
                                Claim Status
                              </th>
                              <th scope="col" className="px-3 py-3 text-right whitespace-nowrap">
                                No. of Claims
                              </th>
                              <th scope="col" className="px-3 py-3 text-right whitespace-nowrap">
                                Amount (₹)
                              </th>
                              <th scope="col" className="px-3.5 py-3 text-right whitespace-nowrap">
                                Share (%)
                              </th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {orderedBreakdown.map((row) => {
                              const vis = STATUS_VISUALS[row.key];
                              const isHighlighted = activeKey === row.key;
                              const share =
                                metricMode === 'amount' ? row.amountSharePct : row.claimSharePct;
                              const isManagementRow = row.key === 'management_pending';
                              return (
                                <React.Fragment key={row.key}>
                                  <tr
                                    onMouseEnter={() => setActiveKey(row.key)}
                                    onMouseLeave={() => setActiveKey(null)}
                                    onClick={() =>
                                      setActiveKey((prev) => (prev === row.key ? null : row.key))
                                    }
                                    className={`cursor-pointer transition-colors ${
                                      isHighlighted ? 'bg-blue-50/90' : 'hover:bg-slate-50'
                                    }`}
                                  >
                                    <td className="px-3.5 py-3 font-semibold text-slate-900">
                                      <div className="flex items-center justify-between gap-2">
                                        <div className="flex items-center gap-2.5 min-w-0">
                                          <span
                                            className={`w-3.5 h-3.5 rounded-xs shrink-0 shadow-2xs ${vis.swatchClass}`}
                                            aria-hidden="true"
                                          />
                                          <span className="truncate">{vis.label}</span>
                                        </div>
                                        {isManagementRow && (
                                          <button
                                            type="button"
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              setManagementExpanded((prev) => !prev);
                                            }}
                                            aria-expanded={managementExpanded}
                                            aria-label={
                                              managementExpanded
                                                ? 'Collapse IPD Claims and OPD Claims breakdown'
                                                : 'Expand IPD Claims and OPD Claims breakdown'
                                            }
                                            className="p-1 rounded-md text-slate-500 hover:text-slate-900 hover:bg-slate-200/70 transition-colors shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-blue-600"
                                          >
                                            {managementExpanded ? (
                                              <ChevronUp className="w-4 h-4" />
                                            ) : (
                                              <ChevronDown className="w-4 h-4" />
                                            )}
                                          </button>
                                        )}
                                      </div>
                                    </td>
                                    <td className="px-3 py-3 text-right font-bold text-slate-900 tabular-nums whitespace-nowrap">
                                      {row.count.toLocaleString('en-IN')}
                                    </td>
                                    <td className="px-3 py-3 text-right font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                                      {formatInrFull(row.amountClaimed)}
                                    </td>
                                    <td className="px-3.5 py-3 text-right font-bold text-slate-800 tabular-nums whitespace-nowrap">
                                      {share.toFixed(1)}%
                                    </td>
                                  </tr>

                                  {isManagementRow && managementExpanded && (
                                    <>
                                      {/* Child Row 1: IPD Claims — Purple with hospital bed icon */}
                                      <tr className="bg-purple-50/45 hover:bg-purple-50/80 transition-colors">
                                        <td className="pl-8 sm:pl-10 pr-3 py-2 text-xs font-semibold text-purple-950">
                                          <div className="flex items-center gap-2">
                                            <span
                                              className="w-5 h-5 rounded-md bg-purple-100 border border-purple-200 text-purple-700 flex items-center justify-center shrink-0"
                                              aria-hidden="true"
                                            >
                                              <BedDouble className="w-3.5 h-3.5" />
                                            </span>
                                            <span>IPD Claims</span>
                                          </div>
                                        </td>
                                        <td className="px-3 py-2 text-right text-xs font-bold text-purple-900 tabular-nums whitespace-nowrap">
                                          {managementSubBreakdown.ipd.count.toLocaleString('en-IN')}
                                        </td>
                                        <td className="px-3 py-2 text-right text-xs font-semibold text-purple-900 tabular-nums whitespace-nowrap">
                                          {formatInrFull(managementSubBreakdown.ipd.amountPending)}
                                        </td>
                                        <td className="px-3.5 py-2 text-right text-xs font-bold text-purple-800 tabular-nums whitespace-nowrap">
                                          {(metricMode === 'amount'
                                            ? managementSubBreakdown.ipd.amountSharePct
                                            : managementSubBreakdown.ipd.claimSharePct
                                          ).toFixed(1)}
                                          %
                                        </td>
                                      </tr>

                                      {/* Child Row 2: OPD Claims — Blue with stethoscope icon */}
                                      <tr className="bg-blue-50/45 hover:bg-blue-50/80 transition-colors">
                                        <td className="pl-8 sm:pl-10 pr-3 py-2 text-xs font-semibold text-[#0A254F]">
                                          <div className="flex items-center gap-2">
                                            <span
                                              className="w-5 h-5 rounded-md bg-blue-100 border border-blue-200 text-[#0B4D9B] flex items-center justify-center shrink-0"
                                              aria-hidden="true"
                                            >
                                              <Stethoscope className="w-3.5 h-3.5" />
                                            </span>
                                            <span>OPD Claims</span>
                                          </div>
                                        </td>
                                        <td className="px-3 py-2 text-right text-xs font-bold text-[#0A254F] tabular-nums whitespace-nowrap">
                                          {managementSubBreakdown.opd.count.toLocaleString('en-IN')}
                                        </td>
                                        <td className="px-3 py-2 text-right text-xs font-semibold text-[#0A254F] tabular-nums whitespace-nowrap">
                                          {formatInrFull(managementSubBreakdown.opd.amountPending)}
                                        </td>
                                        <td className="px-3.5 py-2 text-right text-xs font-bold text-[#0B4D9B] tabular-nums whitespace-nowrap">
                                          {(metricMode === 'amount'
                                            ? managementSubBreakdown.opd.amountSharePct
                                            : managementSubBreakdown.opd.claimSharePct
                                          ).toFixed(1)}
                                          %
                                        </td>
                                      </tr>
                                    </>
                                  )}
                                </React.Fragment>
                              );
                            })}
                          </tbody>
                          <tfoot>
                            <tr className="bg-[#EEF4FC] border-t-2 border-blue-200 font-extrabold text-[#0A254F]">
                              <td className="px-3.5 py-3">Grand Total</td>
                              <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">
                                {summary.totalClaims.toLocaleString('en-IN')}
                              </td>
                              <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">
                                {formatInrFull(grandTotalClaimedAmount)}
                              </td>
                              <td className="px-3.5 py-3 text-right tabular-nums whitespace-nowrap">
                                {grandTotalShareText}
                              </td>
                            </tr>
                          </tfoot>
                        </table>
                      </div>
                    </div>

                    {/* Coy Writer Claims – Not Yet Received in Unit (Immediately below Grand Total) */}
                    <PendingUnitWriterSummaryPanel
                      count={writerPending.count}
                      totalAmount={writerPending.totalAmount}
                    />

                    {/* Footer Source & Last Updated Metadata */}
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-1 text-xs text-slate-700">
                      <div className="flex items-center gap-2">
                        <FileSpreadsheet className="w-4 h-4 text-emerald-700 shrink-0" />
                        <span>
                          <strong>Source :</strong>{' '}
                          {analytics?.source || 'Medical Register (Excel Upload)'}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 tabular-nums">
                        <Calendar className="w-4 h-4 text-[#0B4D9B] shrink-0" />
                        <span>
                          <strong>Last Updated :</strong>{' '}
                          {formatLastUpdatedIst(analytics?.lastUpdated || null)}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
