import {
  AuditLogEntry,
  BillRecord,
  CghsRate,
  ImportHistoryEntry,
  LoginHistoryEntry,
  MedicalSynonym,
  SystemConfig,
  User,
  UserRole,
  UserStatus,
} from '../types/cghs';
import { hashPasswordSync } from './crypto';

export const DEFAULT_CONFIG: SystemConfig = {
  ocrMode: 'local',
  aiAssistanceEnabled: false,
  aiProvider: 'gemini',
  openaiKey: '',
  openaiModel: 'gpt-4o',
  googleKey: '',
  slab1: 47600,
  slab2: 63100,
  sessionTimeout: 30,
  maxAttempts: 5,
  lockoutDuration: 15,
  requireRegistrationApproval: true,
};

export function createDefaultAdminUser(): User {
  return {
    username: 'admin',
    passwordHash: hashPasswordSync('Admin@123'),
    fullName: 'System Administrator',
    email: 'ailogin0341@gmail.com',
    role: 'admin',
    status: 'active',
    mustChangePassword: true,
    failedAttempts: 0,
    lockedUntil: null,
    lastLogin: null,
    createdAt: new Date().toISOString(),
  };
}

export interface PersistedState {
  users: User[];
  bills: BillRecord[];
  cghsMaster: CghsRate[];
  medicalSynonyms: MedicalSynonym[];
  config: SystemConfig;
  auditLog: AuditLogEntry[];
  loginHistory: LoginHistoryEntry[];
  importHistory: ImportHistoryEntry[];
}

function safeParse<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function isProductionBuildEnv(): boolean {
  try {
    return Boolean(
      typeof import.meta !== 'undefined' &&
        (import.meta as { env?: { PROD?: boolean } }).env?.PROD
    );
  } catch {
    return false;
  }
}

export function loadPersistedState(): PersistedState {
  const isProd = isProductionBuildEnv();
  if (isProd) {
    purgeLocalAuthArtifacts();
    return {
      users: [],
      bills: [],
      cghsMaster: [],
      medicalSynonyms: [],
      config: { ...DEFAULT_CONFIG },
      auditLog: [],
      loginHistory: [],
      importHistory: [],
    };
  }

  const rawUsers = safeParse<unknown[]>('cghs_users', []);
  let users: User[] = [];
  let needsSave = false;

  if (Array.isArray(rawUsers) && rawUsers.length > 0) {
    users = rawUsers.map((rawItem) => {
      const item = rawItem as Record<string, unknown>;
      let passwordHash = typeof item.passwordHash === 'string' ? item.passwordHash : '';
      // Migrate legacy base64 passwords if present
      if (!passwordHash && typeof item.password === 'string' && item.password) {
        try {
          passwordHash = hashPasswordSync(atob(item.password));
          needsSave = true;
        } catch {
          passwordHash = hashPasswordSync(item.password);
          needsSave = true;
        }
      }
      // If still missing a hash for admin, repair with default Admin@123
      if (!passwordHash && String(item.username || '').toLowerCase() === 'admin') {
        passwordHash = hashPasswordSync('Admin@123');
        needsSave = true;
      }

      const uname = String(item.username || '').trim();
      let userEmail = String(item.email || '');
      if (
        uname.toLowerCase() === 'admin' &&
        (!userEmail || userEmail.toLowerCase() === 'admin@cisf.gov.in')
      ) {
        userEmail = 'ailogin0341@gmail.com';
        needsSave = true;
      }

      return {
        username: uname,
        passwordHash,
        fullName: String(item.fullName || item.username || 'User'),
        email: userEmail,
        mobile: typeof item.mobile === 'string' ? item.mobile : undefined,
        role: (item.role === 'admin' ? 'admin' : item.role === 'writer' ? 'writer' : 'user') as UserRole,
        status: (item.status === 'pending' ||
        item.status === 'rejected' ||
        item.status === 'inactive' ||
        item.status === 'active'
          ? item.status
          : 'active') as UserStatus,
        cisfNo: typeof item.cisfNo === 'string' ? item.cisfNo : undefined,
        rank: typeof item.rank === 'string' ? item.rank : undefined,
        coy: typeof item.coy === 'string' ? item.coy : undefined,
        contactConsent: Boolean(item.contactConsent),
        rejectionRemarks: typeof item.rejectionRemarks === 'string' ? item.rejectionRemarks : null,
        approvalHistory: Array.isArray(item.approvalHistory)
          ? (item.approvalHistory as User['approvalHistory'])
          : undefined,
        mustChangePassword: Boolean(item.mustChangePassword),
        failedAttempts: Number(item.failedAttempts) || 0,
        lockedUntil: typeof item.lockedUntil === 'string' ? item.lockedUntil : null,
        lastLogin: typeof item.lastLogin === 'string' ? item.lastLogin : null,
        lastPasswordChange:
          typeof item.lastPasswordChange === 'string' ? item.lastPasswordChange : undefined,
        registeredVia: (item.registeredVia === 'self' ? 'self' : 'admin') as 'self' | 'admin',
        reviewedAt: typeof item.reviewedAt === 'string' ? item.reviewedAt : null,
        reviewedBy: typeof item.reviewedBy === 'string' ? item.reviewedBy : null,
        createdAt:
          typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
      };
    }).filter((u) => u.username.length > 0);
  }

  // Ensure an admin account always exists so initial login works
  const hasAdmin = users.some((u) => u.username.toLowerCase() === 'admin');
  if (users.length === 0 || !hasAdmin) {
    users.unshift(createDefaultAdminUser());
    needsSave = true;
  }

  const parsedConfig = safeParse<Partial<SystemConfig> & { adminSecretKey?: string }>(
    'cghs_config',
    {}
  );
  if ('adminSecretKey' in parsedConfig) {
    delete parsedConfig.adminSecretKey;
    needsSave = true;
  }
  const sanitizedConfig: SystemConfig = {
    ...DEFAULT_CONFIG,
    ...parsedConfig,
  };

  const state: PersistedState = {
    users,
    bills: safeParse<BillRecord[]>('cghs_bills', []),
    cghsMaster: safeParse<CghsRate[]>('cghs_master', []),
    medicalSynonyms: safeParse<MedicalSynonym[]>('cghs_medicalSynonyms', []),
    config: sanitizedConfig,
    auditLog: safeParse<AuditLogEntry[]>('cghs_auditLog', []),
    loginHistory: safeParse<LoginHistoryEntry[]>('cghs_loginHistory', []),
    importHistory: safeParse<ImportHistoryEntry[]>('cghs_importHistory', []),
  };

  if (needsSave) {
    savePersistedState(state);
  }

  return state;
}

