import React, { useState } from 'react';
import {
  AlertTriangle,
  Building2,
  Calendar,
  Clock,
  KeyRound,
  Lock,
  Mail,
  Phone,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  User as UserIcon,
  X,
} from 'lucide-react';
import { User } from '../types/cghs';

const SELF_DELETE_WARNING_TEXT =
  'Your account will be deleted and your existing login access will be permanently revoked. You will be logged out immediately. You will not be able to log in again unless you complete fresh registration and obtain approval from the competent Admin or authorized User, as applicable. Previously submitted official records will remain preserved for administrative and audit purposes.';

const SELF_DELETE_CHECKBOX_LABEL =
  'I have read and understood the above conditions and voluntarily wish to delete my account.';

export interface SelfDeleteAccountPayload {
  currentPassword: string;
  confirmText: string;
  acknowledged: boolean;
}

interface AccountSettingsPageProps {
  currentUser: User;
  mode: 'profile' | 'settings';
  sessionTimeoutMinutes: number;
  onNavigateSettings: () => void;
  onNavigateProfile: () => void;
  onOpenChangePassword: () => void;
  onSelfDeleteAccount: (
    payload: SelfDeleteAccountPayload
  ) => Promise<{ ok: boolean; error?: string }>;
}

function formatReadableDateTime(raw?: string | null): string {
  if (!raw) return '—';
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return String(raw);
  return dt.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getRoleLabel(role: User['role'], coy?: string): string {
  if (role === 'admin') return 'Administrator';
  if (role === 'writer') {
    const cleanCoy = String(coy || '').trim();
    return cleanCoy ? `Company Writer (${cleanCoy})` : 'Company Writer';
  }
  return 'Unit Auditor / Authorized User';
}

export function AccountSettingsPage({
  currentUser,
  mode,
  sessionTimeoutMinutes,
  onNavigateSettings,
  onNavigateProfile,
  onOpenChangePassword,
  onSelfDeleteAccount,
}: AccountSettingsPageProps) {
  const canSelfDelete = currentUser.role === 'user' || currentUser.role === 'writer';

  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');

  const openDeleteModal = () => {
    if (!canSelfDelete) return;
    setAcknowledged(false);
    setConfirmText('');
    setCurrentPassword('');
    setDeleteError('');
    setDeleteModalOpen(true);
  };

  const closeDeleteModal = () => {
    if (deleting) return;
    setDeleteModalOpen(false);
    setAcknowledged(false);
    setConfirmText('');
    setCurrentPassword('');
    setDeleteError('');
  };

  const isConfirmReady =
    canSelfDelete &&
    acknowledged &&
    confirmText.trim() === 'DELETE' &&
    currentPassword.length > 0 &&
    !deleting;

  const handleConfirmDelete = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isConfirmReady || !canSelfDelete) return;
    setDeleting(true);
    setDeleteError('');
    try {
      const res = await onSelfDeleteAccount({
        currentPassword,
        confirmText: confirmText.trim(),
        acknowledged,
      });
      if (!res.ok) {
        setDeleteError(res.error || 'Unable to delete account. Please verify your password.');
      } else {
        setDeleteModalOpen(false);
      }
    } finally {
      setDeleting(false);
    }
  };

  if (mode === 'profile') {
    return (
      <div className="max-w-4xl space-y-5">
        <section className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 bg-slate-50/70">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 rounded-lg bg-[#0B2347] text-white flex items-center justify-center shrink-0">
                <UserIcon className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <h3 className="font-display text-base font-bold text-slate-900 truncate">
                  {currentUser.rank ? `${currentUser.rank} ` : ''}
                  {currentUser.fullName}
                </h3>
                <p className="text-xs text-slate-500 truncate">
                  {getRoleLabel(currentUser.role, currentUser.coy)} · @{currentUser.username}
                </p>
              </div>
            </div>

            {canSelfDelete && (
              <button
                type="button"
                onClick={onNavigateSettings}
                className="px-3.5 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 rounded-lg inline-flex items-center gap-1.5"
              >
                <Settings className="w-3.5 h-3.5" />
                <span>Account Settings</span>
              </button>
            )}
          </div>

          <div className="p-5 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 text-xs">
            <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50/50">
              <div className="text-slate-500 font-medium mb-1">Full Name</div>
              <div className="text-sm font-semibold text-slate-900">{currentUser.fullName}</div>
            </div>

            <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50/50">
              <div className="text-slate-500 font-medium mb-1">Username</div>
              <div className="text-sm font-mono font-semibold text-slate-900">
                {currentUser.username}
              </div>
            </div>

            <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50/50">
              <div className="text-slate-500 font-medium mb-1">Role &amp; Access</div>
              <div className="text-sm font-semibold text-slate-900">
                {getRoleLabel(currentUser.role, currentUser.coy)}
              </div>
            </div>

            {currentUser.role === 'writer' && (
              <>
                <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50/50">
                  <div className="text-slate-500 font-medium mb-1 flex items-center gap-1.5">
                    <Building2 className="w-3.5 h-3.5 text-slate-400" />
                    <span>Assigned Coy</span>
                  </div>
                  <div className="text-sm font-semibold text-slate-900">
                    {currentUser.coy || '—'}
                  </div>
                </div>

                <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50/50">
                  <div className="text-slate-500 font-medium mb-1">CISF No.</div>
                  <div className="text-sm font-mono font-semibold text-slate-900">
                    {currentUser.cisfNo || '—'}
                  </div>
                </div>

                <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50/50">
                  <div className="text-slate-500 font-medium mb-1">Rank</div>
                  <div className="text-sm font-semibold text-slate-900">
                    {currentUser.rank || '—'}
                  </div>
                </div>
              </>
            )}

            <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50/50">
              <div className="text-slate-500 font-medium mb-1 flex items-center gap-1.5">
                <Mail className="w-3.5 h-3.5 text-slate-400" />
                <span>Email Address</span>
              </div>
              <div className="text-sm font-medium text-slate-900 break-all">
                {currentUser.email || '—'}
              </div>
            </div>

            <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50/50">
              <div className="text-slate-500 font-medium mb-1 flex items-center gap-1.5">
                <Phone className="w-3.5 h-3.5 text-slate-400" />
                <span>Mobile Number</span>
              </div>
              <div className="text-sm font-mono font-medium text-slate-900">
                {currentUser.mobile || '—'}
              </div>
            </div>

            <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50/50">
              <div className="text-slate-500 font-medium mb-1 flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                <span>Account Status</span>
              </div>
              <div className="text-sm font-semibold text-emerald-700 capitalize">
                {currentUser.status}
              </div>
            </div>

            <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50/50">
              <div className="text-slate-500 font-medium mb-1 flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-slate-400" />
                <span>Last Login</span>
              </div>
              <div className="text-xs font-medium text-slate-800 tabular-nums">
                {formatReadableDateTime(currentUser.lastLogin)}
              </div>
            </div>

            <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50/50">
              <div className="text-slate-500 font-medium mb-1 flex items-center gap-1.5">
                <Calendar className="w-3.5 h-3.5 text-slate-400" />
                <span>Registered On</span>
              </div>
              <div className="text-xs font-medium text-slate-800 tabular-nums">
                {formatReadableDateTime(currentUser.createdAt)}
              </div>
            </div>
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="max-w-4xl space-y-6">
      {/* Password & Security Section */}
      <section className="bg-white rounded-xl border border-slate-200 overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 bg-slate-50/70">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-blue-50 border border-blue-200 flex items-center justify-center shrink-0">
              <Lock className="w-4 h-4 text-blue-700" />
            </div>
            <div>
              <h3 className="font-display text-base font-bold text-slate-900">
                Credentials &amp; Session Security
              </h3>
              <p className="text-xs text-slate-500">
                Manage your login password and review active security parameters
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onNavigateProfile}
            className="px-3 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 rounded-lg inline-flex items-center gap-1.5"
          >
            <UserIcon className="w-3.5 h-3.5" />
            <span>View My Profile</span>
          </button>
        </div>

        <div className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1 text-xs">
            <div className="font-semibold text-slate-900 text-sm">Account Password</div>
            <p className="text-slate-600">
              Signed in as <span className="font-mono font-semibold">{currentUser.username}</span>{' '}
              · Inactivity session timeout:{' '}
              <span className="font-semibold tabular-nums">{sessionTimeoutMinutes} min</span>
            </p>
          </div>
          <button
            type="button"
            onClick={onOpenChangePassword}
            className="px-4 py-2 text-xs font-semibold text-white bg-[#0B2347] hover:bg-[#102E5C] rounded-lg inline-flex items-center gap-1.5 shrink-0"
          >
            <KeyRound className="w-3.5 h-3.5" />
            <span>Change Password</span>
          </button>
        </div>
      </section>

      {/* Separate Delete Account Section (Restricted strictly to User & Writer accounts; never Admin) */}
      {canSelfDelete && (
        <section
          aria-labelledby="delete-account-section-title"
          className="bg-white rounded-xl border border-red-300 overflow-hidden"
        >
          <div className="px-5 py-4 border-b border-red-200 bg-red-50/70 flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-red-100 border border-red-200 flex items-center justify-center shrink-0">
              <ShieldAlert className="w-4 h-4 text-red-700" />
            </div>
            <div>
              <h3
                id="delete-account-section-title"
                className="font-display text-base font-bold text-red-900"
              >
                Delete Account
              </h3>
              <p className="text-xs text-red-700">
                Permanent revocation of portal login credentials
              </p>
            </div>
          </div>

          <div className="p-5 space-y-4">
            <div className="p-3.5 rounded-lg border border-red-200 bg-red-50/40 text-xs text-slate-800 leading-relaxed">
              {SELF_DELETE_WARNING_TEXT}
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
              <p className="text-xs text-slate-600">
                Requires password verification and written confirmation before your account is removed.
              </p>
              <button
                type="button"
                onClick={openDeleteModal}
                className="px-4 py-2.5 text-xs font-bold text-white bg-red-600 hover:bg-red-700 rounded-lg inline-flex items-center justify-center gap-1.5 shrink-0"
              >
                <Trash2 className="w-4 h-4" />
                <span>Delete My Account</span>
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Mandatory Confirmation Modal */}
      {deleteModalOpen && canSelfDelete && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={closeDeleteModal}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="confirm-self-delete-title"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-lg w-full max-h-[92vh] flex flex-col overflow-hidden"
          >
            <div className="px-5 py-4 bg-red-700 text-white flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2.5">
                <AlertTriangle className="w-5 h-5 shrink-0" />
                <div>
                  <h3 id="confirm-self-delete-title" className="font-display text-base font-bold">
                    Confirm Account Deletion
                  </h3>
                  <p className="text-[11px] text-red-100">
                    Permanent access revocation for @{currentUser.username}
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={deleting}
                onClick={closeDeleteModal}
                aria-label="Close account deletion modal"
                className="p-1 text-red-100 hover:text-white rounded"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={(e) => void handleConfirmDelete(e)} className="p-5 overflow-y-auto space-y-4 text-xs">
              <div className="p-3.5 rounded-lg border border-red-200 bg-red-50 text-red-950 leading-relaxed font-medium">
                {SELF_DELETE_WARNING_TEXT}
              </div>

              <label
                htmlFor="self-delete-acknowledge"
                className={`flex items-start gap-2.5 p-3 rounded-lg border cursor-pointer select-none ${
                  acknowledged
                    ? 'border-red-300 bg-red-50/70 text-slate-900'
                    : 'border-slate-200 bg-slate-50/60 text-slate-800'
                }`}
              >
                <input
                  id="self-delete-acknowledge"
                  type="checkbox"
                  checked={acknowledged}
                  disabled={deleting}
                  onChange={(e) => setAcknowledged(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-slate-300 text-red-600 focus:ring-red-600 shrink-0"
                />
                <span className="leading-snug font-medium">{SELF_DELETE_CHECKBOX_LABEL}</span>
              </label>

              <div>
                <label
                  htmlFor="self-delete-confirm-text"
                  className="block font-semibold text-slate-800 mb-1"
                >
                  Type <span className="font-mono text-red-700 font-bold">DELETE</span> to confirm{' '}
                  <span className="text-red-600">*</span>
                </label>
                <input
                  id="self-delete-confirm-text"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={deleting}
                  value={confirmText}
                  onChange={(e) => setConfirmText(e.target.value)}
                  placeholder="Type DELETE in capital letters"
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:ring-2 focus:ring-red-600 outline-none"
                />
              </div>

              <div>
                <label
                  htmlFor="self-delete-current-password"
                  className="block font-semibold text-slate-800 mb-1"
                >
                  Current Password (Reauthentication) <span className="text-red-600">*</span>
                </label>
                <input
                  id="self-delete-current-password"
                  type="password"
                  autoComplete="current-password"
                  disabled={deleting}
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  placeholder="Enter your current password to verify identity"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-red-600 outline-none"
                />
              </div>

              {deleteError && (
                <div
                  role="alert"
                  className="p-2.5 rounded-lg border border-red-300 bg-red-50 text-red-800 font-medium"
                >
                  {deleteError}
                </div>
              )}

              <div className="pt-2 border-t border-slate-200 flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={deleting}
                  onClick={closeDeleteModal}
                  className="px-4 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 rounded-lg"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!isConfirmReady}
                  className="px-4 py-2 text-xs font-bold text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg inline-flex items-center gap-1.5"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>{deleting ? 'Deleting Account...' : 'Delete My Account'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
