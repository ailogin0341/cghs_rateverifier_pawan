import * as XLSX from 'xlsx';
import type { PortalMisReportResponse } from '../../types/portalMonitoring';

export function formatIstDateTime(iso: string): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  const formatted = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  }).format(new Date(ms));
  return `${formatted} IST`;
}

export function formatIstDateOnly(dateOrIso: string): string {
  if (!dateOrIso) return '—';
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateOrIso)) {
    const [y, m, d] = dateOrIso.split('-').map(Number);
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: 'UTC',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    }).format(new Date(Date.UTC(y, (m || 1) - 1, d || 1)));
  }
  const ms = Date.parse(dateOrIso);
  if (!Number.isFinite(ms)) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(new Date(ms));
}

export function formatDurationSeconds(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (hrs > 0) return `${hrs}h ${mins}m`;
  if (mins > 0) return `${mins}m ${rem}s`;
  return `${rem}s`;
}

export function formatEventLabel(eventType: string, outcome: string): string {
  if (eventType === 'status_check') return 'Claim Status Check';
  if (eventType === 'detail_view') return 'Detailed Claim View';
  if (eventType === 'verify_failed') {
    return outcome === 'blocked' ? 'Verification Blocked (Lockout)' : 'Failed Verification Attempt';
  }
  return eventType;
}

export function exportMisReportToExcel(report: PortalMisReportResponse): void {
  const wb = XLSX.utils.book_new();

  const summaryRows = [
    ['CISF Medical Claim Portal — Usage & Activity MIS Report', ''],
    ['Generated At (IST)', formatIstDateTime(report.generatedAt)],
    ['From Date', report.filters.fromDate || 'All Available (180-day detail + historical)'],
    ['To Date', report.filters.toDate || 'Current'],
    ['Month Filter', report.filters.month === 'all' ? 'All Months' : report.filters.month],
    ['Year Filter', report.filters.year === 'all' ? 'All Years' : report.filters.year],
    ['Coy Filter', report.filters.coy === 'all' ? 'All Coys' : report.filters.coy],
    ['', ''],
    ['Metric', 'Count'],
    ['Total Unique Personnel', report.summary.totalUniquePersonnel],
    ['Total Successful Status Checks', report.summary.totalStatusChecks],
    ['Detailed Claim Views', report.summary.detailedClaimViews],
    ['First-Time Users', report.summary.firstTimeUsers],
    ['Repeat Users', report.summary.repeatUsers],
    ['Failed Verification Attempts', report.summary.failedAttempts],
    ['Blocked Attempts', report.summary.blockedAttempts],
    ['Mobile Status Checks', report.summary.mobileChecks],
    ['Desktop Status Checks', report.summary.desktopChecks],
    ['Tablet / Other Checks', report.summary.otherDeviceChecks],
  ];
  const wsSummary = XLSX.utils.aoa_to_sheet(summaryRows);
  wsSummary['!cols'] = [{ wch: 34 }, { wch: 36 }];
  XLSX.utils.book_append_sheet(wb, wsSummary, 'Executive Summary');

  const coyRows = [
    [
      'Coy',
      'Nominal Roll Strength',
      'Unique Personnel Accessed',
      'Not Yet Accessed',
      'Utilization %',
      'Total Status Checks',
      'Detailed Claim Views',
    ],
    ...report.coyBreakdown.map((c) => [
      c.coy,
      c.totalStrength,
      c.uniquePersonnelAccessed,
      c.notYetAccessed,
      `${c.utilizationPercent.toFixed(1)}%`,
      c.totalStatusChecks,
      c.totalDetailViews,
    ]),
  ];
  const wsCoy = XLSX.utils.aoa_to_sheet(coyRows);
  wsCoy['!cols'] = [
    { wch: 16 },
    { wch: 22 },
    { wch: 24 },
    { wch: 18 },
    { wch: 16 },
    { wch: 20 },
    { wch: 20 },
  ];
  XLSX.utils.book_append_sheet(wb, wsCoy, 'Coy Utilization');

  const dailyRows = [
    ['IST Date', 'Status Checks', 'Unique Personnel', 'Detailed Claim Views', 'Failed/Blocked'],
    ...report.dailyBreakdown.map((d) => [
      d.date,
      d.statusChecks,
      d.uniqueUsers,
      d.detailViews,
      d.failedAttempts,
    ]),
  ];
  const wsDaily = XLSX.utils.aoa_to_sheet(dailyRows);
  wsDaily['!cols'] = [{ wch: 16 }, { wch: 16 }, { wch: 18 }, { wch: 22 }, { wch: 16 }];
  XLSX.utils.book_append_sheet(wb, wsDaily, 'Daily Activity');

  const personnelRows = [
    [
      'CISF No.',
      'Rank',
      'Name',
      'Coy',
      'First Access (IST)',
      'Last Access (IST)',
      'Total Checks',
      'Detailed Claim Views',
      'User Type',
    ],
    ...report.personnelRows.map((p) => [
      p.cisfNo,
      p.rank,
      p.name,
      p.coy,
      formatIstDateTime(p.firstAccessAt),
      formatIstDateTime(p.lastAccessAt),
      p.totalChecks,
      p.detailedClaimViews,
      p.isRepeatUser ? 'Repeat' : 'First-Time',
    ]),
  ];
  const wsPersonnel = XLSX.utils.aoa_to_sheet(personnelRows);
  wsPersonnel['!cols'] = [
    { wch: 14 },
    { wch: 12 },
    { wch: 26 },
    { wch: 14 },
    { wch: 26 },
    { wch: 26 },
    { wch: 14 },
    { wch: 20 },
    { wch: 14 },
  ];
  XLSX.utils.book_append_sheet(wb, wsPersonnel, 'Personnel Access');

  const secRows = [
    ['IST Timestamp', 'CISF No.', 'Rank', 'Name', 'Coy', 'Event', 'Outcome', 'Device', 'Browser'],
    ...report.securityLogs.map((s) => [
      formatIstDateTime(s.createdAt),
      s.cisfNo || '—',
      s.rank || '—',
      s.name || '—',
      s.coy || '—',
      formatEventLabel(s.eventType, s.outcome),
      s.outcome.toUpperCase(),
      s.deviceType,
      s.browserFamily,
    ]),
  ];
  const wsSec = XLSX.utils.aoa_to_sheet(secRows);
  wsSec['!cols'] = [
    { wch: 26 },
    { wch: 14 },
    { wch: 12 },
    { wch: 24 },
    { wch: 14 },
    { wch: 26 },
    { wch: 12 },
    { wch: 12 },
    { wch: 12 },
  ];
  XLSX.utils.book_append_sheet(wb, wsSec, 'Verification Logs');

  const dateTag = new Date().toISOString().slice(0, 10);
  XLSX.writeFile(wb, `CISF_Portal_Monitoring_MIS_${dateTag}.xlsx`);
}
