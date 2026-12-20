import React, { useEffect, useState } from 'react';
import {
  Ban,
  Bot,
  Check,
  Database,
  Download,
  Edit2,
  Eye,
  EyeOff,
  History,
  KeyRound,
  Lock,
  Plus,
  RefreshCw,
  Shield,
  Sliders,
  Trash2,
  Unlock,
  Upload,
  Users,
  X,
} from 'lucide-react';
import {
  AdminRecoverySecurityPolicy,
  AuditLogEntry,
  BlockedClaimVerificationEntry,
  CghsRate,
  ClaimLockoutUnit,
  ClaimUnlockAuditEntry,
  CoyName,
  LoginHistoryEntry,
  MedicalSynonym,
  PublicClaimSecuritySettings,
  SystemConfig,
  User,
  UserRole,
  UserStatus,
  WRITER_COY_OPTIONS,
} from '../types/cghs';
import { exportMasterExcel } from '../utils/calculations';
import { generateRandomPassword, hashPassword, validatePassword } from '../utils/crypto';
import { extractSafeApiError, safeParseJsonResponse } from '../utils/safeJson';

const DEFAULT_CLAIM_SECURITY_SETTINGS: PublicClaimSecuritySettings = {
  enabled: true,
  maxAttempts: 3,
  lockoutDuration: 30,
  lockoutUnit: 'minutes',
};

