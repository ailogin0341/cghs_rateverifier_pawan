import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ClipboardList,
  Clock,
  Cog,
  FileCheck2,
  FileSpreadsheet,
  FolderOpen,
  History,
  KeyRound,
  LayoutDashboard,
  LogIn,
  LogOut,
  Menu,
  Plus,
  Search,
  Shield,
  Stethoscope,
  User as UserIcon,
  Users,
  X,
} from 'lucide-react';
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
  RegisterUserModal,
  SessionWarningModal,
} from './components/AuthModals';
import { BillHistoryPage } from './components/BillHistoryPage';
import { ClaimStatusPortalPage } from './components/ClaimStatusPortalPage';
import { DashboardPage } from './components/DashboardPage';
import { LoginScreen } from './components/LoginScreen';
import { MasterImportPage } from './components/MasterImportPage';
import { MobileScannerPage } from './components/MobileScannerPage';
import { AuditDraft, NewAuditPage } from './components/NewAuditPage';
import { RateMasterPage } from './components/RateMasterPage';
import { ToastContainer } from './components/ToastContainer';
import { getBrowserSupabaseClient } from './lib/supabaseClient';
import {
  AppPage,
  AuditLogEntry,
  BillRecord,
  CghsRate,
  ImportHistoryEntry,
  LoginHistoryEntry,
  SystemConfig,
  ToastMessage,
  ToastType,
  User,
} from './types/cghs';
import { extractSafeApiError, safeParseJsonResponse } from './utils/safeJson';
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

const INITIAL_DRAFT: AuditDraft = {
  empName: '',
  cisfNo: '',
  billRef: '',
  basicPay: '',
  wardOverride: '',
  hospital: '',
  city: '',
  cityClass: 'Y-City',
  tier: 'TIER II',
  facility: 'NABH',
  entries: [],
  files: [],
};

const PAGE_META: Record<AppPage, { title: string; subtitle: string }> = {
  dashboard: { title: 'Dashboard', subtitle: 'Overview of audit activities' },
  newAudit: { title: 'New Bill Audit', subtitle: 'Upload and audit medical bills' },
  billHistory: { title: 'My Bill History', subtitle: 'Your past audit records' },
  allBills: { title: 'All Audit Records', subtitle: 'View all audited bills across users' },
  rateMaster: { title: 'CGHS Rate Master', subtitle: 'Search and browse CGHS rates' },
  masterImport: { title: 'Import Master Data', subtitle: 'Upload CGHS master Excel' },
  claimUpload: {
    title: 'Claim Register Upload',
    subtitle: 'Upload, preview & manage Excel medical claim registers',
  },
  adminSettings: { title: 'Admin Settings', subtitle: 'Configure APIs, slabs, and security' },
  userMgmt: { title: 'User Management', subtitle: 'Manage system users and roles' },
  auditLog: { title: 'Audit Log', subtitle: 'System activity trail' },
  loginHistory: { title: 'Login History', subtitle: 'All authentication attempts' },
};

const ADMIN_ONLY_PAGES: AppPage[] = [
  'masterImport',
  'allBills',
  'adminSettings',
  'userMgmt',
  'auditLog',
  'loginHistory',
];

function isClaimStatusRouteActive(): boolean {
  if (typeof window === 'undefined') return false;
  const pathname = window.location.pathname.replace(/\/+$/, '') || '/';
  const params = new URLSearchParams(window.location.search);
  return pathname === '/claim-status' || params.get('claimStatus') === '1';
}

