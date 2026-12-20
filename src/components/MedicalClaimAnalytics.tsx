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
  TableProperties,
} from 'lucide-react';
import type {
  ClaimAnalyticsBreakdownItem as RegisteredClaimBreakdownItem,
  ClaimAnalyticsStatusKey as RegisteredClaimStatusKey,
  ManagementPendingSubBreakdownItem,
  ManagementPendingSubType,
  PublicClaimAnalyticsResponse,
} from '../types/cghs';
import { extractSafeApiError, safeParseJsonResponse } from '../utils/safeJson';
import { addRupeesExact, paiseToRupees, toPaise } from '../utils/currency';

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

export interface MedicalClaimAnalyticsProps {
  onStatusSync?: (status: {
    lastUpdated: string | null;
    serviceAvailable: boolean;
  }) => void;
}

type MetricMode = 'claims' | 'amount';
type ClaimAnalyticsStatusKey = RegisteredClaimStatusKey | 'import_rejected';
type ClaimAnalyticsBreakdownItem = Omit<RegisteredClaimBreakdownItem, 'key'> & {
  key: ClaimAnalyticsStatusKey;
};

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
  'import_rejected',
];

const STATUS_VISUALS: Record<
  ClaimAnalyticsStatusKey,
  {
    label: string;
    colorHex: string;
    hoverHex: string;
    swatchClass: string;
  }
