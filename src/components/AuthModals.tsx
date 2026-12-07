import React, { useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Building2,
  Check,
  CheckCircle2,
  Clock,
  Eye,
  EyeOff,
  KeyRound,
  Smartphone,
  SquarePen,
  Unlock,
  UserPlus,
  X,
} from 'lucide-react';
import { CoyName, WRITER_COY_OPTIONS } from '../types/cghs';
import { getPasswordStrength, validatePassword } from '../utils/crypto';

function isValidMobileInput(raw: string): boolean {
  const cleaned = raw.replace(/[\s\-().]/g, '');
  return (
    /^[6-9]\d{9}$/.test(cleaned) ||
    /^0[6-9]\d{9}$/.test(cleaned) ||
    /^91[6-9]\d{9}$/.test(cleaned) ||
    /^\+[1-9]\d{7,14}$/.test(cleaned)
  );
}

function PasswordRequirements({ password }: { password: string }) {
  const checks = [
    { label: 'At least 8 characters', ok: password.length >= 8 },
    { label: 'Uppercase letter (A-Z)', ok: /[A-Z]/.test(password) },
    { label: 'Lowercase letter (a-z)', ok: /[a-z]/.test(password) },
    { label: 'Number (0-9)', ok: /[0-9]/.test(password) },
    {
      label: 'Special character (!@#$%...)',
      ok: /[!@#$%^&*(),.?":{}|<>_\-+=[\]\\/~`;]/.test(password),
    },
  ];
  const strength = password ? getPasswordStrength(password) : null;

  return (
    <div className="space-y-2">
      {strength && (
        <div>
          <div className="h-1.5 bg-slate-200 rounded-full overflow-hidden">
            <div
              className={`h-full transition-all ${strength.barClass}`}
              style={{ width: strength.width }}
            />
          </div>
          <div className={`text-xs font-medium mt-1 ${strength.textClass}`}>
            Strength: {strength.label}
          </div>
        </div>
      )}
      <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-xs">
        {checks.map((c) => (
          <div
            key={c.label}
            className={`flex items-center gap-1.5 ${
              c.ok ? 'text-emerald-700 font-medium' : 'text-slate-500'
            }`}
          >
            <Check className={`w-3.5 h-3.5 shrink-0 ${c.ok ? 'opacity-100' : 'opacity-30'}`} />
            <span>{c.label}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

interface FirstLoginModalProps {
  open: boolean;
  username: string;
  onSubmit: (newPassword: string) => Promise<{ ok: boolean; error?: string }>;
  onLogout: () => void;
}

export function FirstLoginModal({
  open,
  username,
  onSubmit,
  onLogout,
}: FirstLoginModalProps) {
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showNew, setShowNew] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const errors = validatePassword(newPassword);
    if (errors.length > 0) {
      setError('Password must include: ' + errors.join(', ') + '.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('New password and confirmation do not match.');
      return;
    }
    if (newPassword === 'Admin@123') {
      setError('Cannot reuse the default initial password (Admin@123).');
      return;
    }

    setSaving(true);
    try {
      const res = await onSubmit(newPassword);
      if (!res.ok) {
        setError(res.error || 'Failed to update password.');
      } else {
        setNewPassword('');
        setConfirmPassword('');
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white rounded-xl border border-slate-200 shadow-2xl max-w-md w-full p-6">
        <div className="text-center mb-5">
          <div className="w-12 h-12 bg-amber-100 text-amber-700 rounded-full flex items-center justify-center mx-auto mb-3">
            <AlertTriangle className="w-6 h-6" />
          </div>
          <h3 className="font-display text-lg font-bold text-slate-900">
            Initial Password Update Required
          </h3>
          <p className="text-sm text-slate-600 mt-1">
            Signed in as <span className="font-mono font-semibold">{username}</span>. Set a new password before continuing.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="text-xs font-medium text-slate-700 mb-1 block">
              New Password
            </label>
            <div className="relative">
              <input
                type={showNew ? 'text' : 'password'}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                required
                placeholder="Create a strong password"
                className="w-full px-3 py-2 pr-10 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
              />
              <button
                type="button"
                onClick={() => setShowNew((s) => !s)}
                aria-label={showNew ? 'Hide password' : 'Show password'}
                className="absolute right-2.5 top-2 p-0.5 text-slate-400 hover:text-slate-600"
              >
                {showNew ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          <PasswordRequirements password={newPassword} />

          <div>
            <label className="text-xs font-medium text-slate-700 mb-1 block">
              Confirm New Password
            </label>
            <input
              type="password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              required
              placeholder="Re-enter new password"
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
            />
          </div>

          {error && (
            <div className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-800 text-xs p-3 rounded-lg">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              onClick={onLogout}
              className="px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap"
            >
              Sign Out
            </button>
            <button
              type="submit"
              disabled={saving}
              className="flex-1 bg-amber-600 hover:bg-amber-700 disabled:opacity-60 text-white py-2 px-4 rounded-lg text-sm font-semibold flex items-center justify-center gap-2 whitespace-nowrap"
            >
              <KeyRound className="w-4 h-4" />
              <span>{saving ? 'Updating...' : 'Update Password & Continue'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

interface ChangePasswordModalProps {
  open: boolean;
  onClose: () => void;
  onSubmit: (
    currentPassword: string,
    newPassword: string
  ) => Promise<{ ok: boolean; error?: string }>;
}

export function ChangePasswordModal({
  open,
  onClose,
  onSubmit,
}: ChangePasswordModalProps) {
  const [currentPwd, setCurrentPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const errors = validatePassword(newPwd);
    if (errors.length > 0) {
      setError('Password must include: ' + errors.join(', ') + '.');
      return;
    }
    if (newPwd !== confirmPwd) {
      setError('New password and confirmation do not match.');
      return;
    }

    setSaving(true);
    try {
      const res = await onSubmit(currentPwd, newPwd);
      if (!res.ok) {
        setError(res.error || 'Could not update password.');
      } else {
        setCurrentPwd('');
        setNewPwd('');
        setConfirmPwd('');
        onClose();
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white rounded-xl border border-slate-200 shadow-xl max-w-md w-full p-6">
        <div className="flex items-center justify-between mb-4">
          <h3 className="font-display text-lg font-bold text-slate-900 flex items-center gap-2">
            <KeyRound className="w-5 h-5 text-blue-700" />
            <span>Change Password</span>
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="text-slate-400 hover:text-slate-600 p-1"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          <div>
            <label className="text-xs font-medium text-slate-700 mb-1 block">
              Current Password
            </label>
            <input
              type="password"
              value={currentPwd}
              onChange={(e) => setCurrentPwd(e.target.value)}
              required
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
            />
          </div>
          <div>
            <label className="text-xs font-medium text-slate-700 mb-1 block">
              New Password
            </label>
            <input
              type="password"
              value={newPwd}
              onChange={(e) => setNewPwd(e.target.value)}
              required
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
            />
          </div>
          <PasswordRequirements password={newPwd} />
          <div>
            <label className="text-xs font-medium text-slate-700 mb-1 block">
              Confirm New Password
            </label>
            <input
              type="password"
              value={confirmPwd}
              onChange={(e) => setConfirmPwd(e.target.value)}
              required
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
            />
          </div>

          {error && (
            <div className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-800 text-xs p-3 rounded-lg">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 text-sm font-semibold text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-60 rounded-lg"
            >
              {saving ? 'Saving...' : 'Update Password'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

interface ForgotPasswordModalProps {
  open: boolean;
  supabaseEnabled?: boolean;
  onClose: () => void;
  onVerifyMobile?: (
    identifier: string,
    mobile: string
  ) => Promise<{
    ok: boolean;
    resetToken?: string;
    username?: string;
    message?: string;
    error?: string;
  }>;
  onDirectMobileReset?: (payload: {
    identifier: string;
    mobile: string;
    resetToken: string;
    newPassword: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  onSubmit: (
    username: string,
    adminSecretKey: string,
    newPassword: string
  ) => Promise<{ ok: boolean; error?: string }>;
}

export function ForgotPasswordModal({
  open,
  supabaseEnabled = false,
  onClose,
  onVerifyMobile,
  onDirectMobileReset,
  onSubmit,
}: ForgotPasswordModalProps) {
  const [identifier, setIdentifier] = useState('');
  const [mobile, setMobile] = useState('');
  const [resetToken, setResetToken] = useState('');
  const [verifiedMsg, setVerifiedMsg] = useState<string | null>(null);
  const [step, setStep] = useState<'verify_mobile' | 'reset_password'>('verify_mobile');

  const [username, setUsername] = useState('');
  const [adminKey, setAdminKey] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  if (!open) return null;

  const resetForm = () => {
    setIdentifier('');
    setMobile('');
    setResetToken('');
    setVerifiedMsg(null);
    setStep('verify_mobile');
    setUsername('');
    setAdminKey('');
    setNewPwd('');
    setConfirmPwd('');
    setError(null);
  };

  const handleClose = () => {
    resetForm();
    onClose();
  };

  const handleVerifyMobile = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const trimmedId = identifier.trim();
    const trimmedMobile = mobile.trim();
    if (!isValidMobileInput(trimmedMobile)) {
      setError('Enter the valid mobile number registered during signup (e.g. 9876543210).');
      return;
    }
    if (!onVerifyMobile) return;

    setSaving(true);
    try {
      const res = await onVerifyMobile(trimmedId, trimmedMobile);
      if (!res.ok || !res.resetToken) {
        setError(res.error || 'No active account matches this registered mobile number.');
      } else {
        setResetToken(res.resetToken);
        setVerifiedMsg(
          res.message ||
            (res.username
              ? `Registered mobile matched for account "${res.username}". Enter your new password below.`
              : 'Registered mobile matched! Enter your new password below.')
        );
        setStep('reset_password');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDirectPasswordReset = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const errors = validatePassword(newPwd);
    if (errors.length > 0) {
      setError('Password must include: ' + errors.join(', ') + '.');
      return;
    }
    if (newPwd !== confirmPwd) {
      setError('New password and confirm password do not match.');
      return;
    }
    if (!resetToken) {
      setError('Mobile verification session expired. Please verify your mobile number again.');
      setStep('verify_mobile');
      return;
    }
    if (!onDirectMobileReset) return;

    setSaving(true);
    try {
      const res = await onDirectMobileReset({
        identifier: identifier.trim(),
        mobile: mobile.trim(),
        resetToken,
        newPassword: newPwd,
      });
      if (!res.ok) {
        setError(res.error || 'Password reset failed.');
      } else {
        handleClose();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSubmitLocal = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const errors = validatePassword(newPwd);
    if (errors.length > 0) {
      setError('Password must include: ' + errors.join(', ') + '.');
      return;
    }

    setSaving(true);
    try {
      const res = await onSubmit(username.trim(), adminKey, newPwd);
      if (!res.ok) {
        setError(res.error || 'Password reset failed.');
      } else {
        handleClose();
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white rounded-xl border border-slate-200 shadow-xl max-w-md w-full p-6 max-h-[92vh] overflow-y-auto">
        <div className="flex items-center justify-between mb-4">
          <h3 className="font-display text-lg font-bold text-slate-900 flex items-center gap-2">
            {supabaseEnabled ? (
              <Smartphone className="w-5 h-5 text-blue-700" />
            ) : (
              <Unlock className="w-5 h-5 text-blue-700" />
            )}
            <span>
              {supabaseEnabled ? 'Reset Password via Registered Mobile' : 'Reset Account Password'}
            </span>
          </h3>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close modal"
            className="text-slate-400 hover:text-slate-600 p-1"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {supabaseEnabled ? (
          step === 'verify_mobile' ? (
            <form onSubmit={handleVerifyMobile} className="space-y-3">
              <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 text-xs text-blue-900">
                Enter the exact Mobile Number you gave during registration. No OTP is required — once your mobile number matches the database, you can set a new password right away.
              </div>

              <div>
                <label className="text-xs font-medium text-slate-700 mb-1 block">
                  Registered Mobile Number <span className="text-red-600">*</span>
                </label>
                <input
                  type="tel"
                  value={mobile}
                  onChange={(e) => setMobile(e.target.value)}
                  required
                  placeholder="e.g. 9876543210 or +919876543210"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none font-mono"
                />
                <p className="text-[11px] text-slate-500 mt-1">
                  Only the mobile number provided during new registration can reset your password.
                </p>
              </div>

              <div>
                <label className="text-xs font-medium text-slate-700 mb-1 block">
                  Username or Email <span className="text-slate-400">(Optional)</span>
                </label>
                <input
                  type="text"
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  placeholder="Optional — leave blank to match by mobile"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
                />
              </div>

              {error && (
                <div className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-800 text-xs p-3 rounded-lg">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={saving}
                className="w-full bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white py-2.5 px-4 rounded-lg text-sm font-semibold"
              >
                {saving ? 'Checking Database...' : 'Verify Registered Mobile'}
              </button>
            </form>
          ) : (
            <form onSubmit={handleDirectPasswordReset} className="space-y-3">
              {verifiedMsg && (
                <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-3 text-xs text-emerald-900 flex items-start gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-700" />
                  <span>{verifiedMsg}</span>
                </div>
              )}

              <div>
                <label className="text-xs font-medium text-slate-700 mb-1 block">
                  New Password
                </label>
                <input
                  type="password"
                  value={newPwd}
                  onChange={(e) => setNewPwd(e.target.value)}
                  required
                  placeholder="Create a strong password"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
                />
              </div>

              <PasswordRequirements password={newPwd} />

              <div>
                <label className="text-xs font-medium text-slate-700 mb-1 block">
                  Confirm New Password
                </label>
                <input
                  type="password"
                  value={confirmPwd}
                  onChange={(e) => setConfirmPwd(e.target.value)}
                  required
                  placeholder="Re-enter new password"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
                />
              </div>

              {error && (
                <div className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-800 text-xs p-3 rounded-lg">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={saving}
                className="w-full bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white py-2.5 px-4 rounded-lg text-sm font-semibold"
              >
                {saving ? 'Resetting Password...' : 'Reset Password'}
              </button>

              <button
                type="button"
                onClick={() => {
                  setResetToken('');
                  setVerifiedMsg(null);
                  setStep('verify_mobile');
                  setError(null);
                }}
                className="w-full text-xs font-medium text-blue-700 hover:underline py-1"
              >
                Use a different mobile number
              </button>
            </form>
          )
        ) : (
          <form onSubmit={handleSubmitLocal} className="space-y-3">
            <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 text-xs text-blue-900">
              Local password resets require the Admin Secret Key configured in Admin Settings.
            </div>

            <div>
              <label className="text-xs font-medium text-slate-700 mb-1 block">
                Username
              </label>
              <input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                required
                placeholder="e.g. admin"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
              />
            </div>

            <div>
              <label className="text-xs font-medium text-slate-700 mb-1 block">
                Admin Secret Key
              </label>
              <input
                type="password"
                value={adminKey}
                onChange={(e) => setAdminKey(e.target.value)}
                required
                placeholder="Enter admin secret key"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
              />
            </div>

            <div>
              <label className="text-xs font-medium text-slate-700 mb-1 block">
                New Password
              </label>
              <input
                type="password"
                value={newPwd}
                onChange={(e) => setNewPwd(e.target.value)}
                required
                placeholder="At least 8 characters"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
              />
            </div>

            <PasswordRequirements password={newPwd} />

            {error && (
              <div className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-800 text-xs p-3 rounded-lg">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={saving}
              className="w-full bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white py-2.5 px-4 rounded-lg text-sm font-semibold"
            >
              {saving ? 'Resetting...' : 'Reset Password'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

interface RecoveryPasswordModalProps {
  open: boolean;
  onClose: () => void;
  onSubmit: (newPassword: string) => Promise<{ ok: boolean; error?: string }>;
}

export function RecoveryPasswordModal({
  open,
  onClose,
  onSubmit,
}: RecoveryPasswordModalProps) {
  const [newPwd, setNewPwd] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const errors = validatePassword(newPwd);
    if (errors.length > 0) {
      setError('Password must include: ' + errors.join(', ') + '.');
      return;
    }
    if (newPwd !== confirmPwd) {
      setError('New password and confirm password do not match.');
      return;
    }
    setSaving(true);
    try {
      const res = await onSubmit(newPwd);
      if (!res.ok) {
        setError(res.error || 'Could not update password.');
      } else {
        setNewPwd('');
        setConfirmPwd('');
        onClose();
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white rounded-xl border border-slate-200 shadow-xl max-w-md w-full p-6">
        <div className="flex items-center justify-between mb-4">
          <h3 className="font-display text-lg font-bold text-slate-900 flex items-center gap-2">
            <KeyRound className="w-5 h-5 text-blue-700" />
            <span>Set New Account Password</span>
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="text-slate-400 hover:text-slate-600 p-1"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        <form onSubmit={handleSubmit} className="space-y-3">
          <div>
            <label className="text-xs font-medium text-slate-700 mb-1 block">New Password</label>
            <input
              type="password"
              value={newPwd}
              onChange={(e) => setNewPwd(e.target.value)}
              required
              placeholder="Create a strong password"
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
            />
          </div>
          <PasswordRequirements password={newPwd} />
          <div>
            <label className="text-xs font-medium text-slate-700 mb-1 block">
              Confirm New Password
            </label>
            <input
              type="password"
              value={confirmPwd}
              onChange={(e) => setConfirmPwd(e.target.value)}
              required
              placeholder="Re-enter new password"
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
            />
          </div>
          {error && (
            <div className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-800 text-xs p-3 rounded-lg">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}
          <button
            type="submit"
            disabled={saving}
            className="w-full bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white py-2.5 px-4 rounded-lg text-sm font-semibold"
          >
            {saving ? 'Updating...' : 'Save New Password'}
          </button>
        </form>
      </div>
    </div>
  );
}

interface SessionWarningModalProps {
  open: boolean;
  countdownSeconds: number;
  onExtend: () => void;
  onLogout: () => void;
}

export function SessionWarningModal({
  open,
  countdownSeconds,
  onExtend,
  onLogout,
}: SessionWarningModalProps) {
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white rounded-xl border border-slate-200 shadow-2xl max-w-sm w-full p-6 text-center">
        <div className="w-12 h-12 bg-amber-100 text-amber-700 rounded-full flex items-center justify-center mx-auto mb-3">
          <Clock className="w-6 h-6" />
        </div>
        <h3 className="font-display text-lg font-bold text-slate-900">
          Session Expiring Soon
        </h3>
        <p className="text-sm text-slate-600 mt-2">
          Your session will expire due to inactivity in{' '}
          <span className="font-mono font-bold text-amber-700 tabular-nums">
            {countdownSeconds}
          </span>{' '}
          seconds.
        </p>
        <div className="flex gap-2 mt-5">
          <button
            type="button"
            onClick={onExtend}
            className="flex-1 bg-blue-700 hover:bg-blue-800 text-white py-2 px-3 rounded-lg text-sm font-semibold"
          >
            Stay Logged In
          </button>
          <button
            type="button"
            onClick={onLogout}
            className="flex-1 bg-slate-100 hover:bg-slate-200 text-slate-700 py-2 px-3 rounded-lg text-sm font-medium"
          >
            Sign Out
          </button>
        </div>
      </div>
    </div>
  );
}

interface RegisterUserModalProps {
  open: boolean;
  requireApproval: boolean;
  onClose: () => void;
  onSubmit: (payload: {
    fullName: string;
    username: string;
    email: string;
    mobile: string;
    password: string;
  }) => Promise<{ ok: boolean; error?: string }>;
}

export function RegisterUserModal({
  open,
  requireApproval,
  onClose,
  onSubmit,
}: RegisterUserModalProps) {
  const [fullName, setFullName] = useState('');
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [mobile, setMobile] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPwd, setShowPwd] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmedName = fullName.trim();
    const trimmedUser = username.trim();
    const trimmedEmail = email.trim();
    const trimmedMobile = mobile.trim();

    if (trimmedName.length < 2) {
      setError('Please enter your full name.');
      return;
    }
    if (!/^[a-zA-Z0-9._-]{3,30}$/.test(trimmedUser)) {
      setError('Username must be 3–30 characters (letters, numbers, dot, underscore, hyphen).');
      return;
    }
    if (!isValidMobileInput(trimmedMobile)) {
      setError('Enter a valid 10-digit Indian mobile number (e.g. 9876543210 or +919876543210).');
      return;
    }
    const pwdErrors = validatePassword(password);
    if (pwdErrors.length > 0) {
      setError('Password must include: ' + pwdErrors.join(', ') + '.');
      return;
    }
    if (password !== confirmPassword) {
      setError('Password and confirm password do not match.');
      return;
    }

    setSaving(true);
    try {
      const res = await onSubmit({
        fullName: trimmedName,
        username: trimmedUser,
        email: trimmedEmail,
        mobile: trimmedMobile,
        password,
      });
      if (!res.ok) {
        setError(res.error || 'Registration failed.');
      } else {
        setFullName('');
        setUsername('');
        setEmail('');
        setMobile('');
        setPassword('');
        setConfirmPassword('');
        onClose();
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white rounded-xl border border-slate-200 shadow-xl max-w-md w-full p-6 max-h-[92vh] overflow-y-auto">
        <div className="flex items-center justify-between mb-4">
          <h3 className="font-display text-lg font-bold text-slate-900 flex items-center gap-2">
            <UserPlus className="w-5 h-5 text-blue-700" />
            <span>Register New User</span>
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="text-slate-400 hover:text-slate-600 p-1"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 text-xs text-amber-900">
            All new user registrations enter <strong>Pending Approval</strong> status. You will be able to sign in once an Administrator approves your request.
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
              placeholder="e.g. ASI/Min Rajesh Kumar"
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-medium text-slate-700 mb-1 block">
                Username
              </label>
              <input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                required
                placeholder="e.g. rajesh.cisf"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none font-mono"
              />
            </div>
            <div>
              <label className="text-xs font-medium text-slate-700 mb-1 block">
                Email Address
              </label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                placeholder="name@example.com"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
              />
            </div>
          </div>

          <div>
            <label className="text-xs font-medium text-slate-700 mb-1 block">
              Mobile Number <span className="text-red-600">*</span>
            </label>
            <input
              type="tel"
              value={mobile}
              onChange={(e) => setMobile(e.target.value)}
              required
              placeholder="e.g. 9876543210 or +919876543210"
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none font-mono"
            />
            <p className="text-[11px] text-slate-500 mt-1">
              Mandatory — used to receive an OTP if you ever forget your password.
            </p>
          </div>

          <div>
            <label className="text-xs font-medium text-slate-700 mb-1 block">
              Password
            </label>
            <div className="relative">
              <input
                type={showPwd ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                placeholder="Create a strong password"
                className="w-full px-3 py-2 pr-10 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
              />
              <button
                type="button"
                onClick={() => setShowPwd((s) => !s)}
                aria-label={showPwd ? 'Hide password' : 'Show password'}
                className="absolute right-2.5 top-2 p-0.5 text-slate-400 hover:text-slate-600"
              >
                {showPwd ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          <PasswordRequirements password={password} />

          <div>
            <label className="text-xs font-medium text-slate-700 mb-1 block">
              Confirm Password
            </label>
            <input
              type="password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              required
              placeholder="Re-enter password"
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
            />
          </div>

          {error && (
            <div className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-800 text-xs p-3 rounded-lg">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="flex-1 bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white py-2 px-4 rounded-lg text-sm font-semibold flex items-center justify-center gap-2"
            >
              <UserPlus className="w-4 h-4" />
              <span>{saving ? 'Registering...' : 'Create Account'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

interface InitialAdminSetupModalProps {
  open: boolean;
  onClose: () => void;
  onSubmit: (payload: {
    fullName: string;
    username: string;
    email: string;
    mobile: string;
    password: string;
  }) => Promise<{ ok: boolean; error?: string }>;
}

export function InitialAdminSetupModal({
  open,
  onClose,
  onSubmit,
}: InitialAdminSetupModalProps) {
  const [fullName, setFullName] = useState('');
  const [username, setUsername] = useState('admin');
  const [email, setEmail] = useState('');
  const [mobile, setMobile] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPwd, setShowPwd] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmedName = fullName.trim();
    const trimmedUser = username.trim();
    const trimmedEmail = email.trim();
    const trimmedMobile = mobile.trim();

    if (trimmedName.length < 2) {
      setError('Please enter Administrator full name.');
      return;
    }
    if (!/^[a-zA-Z0-9._-]{3,32}$/.test(trimmedUser)) {
      setError('Admin ID / Username must be 3–32 characters (letters, numbers, ., _, -).');
      return;
    }
    if (!isValidMobileInput(trimmedMobile)) {
      setError('Enter a valid 10-digit mobile number (e.g. 9876543210).');
      return;
    }
    const pwdErrors = validatePassword(password);
    if (pwdErrors.length > 0) {
      setError('Password must include: ' + pwdErrors.join(', ') + '.');
      return;
    }
    if (password !== confirmPassword) {
      setError('Password and confirm password do not match.');
      return;
    }

    setSaving(true);
    try {
      const res = await onSubmit({
        fullName: trimmedName,
        username: trimmedUser,
        email: trimmedEmail,
        mobile: trimmedMobile,
        password,
      });
      if (!res.ok) {
        setError(res.error || 'Initial Administrator setup failed.');
      } else {
        setFullName('');
        setUsername('admin');
        setEmail('');
        setMobile('');
        setPassword('');
        setConfirmPassword('');
        onClose();
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white rounded-xl border border-slate-200 shadow-xl max-w-md w-full p-6 max-h-[92vh] overflow-y-auto">
        <div className="flex items-center justify-between mb-4">
          <h3 className="font-display text-lg font-bold text-slate-900 flex items-center gap-2">
            <KeyRound className="w-5 h-5 text-amber-600" />
            <span>One-Time Administrator Setup</span>
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="text-slate-400 hover:text-slate-600 p-1"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 text-xs text-amber-900">
            Create the single primary Administrator account in Supabase Auth. Once created, this one-time setup closes permanently.
          </div>

          <div>
            <label className="text-xs font-medium text-slate-700 mb-1 block">
              Administrator Full Name
            </label>
            <input
              type="text"
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              required
              placeholder="e.g. System Administrator"
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-medium text-slate-700 mb-1 block">
                Admin ID / Username
              </label>
              <input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                required
                placeholder="admin"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none font-mono"
              />
            </div>
            <div>
              <label className="text-xs font-medium text-slate-700 mb-1 block">
                Admin Email
              </label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                placeholder="admin@example.com"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
              />
            </div>
          </div>

          <div>
            <label className="text-xs font-medium text-slate-700 mb-1 block">
              Registered Mobile Number <span className="text-red-600">*</span>
            </label>
            <input
              type="tel"
              value={mobile}
              onChange={(e) => setMobile(e.target.value)}
              required
              placeholder="e.g. 9876543210"
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none font-mono"
            />
          </div>

          <div>
            <label className="text-xs font-medium text-slate-700 mb-1 block">
              Administrator Password
            </label>
            <div className="relative">
              <input
                type={showPwd ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                placeholder="Create a strong password"
                className="w-full px-3 py-2 pr-10 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
              />
              <button
                type="button"
                onClick={() => setShowPwd((s) => !s)}
                aria-label={showPwd ? 'Hide password' : 'Show password'}
                className="absolute right-2.5 top-2 p-0.5 text-slate-400 hover:text-slate-600"
              >
                {showPwd ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          <PasswordRequirements password={password} />

          <div>
            <label className="text-xs font-medium text-slate-700 mb-1 block">
              Confirm Password
            </label>
            <input
              type="password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              required
              placeholder="Re-enter password"
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
            />
          </div>

          {error && (
            <div className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-800 text-xs p-3 rounded-lg">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="flex-1 bg-amber-600 hover:bg-amber-700 disabled:opacity-60 text-white py-2 px-4 rounded-lg text-sm font-semibold"
            >
              {saving ? 'Creating Admin...' : 'Create Initial Admin'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/* ============ REGISTRATION CHOICE MODAL (USER VS WRITER) ============ */
interface RegistrationChoiceModalProps {
  open: boolean;
  onClose: () => void;
  onSelectUser: () => void;
  onSelectWriter: () => void;
}

export function RegistrationChoiceModal({
  open,
  onClose,
  onSelectUser,
  onSelectWriter,
}: RegistrationChoiceModalProps) {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/65 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="reg-choice-heading"
        onClick={(e) => e.stopPropagation()}
        className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-lg w-full overflow-hidden"
      >
        <div className="px-6 py-4 bg-gradient-to-r from-[#0A6C86] via-[#1086A3] to-[#129CBE] text-white flex items-center justify-between gap-3 border-b-4 border-[#FACC15]">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-white/15 flex items-center justify-center shrink-0">
              <UserPlus className="w-5 h-5" />
            </div>
            <div>
              <h3 id="reg-choice-heading" className="font-display text-lg font-bold leading-tight">
                Select Registration Type
              </h3>
              <p className="text-xs text-cyan-50">
                Choose the account category you are registering for
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close registration options"
            className="p-1.5 rounded-lg text-white/85 hover:text-white hover:bg-white/15 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 space-y-3.5">
          <button
            type="button"
            onClick={onSelectUser}
            className="w-full text-left p-4 rounded-xl border-2 border-slate-200 hover:border-[#169B42] hover:bg-emerald-50/50 transition-all group flex items-start justify-between gap-4"
          >
            <div className="flex items-start gap-3.5 min-w-0">
              <div className="w-11 h-11 rounded-xl bg-gradient-to-br from-[#22B14C] to-[#169B42] text-white flex items-center justify-center shrink-0 shadow-xs">
                <UserPlus className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <div className="font-display font-bold text-base text-slate-900 group-hover:text-[#117A34]">
                  1. Register as a User
                </div>
                <p className="text-xs text-slate-600 mt-1 leading-relaxed">
                  For Unit Medical Audit Staff &amp; Claim Register Staff. Requires Administrator approval.
                </p>
              </div>
            </div>
            <ArrowRight className="w-5 h-5 text-slate-400 group-hover:text-[#169B42] shrink-0 mt-1 transition-transform group-hover:translate-x-0.5" />
          </button>

          <button
            type="button"
            onClick={onSelectWriter}
            className="w-full text-left p-4 rounded-xl border-2 border-slate-200 hover:border-[#D96802] hover:bg-amber-50/60 transition-all group flex items-start justify-between gap-4"
          >
            <div className="flex items-start gap-3.5 min-w-0">
              <div className="w-11 h-11 rounded-xl bg-gradient-to-br from-[#FB920B] to-[#D96802] text-white flex items-center justify-center shrink-0 shadow-xs">
                <SquarePen className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <div className="font-display font-bold text-base text-slate-900 group-hover:text-[#B45309]">
                  2. Register as a Writer
                </div>
                <p className="text-xs text-slate-600 mt-1 leading-relaxed">
                  For Company Writers receiving personnel medical bills and forwarding claims to Unit Administration. Requires Unit Admin / Staff approval.
                </p>
              </div>
            </div>
            <ArrowRight className="w-5 h-5 text-slate-400 group-hover:text-[#D96802] shrink-0 mt-1 transition-transform group-hover:translate-x-0.5" />
          </button>

          <div className="pt-2 flex justify-end">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-900 bg-slate-100 hover:bg-slate-200 rounded-lg"
            >
              Cancel
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ============ WRITER REGISTRATION MODAL ============ */
export interface RegisterWriterPayload {
  cisfNo: string;
  rank: string;
  fullName: string;
  coy: CoyName;
  mobile: string;
  email: string;
  username: string;
  password: string;
  contactConsent: boolean;
}

interface RegisterWriterModalProps {
  open: boolean;
  onClose: () => void;
  onSubmit: (payload: RegisterWriterPayload) => Promise<{ ok: boolean; error?: string }>;
}

export function RegisterWriterModal({ open, onClose, onSubmit }: RegisterWriterModalProps) {
  const [cisfNo, setCisfNo] = useState('');
  const [rank, setRank] = useState('');
  const [fullName, setFullName] = useState('');
  const [coy, setCoy] = useState<CoyName | ''>('');
  const [mobile, setMobile] = useState('');
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [contactConsent, setContactConsent] = useState(false);
  const [showPwd, setShowPwd] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submittedNotice, setSubmittedNotice] = useState<string | null>(null);

  if (!open) return null;

  const resetForm = () => {
    setCisfNo('');
    setRank('');
    setFullName('');
    setCoy('');
    setMobile('');
    setEmail('');
    setUsername('');
    setPassword('');
    setConfirmPassword('');
    setContactConsent(false);
    setShowPwd(false);
    setError(null);
    setSubmittedNotice(null);
  };

  const handleClose = () => {
    resetForm();
    onClose();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmedCisf = cisfNo.trim();
    const trimmedRank = rank.trim();
    const trimmedName = fullName.trim();
    const trimmedMobile = mobile.trim();
    const trimmedEmail = email.trim();
    const trimmedUser = username.trim();

    if (!/^\d{9}$/.test(trimmedCisf)) {
      setError('CISF Number must be exactly 9 digits.');
      return;
    }
    if (!trimmedRank || trimmedRank.length < 2) {
      setError('Please enter your Rank.');
      return;
    }
    if (!trimmedName || trimmedName.length < 2) {
      setError('Please enter your Full Name.');
      return;
    }
    if (!coy || !WRITER_COY_OPTIONS.includes(coy)) {
      setError('Please select your Coy from the dropdown.');
      return;
    }
    if (!isValidMobileInput(trimmedMobile)) {
      setError('Enter a valid 10-digit Indian mobile number (e.g., 9876543210 or +919876543210).');
      return;
    }
    if (!trimmedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      setError('Please enter a valid Email ID.');
      return;
    }
    if (!/^[a-zA-Z0-9._-]{3,30}$/.test(trimmedUser)) {
      setError('Username must be 3-30 characters (letters, numbers, dot, underscore, or hyphen).');
      return;
    }
    const pwdErrors = validatePassword(password);
    if (pwdErrors.length > 0) {
      setError('Password must contain: ' + pwdErrors.join(', '));
      return;
    }
    if (password !== confirmPassword) {
      setError('Password and Confirm Password do not match.');
      return;
    }
    if (!contactConsent) {
      setError('Please confirm consent to display your Name, Coy, and Mobile Number on the Home Page after approval.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await onSubmit({
        cisfNo: trimmedCisf,
        rank: trimmedRank,
        fullName: trimmedName,
        coy,
        mobile: trimmedMobile,
        email: trimmedEmail,
        username: trimmedUser,
        password,
        contactConsent: true,
      });
      if (!res.ok) {
        setError(res.error || 'Writer registration failed. Please review your details.');
      } else {
        setSubmittedNotice(
          `Your Writer registration for ${trimmedName} (${coy}) has been submitted and is Pending Approval by Unit Administration.`
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/65 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto"
      onClick={handleClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="writer-reg-heading"
        onClick={(e) => e.stopPropagation()}
        className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-xl w-full overflow-hidden my-8"
      >
        <div className="px-6 py-4 bg-gradient-to-r from-[#FB920B] to-[#D96802] text-white flex items-center justify-between gap-3 border-b-4 border-[#FACC15]">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-white/15 flex items-center justify-center shrink-0">
              <SquarePen className="w-5 h-5" />
            </div>
            <div>
              <h3 id="writer-reg-heading" className="font-display text-lg font-extrabold leading-tight">
                Writer Registration
              </h3>
              <p className="text-xs text-amber-50">
                Company Writer Account (Subject to Unit Administration Approval)
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close Writer registration"
            className="p-1.5 rounded-lg text-white/85 hover:text-white hover:bg-white/15 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 max-h-[82vh] overflow-y-auto">
          {submittedNotice ? (
            <div className="space-y-4">
              <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 flex items-start gap-3">
                <Clock className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
                <div>
                  <div className="text-sm font-bold text-amber-900">
                    Writer Registration Submitted (Pending Approval)
                  </div>
                  <p className="text-xs text-amber-900 mt-1 leading-relaxed">{submittedNotice}</p>
                  <p className="text-xs text-amber-800 mt-2">
                    You will be able to sign in via <strong>Writer Login</strong> once your request is approved.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={handleClose}
                className="w-full bg-[#0B2347] hover:bg-[#102E5C] text-white py-2.5 rounded-lg text-sm font-semibold"
              >
                Return to Portal Home
              </button>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-3.5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-semibold text-slate-700 mb-1 block">
                    CISF Number (9 Digits) <span className="text-red-600">*</span>
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={9}
                    value={cisfNo}
                    onChange={(e) => setCisfNo(e.target.value.replace(/\D/g, '').slice(0, 9))}
                    required
                    placeholder="e.g., 094512345"
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:ring-2 focus:ring-amber-600 outline-none"
                  />
                </div>
                <div>
                  <label className="text-xs font-semibold text-slate-700 mb-1 block">
                    Rank <span className="text-red-600">*</span>
                  </label>
                  <input
                    type="text"
                    value={rank}
                    onChange={(e) => setRank(e.target.value)}
                    required
                    placeholder="e.g., HC/GD, ASI/Min, Const/GD"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-amber-600 outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-semibold text-slate-700 mb-1 block">
                    Full Name <span className="text-red-600">*</span>
                  </label>
                  <input
                    type="text"
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    required
                    placeholder="e.g., Rajesh Kumar Sharma"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-amber-600 outline-none"
                  />
                </div>
                <div>
                  <label className="text-xs font-semibold text-slate-700 mb-1 block">
                    Coy <span className="text-red-600">*</span>
                  </label>
                  <select
                    value={coy}
                    onChange={(e) => setCoy(e.target.value as CoyName | '')}
                    required
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:ring-2 focus:ring-amber-600 outline-none"
                  >
                    <option value="">-- Select Coy --</option>
                    {WRITER_COY_OPTIONS.map((option) => (
                      <option key={option} value={option}>
                        {option}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-semibold text-slate-700 mb-1 block">
                    Mobile Number <span className="text-red-600">*</span>
                  </label>
                  <input
                    type="tel"
                    value={mobile}
                    onChange={(e) => setMobile(e.target.value)}
                    required
                    placeholder="e.g., 9876543210"
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:ring-2 focus:ring-amber-600 outline-none"
                  />
                </div>
                <div>
                  <label className="text-xs font-semibold text-slate-700 mb-1 block">
                    Email ID <span className="text-red-600">*</span>
                  </label>
                  <input
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                    placeholder="writer@example.com"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-amber-600 outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="text-xs font-semibold text-slate-700 mb-1 block">
                  Username <span className="text-red-600">*</span>
                </label>
                <input
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  required
                  autoComplete="username"
                  placeholder="3-30 characters (letters, digits, . _ -)"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-amber-600 outline-none"
                />
              </div>

              <div>
                <label className="text-xs font-semibold text-slate-700 mb-1 block">
                  Password <span className="text-red-600">*</span>
                </label>
                <div className="relative">
                  <input
                    type={showPwd ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                    autoComplete="new-password"
                    placeholder="Create a strong password"
                    className="w-full px-3 py-2 pr-10 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-amber-600 outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPwd((s) => !s)}
                    aria-label={showPwd ? 'Hide password' : 'Show password'}
                    className="absolute right-2.5 top-2 p-0.5 text-slate-400 hover:text-slate-600"
                  >
                    {showPwd ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <PasswordRequirements password={password} />

              <div>
                <label className="text-xs font-semibold text-slate-700 mb-1 block">
                  Confirm Password <span className="text-red-600">*</span>
                </label>
                <input
                  type="password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  required
                  autoComplete="new-password"
                  placeholder="Re-enter password"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-amber-600 outline-none"
                />
              </div>

              <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 space-y-2">
                <div className="flex items-start gap-2 text-xs text-amber-950 font-medium">
                  <Building2 className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                  <span>
                    After approval, your Name, Coy, and Mobile Number will be displayed on the Portal Home Page for personnel assistance.
                  </span>
                </div>
                <label className="flex items-start gap-2 text-xs text-slate-800 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={contactConsent}
                    onChange={(e) => setContactConsent(e.target.checked)}
                    required
                    className="mt-0.5 rounded border-slate-300 text-amber-600 focus:ring-amber-600"
                  />
                  <span>
                    I understand and consent to display my Name, Coy, and Mobile Number on the Home Page after approval.
                  </span>
                </label>
              </div>

              {error && (
                <div className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-800 text-xs p-3 rounded-lg">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              )}

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={handleClose}
                  className="px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="flex-1 bg-[#D96802] hover:bg-[#B45309] disabled:opacity-60 text-white py-2 px-4 rounded-lg text-sm font-semibold"
                >
                  {submitting ? 'Submitting Writer Registration...' : 'Submit Writer Registration'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
