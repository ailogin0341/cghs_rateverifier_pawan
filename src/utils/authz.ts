import type { AppPage, User } from '../types/cghs.ts';

export type PortalLoginMode = 'admin' | 'user' | 'writer';

export const PORTAL_ACCESS_DENIED_ERROR =
  'Access Denied. You are not authorized to log in through this portal. Please use the appropriate login page.';

export const REGISTRATION_PENDING_MESSAGE =
  'Registration Pending: Your registration request is awaiting approval from Admin / Authorized User.';

export const REGISTRATION_REJECTED_MESSAGE =
  'Registration Rejected: Your registration request has been rejected by Admin / Authorized User. Please contact the Unit Medical Claim Section for further assistance.';

export function isValidEmailFormat(raw: string): boolean {
  const clean = String(raw || '').trim();
  if (!clean || clean.length > 254) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean);
}

export function isValidEmailOtp(raw: string): boolean {
  const clean = String(raw || '').replace(/\s+/g, '').trim();
  return /^\d{6,8}$/.test(clean);
}

export const WRITER_ONLY_PAGES: readonly AppPage[] = [
  'writerDashboard',
  'writerDrafts',
  'writerForwarded',
  'coyMedicalClaimStatus',
];

export const ADMIN_ONLY_PAGES_LIST: readonly AppPage[] = [
  'masterImport',
  'allBills',
  'adminSettings',
  'auditLog',
  'loginHistory',
  'monitoringOverview',
  'monitoringPersonnelHistory',
  'monitoringCoyUtilization',
  'monitoringSecurityLogs',
  'monitoringMisReports',
  'monitoringVisitorLocations',
  'portalUpdates',
  'medicalForms',
];

export const USER_STAFF_PAGES: readonly AppPage[] = [
  'dashboard',
  'wardCalculator',
  'forwardedApplications',
  'newAudit',
  'billHistory',
  'rateMaster',
  'claimUpload',
  'nominalRollUpload',
  'coyNominalRollUpload',
  'unitMedicalClaimStatus',
  'userMgmt',
  'myProfile',
  'accountSettings',
];

const ALL_APP_PAGES: readonly AppPage[] = [
  ...WRITER_ONLY_PAGES,
  ...USER_STAFF_PAGES,
  ...ADMIN_ONLY_PAGES_LIST,
];

const ALL_APP_PAGE_SET = new Set<string>(ALL_APP_PAGES);
const WRITER_ONLY_PAGE_SET = new Set<string>(WRITER_ONLY_PAGES);
const ADMIN_ONLY_PAGE_SET = new Set<string>(ADMIN_ONLY_PAGES_LIST);
const USER_STAFF_PAGE_SET = new Set<string>(USER_STAFF_PAGES);