> = {
  unit_pending: {
    label: 'Unit Level Pending',
    colorHex: '#F97316',
    hoverHex: '#EA580C',
    swatchClass: 'bg-orange-500',
  },
  management_pending: {
    label: 'Pending with Management',
    colorHex: '#0759C7',
    hoverHex: '#0546A0',
    swatchClass: 'bg-[#0759C7]',
  },
  passed: {
    label: 'Passed',
    colorHex: '#16A34A',
    hoverHex: '#15803D',
    swatchClass: 'bg-[#16A34A]',
  },
  returned: {
    label: 'Returned / Objection',
    colorHex: '#DC2626',
    hoverHex: '#B91C1C',
    swatchClass: 'bg-red-600',
  },
  import_rejected: {
    label: 'Rejected / Needs Correction',
    colorHex: '#64748B',
    hoverHex: '#475569',
    swatchClass: 'bg-slate-500',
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
      hour12: true,
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleString('en-IN');
  }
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

const PIE_3D_SHADES: Record<
  ClaimAnalyticsStatusKey,
  {
    topLight: string;
    topBase: string;
    topDeep: string;
    wallLight: string;
    wallDark: string;
    edgeStroke: string;
  }
> = {
  unit_pending: {
    topLight: '#FDBA74',
    topBase: '#F97316',
    topDeep: '#EA580C',
    wallLight: '#C2410C',
    wallDark: '#7C2D12',
    edgeStroke: '#FFF7ED',
  },
  management_pending: {
    topLight: '#60A5FA',
    topBase: '#0759C7',
    topDeep: '#1D4ED8',
    wallLight: '#1E40AF',
    wallDark: '#172554',
    edgeStroke: '#EFF6FF',
  },
  passed: {
    topLight: '#4ADE80',
    topBase: '#16A34A',
    topDeep: '#15803D',
    wallLight: '#166534',
    wallDark: '#14532D',
    edgeStroke: '#F0FDF4',
  },
  returned: {
    topLight: '#F87171',
    topBase: '#DC2626',
    topDeep: '#B91C1C',
    wallLight: '#991B1B',
    wallDark: '#7F1D1D',
    edgeStroke: '#FEF2F2',
  },
  import_rejected: {
    topLight: '#CBD5E1',
    topBase: '#64748B',
    topDeep: '#475569',
    wallLight: '#334155',
    wallDark: '#1E293B',
    edgeStroke: '#F1F5F9',
  },
};

function pieSectorPath(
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

  return [
    `M ${cx.toFixed(2)} ${cy.toFixed(2)}`,
    `L ${x1.toFixed(2)} ${y1.toFixed(2)}`,
    `A ${rx} ${ry} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`,
    'Z',
  ].join(' ');
}

function getFrontFacingIntervals(startAngle: number, endAngle: number): Array<[number, number]> {
  const intervals: Array<[number, number]> = [];
  for (let k = -1; k <= 2; k += 1) {
    const w0 = 2 * Math.PI * k;
    const w1 = w0 + Math.PI;
    const s = Math.max(startAngle, w0);
    const e = Math.min(endAngle, w1);
    if (e - s > 0.002) {
      intervals.push([s, e]);
    }
  }
  return intervals;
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
  const x = cx + rx * Math.cos(angle);
  const y = cy + ry * Math.sin(angle);
  return [
    `M ${cx.toFixed(2)} ${cy.toFixed(2)}`,
    `L ${x.toFixed(2)} ${y.toFixed(2)}`,
    `L ${x.toFixed(2)} ${(y + depth).toFixed(2)}`,
    `L ${cx.toFixed(2)} ${(cy + depth).toFixed(2)}`,
    'Z',
  ].join(' ');
}

function Pie3DChart({
  breakdown,
  metricMode,
  activeKey,
  onSelectKey,
}: {
  breakdown: ClaimAnalyticsBreakdownItem[];
  metricMode: MetricMode;
  activeKey: ClaimAnalyticsStatusKey | null;
  onSelectKey: (key: ClaimAnalyticsStatusKey | null) => void;
}) {
  const [entered, setEntered] = useState(false);

  useEffect(() => {
    const id = window.requestAnimationFrame(() => setEntered(true));
    return () => window.cancelAnimationFrame(id);
  }, []);

  const cx = 230;
  const cy = 128;
  const rx = 142;
  const ry = 82; // ~30-degree visual tilt (sin(30°) ≈ 0.5–0.58 aspect ratio)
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

    let cursor = -Math.PI / 2;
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

  const calloutLayouts = useMemo(() => {
    const smallSlices = slices.filter((s) => !s.isFullCircle && s.sweep < 0.44);
    if (smallSlices.length === 0) return new Map<ClaimAnalyticsStatusKey, {
      elbowX: number;
      elbowY: number;
      endX: number;
      textX: number;
      side: 'left' | 'right';
    }>();

    const leftItems: Array<{ key: ClaimAnalyticsStatusKey; rawY: number; mid: number }> = [];
    const rightItems: Array<{ key: ClaimAnalyticsStatusKey; rawY: number; mid: number }> = [];

    for (const s of smallSlices) {
      const cosM = Math.cos(s.midAngle);
      const rawY = cy + (ry + 22) * Math.sin(s.midAngle);
      if (cosM < 0) {
        leftItems.push({ key: s.item.key, rawY, mid: s.midAngle });
      } else {
        rightItems.push({ key: s.item.key, rawY, mid: s.midAngle });
      }
    }

    const resolveColumn = (
      items: Array<{ key: ClaimAnalyticsStatusKey; rawY: number; mid: number }>,
      side: 'left' | 'right'
    ) => {
      items.sort((a, b) => a.rawY - b.rawY);
      const minSpacing = 28;
      const minY = 26;
      const maxY = 248;
      for (let i = 0; i < items.length; i += 1) {
        items[i].rawY = Math.max(minY, Math.min(maxY, items[i].rawY));
        if (i > 0 && items[i].rawY - items[i - 1].rawY < minSpacing) {
          items[i].rawY = Math.min(maxY, items[i - 1].rawY + minSpacing);
        }
      }
      for (let i = items.length - 2; i >= 0; i -= 1) {
        if (items[i + 1].rawY - items[i].rawY < minSpacing) {
          items[i].rawY = Math.max(minY, items[i + 1].rawY - minSpacing);
        }
      }

      return items.map((entry) => {
        const elbowX =
          side === 'right'
            ? Math.max(cx + rx + 12, cx + (rx + 18) * Math.cos(entry.mid))
            : Math.min(cx - rx - 12, cx + (rx + 18) * Math.cos(entry.mid));
        const endX = side === 'right' ? 396 : 64;
        const textX = side === 'right' ? 401 : 59;
        return {
          key: entry.key,
          elbowX,
          elbowY: entry.rawY,
          endX,
          textX,
          side,
        };
      });
    };

    const resolved = new Map<
      ClaimAnalyticsStatusKey,
      {
        elbowX: number;
        elbowY: number;
        endX: number;
        textX: number;
        side: 'left' | 'right';
      }
    >();
    for (const r of [...resolveColumn(leftItems, 'left'), ...resolveColumn(rightItems, 'right')]) {
      resolved.set(r.key, r);
    }
    return resolved;
  }, [slices]);

  if (slices.length === 0) return null;

  const inactiveSlices = slices.filter((s) => s.item.key !== activeKey);
  const activeSlice = activeKey ? slices.find((s) => s.item.key === activeKey) || null : null;

  const getSliceOffset = (s: ComputedPieSlice) => {
    const isActive = activeKey === s.item.key;
    if (!isActive || s.isFullCircle) {
      return { dx: 0, dy: isActive ? -5 : 0 };
    }
    return {
      dx: 10 * Math.cos(s.midAngle),
      dy: 6 * Math.sin(s.midAngle) - 5,
    };
  };

  return (
    <div
      className={`relative w-full max-w-[400px] mx-auto select-none transition-all duration-500 ease-out shrink-0 ${
        entered ? 'opacity-100 scale-100' : 'opacity-0 scale-95'
      }`}
    >
      <svg
        viewBox="0 0 460 286"
        className="w-full h-auto overflow-visible"
        role="img"
        aria-label="Medical Claim Status Distribution 3D Pie Chart"
      >
        <defs>
          {/* Soft ground drop shadow beneath extruded 3D cylinder */}
          <radialGradient id="pieFloorShadow" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#082653" stopOpacity="0.34" />
            <stop offset="58%" stopColor="#082653" stopOpacity="0.16" />
            <stop offset="85%" stopColor="#082653" stopOpacity="0.05" />
            <stop offset="100%" stopColor="#082653" stopOpacity="0" />
          </radialGradient>

          {/* Glossy top-left specular highlight overlay */}
          <radialGradient id="pieTopSpecular" cx="34%" cy="28%" r="68%">
            <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.30" />
            <stop offset="45%" stopColor="#FFFFFF" stopOpacity="0.10" />
            <stop offset="80%" stopColor="#082653" stopOpacity="0.04" />
            <stop offset="100%" stopColor="#082653" stopOpacity="0.14" />
          </radialGradient>

          {/* Clip path to keep specular highlight cleanly over pie */}
          <clipPath id="pieBaseTopClip">
            <ellipse cx={cx} cy={cy} rx={rx} ry={ry} />
          </clipPath>

          {STATUS_ORDER.map((key) => {
            const shade = PIE_3D_SHADES[key];
            return (
              <React.Fragment key={key}>
                <linearGradient id={`pieTopGrad-${key}`} x1="15%" y1="5%" x2="85%" y2="95%">
                  <stop offset="0%" stopColor={shade.topLight} />
                  <stop offset="48%" stopColor={shade.topBase} />
                  <stop offset="100%" stopColor={shade.topDeep} />
                </linearGradient>
                <linearGradient id={`pieWallGrad-${key}`} x1="0%" y1="0%" x2="0%" y2="100%">
                  <stop offset="0%" stopColor={shade.wallLight} />
                  <stop offset="100%" stopColor={shade.wallDark} />
                </linearGradient>
              </React.Fragment>
            );
          })}
        </defs>

        {/* Ground Shadow Ellipse */}
        <ellipse
          cx={cx}
          cy={cy + depth + 10}
          rx={rx + 22}
          ry={ry * 0.56}
          fill="url(#pieFloorShadow)"
          className="pointer-events-none"
        />

        {/* PASS 1: Extruded 3D Front Sidewalls for Inactive Slices */}
        {inactiveSlices.map((s) => {
          const isDimmed = activeKey !== null;
          const intervals = s.isFullCircle
            ? ([[0, Math.PI]] as Array<[number, number]>)
            : getFrontFacingIntervals(s.startAngle, s.endAngle);
          if (intervals.length === 0) return null;

          return (
            <g
              key={`wall-${s.item.key}`}
              className="pointer-events-none transition-opacity duration-200"
              style={{ opacity: isDimmed ? 0.52 : 1 }}
            >
              {intervals.map(([a0, a1], idx) => (
                <path
                  key={idx}
                  d={outerWallArcPath(cx, cy, rx, ry, depth, a0, a1)}
                  fill={`url(#pieWallGrad-${s.item.key})`}
                  stroke={PIE_3D_SHADES[s.item.key].wallDark}
                  strokeWidth="0.6"
                />
              ))}
            </g>
          );
        })}

        {/* PASS 2: Top Faces for Inactive Slices */}
        {inactiveSlices.map((s) => {
          const vis = STATUS_VISUALS[s.item.key];
          const isDimmed = activeKey !== null;

          return (
            <g
              key={`top-${s.item.key}`}
              className="cursor-pointer focus:outline-none transition-opacity duration-200"
              style={{ opacity: isDimmed ? 0.52 : 1 }}
              tabIndex={0}
              role="button"
              aria-label={`${vis.label}: ${s.item.count} claims (${s.sharePct.toFixed(1)}%)`}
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
                  fill={`url(#pieTopGrad-${s.item.key})`}
                  stroke="#FFFFFF"
                  strokeWidth="1.8"
                />
              ) : (
                <path
                  d={pieSectorPath(cx, cy, rx, ry, s.startAngle, s.endAngle)}
                  fill={`url(#pieTopGrad-${s.item.key})`}
                  stroke="#FFFFFF"
                  strokeWidth="1.8"
                  strokeLinejoin="round"
                />
              )}
            </g>
          );
        })}

        {/* Glossy specular sheen across base pie surface */}
        <ellipse
          cx={cx}
          cy={cy}
          rx={rx}
          ry={ry}
          fill="url(#pieTopSpecular)"
          clipPath="url(#pieBaseTopClip)"
          className="pointer-events-none"
        />

        {/* PASS 3: Popped Active Slice (Radial Cut Walls + Extruded Front Wall + Lifted Glossy Top) */}
        {activeSlice && (() => {
          const s = activeSlice;
          const vis = STATUS_VISUALS[s.item.key];
          const { dx, dy } = getSliceOffset(s);
          const acx = cx + dx;
          const acy = cy + dy;
          const intervals = s.isFullCircle
            ? ([[0, Math.PI]] as Array<[number, number]>)
            : getFrontFacingIntervals(s.startAngle, s.endAngle);

          return (
            <g
              key={`active-${s.item.key}`}
              className="cursor-pointer focus:outline-none"
              tabIndex={0}
              role="button"
              aria-pressed="true"
              aria-label={`${vis.label}: ${s.item.count} claims (${s.sharePct.toFixed(1)}%)`}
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
                    d={radialCutWallPath(acx, acy, rx, ry, depth, s.startAngle)}
                    fill={PIE_3D_SHADES[s.item.key].wallDark}
                    opacity="0.92"
                  />
                  <path
                    d={radialCutWallPath(acx, acy, rx, ry, depth, s.endAngle)}
                    fill={PIE_3D_SHADES[s.item.key].wallLight}
                    opacity="0.95"
                  />
                </>
              )}

              {intervals.map(([a0, a1], idx) => (
                <path
                  key={idx}
                  d={outerWallArcPath(acx, acy, rx, ry, depth, a0, a1)}
                  fill={`url(#pieWallGrad-${s.item.key})`}
                  stroke={PIE_3D_SHADES[s.item.key].wallDark}
                  strokeWidth="0.7"
                />
              ))}

              {s.isFullCircle ? (
                <>
                  <ellipse
                    cx={acx}
                    cy={acy}
                    rx={rx}
                    ry={ry}
                    fill={`url(#pieTopGrad-${s.item.key})`}
                    stroke="#FFFFFF"
                    strokeWidth="2.2"
                  />
                  <ellipse
                    cx={acx}
                    cy={acy}
                    rx={rx}
                    ry={ry}
                    fill="url(#pieTopSpecular)"
                    className="pointer-events-none"
                  />
                </>
              ) : (
                <>
                  <path
                    d={pieSectorPath(acx, acy, rx, ry, s.startAngle, s.endAngle)}
                    fill={`url(#pieTopGrad-${s.item.key})`}
                    stroke="#FFFFFF"
                    strokeWidth="2.2"
                    strokeLinejoin="round"
                  />
                  <path
                    d={pieSectorPath(acx, acy, rx, ry, s.startAngle, s.endAngle)}
                    fill="url(#pieTopSpecular)"
                    className="pointer-events-none"
                  />
                </>
              )}
            </g>
          );
        })()}

        {/* PASS 4: Inside Slice Counts / Amounts + Percentages & External Leader Connectors */}
        {slices.map((s) => {
          const vis = STATUS_VISUALS[s.item.key];
          const isActive = activeKey === s.item.key;
          const isDimmed = activeKey !== null && !isActive;
          const { dx, dy } = getSliceOffset(s);
          const scx = cx + dx;
          const scy = cy + dy;

          if (s.isFullCircle || s.sweep >= 0.44) {
            const labelDist = s.isFullCircle ? 0 : 0.62;
            const lx = scx + rx * labelDist * Math.cos(s.midAngle);
            const ly = scy + ry * labelDist * Math.sin(s.midAngle);
            const primaryText =
              metricMode === 'amount'
                ? formatInrCompact(s.item.amountClaimed)
                : s.item.count.toLocaleString('en-IN');

            return (
              <g
                key={`label-${s.item.key}`}
                className="pointer-events-none transition-opacity duration-200"
                style={{ opacity: isDimmed ? 0.45 : 1 }}
              >
                <text
                  x={lx}
                  y={ly - 2}
                  textAnchor="middle"
                  fill="#FFFFFF"
                  fontSize={s.sweep >= 1.1 ? '14' : '12'}
                  fontWeight="800"
                  fontFamily="Plus Jakarta Sans, Segoe UI, sans-serif"
                  style={{
                    fontVariantNumeric: 'tabular-nums',
                    filter: 'drop-shadow(0 1px 2px rgba(8,38,83,0.65))',
                  }}
                >
                  {primaryText}
                </text>
                <text
                  x={lx}
                  y={ly + 13}
                  textAnchor="middle"
                  fill="#F8FAFC"
                  fontSize={s.sweep >= 1.1 ? '11.5' : '10.5'}
                  fontWeight="700"
                  fontFamily="Public Sans, Segoe UI, sans-serif"
                  style={{
                    fontVariantNumeric: 'tabular-nums',
                    filter: 'drop-shadow(0 1px 2px rgba(8,38,83,0.65))',
                  }}
                >
                  {`${s.sharePct.toFixed(1)}%`}
                </text>
              </g>
            );
          }

          const layout = calloutLayouts.get(s.item.key);
          if (!layout) return null;

          const edgeX = scx + rx * 0.94 * Math.cos(s.midAngle);
          const edgeY = scy + ry * 0.94 * Math.sin(s.midAngle);
          const primaryText =
            metricMode === 'amount'
              ? formatInrCompact(s.item.amountClaimed)
              : `${s.item.count}`;

          return (
            <g
              key={`callout-${s.item.key}`}
              className="pointer-events-none transition-opacity duration-200"
              style={{ opacity: isDimmed ? 0.45 : 1 }}
            >
              <circle
                cx={edgeX}
                cy={edgeY}
                r="3.2"
                fill={vis.colorHex}
                stroke="#FFFFFF"
                strokeWidth="1.2"
              />
              <polyline
                points={`${edgeX.toFixed(1)},${edgeY.toFixed(1)} ${layout.elbowX.toFixed(
                  1
                )},${layout.elbowY.toFixed(1)} ${layout.endX.toFixed(1)},${layout.elbowY.toFixed(
                  1
                )}`}
                fill="none"
                stroke={vis.colorHex}
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <text
                x={layout.textX}
                y={layout.elbowY - 2}
                textAnchor={layout.side === 'right' ? 'start' : 'end'}
                fill="#082653"
                fontSize="11"
                fontWeight="800"
                fontFamily="Plus Jakarta Sans, Segoe UI, sans-serif"
                style={{ fontVariantNumeric: 'tabular-nums' }}
              >
                {primaryText}
              </text>
              <text
                x={layout.textX}
                y={layout.elbowY + 10}
                textAnchor={layout.side === 'right' ? 'start' : 'end'}
                fill={vis.colorHex}
                fontSize="10"
                fontWeight="700"
                fontFamily="Public Sans, Segoe UI, sans-serif"
                style={{ fontVariantNumeric: 'tabular-nums' }}
              >
                {`${s.sharePct.toFixed(1)}%`}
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
      className="rounded-xl border border-amber-300/90 bg-gradient-to-br from-amber-50/85 to-orange-50/60 overflow-hidden"
    >
      <div className="bg-gradient-to-r from-[#D97706] to-[#F59E0B] px-3.5 py-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <FileClock className="w-4 h-4 text-white shrink-0" />
          <h4 className="font-display text-xs sm:text-[13px] font-bold text-white tracking-tight truncate">
            Coy Writer Claims – Not Yet Received in Unit
          </h4>
        </div>
      </div>
      <div className="p-3 grid grid-cols-2 gap-2.5">
        <div className="rounded-lg border border-amber-200/90 bg-white px-3 py-2 flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-amber-100 text-amber-700 border border-amber-200 flex items-center justify-center shrink-0">
            <FileText className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="text-[11px] font-semibold text-slate-600 leading-tight">
              No. of Claims
            </div>
            <div className="mt-0.5 font-display text-base sm:text-lg font-extrabold text-[#082653] tabular-nums">
              {count.toLocaleString('en-IN')}
            </div>
          </div>
        </div>

        <div className="rounded-lg border border-orange-200/90 bg-white px-3 py-2 flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-orange-100 text-orange-700 border border-orange-200 flex items-center justify-center shrink-0">
            <IndianRupee className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="text-[11px] font-semibold text-slate-600 leading-tight">
              Total Amount (₹)
            </div>
            <div className="mt-0.5 font-display text-sm sm:text-base font-extrabold text-orange-700 tabular-nums truncate">
              {formatInrFull(totalAmount)}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function MedicalClaimAnalytics({ onStatusSync }: MedicalClaimAnalyticsProps = {}) {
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
          onStatusSync?.({
            lastUpdated: analytics?.lastUpdated || null,
            serviceAvailable: false,
          });
          return;
        }

        setAnalytics(parsedData);
        onStatusSync?.({
          lastUpdated: parsedData.lastUpdated || null,
          serviceAvailable: true,
        });
      } catch {
        setErrorMsg('Unable to reach the medical claim analytics service.');
        onStatusSync?.({
          lastUpdated: analytics?.lastUpdated || null,
          serviceAvailable: false,
        });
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

  const rejectedCount = Math.max(0, Number(analytics?.rejectedImportSummary?.count) || 0);
  const rejectedReportedAmount = Math.max(0, Number(analytics?.rejectedImportSummary?.reportedClaimedAmount) || 0);
  const rejectedKnownAmountCount = Math.max(0, Number(analytics?.rejectedImportSummary?.amountKnownCount) || 0);
  const totalRegisterEntries = summary.totalClaims + rejectedCount;

  // Public count includes known unimported rejected entries, while the financial
  // summary and all valid-claim status/amount figures stay unchanged.
  const orderedBreakdown = useMemo(() => {
    const source = analytics?.breakdown || [];
    if (totalRegisterEntries === 0 && source.length === 0) return [];
    const byKey = new Map<ClaimAnalyticsStatusKey, ClaimAnalyticsBreakdownItem>();
    for (const row of source) {
      if (row && STATUS_ORDER.includes(row.key)) {
        byKey.set(row.key, {
          ...row,
          status: STATUS_VISUALS[row.key].label,
          claimSharePct: totalRegisterEntries > 0 ? Number((row.count * 100 / totalRegisterEntries).toFixed(1)) : 0,
        });
      }
    }
    if (rejectedCount > 0) {
      byKey.set('import_rejected', {
        key: 'import_rejected', status: STATUS_VISUALS.import_rejected.label,
        count: rejectedCount, amountClaimed: 0, amountPassed: 0, amountPending: 0,
        claimSharePct: Number((rejectedCount * 100 / totalRegisterEntries).toFixed(1)),
        amountSharePct: 0,
      });
    }
    return STATUS_ORDER.filter(key => key !== 'import_rejected' || rejectedCount > 0).map((key) => {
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
  }, [analytics?.breakdown, totalRegisterEntries, rejectedCount]);

  const activeItem = useMemo(() => {
    if (!activeKey) return null;
    return orderedBreakdown.find((b) => b.key === activeKey) || null;
  }, [activeKey, orderedBreakdown]);

  const grandTotalClaimedAmount = useMemo(() => {
    if (typeof summary.grossClaimed === 'number' && (summary.grossClaimed > 0 || summary.totalClaims > 0)) {
      return summary.grossClaimed;
    }
    const returnedAmount =
      orderedBreakdown.find((row) => row.key === 'returned')?.amountClaimed || 0;
    const total = addRupeesExact(summary.totalClaimed, returnedAmount);
    if (total > 0 || summary.totalClaims > 0) return total;
    const totalPaise = orderedBreakdown.reduce((acc, row) => acc + toPaise(row.amountClaimed), 0);
    return paiseToRupees(totalPaise);
  }, [orderedBreakdown, summary.grossClaimed, summary.totalClaimed, summary.totalClaims]);

  const grandTotalShareText = (metricMode === 'amount' ? grandTotalClaimedAmount : totalRegisterEntries) > 0 ? '100%' : '0%';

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
    <section
      id="claim-analytics"
      aria-label="Medical Claim Analytics"
      className="w-full scroll-mt-4"
    >
      <div className="bg-white rounded-2xl border border-slate-200/90 shadow-sm overflow-hidden">
        {/* Top Navy Header & Live Controls */}
        <div className="bg-gradient-to-r from-[#082653] via-[#0B3C82] to-[#0759C7] text-white px-4 sm:px-6 py-3.5 border-b-[3px] border-[#FFD21F]">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            {/* Title */}
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-9 h-9 rounded-xl bg-white/15 border border-white/20 flex items-center justify-center shrink-0">
                <BarChart3 className="w-5 h-5 text-[#FFD21F]" />
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <h2 className="font-display text-lg sm:text-xl font-extrabold tracking-tight text-white">
                    Medical Claim Analytics
                  </h2>
                  <span className="text-xs font-medium text-blue-100">
                    (Live Medical Register)
                  </span>
                </div>
              </div>
            </div>

            {/* Dashboard Filters & Metric Toggle */}
            <div className="flex flex-wrap items-center gap-2">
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
                className="min-h-[36px] bg-white text-[#082653] text-xs font-bold px-3 py-1.5 rounded-lg border border-blue-200 focus:outline-none focus:ring-2 focus:ring-[#FFD21F] cursor-pointer"
              >
                <option value="all">Year: All Years</option>
                {yearOptions.map((yr) => (
                  <option key={yr} value={String(yr)}>
                    Year: {yr}
                  </option>
                ))}
              </select>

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
                className="min-h-[36px] bg-white text-[#082653] text-xs font-bold px-3 py-1.5 rounded-lg border border-blue-200 focus:outline-none focus:ring-2 focus:ring-[#FFD21F] cursor-pointer"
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
                className="bg-white/95 p-0.5 rounded-lg border border-blue-200 inline-flex items-center min-h-[36px]"
              >
                <button
                  type="button"
                  onClick={() => setMetricMode('claims')}
                  aria-pressed={metricMode === 'claims'}
                  className={`px-2.5 py-1 rounded-md text-xs font-bold transition-colors cursor-pointer whitespace-nowrap shrink-0 flex items-center gap-1.5 ${
                    metricMode === 'claims'
                      ? 'bg-[#082653] text-white shadow-2xs'
                      : 'text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  <span
                    className={`w-2 h-2 rounded-full ${
                      metricMode === 'claims' ? 'bg-[#FFD21F]' : 'bg-slate-300'
                    }`}
                  />
                  <span>No. of Claims</span>
                </button>
                <button
                  type="button"
                  onClick={() => setMetricMode('amount')}
                  aria-pressed={metricMode === 'amount'}
                  className={`px-2.5 py-1 rounded-md text-xs font-bold transition-colors cursor-pointer whitespace-nowrap shrink-0 flex items-center gap-1.5 ${
                    metricMode === 'amount'
                      ? 'bg-[#082653] text-white shadow-2xs'
                      : 'text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  <span
                    className={`w-2 h-2 rounded-full ${
                      metricMode === 'amount' ? 'bg-[#FFD21F]' : 'bg-slate-300'
                    }`}
                  />
                  <span>Amount (₹)</span>
                </button>
              </div>

              {/* Refresh */}
              <button
                type="button"
                onClick={() => void loadAnalytics({ silent: true })}
                disabled={refreshing}
                aria-label="Refresh medical claim analytics"
                title="Refresh analytics"
                className="min-h-[36px] bg-white/15 hover:bg-white/25 disabled:opacity-70 text-white px-3 py-1.5 rounded-lg border border-white/25 text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                <span className="hidden sm:inline">Refresh</span>
              </button>
            </div>
          </div>
        </div>

        {/* Body Content */}
        <div className="p-3.5 sm:p-6 bg-gradient-to-b from-white to-[#F6FAFF] space-y-5">
          {loading && !analytics ? (
            /* Loading Skeleton matching final 4-KPI + 3D Pie / Table geometry */
            <div className="space-y-5 animate-pulse" aria-busy="true" aria-label="Loading analytics">
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-3.5">
                {[0, 1, 2, 3].map((idx) => (
                  <div
                    key={idx}
                    className="h-[88px] rounded-xl bg-slate-100 border border-slate-200/80"
                  />
                ))}
              </div>
              <div className="grid grid-cols-1 lg:grid-cols-[44fr_56fr] gap-5">
                <div className="h-[340px] rounded-xl bg-slate-100 border border-slate-200/80" />
                <div className="h-[340px] rounded-xl bg-slate-100 border border-slate-200/80" />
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

              {/* FOUR FINANCIAL SUMMARY CARDS (Single row on desktop, 2x2 grid on mobile) */}
              <div
                aria-label="Key Financial Summary"
                className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-3.5"
              >
                {/* KPI 1: Total Medical Claims */}
                <div className="rounded-xl border border-blue-200/85 bg-gradient-to-br from-[#F0F6FC] to-white p-3 sm:p-4 flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3.5 min-w-0">
                  <div className="w-8 h-8 sm:w-10 sm:h-10 rounded-lg sm:rounded-xl bg-blue-100 text-[#0759C7] border border-blue-200 flex items-center justify-center shrink-0">
                    <FileText className="w-4 h-4 sm:w-5 sm:h-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-[11px] sm:text-xs font-semibold text-slate-600 leading-tight">
                      Total Medical Claims
                    </div>
                    <div className="mt-0.5 font-display text-lg sm:text-2xl font-extrabold text-[#082653] tabular-nums">
                      {totalRegisterEntries.toLocaleString('en-IN')}
                    </div>
                    {rejectedCount > 0 && (
                      <div className="mt-1 text-[10px] text-slate-600 leading-tight">
                        {summary.totalClaims.toLocaleString('en-IN')} imported + {rejectedCount.toLocaleString('en-IN')} rejected
                      </div>
                    )}
                    {analytics?.rejectedImportSummary?.complete === false && (
                      <div className="mt-1 text-[10px] text-amber-700">Some rejected entry counts could not be verified.</div>
                    )}
                  </div>
                </div>

                {/* KPI 2: Total Amount Claimed */}
                <div className="rounded-xl border border-amber-200/90 bg-gradient-to-br from-[#FFFBEB] to-white p-3 sm:p-4 flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3.5 min-w-0">
                  <div className="w-8 h-8 sm:w-10 sm:h-10 rounded-lg sm:rounded-xl bg-amber-100 text-amber-700 border border-amber-200 flex items-center justify-center shrink-0">
                    <Coins className="w-4 h-4 sm:w-5 sm:h-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-[11px] sm:text-xs font-semibold text-slate-600 leading-tight">
                      Total Amount Claimed
                    </div>
                    <div className="mt-0.5 font-display text-[14px] sm:text-lg xl:text-xl font-extrabold text-[#082653] tabular-nums break-words">
                      {formatInrFull(summary.totalClaimed)}
                    </div>
                  </div>
                </div>

                {/* KPI 3: Total Amount Passed */}
                <div className="rounded-xl border border-emerald-200/90 bg-gradient-to-br from-emerald-50/90 to-white p-3 sm:p-4 flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3.5 min-w-0">
                  <div className="w-8 h-8 sm:w-10 sm:h-10 rounded-lg sm:rounded-xl bg-emerald-100 text-[#16A34A] border border-emerald-200 flex items-center justify-center shrink-0">
                    <CheckCircle2 className="w-4 h-4 sm:w-5 sm:h-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-[11px] sm:text-xs font-semibold text-slate-600 leading-tight">
                      Total Amount Passed
                    </div>
                    <div className="mt-0.5 font-display text-[14px] sm:text-lg xl:text-xl font-extrabold text-[#16A34A] tabular-nums break-words">
                      {formatInrFull(summary.totalPassed)}
                    </div>
                  </div>
                </div>

                {/* KPI 4: Total Amount Pending */}
                <div className="rounded-xl border border-orange-200/90 bg-gradient-to-br from-orange-50/90 to-white p-3 sm:p-4 flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3.5 min-w-0">
                  <div className="w-8 h-8 sm:w-10 sm:h-10 rounded-lg sm:rounded-xl bg-orange-100 text-orange-600 border border-orange-200 flex items-center justify-center shrink-0">
                    <Hourglass className="w-4 h-4 sm:w-5 sm:h-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-[11px] sm:text-xs font-semibold text-slate-600 leading-tight">
                      Total Amount Pending
                    </div>
                    <div className="mt-0.5 font-display text-[14px] sm:text-lg xl:text-xl font-extrabold text-orange-600 tabular-nums break-words">
                      {formatInrFull(summary.totalPending)}
                    </div>
                  </div>
                </div>
              </div>

              {totalRegisterEntries === 0 ? (
                <div className="grid grid-cols-1 lg:grid-cols-[44fr_56fr] gap-5 items-stretch">
                  {/* Left: Empty State */}
                  <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50/75 px-6 py-10 text-center flex flex-col items-center justify-center space-y-2.5">
                    <div className="w-12 h-12 rounded-full bg-blue-50 border border-blue-200 text-[#0759C7] flex items-center justify-center mx-auto">
                      <FileSpreadsheet className="w-6 h-6" />
                    </div>
                    <h3 className="font-display text-base font-bold text-[#082653]">
                      {hasFilters
                        ? 'No Medical Claims Recorded for Selected Period'
                        : 'No Medical Register Records Uploaded Yet'}
                    </h3>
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
                        className="mt-2 inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#0759C7] hover:bg-[#0546A0] text-white text-xs font-semibold cursor-pointer"
                      >
                        Show All Register Records
                      </button>
                    )}
                  </div>

                  {/* Right: Empty Table + Coy Writer Claims */}
                  <div className="flex flex-col justify-between gap-4 min-w-0">
                    <div className="rounded-xl border border-slate-200/90 bg-white overflow-hidden">
                      <div className="px-4 py-2.5 bg-[#F8FBFF] border-b border-slate-200 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <TableProperties className="w-4 h-4 text-[#0759C7] shrink-0" />
                          <h3 className="font-display text-xs sm:text-sm font-extrabold text-[#082653]">
                            Claim Status Breakdown
                          </h3>
                        </div>
                        <span className="text-[11px] font-semibold text-slate-500">
                          0 Claims
                        </span>
                      </div>
                      <div className="px-4 py-6 text-center text-xs text-slate-500">
                        No claim records match the active filter criteria.
                      </div>
                    </div>

                    <PendingUnitWriterSummaryPanel
                      count={writerPending.count}
                      totalAmount={writerPending.totalAmount}
                    />
                  </div>
                </div>
              ) : (
                /* MAIN ANALYTICS SPLIT: Left 3D Pie Chart | Right 4-Column Claim Status Table + Coy Writer Summary */
                <div className="grid grid-cols-1 lg:grid-cols-[44fr_56fr] gap-5 items-stretch">
                  {/* LEFT SIDE: Solid Glossy 3D Pie Chart */}
                  <div className="rounded-xl border border-slate-200/90 bg-white p-4 sm:p-5 flex flex-col justify-between gap-3 min-w-0">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div>
                        <h3 className="font-display text-base sm:text-lg font-extrabold text-[#082653]">
                          Claim Status Overview
                        </h3>
                        <p className="text-xs text-slate-500">
                          {metricMode === 'claims'
                            ? 'Distribution by No. of Claims'
                            : 'Distribution by Amount (₹)'}
                        </p>
                      </div>
                      <span className="text-xs font-bold text-[#082653] tabular-nums">
                        Total: {totalRegisterEntries.toLocaleString('en-IN')} Claims
                      </span>
                    </div>

                    <div className="my-auto py-1 flex items-center justify-center">
                      <Pie3DChart
                        breakdown={orderedBreakdown}
                        metricMode={metricMode}
                        activeKey={activeKey}
                        onSelectKey={setActiveKey}
                      />
                    </div>

                    {/* Interactive Tooltip / Inspection Strip synchronized with 3D Pie & Table */}
                    <div className="min-h-[42px] rounded-lg border border-slate-200 bg-[#F8FBFF] px-3 py-2 flex items-center justify-between gap-2 flex-wrap text-xs">
                      {activeItem ? (
                        <>
                          <div className="flex items-center gap-2 font-bold text-[#082653]">
                            <span
                              className={`w-2.5 h-2.5 rounded-xs shrink-0 ${
                                STATUS_VISUALS[activeItem.key].swatchClass
                              }`}
                            />
                            <span>{STATUS_VISUALS[activeItem.key].label}</span>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-slate-700 tabular-nums">
                            <span>
                              <strong className="text-[#082653]">
                                {activeItem.count.toLocaleString('en-IN')}
                              </strong>{' '}
                              ({activeItem.claimSharePct.toFixed(1)}%)
                            </span>
                            <span>
                              <strong className="text-[#082653]">
                                {activeItem.key === 'import_rejected'
                                  ? (rejectedKnownAmountCount > 0 ? `${formatInrFull(rejectedReportedAmount)} (reported, not booked)` : 'Amount unverified')
                                  : formatInrFull(activeItem.amountClaimed)}
                              </strong>
                            </span>
                          </div>
                        </>
                      ) : (
                        <div className="w-full flex items-center justify-between gap-2 text-slate-500 flex-wrap">
                          <span>Hover or click any slice or row to inspect</span>
                          <span className="font-semibold text-[#082653] tabular-nums">
                            {formatInrCompact(grandTotalClaimedAmount)}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* RIGHT SIDE: Original Always-Visible 4-Column Claim Status Table + Coy Writer Summary */}
                  <div className="flex flex-col justify-between gap-4 min-w-0">
                    <div className="rounded-xl border border-slate-200/90 bg-white overflow-hidden flex-1 flex flex-col">
                      <div className="px-3.5 sm:px-4 py-2.5 bg-[#F8FBFF] border-b border-slate-200 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <TableProperties className="w-4 h-4 text-[#0759C7] shrink-0" />
                          <h3 className="font-display text-xs sm:text-sm font-extrabold text-[#082653] truncate">
                            Claim Status Breakdown
                          </h3>
                        </div>
                        <span className="text-[11px] font-semibold text-slate-500 whitespace-nowrap">
                          {metricMode === 'claims' ? 'Share by Claims' : 'Share by Amount'}
                        </span>
                      </div>

                      <div className="overflow-x-auto flex-1">
                        <table className="w-full text-[11px] sm:text-xs md:text-[13px] text-left border-collapse">
                          <thead>
                            <tr className="bg-[#F0F6FC]/75 border-b border-slate-200 text-[#082653] font-bold">
                              <th scope="col" className="px-2.5 sm:px-4 py-2.5">
                                Claim Status
                              </th>
                              <th
                                scope="col"
                                className="px-2 sm:px-3 py-2.5 text-right whitespace-nowrap"
                              >
                                No. of Claims
                              </th>
                              <th
                                scope="col"
                                className="px-2 sm:px-3 py-2.5 text-right whitespace-nowrap"
                              >
                                Amount (₹)
                              </th>
                              <th
                                scope="col"
                                className="px-2.5 sm:px-4 py-2.5 text-right whitespace-nowrap"
                              >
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
                                    <td className="px-2.5 sm:px-4 py-2.5 font-semibold text-slate-900">
                                      <div className="flex items-center justify-between gap-1.5">
                                        <div className="flex items-center gap-2 min-w-0">
                                          <span
                                            className={`w-3 h-3 rounded-xs shrink-0 ${vis.swatchClass}`}
                                            aria-hidden="true"
                                          />
                                          <span className="leading-snug">{vis.label}</span>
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
                                            title="Toggle IPD / OPD breakdown"
                                            className="p-1 rounded-md text-slate-500 hover:text-[#082653] hover:bg-blue-100/70 transition-colors shrink-0 cursor-pointer"
                                          >
                                            {managementExpanded ? (
                                              <ChevronUp className="w-3.5 h-3.5" />
                                            ) : (
                                              <ChevronDown className="w-3.5 h-3.5" />
                                            )}
                                          </button>
                                        )}
                                      </div>
                                    </td>
                                    <td className="px-2 sm:px-3 py-2.5 text-right font-bold text-[#082653] tabular-nums whitespace-nowrap">
                                      {row.count.toLocaleString('en-IN')}
                                    </td>
                                    <td className="px-2 sm:px-3 py-2.5 text-right font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                                      {row.key === 'import_rejected' ? (
                                        <div title="Reported Excel amount, excluded from financial KPIs and amount chart">
                                          {rejectedKnownAmountCount > 0 ? formatInrFull(rejectedReportedAmount) : '—'}
                                          <div className="text-[10px] text-slate-500">Not booked{rejectedKnownAmountCount < rejectedCount ? ' (partial)' : ''}</div>
                                        </div>
                                      ) : <div>{formatInrFull(row.amountClaimed)}</div>}
                                      {row.key === 'passed' &&
                                        toPaise(row.amountPassed) !== toPaise(row.amountClaimed) && (
                                          <div
                                            className="text-[10px] font-medium text-emerald-700"
                                            title="Actual amount passed after minor partial/rounding deductions (remaining balance included in Pending)"
                                          >
                                            Passed: {formatInrFull(row.amountPassed)}
                                          </div>
                                        )}
                                    </td>
                                    <td className="px-2.5 sm:px-4 py-2.5 text-right font-bold text-slate-800 tabular-nums whitespace-nowrap">
                                      {row.key === 'import_rejected' && metricMode === 'amount' ? '—' : `${share.toFixed(1)}%`}
                                    </td>
                                  </tr>

                                  {isManagementRow && managementExpanded && (
                                    <>
                                      <tr className="bg-purple-50/45 hover:bg-purple-50/80 transition-colors">
                                        <td className="pl-7 sm:pl-10 pr-2 sm:pr-3 py-2 text-[11px] sm:text-xs font-semibold text-purple-950">
                                          <div className="flex items-center gap-1.5 sm:gap-2">
                                            <span
                                              className="w-5 h-5 rounded-md bg-purple-100 border border-purple-200 text-[#7C3AED] flex items-center justify-center shrink-0"
                                              aria-hidden="true"
                                            >
                                              <BedDouble className="w-3.5 h-3.5" />
                                            </span>
                                            <span>IPD Claims</span>
                                          </div>
                                        </td>
                                        <td className="px-2 sm:px-3 py-2 text-right text-[11px] sm:text-xs font-bold text-purple-900 tabular-nums whitespace-nowrap">
                                          {managementSubBreakdown.ipd.count.toLocaleString('en-IN')}
                                        </td>
                                        <td className="px-2 sm:px-3 py-2 text-right text-[11px] sm:text-xs font-semibold text-purple-900 tabular-nums whitespace-nowrap">
                                          {formatInrFull(managementSubBreakdown.ipd.amountPending)}
                                        </td>
                                        <td className="px-2.5 sm:px-4 py-2 text-right text-[11px] sm:text-xs font-bold text-purple-800 tabular-nums whitespace-nowrap">
                                          {(metricMode === 'amount'
                                            ? managementSubBreakdown.ipd.amountSharePct
                                            : managementSubBreakdown.ipd.claimSharePct
                                          ).toFixed(1)}
                                          %
                                        </td>
                                      </tr>

                                      <tr className="bg-blue-50/45 hover:bg-blue-50/80 transition-colors">
                                        <td className="pl-7 sm:pl-10 pr-2 sm:pr-3 py-2 text-[11px] sm:text-xs font-semibold text-[#082653]">
                                          <div className="flex items-center gap-1.5 sm:gap-2">
                                            <span
                                              className="w-5 h-5 rounded-md bg-blue-100 border border-blue-200 text-[#0759C7] flex items-center justify-center shrink-0"
                                              aria-hidden="true"
                                            >
                                              <Stethoscope className="w-3.5 h-3.5" />
                                            </span>
                                            <span>OPD Claims</span>
                                          </div>
                                        </td>
                                        <td className="px-2 sm:px-3 py-2 text-right text-[11px] sm:text-xs font-bold text-[#082653] tabular-nums whitespace-nowrap">
                                          {managementSubBreakdown.opd.count.toLocaleString('en-IN')}
                                        </td>
                                        <td className="px-2 sm:px-3 py-2 text-right text-[11px] sm:text-xs font-semibold text-[#082653] tabular-nums whitespace-nowrap">
                                          {formatInrFull(managementSubBreakdown.opd.amountPending)}
                                        </td>
                                        <td className="px-2.5 sm:px-4 py-2 text-right text-[11px] sm:text-xs font-bold text-[#0759C7] tabular-nums whitespace-nowrap">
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
                            <tr className="bg-[#F0F6FC] border-t-2 border-blue-200 font-extrabold text-[#082653]">
                              <td className="px-2.5 sm:px-4 py-2.5">Grand Total{rejectedCount > 0 && <div className="text-[10px] font-normal text-slate-500">Amount excludes rejected</div>}</td>
                              <td className="px-2 sm:px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
                                {totalRegisterEntries.toLocaleString('en-IN')}
                              </td>
                              <td className="px-2 sm:px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
                                {formatInrFull(grandTotalClaimedAmount)}
                              </td>
                              <td className="px-2.5 sm:px-4 py-2.5 text-right tabular-nums whitespace-nowrap">
                                {grandTotalShareText}
                              </td>
                            </tr>
                          </tfoot>
                        </table>
                      </div>

                      <div className="px-3.5 sm:px-4 py-2 bg-slate-50/80 border-t border-slate-100 text-[11px] text-slate-500 flex items-center justify-between gap-2 flex-wrap">
                        <span>
                          Click <strong className="text-[#0759C7]">Pending with Management</strong> arrow for IPD/OPD split
                        </span>
                        {rejectedCount > 0 && <span>Rejected entries need correction before being included in claimed, passed or pending financial totals.</span>}
                        <span className="text-slate-500">
                          {typeof summary.returnedCount === 'number' && summary.returnedCount > 0
                            ? `${summary.returnedCount.toLocaleString('en-IN')} Returned / Objection (${formatInrFull(summary.returnedAmount || 0)}) excluded from Claimed & Pending KPIs`
                            : 'Returned / Objection excluded from Claimed & Pending KPIs'}
                        </span>
                      </div>
                    </div>

                    {/* BELOW THE TABLE: Coy Writer Claims – Not Yet Received in Unit */}
                    <PendingUnitWriterSummaryPanel
                      count={writerPending.count}
                      totalAmount={writerPending.totalAmount}
                    />
                  </div>
                </div>
              )}

              {/* Source & Update Timestamp Strip */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-1 border-t border-slate-100 text-xs text-slate-600">
                <div className="flex items-center gap-2">
                  <FileSpreadsheet className="w-4 h-4 text-[#16A34A] shrink-0" />
                  <span>
                    <strong className="text-[#082653]">Source :</strong>{' '}
                    {analytics?.source || 'Medical Register (Excel Upload)'}
                  </span>
                </div>
                <div className="flex items-center gap-2 tabular-nums">
                  <Calendar className="w-4 h-4 text-[#0759C7] shrink-0" />
                  <span>
                    <strong className="text-[#082653]">Last Updated :</strong>{' '}
                    {formatLastUpdatedIst(analytics?.lastUpdated || null)}
                  </span>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
