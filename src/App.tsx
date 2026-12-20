import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Building2,
  Calculator,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  ClipboardList,
  Clock,
  Cog,
  FileCheck2,
  FileDown,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  History,
  Inbox,
  KeyRound,
  LayoutDashboard,
  LogIn,
  LogOut,
  MapPin,
  Megaphone,
  Menu,
  Plus,
  Search,
  Settings,
  Shield,
  ShieldCheck,
  SquarePen,
  Stethoscope,
  User as UserIcon,
  Users,
  X,
} from 'lucide-react';
import {
  AccountSettingsPage,
  SelfDeleteAccountPayload,
} from './components/AccountSettingsPage';
import { AdminClaimUploadPage } from './components/AdminClaimUploadPage';
import {
  AdminSettingsPage,
  AuditLogPage,
  LoginHistoryPage,
  UserManagementPage,
} from './components/AdminPages';
import {
  ChangePasswordModal,
  FirstLoginModal,
  ForgotPasswordModal,
  InitialAdminSetupModal,
  RecoveryPasswordModal,
  RegistrationChoiceModal,
  RegisterUserModal,
  RegisterWriterModal,
  RegisterWriterPayload,
  SessionWarningModal,
} from './components/AuthModals';
import { applyDocumentSeo } from './utils/seo';
import {
  AdminRecoveryOtpRequestResult,
  AdminRecoveryResetPasswordResult,
  AdminRecoveryStatusResult,
  AdminRecoveryVerifyOtpResult,
} from './components/AdminRecoveryModal';
import { BillHistoryPage } from './components/BillHistoryPage';
import { ClaimStatusPortalPage } from './components/ClaimStatusPortalPage';
import { CoyMedicalClaimStatusPage } from './components/CoyMedicalClaimStatusPage';
import { CoyNominalRollUploadPage } from './components/CoyNominalRollUploadPage';
import { DashboardPage } from './components/DashboardPage';
import { ConsolidatedStatusFilter } from './components/ConsolidatedForwardedClaimsTable';
import {
  dedupeForwardedClaims,
  ForwardedApplicationsPage,
} from './components/ForwardedApplicationsPage';
import { LoginScreen } from './components/LoginScreen';
import { MasterImportPage } from './components/MasterImportPage';
import { MedicalFormsAdminPage } from './components/MedicalFormsAdminPage';
import { MobileScannerPage } from './components/MobileScannerPage';
import { AuditDraft, NewAuditPage } from './components/NewAuditPage';
import { NominalRollUploadPage } from './components/NominalRollUploadPage';
import {
  type MonitoringSubPage,
  PortalMonitoringPage,
} from './components/PortalMonitoringPage';
import { PortalUpdatesAdminPage } from './components/PortalUpdatesAdminPage';
import { RateMasterPage } from './components/RateMasterPage';
import { ToastContainer } from './components/ToastContainer';
import { UnitMedicalClaimStatusPage } from './components/UnitMedicalClaimStatusPage';
import { UserDashboardPage } from './components/UserDashboardPage';
import {
  INITIAL_WARD_CALCULATOR_DRAFT,
  WardCalculatorDraft,
  WardEntitlementCalculatorPage,
} from './components/WardEntitlementCalculatorPage';
import {
  readLocalWriterClaims,
  useWriterWorkspace,
  WriterApplicationEntryView,
  WriterForwardedApplicationsView,
  WriterSavedDraftsView,
  WriterSharedModals,
} from './components/WriterDashboardPage';
import { getBrowserSupabaseClient } from './lib/supabaseClient';
import {
  AdminRecoveryResetOutcomes,
  AppPage,
  ApprovalHistoryRecord,
  AuditLogEntry,
  BillRecord,
  CghsRate,
  CoyName,
  ImportHistoryEntry,
  LoginHistoryEntry,
  MedicalSynonym,
  SystemConfig,
  ToastMessage,
  ToastType,
  User,
  UserStatus,
  WriterClaimSubmission,
} from './types/cghs';
import { extractSafeApiError, isProxyWarmupHtml, safeParseJsonResponse } from './utils/safeJson';
import { getDeviceId, hashPassword, verifyPassword } from './utils/crypto';
import {
  clearRememberedSession,
  DEFAULT_CONFIG,
  getRememberedUsername,
  loadPersistedState,
  PersistedState,
  purgeLocalAuthArtifacts,
  savePersistedState,
  saveRememberedSession,
} from './utils/storage';
import {
  ADMIN_ONLY_PAGES_LIST,
  extractRequestedAppPageFromLocation,
  getDefaultPageForUser,
  isAuthorizedPageForUser,
  isHqrsCoyClient,
  isRoleAllowedOnLoginPortal,
  PORTAL_ACCESS_DENIED_ERROR,
  REGISTRATION_PENDING_MESSAGE,
  REGISTRATION_REJECTED_MESSAGE,
} from './utils/authz';

function notifyWriterContactsUpdated() {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new Event('cisf:writers-updated'));
  } catch {
    // ignore event dispatch errors
  }
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const ch = new BroadcastChannel('cisf-writer-contacts');
      ch.postMessage({ updatedAt: Date.now() });
      ch.close();
    } catch {
      // ignore channel errors
    }
  }
}

const INITIAL_DRAFT: AuditDraft = {
  empName: '',
  empRank: '',
  cisfNo: '',
  billRef: '',
  patientName: '',
  patientRelationship: '',
  basicPay: '',
  wardOverride: '',
  hospital: '',
  hospitalBillNo: '',
  hospitalBillDate: '',
  treatmentPeriod: '',
  claimType: '',
  cghsRateEffectiveDate: '',
  city: '',
  cityClass: 'Y-City',
  tier: 'TIER II',
  facility: 'NABH',
  entries: [],
  files: [],
};

const PAGE_META: Record<AppPage, { title: string; subtitle: string; breadcrumbGroup?: string }> = {
  dashboard: { title: 'Dashboard', subtitle: 'Overview of audit activities' },
  writerDashboard: {
    title: 'Medical Application Entry',
    subtitle: 'Create, save drafts, and forward medical claim applications to Unit Administration',
    breadcrumbGroup: 'APPLICATIONS',
  },
  writerDrafts: {
    title: 'Saved Drafts',
    subtitle: 'Draft medical claim applications awaiting verification and submission',
    breadcrumbGroup: 'APPLICATIONS',
  },
  writerForwarded: {
    title: 'Forwarded Applications',
    subtitle: 'Consolidated list and live status tracking of your forwarded applications',
    breadcrumbGroup: 'APPLICATIONS',
  },
  forwardedApplications: {
    title: 'Forwarded Applications',
    subtitle: 'Review and track medical claim applications forwarded by Company Writers',
  },
  newAudit: { title: 'New Bill Audit', subtitle: 'Upload and audit medical bills' },
  billHistory: { title: 'My Bill History', subtitle: 'Your past audit records' },
  wardCalculator: {
    title: 'Ward Entitlement Calculator',
    subtitle: 'Determine CGHS inpatient ward eligibility from Basic Pay slabs',
  },
  allBills: { title: 'All Audit Records', subtitle: 'View all audited bills across users' },
  rateMaster: { title: 'CGHS Rate Master', subtitle: 'Search and browse CGHS rates' },
  masterImport: { title: 'Import Master', subtitle: 'Upload CGHS master Excel' },
  claimUpload: {
    title: 'Claim Register Upload',
    subtitle: 'Upload, preview & manage Excel medical claim registers',
  },
  nominalRollUpload: {
    title: 'Nominal Roll Upload',
    subtitle: 'Upload personnel CISF No., Rank & Name via Excel (files discarded after processing)',
  },
  coyNominalRollUpload: {
    title: 'Coy-wise Nominal Roll Upload',
    subtitle: 'Map personnel Coy postings, reconcile unmatched CISF Nos. & register New Arrivals',
    breadcrumbGroup: 'ADMINISTRATIVE TOOLS',
  },
  coyMedicalClaimStatus: {
    title: 'Coy Medical Claim Status',
    subtitle: 'Monitor your Company personnel CGHS medical claim statuses and pass breakdowns',
    breadcrumbGroup: 'MONITORING',
  },
  unitMedicalClaimStatus: {
    title: 'Unit Medical Claim Status',
    subtitle: 'Monitor Unit-wide personnel CGHS medical claim statuses and pass breakdowns',
    breadcrumbGroup: 'MONITORING',
  },
  myProfile: {
    title: 'My Profile',
    subtitle: 'View your account details, assigned role, and contact information',
    breadcrumbGroup: 'ACCOUNT',
  },
  accountSettings: {
    title: 'Account Settings',
    subtitle: 'Manage credentials, security, and permanent account access',
    breadcrumbGroup: 'ACCOUNT',
  },
  adminSettings: { title: 'Admin Settings', subtitle: 'Configure APIs, slabs, and security' },
  userMgmt: { title: 'User Management', subtitle: 'Manage system users and roles' },
  auditLog: { title: 'Audit Log', subtitle: 'System activity trail' },
  loginHistory: { title: 'Login History', subtitle: 'All authentication attempts' },
  monitoringOverview: {
    title: 'Usage Overview',
    subtitle: 'Public portal access volume, unique personnel, and device utilization (IST)',
  },
  monitoringPersonnelHistory: {
    title: 'Personnel Access History',
    subtitle: 'Per-personnel portal check counts, detailed views, and IST activity timelines',
  },
  monitoringCoyUtilization: {
    title: 'Coy-wise Utilization',
    subtitle: 'Company-level portal adoption compared against Coy-wise Nominal Roll strength',
  },
  monitoringSecurityLogs: {
    title: 'Security & Verification Logs',
    subtitle: 'Verified vs failed verification attempts and read-only lockout status',
  },
  monitoringMisReports: {
    title: 'MIS Reports',
    subtitle: 'Filterable Management Information System reports with Excel export & print view',
  },
  monitoringVisitorLocations: {
    title: 'Visitor Location Analytics',
    subtitle: 'Privacy-friendly approximate location analytics for public homepage visits (5-day IST retention)',
  },
  portalUpdates: {
    title: 'Portal Updates',
    subtitle: 'Create, review, approve, and publish public homepage update announcements',
  },
  medicalForms: {
    title: 'Medical Forms & Downloads',
    subtitle: 'Upload, preview, publish, replace, and manage blank PDF medical claim forms',
  },
};

function getUserBreadcrumbGroup(page: AppPage): string | undefined {
  switch (page) {
    case 'dashboard':
      return 'WORKSPACE';
    case 'newAudit':
    case 'billHistory':
    case 'wardCalculator':
      return 'MEDICAL BILL AUDIT';
    case 'forwardedApplications':
    case 'claimUpload':
      return 'CLAIM MANAGEMENT';
    case 'nominalRollUpload':
    case 'coyNominalRollUpload':
    case 'userMgmt':
      return 'PERSONNEL & WRITERS';
    case 'rateMaster':
      return 'REFERENCE';
    case 'unitMedicalClaimStatus':
      return 'MONITORING';
    case 'myProfile':
    case 'accountSettings':
      return 'ACCOUNT';
    default:
      return undefined;
  }
}

function getAdminBreadcrumbGroup(page: AppPage): string | undefined {
  switch (page) {
    case 'dashboard':
      return 'CONTROL CENTRE';
    case 'newAudit':
    case 'billHistory':
    case 'allBills':
    case 'wardCalculator':
      return 'MEDICAL BILL AUDIT';
    case 'forwardedApplications':
    case 'claimUpload':
      return 'CLAIM MANAGEMENT';
    case 'nominalRollUpload':
    case 'coyNominalRollUpload':
    case 'userMgmt':
      return 'PERSONNEL MANAGEMENT';
    case 'rateMaster':
    case 'masterImport':
      return 'CGHS RATE MANAGEMENT';
    case 'adminSettings':
    case 'auditLog':
    case 'loginHistory':
    case 'portalUpdates':
    case 'medicalForms':
      return 'SYSTEM ADMINISTRATION';
    case 'unitMedicalClaimStatus':
      return 'MONITORING';
    case 'monitoringOverview':
    case 'monitoringPersonnelHistory':
    case 'monitoringCoyUtilization':
    case 'monitoringSecurityLogs':
    case 'monitoringMisReports':
    case 'monitoringVisitorLocations':
      return 'MONITORING & ANALYTICS';
    case 'myProfile':
      return 'ACCOUNT';
    default:
      return undefined;
  }
}

const ADMIN_ONLY_PAGES: readonly AppPage[] = ADMIN_ONLY_PAGES_LIST;

function isClaimStatusRouteActive(): boolean {
  if (typeof window === 'undefined') return false;
  const pathname = window.location.pathname.replace(/\/+$/, '') || '/';
  const params = new URLSearchParams(window.location.search);
  return pathname === '/claim-status' || params.get('claimStatus') === '1';
}