export default function App() {
  const [persisted, setPersisted] = useState<PersistedState>(() => loadPersistedState());
  const [supabaseEnabled, setSupabaseEnabled] = useState(false);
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
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [registerOpen, setRegisterOpen] = useState(false);
  const [changePwdOpen, setChangePwdOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sessionWarningOpen, setSessionWarningOpen] = useState(false);
  const [sessionRemainingStr, setSessionRemainingStr] = useState('30:00');
  const [warningCountdown, setWarningCountdown] = useState(60);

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
        if (refResp.ok) {
          const { data: refData } = await safeParseJsonResponse<{
            accessToken?: string;
            refreshToken?: string;
            expiresAt?: number;
          }>(refResp);
          if (!refData) return fetch(url, { ...init, headers: new Headers(init.headers || {}) });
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
    return fetch(url, { ...init, headers });
  }, []);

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
          role: 'admin' | 'user';
          status: 'active' | 'inactive' | 'pending' | 'rejected';
          mustChangePassword?: boolean;
          registeredVia: 'self' | 'admin';
          reviewedAt?: string | null;
          reviewedBy?: string | null;
          lastLogin: string | null;
          createdAt: string;
        };
        bills?: BillRecord[];
        cghsMaster?: CghsRate[];
        ratesSkipped?: boolean;
        config?: Partial<SystemConfig> | null;
        importHistory?: ImportHistoryEntry[];
        users?: Array<{
          id?: string;
          username: string;
          fullName: string;
          email: string;
          mobile?: string;
          role: 'admin' | 'user';
          status: 'active' | 'inactive' | 'pending' | 'rejected';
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

      const nextDraft: AuditDraft = boot.savedDraft
        ? { ...INITIAL_DRAFT, ...boot.savedDraft, files: [] }
        : INITIAL_DRAFT;
      lastSyncedDraftJsonRef.current = JSON.stringify(nextDraft);
      setDraft(nextDraft);
      if (boot.savedDraft) {
        setDraftSessionId((n) => n + 1);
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
        mustChangePassword: Boolean(boot.profile.mustChangePassword),
        failedAttempts: 0,
        lockedUntil: null,
        lastLogin: boot.profile.lastLogin,
        registeredVia: boot.profile.registeredVia,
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

    const initBackendMode = async () => {
      try {
        const resp = await fetch('/api/supabase/status');
        if (resp.ok) {
          const { data: status, isJson } = await safeParseJsonResponse<{
            enabled?: boolean;
            keysSwapped?: boolean;
            anonIsSecretOnly?: boolean;
            missingEnvVars?: string[];
            url?: string;
            anonKey?: string;
            needsInitialAdmin?: boolean;
          }>(resp);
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
                    setAuthChecking(false);
                    void ratesPromise;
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

            if (active) setAuthChecking(false);
            return;
          } else if (active && !status.keysSwapped && !status.anonIsSecretOnly) {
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
          addToast(
            `Backend API unreachable (/api/supabase/status returned HTTP ${resp.status}). Ensure serverless API routes are deployed.`,
            'error'
          );
        }
      } catch {
        if (active) {
          addToast(
            'Unable to reach backend API (/api/supabase/status). Running in offline local mode.',
            'error'
          );
        }
      }
      if (!active) return;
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
          lastActivityRef.current = Date.now();
          appendAudit('AUTO_LOGIN', `Auto-login for ${found.username}`, found.username);
        } else {
          clearRememberedSession();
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
      setPendingRememberMe(false);
      setSessionWarningOpen(false);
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
    rememberMe: boolean
  ): Promise<{ ok: boolean; error?: string; lockedMessage?: string }> => {
    if (supabaseEnabled) {
      try {
        const resp = await fetch('/api/supabase/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            identifier: username.trim(),
            password,
            device: getDeviceId(),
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
            role: 'admin' | 'user';
            status: 'active' | 'inactive' | 'pending' | 'rejected';
            registeredVia: 'self' | 'admin';
            lastLogin: string | null;
            createdAt: string;
          };
          error?: string;
        }>(resp);
        const data = parsedData ?? {};
        if (!resp.ok || !isJson || !data.accessToken || !data.user) {
          return {
            ok: false,
            error: extractSafeApiError(
              resp,
              data,
              rawText,
              'Invalid email/username or password.'
            ),
          };
        }
        if (data.user.status !== 'active') {
          return {
            ok: false,
            error:
              data.user.status === 'pending'
                ? 'Your account is Pending Administrator Approval. You cannot sign in until approved.'
                : data.user.status === 'rejected'
                  ? 'Your registration request was rejected by an Administrator. Access denied.'
                  : 'Your account has been deactivated by an Administrator.',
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
        setActivePage('dashboard');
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
            setCurrentUser((prev) => (prev ? { ...prev, ...hydratedUser } : hydratedUser));
          }
        });
        void hydrateRatesInBackground(accessToken);

        return { ok: true };
      } catch {
        return { ok: false, error: 'Unable to connect to authentication server.' };
      }
    }
    const user = persisted.users.find(
      (u) => u.username.toLowerCase() === username.toLowerCase()
    );

    if (!user) {
      appendLoginHistory(username, false, 'User not found');
      return { ok: false, error: 'Invalid username or password.' };
    }

    if (user.status !== 'active') {
      const reasonLabel =
        user.status === 'pending'
          ? 'Pending Administrator approval'
          : user.status === 'rejected'
            ? 'Registration rejected'
            : 'Account inactive';
      appendLoginHistory(username, false, reasonLabel);
      return {
        ok: false,
        error:
          user.status === 'pending'
            ? 'Your account is Pending Administrator Approval. You cannot sign in until an Administrator approves your request.'
            : user.status === 'rejected'
              ? 'Your registration request was rejected by an Administrator. Access denied.'
              : 'Account is deactivated. Contact administrator.',
      };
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
    appendAudit('LOGIN_SUCCESS', `User ${user.username} signed in`, user.username);

    lastActivityRef.current = Date.now();
    warningShownRef.current = false;
    setCurrentUser(loggedInUser);
    setActivePage('dashboard');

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

  const handleForgotPassword = async (
    username: string,
    adminKey: string,
    newPassword: string
  ): Promise<{ ok: boolean; error?: string }> => {
    if (adminKey !== persisted.config.adminSecretKey) {
      return { ok: false, error: 'Invalid admin secret key.' };
    }
    const target = persisted.users.find(
      (u) => u.username.toLowerCase() === username.toLowerCase()
    );
    if (!target) {
      return { ok: false, error: 'Username not found.' };
    }
    const newHash = await hashPassword(newPassword);
    setPersisted((prev) => {
      const nextUsers = prev.users.map((u) =>
        u.username === target.username
          ? {
              ...u,
              passwordHash: newHash,
              mustChangePassword: false,
              failedAttempts: 0,
              lockedUntil: null,
              lastPasswordChange: new Date().toISOString(),
            }
          : u
      );
      savePersistedState({ users: nextUsers });
      return { ...prev, users: nextUsers };
    });
    appendAudit('PASSWORD_RESET', `Password reset via secret key for ${target.username}`);
    addToast('Password reset successfully. You can now sign in.', 'success');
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
    if (ADMIN_ONLY_PAGES.includes(page) && currentUser?.role !== 'admin') {
      addToast('Access denied. Administrator privileges required.', 'error');
      appendAudit('ACCESS_DENIED', `Attempted access to ${page}`);
      return;
    }
    setActivePage(page);
    setSidebarOpen(false);
  };

  const handleReviewUserApproval = async (
    targetUsername: string,
    decision: 'approve' | 'reject'
  ): Promise<boolean> => {
    if (!currentUser || currentUser.role !== 'admin') {
      addToast('Administrator privileges required.', 'error');
      return false;
    }
    const nextStatus: 'active' | 'rejected' = decision === 'approve' ? 'active' : 'rejected';
    if (supabaseEnabled) {
      try {
        const resp = await sbFetch(
          `/api/supabase/admin/users/${encodeURIComponent(targetUsername)}/${decision}`,
          { method: 'POST' }
        );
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
              `Failed to ${decision} user ${targetUsername}.`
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
                  reviewedAt: data.user?.reviewedAt ?? new Date().toISOString(),
                  reviewedBy: data.user?.reviewedBy ?? currentUser.username,
                }
              : u
          ),
        }));
        addToast(
          decision === 'approve'
            ? `User ${targetUsername} approved. They can now sign in.`
            : `Registration request for ${targetUsername} rejected.`,
          decision === 'approve' ? 'success' : 'info'
        );
        return true;
      } catch {
        addToast(`Unable to ${decision} user ${targetUsername}. Check connection.`, 'error');
        return false;
      }
    }

    setPersisted((prev) => {
      const nextUsers = prev.users.map((u) =>
        u.username.toLowerCase() === targetUsername.toLowerCase()
          ? {
              ...u,
              status: nextStatus,
              reviewedAt: new Date().toISOString(),
              reviewedBy: currentUser.username,
            }
          : u
      );
      savePersistedState({ users: nextUsers });
      return { ...prev, users: nextUsers };
    });
    appendAudit(
      decision === 'approve' ? 'USER_APPROVE' : 'USER_REJECT',
      `Administrator ${currentUser.username} ${decision}d ${targetUsername}`
    );
    addToast(
      decision === 'approve'
        ? `User ${targetUsername} approved. They can now sign in.`
        : `Registration request for ${targetUsername} rejected.`,
      decision === 'approve' ? 'success' : 'info'
    );
    return true;
  };

  const handleApproveUser = (targetUsername: string) =>
    handleReviewUserApproval(targetUsername, 'approve');
  const handleRejectUser = (targetUsername: string) =>
    handleReviewUserApproval(targetUsername, 'reject');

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

  const handleLoadBillForEdit = (billId: string) => {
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
      cisfNo: bill.cisfNo,
      billRef: bill.billRef,
      basicPay: String(bill.basicPay || ''),
      wardOverride: bill.ward || '',
      hospital: bill.hospital,
      city: bill.city,
      cityClass: bill.cityClass,
      tier: bill.tier,
      facility: bill.facility,
      entries: bill.entries,
      files: [],
    };
    setDraft(loadedDraft);
    setDraftSessionId((n) => n + 1);
    setActivePage('newAudit');
    addToast(`Loaded bill ${bill.billRef} for editing.`, 'info');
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
      setClaimPortalOpen(isClaimStatusRouteActive());
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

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
    return (
      <>
        <ToastContainer toasts={toasts} onDismiss={dismissToast} />
        <LoginScreen
          needsInitialAdmin={supabaseEnabled && needsInitialAdmin}
          onLogin={handleLogin}
          onOpenForgot={() => setForgotOpen(true)}
          onOpenRegister={() => setRegisterOpen(true)}
          onOpenAdminSetup={() => setAdminSetupOpen(true)}
          onOpenClaimStatus={openClaimPortal}
        />
        <ForgotPasswordModal
          open={forgotOpen}
          supabaseEnabled={supabaseEnabled}
          onClose={() => setForgotOpen(false)}
          onVerifyMobile={handleVerifyForgotMobile}
          onDirectMobileReset={handleResetForgotPassword}
          onSubmit={handleForgotPassword}
        />
        <RecoveryPasswordModal
          open={recoveryOpen}
          onClose={() => {
            recoveryTokenRef.current = '';
            setRecoveryOpen(false);
          }}
          onSubmit={handleRecoveryUpdatePassword}
        />
        <RegisterUserModal
          open={registerOpen}
          requireApproval={Boolean(persisted.config.requireRegistrationApproval)}
          onClose={() => setRegisterOpen(false)}
          onSubmit={handleRegisterUser}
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
  const pendingApprovalCount = isAdmin
    ? persisted.users.filter((u) => u.status === 'pending').length
    : 0;
  const todayLabel = new Date().toLocaleDateString('en-IN', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });

  const navItemClass = (page: AppPage) =>
    `w-full flex items-center gap-3 px-4 py-2.5 text-sm font-medium rounded-lg transition-colors text-left ${
      activePage === page
        ? 'bg-blue-700 text-white'
        : 'text-slate-300 hover:bg-slate-800 hover:text-white'
    }`;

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
        className={`w-64 bg-slate-900 text-white flex flex-col fixed inset-y-0 left-0 z-30 border-r border-slate-800 transition-transform md:translate-x-0 ${
          sidebarOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="p-4 border-b border-slate-800 flex items-center justify-between gap-2">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 bg-blue-700 rounded-lg flex items-center justify-center shrink-0">
              <Shield className="w-5 h-5 text-white" />
            </div>
            <div className="min-w-0">
              <div className="font-display font-bold text-sm truncate">CISF CGHS Audit</div>
              <div className="text-xs text-slate-400 truncate">Reimbursement Cell</div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setSidebarOpen(false)}
            aria-label="Close navigation menu"
            className="md:hidden p-1 text-slate-400 hover:text-white rounded"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <nav className="flex-1 p-3 space-y-1 overflow-y-auto">
          <div className="px-3 pt-2 pb-1 text-[11px] font-semibold text-slate-500">
            Workspace
          </div>
          <button
            type="button"
            onClick={() => handleNavigate('dashboard')}
            className={navItemClass('dashboard')}
          >
            <LayoutDashboard className="w-4 h-4 shrink-0" />
            <span>Dashboard</span>
          </button>
          <button
            type="button"
            onClick={() => handleNavigate('newAudit')}
            className={navItemClass('newAudit')}
          >
            <Stethoscope className="w-4 h-4 shrink-0" />
            <span>New Bill Audit</span>
          </button>
          <button
            type="button"
            onClick={() => handleNavigate('billHistory')}
            className={navItemClass('billHistory')}
          >
            <History className="w-4 h-4 shrink-0" />
            <span>My Bill History</span>
          </button>
          {!isAdmin && (
            <button
              type="button"
              onClick={() => handleNavigate('claimUpload')}
              className={navItemClass('claimUpload')}
            >
              <FileCheck2 className="w-4 h-4 shrink-0" />
              <span>Claim Register Upload</span>
            </button>
          )}

          <div className="px-3 pt-4 pb-1 text-[11px] font-semibold text-slate-500">
            Rate Master
          </div>
          <button
            type="button"
            onClick={() => handleNavigate('rateMaster')}
            className={navItemClass('rateMaster')}
          >
            <Search className="w-4 h-4 shrink-0" />
            <span>CGHS Rate Master</span>
          </button>
          {isAdmin && (
            <button
              type="button"
              onClick={() => handleNavigate('masterImport')}
              className={navItemClass('masterImport')}
            >
              <FileSpreadsheet className="w-4 h-4 shrink-0" />
              <span>Import Master</span>
            </button>
          )}

          {isAdmin && (
            <>
              <div className="px-3 pt-4 pb-1 text-[11px] font-semibold text-slate-500">
                Administration
              </div>
              <button
                type="button"
                onClick={() => handleNavigate('claimUpload')}
                className={navItemClass('claimUpload')}
              >
                <FileCheck2 className="w-4 h-4 shrink-0" />
                <span>Claim Register Upload</span>
              </button>
              <button
                type="button"
                onClick={() => handleNavigate('allBills')}
                className={navItemClass('allBills')}
              >
                <FolderOpen className="w-4 h-4 shrink-0" />
                <span>All Audit Records</span>
              </button>
              <button
                type="button"
                onClick={() => handleNavigate('adminSettings')}
                className={navItemClass('adminSettings')}
              >
                <Cog className="w-4 h-4 shrink-0" />
                <span>Admin Settings</span>
              </button>
              <button
                type="button"
                onClick={() => handleNavigate('userMgmt')}
                className={`${navItemClass('userMgmt')} justify-between`}
              >
                <span className="flex items-center gap-3 min-w-0">
                  <Users className="w-4 h-4 shrink-0" />
                  <span>User Management</span>
                </span>
                {pendingApprovalCount > 0 && (
                  <span className="text-[11px] font-bold bg-amber-500 text-slate-950 px-1.5 py-0.5 rounded tabular-nums">
                    {pendingApprovalCount}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => handleNavigate('auditLog')}
                className={navItemClass('auditLog')}
              >
                <ClipboardList className="w-4 h-4 shrink-0" />
                <span>Audit Log</span>
              </button>
              <button
                type="button"
                onClick={() => handleNavigate('loginHistory')}
                className={navItemClass('loginHistory')}
              >
                <LogIn className="w-4 h-4 shrink-0" />
                <span>Login History</span>
              </button>
            </>
          )}
        </nav>

        {/* User Footer */}
        <div className="p-3 border-t border-slate-800 space-y-2.5">
          <div className="flex items-center gap-2.5 px-1">
            <div className="w-8 h-8 bg-slate-800 border border-slate-700 rounded-full flex items-center justify-center shrink-0">
              <UserIcon className="w-4 h-4 text-slate-300" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-semibold text-white truncate">
                {currentUser.fullName}
              </div>
              <div className="text-xs text-slate-400 truncate">
                {isAdmin ? 'Administrator' : 'Auditor'}
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between px-1 text-xs text-slate-400 tabular-nums">
            <span className="flex items-center gap-1">
              <Clock className="w-3.5 h-3.5" />
              <span>Session</span>
            </span>
            <span className="font-mono">{sessionRemainingStr}</span>
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={() => setChangePwdOpen(true)}
              className="flex items-center justify-center gap-1 py-1.5 px-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-xs font-medium whitespace-nowrap"
            >
              <KeyRound className="w-3.5 h-3.5" />
              <span>Password</span>
            </button>
            <button
              type="button"
              onClick={() => performLogout(false)}
              className="flex items-center justify-center gap-1 py-1.5 px-2 bg-slate-800 hover:bg-red-700 text-slate-200 rounded-lg text-xs font-medium whitespace-nowrap"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Sign Out</span>
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 md:ml-64 min-w-0 flex flex-col">
        <header className="bg-white border-b border-slate-200 sticky top-0 z-20 px-4 sm:px-6 py-3 flex items-center justify-between flex-wrap gap-3">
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
              <h2 className="font-display text-lg font-bold text-slate-900 truncate">
                {PAGE_META[activePage]?.title || 'Dashboard'}
              </h2>
              <p className="text-xs text-slate-500 truncate">
                {PAGE_META[activePage]?.subtitle || ''}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-3 shrink-0 flex-wrap">
            {supabaseEnabled && draftSaveStatus === 'saving' && (
              <span className="text-xs text-blue-700 font-medium whitespace-nowrap">
                Saving...
              </span>
            )}
            {supabaseEnabled && draftSaveStatus === 'saved' && (
              <span className="text-xs text-emerald-700 font-medium whitespace-nowrap">
                Saved successfully
              </span>
            )}
            {supabaseEnabled && draftSaveStatus === 'error' && (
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
            <button
              type="button"
              onClick={() => handleNavigate('newAudit')}
              className="bg-blue-700 hover:bg-blue-800 text-white px-3 sm:px-4 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Plus className="w-4 h-4" />
              <span>New Audit</span>
            </button>
            <button
              type="button"
              onClick={() => performLogout(false)}
              className="border border-slate-300 hover:bg-slate-100 text-slate-700 px-3 py-2 rounded-lg text-xs font-medium flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Sign Out</span>
            </button>
          </div>
        </header>

        <main className="p-6 flex-1">
          {activePage === 'dashboard' && (
            <DashboardPage
              currentUser={currentUser}
              bills={persisted.bills}
              masterCount={persisted.cghsMaster.length}
              config={persisted.config}
              users={isAdmin ? persisted.users : []}
              onApproveUser={isAdmin ? handleApproveUser : undefined}
              onRejectUser={isAdmin ? handleRejectUser : undefined}
              onNavigate={handleNavigate}
              onLoadBillForEdit={handleLoadBillForEdit}
              onLogAudit={appendAudit}
            />
          )}

          {activePage === 'newAudit' && (
            <NewAuditPage
              key={draftSessionId}
              draft={draft}
              draftSessionId={draftSessionId}
              onChangeDraft={setDraft}
              cghsMaster={persisted.cghsMaster}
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

          {activePage === 'billHistory' && (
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

          {activePage === 'allBills' && isAdmin && (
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

          {activePage === 'rateMaster' && (
            <RateMasterPage cghsMaster={persisted.cghsMaster} />
          )}

          {activePage === 'masterImport' && isAdmin && (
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

          {activePage === 'claimUpload' && (
            <AdminClaimUploadPage
              portalRole={isAdmin ? 'admin' : 'user'}
              supabaseEnabled={supabaseEnabled}
              sbFetch={sbFetch}
              onLogAudit={appendAudit}
              onToast={addToast}
            />
          )}

          {activePage === 'adminSettings' && isAdmin && (
            <AdminSettingsPage
              config={persisted.config}
              cghsMaster={persisted.cghsMaster}
              supabaseEnabled={supabaseEnabled}
              sbFetch={sbFetch}
              onSaveConfig={handleSaveConfig}
              onExportAllData={handleExportAllData}
              onRestoreBackup={handleRestoreBackup}
              onLogAudit={appendAudit}
              onToast={addToast}
            />
          )}

          {activePage === 'userMgmt' && isAdmin && (
            <UserManagementPage
              users={persisted.users}
              currentUser={currentUser}
              onApproveUser={handleApproveUser}
              onRejectUser={handleRejectUser}
              onCreateSupabaseUser={
                supabaseEnabled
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
                        return { ok: true };
                      } catch {
                        return { ok: false, error: 'Unable to reach Supabase backend.' };
                      }
                    }
                  : undefined
              }
              onResetSupabasePassword={
                supabaseEnabled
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
                        prevU.mobile !== nextU.mobile)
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
                          }),
                        }
                      ).catch(() => {});
                    }
                  }
                  for (const prevU of persisted.users) {
                    if (!nextUsers.some((u) => u.username === prevU.username)) {
                      void sbFetch(
                        `/api/supabase/admin/users/${encodeURIComponent(prevU.username)}`,
                        { method: 'DELETE' }
                      ).catch(() => {});
                    }
                  }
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

          {activePage === 'auditLog' && isAdmin && (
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

          {activePage === 'loginHistory' && isAdmin && (
            <LoginHistoryPage loginHistory={persisted.loginHistory} />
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
    </div>
  );
}