export function savePersistedState(state: Partial<PersistedState>): void {
  try {
    if (state.users !== undefined) localStorage.setItem('cghs_users', JSON.stringify(state.users));
    if (state.bills !== undefined) {
      const textOnlyBills = state.bills.map((b) => ({ ...b, documents: [] }));
      localStorage.setItem('cghs_bills', JSON.stringify(textOnlyBills));
    }
    if (state.cghsMaster !== undefined)
      localStorage.setItem('cghs_master', JSON.stringify(state.cghsMaster));
    if (state.medicalSynonyms !== undefined)
      localStorage.setItem('cghs_medicalSynonyms', JSON.stringify(state.medicalSynonyms));
    if (state.config !== undefined) localStorage.setItem('cghs_config', JSON.stringify(state.config));
    if (state.auditLog !== undefined)
      localStorage.setItem('cghs_auditLog', JSON.stringify(state.auditLog));
    if (state.loginHistory !== undefined)
      localStorage.setItem('cghs_loginHistory', JSON.stringify(state.loginHistory));
    if (state.importHistory !== undefined)
      localStorage.setItem('cghs_importHistory', JSON.stringify(state.importHistory));
  } catch (e) {
    console.warn('Storage save failed:', e);
  }
}

export function saveRememberedSession(username: string): void {
  try {
    localStorage.setItem('cghs_session_user', username);
    localStorage.setItem('cghs_session_token', btoa(Date.now() + '::' + username));
  } catch {
    // Ignore storage errors
  }
}

export function clearRememberedSession(): void {
  try {
    localStorage.removeItem('cghs_session_user');
    localStorage.removeItem('cghs_session_token');
  } catch {
    // Ignore
  }
}

export function getRememberedUsername(): string | null {
  try {
    const user = localStorage.getItem('cghs_session_user');
    const token = localStorage.getItem('cghs_session_token');
    if (user && token) return user;
    return null;
  } catch {
    return null;
  }
}

export function purgeLocalAuthArtifacts(): void {
  try {
    const keys = [
      'cghs_users',
      'cghs_session_user',
      'cghs_session_token',
      'cghs_config',
      'cghs_bills',
      'cghs_auditLog',
      'cghs_loginHistory',
      'cghs_importHistory',
      'cghs_master',
    ];
    for (const k of keys) {
      localStorage.removeItem(k);
    }
  } catch {
    // Ignore storage errors
  }
}
