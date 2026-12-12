export type PortalMonitoringEventType = 'status_check' | 'detail_view' | 'verify_failed';
export type PortalMonitoringOutcome = 'success' | 'failed' | 'blocked';
export type PortalDeviceType = 'Mobile' | 'Desktop' | 'Tablet' | 'Other';

export interface PortalMonitoringOverviewKpis {
  totalUniquePersonnel: number;
  totalSuccessfulStatusChecks: number;
  todayUniqueUsers: number;
  todayStatusChecks: number;
  firstTimeUsers: number;
  repeatUsers: number;
  detailedClaimViews: number;
  failedVerificationAttempts: number;
}

export interface PortalDailySeriesPoint {
  date: string;
  label: string;
  statusChecks: number;
  uniqueUsers: number;
  detailViews: number;
  failedAttempts: number;
}

export interface PortalMonthlySeriesPoint {
  month: string;
  label: string;
  statusChecks: number;
  uniqueUsers: number;
  detailViews: number;
  failedAttempts: number;
}

export interface PortalDeviceStats {
  mobile: number;
  desktop: number;
  tablet: number;
  other: number;
  total: number;
}

export interface PortalAccessLogEntry {
  id: string;
  eventType: PortalMonitoringEventType;
  outcome: PortalMonitoringOutcome;
  cisfNo: string;
  rank: string;
  name: string;
  coy: string;
  deviceType: PortalDeviceType;
  browserFamily: string;
  istDate: string;
  createdAt: string;
}

export interface PortalOverviewResponse {
  ok: boolean;
  migrationRequired: boolean;
  retentionDays: number;
  todayIstDate: string;
  kpis: PortalMonitoringOverviewKpis;
  dailySeries: PortalDailySeriesPoint[];
  monthlySeries: PortalMonthlySeriesPoint[];
  deviceStats: PortalDeviceStats;
  recentActivity: PortalAccessLogEntry[];
}

export interface PersonnelAccessSummaryRow {
  cisfNo: string;
  rank: string;
  name: string;
  coy: string;
  firstAccessAt: string;
  lastAccessAt: string;
  totalChecks: number;
  detailedClaimViews: number;
  isRepeatUser: boolean;
}

export interface PortalPersonnelHistoryResponse {
  ok: boolean;
  migrationRequired: boolean;
  total: number;
  rows: PersonnelAccessSummaryRow[];
}

export interface PortalPersonnelTimelineResponse {
  ok: boolean;
  migrationRequired: boolean;
  personnel: {
    cisfNo: string;
    rank: string;
    name: string;
    coy: string;
  };
  events: PortalAccessLogEntry[];
}

export interface CoyUtilizationRow {
  coy: string;
  totalStrength: number;
  uniquePersonnelAccessed: number;
  notYetAccessed: number;
  utilizationPercent: number;
  totalStatusChecks: number;
  totalDetailViews: number;
}

export interface CoyNotAccessedPersonnelItem {
  cisfNo: string;
  rank: string;
  fullName: string;
  coy: string;
}

export interface PortalCoyUtilizationResponse {
  ok: boolean;
  migrationRequired: boolean;
  totals: {
    totalStrength: number;
    uniquePersonnelAccessed: number;
    notYetAccessed: number;
    utilizationPercent: number;
    totalStatusChecks: number;
    totalDetailViews: number;
  };
  rows: CoyUtilizationRow[];
  selectedCoy?: string;
  notAccessedList?: CoyNotAccessedPersonnelItem[];
}

export interface ActiveLockoutSnapshotItem {
  lockId: string;
  cisfNo: string;
  rank: string;
  name: string;
  coy: string;
  failCount: number;
  maxAttempts: number;
  lastFailedAt: string;
  lockedUntil: string;
  remainingSeconds: number;
}

export interface SecurityUnlockHistoryItem {
  id: string;
  adminUsername: string;
  action: string;
  details: string;
  createdAt: string;
}

export interface PortalSecurityMonitoringResponse {
  ok: boolean;
  migrationRequired: boolean;
  summary: {
    totalAttempts: number;
    successfulVerifications: number;
    failedAttempts: number;
    blockedAttempts: number;
    activeLockoutsCount: number;
  };
  logs: PortalAccessLogEntry[];
  activeLockouts: ActiveLockoutSnapshotItem[];
  recentUnlockLogs: SecurityUnlockHistoryItem[];
}

export interface PortalMisReportResponse {
  ok: boolean;
  migrationRequired: boolean;
  generatedAt: string;
  filters: {
    fromDate: string;
    toDate: string;
    month: string;
    year: string;
    coy: string;
  };
  summary: {
    totalUniquePersonnel: number;
    totalStatusChecks: number;
    detailedClaimViews: number;
    failedAttempts: number;
    blockedAttempts: number;
    firstTimeUsers: number;
    repeatUsers: number;
    mobileChecks: number;
    desktopChecks: number;
    otherDeviceChecks: number;
  };
  dailyBreakdown: PortalDailySeriesPoint[];
  coyBreakdown: CoyUtilizationRow[];
  personnelRows: PersonnelAccessSummaryRow[];
  securityLogs: PortalAccessLogEntry[];
}

export interface VisitorLocationCronStatus {
  verified: boolean;
  tableExists: boolean;
  rlsEnabled: boolean;
  adminSelectPolicyExists: boolean;
  pgCronInstalled: boolean;
  cronJobConfigured: boolean;
  cronJobActive: boolean;
  cronJobName: string;
  cronSchedule: string | null;
  cronLastRunStatus: string | null;
  cronLastRunAt: string | null;
  verificationError?: string;
}

export interface VisitorCitySummaryItem {
  city: string;
  state: string;
  country: string;
  visits: number;
  sharePct: number;
}

export interface RecentVisitorRecordItem {
  slNo: number;
  id: string;
  city: string;
  state: string;
  country: string;
  visitDate: string;
  visitTimeIst: string;
  deviceType: PortalDeviceType;
  visitedAt: string;
}

export interface PortalVisitorLocationsResponse {
  ok: boolean;
  migrationRequired: boolean;
  retentionHours: number;
  todayIstDate: string;
  cutoffIso: string;
  cronStatus: VisitorLocationCronStatus;
  kpis: {
    todayVisits: number;
    last5DaysVisits: number;
    citiesCovered: number;
    statesCovered: number;
  };
  deviceStats: PortalDeviceStats;
  citySummary: VisitorCitySummaryItem[];
  recentRecords: RecentVisitorRecordItem[];
}