/* ============ ADMIN SETTINGS PAGE ============ */
interface AdminSettingsPageProps {
  config: SystemConfig;
  cghsMaster: CghsRate[];
  medicalSynonyms?: MedicalSynonym[];
  onDeleteMedicalSynonym?: (id: string) => Promise<boolean>;
  supabaseEnabled?: boolean;
  sbFetch?: (url: string, init?: RequestInit) => Promise<Response>;
  onSaveConfig: (next: SystemConfig, message: string) => void;
  onExportAllData: () => void;
  onRestoreBackup: (jsonText: string) => void;
  onLogAudit: (action: string, details: string) => void;
  onToast: (msg: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
  onDirtyChange?: (dirty: boolean) => void;
}

export function AdminSettingsPage({
  config,
  cghsMaster,
  supabaseEnabled,
  sbFetch,
  onSaveConfig,
  onExportAllData,
  onRestoreBackup,
  onLogAudit,
  onToast,
  onDirtyChange,
}: AdminSettingsPageProps) {
  const [aiProvider, setAiProvider] = useState<'gemini' | 'openai'>(
    config.aiProvider === 'openai' ? 'openai' : 'gemini'
  );
  const [openaiKey, setOpenaiKey] = useState(config.openaiKey);
  const [openaiModel, setOpenaiModel] = useState(config.openaiModel);
  const [googleKey, setGoogleKey] = useState(config.googleKey);
  const [showOpenaiKey, setShowOpenaiKey] = useState(false);

  const [slab1, setSlab1] = useState(String(config.slab1));
  const [slab2, setSlab2] = useState(String(config.slab2));

  const [sessionTimeout, setSessionTimeout] = useState(String(config.sessionTimeout));
  const [maxAttempts, setMaxAttempts] = useState(String(config.maxAttempts));
  const [lockoutDuration, setLockoutDuration] = useState(String(config.lockoutDuration));
  const [requireApproval, setRequireApproval] = useState(
    Boolean(config.requireRegistrationApproval)
  );

  const [adminRecoveryPolicy, setAdminRecoveryPolicy] =
    useState<AdminRecoverySecurityPolicy | null>(null);
  const [adminRecoveryPolicyLoading, setAdminRecoveryPolicyLoading] = useState(false);
  const [adminRecoveryPolicyError, setAdminRecoveryPolicyError] = useState<string | null>(null);

  const [claimSecActive, setClaimSecActive] = useState<PublicClaimSecuritySettings>(
    DEFAULT_CLAIM_SECURITY_SETTINGS
  );
  const [claimSecEnabled, setClaimSecEnabled] = useState(DEFAULT_CLAIM_SECURITY_SETTINGS.enabled);
  const [claimSecMaxAttempts, setClaimSecMaxAttempts] = useState(
    String(DEFAULT_CLAIM_SECURITY_SETTINGS.maxAttempts)
  );
  const [claimSecLockoutDuration, setClaimSecLockoutDuration] = useState(
    String(DEFAULT_CLAIM_SECURITY_SETTINGS.lockoutDuration)
  );
  const [claimSecLockoutUnit, setClaimSecLockoutUnit] = useState<ClaimLockoutUnit>(
    DEFAULT_CLAIM_SECURITY_SETTINGS.lockoutUnit
  );
  const [claimSecLoading, setClaimSecLoading] = useState(false);
  const [claimSecSaving, setClaimSecSaving] = useState(false);
  const [claimSecError, setClaimSecError] = useState<string | null>(null);

  const [blockedEntries, setBlockedEntries] = useState<BlockedClaimVerificationEntry[]>([]);
  const [unlockLogs, setUnlockLogs] = useState<ClaimUnlockAuditEntry[]>([]);
  const [lockoutsLoading, setLockoutsLoading] = useState(false);
  const [unlockingTarget, setUnlockingTarget] = useState<string | null>(null);
  const [manualUnlockCisf, setManualUnlockCisf] = useState('');
  const [unlockError, setUnlockError] = useState<string | null>(null);

  useEffect(() => {
    setAiProvider(config.aiProvider === 'openai' ? 'openai' : 'gemini');
    setOpenaiKey(config.openaiKey);
    setOpenaiModel(config.openaiModel);
    setGoogleKey(config.googleKey);
    setSlab1(String(config.slab1));
    setSlab2(String(config.slab2));
    setSessionTimeout(String(config.sessionTimeout));
    setMaxAttempts(String(config.maxAttempts));
    setLockoutDuration(String(config.lockoutDuration));
    setRequireApproval(Boolean(config.requireRegistrationApproval));
  }, [config]);

  const loadClaimLockouts = async () => {
    if (!supabaseEnabled || !sbFetch) return;
    setLockoutsLoading(true);
    setUnlockError(null);
    try {
      const resp = await sbFetch('/api/admin/claims/lockouts');
      const { data, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        error?: string;
        entries?: BlockedClaimVerificationEntry[];
        unlockLogs?: ClaimUnlockAuditEntry[];
      }>(resp);
      if (!resp.ok || !isJson || !data?.ok) {
        setUnlockError(
          extractSafeApiError(resp, data, rawText, 'Unable to load blocked verification entries.')
        );
        return;
      }
      setBlockedEntries(Array.isArray(data.entries) ? data.entries : []);
      setUnlockLogs(Array.isArray(data.unlockLogs) ? data.unlockLogs : []);
    } catch {
      setUnlockError('Unable to load blocked verification entries.');
    } finally {
      setLockoutsLoading(false);
    }
  };

  useEffect(() => {
    if (!supabaseEnabled || !sbFetch) return;
    let cancelled = false;
    const loadClaimSecurity = async () => {
      setClaimSecLoading(true);
      setClaimSecError(null);
      try {
        const resp = await sbFetch('/api/admin/claims/security-settings');
        const { data, rawText, isJson } = await safeParseJsonResponse<{
          ok?: boolean;
          error?: string;
          settings?: PublicClaimSecuritySettings;
        }>(resp);
        if (cancelled) return;
        if (!resp.ok || !isJson || !data?.ok || !data.settings) {
          setClaimSecError(
            extractSafeApiError(
              resp,
              data,
              rawText,
              'Unable to load Public Claim Status security settings.'
            )
          );
          return;
        }
        setClaimSecActive(data.settings);
        setClaimSecEnabled(Boolean(data.settings.enabled));
        setClaimSecMaxAttempts(String(data.settings.maxAttempts));
        setClaimSecLockoutDuration(String(data.settings.lockoutDuration));
        setClaimSecLockoutUnit(data.settings.lockoutUnit === 'hours' ? 'hours' : 'minutes');
      } catch {
        if (!cancelled) {
          setClaimSecError('Unable to load Public Claim Status security settings.');
        }
      } finally {
        if (!cancelled) setClaimSecLoading(false);
      }
    };
    void loadClaimSecurity();
    void loadClaimLockouts();

    const loadAdminRecoveryPolicy = async () => {
      setAdminRecoveryPolicyLoading(true);
      setAdminRecoveryPolicyError(null);
      try {
        const resp = await sbFetch('/api/admin/security/recovery-policy');
        const { data, rawText, isJson } = await safeParseJsonResponse<{
          ok?: boolean;
          error?: string;
          policy?: AdminRecoverySecurityPolicy;
        }>(resp);
        if (cancelled) return;
        if (!resp.ok || !isJson || !data?.ok || !data.policy) {
          setAdminRecoveryPolicyError(
            extractSafeApiError(
              resp,
              data,
              rawText,
              'Unable to load Administrator Password Recovery Security policy.'
            )
          );
          return;
        }
        setAdminRecoveryPolicy(data.policy);
      } catch {
        if (!cancelled) {
          setAdminRecoveryPolicyError('Unable to load Administrator Password Recovery Security policy.');
        }
      } finally {
        if (!cancelled) setAdminRecoveryPolicyLoading(false);
      }
    };
    void loadAdminRecoveryPolicy();

    return () => {
      cancelled = true;
    };
  }, [supabaseEnabled, sbFetch]);

  const hasUnsavedChanges =
    aiProvider !== (config.aiProvider === 'openai' ? 'openai' : 'gemini') ||
    openaiKey !== config.openaiKey ||
    openaiModel !== config.openaiModel ||
    googleKey !== config.googleKey ||
    slab1 !== String(config.slab1) ||
    slab2 !== String(config.slab2) ||
    sessionTimeout !== String(config.sessionTimeout) ||
    maxAttempts !== String(config.maxAttempts) ||
    lockoutDuration !== String(config.lockoutDuration) ||
    requireApproval !== Boolean(config.requireRegistrationApproval) ||
    (!claimSecLoading &&
      (claimSecEnabled !== Boolean(claimSecActive.enabled) ||
        claimSecMaxAttempts !== String(claimSecActive.maxAttempts) ||
        claimSecLockoutDuration !== String(claimSecActive.lockoutDuration) ||
        claimSecLockoutUnit !== (claimSecActive.lockoutUnit === 'hours' ? 'hours' : 'minutes')));

  useEffect(() => {
    onDirtyChange?.(hasUnsavedChanges);
  }, [hasUnsavedChanges, onDirtyChange]);

  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
    };
  }, [onDirtyChange]);

  const handleSaveClaimSecuritySettings = async () => {
    setClaimSecError(null);
    const parsedMax = Number(claimSecMaxAttempts);
    const parsedDur = Number(claimSecLockoutDuration);

    if (!Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > 100) {
      setClaimSecError('Maximum Failed Attempts must be a whole number between 1 and 100.');
      return;
    }
    const maxDur = claimSecLockoutUnit === 'hours' ? 168 : 1440;
    if (!Number.isInteger(parsedDur) || parsedDur < 1 || parsedDur > maxDur) {
      setClaimSecError(
        claimSecLockoutUnit === 'hours'
          ? 'Lockout Duration must be a whole number between 1 and 168 hours.'
          : 'Lockout Duration must be a whole number between 1 and 1440 minutes.'
      );
      return;
    }

    if (!supabaseEnabled || !sbFetch) {
      setClaimSecError('Database service must be connected to persist public security settings.');
      return;
    }

    setClaimSecSaving(true);
    try {
      const resp = await sbFetch('/api/admin/claims/security-settings', {
        method: 'PUT',
        body: JSON.stringify({
          enabled: claimSecEnabled,
          maxAttempts: parsedMax,
          lockoutDuration: parsedDur,
          lockoutUnit: claimSecLockoutUnit,
        }),
      });
      const { data, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        error?: string;
        settings?: PublicClaimSecuritySettings;
      }>(resp);
      if (!resp.ok || !isJson || !data?.ok || !data.settings) {
        const msg = extractSafeApiError(
          resp,
          data,
          rawText,
          'Failed to save Public Claim Status Security Settings.'
        );
        setClaimSecError(msg);
        onToast(msg, 'error');
        return;
      }
      setClaimSecActive(data.settings);
      setClaimSecEnabled(Boolean(data.settings.enabled));
      setClaimSecMaxAttempts(String(data.settings.maxAttempts));
      setClaimSecLockoutDuration(String(data.settings.lockoutDuration));
      setClaimSecLockoutUnit(data.settings.lockoutUnit === 'hours' ? 'hours' : 'minutes');
      onToast('Public Claim Status Security Settings saved.', 'success');
      void loadClaimLockouts();
    } catch {
      const msg = 'Unable to save Public Claim Status Security Settings.';
      setClaimSecError(msg);
      onToast(msg, 'error');
    } finally {
      setClaimSecSaving(false);
    }
  };

  const executeAdminUnlock = async (payload: { lockId?: string; cisfNo?: string }, targetKey: string) => {
    if (!supabaseEnabled || !sbFetch) {
      setUnlockError('Database service must be connected to unlock verification access.');
      return;
    }
    setUnlockError(null);
    setUnlockingTarget(targetKey);
    try {
      const resp = await sbFetch('/api/admin/claims/unlock', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const { data, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        error?: string;
        message?: string;
      }>(resp);
      if (!resp.ok || !isJson || !data?.ok) {
        const msg = extractSafeApiError(resp, data, rawText, 'Failed to unlock verification access.');
        setUnlockError(msg);
        onToast(msg, 'error');
        return;
      }
      if (payload.cisfNo) {
        setManualUnlockCisf('');
      }
      onToast(data.message || 'Verification access unlocked.', 'success');
      await loadClaimLockouts();
    } catch {
      const msg = 'Unable to unlock verification access.';
      setUnlockError(msg);
      onToast(msg, 'error');
    } finally {
      setUnlockingTarget(null);
    }
  };

  const handleAdminUnlockByCisf = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = manualUnlockCisf.replace(/\D/g, '');
    if (!/^\d{9}$/.test(cleaned)) {
      setUnlockError('CISF Number must contain exactly 9 digits.');
      return;
    }
    await executeAdminUnlock({ cisfNo: cleaned }, `cisf:${cleaned}`);
  };

  return (
    <div className="grid md:grid-cols-2 gap-6">
      <div className="bg-white rounded-xl border border-slate-200 p-6 space-y-3">
        <h3 className="font-display font-bold text-slate-900 flex items-center gap-2 text-base">
          <Bot className="w-4 h-4 text-blue-700" />
          <span>AI & API Configuration</span>
        </h3>
        <div>
          <label className="text-xs font-medium text-slate-600 mb-1 block">
            Bill OCR Engine
          </label>
          <select
            value={aiProvider}
            onChange={(e) =>
              setAiProvider(e.target.value === 'openai' ? 'openai' : 'gemini')
            }
            className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
          >
            <option value="gemini">Built-in Server AI OCR (Recommended)</option>
            <option value="openai">Custom OpenAI Key (Fallback to Built-in on 429)</option>
          </select>
        </div>
        <div>
          <div className="flex items-center justify-between mb-1">
            <label className="text-xs font-medium text-slate-600">
              OpenAI API Key (Optional)
            </label>
            {openaiKey && (
              <button
                type="button"
                onClick={() => {
                  setOpenaiKey('');
                  setAiProvider('gemini');
                }}
                className="text-xs text-red-600 hover:underline"
              >
                Clear Key
              </button>
            )}
          </div>
          <div className="relative">
            <input
              type={showOpenaiKey ? 'text' : 'password'}
              value={openaiKey}
              onChange={(e) => setOpenaiKey(e.target.value)}
              placeholder="sk-... (optional)"
              className="w-full px-3 py-2 pr-10 text-sm border border-slate-300 rounded-lg"
            />
            <button
              type="button"
              onClick={() => setShowOpenaiKey((s) => !s)}
              aria-label="Toggle API key visibility"
              className="absolute right-2.5 top-2 p-0.5 text-slate-400 hover:text-slate-600"
            >
              {showOpenaiKey ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            </button>
          </div>
        </div>
        <div>
          <label className="text-xs font-medium text-slate-600 mb-1 block">
            OpenAI Model
          </label>
          <select
            value={openaiModel}
            onChange={(e) => setOpenaiModel(e.target.value)}
            className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
          >
            <option value="gpt-4o">gpt-4o</option>
            <option value="gpt-4o-mini">gpt-4o-mini</option>
            <option value="gpt-4-turbo">gpt-4-turbo</option>
          </select>
        </div>
        <div>
          <label className="text-xs font-medium text-slate-600 mb-1 block">
            Google Search API Key
          </label>
          <input
            type="password"
            value={googleKey}
            onChange={(e) => setGoogleKey(e.target.value)}
            placeholder="For CGHS code verification"
            className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
          />
        </div>
        <button
          type="button"
          onClick={() =>
            onSaveConfig(
              {
                ...config,
                aiProvider,
                openaiKey: openaiKey.trim(),
                openaiModel,
                googleKey: googleKey.trim(),
              },
              'API configuration saved.'
            )
          }
          className="w-full bg-blue-700 hover:bg-blue-800 text-white py-2 px-4 rounded-lg text-sm font-semibold"
        >
          Save API Config
        </button>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 p-6 space-y-3">
        <h3 className="font-display font-bold text-slate-900 flex items-center gap-2 text-base">
          <Sliders className="w-4 h-4 text-blue-700" />
          <span>Ward Entitlement Slabs</span>
        </h3>
        <div>
          <label className="text-xs font-medium text-slate-600 mb-1 block">
            General Ward: Up to (₹)
          </label>
          <input
            type="number"
            value={slab1}
            onChange={(e) => setSlab1(e.target.value)}
            className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg tabular-nums"
          />
        </div>
        <div>
          <label className="text-xs font-medium text-slate-600 mb-1 block">
            Semi-Private Ward: Up to (₹)
          </label>
          <input
            type="number"
            value={slab2}
            onChange={(e) => setSlab2(e.target.value)}
            className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg tabular-nums"
          />
        </div>
        <button
          type="button"
          onClick={() =>
            onSaveConfig(
              {
                ...config,
                slab1: Number(slab1) || 47600,
                slab2: Number(slab2) || 63100,
              },
              'Ward entitlement slabs updated.'
            )
          }
          className="w-full bg-blue-700 hover:bg-blue-800 text-white py-2 px-4 rounded-lg text-sm font-semibold"
        >
          Save Slabs
        </button>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 p-6 space-y-3">
        <h3 className="font-display font-bold text-slate-900 flex items-center gap-2 text-base">
          <Shield className="w-4 h-4 text-emerald-700" />
          <span>Security Settings</span>
        </h3>
        <div>
          <label className="text-xs font-medium text-slate-600 mb-1 block">
            Session Timeout (minutes)
          </label>
          <input
            type="number"
            min={5}
            max={120}
            value={sessionTimeout}
            onChange={(e) => setSessionTimeout(e.target.value)}
            className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg tabular-nums"
          />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-xs font-medium text-slate-600 mb-1 block">
              Max Failed Attempts
            </label>
            <input
              type="number"
              min={3}
              max={10}
              value={maxAttempts}
              onChange={(e) => setMaxAttempts(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg tabular-nums"
            />
          </div>
          <div>
            <label className="text-xs font-medium text-slate-600 mb-1 block">
              Lockout Duration (min)
            </label>
            <input
              type="number"
              min={5}
              max={60}
              value={lockoutDuration}
              onChange={(e) => setLockoutDuration(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg tabular-nums"
            />
          </div>
        </div>
        <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer pt-1">
          <input
            type="checkbox"
            checked={requireApproval}
            onChange={(e) => setRequireApproval(e.target.checked)}
            className="rounded border-slate-300"
          />
          <span>Enforce Admin approval before newly registered users can sign in</span>
        </label>
        <button
          type="button"
          onClick={() =>
            onSaveConfig(
              {
                ...config,
                sessionTimeout: Math.max(5, Number(sessionTimeout) || 30),
                maxAttempts: Math.max(3, Number(maxAttempts) || 5),
                lockoutDuration: Math.max(5, Number(lockoutDuration) || 15),
                requireRegistrationApproval: requireApproval,
              },
              'Security settings saved.'
            )
          }
          className="w-full bg-emerald-700 hover:bg-emerald-800 text-white py-2 px-4 rounded-lg text-sm font-semibold"
        >
          Save Security Settings
        </button>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 p-6 space-y-3">
        <h3 className="font-display font-bold text-slate-900 flex items-center gap-2 text-base">
          <Database className="w-4 h-4 text-slate-700" />
          <span>Database Management</span>
        </h3>
        <button
          type="button"
          onClick={() => {
            if (cghsMaster.length === 0) {
              onToast('No CGHS master data loaded.', 'warning');
              return;
            }
            exportMasterExcel(cghsMaster);
            onLogAudit('MASTER_EXPORT', 'Downloaded CGHS master DB backup');
            onToast('Master DB exported.', 'success');
          }}
          className="w-full bg-teal-700 hover:bg-teal-800 text-white py-2 px-4 rounded-lg text-sm font-medium flex items-center justify-center gap-2"
        >
          <Download className="w-4 h-4" />
          <span>Download CGHS Master Backup</span>
        </button>
        <button
          type="button"
          onClick={onExportAllData}
          className="w-full bg-blue-700 hover:bg-blue-800 text-white py-2 px-4 rounded-lg text-sm font-medium flex items-center justify-center gap-2"
        >
          <Download className="w-4 h-4" />
          <span>Export All Data (JSON)</span>
        </button>
        <label className="w-full bg-amber-600 hover:bg-amber-700 text-white py-2 px-4 rounded-lg text-sm font-medium flex items-center justify-center gap-2 cursor-pointer">
          <Upload className="w-4 h-4" />
          <span>Restore from Backup</span>
          <input
            type="file"
            accept=".json"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (!file) return;
              const reader = new FileReader();
              reader.onload = (evt) => {
                if (typeof evt.target?.result === 'string') {
                  onRestoreBackup(evt.target.result);
                }
              };
              reader.readAsText(file);
              e.target.value = '';
            }}
          />
        </label>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 p-6 space-y-4 md:col-span-2">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <h3 className="font-display font-bold text-slate-900 flex items-center gap-2 text-base">
            <Lock className="w-4 h-4 text-blue-700" />
            <span>Public Claim Status Security Settings</span>
          </h3>
          {claimSecLoading && (
            <span className="text-xs text-slate-500">Loading active policy...</span>
          )}
        </div>

        {/* Currently Active Configuration Summary */}
        <div className="bg-slate-50 border border-slate-200 rounded-lg p-3.5">
          <div className="text-xs font-semibold text-slate-700 mb-2">
            Currently Active Security Configuration
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
            <div>
              <span className="text-slate-500">Failed-Attempt Protection:</span>{' '}
              <strong
                className={claimSecActive.enabled ? 'text-emerald-700' : 'text-red-700'}
              >
                {claimSecActive.enabled ? 'Enabled' : 'Disabled'}
              </strong>
            </div>
            <div>
              <span className="text-slate-500">Maximum Failed Attempts:</span>{' '}
              <strong className="text-slate-900 tabular-nums">
                {claimSecActive.maxAttempts}
              </strong>
            </div>
            <div>
              <span className="text-slate-500">Account Lockout Duration:</span>{' '}
              <strong className="text-slate-900 tabular-nums">
                {claimSecActive.lockoutDuration}{' '}
                {claimSecActive.lockoutUnit === 'hours'
                  ? claimSecActive.lockoutDuration === 1
                    ? 'Hour'
                    : 'Hours'
                  : claimSecActive.lockoutDuration === 1
                    ? 'Minute'
                    : 'Minutes'}
              </strong>
            </div>
          </div>
        </div>

        <label className="flex items-center gap-2.5 text-sm text-slate-700 cursor-pointer">
          <input
            type="checkbox"
            checked={claimSecEnabled}
            onChange={(e) => setClaimSecEnabled(e.target.checked)}
            className="rounded border-slate-300"
          />
          <span className="font-medium">
            Enable failed-attempt lockout protection on Check Your Medical Claim Status page
          </span>
        </label>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label
              htmlFor="claimSecMaxAttempts"
              className="text-xs font-medium text-slate-600 mb-1 block"
            >
              Maximum Failed Attempts
            </label>
            <input
              id="claimSecMaxAttempts"
              type="number"
              min={1}
              max={100}
              value={claimSecMaxAttempts}
              onChange={(e) => setClaimSecMaxAttempts(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg tabular-nums"
            />
          </div>

          <div>
            <label
              htmlFor="claimSecLockoutDuration"
              className="text-xs font-medium text-slate-600 mb-1 block"
            >
              Account Lockout Duration
            </label>
            <input
              id="claimSecLockoutDuration"
              type="number"
              min={1}
              max={claimSecLockoutUnit === 'hours' ? 168 : 1440}
              value={claimSecLockoutDuration}
              onChange={(e) => setClaimSecLockoutDuration(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg tabular-nums"
            />
          </div>

          <div>
            <label
              htmlFor="claimSecLockoutUnit"
              className="text-xs font-medium text-slate-600 mb-1 block"
            >
              Duration Unit
            </label>
            <select
              id="claimSecLockoutUnit"
              value={claimSecLockoutUnit}
              onChange={(e) =>
                setClaimSecLockoutUnit(e.target.value === 'hours' ? 'hours' : 'minutes')
              }
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
            >
              <option value="minutes">Minutes</option>
              <option value="hours">Hours</option>
            </select>
          </div>
        </div>

        {claimSecError && (
          <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
            {claimSecError}
          </div>
        )}

        <div className="flex justify-end">
          <button
            type="button"
            disabled={claimSecSaving || claimSecLoading}
            onClick={() => void handleSaveClaimSecuritySettings()}
            className="bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white py-2 px-5 rounded-lg text-sm font-semibold whitespace-nowrap"
          >
            {claimSecSaving ? 'Saving Settings...' : 'Save Public Claim Security Settings'}
          </button>
        </div>

        {/* Admin Unlock Account Section */}
        <div className="border-t border-slate-200 pt-5 space-y-4">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div>
              <h4 className="font-display font-bold text-slate-900 flex items-center gap-2 text-sm">
                <Unlock className="w-4 h-4 text-blue-700" />
                <span>Unlock Account (Blocked Verification Access)</span>
              </h4>
              <p className="text-xs text-slate-500 mt-0.5">
                Administrators can unlock any temporarily blocked personnel verification access. All unlock actions are recorded in the audit log.
              </p>
            </div>
            <button
              type="button"
              disabled={lockoutsLoading || !supabaseEnabled}
              onClick={() => void loadClaimLockouts()}
              className="border border-slate-300 hover:bg-slate-50 disabled:opacity-60 text-slate-700 px-3 py-1.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${lockoutsLoading ? 'animate-spin' : ''}`} />
              <span>Refresh Blocked List</span>
            </button>
          </div>

          <form
            onSubmit={handleAdminUnlockByCisf}
            className="flex flex-col sm:flex-row sm:items-end gap-3 bg-slate-50 border border-slate-200 rounded-lg p-3.5"
          >
            <div className="flex-1">
              <label
                htmlFor="adminUnlockCisfNo"
                className="text-xs font-medium text-slate-600 mb-1 block"
              >
                Unlock by 9-Digit CISF Number
              </label>
              <input
                id="adminUnlockCisfNo"
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={9}
                value={manualUnlockCisf}
                onChange={(e) => {
                  setManualUnlockCisf(e.target.value.replace(/\D/g, '').slice(0, 9));
                  if (unlockError) setUnlockError(null);
                }}
                placeholder="Enter 9-digit CISF Number to unlock"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white font-mono"
              />
            </div>
            <button
              type="submit"
              disabled={Boolean(unlockingTarget) || !supabaseEnabled}
              className="bg-slate-900 hover:bg-slate-800 disabled:opacity-60 text-white py-2 px-4 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 whitespace-nowrap"
            >
              <Unlock className="w-3.5 h-3.5" />
              <span>
                {unlockingTarget?.startsWith('cisf:') ? 'Unlocking...' : 'Unlock Account'}
              </span>
            </button>
          </form>

          {unlockError && (
            <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
              {unlockError}
            </div>
          )}

          {blockedEntries.length === 0 ? (
            <div className="text-xs text-slate-500 bg-slate-50 border border-dashed border-slate-200 rounded-lg px-4 py-3">
              {lockoutsLoading
                ? 'Checking active verification blocks...'
                : 'No personnel verification access is currently blocked.'}
            </div>
          ) : (
            <div className="overflow-x-auto border border-slate-200 rounded-lg">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                  <tr>
                    <th className="px-3 py-2 font-semibold">Target</th>
                    <th className="px-3 py-2 font-semibold">Failed Attempts</th>
                    <th className="px-3 py-2 font-semibold">Remaining Lockout</th>
                    <th className="px-3 py-2 font-semibold text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {blockedEntries.map((entry) => {
                    const mins = Math.max(1, Math.ceil(entry.remainingSeconds / 60));
                    const remLabel =
                      entry.remainingSeconds < 60
                        ? `${entry.remainingSeconds}s`
                        : mins >= 60
                          ? `${Math.floor(mins / 60)}h ${mins % 60}m`
                          : `${mins} min`;
                    return (
                      <tr key={entry.lockId} className="bg-white">
                        <td className="px-3 py-2.5 font-mono text-slate-900">
                          {entry.kind === 'cisf'
                            ? `CISF ${entry.cisfNo || '(Unknown)'}`
                            : `Session ${entry.ipLabel || 'IP'}`}
                        </td>
                        <td className="px-3 py-2.5 tabular-nums text-red-700 font-semibold">
                          {entry.failCount}/{entry.maxAttempts}
                        </td>
                        <td className="px-3 py-2.5 tabular-nums text-slate-600">{remLabel}</td>
                        <td className="px-3 py-2.5 text-right">
                          <button
                            type="button"
                            disabled={Boolean(unlockingTarget)}
                            onClick={() =>
                              void executeAdminUnlock({ lockId: entry.lockId }, entry.lockId)
                            }
                            className="bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white px-3 py-1 rounded-md text-xs font-semibold inline-flex items-center gap-1 whitespace-nowrap"
                          >
                            <Unlock className="w-3 h-3" />
                            <span>
                              {unlockingTarget === entry.lockId ? 'Unlocking...' : 'Unlock Account'}
                            </span>
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {unlockLogs.length > 0 && (
            <div className="space-y-1.5 pt-2 border-t border-slate-200">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-700">
                  Recent Account Unlock Activity
                </span>
                <span className="text-[11px] text-slate-400">Latest 3 unlock records</span>
              </div>
              <div className="divide-y divide-slate-200 border border-slate-200 rounded-lg bg-slate-50/70">
                {unlockLogs.slice(0, 3).map((log, idx) => {
                  const isAdminUnlock = log.action === 'CLAIM_VERIFICATION_ADMIN_UNLOCK';
                  const activityType =
                    log.activityType || (isAdminUnlock ? 'Admin Unlock' : 'Authorized User Unlock');
                  const maskedCisf = log.maskedCisfNo || '—';
                  const clearedCount =
                    typeof log.recordsCleared === 'number' && Number.isFinite(log.recordsCleared)
                      ? log.recordsCleared
                      : 0;
                  return (
                    <div
                      key={String(log.id ?? idx)}
                      className="px-3 py-2.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`inline-block font-semibold ${
                              isAdminUnlock ? 'text-blue-700' : 'text-emerald-700'
                            }`}
                          >
                            {activityType}
                          </span>
                          <span className="text-slate-300">•</span>
                          <span className="font-mono text-slate-800 font-medium">
                            CISF: {maskedCisf}
                          </span>
                          <span className="text-slate-300">•</span>
                          <span className="text-slate-600 font-medium tabular-nums">
                            {clearedCount} record{clearedCount === 1 ? '' : 's'} cleared
                          </span>
                        </div>
                        <div className="text-slate-600 break-words">{log.details}</div>
                      </div>
                      <span className="text-slate-400 whitespace-nowrap shrink-0 tabular-nums text-[11px]">
                        {log.createdAt ? new Date(log.createdAt).toLocaleString('en-IN') : '—'}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Read-Only Administrator Password Recovery Security Policy Card */}
      <div className="bg-white rounded-xl border border-slate-200 p-6 space-y-4 md:col-span-2">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2">
            <Shield className="w-4 h-4 text-blue-700" />
            <h3 className="font-display font-bold text-slate-900 text-base">
              Administrator Password Recovery Security
            </h3>
          </div>
          <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-600 bg-slate-100 border border-slate-200 px-2.5 py-1 rounded-md">
            <Lock className="w-3 h-3 text-slate-500" />
            <span>Read-Only Server Policy</span>
          </span>
        </div>

        <p className="text-xs text-slate-500">
          Administrator password recovery uses strict three-step registered Email OTP verification with persistent server-side lockout enforcement and automatic session revocation.
        </p>

        {adminRecoveryPolicyLoading ? (
          <div className="text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded-lg p-4">
            Loading live recovery security policy...
          </div>
        ) : adminRecoveryPolicyError ? (
          <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg p-3.5">
            {adminRecoveryPolicyError}
          </div>
        ) : (
          <div className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
              <div className="bg-slate-50 border border-slate-200 rounded-lg p-3">
                <div className="text-slate-500">Recovery Method</div>
                <div className="font-semibold text-slate-900 mt-0.5">
                  {adminRecoveryPolicy?.recoveryMethod || 'Registered Email OTP'}
                </div>
              </div>
              <div className="bg-slate-50 border border-slate-200 rounded-lg p-3">
                <div className="text-slate-500">OTP Validity</div>
                <div className="font-semibold text-slate-900 mt-0.5 tabular-nums">
                  {adminRecoveryPolicy?.otpValidityMinutes ?? 5} Minutes
                </div>
              </div>
              <div className="bg-slate-50 border border-slate-200 rounded-lg p-3">
                <div className="text-slate-500">Max OTP Attempts</div>
                <div className="font-semibold text-slate-900 mt-0.5 tabular-nums">
                  {adminRecoveryPolicy?.maxAttempts ?? 3} Attempts
                </div>
              </div>
              <div className="bg-slate-50 border border-slate-200 rounded-lg p-3">
                <div className="text-slate-500">Lockout Duration</div>
                <div className="font-semibold text-slate-900 mt-0.5 tabular-nums">
                  {adminRecoveryPolicy?.lockoutDurationMinutes ?? 15} Minutes
                </div>
              </div>
              <div className="bg-slate-50 border border-slate-200 rounded-lg p-3">
                <div className="text-slate-500">Automatic Unlock</div>
                <div className="font-semibold text-emerald-700 mt-0.5">
                  {adminRecoveryPolicy?.automaticUnlockEnabled !== false
                    ? 'Enabled (15-min Auto Unlock)'
                    : 'Disabled'}
                </div>
              </div>
              <div className="bg-slate-50 border border-slate-200 rounded-lg p-3">
                <div className="text-slate-500">Resend Interval</div>
                <div className="font-semibold text-slate-900 mt-0.5 tabular-nums">
                  {adminRecoveryPolicy?.resendIntervalSeconds ?? 60} Seconds
                </div>
              </div>
              <div className="bg-slate-50 border border-slate-200 rounded-lg p-3">
                <div className="text-slate-500">Minimum Password Length</div>
                <div className="font-semibold text-slate-900 mt-0.5 tabular-nums">
                  {adminRecoveryPolicy?.minPasswordLength ?? 8} Characters (Upper, Lower, Digit, Special)
                </div>
              </div>
              <div className="bg-slate-50 border border-slate-200 rounded-lg p-3">
                <div className="text-slate-500">Session Revocation on Reset</div>
                <div className="font-semibold text-emerald-700 mt-0.5">
                  {adminRecoveryPolicy?.sessionRevocationOnReset !== false
                    ? 'Active Across All Devices'
                    : 'Inactive'}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded-lg px-3.5 py-2.5 text-xs">
              <div>
                <span className="text-slate-600">Password Change Security Alert Emails:</span>{' '}
                {adminRecoveryPolicy?.passwordChangeEmailAlertActive ? (
                  <strong className="text-emerald-700">
                    Active ({adminRecoveryPolicy.passwordChangeEmailAlertProvider || 'Configured'})
                  </strong>
                ) : (
                  <strong className="text-amber-700">
                    Not Configured (Recovery events logged in Security Audit History; set BREVO_API_KEY or RESEND_API_KEY on server for alert emails)
                  </strong>
                )}
              </div>
              {adminRecoveryPolicy && adminRecoveryPolicy.sqlMigrationApplied === false && (
                <span className="text-amber-800 bg-amber-50 border border-amber-200 px-2.5 py-1 rounded-md font-medium">
                  Run supabase_admin_recovery_security.sql for dedicated audit RPC tables
                </span>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/* ============ USER MANAGEMENT PAGE ============ */
interface UserManagementPageProps {
  users: User[];
  currentUser: User;
  writerOnlyMode?: boolean;
  initialStatusFilter?: 'all' | UserStatus;
  statusFilterTrigger?: number;
  onUpdateUsers: (next: User[], auditAction: string, auditDetails: string, toastMsg: string) => void;
  onApproveUser?: (username: string) => Promise<boolean>;
  onRejectUser?: (username: string, remarks?: string) => Promise<boolean>;
  onCreateSupabaseUser?: (payload: {
    username: string;
    fullName: string;
    email: string;
    mobile: string;
    password: string;
    role: UserRole;
    status: UserStatus;
    coy?: CoyName;
    cisfNo?: string;
    rank?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  onResetSupabasePassword?: (
    username: string,
    newPassword: string
  ) => Promise<{ ok: boolean; error?: string }>;
  onToast: (msg: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
}

export function UserManagementPage({
  users,
  currentUser,
  writerOnlyMode = false,
  initialStatusFilter,
  statusFilterTrigger,
  onUpdateUsers,
  onApproveUser,
  onRejectUser,
  onCreateSupabaseUser,
  onResetSupabasePassword,
  onToast,
}: UserManagementPageProps) {
  const [statusFilter, setStatusFilter] = useState<'all' | UserStatus>(
    initialStatusFilter ?? (writerOnlyMode ? 'pending' : 'all')
  );

  useEffect(() => {
    if (statusFilterTrigger !== undefined && initialStatusFilter) {
      setStatusFilter(initialStatusFilter);
    }
  }, [initialStatusFilter, statusFilterTrigger]);
  const [reviewingUser, setReviewingUser] = useState<string | null>(null);
  const [userModalOpen, setUserModalOpen] = useState(false);
  const [editIdx, setEditIdx] = useState(-1);
  const [username, setUsername] = useState('');
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [mobile, setMobile] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<UserRole>('user');
  const [status, setStatus] = useState<UserStatus>('active');
  const [coy, setCoy] = useState<CoyName | ''>('');
  const [cisfNo, setCisfNo] = useState('');
  const [rank, setRank] = useState('');
  const [forceChange, setForceChange] = useState(true);

  const [resetIdx, setResetIdx] = useState<number | null>(null);
  const [resetPwd, setResetPwd] = useState('');
  const [rejectTarget, setRejectTarget] = useState<User | null>(null);
  const [rejectRemarks, setRejectRemarks] = useState('');
  const [historyUser, setHistoryUser] = useState<User | null>(null);

  const scopedUsers = writerOnlyMode ? users.filter((u) => u.role === 'writer') : users;
  const pendingCount = scopedUsers.filter((u) => u.status === 'pending').length;
  const rejectedCount = scopedUsers.filter((u) => u.status === 'rejected').length;
  const activeCount = scopedUsers.filter((u) => u.status === 'active').length;
  const inactiveCount = scopedUsers.filter((u) => u.status === 'inactive').length;

  const filteredUsers = users
    .map((u, originalIndex) => ({ user: u, originalIndex }))
    .filter(({ user }) => {
      if (writerOnlyMode && user.role !== 'writer') return false;
      return statusFilter === 'all' ? true : user.status === statusFilter;
    });

  const handleApproveDecision = async (targetUsername: string) => {
    if (!onApproveUser || reviewingUser) return;
    if (targetUsername.toLowerCase() === currentUser.username.toLowerCase()) {
      onToast('Self-approval is not permitted.', 'error');
      return;
    }
    setReviewingUser(targetUsername);
    try {
      await onApproveUser(targetUsername);
    } finally {
      setReviewingUser(null);
    }
  };

  const handleConfirmReject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rejectTarget || !onRejectUser || reviewingUser) return;
    if (rejectTarget.username.toLowerCase() === currentUser.username.toLowerCase()) {
      onToast('You cannot reject your own account.', 'error');
      return;
    }
    const targetUsername = rejectTarget.username;
    const trimmedRemarks = rejectRemarks.trim();
    setReviewingUser(targetUsername);
    try {
      const ok = await onRejectUser(targetUsername, trimmedRemarks || undefined);
      if (ok) {
        setRejectTarget(null);
        setRejectRemarks('');
      }
    } finally {
      setReviewingUser(null);
    }
  };

  const openAdd = () => {
    setEditIdx(-1);
    setUsername('');
    setFullName('');
    setEmail('');
    setMobile('');
    setPassword('');
    setRole('user');
    setStatus('active');
    setCoy('');
    setCisfNo('');
    setRank('');
    setForceChange(true);
    setUserModalOpen(true);
  };

  const openEdit = (idx: number) => {
    const u = users[idx];
    setEditIdx(idx);
    setUsername(u.username);
    setFullName(u.fullName);
    setEmail(u.email);
    setMobile(u.mobile || '');
    setPassword('');
    setRole(u.role);
    setStatus(u.status);
    setCoy(
      u.coy && WRITER_COY_OPTIONS.includes(u.coy as CoyName)
        ? (u.coy as CoyName)
        : ''
    );
    setCisfNo(u.cisfNo || '');
    setRank(u.rank || '');
    setForceChange(false);
    setUserModalOpen(true);
  };

  const handleSaveUser = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = username.trim();
    if (role === 'writer' && (!coy || !WRITER_COY_OPTIONS.includes(coy))) {
      onToast('Please select a valid Coy for a Writer account.', 'error');
      return;
    }
    if (role === 'writer' && cisfNo.trim() && !/^\d{9}$/.test(cisfNo.trim())) {
      onToast('CISF Number must be 9 digits.', 'error');
      return;
    }

    if (editIdx === -1) {
      if (!password) {
        onToast('Password is required for new users.', 'error');
        return;
      }
      if (users.some((u) => u.username.toLowerCase() === trimmed.toLowerCase())) {
        onToast('Username already exists.', 'error');
        return;
      }
      const errs = validatePassword(password);
      if (errs.length > 0) {
        onToast('Password must include: ' + errs.join(', '), 'error');
        return;
      }
      if (!mobile.trim()) {
        onToast('Mobile number is required for new users.', 'error');
        return;
      }
      if (onCreateSupabaseUser) {
        const res = await onCreateSupabaseUser({
          username: trimmed,
          fullName: fullName.trim(),
          email: email.trim(),
          mobile: mobile.trim(),
          password,
          role,
          status,
          coy: role === 'writer' && coy ? coy : undefined,
          cisfNo: role === 'writer' ? cisfNo.trim() || undefined : undefined,
          rank: role === 'writer' ? rank.trim() || undefined : undefined,
        });
        if (!res.ok) {
          onToast(res.error || 'Failed to create user in Supabase.', 'error');
          return;
        }
      }
      const nextUser: User = {
        username: trimmed,
        fullName: fullName.trim(),
        email: email.trim(),
        mobile: mobile.trim(),
        passwordHash: await hashPassword(password),
        role,
        status,
        coy: role === 'writer' && coy ? coy : undefined,
        cisfNo: role === 'writer' ? cisfNo.trim() || undefined : undefined,
        rank: role === 'writer' ? rank.trim() || undefined : undefined,
        mustChangePassword: forceChange,
        failedAttempts: 0,
        lockedUntil: null,
        lastLogin: null,
        createdAt: new Date().toISOString(),
      };
      onUpdateUsers(
        [...users, nextUser],
        'USER_CREATE',
        `Created ${role} account ${trimmed}`,
        `${role === 'writer' ? 'Writer' : 'User'} created.`
      );
      setUserModalOpen(false);
    } else {
      const target = users[editIdx];
      if (target.username === 'admin' && role !== 'admin') {
        onToast('Cannot remove admin role from default admin.', 'error');
        return;
      }
      let nextHash = target.passwordHash;
      let nextMustChange = target.mustChangePassword;
      if (password) {
        const errs = validatePassword(password);
        if (errs.length > 0) {
          onToast('Password must include: ' + errs.join(', '), 'error');
          return;
        }
        if (onResetSupabasePassword) {
          const pwdRes = await onResetSupabasePassword(target.username, password);
          if (!pwdRes.ok) {
            onToast(pwdRes.error || 'Failed to update password in Supabase.', 'error');
            return;
          }
        }
        nextHash = await hashPassword(password);
        nextMustChange = forceChange;
      }
      const nextUsers = users.map((u, i) =>
        i === editIdx
          ? {
              ...u,
              fullName: fullName.trim(),
              email: email.trim(),
              mobile: mobile.trim() || u.mobile,
              role,
              status,
              coy: role === 'writer' && coy ? coy : undefined,
              cisfNo: role === 'writer' ? cisfNo.trim() || undefined : undefined,
              rank: role === 'writer' ? rank.trim() || undefined : undefined,
              passwordHash: nextHash,
              mustChangePassword: nextMustChange,
            }
          : u
      );
      onUpdateUsers(nextUsers, 'USER_EDIT', `Edited user ${target.username}`, 'User updated.');
      setUserModalOpen(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (resetIdx === null) return;
    const errs = validatePassword(resetPwd);
    if (errs.length > 0) {
      onToast('Password must include: ' + errs.join(', '), 'error');
      return;
    }
    const target = users[resetIdx];
    if (onResetSupabasePassword) {
      const pwdRes = await onResetSupabasePassword(target.username, resetPwd);
      if (!pwdRes.ok) {
        onToast(pwdRes.error || 'Failed to reset password in Supabase.', 'error');
        return;
      }
    }
    const nextHash = await hashPassword(resetPwd);
    const nextUsers = users.map((u, i) =>
      i === resetIdx
        ? {
            ...u,
            passwordHash: nextHash,
            mustChangePassword: true,
            failedAttempts: 0,
            lockedUntil: null,
          }
        : u
    );
    onUpdateUsers(
      nextUsers,
      'PASSWORD_RESET_BY_ADMIN',
      `Admin reset password for ${target.username}`,
      `Password reset for ${target.username}.`
    );
    setResetIdx(null);
    setResetPwd('');
  };

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-xl border border-slate-200 p-5 space-y-4">
        <div className="flex items-center justify-between flex-wrap gap-3">
          <div>
            <h3 className="font-display font-bold text-slate-900 flex items-center gap-2 text-base">
              <Users className="w-5 h-5 text-blue-700" />
              <span>
                {writerOnlyMode
                  ? 'System & Registered Users — Writer Approvals'
                  : 'System & Registered Users'}
              </span>
            </h3>
            <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
              {writerOnlyMode
                ? `Writer Accounts: ${scopedUsers.length} · Pending Approval: ${pendingCount} · Active Writers: ${activeCount} · Rejected: ${rejectedCount}`
                : `Total: ${scopedUsers.length} · Pending Approval: ${pendingCount} · Active: ${activeCount} · Rejected: ${rejectedCount}`}
            </p>
          </div>
          {!writerOnlyMode && (
            <button
              type="button"
              onClick={openAdd}
              className="bg-blue-700 hover:bg-blue-800 text-white px-4 py-2 rounded-lg text-sm font-semibold flex items-center gap-1.5"
            >
              <Plus className="w-4 h-4" />
              <span>Add User</span>
            </button>
          )}
        </div>

        <div className="flex items-center gap-2 flex-wrap pt-1 border-t border-slate-100">
          {(
            [
              { key: 'all', label: `All (${scopedUsers.length})` },
              { key: 'pending', label: `Pending Approval (${pendingCount})` },
              { key: 'active', label: `Active (${activeCount})` },
              { key: 'rejected', label: `Rejected (${rejectedCount})` },
              { key: 'inactive', label: `Inactive (${inactiveCount})` },
            ] as Array<{ key: 'all' | UserStatus; label: string }>
          ).map((tab) => (
            <button
              key={tab.key}
              type="button"
              onClick={() => setStatusFilter(tab.key)}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                statusFilter === tab.key
                  ? 'bg-blue-700 text-white'
                  : tab.key === 'pending' && pendingCount > 0
                    ? 'bg-amber-50 text-amber-800 border border-amber-200 hover:bg-amber-100'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-slate-600 text-xs font-semibold border-b border-slate-200">
              <tr>
                <th className="px-4 py-3 text-left">Username</th>
                <th className="px-4 py-3 text-left">Full Name</th>
                <th className="px-4 py-3 text-left">Email</th>
                <th className="px-4 py-3 text-left">Mobile</th>
                <th className="px-4 py-3 text-left">Role / Coy</th>
                <th className="px-4 py-3 text-left">Source / Registered</th>
                <th className="px-4 py-3 text-left">Status</th>
                <th className="px-4 py-3 text-left">Last Login</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredUsers.length === 0 ? (
                <tr>
                  <td colSpan={9} className="px-4 py-8 text-center text-xs text-slate-500">
                    {writerOnlyMode
                      ? 'No Writer accounts match the selected filter.'
                      : 'No user accounts match the selected filter.'}
                  </td>
                </tr>
              ) : (
                filteredUsers.map(({ user: u, originalIndex: idx }) => {
                  const isLocked = Boolean(u.lockedUntil && new Date(u.lockedUntil) > new Date());
                  const isReviewing = reviewingUser === u.username;
                  const canReviewThisAccount =
                    u.username.toLowerCase() !== currentUser.username.toLowerCase() &&
                    (!writerOnlyMode || u.role === 'writer');
                  const statusLabel =
                    u.status === 'active'
                      ? 'Active'
                      : u.status === 'pending'
                        ? 'Pending Approval'
                        : u.status === 'rejected'
                          ? 'Rejected'
                          : 'Inactive';
                  const statusColor =
                    u.status === 'active'
                      ? 'text-emerald-700'
                      : u.status === 'pending'
                        ? 'text-amber-700'
                        : 'text-red-700';

                  return (
                    <tr key={u.username} className="hover:bg-slate-50">
                      <td className="px-4 py-3 font-mono text-slate-900">{u.username}</td>
                      <td className="px-4 py-3">
                        <div className="font-medium text-slate-900">{u.fullName}</div>
                        {(u.rank || u.cisfNo) && (
                          <div className="text-[11px] font-mono text-slate-500">
                            {u.rank ? `${u.rank}` : ''}
                            {u.rank && u.cisfNo ? ' · ' : ''}
                            {u.cisfNo ? `CISF ${u.cisfNo}` : ''}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-600">{u.email || '—'}</td>
                      <td className="px-4 py-3 text-xs font-mono text-slate-600">{u.mobile || '—'}</td>
                      <td className="px-4 py-3 text-xs font-medium text-slate-700">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded capitalize font-semibold ${
                            u.role === 'writer'
                              ? 'bg-amber-100 text-amber-900'
                              : u.role === 'admin'
                                ? 'bg-blue-100 text-blue-900'
                                : 'bg-slate-100 text-slate-800'
                          }`}
                        >
                          {u.role}
                        </span>
                        {u.role === 'writer' && u.coy && (
                          <div className="text-[11px] font-bold text-[#0B2347] mt-1">
                            {u.coy}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-600">
                        <div className="font-medium text-slate-700">
                          {u.registeredVia === 'self' ? 'Self-Registered' : 'Admin Created'}
                        </div>
                        <div className="text-[11px] text-slate-400 tabular-nums">
                          {u.createdAt ? new Date(u.createdAt).toLocaleDateString('en-IN') : '—'}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-xs">
                        <span className={`font-semibold ${statusColor}`}>{statusLabel}</span>
                        {u.mustChangePassword && (
                          <span className="text-amber-700 ml-2">· Must Change Password</span>
                        )}
                        {isLocked && <span className="text-red-700 ml-2">· Locked</span>}
                        {u.rejectionRemarks && u.status === 'rejected' && (
                          <div className="text-[11px] text-red-600 mt-0.5 max-w-[200px] truncate">
                            Reason: {u.rejectionRemarks}
                          </div>
                        )}
                        {u.reviewedBy && (
                          <div className="text-[11px] text-slate-400">
                            By {u.reviewedBy}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-xs tabular-nums text-slate-500">
                        {u.lastLogin ? new Date(u.lastLogin).toLocaleString('en-IN') : 'Never'}
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          {canReviewThisAccount && u.status === 'pending' && (
                            <>
                              <button
                                type="button"
                                disabled={Boolean(reviewingUser)}
                                onClick={() => void handleApproveDecision(u.username)}
                                className="px-2.5 py-1 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 rounded-md inline-flex items-center gap-1"
                              >
                                <Check className="w-3.5 h-3.5" />
                                <span>{isReviewing ? '...' : 'Approve'}</span>
                              </button>
                              <button
                                type="button"
                                disabled={Boolean(reviewingUser)}
                                onClick={() => {
                                  setRejectTarget(u);
                                  setRejectRemarks('');
                                }}
                                className="px-2.5 py-1 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 rounded-md inline-flex items-center gap-1"
                              >
                                <X className="w-3.5 h-3.5" />
                                <span>Reject</span>
                              </button>
                            </>
                          )}
                          {canReviewThisAccount &&
                            writerOnlyMode &&
                            u.status === 'rejected' &&
                            onApproveUser && (
                              <button
                                type="button"
                                disabled={Boolean(reviewingUser)}
                                onClick={() => void handleApproveDecision(u.username)}
                                title="Approve Writer"
                                className="px-2.5 py-1 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 rounded-md inline-flex items-center gap-1"
                              >
                                <Check className="w-3.5 h-3.5" />
                                <span>Approve</span>
                              </button>
                            )}
                          {u.approvalHistory && u.approvalHistory.length > 0 && (
                            <button
                              type="button"
                              onClick={() => setHistoryUser(u)}
                              title="Approval history"
                              className="p-1.5 text-slate-600 hover:bg-slate-100 rounded"
                            >
                              <History className="w-4 h-4" />
                            </button>
                          )}
                          {!writerOnlyMode && (
                            <>
                              <button
                                type="button"
                                onClick={() => openEdit(idx)}
                                title="Edit"
                                className="p-1.5 text-blue-700 hover:bg-blue-50 rounded"
                              >
                                <Edit2 className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setResetIdx(idx);
                                  setResetPwd('');
                                }}
                                title="Reset Password"
                                className="p-1.5 text-amber-700 hover:bg-amber-50 rounded"
                              >
                                <KeyRound className="w-4 h-4" />
                              </button>
                              {isLocked && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    const next = users.map((usr, i) =>
                                      i === idx ? { ...usr, failedAttempts: 0, lockedUntil: null } : usr
                                    );
                                    onUpdateUsers(
                                      next,
                                      'USER_UNLOCK',
                                      `Unlocked user ${u.username}`,
                                      `${u.username} unlocked.`
                                    );
                                  }}
                                  title="Unlock user"
                                  className="p-1.5 text-emerald-700 hover:bg-emerald-50 rounded"
                                >
                                  <Unlock className="w-4 h-4" />
                                </button>
                              )}
                              {u.username !== currentUser.username ? (
                                <>
                                  {u.status !== 'pending' && (
                                    <button
                                      type="button"
                                      disabled={Boolean(reviewingUser)}
                                      onClick={() => {
                                        if (u.status !== 'active' && onApproveUser) {
                                          void handleApproveDecision(u.username);
                                          return;
                                        }
                                        const nextStatus: UserStatus =
                                          u.status === 'active' ? 'inactive' : 'active';
                                        const next = users.map((usr, i) =>
                                          i === idx ? { ...usr, status: nextStatus } : usr
                                        );
                                        onUpdateUsers(
                                          next,
                                          'USER_STATUS',
                                          `Changed ${u.username} to ${nextStatus}`,
                                          `User ${nextStatus}.`
                                        );
                                      }}
                                      title={u.status === 'active' ? 'Deactivate' : 'Approve / Activate'}
                                      className="p-1.5 text-slate-600 hover:bg-slate-100 rounded"
                                    >
                                      {u.status === 'active' ? (
                                        <Ban className="w-4 h-4" />
                                      ) : (
                                        <Check className="w-4 h-4 text-emerald-700" />
                                      )}
                                    </button>
                                  )}
                                  {u.username !== 'admin' && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        onUpdateUsers(
                                          users.filter((_, i) => i !== idx),
                                          'USER_DELETE',
                                          `Deleted user ${u.username}`,
                                          `User ${u.username} deleted.`
                                        );
                                      }}
                                      title="Delete"
                                      className="p-1.5 text-red-600 hover:bg-red-50 rounded"
                                    >
                                      <Trash2 className="w-4 h-4" />
                                    </button>
                                  )}
                                </>
                              ) : (
                                <span className="text-xs text-slate-400 pl-1">(You)</span>
                              )}
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Add/Edit User Modal (Admin only) */}
      {!writerOnlyMode && userModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-xl border border-slate-200 shadow-2xl max-w-md w-full p-6 my-8">
            <div className="flex items-center justify-between mb-4">
              <h3 className="font-display text-lg font-bold text-slate-900">
                {editIdx === -1 ? 'Add New User' : 'Edit User'}
              </h3>
              <button
                type="button"
                onClick={() => setUserModalOpen(false)}
                className="text-slate-400 hover:text-slate-600"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleSaveUser} className="space-y-3">
              <div>
                <label className="text-xs font-medium text-slate-700 mb-1 block">
                  Username
                </label>
                <input
                  type="text"
                  value={username}
                  disabled={editIdx !== -1}
                  onChange={(e) => setUsername(e.target.value)}
                  required
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg disabled:bg-slate-50"
                />
              </div>
              <div>
                <label className="text-xs font-medium text-slate-700 mb-1 block">
                  Full Name
                </label>
                <input
                  type="text"
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  required
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="text-xs font-medium text-slate-700 mb-1 block">Email</label>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required={editIdx === -1}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="text-xs font-medium text-slate-700 mb-1 block">
                  Mobile Number {editIdx === -1 && <span className="text-red-600">*</span>}
                </label>
                <input
                  type="tel"
                  value={mobile}
                  onChange={(e) => setMobile(e.target.value)}
                  required={editIdx === -1}
                  placeholder="e.g. 9876543210 or +919876543210"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="text-xs font-medium text-slate-700 mb-1 block">
                  Password
                </label>
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required={editIdx === -1}
                  placeholder={editIdx === -1 ? 'Strong password' : 'Leave blank to keep unchanged'}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-medium text-slate-700 mb-1 block">Role</label>
                  <select
                    value={role}
                    onChange={(e) => setRole(e.target.value as UserRole)}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                  >
                    <option value="user">User (Auditor)</option>
                    <option value="writer">Writer (Company Writer)</option>
                    <option value="admin">Administrator</option>
                  </select>
                </div>
                <div>
                  <label className="text-xs font-medium text-slate-700 mb-1 block">
                    Status
                  </label>
                  <select
                    value={status}
                    onChange={(e) => setStatus(e.target.value as UserStatus)}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                  >
                    <option value="active">Active (Approved)</option>
                    <option value="pending">Pending Approval</option>
                    <option value="rejected">Rejected</option>
                    <option value="inactive">Inactive</option>
                  </select>
                </div>
              </div>

              {role === 'writer' && (
                <div className="bg-amber-50/70 border border-amber-200 rounded-lg p-3 space-y-2.5">
                  <div>
                    <label className="text-xs font-semibold text-slate-700 mb-1 block">
                      Coy <span className="text-red-600">*</span>
                    </label>
                    <select
                      value={coy}
                      onChange={(e) => setCoy(e.target.value as CoyName | '')}
                      required
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                    >
                      <option value="">-- Select Coy --</option>
                      {WRITER_COY_OPTIONS.map((opt) => (
                        <option key={opt} value={opt}>
                          {opt}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="text-xs font-medium text-slate-700 mb-1 block">
                        CISF Number
                      </label>
                      <input
                        type="text"
                        inputMode="numeric"
                        maxLength={9}
                        value={cisfNo}
                        onChange={(e) => setCisfNo(e.target.value.replace(/\D/g, '').slice(0, 9))}
                        placeholder="9 digits"
                        className="w-full px-3 py-1.5 text-sm font-mono border border-slate-300 rounded-lg bg-white"
                      />
                    </div>
                    <div>
                      <label className="text-xs font-medium text-slate-700 mb-1 block">Rank</label>
                      <input
                        type="text"
                        value={rank}
                        onChange={(e) => setRank(e.target.value)}
                        placeholder="e.g., HC/GD"
                        className="w-full px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
                      />
                    </div>
                  </div>
                </div>
              )}

              <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer pt-1">
                <input
                  type="checkbox"
                  checked={forceChange}
                  onChange={(e) => setForceChange(e.target.checked)}
                  className="rounded border-slate-300"
                />
                <span>Force password change on next login</span>
              </label>
              <button
                type="submit"
                className="w-full bg-blue-700 hover:bg-blue-800 text-white py-2.5 rounded-lg text-sm font-semibold"
              >
                Save User
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Reject Confirmation + Optional Remarks Modal */}
      {rejectTarget && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setRejectTarget(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-xl border border-slate-200 shadow-2xl max-w-md w-full p-6"
          >
            <div className="flex items-center justify-between mb-3">
              <h3 className="font-display text-lg font-bold text-slate-900">
                Reject {rejectTarget.role === 'writer' ? 'Writer' : 'User'} Registration
              </h3>
              <button
                type="button"
                onClick={() => setRejectTarget(null)}
                className="text-slate-400 hover:text-slate-600"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleConfirmReject} className="space-y-3">
              <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-xs text-red-900">
                Rejecting <strong>{rejectTarget.fullName}</strong> (
                <span className="font-mono">{rejectTarget.username}</span>
                {rejectTarget.coy ? ` · ${rejectTarget.coy}` : ''}) will deny portal access.
              </div>
              <div>
                <label className="text-xs font-medium text-slate-700 mb-1 block">
                  Rejection Remarks (Optional)
                </label>
                <textarea
                  rows={3}
                  maxLength={300}
                  value={rejectRemarks}
                  onChange={(e) => setRejectRemarks(e.target.value)}
                  placeholder="Optional reason for rejection (e.g., Coy mismatch or duplicate nomination)"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                />
              </div>
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setRejectTarget(null)}
                  className="px-4 py-2 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={Boolean(reviewingUser)}
                  className="px-4 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 rounded-lg"
                >
                  {reviewingUser ? 'Rejecting...' : 'Confirm Reject'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Approval History Modal */}
      {historyUser && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setHistoryUser(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-xl border border-slate-200 shadow-2xl max-w-md w-full p-5"
          >
            <div className="flex items-center justify-between mb-3">
              <div>
                <h3 className="font-display text-base font-bold text-slate-900">
                  Approval History — {historyUser.fullName}
                </h3>
                <p className="text-xs text-slate-500 font-mono">
                  {historyUser.username}
                  {historyUser.coy ? ` · ${historyUser.coy}` : ''}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setHistoryUser(null)}
                className="text-slate-400 hover:text-slate-600"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="space-y-2 max-h-64 overflow-y-auto">
              {(historyUser.approvalHistory || [])
                .slice()
                .reverse()
                .map((item, idx) => (
                  <div
                    key={`${item.at}-${idx}`}
                    className="p-3 rounded-lg border border-slate-200 bg-slate-50 text-xs space-y-1"
                  >
                    <div className="flex items-center justify-between">
                      <span
                        className={`font-bold uppercase ${
                          item.decision === 'approved' ? 'text-emerald-700' : 'text-red-700'
                        }`}
                      >
                        {item.decision}
                      </span>
                      <span className="text-[11px] text-slate-500 tabular-nums">
                        {new Date(item.at).toLocaleString('en-IN')}
                      </span>
                    </div>
                    <div className="text-slate-700">
                      Reviewed by <span className="font-mono font-semibold">{item.by}</span>
                    </div>
                    {item.remarks && (
                      <div className="text-red-700">Remarks: {item.remarks}</div>
                    )}
                  </div>
                ))}
            </div>
          </div>
        </div>
      )}

      {/* Reset User Password Modal */}
      {!writerOnlyMode && resetIdx !== null && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-slate-200 shadow-2xl max-w-md w-full p-6">
            <div className="flex items-center justify-between mb-4">
              <h3 className="font-display text-lg font-bold text-slate-900">
                Reset Password: {users[resetIdx]?.username}
              </h3>
              <button
                type="button"
                onClick={() => setResetIdx(null)}
                className="text-slate-400 hover:text-slate-600"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleResetPassword} className="space-y-3">
              <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 text-xs text-amber-900">
                The user will be required to change this temporary password on next login.
              </div>
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs font-medium text-slate-700">
                    New Temporary Password
                  </label>
                  <button
                    type="button"
                    onClick={() => setResetPwd(generateRandomPassword())}
                    className="text-xs font-medium text-blue-700 hover:underline"
                  >
                    Generate Random
                  </button>
                </div>
                <input
                  type="text"
                  value={resetPwd}
                  onChange={(e) => setResetPwd(e.target.value)}
                  required
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg font-mono"
                />
              </div>
              <button
                type="submit"
                className="w-full bg-amber-600 hover:bg-amber-700 text-white py-2.5 rounded-lg text-sm font-semibold"
              >
                Reset Password
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

/* ============ AUDIT LOG PAGE ============ */
export function AuditLogPage({
  auditLog,
  onClear,
}: {
  auditLog: AuditLogEntry[];
  onClear: () => void;
}) {
  return (
    <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
      <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
        <h3 className="font-display font-bold text-slate-900 text-base">
          System Audit Log
        </h3>
        <button
          type="button"
          onClick={onClear}
          className="text-xs font-medium text-red-600 hover:underline"
        >
          Clear Log
        </button>
      </div>
      <div className="overflow-auto max-h-[600px]">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-slate-600 text-xs font-semibold border-b border-slate-200 sticky top-0">
            <tr>
              <th className="px-4 py-2.5 text-left">Timestamp</th>
              <th className="px-4 py-2.5 text-left">User</th>
              <th className="px-4 py-2.5 text-left">Action</th>
              <th className="px-4 py-2.5 text-left">Details</th>
              <th className="px-4 py-2.5 text-left">Device</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {auditLog.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-slate-400">
                  No audit activity recorded yet.
                </td>
              </tr>
            ) : (
              auditLog.slice(0, 300).map((l, idx) => (
                <tr key={`${l.timestamp}-${idx}`} className="hover:bg-slate-50">
                  <td className="px-4 py-2 text-xs tabular-nums text-slate-500">
                    {new Date(l.timestamp).toLocaleString('en-IN')}
                  </td>
                  <td className="px-4 py-2 text-xs font-mono text-slate-800">{l.user}</td>
                  <td className="px-4 py-2 text-xs font-medium text-blue-700">{l.action}</td>
                  <td className="px-4 py-2 text-xs text-slate-700">{l.details}</td>
                  <td className="px-4 py-2 text-xs font-mono text-slate-500">{l.device}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* ============ LOGIN HISTORY PAGE ============ */
export function LoginHistoryPage({
  loginHistory,
}: {
  loginHistory: LoginHistoryEntry[];
}) {
  return (
    <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
      <div className="px-5 py-4 border-b border-slate-200">
        <h3 className="font-display font-bold text-slate-900 text-base">Login History</h3>
      </div>
      <div className="overflow-auto max-h-[600px]">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-slate-600 text-xs font-semibold border-b border-slate-200 sticky top-0">
            <tr>
              <th className="px-4 py-2.5 text-left">Timestamp</th>
              <th className="px-4 py-2.5 text-left">Username</th>
              <th className="px-4 py-2.5 text-left">Status</th>
              <th className="px-4 py-2.5 text-left">Reason</th>
              <th className="px-4 py-2.5 text-left">Device</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {loginHistory.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-slate-400">
                  No login history recorded yet.
                </td>
              </tr>
            ) : (
              loginHistory.slice(0, 300).map((l, idx) => (
                <tr key={`${l.timestamp}-${idx}`} className="hover:bg-slate-50">
                  <td className="px-4 py-2 text-xs tabular-nums text-slate-500">
                    {new Date(l.timestamp).toLocaleString('en-IN')}
                  </td>
                  <td className="px-4 py-2 text-xs font-mono text-slate-800">{l.username}</td>
                  <td className="px-4 py-2 text-xs font-semibold">
                    <span className={l.success ? 'text-emerald-700' : 'text-red-700'}>
                      {l.success ? 'SUCCESS' : 'FAILED'}
                    </span>
                  </td>
                  <td className="px-4 py-2 text-xs text-slate-700">{l.reason}</td>
                  <td className="px-4 py-2 text-xs font-mono text-slate-500">{l.device}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
