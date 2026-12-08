import React, { useState } from 'react';
import type {
  PortalDailySeriesPoint,
  PortalDeviceStats,
  PortalMonthlySeriesPoint,
} from '../../types/portalMonitoring';

interface DailyChartProps {
  data: PortalDailySeriesPoint[];
}

export function DailyUsageBarChart({ data }: DailyChartProps) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const maxVal = Math.max(
    1,
    ...data.map((d) => Math.max(d.statusChecks, d.detailViews, d.uniqueUsers, d.failedAttempts))
  );
  const hasAnyActivity = data.some(
    (d) => d.statusChecks > 0 || d.detailViews > 0 || d.failedAttempts > 0
  );

  if (!hasAnyActivity) {
    return (
      <div className="h-56 flex flex-col items-center justify-center border border-dashed border-slate-200 rounded-lg bg-slate-50/60 px-4 text-center">
        <p className="text-sm font-medium text-slate-700">No daily portal activity recorded yet</p>
        <p className="text-xs text-slate-500 mt-1">
          Verified status checks, detailed claim views, and failed attempts over the last 30 IST days will appear here automatically.
        </p>
      </div>
    );
  }

  const w = 720;
  const h = 210;
  const padLeft = 36;
  const padRight = 12;
  const padTop = 14;
  const padBottom = 28;
  const plotW = w - padLeft - padRight;
  const plotH = h - padTop - padBottom;
  const step = plotW / Math.max(1, data.length);
  const barW = Math.max(4, Math.min(12, step * 0.42));

  const hovered = hoveredIdx !== null ? data[hoveredIdx] : null;

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between flex-wrap gap-2 text-xs text-slate-600">
        <div className="flex items-center gap-4 flex-wrap">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-xs bg-blue-900 inline-block" />
            <span>Status Checks</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-xs bg-amber-600 inline-block" />
            <span>Unique Personnel</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-xs bg-red-600 inline-block" />
            <span>Failed / Blocked</span>
          </span>
        </div>
        {hovered && (
          <div className="text-xs font-medium text-slate-800 tabular-nums">
            {hovered.label}: {hovered.statusChecks} checks · {hovered.uniqueUsers} users ·{' '}
            {hovered.detailViews} detail views · {hovered.failedAttempts} failed
          </div>
        )}
      </div>

      <div className="w-full overflow-x-auto">
        <svg
          viewBox={`0 0 ${w} ${h}`}
          className="w-full min-w-[540px] h-52 select-none"
          role="img"
          aria-label="Daily portal usage over the last 30 days"
        >
          {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
            const y = padTop + plotH * (1 - frac);
            const val = Math.round(maxVal * frac);
            return (
              <g key={frac}>
                <line
                  x1={padLeft}
                  y1={y}
                  x2={w - padRight}
                  y2={y}
                  stroke="#e2e8f0"
                  strokeDasharray={frac === 0 ? undefined : '3 3'}
                />
                <text
                  x={padLeft - 6}
                  y={y + 3}
                  textAnchor="end"
                  className="fill-slate-400 text-[10px] font-mono"
                >
                  {val}
                </text>
              </g>
            );
          })}

          {data.map((pt, idx) => {
            const cx = padLeft + idx * step + step / 2;
            const checkH = (pt.statusChecks / maxVal) * plotH;
            const uniqH = (pt.uniqueUsers / maxVal) * plotH;
            const failH = (pt.failedAttempts / maxVal) * plotH;
            const showLabel = idx === 0 || idx === data.length - 1 || idx % 5 === 0;
            const isHovered = hoveredIdx === idx;

            return (
              <g
                key={pt.date}
                onMouseEnter={() => setHoveredIdx(idx)}
                onMouseLeave={() => setHoveredIdx(null)}
                className="cursor-pointer"
              >
                <rect
                  x={padLeft + idx * step}
                  y={padTop}
                  width={step}
                  height={plotH}
                  fill={isHovered ? '#f1f5f9' : 'transparent'}
                />
                <rect
                  x={cx - barW - 1}
                  y={padTop + plotH - checkH}
                  width={barW}
                  height={Math.max(0, checkH)}
                  rx={2}
                  fill="#1e3a8a"
                />
                <rect
                  x={cx + 1}
                  y={padTop + plotH - uniqH}
                  width={Math.max(3, barW * 0.8)}
                  height={Math.max(0, uniqH)}
                  rx={2}
                  fill="#d97706"
                />
                {pt.failedAttempts > 0 && (
                  <rect
                    x={cx + barW * 0.8 + 2}
                    y={padTop + plotH - failH}
                    width={3}
                    height={Math.max(2, failH)}
                    rx={1}
                    fill="#dc2626"
                  />
                )}
                {showLabel && (
                  <text
                    x={cx}
                    y={h - 8}
                    textAnchor="middle"
                    className="fill-slate-500 text-[10px]"
                  >
                    {pt.label}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}

interface MonthlyChartProps {
  data: PortalMonthlySeriesPoint[];
}

export function MonthlyUsageBarChart({ data }: MonthlyChartProps) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const maxVal = Math.max(
    1,
    ...data.map((d) => Math.max(d.statusChecks, d.uniqueUsers, d.detailViews))
  );
  const hasAnyActivity = data.some(
    (d) => d.statusChecks > 0 || d.detailViews > 0 || d.failedAttempts > 0
  );

  if (!hasAnyActivity) {
    return (
      <div className="h-56 flex flex-col items-center justify-center border border-dashed border-slate-200 rounded-lg bg-slate-50/60 px-4 text-center">
        <p className="text-sm font-medium text-slate-700">No monthly usage trends recorded yet</p>
        <p className="text-xs text-slate-500 mt-1">
          Monthly totals across the past 12 IST months will populate automatically as personnel check claim statuses.
        </p>
      </div>
    );
  }

  const w = 640;
  const h = 210;
  const padLeft = 36;
  const padRight = 12;
  const padTop = 14;
  const padBottom = 28;
  const plotW = w - padLeft - padRight;
  const plotH = h - padTop - padBottom;
  const step = plotW / Math.max(1, data.length);
  const barW = Math.max(8, Math.min(18, step * 0.34));
  const hovered = hoveredIdx !== null ? data[hoveredIdx] : null;

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between flex-wrap gap-2 text-xs text-slate-600">
        <div className="flex items-center gap-4 flex-wrap">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-xs bg-slate-900 inline-block" />
            <span>Status Checks</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-xs bg-teal-700 inline-block" />
            <span>Detailed Views</span>
          </span>
        </div>
        {hovered && (
          <div className="text-xs font-medium text-slate-800 tabular-nums">
            {hovered.label}: {hovered.statusChecks} checks · {hovered.uniqueUsers} unique ·{' '}
            {hovered.detailViews} detail views
          </div>
        )}
      </div>

      <div className="w-full overflow-x-auto">
        <svg
          viewBox={`0 0 ${w} ${h}`}
          className="w-full min-w-[480px] h-52 select-none"
          role="img"
          aria-label="Monthly portal usage over the last 12 months"
        >
          {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
            const y = padTop + plotH * (1 - frac);
            const val = Math.round(maxVal * frac);
            return (
              <g key={frac}>
                <line
                  x1={padLeft}
                  y1={y}
                  x2={w - padRight}
                  y2={y}
                  stroke="#e2e8f0"
                  strokeDasharray={frac === 0 ? undefined : '3 3'}
                />
                <text
                  x={padLeft - 6}
                  y={y + 3}
                  textAnchor="end"
                  className="fill-slate-400 text-[10px] font-mono"
                >
                  {val}
                </text>
              </g>
            );
          })}

          {data.map((pt, idx) => {
            const cx = padLeft + idx * step + step / 2;
            const checkH = (pt.statusChecks / maxVal) * plotH;
            const detailH = (pt.detailViews / maxVal) * plotH;
            const isHovered = hoveredIdx === idx;

            return (
              <g
                key={pt.month}
                onMouseEnter={() => setHoveredIdx(idx)}
                onMouseLeave={() => setHoveredIdx(null)}
                className="cursor-pointer"
              >
                <rect
                  x={padLeft + idx * step}
                  y={padTop}
                  width={step}
                  height={plotH}
                  fill={isHovered ? '#f1f5f9' : 'transparent'}
                />
                <rect
                  x={cx - barW}
                  y={padTop + plotH - checkH}
                  width={barW - 1}
                  height={Math.max(0, checkH)}
                  rx={2}
                  fill="#0f172a"
                />
                <rect
                  x={cx + 1}
                  y={padTop + plotH - detailH}
                  width={barW - 1}
                  height={Math.max(0, detailH)}
                  rx={2}
                  fill="#0f766e"
                />
                <text
                  x={cx}
                  y={h - 8}
                  textAnchor="middle"
                  className="fill-slate-500 text-[10px]"
                >
                  {pt.label}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}

export function DeviceUsageBreakdown({ stats }: { stats: PortalDeviceStats }) {
  const total = Math.max(0, stats.total);
  const mobileAndTablet = stats.mobile + stats.tablet;
  const pct = (n: number) => (total > 0 ? Math.round((n / total) * 1000) / 10 : 0);

  const items = [
    {
      label: 'Desktop',
      count: stats.desktop,
      percent: pct(stats.desktop),
      barClass: 'bg-blue-900',
    },
    {
      label: 'Mobile',
      count: stats.mobile,
      percent: pct(stats.mobile),
      barClass: 'bg-amber-600',
    },
    {
      label: 'Tablet / Other',
      count: stats.tablet + stats.other,
      percent: pct(stats.tablet + stats.other),
      barClass: 'bg-slate-500',
    },
  ];

  return (
    <div className="space-y-4">
      <div className="flex items-baseline justify-between">
        <div>
          <div className="text-2xl font-bold text-slate-900 tabular-nums">
            {total > 0 ? `${pct(mobileAndTablet)}%` : '0.0%'}
          </div>
          <div className="text-xs text-slate-500">Mobile &amp; Tablet share of checks</div>
        </div>
        <div className="text-right">
          <div className="text-sm font-semibold text-slate-800 tabular-nums">{total}</div>
          <div className="text-xs text-slate-500">Total verified checks</div>
        </div>
      </div>

      <div className="h-3 w-full rounded-full bg-slate-100 overflow-hidden flex">
        {total > 0 ? (
          items.map((it) =>
            it.count > 0 ? (
              <div
                key={it.label}
                className={it.barClass}
                style={{ width: `${Math.max(2, it.percent)}%` }}
                title={`${it.label}: ${it.count} (${it.percent}%)`}
              />
            ) : null
          )
        ) : (
          <div className="w-full bg-slate-200" />
        )}
      </div>

      <div className="divide-y divide-slate-100 border-t border-slate-100">
        {items.map((it) => (
          <div key={it.label} className="py-2.5 flex items-center justify-between text-sm">
            <span className="flex items-center gap-2 text-slate-700 font-medium">
              <span className={`w-2.5 h-2.5 rounded-xs ${it.barClass}`} />
              <span>{it.label}</span>
            </span>
            <span className="tabular-nums text-slate-900 font-semibold">
              {it.count}{' '}
              <span className="text-xs font-normal text-slate-500">({it.percent}%)</span>
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