export default function App() {
  const [persisted, setPersisted] = useState<PersistedState>(() => loadPersistedState());
  const [supabaseEnabled, setSupabaseEnabled] = useState(false);
  const [serverProductionMode, setServerProductionMode] = useState(false);
  const [authChecking, setAuthChecking] = useState(true);
  const [claimPortalOpen, setClaimPortalOpen] = useState<boolean>(() => isClaimStatusRouteActive());
  const [needsInitialAdmin, setNeedsInitialAdmin] = useState(false);
  const [adminSetupOpen, setAdminSetupOpen] = useState(false);
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [pendingRememberMe, setPendingRememberMe] = useState(false);
  const [activePage, setActivePage] = useState<AppPage>('dashboard');
  const [draft, setDraft] = useState<AuditDraft>(INITIAL_DRAFT);
  const [draftSessionId, setDraftSessionId] = useState(1);
  const [draftSaveStatus, setDraftSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [savingBill, setSavingBill] = useState(false);

  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [forgotOpen, setForgotOpen] = useState(false);
  const [forgotPortalMode, setForgotPortalMode] = useState<'admin' | 'user' | 'writer'>('user');
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [regChoiceOpen, setRegChoiceOpen] = useState(false);
  const [registerOpen, setRegisterOpen] = useState(false);
  const [writerRegisterOpen, setWriterRegisterOpen] = useState(false);
  const [changePwdOpen, setChangePwdOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  const [sessionWarningOpen, setSessionWarningOpen] = useState(false);
  const [sessionRemainingStr, setSessionRemainingStr] = useState('30:00');
  const [warningCountdown, setWarningCountdown] = useState(60);
  const [forwardedClaims, setForwardedClaims] = useState<WriterClaimSubmission[]>([]);
  const [forwardedClaimsLoading, setForwardedClaimsLoading] = useState(false);
  const [wardCalcDraft, setWardCalcDraft] = useState<WardCalculatorDraft>(
    INITIAL_WARD_CALCULATOR_DRAFT
  );
  const [forwardedStatusDeepLink, setForwardedStatusDeepLink] = useState<{
    filter: ConsolidatedStatusFilter;
    key: number;
  }>({ filter: 'All', key: 0 });
  const [userMgmtStatusDeepLink, setUserMgmtStatusDeepLink] = useState<{
    filter: 'all' | UserStatus;
    key: number;
  }>({ filter: 'all', key: 0 });
  const [adminSettingsDirty, setAdminSettingsDirty] = useState(false);
  const [pendingAdminLeaveNav, setPendingAdminLeaveNav] = useState<AppPage | 'logout' | null>(null);
  const [pendingDiscardBillLoadId, setPendingDiscardBillLoadId] = useState<string | null>(null);

  const lastActivityRef = useRef<number>(Date.now());
  const warningShownRef = useRef<boolean>(false);
  const sbAccessTokenRef = useRef<string>('');
  const sbRefreshTokenRef = useRef<string>('');
  const sbExpiresAtRef = useRef<number>(0);
  const sbClientRef = useRef<ReturnType<typeof getBrowserSupabaseClient>>(null);
  const recoveryTokenRef = useRef<string>('');
  const draftHydratedRef = useRef<boolean>(false);
  const draftSavingInFlightRef = useRef<boolean>(false);
  const savingBillRef = useRef<boolean>(false);
  const lastSyncedDraftJsonRef = useRef<string>(JSON.stringify(INITIAL_DRAFT));

  const addToast = useCallback((message: string, type: ToastType = 'success') => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [...prev, { id, message, type }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3800);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const sbFetch = useCallback(async (url: string, init: RequestInit = {}) => {
    const clearRevokedSession = (msg?: string) => {
      sbAccessTokenRef.current = '';
      sbRefreshTokenRef.current = '';
      sbExpiresAtRef.current = 0;
      if (sbClientRef.current) {
        void sbClientRef.current.auth.signOut().catch(() => {});
      }
      clearRememberedSession();
      setCurrentUser(null);
      addToast(
        msg || 'Your session was revoked after a security password reset. Please sign in again.',
        'warning'
      );
    };

    if (
      sbRefreshTokenRef.current &&
      sbExpiresAtRef.current > 0 &&
      Date.now() / 1000 > sbExpiresAtRef.current - 60
    ) {
      try {
        const refResp = await fetch('/api/supabase/auth/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: sbRefreshTokenRef.current }),
        });
        const { data: refData } = await safeParseJsonResponse<{
          accessToken?: string;
          refreshToken?: string;
          expiresAt?: number;
          code?: string;
          error?: string;
        }>(refResp.clone());
        if (refResp.status === 401 && refData?.code === 'SESSION_REVOKED') {
          clearRevokedSession(refData.error);
          return refResp;
        }
        if (refResp.ok && refData) {
          if (refData.accessToken) sbAccessTokenRef.current = refData.accessToken;
          if (refData.refreshToken) sbRefreshTokenRef.current = refData.refreshToken;
          if (refData.expiresAt) sbExpiresAtRef.current = refData.expiresAt;
          if (sbClientRef.current && refData.accessToken && refData.refreshToken) {
            await sbClientRef.current.auth
              .setSession({
                access_token: refData.accessToken,
                refresh_token: refData.refreshToken,
              })
              .catch(() => {});
          }
        }
      } catch {
        // continue with existing token
      }
    }

    const headers = new Headers(init.headers || {});
    if (sbAccessTokenRef.current) {
      headers.set('Authorization', `Bearer ${sbAccessTokenRef.current}`);
    }
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const resp = await fetch(url, { ...init, headers });
    if (resp.status === 401 && sbAccessTokenRef.current) {
      try {
        const { data: errData } = await safeParseJsonResponse<{ code?: string; error?: string }>(
          resp.clone()
        );
        if (errData?.code === 'SESSION_REVOKED') {
          clearRevokedSession(errData.error);
        }
      } catch {
        // ignore clone parse failures
      }
    }
    return resp;
  }, [addToast]);

  const loadForwardedClaims = useCallback(
    async (silent = false) => {
      if (!currentUser || (currentUser.role !== 'admin' && currentUser.role !== 'user')) {
        setForwardedClaims([]);
        return;
      }
      if (!silent) setForwardedClaimsLoading(true);
      try {
        if (!supabaseEnabled) {
          setForwardedClaims(dedupeForwardedClaims(readLocalWriterClaims()));
          return;
        }
        const resp = await sbFetch('/api/writer/claims');
        const { data, isJson } = await safeParseJsonResponse<{
          ok?: boolean;
          claims?: WriterClaimSubmission[];
        }>(resp);
        if (resp.ok && isJson && Array.isArray(data?.claims)) {
          setForwardedClaims(dedupeForwardedClaims(data.claims));
        }
      } catch {
        // ignore transient refresh errors
      } finally {
        if (!silent) setForwardedClaimsLoading(false);
      }
    },
    [currentUser, supabaseEnabled, sbFetch]
  );

  useEffect(() => {
    const unitStaff = currentUser?.role === 'admin' || currentUser?.role === 'user';
    if (!unitStaff) {
      setForwardedClaims([]);
      return;
    }
    void loadForwardedClaims(false);

    const handleSync = () => {
      void loadForwardedClaims(true);
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void loadForwardedClaims(true);
      }
    };

    window.addEventListener('cisf:writer-claims-updated', handleSync);
    window.addEventListener('focus', handleSync);
    document.addEventListener('visibilitychange', handleVisibility);

    let ch: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        ch = new BroadcastChannel('cisf-writer-claims');
        ch.onmessage = handleSync;
      } catch {
        ch = null;
      }
    }

    const pollId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadForwardedClaims(true);
      }
    }, 15000);

    return () => {
      window.removeEventListener('cisf:writer-claims-updated', handleSync);
      window.removeEventListener('focus', handleSync);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.clearInterval(pollId);
      if (ch) ch.close();
    };
  }, [currentUser, loadForwardedClaims]);

  const appendAudit = useCallback(
    (action: string, details: string, actorUsername?: string) => {
      const entry: AuditLogEntry = {
        timestamp: new Date().toISOString(),
        user: actorUsername || currentUser?.username || 'system',
        action,
        details,
        device: getDeviceId(),
      };
      setPersisted((prev) => {
        const nextLog = [entry, ...prev.auditLog].slice(0, 1000);
        if (!supabaseEnabled) savePersistedState({ auditLog: nextLog });
        return { ...prev, auditLog: nextLog };
      });
      if (supabaseEnabled && sbAccessTokenRef.current) {
        void sbFetch('/api/supabase/audit-log', {
          method: 'POST',
          body: JSON.stringify({ action, details, device: getDeviceId() }),
        }).catch(() => {});
      }
    },
    [currentUser?.username, supabaseEnabled, sbFetch]
  );

  const appendLoginHistory = useCallback(
    (username: string, success: boolean, reason: string) => {
      const entry: LoginHistoryEntry = {
        timestamp: new Date().toISOString(),
        username,
        success,
        reason,
        device: getDeviceId(),
      };
      setPersisted((prev) => {
        const nextHistory = [entry, ...prev.loginHistory].slice(0, 500);
        if (!supabaseEnabled) savePersistedState({ loginHistory: nextHistory });
        return { ...prev, loginHistory: nextHistory };
      });
    },
    [supabaseEnabled]
  );

  const writerWorkspace = useWriterWorkspace({
    enabled: currentUser?.role === 'writer',
    currentUser,
    supabaseEnabled,
    sbFetch,
    onLogAudit: appendAudit,
    onToast: addToast,
  });

  const hasUnsavedAuditDraft = React.useMemo(() => {
    if (!currentUser || (currentUser.role !== 'user' && currentUser.role !== 'admin')) {
      return false;
    }
    const textOnlyDraft: AuditDraft = { ...draft, files: [] };
    const serialized = JSON.stringify(textOnlyDraft);
    const baseline = JSON.stringify(INITIAL_DRAFT);
    const hasLocalContent = serialized !== baseline || draft.files.length > 0;
    if (!hasLocalContent) return false;
    if (!supabaseEnabled) return true;
    return serialized !== lastSyncedDraftJsonRef.current || draft.files.length > 0;
  }, [currentUser, draft, supabaseEnabled]);

  useEffect(() => {
    const shouldWarnUnload =
      (currentUser?.role === 'writer' && writerWorkspace.hasUnsavedChanges) ||
      ((currentUser?.role === 'user' || currentUser?.role === 'admin') && hasUnsavedAuditDraft) ||
      (currentUser?.role === 'admin' && activePage === 'adminSettings' && adminSettingsDirty);
    if (!shouldWarnUnload) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [
    currentUser?.role,
    writerWorkspace.hasUnsavedChanges,
    hasUnsavedAuditDraft,
    activePage,
    adminSettingsDirty,
  ]);

  const hydrateRatesInBackground = useCallback(async (accessToken: string) => {
    try {
      const resp = await fetch('/api/supabase/rates', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!resp.ok) return;
      const { data } = await safeParseJsonResponse<{ ok?: boolean; cghsMaster?: CghsRate[] }>(resp);
      if (sbAccessTokenRef.current !== accessToken) return;
      if (data && Array.isArray(data.cghsMaster)) {
        const masterRows = data.cghsMaster;
        setPersisted((prev) => ({
          ...prev,
          cghsMaster: masterRows,
        }));
      }
    } catch {
      // ignore non-fatal background rate sync error
    }
  }, []);

  const hydrateFromBootstrap = useCallback(
    async (
      accessToken: string,
      options?: { skipRates?: boolean }
    ): Promise<User | null> => {
      const bootUrl = options?.skipRates
        ? '/api/supabase/bootstrap?skipRates=1'
        : '/api/supabase/bootstrap';
      const bootResp = await fetch(bootUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!bootResp.ok) {
        return null;
      }
      const { data: parsedBoot, isJson } = await safeParseJsonResponse<{
        profile?: {
          id?: string;
          username: string;
          fullName: string;
          email: string;
          mobile?: string;
          role: 'admin' | 'user' | 'writer';
          status: 'active' | 'inactive' | 'pending' | 'rejected';
          cisfNo?: string;
          rank?: string;
          coy?: CoyName;
          contactConsent?: boolean;
          rejectionRemarks?: string | null;
          approvalHistory?: ApprovalHistoryRecord[];
          mustChangePassword?: boolean;
          registeredVia: 'self' | 'admin';
          reviewedAt?: string | null;
          reviewedBy?: string | null;
          lastLogin: string | null;
          createdAt: string;
        };
        bills?: BillRecord[];
        cghsMaster?: CghsRate[];
        medicalSynonyms?: MedicalSynonym[];
        ratesSkipped?: boolean;
        config?: Partial<SystemConfig> | null;
        importHistory?: ImportHistoryEntry[];
        users?: Array<{
          id?: string;
          username: string;
          fullName: string;
          email: string;
          mobile?: string;
          role: 'admin' | 'user' | 'writer';
          status: 'active' | 'inactive' | 'pending' | 'rejected';
          cisfNo?: string;
          rank?: string;
          coy?: CoyName;
          contactConsent?: boolean;
          rejectionRemarks?: string | null;
          approvalHistory?: ApprovalHistoryRecord[];
          mustChangePassword?: boolean;
          registeredVia: 'self' | 'admin';
          reviewedAt?: string | null;
          reviewedBy?: string | null;
          lastLogin: string | null;
          createdAt: string;
        }>;
        auditLog?: AuditLogEntry[];
        loginHistory?: LoginHistoryEntry[];
        savedDraft?: Partial<AuditDraft> | null;
      }>(bootResp);
      if (!isJson || !parsedBoot) return null;
      const boot = parsedBoot;

      if (!boot.profile || boot.profile.status !== 'active') return null;
      if (sbAccessTokenRef.current && sbAccessTokenRef.current !== accessToken) return null;

      setPersisted((prev) => ({
        ...prev,
        bills: Array.isArray(boot.bills) ? boot.bills : [],
        cghsMaster:
          !boot.ratesSkipped && Array.isArray(boot.cghsMaster)
            ? boot.cghsMaster
            : prev.cghsMaster,
        medicalSynonyms: Array.isArray(boot.medicalSynonyms)
          ? boot.medicalSynonyms
          : prev.medicalSynonyms,
        config: boot.config ? { ...prev.config, ...boot.config } : prev.config,
        importHistory: Array.isArray(boot.importHistory) ? boot.importHistory : [],
        users: Array.isArray(boot.users)
          ? boot.users.map((u) => ({
              ...u,
              passwordHash: '',
              mustChangePassword: Boolean(u.mustChangePassword),
              failedAttempts: 0,
              lockedUntil: null,
            }))
          : prev.users,
        auditLog: Array.isArray(boot.auditLog) ? boot.auditLog : [],
        loginHistory: Array.isArray(boot.loginHistory) ? boot.loginHistory : [],
      }));

      if (boot.profile.role !== 'writer') {
        const nextDraft: AuditDraft = boot.savedDraft
          ? { ...INITIAL_DRAFT, ...boot.savedDraft, files: [] }
          : INITIAL_DRAFT;
        lastSyncedDraftJsonRef.current = JSON.stringify(nextDraft);
        setDraft(nextDraft);
        if (boot.savedDraft) {
          setDraftSessionId((n) => n + 1);
        }
      }
      draftHydratedRef.current = true;
      setDraftSaveStatus('idle');

      return {
        id: boot.profile.id,
        username: boot.profile.username,
        passwordHash: '',
        fullName: boot.profile.fullName,
        email: boot.profile.email,
        mobile: boot.profile.mobile,
        role: boot.profile.role,
        status: boot.profile.status,
        cisfNo: boot.profile.cisfNo,
        rank: boot.profile.rank,
        coy: boot.profile.coy,
        contactConsent: boot.profile.contactConsent,
        rejectionRemarks: boot.profile.rejectionRemarks ?? null,
        approvalHistory: boot.profile.approvalHistory,
        mustChangePassword: Boolean(boot.profile.mustChangePassword),
        failedAttempts: 0,
        lockedUntil: null,
        lastLogin: boot.profile.lastLogin,
        registeredVia: boot.profile.registeredVia,
        reviewedAt: boot.profile.reviewedAt ?? null,
        reviewedBy: boot.profile.reviewedBy ?? null,
        createdAt: boot.profile.createdAt,
      };
    },
    []
  );

  // Detect Supabase backend status, initialize official persistent Supabase client, and restore session on reload
  useEffect(() => {
    getDeviceId();
    let hashRecoveryToken = '';
    if (typeof window !== 'undefined' && window.location.hash) {
      const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
      const hashType = hashParams.get('type');
      const hashToken = hashParams.get('access_token');
      if (hashType === 'recovery' && hashToken) {
        hashRecoveryToken = hashToken;
        recoveryTokenRef.current = hashToken;
        setRecoveryOpen(true);
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      }
    }

    let active = true;
    let authUnsubscribe: (() => void) | null = null;
    let serverSaidProd = false;

    const initBackendMode = async () => {
      try {
        const resp = await fetch('/api/supabase/status');
        if (resp.ok) {
          const { data: status, isJson } = await safeParseJsonResponse<{
            enabled?: boolean;
            isProduction?: boolean;
            keysSwapped?: boolean;
            anonIsSecretOnly?: boolean;
            missingEnvVars?: string[];
            url?: string;
            anonKey?: string;
            needsInitialAdmin?: boolean;
          }>(resp);
          if (status?.isProduction) {
            serverSaidProd = true;
            if (active) setServerProductionMode(true);
          }
          if (!isJson || !status) {
            if (active) {
              addToast(
                'Backend status returned an unexpected response. Running in offline local mode.',
                'warning'
              );
            }
          } else {
            if (active && status.keysSwapped) {
              addToast(
                'Supabase keys are swapped in Environment Variables: put sb_publishable_* (or anon key) in SUPABASE_ANON_KEY and sb_secret_* (or service_role key) in SUPABASE_SERVICE_ROLE_KEY.',
                'error'
              );
            } else if (active && status.anonIsSecretOnly) {
              addToast(
                'SUPABASE_ANON_KEY contains a secret/service_role key. Replace it with your Supabase anon/publishable key and redeploy.',
                'error'
              );
            }
          if (active && status.enabled) {
            purgeLocalAuthArtifacts();
            setSupabaseEnabled(true);
            setNeedsInitialAdmin(Boolean(status.needsInitialAdmin));

            const sb = getBrowserSupabaseClient(status.url, status.anonKey);
            sbClientRef.current = sb;

            if (sb) {
              const { data: authSub } = sb.auth.onAuthStateChange((event, session) => {
                if (!active) return;
                if (event === 'PASSWORD_RECOVERY' && session?.access_token) {
                  recoveryTokenRef.current = session.access_token;
                  setRecoveryOpen(true);
                } else if (event === 'TOKEN_REFRESHED' && session) {
                  sbAccessTokenRef.current = session.access_token;
                  sbRefreshTokenRef.current = session.refresh_token || '';
                  sbExpiresAtRef.current = session.expires_at || 0;
                } else if (event === 'SIGNED_OUT') {
                  sbAccessTokenRef.current = '';
                  sbRefreshTokenRef.current = '';
                  sbExpiresAtRef.current = 0;
                  draftHydratedRef.current = false;
                  setCurrentUser(null);
                }
              });
              authUnsubscribe = () => authSub.subscription.unsubscribe();

              if (!hashRecoveryToken) {
                const { data: sessionData } = await sb.auth.getSession();
                const existingSession = sessionData?.session;
                if (existingSession?.access_token) {
                  const token = existingSession.access_token;
                  sbAccessTokenRef.current = token;
                  sbRefreshTokenRef.current = existingSession.refresh_token || '';
                  sbExpiresAtRef.current = existingSession.expires_at || 0;

                  const ratesPromise = hydrateRatesInBackground(token);
                  const restoredUser = await hydrateFromBootstrap(token, { skipRates: true });
                  if (active && restoredUser) {
                    lastActivityRef.current = Date.now();
                    warningShownRef.current = false;
                    setCurrentUser(restoredUser);
                    const urlTarget =
                      typeof window !== 'undefined'
                        ? extractRequestedAppPageFromLocation(window.location)
                        : { requestedPage: null, isProtectedPathAttempt: false };
                    if (
                      urlTarget.requestedPage &&
                      isAuthorizedPageForUser(urlTarget.requestedPage, restoredUser)
                    ) {
                      setActivePage(urlTarget.requestedPage);
                    } else {
                      setActivePage(getDefaultPageForUser(restoredUser));
                      if (urlTarget.isProtectedPathAttempt && typeof window !== 'undefined') {
                        window.history.replaceState({}, '', '/');
                        addToast('Access denied. You are not authorized to access that route.', 'error');
                      }
                    }
                    setAuthChecking(false);
                    if (restoredUser.role !== 'writer') {
                      void ratesPromise;
                    }
                    return;
                  }
                  // Stale/invalid session token: sign out cleanly
                  await sb.auth.signOut().catch(() => {});
                  sbAccessTokenRef.current = '';
                  sbRefreshTokenRef.current = '';
                  sbExpiresAtRef.current = 0;
                }
              }
            }

            if (active && typeof window !== 'undefined' && !isClaimStatusRouteActive()) {
              const urlTarget = extractRequestedAppPageFromLocation(window.location);
              if (urlTarget.isProtectedPathAttempt) {
                window.history.replaceState({}, '', '/');
              }
            }
            if (active) setAuthChecking(false);
            return;
          } else if (active && !status.keysSwapped && !status.anonIsSecretOnly) {
            if (import.meta.env.PROD || status.isProduction) {
              purgeLocalAuthArtifacts();
            }
            const missingList =
              Array.isArray(status.missingEnvVars) && status.missingEnvVars.length > 0
                ? status.missingEnvVars.join(', ')
                : 'SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY';
            addToast(
              `Supabase backend is not configured yet. Missing Environment Variables: ${missingList}. Add them in Vercel Project Settings -> Environment Variables (Production & Preview) and Redeploy.`,
              'error'
            );
          }
          }
        } else if (active) {
          if (import.meta.env.PROD) {
            purgeLocalAuthArtifacts();
          }
          addToast(
            `Backend API unreachable (/api/supabase/status returned HTTP ${resp.status}). Ensure serverless API routes are deployed.`,
            'error'
          );
        }
      } catch {
        if (active) {
          if (import.meta.env.PROD) {
            purgeLocalAuthArtifacts();
          }
          addToast(
            import.meta.env.PROD
              ? 'Unable to reach authentication backend (/api/supabase/status). Local fallback is disabled in production.'
              : 'Unable to reach backend API (/api/supabase/status). Running in offline local mode.',
            'error'
          );
        }
      }
      if (!active) return;
      if (import.meta.env.PROD || serverSaidProd) {
        clearRememberedSession();
        purgeLocalAuthArtifacts();
        setAuthChecking(false);
        return;
      }
      const remembered = getRememberedUsername();
      if (remembered) {
        const found = persisted.users.find(
          (u) => u.username.toLowerCase() === remembered.toLowerCase() && u.status === 'active'
        );
        if (found) {
          const updatedUser: User = { ...found, lastLogin: new Date().toISOString() };
          setPersisted((prev) => {
            const nextUsers = prev.users.map((u) =>
              u.username === found.username ? updatedUser : u
            );
            savePersistedState({ users: nextUsers });
            return { ...prev, users: nextUsers };
          });
          setCurrentUser(updatedUser);
          const urlTarget =
            typeof window !== 'undefined'
              ? extractRequestedAppPageFromLocation(window.location)
              : { requestedPage: null, isProtectedPathAttempt: false };
          if (
            urlTarget.requestedPage &&
            isAuthorizedPageForUser(urlTarget.requestedPage, updatedUser)
          ) {
            setActivePage(urlTarget.requestedPage);
          } else {
            setActivePage(getDefaultPageForUser(updatedUser));
            if (urlTarget.isProtectedPathAttempt && typeof window !== 'undefined') {
              window.history.replaceState({}, '', '/');
              addToast('Access denied. You are not authorized to access that route.', 'error');
            }
          }
          lastActivityRef.current = Date.now();
          appendAudit('AUTO_LOGIN', `Auto-login for ${found.username}`, found.username);
        } else {
          clearRememberedSession();
        }
      } else if (typeof window !== 'undefined' && !isClaimStatusRouteActive()) {
        const urlTarget = extractRequestedAppPageFromLocation(window.location);
        if (urlTarget.isProtectedPathAttempt) {
          window.history.replaceState({}, '', '/');
        }
      }
      setAuthChecking(false);
    };

    void initBackendMode();
    return () => {
      active = false;
      if (authUnsubscribe) authUnsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const performLogout = useCallback(
    (forced = false) => {
      if (currentUser) {
        appendAudit(
          'LOGOUT',
          `User ${currentUser.username} signed out${forced ? ' (session expired)' : ''}`,
          currentUser.username
        );
        if (!supabaseEnabled) {
          appendLoginHistory(
            currentUser.username,
            true,
            forced ? 'Session expired' : 'User logout'
          );
        }
      }
      if (sbClientRef.current) {
        void sbClientRef.current.auth.signOut().catch(() => {});
      }
      sbAccessTokenRef.current = '';
      sbRefreshTokenRef.current = '';
      sbExpiresAtRef.current = 0;
      draftHydratedRef.current = false;
      setDraftSaveStatus('idle');
      clearRememberedSession();
      setCurrentUser(null);
      setForwardedClaims([]);
      if (supabaseEnabled) {
        setPersisted((prev) => ({
          ...prev,
          bills: [],
          users: [],
          auditLog: [],
          loginHistory: [],
          importHistory: [],
          cghsMaster: [],
        }));
      }
      lastSyncedDraftJsonRef.current = JSON.stringify(INITIAL_DRAFT);
      setDraft(INITIAL_DRAFT);
      setDraftSessionId((n) => n + 1);
      setWardCalcDraft(INITIAL_WARD_CALCULATOR_DRAFT);
      setForwardedStatusDeepLink({ filter: 'All', key: 0 });
      setUserMgmtStatusDeepLink({ filter: 'all', key: 0 });
      setAdminSettingsDirty(false);
      setPendingAdminLeaveNav(null);
      setPendingDiscardBillLoadId(null);
      setPendingRememberMe(false);
      setSessionWarningOpen(false);
      setLogoutConfirmOpen(false);
      setChangePwdOpen(false);
      setForgotOpen(false);
      warningShownRef.current = false;
      setActivePage('dashboard');
      addToast(
        forced ? 'Session expired due to inactivity.' : 'Signed out successfully.',
        forced ? 'warning' : 'info'
      );
    },
    [currentUser, supabaseEnabled, appendAudit, appendLoginHistory, addToast]
  );

  const requestLogout = useCallback(() => {
    if (
      currentUser?.role === 'admin' &&
      activePage === 'adminSettings' &&
      adminSettingsDirty
    ) {
      setPendingAdminLeaveNav('logout');
      return;
    }
    if (
      (currentUser?.role === 'writer' && writerWorkspace.hasUnsavedChanges) ||
      ((currentUser?.role === 'user' || currentUser?.role === 'admin') && hasUnsavedAuditDraft)
    ) {
      setLogoutConfirmOpen(true);
      return;
    }
    performLogout(false);
  }, [
    currentUser?.role,
    activePage,
    adminSettingsDirty,
    writerWorkspace.hasUnsavedChanges,
    hasUnsavedAuditDraft,
    performLogout,
  ]);

  const persistDraftWithRetry = useCallback(
    async (draftPayload: AuditDraft): Promise<boolean> => {
      if (!supabaseEnabled || !currentUser || !sbAccessTokenRef.current) return false;
      if (draftSavingInFlightRef.current) return false;
      draftSavingInFlightRef.current = true;
      setDraftSaveStatus('saving');

      const textOnlyDraft: AuditDraft = { ...draftPayload, files: [] };

      const attemptSave = async (): Promise<boolean> => {
        try {
          const resp = await sbFetch('/api/supabase/draft', {
            method: 'PUT',
            body: JSON.stringify({ draft: textOnlyDraft }),
          });
          return resp.ok;
        } catch {
          return false;
        }
      };

      try {
        let ok = await attemptSave();
        if (!ok) {
          await new Promise((r) => window.setTimeout(r, 1500));
          ok = await attemptSave();
        }
        if (ok) {
          lastSyncedDraftJsonRef.current = JSON.stringify(textOnlyDraft);
        }
        setDraftSaveStatus(ok ? 'saved' : 'error');
        return ok;
      } finally {
        draftSavingInFlightRef.current = false;
      }
    },
    [supabaseEnabled, currentUser, sbFetch]
  );

  const handleSaveDraftManual = useCallback(async (): Promise<boolean> => {
    if (!supabaseEnabled || !currentUser) return false;
    const ok = await persistDraftWithRetry(draft);
    if (ok) {
      addToast('Saved successfully.', 'success');
    } else {
      addToast('Unable to save. Please retry.', 'error');
    }
    return ok;
  }, [supabaseEnabled, currentUser, draft, persistDraftWithRetry, addToast]);

  // Auto-save active work draft text & audit data to Supabase across sessions (never images)
  useEffect(() => {
    if (!supabaseEnabled || !currentUser || !draftHydratedRef.current || !sbAccessTokenRef.current) {
      return;
    }
    const textOnlyDraft: AuditDraft = { ...draft, files: [] };
    const serialized = JSON.stringify(textOnlyDraft);
    if (serialized === lastSyncedDraftJsonRef.current) {
      return;
    }
    const timer = window.setTimeout(() => {
      void persistDraftWithRetry(textOnlyDraft);
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [draft, supabaseEnabled, currentUser, persistDraftWithRetry]);

  // Activity listeners and session expiry timer
  useEffect(() => {
    if (!currentUser) return;

    const resetActivity = () => {
      if (!warningShownRef.current) {
        lastActivityRef.current = Date.now();
      }
    };

    const events = ['click', 'keydown', 'mousemove', 'scroll'] as const;
    events.forEach((evt) => window.addEventListener(evt, resetActivity));

    const timeoutMs = Math.max(5, persisted.config.sessionTimeout || 30) * 60 * 1000;
    const interval = window.setInterval(() => {
      const elapsed = Date.now() - lastActivityRef.current;
      const remaining = Math.max(0, timeoutMs - elapsed);
      const mins = Math.floor(remaining / 60000);
      const secs = Math.floor((remaining % 60000) / 1000);
      setSessionRemainingStr(`${mins}:${secs.toString().padStart(2, '0')}`);

      if (remaining <= 60000 && remaining > 0) {
        warningShownRef.current = true;
        setSessionWarningOpen(true);
        setWarningCountdown(Math.ceil(remaining / 1000));
      }

      if (remaining <= 0) {
        window.clearInterval(interval);
        performLogout(true);
      }
    }, 1000);

    return () => {
      events.forEach((evt) => window.removeEventListener(evt, resetActivity));
      window.clearInterval(interval);
    };
  }, [currentUser, persisted.config.sessionTimeout, performLogout]);

  const extendSession = () => {
    lastActivityRef.current = Date.now();
    warningShownRef.current = false;
    setSessionWarningOpen(false);
    addToast('Session extended.', 'success');
  };

  // ---------- AUTH HANDLERS ----------
  const handleLogin = async (
    username: string,
    password: string,
    rememberMe: boolean,
    loginMode?: 'admin' | 'user' | 'writer'
  ): Promise<{
    ok: boolean;
    error?: string;
    lockedMessage?: string;
    registrationStatus?: 'pending' | 'rejected';
    rejectionReason?: string;
  }> => {
    if (loginMode !== 'admin' && loginMode !== 'user' && loginMode !== 'writer') {
      return { ok: false, error: PORTAL_ACCESS_DENIED_ERROR };
    }

    if (supabaseEnabled) {
      try {
        const resp = await fetch('/api/supabase/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            identifier: username.trim(),
            password,
            device: getDeviceId(),
            loginMode,
          }),
        });
        const { data: parsedData, rawText, isJson } = await safeParseJsonResponse<{
          accessToken?: string;
          refreshToken?: string;
          expiresAt?: number;
          user?: {
            id?: string;
            username: string;
            fullName: string;
            email: string;
            mobile?: string;
            role: 'admin' | 'user' | 'writer';
            status: 'active' | 'inactive' | 'pending' | 'rejected';
            cisfNo?: string;
            rank?: string;
            coy?: CoyName;
            contactConsent?: boolean;
            rejectionRemarks?: string | null;
            approvalHistory?: ApprovalHistoryRecord[];
            registeredVia: 'self' | 'admin';
            lastLogin: string | null;
            createdAt: string;
          };
          error?: string;
          code?: string;
          registrationStatus?: 'pending' | 'rejected';
          rejectionReason?: string;
        }>(resp);
        const data = parsedData ?? {};
        if (!resp.ok || !isJson || !data.accessToken || !data.user) {
          const registrationStatus =
            (loginMode === 'user' || loginMode === 'writer') &&
            (data.registrationStatus === 'pending' ||
              data.registrationStatus === 'rejected' ||
              data.code === 'PENDING_APPROVAL' ||
              data.code === 'WRITER_PENDING_APPROVAL' ||
              data.code === 'ACCOUNT_REJECTED' ||
              data.code === 'WRITER_REJECTED')
              ? data.registrationStatus === 'pending' ||
                data.code === 'PENDING_APPROVAL' ||
                data.code === 'WRITER_PENDING_APPROVAL'
                ? ('pending' as const)
                : ('rejected' as const)
              : undefined;
          const rejectionReason =
            registrationStatus === 'rejected' &&
            typeof data.rejectionReason === 'string' &&
            data.rejectionReason.trim()
              ? data.rejectionReason.trim()
              : undefined;

          return {
            ok: false,
            error:
              registrationStatus === 'pending'
                ? REGISTRATION_PENDING_MESSAGE
                : registrationStatus === 'rejected'
                  ? REGISTRATION_REJECTED_MESSAGE
                  : extractSafeApiError(
                      resp,
                      data,
                      rawText,
                      'Invalid email/username or password.'
                    ),
            ...(registrationStatus ? { registrationStatus } : {}),
            ...(rejectionReason ? { rejectionReason } : {}),
          };
        }

        if (!isRoleAllowedOnLoginPortal(data.user.role, loginMode)) {
          sbAccessTokenRef.current = '';
          sbRefreshTokenRef.current = '';
          sbExpiresAtRef.current = 0;
          if (sbClientRef.current) {
            void sbClientRef.current.auth.signOut().catch(() => {});
          }
          return {
            ok: false,
            error: PORTAL_ACCESS_DENIED_ERROR,
          };
        }

        if (data.user.status !== 'active') {
          sbAccessTokenRef.current = '';
          sbRefreshTokenRef.current = '';
          sbExpiresAtRef.current = 0;
          if (sbClientRef.current) {
            void sbClientRef.current.auth.signOut().catch(() => {});
          }
          const isUserOrWriter =
            (loginMode === 'user' && data.user.role === 'user') ||
            (loginMode === 'writer' && data.user.role === 'writer');
          if (isUserOrWriter && data.user.status === 'pending') {
            return {
              ok: false,
              error: REGISTRATION_PENDING_MESSAGE,
              registrationStatus: 'pending',
            };
          }
          if (isUserOrWriter && data.user.status === 'rejected') {
            const reason =
              (typeof data.user.rejectionRemarks === 'string' &&
                data.user.rejectionRemarks.trim()) ||
              [...(data.user.approvalHistory || [])]
                .reverse()
                .find((h) => h.decision === 'rejected' && h.remarks?.trim())
                ?.remarks?.trim() ||
              undefined;
            return {
              ok: false,
              error: REGISTRATION_REJECTED_MESSAGE,
              registrationStatus: 'rejected',
              ...(reason ? { rejectionReason: reason } : {}),
            };
          }
          if (data.user.role === 'writer') {
            return {
              ok: false,
              error: 'Your Writer Account is currently inactive. Please contact your Unit Administration.',
            };
          }
          return {
            ok: false,
            error: 'Your account has been deactivated by an Administrator.',
          };
        }

        const accessToken = data.accessToken;
        sbAccessTokenRef.current = accessToken;
        sbRefreshTokenRef.current = data.refreshToken || '';
        sbExpiresAtRef.current = data.expiresAt || 0;

        const loggedUser: User = {
          id: data.user.id,
          username: data.user.username,
          passwordHash: '',
          fullName: data.user.fullName,
          email: data.user.email,
          mobile: data.user.mobile,
          role: data.user.role,
          status: data.user.status,
          cisfNo: data.user.cisfNo,
          rank: data.user.rank,
          coy: data.user.coy,
          contactConsent: data.user.contactConsent,
          rejectionRemarks: data.user.rejectionRemarks ?? null,
          approvalHistory: data.user.approvalHistory,
          mustChangePassword: false,
          failedAttempts: 0,
          lockedUntil: null,
          lastLogin: data.user.lastLogin,
          registeredVia: data.user.registeredVia,
          createdAt: data.user.createdAt,
        };

        lastActivityRef.current = Date.now();
        warningShownRef.current = false;
        setCurrentUser(loggedUser);
        setActivePage(getDefaultPageForUser(loggedUser));
        if (typeof window !== 'undefined' && window.location.pathname !== '/') {
          window.history.replaceState({}, '', '/');
        }
        addToast(`Welcome back, ${loggedUser.fullName}!`, 'success');

        // Persist client session & hydrate workspace/rates concurrently without blocking redirect
        if (sbClientRef.current && data.refreshToken) {
          void sbClientRef.current.auth
            .setSession({
              access_token: accessToken,
              refresh_token: data.refreshToken,
            })
            .catch(() => {});
        }

        void hydrateFromBootstrap(accessToken, { skipRates: true }).then((hydratedUser) => {
          if (sbAccessTokenRef.current !== accessToken) return;
          if (hydratedUser) {
            if (!isRoleAllowedOnLoginPortal(hydratedUser.role, loginMode)) {
              if (sbClientRef.current) {
                void sbClientRef.current.auth.signOut().catch(() => {});
              }
              sbAccessTokenRef.current = '';
              sbRefreshTokenRef.current = '';
              sbExpiresAtRef.current = 0;
              setCurrentUser(null);
              addToast(PORTAL_ACCESS_DENIED_ERROR, 'error');
              return;
            }
            setCurrentUser((prev) => (prev ? { ...prev, ...hydratedUser } : hydratedUser));
          }
        });
        if (loggedUser.role !== 'writer') {
          void hydrateRatesInBackground(accessToken);
        }

        return { ok: true };
      } catch {
        return { ok: false, error: 'Unable to connect to authentication server.' };
      }
    }
    if (import.meta.env.PROD || serverProductionMode) {
      return {
        ok: false,
        error: 'Authentication backend is unavailable. Local fallback login is disabled in production.',
      };
    }
    const user = persisted.users.find(
      (u) =>
        u.username.toLowerCase() === username.toLowerCase() ||
        (u.email && u.email.toLowerCase() === username.toLowerCase())
    );

    if (!user) {
      appendLoginHistory(username, false, 'User not found');
      return { ok: false, error: 'Invalid username or password.' };
    }

    if (user.lockedUntil && new Date(user.lockedUntil) > new Date()) {
      const remainingMins = Math.ceil(
        (new Date(user.lockedUntil).getTime() - Date.now()) / 60000
      );
      appendLoginHistory(username, false, 'Account locked');
      return {
        ok: false,
        lockedMessage: `Account locked due to too many failed attempts. Try again in ${remainingMins} minute(s).`,
      };
    }

    const valid = await verifyPassword(password, user.passwordHash);
    if (!valid) {
      const nextAttempts = (user.failedAttempts || 0) + 1;
      const maxAttempts = persisted.config.maxAttempts || 5;
      const lockoutMins = persisted.config.lockoutDuration || 15;

      if (nextAttempts >= maxAttempts) {
        const lockedUntil = new Date(Date.now() + lockoutMins * 60000).toISOString();
        setPersisted((prev) => {
          const nextUsers = prev.users.map((u) =>
            u.username === user.username
              ? { ...u, failedAttempts: 0, lockedUntil }
              : u
          );
          savePersistedState({ users: nextUsers });
          return { ...prev, users: nextUsers };
        });
        appendLoginHistory(
          username,
          false,
          `Account locked (${maxAttempts} failed attempts)`
        );
        return {
          ok: false,
          lockedMessage: `Account locked for ${lockoutMins} minutes due to ${maxAttempts} failed attempts.`,
        };
      } else {
        setPersisted((prev) => {
          const nextUsers = prev.users.map((u) =>
            u.username === user.username ? { ...u, failedAttempts: nextAttempts } : u
          );
          savePersistedState({ users: nextUsers });
          return { ...prev, users: nextUsers };
        });
        appendLoginHistory(username, false, `Wrong password (attempt ${nextAttempts})`);
        return {
          ok: false,
          error: `Invalid password. ${maxAttempts - nextAttempts} attempt(s) remaining.`,
        };
      }
    }

    // Strict 1:1 portal role check AFTER credential verification and BEFORE status disclosures
    if (!isRoleAllowedOnLoginPortal(user.role, loginMode)) {
      appendLoginHistory(username, false, `Unauthorized portal login attempt (${user.role} -> ${loginMode})`);
      appendAudit(
        'ACCESS_DENIED',
        `Blocked ${user.role} account ${user.username} from signing in via ${loginMode} login portal`,
        user.username
      );
      return { ok: false, error: PORTAL_ACCESS_DENIED_ERROR };
    }

    if (user.status !== 'active') {
      const reasonLabel =
        user.status === 'pending'
          ? 'Pending approval'
          : user.status === 'rejected'
            ? 'Registration rejected'
            : 'Account inactive';
      appendLoginHistory(username, false, reasonLabel);
      const isUserOrWriter =
        (loginMode === 'user' && user.role === 'user') ||
        (loginMode === 'writer' && user.role === 'writer');
      if (isUserOrWriter && user.status === 'pending') {
        return {
          ok: false,
          error: REGISTRATION_PENDING_MESSAGE,
          registrationStatus: 'pending',
        };
      }
      if (isUserOrWriter && user.status === 'rejected') {
        const existingReason =
          (typeof user.rejectionRemarks === 'string' && user.rejectionRemarks.trim()) ||
          [...(user.approvalHistory || [])]
            .reverse()
            .find((h) => h.decision === 'rejected' && h.remarks?.trim())
            ?.remarks?.trim() ||
          undefined;
        return {
          ok: false,
          error: REGISTRATION_REJECTED_MESSAGE,
          registrationStatus: 'rejected',
          ...(existingReason ? { rejectionReason: existingReason } : {}),
        };
      }
      if (user.role === 'writer') {
        return {
          ok: false,
          error: 'Your Writer Account is currently inactive. Please contact your Unit Administration.',
        };
      }
      return {
        ok: false,
        error: 'Account is deactivated. Contact administrator.',
      };
    }

    const loggedInUser: User = {
      ...user,
      failedAttempts: 0,
      lockedUntil: null,
      lastLogin: new Date().toISOString(),
    };

    setPersisted((prev) => {
      const nextUsers = prev.users.map((u) =>
        u.username === user.username ? loggedInUser : u
      );
      savePersistedState({ users: nextUsers });
      return { ...prev, users: nextUsers };
    });

    appendLoginHistory(user.username, true, 'Success');
    appendAudit('LOGIN_SUCCESS', `${user.role} ${user.username} signed in`, user.username);

    lastActivityRef.current = Date.now();
    warningShownRef.current = false;
    setCurrentUser(loggedInUser);
    setActivePage(getDefaultPageForUser(loggedInUser));
    if (typeof window !== 'undefined' && window.location.pathname !== '/') {
      window.history.replaceState({}, '', '/');
    }

    if (loggedInUser.mustChangePassword) {
      setPendingRememberMe(rememberMe);
    } else if (rememberMe) {
      saveRememberedSession(loggedInUser.username);
    }

    addToast(`Welcome, ${loggedInUser.fullName}!`, 'success');
    return { ok: true };
  };

  const handleFirstPasswordChange = async (
    newPassword: string
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!currentUser) return { ok: false, error: 'No active session.' };
    if (supabaseEnabled) {
      try {
        const resp = await sbFetch('/api/supabase/auth/first-password-change', {
          method: 'POST',
          body: JSON.stringify({ newPassword }),
        });
        const { data, rawText, isJson } = await safeParseJsonResponse<{
          ok?: boolean;
          error?: string;
        }>(resp);
        if (!resp.ok || !isJson) {
          return {
            ok: false,
            error: extractSafeApiError(
              resp,
              data,
              rawText,
              'Failed to update password in Supabase Auth.'
            ),
          };
        }
        setCurrentUser((prev) => (prev ? { ...prev, mustChangePassword: false } : prev));
        addToast('Password updated in Supabase Auth successfully.', 'success');
        return { ok: true };
      } catch {
        return { ok: false, error: 'Network error while updating password.' };
      }
    }
    const newHash = await hashPassword(newPassword);
    const updatedUser: User = {
      ...currentUser,
      passwordHash: newHash,
      mustChangePassword: false,
      lastPasswordChange: new Date().toISOString(),
    };

    setPersisted((prev) => {
      const nextUsers = prev.users.map((u) =>
        u.username === currentUser.username ? updatedUser : u
      );
      savePersistedState({ users: nextUsers });
      return { ...prev, users: nextUsers };
    });

    setCurrentUser(updatedUser);
    if (pendingRememberMe) {
      saveRememberedSession(updatedUser.username);
      setPendingRememberMe(false);
    }
    appendAudit(
      'PASSWORD_CHANGE',
      `User ${updatedUser.username} completed initial password change`,
      updatedUser.username
    );
    addToast('Password updated successfully.', 'success');
    return { ok: true };
  };

  const handleChangeOwnPassword = async (
    currentPassword: string,
    newPassword: string
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!currentUser) return { ok: false, error: 'No active session.' };
    if (supabaseEnabled) {
      try {
        const resp = await sbFetch('/api/supabase/auth/change-password', {
          method: 'POST',
          body: JSON.stringify({ currentPassword, newPassword }),
        });
        const { data: parsedData, rawText, isJson } = await safeParseJsonResponse<{
          ok?: boolean;
          accessToken?: string;
          refreshToken?: string;
          expiresAt?: number;
          error?: string;
        }>(resp);
        const data = parsedData ?? {};
        if (!resp.ok || !isJson) {
          return {
            ok: false,
            error: extractSafeApiError(resp, data, rawText, 'Could not update password.'),
          };
        }
        if (data.accessToken) {
          sbAccessTokenRef.current = data.accessToken;
          sbRefreshTokenRef.current = data.refreshToken || '';
          sbExpiresAtRef.current = data.expiresAt || 0;
          if (sbClientRef.current && data.refreshToken) {
            await sbClientRef.current.auth
              .setSession({
                access_token: data.accessToken,
                refresh_token: data.refreshToken,
              })
              .catch(() => {});
          }
        }
        addToast('Password updated permanently in Supabase Auth.', 'success');
        return { ok: true };
      } catch {
        return { ok: false, error: 'Network error while updating password.' };
      }
    }
    const valid = await verifyPassword(currentPassword, currentUser.passwordHash);
    if (!valid) {
      return { ok: false, error: 'Current password is incorrect.' };
    }
    const newHash = await hashPassword(newPassword);
    const updatedUser: User = {
      ...currentUser,
      passwordHash: newHash,
      mustChangePassword: false,
      lastPasswordChange: new Date().toISOString(),
    };

    setPersisted((prev) => {
      const nextUsers = prev.users.map((u) =>
        u.username === currentUser.username ? updatedUser : u
      );
      savePersistedState({ users: nextUsers });
      return { ...prev, users: nextUsers };
    });
    setCurrentUser(updatedUser);
    appendAudit(
      'PASSWORD_CHANGE',
      `User ${updatedUser.username} changed password`,
      updatedUser.username
    );
    addToast('Password updated successfully.', 'success');
    return { ok: true };
  };

  const handleSelfDeleteAccount = async (
    payload: SelfDeleteAccountPayload
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!currentUser) return { ok: false, error: 'No active session.' };
    if (currentUser.role !== 'user' && currentUser.role !== 'writer') {
      appendAudit('ACCESS_DENIED', 'Administrator attempted restricted self-account deletion');
      return {
        ok: false,
        error: 'Administrator accounts cannot be self-deleted through user account settings.',
      };
    }
    if (!payload.acknowledged) {
      return { ok: false, error: 'Please acknowledge the account deletion conditions first.' };
    }
    if (payload.confirmText.trim() !== 'DELETE') {
      return { ok: false, error: 'Please type DELETE in capital letters to confirm.' };
    }
    if (!payload.currentPassword) {
      return { ok: false, error: 'Current password verification is required.' };
    }

    const wasWriter = currentUser.role === 'writer';

    if (supabaseEnabled) {
      try {
        const resp = await sbFetch('/api/supabase/auth/self-delete', {
          method: 'POST',
          body: JSON.stringify({
            currentPassword: payload.currentPassword,
            confirmText: payload.confirmText.trim(),
            acknowledged: payload.acknowledged,
          }),
        });
        const { data, rawText, isJson } = await safeParseJsonResponse<{
          ok?: boolean;
          deleted?: boolean;
          error?: string;
        }>(resp);
        if (!resp.ok || !isJson || (!data?.ok && !data?.deleted)) {
          return {
            ok: false,
            error: extractSafeApiError(resp, data, rawText, 'Unable to delete account.'),
          };
        }

        if (sbClientRef.current) {
          void sbClientRef.current.auth.signOut().catch(() => {});
        }
        sbAccessTokenRef.current = '';
        sbRefreshTokenRef.current = '';
        sbExpiresAtRef.current = 0;
        draftHydratedRef.current = false;
        setDraftSaveStatus('idle');
        clearRememberedSession();
        purgeLocalAuthArtifacts();
        setCurrentUser(null);
        setForwardedClaims([]);
        setPersisted((prev) => ({
          ...prev,
          bills: [],
          users: [],
          auditLog: [],
          loginHistory: [],
          importHistory: [],
          cghsMaster: [],
        }));
        lastSyncedDraftJsonRef.current = JSON.stringify(INITIAL_DRAFT);
        setDraft(INITIAL_DRAFT);
        setDraftSessionId((n) => n + 1);
        setSessionWarningOpen(false);
        setLogoutConfirmOpen(false);
        setChangePwdOpen(false);
        setForgotOpen(false);
        warningShownRef.current = false;
        setActivePage('dashboard');
        if (wasWriter) {
          notifyWriterContactsUpdated();
        }
        addToast(
          'Your account has been deleted and login access has been permanently revoked.',
          'success'
        );
        return { ok: true };
      } catch {
        return { ok: false, error: 'Network error while processing account deletion.' };
      }
    }

    // Offline local mode parity (preserves all official bills, writer_claims, and audit history)
    const validPassword = await verifyPassword(payload.currentPassword, currentUser.passwordHash);
    if (!validPassword) {
      return { ok: false, error: 'Current password verification failed.' };
    }

    const deletedUsername = currentUser.username;
    const deletedRole = currentUser.role;
    const deletedCoy = currentUser.coy ? String(currentUser.coy) : '';

    setPersisted((prev) => {
      const nextUsers = prev.users.filter(
        (u) => u.username.toLowerCase() !== deletedUsername.toLowerCase()
      );
      savePersistedState({ users: nextUsers });
      return { ...prev, users: nextUsers };
    });

    appendAudit(
      'SELF_ACCOUNT_DELETE',
      `Account ${deletedUsername} (${deletedRole}${deletedCoy ? ` · ${deletedCoy}` : ''}) permanently self-deleted`,
      deletedUsername
    );
    clearRememberedSession();
    setCurrentUser(null);
    setForwardedClaims([]);
    lastSyncedDraftJsonRef.current = JSON.stringify(INITIAL_DRAFT);
    setDraft(INITIAL_DRAFT);
    setDraftSessionId((n) => n + 1);
    setWardCalcDraft(INITIAL_WARD_CALCULATOR_DRAFT);
    setForwardedStatusDeepLink({ filter: 'All', key: 0 });
    setPendingDiscardBillLoadId(null);
    setSessionWarningOpen(false);
    setLogoutConfirmOpen(false);
    setChangePwdOpen(false);
    setForgotOpen(false);
    warningShownRef.current = false;
    setActivePage('dashboard');
    if (wasWriter) {
      notifyWriterContactsUpdated();
    }
    addToast(
      'Your account has been deleted and login access has been permanently revoked.',
      'success'
    );
    return { ok: true };
  };

  const handleVerifyForgotMobile = async (
    identifier: string,
    mobile: string
  ): Promise<{
    ok: boolean;
    resetToken?: string;
    username?: string;
    message?: string;
    error?: string;
  }> => {
    try {
      const resp = await fetch('/api/supabase/auth/forgot/verify-mobile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier, mobile }),
      });
      const { data: parsedData, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        resetToken?: string;
        username?: string;
        message?: string;
        error?: string;
      }>(resp);
      const data = parsedData ?? {};
      if (!resp.ok || !isJson || !data.resetToken) {
        return {
          ok: false,
          error: extractSafeApiError(
            resp,
            data,
            rawText,
            'Could not verify registered mobile number.'
          ),
        };
      }
      addToast(data.message || 'Registered mobile verified.', 'success');
      return {
        ok: true,
        resetToken: data.resetToken,
        username: data.username,
        message: data.message,
      };
    } catch {
      return { ok: false, error: 'Network error while verifying mobile number.' };
    }
  };

  const handleRecoveryUpdatePassword = async (
    newPassword: string
  ): Promise<{ ok: boolean; error?: string }> => {
    const token = recoveryTokenRef.current;
    if (!token) {
      return { ok: false, error: 'Recovery link expired. Please request a new reset.' };
    }
    try {
      const resp = await fetch('/api/supabase/auth/recovery-update-password', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ newPassword }),
      });
      const { data: parsedData, rawText, isJson } = await safeParseJsonResponse<{
        message?: string;
        error?: string;
      }>(resp);
      const data = parsedData ?? {};
      if (!resp.ok || !isJson) {
        return {
          ok: false,
          error: extractSafeApiError(resp, data, rawText, 'Failed to update password.'),
        };
      }
      recoveryTokenRef.current = '';
      addToast(data.message || 'Password updated successfully. You can now sign in.', 'success');
      return { ok: true };
    } catch {
      return { ok: false, error: 'Network error while updating password.' };
    }
  };

  const handleResetForgotPassword = async (payload: {
    identifier: string;
    mobile: string;
    resetToken: string;
    newPassword: string;
  }): Promise<{ ok: boolean; error?: string }> => {
    try {
      const resp = await fetch('/api/supabase/auth/forgot/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const { data: parsedData, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        message?: string;
        error?: string;
      }>(resp);
      const data = parsedData ?? {};
      if (!resp.ok || !isJson) {
        return {
          ok: false,
          error: extractSafeApiError(resp, data, rawText, 'Password reset failed.'),
        };
      }
      addToast(data.message || 'Password reset successfully. You can now sign in.', 'success');
      return { ok: true };
    } catch {
      return { ok: false, error: 'Network error while resetting password.' };
    }
  };

  const fetchAdminRecoveryJson = async <T extends Record<string, unknown>>(
    url: string,
    bodyPayload: Record<string, unknown>
  ) => {
    const attemptFetch = async () => {
      const resp = await fetch(url, {
        method: 'POST',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(bodyPayload),
      });
      const parsed = await safeParseJsonResponse<
        T & {
          ok?: boolean;
          message?: string;
          error?: string;
          code?: string;
        }
      >(resp);
      return { resp, ...parsed };
    };

    const first = await attemptFetch();
    if (!first.isJson && isProxyWarmupHtml(first.rawText)) {
      await new Promise((resolve) => window.setTimeout(resolve, 1200));
      return await attemptFetch();
    }
    return first;
  };

  const handleRequestAdminRecoveryOtp = async (
    email: string
  ): Promise<AdminRecoveryOtpRequestResult> => {
    try {
      const { resp, data: parsedData, rawText, isJson } = await fetchAdminRecoveryJson<{
        challengeId?: string;
        maskedEmail?: string;
        otpExpiresAt?: string;
        resendAvailableAt?: string;
        otpTtlSeconds?: number;
        resendCooldownSeconds?: number;
        locked?: boolean;
        lockedUntil?: string | null;
        retryAfterSec?: number;
      }>('/api/supabase/auth/forgot/admin/request-otp', { email });
      const data = parsedData ?? {};
      if (!resp.ok || !isJson) {
        return {
          ok: false,
          code: data.code,
          locked: Boolean(data.locked || data.code === 'RECOVERY_LOCKED'),
          lockedUntil: data.lockedUntil ?? null,
          retryAfterSec: data.retryAfterSec,
          resendAvailableAt: data.resendAvailableAt,
          error: extractSafeApiError(
            resp,
            data,
            rawText,
            'Could not send Administrator recovery Email OTP.'
          ),
        };
      }
      addToast(
        data.message || 'Recovery Email OTP request processed. Check your inbox.',
        'success'
      );
      return {
        ok: true,
        challengeId: data.challengeId,
        maskedEmail: data.maskedEmail,
        otpExpiresAt: data.otpExpiresAt,
        resendAvailableAt: data.resendAvailableAt,
        otpTtlSeconds: data.otpTtlSeconds,
        resendCooldownSeconds: data.resendCooldownSeconds,
        message: data.message,
      };
    } catch {
      return { ok: false, error: 'Network error while requesting Administrator Email OTP.' };
    }
  };

  const handleCheckAdminRecoveryStatus = async (
    email: string
  ): Promise<AdminRecoveryStatusResult> => {
    try {
      const { resp, data: parsedData, isJson } = await fetchAdminRecoveryJson<{
        locked?: boolean;
        lockedUntil?: string | null;
        retryAfterSec?: number;
        unlocked?: boolean;
        autoUnlocked?: boolean;
      }>('/api/supabase/auth/forgot/admin/status', { email });
      const data = parsedData ?? {};
      if (!resp.ok || !isJson) {
        return { ok: false, locked: false };
      }
      return {
        ok: Boolean(data.ok),
        locked: Boolean(data.locked),
        lockedUntil: data.lockedUntil ?? null,
        retryAfterSec: data.retryAfterSec,
        unlocked: Boolean(data.unlocked),
        autoUnlocked: Boolean(data.autoUnlocked),
      };
    } catch {
      return { ok: false, locked: false };
    }
  };

  const handleInvalidateAdminRecovery = async (challengeId: string): Promise<void> => {
    if (!challengeId) return;
    try {
      await fetch('/api/supabase/auth/forgot/admin/invalidate', {
        method: 'POST',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ challengeId }),
      });
    } catch {
      // ignore network failure when cancelling/closing modal
    }
  };

  const handleVerifyAdminRecoveryOtp = async (payload: {
    email: string;
    otp: string;
    challengeId: string;
  }): Promise<AdminRecoveryVerifyOtpResult> => {
    try {
      const { resp, data: parsedData, rawText, isJson } = await fetchAdminRecoveryJson<{
        challengeId?: string;
        recoveryAuthToken?: string;
        authExpiresAt?: string;
        locked?: boolean;
        lockedUntil?: string | null;
        retryAfterSec?: number;
        remainingAttempts?: number;
      }>('/api/supabase/auth/forgot/admin/verify-otp', payload);
      const data = parsedData ?? {};
      if (!resp.ok || !isJson || !data.recoveryAuthToken) {
        return {
          ok: false,
          code: data.code,
          locked: Boolean(data.locked || data.code === 'RECOVERY_LOCKED'),
          lockedUntil: data.lockedUntil ?? null,
          retryAfterSec: data.retryAfterSec,
          remainingAttempts: data.remainingAttempts,
          error: extractSafeApiError(
            resp,
            data,
            rawText,
            'Incorrect OTP or verification session expired.'
          ),
        };
      }
      return {
        ok: true,
        challengeId: data.challengeId,
        recoveryAuthToken: data.recoveryAuthToken,
        authExpiresAt: data.authExpiresAt,
        message: data.message,
      };
    } catch {
      return { ok: false, error: 'Network error while verifying Email OTP.' };
    }
  };

  const handleCompleteAdminRecoveryReset = async (payload: {
    challengeId: string;
    recoveryAuthToken: string;
    newPassword: string;
  }): Promise<AdminRecoveryResetPasswordResult> => {
    try {
      const { resp, data: parsedData, rawText, isJson } = await fetchAdminRecoveryJson<{
        outcomes?: AdminRecoveryResetOutcomes;
      }>('/api/supabase/auth/forgot/admin/reset-password', payload);
      const data = parsedData ?? {};
      if (!resp.ok || !isJson) {
        return {
          ok: false,
          code: data.code,
          error: extractSafeApiError(
            resp,
            data,
            rawText,
            'Failed to update Administrator password.'
          ),
        };
      }
      addToast(
        data.message || 'Administrator password updated successfully. You can now sign in.',
        'success'
      );
      return {
        ok: true,
        message: data.message,
        outcomes: data.outcomes,
      };
    } catch {
      return { ok: false, error: 'Network error while resetting Administrator password.' };
    }
  };

  const handleRegisterUser = async (payload: {
    fullName: string;
    username: string;
    email: string;
    mobile: string;
    password: string;
  }): Promise<{ ok: boolean; error?: string }> => {
    if (supabaseEnabled) {
      try {
        const resp = await fetch('/api/supabase/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const { data: parsedData, rawText, isJson } = await safeParseJsonResponse<{
          ok?: boolean;
          message?: string;
          error?: string;
        }>(resp);
        const data = parsedData ?? {};
        if (!resp.ok || !isJson) {
          return {
            ok: false,
            error: extractSafeApiError(resp, data, rawText, 'Registration failed.'),
          };
        }
        addToast(
          data.message ||
            'Registration submitted! Your account is Pending Administrator Approval.',
          'success'
        );
        return { ok: true };
      } catch {
        return { ok: false, error: 'Network error while creating account.' };
      }
    }
    const trimmedUser = payload.username.trim();
    const trimmedEmail = payload.email.trim();
    const trimmedMobile = payload.mobile.trim();
    const duplicateUser = persisted.users.some(
      (u) => u.username.toLowerCase() === trimmedUser.toLowerCase()
    );
    if (duplicateUser) {
      return { ok: false, error: 'Username already exists. Choose a different username.' };
    }
    if (
      trimmedEmail &&
      persisted.users.some((u) => u.email.toLowerCase() === trimmedEmail.toLowerCase())
    ) {
      return { ok: false, error: 'An account with this email already exists.' };
    }

    const passwordHash = await hashPassword(payload.password);
    const newUser: User = {
      username: trimmedUser,
      passwordHash,
      fullName: payload.fullName.trim(),
      email: trimmedEmail,
      mobile: trimmedMobile,
      role: 'user',
      status: 'pending',
      mustChangePassword: false,
      failedAttempts: 0,
      lockedUntil: null,
      lastLogin: null,
      registeredVia: 'self',
      createdAt: new Date().toISOString(),
    };

    setPersisted((prev) => {
      const nextUsers = [...prev.users, newUser];
      savePersistedState({ users: nextUsers });
      return { ...prev, users: nextUsers };
    });

    appendAudit(
      'USER_REGISTER_PENDING',
      `New user ${trimmedUser} registered (Pending Approval)`,
      trimmedUser
    );
    addToast(
      'Registration submitted! Your account is Pending Administrator Approval before sign-in.',
      'success'
    );
    return { ok: true };
  };

  const handleRegisterWriter = async (
    payload: RegisterWriterPayload
  ): Promise<{ ok: boolean; error?: string }> => {
    if (supabaseEnabled) {
      try {
        const resp = await fetch('/api/supabase/auth/register-writer', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const { data: parsedData, rawText, isJson } = await safeParseJsonResponse<{
          ok?: boolean;
          message?: string;
          error?: string;
        }>(resp);
        const data = parsedData ?? {};
        if (!resp.ok || !isJson) {
          return {
            ok: false,
            error: extractSafeApiError(resp, data, rawText, 'Writer registration failed.'),
          };
        }
        addToast(
          data.message ||
            'Writer registration submitted! Your account is Pending Approval by Unit Administration.',
          'success'
        );
        return { ok: true };
      } catch {
        return { ok: false, error: 'Network error while creating Writer account.' };
      }
    }

    const trimmedUser = payload.username.trim();
    const trimmedEmail = payload.email.trim();
    const trimmedMobile = payload.mobile.trim();
    const trimmedCisf = payload.cisfNo.trim();
    const normalizedMobile = trimmedMobile.replace(/\D/g, '').slice(-10);

    if (persisted.users.some((u) => u.username.toLowerCase() === trimmedUser.toLowerCase())) {
      return { ok: false, error: 'Username already exists. Choose a different username.' };
    }
    if (persisted.users.some((u) => u.email.toLowerCase() === trimmedEmail.toLowerCase())) {
      return { ok: false, error: 'An account with this email already exists.' };
    }
    if (
      normalizedMobile &&
      persisted.users.some(
        (u) => (u.mobile || '').replace(/\D/g, '').slice(-10) === normalizedMobile
      )
    ) {
      return { ok: false, error: 'An account with this Mobile Number already exists.' };
    }
    if (persisted.users.some((u) => (u.cisfNo || '').trim() === trimmedCisf)) {
      return { ok: false, error: 'A Writer account with this CISF Number already exists.' };
    }

    const passwordHash = await hashPassword(payload.password);
    const newWriter: User = {
      username: trimmedUser,
      passwordHash,
      fullName: payload.fullName.trim(),
      email: trimmedEmail,
      mobile: trimmedMobile,
      role: 'writer',
      status: 'pending',
      cisfNo: trimmedCisf,
      rank: payload.rank.trim(),
      coy: payload.coy,
      contactConsent: true,
      mustChangePassword: false,
      failedAttempts: 0,
      lockedUntil: null,
      lastLogin: null,
      registeredVia: 'self',
      createdAt: new Date().toISOString(),
    };

    setPersisted((prev) => {
      const nextUsers = [...prev.users, newWriter];
      savePersistedState({ users: nextUsers });
      return { ...prev, users: nextUsers };
    });

    appendAudit(
      'WRITER_REGISTER_PENDING',
      `New Writer ${trimmedUser} (${payload.coy}) registered (Pending Approval)`,
      trimmedUser
    );
    addToast(
      'Writer registration submitted! Your account is Pending Approval by Unit Administration.',
      'success'
    );
    return { ok: true };
  };

  const handleInitialAdminSetup = async (payload: {
    fullName: string;
    username: string;
    email: string;
    mobile: string;
    password: string;
  }): Promise<{ ok: boolean; error?: string }> => {
    try {
      const resp = await fetch('/api/supabase/auth/setup-admin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const { data: parsedData, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        accessToken?: string;
        refreshToken?: string;
        expiresAt?: number;
        error?: string;
      }>(resp);
      const data = parsedData ?? {};
      if (!resp.ok || !isJson) {
        return {
          ok: false,
          error: extractSafeApiError(
            resp,
            data,
            rawText,
            'Initial Administrator setup failed.'
          ),
        };
      }

      setNeedsInitialAdmin(false);
      if (data.accessToken) {
        sbAccessTokenRef.current = data.accessToken;
        sbRefreshTokenRef.current = data.refreshToken || '';
        sbExpiresAtRef.current = data.expiresAt || 0;
        if (sbClientRef.current && data.refreshToken) {
          await sbClientRef.current.auth
            .setSession({
              access_token: data.accessToken,
              refresh_token: data.refreshToken,
            })
            .catch(() => {});
        }
        const adminUser = await hydrateFromBootstrap(data.accessToken);
        if (adminUser) {
          lastActivityRef.current = Date.now();
          warningShownRef.current = false;
          setCurrentUser(adminUser);
          setActivePage('dashboard');
        }
      }
      addToast('Initial Administrator account created and signed in.', 'success');
      return { ok: true };
    } catch {
      return { ok: false, error: 'Network error during initial Administrator setup.' };
    }
  };

  // ---------- APP NAVIGATION & DATA HANDLERS ----------
  const handleNavigate = (page: AppPage) => {
    if (!currentUser || currentUser.status !== 'active') {
      addToast('Authentication required. Please sign in first.', 'error');
      return;
    }

    const isActiveApprovedHqrsWriter =
      currentUser.role === 'writer' &&
      currentUser.status === 'active' &&
      isHqrsCoyClient(currentUser.coy);

    if (currentUser.role === 'writer') {
      if (!isAuthorizedPageForUser(page, currentUser)) {
        addToast(
          page === 'coyNominalRollUpload'
            ? 'Coy-wise Nominal Roll Upload is restricted to approved HQrs Writers.'
            : 'Access restricted to authorized Writer pages.',
          'error'
        );
        appendAudit('ACCESS_DENIED', `Writer attempted access to ${page}`);
        return;
      }
    } else if (
      page === 'writerDashboard' ||
      page === 'writerDrafts' ||
      page === 'writerForwarded' ||
      page === 'coyMedicalClaimStatus'
    ) {
      addToast('This section is reserved exclusively for authorized Company Writers.', 'error');
      appendAudit('ACCESS_DENIED', `Non-writer attempted access to ${page}`);
      return;
    }

    if (
      page === 'coyNominalRollUpload' &&
      (!currentUser ||
        currentUser.status !== 'active' ||
        (currentUser.role !== 'admin' && currentUser.role !== 'user' && !isActiveApprovedHqrsWriter))
    ) {
      addToast(
        'Coy-wise Nominal Roll Upload is restricted to Administrators, approved Users, and approved HQrs Writers.',
        'error'
      );
      appendAudit('ACCESS_DENIED', 'Unauthorized access attempt to coyNominalRollUpload');
      return;
    }

    if (page === 'accountSettings' && currentUser.role === 'admin') {
      addToast('Self-account deletion is restricted to non-Administrator accounts.', 'error');
      appendAudit('ACCESS_DENIED', 'Admin attempted access to non-admin Account Settings');
      return;
    }

    if (ADMIN_ONLY_PAGES.includes(page) && currentUser.role !== 'admin') {
      addToast('Access denied. Administrator privileges required.', 'error');
      appendAudit('ACCESS_DENIED', `Attempted access to ${page}`);
      return;
    }

    if (!isAuthorizedPageForUser(page, currentUser)) {
      addToast('Access denied. You are not authorized to access this page.', 'error');
      appendAudit('ACCESS_DENIED', `Unauthorized navigation attempt to ${page}`);
      return;
    }
    if (
      currentUser?.role === 'admin' &&
      activePage === 'adminSettings' &&
      adminSettingsDirty &&
      page !== 'adminSettings'
    ) {
      setPendingAdminLeaveNav(page);
      setSidebarOpen(false);
      return;
    }
    if (page === 'forwardedApplications') {
      setForwardedStatusDeepLink({ filter: 'All', key: Date.now() });
    }
    if (page === 'userMgmt') {
      setUserMgmtStatusDeepLink({
        filter: currentUser?.role === 'admin' ? 'all' : 'pending',
        key: Date.now(),
      });
    }
    if (page !== 'adminSettings') {
      setAdminSettingsDirty(false);
    }
    setActivePage(page);
    setSidebarOpen(false);
    if (page === 'forwardedApplications' || page === 'dashboard') {
      void loadForwardedClaims(forwardedClaims.length > 0);
    }
  };

  const confirmLeaveAdminSettings = () => {
    const target = pendingAdminLeaveNav;
    setPendingAdminLeaveNav(null);
    setAdminSettingsDirty(false);
    if (!target) return;
    if (target === 'logout') {
      if (hasUnsavedAuditDraft) {
        setLogoutConfirmOpen(true);
      } else {
        performLogout(false);
      }
      return;
    }
    if (target === 'forwardedApplications') {
      setForwardedStatusDeepLink({ filter: 'All', key: Date.now() });
    }
    if (target === 'userMgmt') {
      setUserMgmtStatusDeepLink({ filter: 'all', key: Date.now() });
    }
    setActivePage(target);
    setSidebarOpen(false);
    if (target === 'forwardedApplications' || target === 'dashboard') {
      void loadForwardedClaims(forwardedClaims.length > 0);
    }
  };

  const openForwardedWithFilter = (statusFilter: ConsolidatedStatusFilter) => {
    if (currentUser?.role !== 'admin' && currentUser?.role !== 'user') return;
    setForwardedStatusDeepLink({ filter: statusFilter, key: Date.now() });
    setActivePage('forwardedApplications');
    setSidebarOpen(false);
    void loadForwardedClaims(forwardedClaims.length > 0);
  };

  const openUserMgmtWithFilter = (statusFilter: 'all' | UserStatus) => {
    if (currentUser?.role !== 'admin') return;
    setUserMgmtStatusDeepLink({ filter: statusFilter, key: Date.now() });
    setActivePage('userMgmt');
    setSidebarOpen(false);
  };

  const handleReviewUserApproval = async (
    targetUsername: string,
    decision: 'approve' | 'reject',
    remarks?: string
  ): Promise<boolean> => {
    if (!currentUser || (currentUser.role !== 'admin' && currentUser.role !== 'user')) {
      addToast('Authorization required to review registration requests.', 'error');
      return false;
    }
    if (targetUsername.toLowerCase() === currentUser.username.toLowerCase()) {
      addToast('Self-approval or self-rejection is not permitted.', 'error');
      return false;
    }

    const targetUser = persisted.users.find(
      (u) => u.username.toLowerCase() === targetUsername.toLowerCase()
    );
    if (currentUser.role === 'user' && targetUser && targetUser.role !== 'writer') {
      addToast('Users can only review Company Writer registrations.', 'error');
      return false;
    }

    const nextStatus: 'active' | 'rejected' = decision === 'approve' ? 'active' : 'rejected';
    const isWriterReview = currentUser.role === 'user' || targetUser?.role === 'writer';

    if (supabaseEnabled) {
      try {
        const endpoint = isWriterReview
          ? `/api/supabase/writers/${encodeURIComponent(targetUsername)}/${decision}`
          : `/api/supabase/admin/users/${encodeURIComponent(targetUsername)}/${decision}`;
        const resp = await sbFetch(endpoint, {
          method: 'POST',
          body: JSON.stringify({ remarks: remarks?.trim() || undefined }),
        });
        const { data: parsedData, rawText, isJson } = await safeParseJsonResponse<{
          error?: string;
          user?: Partial<User>;
        }>(resp);
        const data = parsedData ?? {};
        if (!resp.ok || !isJson) {
          addToast(
            extractSafeApiError(
              resp,
              data,
              rawText,
              `Failed to ${decision} account ${targetUsername}.`
            ),
            'error'
          );
          return false;
        }
        setPersisted((prev) => ({
          ...prev,
          users: prev.users.map((u) =>
            u.username.toLowerCase() === targetUsername.toLowerCase()
              ? {
                  ...u,
                  status: nextStatus,
                  rejectionRemarks:
                    data.user?.rejectionRemarks !== undefined
                      ? data.user.rejectionRemarks
                      : decision === 'reject'
                        ? remarks?.trim() || null
                        : null,
                  approvalHistory: data.user?.approvalHistory ?? u.approvalHistory,
                  reviewedAt: data.user?.reviewedAt ?? new Date().toISOString(),
                  reviewedBy: data.user?.reviewedBy ?? currentUser.username,
                }
              : u
          ),
        }));
        if (isWriterReview) {
          notifyWriterContactsUpdated();
        }
        addToast(
          decision === 'approve'
            ? `${isWriterReview ? 'Writer' : 'User'} ${targetUsername} approved. They can now sign in.`
            : `Registration request for ${targetUsername} rejected.`,
          decision === 'approve' ? 'success' : 'info'
        );
        return true;
      } catch {
        addToast(`Unable to ${decision} account ${targetUsername}. Check connection.`, 'error');
        return false;
      }
    }

    const nowIso = new Date().toISOString();
    const historyEntry: ApprovalHistoryRecord = {
      decision: decision === 'approve' ? 'approved' : 'rejected',
      by: currentUser.username,
      at: nowIso,
      ...(remarks?.trim() ? { remarks: remarks.trim() } : {}),
    };

    setPersisted((prev) => {
      const nextUsers = prev.users.map((u) =>
        u.username.toLowerCase() === targetUsername.toLowerCase()
          ? {
              ...u,
              status: nextStatus,
              rejectionRemarks: decision === 'reject' ? remarks?.trim() || null : null,
              approvalHistory: [...(u.approvalHistory || []), historyEntry],
              reviewedAt: nowIso,
              reviewedBy: currentUser.username,
            }
          : u
      );
      savePersistedState({ users: nextUsers });
      return { ...prev, users: nextUsers };
    });
    if (isWriterReview) {
      notifyWriterContactsUpdated();
    }
    appendAudit(
      isWriterReview
        ? decision === 'approve'
          ? 'WRITER_APPROVE'
          : 'WRITER_REJECT'
        : decision === 'approve'
          ? 'USER_APPROVE'
          : 'USER_REJECT',
      `${currentUser.role === 'admin' ? 'Administrator' : 'User'} ${currentUser.username} ${decision}d ${targetUsername}`
    );
    addToast(
      decision === 'approve'
        ? `${isWriterReview ? 'Writer' : 'User'} ${targetUsername} approved. They can now sign in.`
        : `Registration request for ${targetUsername} rejected.`,
      decision === 'approve' ? 'success' : 'info'
    );
    return true;
  };

  const handleApproveUser = (targetUsername: string) =>
    handleReviewUserApproval(targetUsername, 'approve');
  const handleRejectUser = (targetUsername: string, remarks?: string) =>
    handleReviewUserApproval(targetUsername, 'reject', remarks);

  const handleSaveBill = async (bill: BillRecord): Promise<boolean> => {
    if (savingBillRef.current) return false;
    savingBillRef.current = true;
    setSavingBill(true);

    try {
      const wasUpdated = persisted.bills.some(
        (b) => b.id === bill.id || (Boolean(bill.billRef) && b.billRef === bill.billRef && b.userId === bill.userId)
      );

      let savedBill: BillRecord = {
        ...bill,
        documents: [],
        userId: bill.userId || currentUser?.id,
        updatedAt: new Date().toISOString(),
      };

      if (supabaseEnabled) {
        setDraftSaveStatus('saving');
        let synced = false;
        let lastErr = 'Unable to save. Please retry.';
        for (let attempt = 0; attempt < 2 && !synced; attempt++) {
          try {
            const r = await sbFetch('/api/supabase/bills', {
              method: 'POST',
              body: JSON.stringify({ bill: savedBill }),
            });
            const body = (await r.json().catch(() => ({}))) as {
              ok?: boolean;
              bill?: BillRecord;
              error?: string;
            };
            if (r.ok && body.bill) {
              savedBill = body.bill;
              synced = true;
            } else {
              lastErr = body.error || `HTTP ${r.status}`;
            }
          } catch {
            lastErr = 'Network error while saving to Supabase.';
          }
          if (!synced && attempt === 0) {
            await new Promise((res) => window.setTimeout(res, 1000));
          }
        }
        setDraftSaveStatus(synced ? 'saved' : 'error');
        if (!synced) {
          addToast(`Unable to save. Please retry. (${lastErr})`, 'error');
          return false;
        }
      }

      setPersisted((prev) => {
        const existingIdx = prev.bills.findIndex((b) => b.id === savedBill.id);
        const nextBills =
          existingIdx >= 0
            ? prev.bills.map((b, i) => (i === existingIdx ? savedBill : b))
            : [...prev.bills, savedBill];
        if (!supabaseEnabled) savePersistedState({ bills: nextBills });
        return { ...prev, bills: nextBills };
      });

      appendAudit('BILL_SAVE', `${wasUpdated ? 'Updated' : 'Saved'} bill ${savedBill.billRef}`);
      addToast(
        wasUpdated
          ? 'Bill updated and saved to database.'
          : 'Saved successfully.',
        'success'
      );
      lastSyncedDraftJsonRef.current = JSON.stringify(INITIAL_DRAFT);
      setDraft(INITIAL_DRAFT);
      setDraftSessionId((n) => n + 1);
      setActivePage('newAudit');
      return true;
    } finally {
      savingBillRef.current = false;
      setSavingBill(false);
    }
  };

  const applyLoadedBillForEdit = (billId: string) => {
    const bill = persisted.bills.find((b) => b.id === billId);
    if (!bill) return;
    const isOwner =
      bill.userId && currentUser?.id
        ? bill.userId === currentUser.id
        : bill.auditedBy === currentUser?.username;
    if (currentUser?.role !== 'admin' && !isOwner) {
      addToast('Access denied.', 'error');
      return;
    }
    const loadedDraft: AuditDraft = {
      editingBillId: bill.id,
      originalAuditDate: bill.auditDate,
      originalAuditedBy: bill.auditedBy,
      empName: bill.empName,
      empRank: bill.empRank || '',
      cisfNo: bill.cisfNo,
      billRef: bill.billRef,
      patientName: bill.patientName || '',
      patientRelationship: bill.patientRelationship || '',
      basicPay: String(bill.basicPay || ''),
      wardOverride: bill.ward || '',
      hospital: bill.hospital,
      hospitalBillNo: bill.hospitalBillNo || '',
      hospitalBillDate: bill.hospitalBillDate || '',
      treatmentPeriod: bill.treatmentPeriod || '',
      claimType: bill.claimType || '',
      cghsRateEffectiveDate: bill.cghsRateEffectiveDate || '',
      city: bill.city,
      cityClass: bill.cityClass,
      tier: bill.tier,
      facility: bill.facility,
      entries: bill.entries,
      files: [],
    };
    lastSyncedDraftJsonRef.current = JSON.stringify(loadedDraft);
    setDraft(loadedDraft);
    setDraftSessionId((n) => n + 1);
    setPendingDiscardBillLoadId(null);
    setActivePage('newAudit');
    addToast(`Loaded bill ${bill.billRef} for editing.`, 'info');
  };

  const handleLoadBillForEdit = (billId: string) => {
    if (
      (currentUser?.role === 'user' || currentUser?.role === 'admin') &&
      hasUnsavedAuditDraft &&
      draft.editingBillId !== billId
    ) {
      setPendingDiscardBillLoadId(billId);
      return;
    }
    applyLoadedBillForEdit(billId);
  };

  const handleDeleteBill = async (billId: string) => {
    const bill = persisted.bills.find((b) => b.id === billId);
    if (!bill) return;
    const isOwner =
      bill.userId && currentUser?.id
        ? bill.userId === currentUser.id
        : bill.auditedBy === currentUser?.username;
    if (currentUser?.role !== 'admin' && !isOwner) {
      addToast('Access denied.', 'error');
      return;
    }
    if (supabaseEnabled) {
      try {
        const r = await sbFetch(`/api/supabase/bills/${encodeURIComponent(billId)}`, {
          method: 'DELETE',
        });
        if (!r.ok) {
          const body = (await r.json().catch(() => ({}))) as { error?: string };
          addToast(body.error || 'Failed to delete bill from Supabase.', 'error');
          return;
        }
      } catch {
        addToast('Network error deleting bill from Supabase.', 'error');
        return;
      }
    }
    const nextBills = persisted.bills.filter((b) => b.id !== billId);
    setPersisted((prev) => {
      if (!supabaseEnabled) savePersistedState({ bills: nextBills });
      return { ...prev, bills: nextBills };
    });
    appendAudit('BILL_DELETE', `Deleted bill ${bill.billRef}`);
    addToast(`Deleted bill ${bill.billRef}.`, 'info');
  };

  const handleImportMaster = (
    records: CghsRate[],
    fileName: string,
    _skippedHeaders: number
  ) => {
    const historyEntry: ImportHistoryEntry = {
      date: new Date().toISOString(),
      fileName,
      records: records.length,
      user: currentUser?.username || 'system',
      status: 'Success',
    };
    setPersisted((prev) => {
      const nextHistory = [historyEntry, ...prev.importHistory];
      if (!supabaseEnabled) {
        savePersistedState({ cghsMaster: records, importHistory: nextHistory });
      }
      return { ...prev, cghsMaster: records, importHistory: nextHistory };
    });
    if (supabaseEnabled) {
      void sbFetch('/api/supabase/master-import', {
        method: 'POST',
        body: JSON.stringify({ records, fileName }),
      })
        .then(async (r) => {
          if (!r.ok) {
            addToast('Failed to sync Excel Master rates to Supabase.', 'error');
          } else {
            addToast('Excel Master rates saved to Supabase database.', 'success');
          }
        })
        .catch(() => addToast('Network error syncing Excel Master rates to Supabase.', 'error'));
    }
    appendAudit('MASTER_IMPORT', `Imported ${records.length} records from ${fileName}`);
    addToast(`${records.length.toLocaleString('en-IN')} CGHS rates imported.`, 'success');
  };

  const handleClearMaster = () => {
    setPersisted((prev) => {
      if (!supabaseEnabled) savePersistedState({ cghsMaster: [] });
      return { ...prev, cghsMaster: [] };
    });
    if (supabaseEnabled) {
      void sbFetch('/api/supabase/master', { method: 'DELETE' })
        .then((r) => {
          if (!r.ok) addToast('Failed to clear CGHS rates in Supabase.', 'error');
        })
        .catch(() => addToast('Network error clearing CGHS rates in Supabase.', 'error'));
    }
    appendAudit('MASTER_CLEAR', 'Cleared CGHS master database');
    addToast('Master database cleared.', 'info');
  };

  const handleSaveConfig = (nextConfig: SystemConfig, message: string) => {
    setPersisted((prev) => {
      if (!supabaseEnabled) savePersistedState({ config: nextConfig });
      return { ...prev, config: nextConfig };
    });
    if (supabaseEnabled) {
      void sbFetch('/api/supabase/config', {
        method: 'PUT',
        body: JSON.stringify({ config: nextConfig }),
      })
        .then((r) => {
          if (!r.ok) addToast('Failed to save configuration in Supabase.', 'error');
        })
        .catch(() => addToast('Network error saving configuration in Supabase.', 'error'));
    }
    appendAudit('CONFIG_UPDATE', message);
    addToast(message, 'success');
  };

  const handleSaveMedicalSynonym = useCallback(
    async (synonymInput: Omit<MedicalSynonym, 'id' | 'approvedBy' | 'approvalTimestamp'> & { id?: string }): Promise<boolean> => {
      const normalized = String(synonymInput.normalizedDescription || synonymInput.originalDescription || '')
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!normalized || normalized.length < 2) {
        addToast('Cannot save empty medical description to dictionary.', 'error');
        return false;
      }
      if (/\b\d{9,16}\b|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(synonymInput.originalDescription)) {
        addToast('Patient identifiers or phone/account numbers cannot be saved to the dictionary.', 'error');
        return false;
      }

      const localRecord: MedicalSynonym = {
        id: synonymInput.id || `ms_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        originalDescription: synonymInput.originalDescription.trim(),
        normalizedDescription: normalized,
        cghsProcedureName: synonymInput.cghsProcedureName.trim(),
        cghsCode: synonymInput.cghsCode.trim().toUpperCase(),
        itemCategory: synonymInput.itemCategory || 'CGHS_PROCEDURE',
        verificationStatus: synonymInput.verificationStatus || 'approved',
        approvedBy: currentUser?.username || 'staff',
        approvalTimestamp: new Date().toISOString(),
      };

      if (supabaseEnabled) {
        try {
          const resp = await sbFetch('/api/supabase/medical-synonyms', {
            method: 'POST',
            body: JSON.stringify(localRecord),
          });
          const { data } = await safeParseJsonResponse<{ ok?: boolean; synonym?: MedicalSynonym; error?: string }>(resp);
          if (!resp.ok || !data?.synonym) {
            addToast(data?.error || 'Failed to save dictionary mapping.', 'error');
            return false;
          }
          const savedSyn = data.synonym;
          setPersisted((prev) => ({
            ...prev,
            medicalSynonyms: [savedSyn, ...prev.medicalSynonyms.filter((s) => s.id !== savedSyn.id && s.normalizedDescription !== savedSyn.normalizedDescription)],
          }));
          appendAudit('DICTIONARY_SAVE', `Saved verified mapping: ${savedSyn.normalizedDescription} -> ${savedSyn.cghsCode || savedSyn.itemCategory}`);
          addToast('Verified mapping saved to Self-Learning Medical Dictionary.', 'success');
          return true;
        } catch {
          addToast('Network error saving verified mapping.', 'error');
          return false;
        }
      }

      setPersisted((prev) => {
        const nextSynonyms = [
          localRecord,
          ...prev.medicalSynonyms.filter((s) => s.id !== localRecord.id && s.normalizedDescription !== localRecord.normalizedDescription),
        ];
        savePersistedState({ medicalSynonyms: nextSynonyms });
        return { ...prev, medicalSynonyms: nextSynonyms };
      });
      appendAudit('DICTIONARY_SAVE', `Saved verified mapping: ${localRecord.normalizedDescription} -> ${localRecord.cghsCode || localRecord.itemCategory}`);
      addToast('Verified mapping saved to Self-Learning Medical Dictionary.', 'success');
      return true;
    },
    [supabaseEnabled, sbFetch, currentUser?.username, appendAudit, addToast]
  );

  const handleDeleteMedicalSynonym = useCallback(
    async (id: string): Promise<boolean> => {
      if (supabaseEnabled) {
        try {
          const resp = await sbFetch(`/api/supabase/medical-synonyms/${encodeURIComponent(id)}`, {
            method: 'DELETE',
          });
          if (!resp.ok) {
            addToast('Failed to delete dictionary entry.', 'error');
            return false;
          }
        } catch {
          addToast('Network error deleting dictionary entry.', 'error');
          return false;
        }
      }
      setPersisted((prev) => {
        const nextSynonyms = prev.medicalSynonyms.filter((s) => s.id !== id);
        if (!supabaseEnabled) savePersistedState({ medicalSynonyms: nextSynonyms });
        return { ...prev, medicalSynonyms: nextSynonyms };
      });
      appendAudit('DICTIONARY_DELETE', `Removed medical dictionary entry ${id}`);
      addToast('Dictionary entry removed.', 'info');
      return true;
    },
    [supabaseEnabled, sbFetch, appendAudit, addToast]
  );

  const handleExportAllData = () => {
    const payload = {
      ...persisted,
      exportDate: new Date().toISOString(),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `CGHS_Full_Backup_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    addToast('Full backup exported.', 'success');
  };

  const handleRestoreBackup = (jsonText: string) => {
    try {
      const data = JSON.parse(jsonText) as Partial<PersistedState>;
      const next: PersistedState = {
        users: Array.isArray(data.users) && data.users.length > 0 ? data.users : persisted.users,
        bills: Array.isArray(data.bills)
          ? data.bills.map((b) => ({ ...b, documents: [] }))
          : persisted.bills,
        cghsMaster: Array.isArray(data.cghsMaster) ? data.cghsMaster : persisted.cghsMaster,
        medicalSynonyms: Array.isArray(data.medicalSynonyms)
          ? data.medicalSynonyms
          : persisted.medicalSynonyms,
        config: data.config ? { ...DEFAULT_CONFIG, ...data.config } : persisted.config,
        auditLog: Array.isArray(data.auditLog) ? data.auditLog : persisted.auditLog,
        loginHistory: Array.isArray(data.loginHistory)
          ? data.loginHistory
          : persisted.loginHistory,
        importHistory: Array.isArray(data.importHistory)
          ? data.importHistory
          : persisted.importHistory,
      };
      savePersistedState(next);
      setPersisted(next);
      appendAudit('DATA_RESTORE', 'Restored system data from backup JSON');
      addToast('Backup restored successfully.', 'success');
    } catch {
      addToast('Invalid backup JSON file.', 'error');
    }
  };

  // ---------- MOBILE CAMERA QR & UPLOAD PORTAL ROUTE ----------
  const mobileParams = React.useMemo(() => {
    if (typeof window === 'undefined') return null;
    const params = new URLSearchParams(window.location.search);
    const pathname = window.location.pathname.replace(/\/+$/, '') || '/';
    if (
      pathname === '/mobile' ||
      pathname === '/pair' ||
      params.get('mobile') === '1' ||
      params.get('mobileScan') === '1'
    ) {
      return {
        sessionId: params.get('sid') || '',
        token: params.get('t') || '',
      };
    }
    return null;
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      const claimActive = isClaimStatusRouteActive();
      setClaimPortalOpen(claimActive);
      if (claimActive) return;

      const urlTarget = extractRequestedAppPageFromLocation(window.location);
      if (!currentUser) {
        if (urlTarget.isProtectedPathAttempt) {
          window.history.replaceState({}, '', '/');
          addToast('Please sign in through the authorized login portal to continue.', 'error');
        }
        return;
      }
      if (urlTarget.requestedPage && isAuthorizedPageForUser(urlTarget.requestedPage, currentUser)) {
        setActivePage(urlTarget.requestedPage);
      } else if (urlTarget.isProtectedPathAttempt) {
        window.history.replaceState({}, '', '/');
        addToast('Access denied. You are not authorized to access that route.', 'error');
        appendAudit('ACCESS_DENIED', `Blocked unauthorized route navigation: ${window.location.pathname}`);
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [currentUser, addToast, appendAudit]);

  // Continuous activePage + active status invariant guard against state/hash tampering
  useEffect(() => {
    if (!currentUser) return;
    if (currentUser.status !== 'active') {
      performLogout(false);
      return;
    }
    if (!isAuthorizedPageForUser(activePage, currentUser)) {
      setActivePage(getDefaultPageForUser(currentUser));
    }
  }, [currentUser, activePage, performLogout]);

  const openClaimPortal = useCallback(() => {
    setClaimPortalOpen(true);
    if (typeof window !== 'undefined' && window.location.pathname !== '/claim-status') {
      window.history.pushState({}, '', '/claim-status');
    }
  }, []);

  const closeClaimPortal = useCallback(() => {
    setClaimPortalOpen(false);
    if (typeof window !== 'undefined' && window.location.pathname === '/claim-status') {
      window.history.pushState({}, '', '/');
    }
  }, []);

  useEffect(() => {
    if (mobileParams) {
      applyDocumentSeo({
        title: 'Mobile Document Scanner — CISF Unit ASG Nagpur',
        robots: 'noindex, nofollow',
      });
      return;
    }
    if (claimPortalOpen) {
      applyDocumentSeo({
        title: 'Check Claim Status — CISF Unit ASG Nagpur',
        robots: 'noindex, nofollow',
      });
      return;
    }
    if (currentUser) {
      applyDocumentSeo({
        title: 'Secure Workspace — CISF Medical Claim Portal',
        robots: 'noindex, nofollow',
      });
    }
  }, [mobileParams, claimPortalOpen, currentUser]);

  if (mobileParams) {
    return <MobileScannerPage sessionId={mobileParams.sessionId} token={mobileParams.token} />;
  }

  // ---------- RENDER ----------
  if (claimPortalOpen) {
    return (
      <>
        <ToastContainer toasts={toasts} onDismiss={dismissToast} />
        <ClaimStatusPortalPage onBackToLogin={closeClaimPortal} />
      </>
    );
  }

  if (authChecking) {
    return (
      <div className="min-h-screen bg-slate-900 flex items-center justify-center p-6">
        <div className="bg-white rounded-xl border border-slate-200 shadow-xl px-8 py-7 max-w-sm w-full text-center space-y-3">
          <div className="w-11 h-11 bg-blue-700 rounded-lg flex items-center justify-center mx-auto animate-pulse">
            <Shield className="w-6 h-6 text-white" />
          </div>
          <div className="font-display font-bold text-slate-900 text-base">
            CGHS Rate Verifier
          </div>
          <p className="text-xs text-slate-500">
            Restoring secure session and saved workspace data...
          </p>
        </div>
      </div>
    );
  }

  if (!currentUser) {
    const localWritersFallback = !supabaseEnabled
      ? persisted.users
          .filter(
            (u) =>
              u.role === 'writer' &&
              u.status === 'active' &&
              Boolean(u.coy) &&
              Boolean(u.mobile)
          )
          .map((u) => ({
            fullName: u.fullName,
            coy: u.coy as CoyName,
            mobile: u.mobile || '',
          }))
      : undefined;

    return (
      <>
        <ToastContainer toasts={toasts} onDismiss={dismissToast} />
        <LoginScreen
          needsInitialAdmin={supabaseEnabled && needsInitialAdmin}
          hasPrivateModalOpen={
            forgotOpen ||
            recoveryOpen ||
            regChoiceOpen ||
            registerOpen ||
            writerRegisterOpen ||
            adminSetupOpen
          }
          localWritersFallback={localWritersFallback}
          onLogin={handleLogin}
          onOpenForgot={(mode) => {
            setForgotPortalMode(mode || 'user');
            setForgotOpen(true);
          }}
          onOpenRegister={() => setRegChoiceOpen(true)}
          onOpenAdminSetup={() => setAdminSetupOpen(true)}
          onOpenClaimStatus={openClaimPortal}
        />
        <ForgotPasswordModal
          open={forgotOpen}
          supabaseEnabled={supabaseEnabled}
          portalMode={forgotPortalMode}
          onClose={() => setForgotOpen(false)}
          onVerifyMobile={handleVerifyForgotMobile}
          onDirectMobileReset={handleResetForgotPassword}
          onRequestAdminRecoveryOtp={handleRequestAdminRecoveryOtp}
          onCheckAdminRecoveryStatus={handleCheckAdminRecoveryStatus}
          onInvalidateAdminRecovery={handleInvalidateAdminRecovery}
          onVerifyAdminRecoveryOtp={handleVerifyAdminRecoveryOtp}
          onCompleteAdminRecoveryReset={handleCompleteAdminRecoveryReset}
        />
        <RecoveryPasswordModal
          open={recoveryOpen}
          onClose={() => {
            recoveryTokenRef.current = '';
            setRecoveryOpen(false);
          }}
          onSubmit={handleRecoveryUpdatePassword}
        />
        <RegistrationChoiceModal
          open={regChoiceOpen}
          onClose={() => setRegChoiceOpen(false)}
          onSelectUser={() => {
            setRegChoiceOpen(false);
            setRegisterOpen(true);
          }}
          onSelectWriter={() => {
            setRegChoiceOpen(false);
            setWriterRegisterOpen(true);
          }}
        />
        <RegisterUserModal
          open={registerOpen}
          requireApproval={Boolean(persisted.config.requireRegistrationApproval)}
          onClose={() => setRegisterOpen(false)}
          onSubmit={handleRegisterUser}
        />
        <RegisterWriterModal
          open={writerRegisterOpen}
          onClose={() => setWriterRegisterOpen(false)}
          onSubmit={handleRegisterWriter}
        />
        <InitialAdminSetupModal
          open={adminSetupOpen}
          onClose={() => setAdminSetupOpen(false)}
          onSubmit={handleInitialAdminSetup}
        />
      </>
    );
  }

  const isAdmin = currentUser.role === 'admin';
  const isWriter = currentUser.role === 'writer';
  const isApprovedHqrsWriter =
    isWriter && currentUser.status === 'active' && isHqrsCoyClient(currentUser.coy);
  const isUnitStaff = isAdmin || currentUser.role === 'user';
  const pendingApprovalCount = isAdmin
    ? persisted.users.filter((u) => u.status === 'pending').length
    : currentUser.role === 'user'
      ? persisted.users.filter((u) => u.role === 'writer' && u.status === 'pending').length
      : 0;
  const pendingForwardedCount = isUnitStaff
    ? forwardedClaims.filter(
        (c) => c.status === 'Forwarded' || c.status === 'Under Review'
      ).length
    : 0;
  const todayLabel = new Date().toLocaleDateString('en-IN', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });

  const navItemClass = (page: AppPage) =>
    `w-full flex items-center ${sidebarCollapsed ? 'md:justify-center md:px-2' : 'gap-3 px-3.5'} py-2 text-xs sm:text-sm font-medium rounded-lg transition-colors text-left ${
      activePage === page
        ? 'bg-blue-700 text-white'
        : 'text-slate-300 hover:bg-slate-800 hover:text-white'
    }`;

  const writerPendingOrReturnedCount =
    writerWorkspace.returnedCount + writerWorkspace.forwardedActiveCount;

  const resolvedWriterPage: AppPage =
    activePage === 'writerDrafts' ||
    activePage === 'writerForwarded' ||
    activePage === 'coyMedicalClaimStatus' ||
    activePage === 'myProfile' ||
    activePage === 'accountSettings' ||
    (activePage === 'coyNominalRollUpload' && isApprovedHqrsWriter)
      ? activePage
      : 'writerDashboard';

  return (
    <div className="min-h-screen bg-slate-50 flex">
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />

      {/* Mobile/Narrow Window Backdrop */}
      {sidebarOpen && (
        <div
          onClick={() => setSidebarOpen(false)}
          className="fixed inset-0 bg-slate-900/60 z-20 md:hidden"
        />
      )}

      {/* Sidebar */}
      <aside
        className={`w-64 ${sidebarCollapsed ? 'md:w-16' : 'md:w-64'} bg-slate-900 text-white flex flex-col fixed inset-y-0 left-0 z-30 border-r border-slate-800 transition-all duration-200 md:translate-x-0 print:hidden ${
          sidebarOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="p-3.5 border-b border-slate-800 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 bg-blue-700 rounded-lg flex items-center justify-center shrink-0">
              <Shield className="w-5 h-5 text-white" />
            </div>
            {(!sidebarCollapsed || sidebarOpen) && (
              <div className={`min-w-0 ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                <div className="font-display font-bold text-sm truncate">CISF CGHS Audit</div>
                <div className="text-[11px] text-slate-400 truncate">
                  {isWriter
                    ? 'Company Writer Cell'
                    : isAdmin
                      ? 'Administration Cell'
                      : 'Reimbursement Cell'}
                </div>
              </div>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => setSidebarCollapsed((c) => !c)}
              aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              className="hidden md:inline-flex p-1.5 text-slate-400 hover:text-white hover:bg-slate-800 rounded"
            >
              {sidebarCollapsed ? (
                <ChevronRight className="w-4 h-4" />
              ) : (
                <ChevronLeft className="w-4 h-4" />
              )}
            </button>
            <button
              type="button"
              onClick={() => setSidebarOpen(false)}
              aria-label="Close navigation menu"
              className="md:hidden p-1 text-slate-400 hover:text-white rounded"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        <nav className="flex-1 p-2.5 space-y-1 overflow-y-auto">
          {isWriter ? (
            <>
              <div
                className={`px-3 pt-2 pb-1 text-[10px] font-semibold tracking-wider text-slate-500 uppercase ${
                  sidebarCollapsed ? 'md:hidden' : ''
                }`}
              >
                Applications
              </div>
              <button
                type="button"
                title="Medical Application Entry"
                onClick={() => handleNavigate('writerDashboard')}
                className={navItemClass('writerDashboard')}
              >
                <SquarePen className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Medical Application Entry
                </span>
              </button>
              <button
                type="button"
                title="Saved Drafts"
                onClick={() => handleNavigate('writerDrafts')}
                className={`${navItemClass('writerDrafts')} ${sidebarCollapsed ? '' : 'justify-between'}`}
              >
                <span className="flex items-center gap-3 min-w-0">
                  <FileText className="w-4 h-4 shrink-0" />
                  <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                    Saved Drafts
                  </span>
                </span>
                {writerWorkspace.draftCount > 0 && (
                  <span
                    className={`text-[11px] font-bold bg-slate-700 text-slate-100 px-1.5 py-0.5 rounded tabular-nums shrink-0 ${
                      sidebarCollapsed ? 'md:hidden' : ''
                    }`}
                  >
                    {writerWorkspace.draftCount}
                  </span>
                )}
              </button>
              <button
                type="button"
                title="Forwarded Applications"
                onClick={() => handleNavigate('writerForwarded')}
                className={`${navItemClass('writerForwarded')} ${sidebarCollapsed ? '' : 'justify-between'}`}
              >
                <span className="flex items-center gap-3 min-w-0">
                  <Inbox className="w-4 h-4 shrink-0" />
                  <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                    Forwarded Applications
                  </span>
                </span>
                {writerPendingOrReturnedCount > 0 && (
                  <span
                    className={`text-[11px] font-bold px-1.5 py-0.5 rounded tabular-nums shrink-0 ${
                      writerWorkspace.returnedCount > 0
                        ? 'bg-red-500 text-white'
                        : 'bg-amber-500 text-slate-950'
                    } ${sidebarCollapsed ? 'md:hidden' : ''}`}
                  >
                    {writerPendingOrReturnedCount}
                  </span>
                )}
              </button>

              <div
                className={`px-3 pt-4 pb-1 text-[10px] font-semibold tracking-wider text-slate-500 uppercase ${
                  sidebarCollapsed ? 'md:hidden' : ''
                }`}
              >
                Monitoring
              </div>
              <button
                type="button"
                title="Coy Medical Claim Status"
                onClick={() => handleNavigate('coyMedicalClaimStatus')}
                className={navItemClass('coyMedicalClaimStatus')}
              >
                <BarChart3 className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Coy Medical Claim Status
                </span>
              </button>

              {isApprovedHqrsWriter && (
                <>
                  <div
                    className={`px-3 pt-4 pb-1 text-[10px] font-semibold tracking-wider text-slate-500 uppercase ${
                      sidebarCollapsed ? 'md:hidden' : ''
                    }`}
                  >
                    Administrative Tools
                  </div>
                  <button
                    type="button"
                    title="Coy-wise Nominal Roll Upload"
                    onClick={() => handleNavigate('coyNominalRollUpload')}
                    className={navItemClass('coyNominalRollUpload')}
                  >
                    <ClipboardCheck className="w-4 h-4 shrink-0" />
                    <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                      Coy-wise Nominal Roll Upload
                    </span>
                  </button>
                </>
              )}

              <div
                className={`px-3 pt-4 pb-1 text-[10px] font-semibold tracking-wider text-slate-500 uppercase ${
                  sidebarCollapsed ? 'md:hidden' : ''
                }`}
              >
                Account
              </div>
              <button
                type="button"
                title="My Profile"
                onClick={() => handleNavigate('myProfile')}
                className={navItemClass('myProfile')}
              >
                <UserIcon className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  My Profile
                </span>
              </button>
              <button
                type="button"
                title="Account Settings"
                onClick={() => handleNavigate('accountSettings')}
                className={navItemClass('accountSettings')}
              >
                <Settings className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Account Settings
                </span>
              </button>
              <button
                type="button"
                title="Logout"
                onClick={requestLogout}
                className={`w-full flex items-center ${sidebarCollapsed ? 'md:justify-center md:px-2' : 'gap-3 px-3.5'} py-2 text-xs sm:text-sm font-medium rounded-lg transition-colors text-left text-slate-300 hover:bg-red-700/80 hover:text-white`}
              >
                <LogOut className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>Logout</span>
              </button>
            </>
          ) : !isAdmin ? (
            <>
              <div
                className={`px-3 pt-2 pb-1 text-[10px] font-semibold tracking-wider text-slate-500 uppercase ${
                  sidebarCollapsed ? 'md:hidden' : ''
                }`}
              >
                WORKSPACE
              </div>
              <button
                type="button"
                title="Dashboard"
                onClick={() => handleNavigate('dashboard')}
                className={navItemClass('dashboard')}
              >
                <LayoutDashboard className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Dashboard
                </span>
              </button>

              <div
                className={`px-3 pt-4 pb-1 text-[10px] font-semibold tracking-wider text-slate-500 uppercase ${
                  sidebarCollapsed ? 'md:hidden' : ''
                }`}
              >
                MEDICAL BILL AUDIT
              </div>
              <button
                type="button"
                title="New Bill Audit"
                onClick={() => handleNavigate('newAudit')}
                className={navItemClass('newAudit')}
              >
                <Stethoscope className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  New Bill Audit
                </span>
              </button>
              <button
                type="button"
                title="My Bill History"
                onClick={() => handleNavigate('billHistory')}
                className={navItemClass('billHistory')}
              >
                <History className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  My Bill History
                </span>
              </button>
              <button
                type="button"
                title="Ward Entitlement Calculator"
                onClick={() => handleNavigate('wardCalculator')}
                className={navItemClass('wardCalculator')}
              >
                <Calculator className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Ward Entitlement Calculator
                </span>
              </button>

              <div
                className={`px-3 pt-4 pb-1 text-[10px] font-semibold tracking-wider text-slate-500 uppercase ${
                  sidebarCollapsed ? 'md:hidden' : ''
                }`}
              >
                CLAIM MANAGEMENT
              </div>
              <button
                type="button"
                title="Forwarded Applications"
                onClick={() => handleNavigate('forwardedApplications')}
                className={`${navItemClass('forwardedApplications')} ${sidebarCollapsed ? '' : 'justify-between'}`}
              >
                <span className="flex items-center gap-3 min-w-0">
                  <Inbox className="w-4 h-4 shrink-0" />
                  <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                    Forwarded Applications
                  </span>
                </span>
                {pendingForwardedCount > 0 && (
                  <span
                    className={`text-[11px] font-bold bg-amber-500 text-slate-950 px-1.5 py-0.5 rounded tabular-nums shrink-0 ${
                      sidebarCollapsed ? 'md:hidden' : ''
                    }`}
                  >
                    {pendingForwardedCount}
                  </span>
                )}
              </button>
              <button
                type="button"
                title="Claim Register Upload"
                onClick={() => handleNavigate('claimUpload')}
                className={navItemClass('claimUpload')}
              >
                <FileCheck2 className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Claim Register Upload
                </span>
              </button>

              <div
                className={`px-3 pt-4 pb-1 text-[10px] font-semibold tracking-wider text-slate-500 uppercase ${
                  sidebarCollapsed ? 'md:hidden' : ''
                }`}
              >
                PERSONNEL &amp; WRITERS
              </div>
              <button
                type="button"
                title="Nominal Roll Upload"
                onClick={() => handleNavigate('nominalRollUpload')}
                className={navItemClass('nominalRollUpload')}
              >
                <ClipboardCheck className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Nominal Roll Upload
                </span>
              </button>
              {currentUser.status === 'active' && (
                <button
                  type="button"
                  title="Coy-wise Nominal Roll Upload"
                  onClick={() => handleNavigate('coyNominalRollUpload')}
                  className={navItemClass('coyNominalRollUpload')}
                >
                  <Building2 className="w-4 h-4 shrink-0" />
                  <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                    Coy-wise Nominal Roll Upload
                  </span>
                </button>
              )}
              <button
                type="button"
                title="Writer Approvals"
                onClick={() => handleNavigate('userMgmt')}
                className={`${navItemClass('userMgmt')} ${sidebarCollapsed ? '' : 'justify-between'}`}
              >
                <span className="flex items-center gap-3 min-w-0">
                  <Users className="w-4 h-4 shrink-0" />
                  <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                    Writer Approvals
                  </span>
                </span>
                {pendingApprovalCount > 0 && (
                  <span
                    className={`text-[11px] font-bold bg-amber-500 text-slate-950 px-1.5 py-0.5 rounded tabular-nums shrink-0 ${
                      sidebarCollapsed ? 'md:hidden' : ''
                    }`}
                  >
                    {pendingApprovalCount}
                  </span>
                )}
              </button>

              {currentUser.status === 'active' && (
                <>
                  <div
                    className={`px-3 pt-4 pb-1 text-[10px] font-semibold tracking-wider text-slate-500 uppercase ${
                      sidebarCollapsed ? 'md:hidden' : ''
                    }`}
                  >
                    MONITORING
                  </div>
                  <button
                    type="button"
                    title="Unit Medical Claim Status"
                    onClick={() => handleNavigate('unitMedicalClaimStatus')}
                    className={navItemClass('unitMedicalClaimStatus')}
                  >
                    <BarChart3 className="w-4 h-4 shrink-0" />
                    <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                      Unit Medical Claim Status
                    </span>
                  </button>
                </>
              )}

              <div
                className={`px-3 pt-4 pb-1 text-[10px] font-semibold tracking-wider text-slate-500 uppercase ${
                  sidebarCollapsed ? 'md:hidden' : ''
                }`}
              >
                REFERENCE
              </div>
              <button
                type="button"
                title="CGHS Rate Master"
                onClick={() => handleNavigate('rateMaster')}
                className={navItemClass('rateMaster')}
              >
                <Search className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  CGHS Rate Master
                </span>
              </button>

              <div
                className={`px-3 pt-4 pb-1 text-[10px] font-semibold tracking-wider text-slate-500 uppercase ${
                  sidebarCollapsed ? 'md:hidden' : ''
                }`}
              >
                ACCOUNT
              </div>
              <button
                type="button"
                title="My Profile"
                onClick={() => handleNavigate('myProfile')}
                className={navItemClass('myProfile')}
              >
                <UserIcon className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  My Profile
                </span>
              </button>
              <button
                type="button"
                title="Account Settings"
                onClick={() => handleNavigate('accountSettings')}
                className={navItemClass('accountSettings')}
              >
                <Settings className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Account Settings
                </span>
              </button>
              <button
                type="button"
                title="Sign Out"
                onClick={requestLogout}
                className={`w-full flex items-center ${sidebarCollapsed ? 'md:justify-center md:px-2' : 'gap-3 px-3.5'} py-2 text-xs sm:text-sm font-medium rounded-lg transition-colors text-left text-slate-300 hover:bg-red-700/80 hover:text-white`}
              >
                <LogOut className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>Sign Out</span>
              </button>
            </>
          ) : (
            <>
              <div
                className={`px-3 pt-2 pb-1 text-[10px] font-semibold tracking-wider text-slate-500 uppercase ${
                  sidebarCollapsed ? 'md:hidden' : ''
                }`}
              >
                CONTROL CENTRE
              </div>
              <button
                type="button"
                title="Dashboard"
                onClick={() => handleNavigate('dashboard')}
                className={navItemClass('dashboard')}
              >
                <LayoutDashboard className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Dashboard
                </span>
              </button>

              <div
                className={`px-3 pt-4 pb-1 text-[10px] font-semibold tracking-wider text-slate-500 uppercase ${
                  sidebarCollapsed ? 'md:hidden' : ''
                }`}
              >
                MEDICAL BILL AUDIT
              </div>
              <button
                type="button"
                title="New Bill Audit"
                onClick={() => handleNavigate('newAudit')}
                className={navItemClass('newAudit')}
              >
                <Stethoscope className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  New Bill Audit
                </span>
              </button>
              <button
                type="button"
                title="My Bill History"
                onClick={() => handleNavigate('billHistory')}
                className={navItemClass('billHistory')}
              >
                <History className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  My Bill History
                </span>
              </button>
              <button
                type="button"
                title="All Audit Records"
                onClick={() => handleNavigate('allBills')}
                className={navItemClass('allBills')}
              >
                <FolderOpen className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  All Audit Records
                </span>
              </button>
              <button
                type="button"
                title="Ward Entitlement Calculator"
                onClick={() => handleNavigate('wardCalculator')}
                className={navItemClass('wardCalculator')}
              >
                <Calculator className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Ward Entitlement Calculator
                </span>
              </button>

              <div
                className={`px-3 pt-4 pb-1 text-[10px] font-semibold tracking-wider text-slate-500 uppercase ${
                  sidebarCollapsed ? 'md:hidden' : ''
                }`}
              >
                CLAIM MANAGEMENT
              </div>
              <button
                type="button"
                title="Forwarded Applications"
                onClick={() => handleNavigate('forwardedApplications')}
                className={`${navItemClass('forwardedApplications')} ${sidebarCollapsed ? '' : 'justify-between'}`}
              >
                <span className="flex items-center gap-3 min-w-0">
                  <Inbox className="w-4 h-4 shrink-0" />
                  <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                    Forwarded Applications
                  </span>
                </span>
                {pendingForwardedCount > 0 && (
                  <span
                    className={`text-[11px] font-bold bg-amber-500 text-slate-950 px-1.5 py-0.5 rounded tabular-nums shrink-0 ${
                      sidebarCollapsed ? 'md:hidden' : ''
                    }`}
                  >
                    {pendingForwardedCount}
                  </span>
                )}
              </button>
              <button
                type="button"
                title="Claim Register Upload"
                onClick={() => handleNavigate('claimUpload')}
                className={navItemClass('claimUpload')}
              >
                <FileCheck2 className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Claim Register Upload
                </span>
              </button>

              <div
                className={`px-3 pt-4 pb-1 text-[10px] font-semibold tracking-wider text-slate-500 uppercase ${
                  sidebarCollapsed ? 'md:hidden' : ''
                }`}
              >
                PERSONNEL MANAGEMENT
              </div>
              <button
                type="button"
                title="Account Nominal Roll"
                onClick={() => handleNavigate('nominalRollUpload')}
                className={navItemClass('nominalRollUpload')}
              >
                <ClipboardCheck className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Account Nominal Roll
                </span>
              </button>
              {currentUser.status === 'active' && (
                <button
                  type="button"
                  title="Coy-wise Nominal Roll Upload"
                  onClick={() => handleNavigate('coyNominalRollUpload')}
                  className={navItemClass('coyNominalRollUpload')}
                >
                  <Building2 className="w-4 h-4 shrink-0" />
                  <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                    Coy-wise Nominal Roll Upload
                  </span>
                </button>
              )}
              <button
                type="button"
                title="User Management"
                onClick={() => handleNavigate('userMgmt')}
                className={`${navItemClass('userMgmt')} ${sidebarCollapsed ? '' : 'justify-between'}`}
              >
                <span className="flex items-center gap-3 min-w-0">
                  <Users className="w-4 h-4 shrink-0" />
                  <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                    User Management
                  </span>
                </span>
                {pendingApprovalCount > 0 && (
                  <span
                    className={`text-[11px] font-bold bg-amber-500 text-slate-950 px-1.5 py-0.5 rounded tabular-nums shrink-0 ${
                      sidebarCollapsed ? 'md:hidden' : ''
                    }`}
                  >
                    {pendingApprovalCount}
                  </span>
                )}
              </button>

              <div
                className={`px-3 pt-4 pb-1 text-[10px] font-semibold tracking-wider text-slate-500 uppercase ${
                  sidebarCollapsed ? 'md:hidden' : ''
                }`}
              >
                CGHS RATE MANAGEMENT
              </div>
              <button
                type="button"
                title="CGHS Rate Master"
                onClick={() => handleNavigate('rateMaster')}
                className={navItemClass('rateMaster')}
              >
                <Search className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  CGHS Rate Master
                </span>
              </button>
              <button
                type="button"
                title="Import Master"
                onClick={() => handleNavigate('masterImport')}
                className={navItemClass('masterImport')}
              >
                <FileSpreadsheet className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Import Master
                </span>
              </button>

              <div
                className={`px-3 pt-4 pb-1 text-[10px] font-semibold tracking-wider text-slate-500 uppercase ${
                  sidebarCollapsed ? 'md:hidden' : ''
                }`}
              >
                SYSTEM ADMINISTRATION
              </div>
              <button
                type="button"
                title="Admin Settings"
                onClick={() => handleNavigate('adminSettings')}
                className={navItemClass('adminSettings')}
              >
                <Cog className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Admin Settings
                </span>
              </button>
              <button
                type="button"
                title="Audit Log"
                onClick={() => handleNavigate('auditLog')}
                className={navItemClass('auditLog')}
              >
                <ClipboardList className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Audit Log
                </span>
              </button>
              <button
                type="button"
                title="Login History"
                onClick={() => handleNavigate('loginHistory')}
                className={navItemClass('loginHistory')}
              >
                <LogIn className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Login History
                </span>
              </button>
              <button
                type="button"
                title="Portal Updates"
                onClick={() => handleNavigate('portalUpdates')}
                className={navItemClass('portalUpdates')}
              >
                <Megaphone className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Portal Updates
                </span>
              </button>
              <button
                type="button"
                title="Medical Forms & Downloads"
                onClick={() => handleNavigate('medicalForms')}
                className={navItemClass('medicalForms')}
              >
                <FileDown className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Medical Forms &amp; Downloads
                </span>
              </button>

              {currentUser.status === 'active' && (
                <>
                  <div
                    className={`px-3 pt-4 pb-1 text-[10px] font-semibold tracking-wider text-slate-500 uppercase ${
                      sidebarCollapsed ? 'md:hidden' : ''
                    }`}
                  >
                    MONITORING
                  </div>
                  <button
                    type="button"
                    title="Unit Medical Claim Status"
                    onClick={() => handleNavigate('unitMedicalClaimStatus')}
                    className={navItemClass('unitMedicalClaimStatus')}
                  >
                    <BarChart3 className="w-4 h-4 shrink-0" />
                    <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                      Unit Medical Claim Status
                    </span>
                  </button>
                </>
              )}

              <div
                className={`px-3 pt-4 pb-1 text-[10px] font-semibold tracking-wider text-slate-500 uppercase ${
                  sidebarCollapsed ? 'md:hidden' : ''
                }`}
              >
                MONITORING &amp; ANALYTICS
              </div>
              <button
                type="button"
                title="Usage Overview"
                onClick={() => handleNavigate('monitoringOverview')}
                className={navItemClass('monitoringOverview')}
              >
                <Activity className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Usage Overview
                </span>
              </button>
              <button
                type="button"
                title="Personnel Access History"
                onClick={() => handleNavigate('monitoringPersonnelHistory')}
                className={navItemClass('monitoringPersonnelHistory')}
              >
                <History className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Personnel Access History
                </span>
              </button>
              <button
                type="button"
                title="Coy-wise Utilization"
                onClick={() => handleNavigate('monitoringCoyUtilization')}
                className={navItemClass('monitoringCoyUtilization')}
              >
                <Building2 className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Coy-wise Utilization
                </span>
              </button>
              <button
                type="button"
                title="Security & Verification Logs"
                onClick={() => handleNavigate('monitoringSecurityLogs')}
                className={navItemClass('monitoringSecurityLogs')}
              >
                <ShieldCheck className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Security &amp; Verification Logs
                </span>
              </button>
              <button
                type="button"
                title="MIS Reports"
                onClick={() => handleNavigate('monitoringMisReports')}
                className={navItemClass('monitoringMisReports')}
              >
                <BarChart3 className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  MIS Reports
                </span>
              </button>
              <button
                type="button"
                title="Visitor Location Analytics"
                onClick={() => handleNavigate('monitoringVisitorLocations')}
                className={navItemClass('monitoringVisitorLocations')}
              >
                <MapPin className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Visitor Location Analytics
                </span>
              </button>

              <div
                className={`px-3 pt-4 pb-1 text-[10px] font-semibold tracking-wider text-slate-500 uppercase ${
                  sidebarCollapsed ? 'md:hidden' : ''
                }`}
              >
                ACCOUNT
              </div>
              <button
                type="button"
                title="My Profile"
                onClick={() => handleNavigate('myProfile')}
                className={navItemClass('myProfile')}
              >
                <UserIcon className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  My Profile
                </span>
              </button>
              <button
                type="button"
                title="Change Password"
                onClick={() => {
                  setSidebarOpen(false);
                  setChangePwdOpen(true);
                }}
                className={`w-full flex items-center ${sidebarCollapsed ? 'md:justify-center md:px-2' : 'gap-3 px-3.5'} py-2 text-xs sm:text-sm font-medium rounded-lg transition-colors text-left text-slate-300 hover:bg-slate-800 hover:text-white`}
              >
                <KeyRound className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>
                  Change Password
                </span>
              </button>
              <button
                type="button"
                title="Sign Out"
                onClick={() => {
                  setSidebarOpen(false);
                  requestLogout();
                }}
                className={`w-full flex items-center ${sidebarCollapsed ? 'md:justify-center md:px-2' : 'gap-3 px-3.5'} py-2 text-xs sm:text-sm font-medium rounded-lg transition-colors text-left text-slate-300 hover:bg-red-700/80 hover:text-white`}
              >
                <LogOut className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'md:hidden' : ''}`}>Sign Out</span>
              </button>
            </>
          )}
        </nav>

        {/* User Footer */}
        <div className="p-3 border-t border-slate-800 space-y-2.5">
          <div className={`flex items-center ${sidebarCollapsed ? 'md:justify-center' : 'gap-2.5 px-1'}`}>
            <div className="w-8 h-8 bg-slate-800 border border-slate-700 rounded-full flex items-center justify-center shrink-0">
              <UserIcon className="w-4 h-4 text-slate-300" />
            </div>
            <div className={`min-w-0 flex-1 ${sidebarCollapsed ? 'md:hidden' : ''}`}>
              <div className="text-sm font-semibold text-white truncate">
                {currentUser.rank && isWriter ? `${currentUser.rank} ` : ''}
                {currentUser.fullName}
              </div>
              <div className="text-xs text-slate-400 truncate">
                {isAdmin
                  ? 'Administrator'
                  : isWriter
                    ? `${currentUser.coy ? `${currentUser.coy} · ` : ''}${isApprovedHqrsWriter ? 'HQrs Writer' : 'Company Writer'}`
                    : 'Auditor'}
              </div>
            </div>
          </div>

          <div
            className={`flex items-center justify-between px-1 text-xs text-slate-400 tabular-nums ${
              sidebarCollapsed ? 'md:hidden' : ''
            }`}
          >
            <span className="flex items-center gap-1">
              <Clock className="w-3.5 h-3.5" />
              <span>Session</span>
            </span>
            <span className="font-mono">{sessionRemainingStr}</span>
          </div>

          <div className={`grid gap-1.5 ${sidebarCollapsed ? 'md:grid-cols-1' : 'grid-cols-2'}`}>
            <button
              type="button"
              title="Change Password"
              onClick={() => setChangePwdOpen(true)}
              className="flex items-center justify-center gap-1 py-1.5 px-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-xs font-medium whitespace-nowrap"
            >
              <KeyRound className="w-3.5 h-3.5 shrink-0" />
              <span className={sidebarCollapsed ? 'md:hidden' : ''}>Password</span>
            </button>
            <button
              type="button"
              title="Sign Out"
              onClick={requestLogout}
              className="flex items-center justify-center gap-1 py-1.5 px-2 bg-slate-800 hover:bg-red-700 text-slate-200 rounded-lg text-xs font-medium whitespace-nowrap"
            >
              <LogOut className="w-3.5 h-3.5 shrink-0" />
              <span className={sidebarCollapsed ? 'md:hidden' : ''}>Sign Out</span>
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <div
        className={`flex-1 min-w-0 flex flex-col transition-all duration-200 print:ml-0 ${
          sidebarCollapsed ? 'md:ml-16' : 'md:ml-64'
        }`}
      >
        <header className="bg-white border-b border-slate-200 sticky top-0 z-20 px-4 sm:px-6 py-3 flex items-center justify-between flex-wrap gap-3 print:hidden">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setSidebarOpen(true)}
              aria-label="Open navigation menu"
              className="md:hidden p-2 border border-slate-300 rounded-lg text-slate-700 hover:bg-slate-100 shrink-0"
            >
              <Menu className="w-4 h-4" />
            </button>
            <div className="min-w-0">
              {isWriter && PAGE_META[resolvedWriterPage]?.breadcrumbGroup && (
                <div className="text-[11px] font-semibold tracking-wide text-slate-500 uppercase truncate">
                  {PAGE_META[resolvedWriterPage].breadcrumbGroup} /{' '}
                  <span className="text-slate-700">{PAGE_META[resolvedWriterPage].title}</span>
                </div>
              )}
              {!isWriter && !isAdmin && getUserBreadcrumbGroup(activePage) && (
                <div className="text-[11px] font-semibold tracking-wide text-slate-500 uppercase truncate">
                  {getUserBreadcrumbGroup(activePage)} /{' '}
                  <span className="text-slate-700">
                    {activePage === 'userMgmt'
                      ? 'Writer Approvals'
                      : PAGE_META[activePage]?.title || 'Dashboard'}
                  </span>
                </div>
              )}
              {isAdmin && getAdminBreadcrumbGroup(activePage) && (
                <div className="text-[11px] font-semibold tracking-wide text-slate-500 uppercase truncate">
                  {getAdminBreadcrumbGroup(activePage)} /{' '}
                  <span className="text-slate-700">
                    {PAGE_META[activePage]?.title || 'Dashboard'}
                  </span>
                </div>
              )}
              <h2 className="font-display text-lg font-bold text-slate-900 truncate">
                {isWriter
                  ? PAGE_META[resolvedWriterPage].title
                  : activePage === 'userMgmt' && !isAdmin
                    ? 'Writer Approvals'
                    : PAGE_META[activePage]?.title || 'Dashboard'}
              </h2>
              <p className="text-xs text-slate-500 truncate">
                {isWriter
                  ? PAGE_META[resolvedWriterPage].subtitle
                  : activePage === 'userMgmt' && !isAdmin
                    ? 'Review, approve, or reject Company Writer registrations'
                    : PAGE_META[activePage]?.subtitle || ''}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-3 shrink-0 flex-wrap">
            {!isWriter && supabaseEnabled && draftSaveStatus === 'saving' && (
              <span className="text-xs text-blue-700 font-medium whitespace-nowrap">
                Saving...
              </span>
            )}
            {!isWriter && supabaseEnabled && draftSaveStatus === 'saved' && (
              <span className="text-xs text-emerald-700 font-medium whitespace-nowrap">
                Saved successfully
              </span>
            )}
            {!isWriter && supabaseEnabled && draftSaveStatus === 'error' && (
              <button
                type="button"
                onClick={() => void persistDraftWithRetry(draft)}
                className="text-xs text-red-700 bg-red-50 border border-red-200 px-2.5 py-1 rounded-md font-medium hover:bg-red-100 whitespace-nowrap"
              >
                Unable to save. Please retry
              </button>
            )}
            <span className="hidden lg:inline text-xs text-slate-500 tabular-nums whitespace-nowrap">
              {todayLabel}
            </span>
            {!isWriter && (
              <button
                type="button"
                onClick={() => handleNavigate('newAudit')}
                className="bg-blue-700 hover:bg-blue-800 text-white px-3 sm:px-4 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0"
              >
                <Plus className="w-4 h-4" />
                <span>New Audit</span>
              </button>
            )}
            <button
              type="button"
              onClick={requestLogout}
              className="border border-slate-300 hover:bg-slate-100 text-slate-700 px-3 py-2 rounded-lg text-xs font-medium flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Sign Out</span>
            </button>
          </div>
        </header>

        <main className="p-6 flex-1">
          {isWriter ? (
            <>
              {resolvedWriterPage === 'coyMedicalClaimStatus' ? (
                <CoyMedicalClaimStatusPage
                  currentUser={currentUser}
                  supabaseEnabled={supabaseEnabled}
                  sbFetch={sbFetch}
                  onToast={addToast}
                />
              ) : resolvedWriterPage === 'coyNominalRollUpload' && isApprovedHqrsWriter ? (
                <CoyNominalRollUploadPage
                  currentUser={currentUser}
                  supabaseEnabled={supabaseEnabled}
                  sbFetch={sbFetch}
                  onLogAudit={appendAudit}
                  onToast={addToast}
                />
              ) : resolvedWriterPage === 'myProfile' ? (
                <AccountSettingsPage
                  currentUser={currentUser}
                  mode="profile"
                  sessionTimeoutMinutes={persisted.config.sessionTimeout || 30}
                  onNavigateSettings={() => handleNavigate('accountSettings')}
                  onNavigateProfile={() => handleNavigate('myProfile')}
                  onOpenChangePassword={() => setChangePwdOpen(true)}
                  onSelfDeleteAccount={handleSelfDeleteAccount}
                />
              ) : resolvedWriterPage === 'accountSettings' ? (
                <AccountSettingsPage
                  currentUser={currentUser}
                  mode="settings"
                  sessionTimeoutMinutes={persisted.config.sessionTimeout || 30}
                  onNavigateSettings={() => handleNavigate('accountSettings')}
                  onNavigateProfile={() => handleNavigate('myProfile')}
                  onOpenChangePassword={() => setChangePwdOpen(true)}
                  onSelfDeleteAccount={handleSelfDeleteAccount}
                />
              ) : resolvedWriterPage === 'writerDrafts' ? (
                <WriterSavedDraftsView
                  workspace={writerWorkspace}
                  onNavigateToEntry={() => handleNavigate('writerDashboard')}
                />
              ) : resolvedWriterPage === 'writerForwarded' ? (
                <WriterForwardedApplicationsView
                  currentUser={currentUser}
                  workspace={writerWorkspace}
                  onNavigateToEntry={() => handleNavigate('writerDashboard')}
                />
              ) : (
                <WriterApplicationEntryView
                  currentUser={currentUser}
                  workspace={writerWorkspace}
                />
              )}
              <WriterSharedModals currentUser={currentUser} workspace={writerWorkspace} />
            </>
          ) : (
            <>
              {activePage === 'dashboard' &&
                (isAdmin ? (
                  <DashboardPage
                    currentUser={currentUser}
                    bills={persisted.bills}
                    masterCount={persisted.cghsMaster.length}
                    users={persisted.users}
                    forwardedClaims={forwardedClaims}
                    auditLogCount={persisted.auditLog.length}
                    loginHistoryCount={persisted.loginHistory.length}
                    supabaseEnabled={supabaseEnabled}
                    sbFetch={sbFetch}
                    onNavigate={handleNavigate}
                    onOpenForwardedWithFilter={openForwardedWithFilter}
                    onOpenUserMgmtWithFilter={openUserMgmtWithFilter}
                  />
                ) : (
                  <UserDashboardPage
                    currentUser={currentUser}
                    bills={persisted.bills}
                    masterCount={persisted.cghsMaster.length}
                    users={persisted.users.filter((u) => u.role === 'writer')}
                    forwardedClaims={forwardedClaims}
                    supabaseEnabled={supabaseEnabled}
                    sbFetch={sbFetch}
                    onNavigate={handleNavigate}
                    onOpenForwardedWithFilter={openForwardedWithFilter}
                  />
                ))}

              {activePage === 'wardCalculator' &&
                isAuthorizedPageForUser('wardCalculator', currentUser) && (
                <WardEntitlementCalculatorPage
                  config={persisted.config}
                  value={wardCalcDraft}
                  onChange={setWardCalcDraft}
                  onLogAudit={appendAudit}
                />
              )}

              {activePage === 'forwardedApplications' &&
                isAuthorizedPageForUser('forwardedApplications', currentUser) && (
                <ForwardedApplicationsPage
                  currentUser={currentUser}
                  claims={forwardedClaims}
                  loading={forwardedClaimsLoading}
                  supabaseEnabled={supabaseEnabled}
                  sbFetch={sbFetch}
                  initialStatusFilter={forwardedStatusDeepLink.filter}
                  statusFilterTrigger={forwardedStatusDeepLink.key}
                  onRefresh={() => loadForwardedClaims(false)}
                  onClaimUpdated={(updatedClaim) => {
                    setForwardedClaims((prev) =>
                      dedupeForwardedClaims(
                        prev.some((c) => c.id === updatedClaim.id)
                          ? prev.map((c) => (c.id === updatedClaim.id ? updatedClaim : c))
                          : [updatedClaim, ...prev]
                      )
                    );
                  }}
                  onClaimDeleted={(applicationId, updatedClaim) => {
                    setForwardedClaims((prev) =>
                      updatedClaim
                        ? dedupeForwardedClaims(
                            prev.some((c) => c.id === applicationId)
                              ? prev.map((c) => (c.id === applicationId ? updatedClaim : c))
                              : [updatedClaim, ...prev]
                          )
                        : prev.filter((c) => c.id !== applicationId)
                    );
                    void loadForwardedClaims(true);
                  }}
                  onLogAudit={appendAudit}
                  onToast={addToast}
                />
              )}

              {activePage === 'newAudit' && isAuthorizedPageForUser('newAudit', currentUser) && (
                <NewAuditPage
                  key={draftSessionId}
                  draft={draft}
                  draftSessionId={draftSessionId}
                  onChangeDraft={setDraft}
                  cghsMaster={persisted.cghsMaster}
                  medicalSynonyms={persisted.medicalSynonyms}
                  onSaveMedicalSynonym={handleSaveMedicalSynonym}
                  config={persisted.config}
                  currentUser={currentUser}
                  supabaseEnabled={supabaseEnabled}
                  authedFetch={supabaseEnabled ? sbFetch : undefined}
                  savingBill={savingBill}
                  draftSaveStatus={draftSaveStatus}
                  onSaveDraft={handleSaveDraftManual}
                  onSaveBill={handleSaveBill}
                  onLogAudit={appendAudit}
                  onToast={addToast}
                />
              )}

              {activePage === 'billHistory' &&
                isAuthorizedPageForUser('billHistory', currentUser) && (
                <BillHistoryPage
                  mode="mine"
                  currentUser={currentUser}
                  bills={persisted.bills}
                  onLoadBillForEdit={handleLoadBillForEdit}
                  onDeleteBill={handleDeleteBill}
                  onLogAudit={appendAudit}
                  onToast={addToast}
                />
              )}

              {activePage === 'allBills' && isAuthorizedPageForUser('allBills', currentUser) && (
                <BillHistoryPage
                  mode="all"
                  currentUser={currentUser}
                  bills={persisted.bills}
                  onLoadBillForEdit={handleLoadBillForEdit}
                  onDeleteBill={handleDeleteBill}
                  onLogAudit={appendAudit}
                  onToast={addToast}
                />
              )}

              {activePage === 'rateMaster' &&
                isAuthorizedPageForUser('rateMaster', currentUser) && (
                <RateMasterPage cghsMaster={persisted.cghsMaster} />
              )}

              {activePage === 'masterImport' &&
                isAuthorizedPageForUser('masterImport', currentUser) && (
                <MasterImportPage
                  cghsMaster={persisted.cghsMaster}
                  importHistory={persisted.importHistory}
                  currentUsername={currentUser.username}
                  onImportMaster={handleImportMaster}
                  onClearMaster={handleClearMaster}
                  onLogAudit={appendAudit}
                  onToast={addToast}
                />
              )}

              {activePage === 'claimUpload' &&
                isAuthorizedPageForUser('claimUpload', currentUser) && (
                <AdminClaimUploadPage
                  portalRole={isAdmin ? 'admin' : 'user'}
                  supabaseEnabled={supabaseEnabled}
                  sbFetch={sbFetch}
                  onLogAudit={appendAudit}
                  onToast={addToast}
                />
              )}

              {activePage === 'nominalRollUpload' &&
                isAuthorizedPageForUser('nominalRollUpload', currentUser) && (
                <NominalRollUploadPage
                  supabaseEnabled={supabaseEnabled}
                  sbFetch={sbFetch}
                  onLogAudit={appendAudit}
                  onToast={addToast}
                />
              )}

              {activePage === 'coyNominalRollUpload' &&
                isAuthorizedPageForUser('coyNominalRollUpload', currentUser) && (
                  <CoyNominalRollUploadPage
                    currentUser={currentUser}
                    supabaseEnabled={supabaseEnabled}
                    sbFetch={sbFetch}
                    onLogAudit={appendAudit}
                    onToast={addToast}
                  />
                )}

              {activePage === 'unitMedicalClaimStatus' &&
                isAuthorizedPageForUser('unitMedicalClaimStatus', currentUser) && (
                  <UnitMedicalClaimStatusPage
                    currentUser={currentUser}
                    supabaseEnabled={supabaseEnabled}
                    sbFetch={sbFetch}
                    onToast={addToast}
                  />
                )}

              {activePage === 'adminSettings' &&
                isAuthorizedPageForUser('adminSettings', currentUser) && (
                <AdminSettingsPage
                  config={persisted.config}
                  cghsMaster={persisted.cghsMaster}
                  medicalSynonyms={persisted.medicalSynonyms}
                  onDeleteMedicalSynonym={handleDeleteMedicalSynonym}
                  supabaseEnabled={supabaseEnabled}
                  sbFetch={sbFetch}
                  onSaveConfig={handleSaveConfig}
                  onExportAllData={handleExportAllData}
                  onRestoreBackup={handleRestoreBackup}
                  onLogAudit={appendAudit}
                  onToast={addToast}
                  onDirtyChange={setAdminSettingsDirty}
                />
              )}

              {activePage === 'userMgmt' && isAuthorizedPageForUser('userMgmt', currentUser) && (
                <UserManagementPage
                  users={persisted.users}
                  currentUser={currentUser}
                  writerOnlyMode={!isAdmin}
                  initialStatusFilter={isAdmin ? userMgmtStatusDeepLink.filter : 'pending'}
                  statusFilterTrigger={isAdmin ? userMgmtStatusDeepLink.key : undefined}
                  onApproveUser={handleApproveUser}
                  onRejectUser={handleRejectUser}
                  onCreateSupabaseUser={
                    supabaseEnabled && isAdmin
                      ? async (payload) => {
                          try {
                            const resp = await sbFetch('/api/supabase/admin/users', {
                              method: 'POST',
                              body: JSON.stringify(payload),
                            });
                            const { data, rawText, isJson } = await safeParseJsonResponse<{
                              error?: string;
                            }>(resp);
                            if (!resp.ok || !isJson) {
                              return {
                                ok: false,
                                error: extractSafeApiError(
                                  resp,
                                  data,
                                  rawText,
                                  'Failed to create user.'
                                ),
                              };
                            }
                            if (payload.role === 'writer') {
                              notifyWriterContactsUpdated();
                            }
                            return { ok: true };
                          } catch {
                            return { ok: false, error: 'Unable to reach Supabase backend.' };
                          }
                        }
                      : undefined
                  }
                  onResetSupabasePassword={
                    supabaseEnabled && isAdmin
                      ? async (username, newPassword) => {
                          try {
                            const resp = await sbFetch(
                              `/api/supabase/admin/users/${encodeURIComponent(username)}/password`,
                              {
                                method: 'PUT',
                                body: JSON.stringify({ newPassword }),
                              }
                            );
                            const { data, rawText, isJson } = await safeParseJsonResponse<{
                              error?: string;
                            }>(resp);
                            if (!resp.ok || !isJson) {
                              return {
                                ok: false,
                                error: extractSafeApiError(
                                  resp,
                                  data,
                                  rawText,
                                  'Failed to reset password.'
                                ),
                              };
                            }
                            return { ok: true };
                          } catch {
                            return { ok: false, error: 'Unable to reach Supabase backend.' };
                          }
                        }
                      : undefined
                  }
                  onUpdateUsers={(nextUsers, action, details, toastMsg) => {
                    if (supabaseEnabled) {
                      for (const nextU of nextUsers) {
                        const prevU = persisted.users.find((u) => u.username === nextU.username);
                        if (
                          prevU &&
                          (prevU.role !== nextU.role ||
                            prevU.status !== nextU.status ||
                            prevU.fullName !== nextU.fullName ||
                            prevU.email !== nextU.email ||
                            prevU.mobile !== nextU.mobile ||
                            prevU.coy !== nextU.coy ||
                            prevU.cisfNo !== nextU.cisfNo ||
                            prevU.rank !== nextU.rank)
                        ) {
                          void sbFetch(
                            `/api/supabase/admin/users/${encodeURIComponent(nextU.username)}`,
                            {
                              method: 'PUT',
                              body: JSON.stringify({
                                role: nextU.role,
                                status: nextU.status,
                                fullName: nextU.fullName,
                                email: nextU.email,
                                mobile: nextU.mobile,
                                coy: nextU.coy,
                                cisfNo: nextU.cisfNo,
                                rank: nextU.rank,
                              }),
                            }
                          )
                            .then(() => {
                              if (nextU.role === 'writer' || prevU.role === 'writer') {
                                notifyWriterContactsUpdated();
                              }
                            })
                            .catch(() => {});
                        }
                      }
                      for (const prevU of persisted.users) {
                        if (!nextUsers.some((u) => u.username === prevU.username)) {
                          void sbFetch(
                            `/api/supabase/admin/users/${encodeURIComponent(prevU.username)}`,
                            { method: 'DELETE' }
                          )
                            .then(() => {
                              if (prevU.role === 'writer') {
                                notifyWriterContactsUpdated();
                              }
                            })
                            .catch(() => {});
                        }
                      }
                    } else {
                      notifyWriterContactsUpdated();
                    }
                    setPersisted((prev) => {
                      if (!supabaseEnabled) savePersistedState({ users: nextUsers });
                      return { ...prev, users: nextUsers };
                    });
                    appendAudit(action, details);
                    addToast(toastMsg, 'success');
                  }}
                  onToast={addToast}
                />
              )}

              {activePage === 'auditLog' && isAuthorizedPageForUser('auditLog', currentUser) && (
                <AuditLogPage
                  auditLog={persisted.auditLog}
                  onClear={() => {
                    if (supabaseEnabled) {
                      addToast(
                        'Audit logs are permanently retained in Supabase for compliance.',
                        'info'
                      );
                      return;
                    }
                    setPersisted((prev) => {
                      savePersistedState({ auditLog: [] });
                      return { ...prev, auditLog: [] };
                    });
                    addToast('Audit log cleared.', 'info');
                  }}
                />
              )}

              {activePage === 'loginHistory' &&
                isAuthorizedPageForUser('loginHistory', currentUser) && (
                <LoginHistoryPage loginHistory={persisted.loginHistory} />
              )}

              {isAdmin &&
                isAuthorizedPageForUser(activePage, currentUser) &&
                (activePage === 'monitoringOverview' ||
                  activePage === 'monitoringPersonnelHistory' ||
                  activePage === 'monitoringCoyUtilization' ||
                  activePage === 'monitoringSecurityLogs' ||
                  activePage === 'monitoringMisReports' ||
                  activePage === 'monitoringVisitorLocations') && (
                  <PortalMonitoringPage
                    activeSubPage={activePage as MonitoringSubPage}
                    supabaseEnabled={supabaseEnabled}
                    sbFetch={sbFetch}
                    onNavigate={handleNavigate}
                    onToast={addToast}
                  />
                )}

              {isAdmin &&
                activePage === 'portalUpdates' &&
                isAuthorizedPageForUser('portalUpdates', currentUser) && (
                  <PortalUpdatesAdminPage
                    supabaseEnabled={supabaseEnabled}
                    sbFetch={sbFetch}
                    onToast={addToast}
                  />
                )}

              {isAdmin &&
                activePage === 'medicalForms' &&
                isAuthorizedPageForUser('medicalForms', currentUser) && (
                  <MedicalFormsAdminPage
                    supabaseEnabled={supabaseEnabled}
                    sbFetch={sbFetch}
                    onToast={addToast}
                  />
                )}

              {activePage === 'myProfile' &&
                isAuthorizedPageForUser('myProfile', currentUser) && (
                <AccountSettingsPage
                  currentUser={currentUser}
                  mode="profile"
                  sessionTimeoutMinutes={persisted.config.sessionTimeout || 30}
                  onNavigateSettings={() => handleNavigate('accountSettings')}
                  onNavigateProfile={() => handleNavigate('myProfile')}
                  onOpenChangePassword={() => setChangePwdOpen(true)}
                  onSelfDeleteAccount={handleSelfDeleteAccount}
                />
              )}

              {activePage === 'accountSettings' &&
                isAuthorizedPageForUser('accountSettings', currentUser) && (
                <AccountSettingsPage
                  currentUser={currentUser}
                  mode="settings"
                  sessionTimeoutMinutes={persisted.config.sessionTimeout || 30}
                  onNavigateSettings={() => handleNavigate('accountSettings')}
                  onNavigateProfile={() => handleNavigate('myProfile')}
                  onOpenChangePassword={() => setChangePwdOpen(true)}
                  onSelfDeleteAccount={handleSelfDeleteAccount}
                />
              )}
            </>
          )}
        </main>
      </div>

      {/* Auth & Session Modals */}
      <FirstLoginModal
        open={Boolean(currentUser.mustChangePassword)}
        username={currentUser.username}
        onSubmit={handleFirstPasswordChange}
        onLogout={() => performLogout(true)}
      />

      <ChangePasswordModal
        open={changePwdOpen}
        onClose={() => setChangePwdOpen(false)}
        onSubmit={handleChangeOwnPassword}
      />

      <SessionWarningModal
        open={sessionWarningOpen}
        countdownSeconds={warningCountdown}
        onExtend={extendSession}
        onLogout={() => performLogout(true)}
      />

      {logoutConfirmOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setLogoutConfirmOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="logout-unsaved-warning-title"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-xl border border-slate-200 shadow-2xl max-w-md w-full overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center gap-2.5 bg-amber-50">
              <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0" />
              <h3
                id="logout-unsaved-warning-title"
                className="font-display text-sm font-bold text-slate-900"
              >
                {currentUser?.role === 'writer'
                  ? 'Unsaved Medical Application Data'
                  : 'Unsaved Medical Bill Audit Data'}
              </h3>
            </div>
            <div className="p-5 text-xs text-slate-700 leading-relaxed">
              {currentUser?.role === 'writer'
                ? 'You have unsaved entries or claims in your Medical Application Entry form. Signing out now will discard this unsaved work.'
                : 'You have unsaved changes or uploaded attachments in your New Bill Audit draft. Signing out now will discard unsaved work.'}
            </div>
            <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setLogoutConfirmOpen(false)}
                className="px-3.5 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 rounded-lg"
              >
                Stay &amp; Save Draft
              </button>
              <button
                type="button"
                onClick={() => performLogout(false)}
                className="px-3.5 py-2 text-xs font-bold text-white bg-red-600 hover:bg-red-700 rounded-lg"
              >
                Discard &amp; Logout
              </button>
            </div>
          </div>
        </div>
      )}

      {pendingDiscardBillLoadId && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setPendingDiscardBillLoadId(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="bill-overwrite-warning-title"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-xl border border-slate-200 shadow-2xl max-w-md w-full overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center gap-2.5 bg-amber-50">
              <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0" />
              <h3
                id="bill-overwrite-warning-title"
                className="font-display text-sm font-bold text-slate-900"
              >
                Replace Active Audit Draft?
              </h3>
            </div>
            <div className="p-5 text-xs text-slate-700 leading-relaxed">
              You have unsaved changes in your current New Bill Audit draft. Loading another bill for editing will replace your current draft.
            </div>
            <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingDiscardBillLoadId(null)}
                className="px-3.5 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 rounded-lg"
              >
                Keep Current Draft
              </button>
              <button
                type="button"
                onClick={() => applyLoadedBillForEdit(pendingDiscardBillLoadId)}
                className="px-3.5 py-2 text-xs font-bold text-white bg-blue-700 hover:bg-blue-800 rounded-lg"
              >
                Discard &amp; Load Bill
              </button>
            </div>
          </div>
        </div>
      )}
      {pendingAdminLeaveNav && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setPendingAdminLeaveNav(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="admin-settings-unsaved-warning-title"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-xl border border-slate-200 shadow-2xl max-w-md w-full overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center gap-2.5 bg-amber-50">
              <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0" />
              <h3
                id="admin-settings-unsaved-warning-title"
                className="font-display text-sm font-bold text-slate-900"
              >
                Unsaved Admin Settings Changes
              </h3>
            </div>
            <div className="p-5 text-xs text-slate-700 leading-relaxed">
              You have unsaved configuration edits in Admin Settings. Leaving this page now will discard those unsaved changes.
            </div>
            <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingAdminLeaveNav(null)}
                className="px-3.5 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 rounded-lg"
              >
                Stay &amp; Save
              </button>
              <button
                type="button"
                onClick={confirmLeaveAdminSettings}
                className="px-3.5 py-2 text-xs font-bold text-white bg-amber-600 hover:bg-amber-700 rounded-lg"
              >
                Discard &amp; Continue
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