export function isHqrsCoyClient(coy?: string | null): boolean {
  const compact = String(coy || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
  return compact === 'hqrscoy' || compact === 'hqrs' || compact === 'hqcoy';
}

export function getDefaultPageForUser(user: User | null): AppPage {
  return user?.role === 'writer' ? 'writerDashboard' : 'dashboard';
}

export function isRoleAllowedOnLoginPortal(
  userRole: User['role'] | string | undefined,
  loginMode: PortalLoginMode | string | undefined
): boolean {
  if (!userRole || !loginMode) return false;
  return (
    (loginMode === 'admin' && userRole === 'admin') ||
    (loginMode === 'user' && userRole === 'user') ||
    (loginMode === 'writer' && userRole === 'writer')
  );
}

export function isAuthorizedPageForUser(page: AppPage, user: User | null): boolean {
  if (!user || user.status !== 'active') return false;
  if (!ALL_APP_PAGE_SET.has(page)) return false;

  if (user.role === 'writer') {
    if (
      page === 'writerDashboard' ||
      page === 'writerDrafts' ||
      page === 'writerForwarded' ||
      page === 'coyMedicalClaimStatus' ||
      page === 'myProfile' ||
      page === 'accountSettings'
    ) {
      return true;
    }
    if (page === 'coyNominalRollUpload') {
      return isHqrsCoyClient(user.coy);
    }
    return false;
  }

  if (WRITER_ONLY_PAGE_SET.has(page)) {
    return false;
  }

  if (user.role === 'user') {
    if (ADMIN_ONLY_PAGE_SET.has(page)) return false;
    return USER_STAFF_PAGE_SET.has(page);
  }

  if (user.role === 'admin') {
    if (page === 'accountSettings') return false;
    return USER_STAFF_PAGE_SET.has(page) || ADMIN_ONLY_PAGE_SET.has(page);
  }

  return false;
}

const ROUTE_ALIAS_TO_PAGE: Record<string, AppPage> = {
  dashboard: 'dashboard',
  admin: 'adminSettings',
  admindashboard: 'dashboard',
  user: 'dashboard',
  userdashboard: 'dashboard',
  writer: 'writerDashboard',
  writerdashboard: 'writerDashboard',
  writerdrafts: 'writerDrafts',
  writerforwarded: 'writerForwarded',
  coymedicalclaimstatus: 'coyMedicalClaimStatus',
  unitmedicalclaimstatus: 'unitMedicalClaimStatus',
  coynominalrollupload: 'coyNominalRollUpload',
  nominalrollupload: 'nominalRollUpload',
  claimupload: 'claimUpload',
  forwardedapplications: 'forwardedApplications',
  newaudit: 'newAudit',
  billhistory: 'billHistory',
  allbills: 'allBills',
  ratemaster: 'rateMaster',
  masterimport: 'masterImport',
  wardcalculator: 'wardCalculator',
  adminsettings: 'adminSettings',
  usermgmt: 'userMgmt',
  auditlog: 'auditLog',
  loginhistory: 'loginHistory',
  monitoringoverview: 'monitoringOverview',
  monitoringpersonnelhistory: 'monitoringPersonnelHistory',
  monitoringcoyutilization: 'monitoringCoyUtilization',
  monitoringsecuritylogs: 'monitoringSecurityLogs',
  monitoringmisreports: 'monitoringMisReports',
  monitoringvisitorlocations: 'monitoringVisitorLocations',
  visitorlocations: 'monitoringVisitorLocations',
  portalupdates: 'portalUpdates',
  medicalforms: 'medicalForms',
  medicalformsdownloads: 'medicalForms',
  myprofile: 'myProfile',
  accountsettings: 'accountSettings',
};

const PUBLIC_PATHS = new Set(['', '/', '/about', '/user-guide', '/claim-status', '/mobile', '/pair']);

export function extractRequestedAppPageFromLocation(loc: {
  pathname: string;
  search: string;
  hash: string;
}): { requestedPage: AppPage | null; isProtectedPathAttempt: boolean } {
  const cleanPathname = String(loc.pathname || '/').replace(/\/+$/, '') || '/';
  const lowerPath = cleanPathname.toLowerCase();
  if (PUBLIC_PATHS.has(lowerPath) && !loc.search && !loc.hash) {
    return { requestedPage: null, isProtectedPathAttempt: false };
  }

  // Never interfere with Supabase auth recovery/callback fragments
  const hashStr = String(loc.hash || '');
  if (hashStr.includes('access_token=') || hashStr.includes('type=recovery')) {
    return { requestedPage: null, isProtectedPathAttempt: false };
  }

  const params = new URLSearchParams(loc.search || '');
  const queryPage = params.get('page')?.trim() || '';
  if (queryPage) {
    const mapped =
      ROUTE_ALIAS_TO_PAGE[queryPage.toLowerCase().replace(/[-_\s]+/g, '')] || null;
    return { requestedPage: mapped, isProtectedPathAttempt: true };
  }

  if (hashStr.startsWith('#/')) {
    const hashSeg = hashStr.slice(2).split(/[/?#]/)[0] || '';
    const mapped =
      ROUTE_ALIAS_TO_PAGE[hashSeg.toLowerCase().replace(/[-_\s]+/g, '')] || null;
    if (hashSeg) {
      return { requestedPage: mapped, isProtectedPathAttempt: true };
    }
  }

  if (!PUBLIC_PATHS.has(lowerPath)) {
    const firstSeg = lowerPath.replace(/^\/+/, '').split('/')[0] || '';
    const mapped = ROUTE_ALIAS_TO_PAGE[firstSeg.replace(/[-_\s]+/g, '')] || null;
    return { requestedPage: mapped, isProtectedPathAttempt: true };
  }

  return { requestedPage: null, isProtectedPathAttempt: false };
}
