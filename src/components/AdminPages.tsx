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
  KeyRound,
  Plus,
  Shield,
  Sliders,
  Trash2,
  Unlock,
  Upload,
  Users,
  X,
} from 'lucide-react';
import {
  AuditLogEntry,
  CghsRate,
  LoginHistoryEntry,
  SystemConfig,
  User,
  UserRole,
  UserStatus,
} from '../types/cghs';
import { exportMasterExcel } from '../utils/calculations';
import { generateRandomPassword, hashPassword, validatePassword } from '../utils/crypto';

/* ============ ADMIN SETTINGS PAGE ============ */
interface AdminSettingsPageProps {
  config: SystemConfig;
  cghsMaster: CghsRate[];
  onSaveConfig: (next: SystemConfig, message: string) => void;
  onExportAllData: () => void;
  onRestoreBackup: (jsonText: string) => void;
  onLogAudit: (action: string, details: string) => void;
  onToast: (msg: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
}

export function AdminSettingsPage({
  config,
  cghsMaster,
  onSaveConfig,
  onExportAllData,
  onRestoreBackup,
  onLogAudit,
  onToast,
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
  const [adminSecretKey, setAdminSecretKey] = useState(config.adminSecretKey);
  const [requireApproval, setRequireApproval] = useState(
    Boolean(config.requireRegistrationApproval)
  );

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
    setAdminSecretKey(config.adminSecretKey);
    setRequireApproval(Boolean(config.requireRegistrationApproval));
  }, [config]);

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
        <div>
          <label className="text-xs font-medium text-slate-600 mb-1 block">
            Admin Secret Key (for Password Reset)
          </label>
          <input
            type="text"
            value={adminSecretKey}
            onChange={(e) => setAdminSecretKey(e.target.value)}
            className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg font-mono"
          />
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
                adminSecretKey: adminSecretKey.trim() || 'CISF-ADMIN-2026',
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
    </div>
  );
}

/* ============ USER MANAGEMENT PAGE ============ */
interface UserManagementPageProps {
  users: User[];
  currentUser: User;
  onUpdateUsers: (next: User[], auditAction: string, auditDetails: string, toastMsg: string) => void;
  onApproveUser?: (username: string) => Promise<boolean>;
  onRejectUser?: (username: string) => Promise<boolean>;
  onCreateSupabaseUser?: (payload: {
    username: string;
    fullName: string;
    email: string;
    mobile: string;
    password: string;
    role: UserRole;
    status: UserStatus;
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
  onUpdateUsers,
  onApproveUser,
  onRejectUser,
  onCreateSupabaseUser,
  onResetSupabasePassword,
  onToast,
}: UserManagementPageProps) {
  const [statusFilter, setStatusFilter] = useState<'all' | UserStatus>('all');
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
  const [forceChange, setForceChange] = useState(true);

  const [resetIdx, setResetIdx] = useState<number | null>(null);
  const [resetPwd, setResetPwd] = useState('');

  const pendingCount = users.filter((u) => u.status === 'pending').length;
  const rejectedCount = users.filter((u) => u.status === 'rejected').length;
  const activeCount = users.filter((u) => u.status === 'active').length;
  const inactiveCount = users.filter((u) => u.status === 'inactive').length;

  const filteredUsers = users
    .map((u, originalIndex) => ({ user: u, originalIndex }))
    .filter(({ user }) => (statusFilter === 'all' ? true : user.status === statusFilter));

  const handleReviewDecision = async (targetUsername: string, decision: 'approve' | 'reject') => {
    const fn = decision === 'approve' ? onApproveUser : onRejectUser;
    if (!fn || reviewingUser) return;
    setReviewingUser(targetUsername);
    try {
      await fn(targetUsername);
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
    setForceChange(false);
    setUserModalOpen(true);
  };

  const handleSaveUser = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = username.trim();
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
        mustChangePassword: forceChange,
        failedAttempts: 0,
        lockedUntil: null,
        lastLogin: null,
        createdAt: new Date().toISOString(),
      };
      onUpdateUsers(
        [...users, nextUser],
        'USER_CREATE',
        `Created user ${trimmed} (${role})`,
        'User created.'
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
              <span>System &amp; Registered Users</span>
            </h3>
            <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
              Total: {users.length} · Pending Approval: {pendingCount} · Active: {activeCount} · Rejected: {rejectedCount}
            </p>
          </div>
          <button
            type="button"
            onClick={openAdd}
            className="bg-blue-700 hover:bg-blue-800 text-white px-4 py-2 rounded-lg text-sm font-semibold flex items-center gap-1.5"
          >
            <Plus className="w-4 h-4" />
            <span>Add User</span>
          </button>
        </div>

        <div className="flex items-center gap-2 flex-wrap pt-1 border-t border-slate-100">
          {(
            [
              { key: 'all', label: `All (${users.length})` },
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
                <th className="px-4 py-3 text-left">Role</th>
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
                    No user accounts match the selected filter.
                  </td>
                </tr>
              ) : (
                filteredUsers.map(({ user: u, originalIndex: idx }) => {
                  const isLocked = Boolean(u.lockedUntil && new Date(u.lockedUntil) > new Date());
                  const isReviewing = reviewingUser === u.username;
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
                      <td className="px-4 py-3 font-medium text-slate-900">{u.fullName}</td>
                      <td className="px-4 py-3 text-xs text-slate-600">{u.email || '—'}</td>
                      <td className="px-4 py-3 text-xs font-mono text-slate-600">{u.mobile || '—'}</td>
                      <td className="px-4 py-3 text-xs font-medium text-slate-700 capitalize">
                        {u.role}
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
                      </td>
                      <td className="px-4 py-3 text-xs tabular-nums text-slate-500">
                        {u.lastLogin ? new Date(u.lastLogin).toLocaleString('en-IN') : 'Never'}
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          {u.username !== currentUser.username && u.status === 'pending' && (
                            <>
                              <button
                                type="button"
                                disabled={Boolean(reviewingUser)}
                                onClick={() => void handleReviewDecision(u.username, 'approve')}
                                className="px-2.5 py-1 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 rounded-md inline-flex items-center gap-1"
                              >
                                <Check className="w-3.5 h-3.5" />
                                <span>{isReviewing ? '...' : 'Approve'}</span>
                              </button>
                              <button
                                type="button"
                                disabled={Boolean(reviewingUser)}
                                onClick={() => void handleReviewDecision(u.username, 'reject')}
                                className="px-2.5 py-1 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 rounded-md inline-flex items-center gap-1"
                              >
                                <X className="w-3.5 h-3.5" />
                                <span>Reject</span>
                              </button>
                            </>
                          )}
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
                                      void handleReviewDecision(u.username, 'approve');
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

      {/* Add/Edit User Modal */}
      {userModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-slate-200 shadow-2xl max-w-md w-full p-6">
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
                  disabled={editIdx !== -1 && username === 'admin'}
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

      {/* Reset User Password Modal */}
      {resetIdx !== null && (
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
