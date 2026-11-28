import React, { useState } from 'react';
import {
  AlertCircle,
  Eye,
  EyeOff,
  FileSearch,
  Hourglass,
  Lock,
  LogIn,
  Shield,
  Smartphone,
  User as UserIcon,
  UserPlus,
} from 'lucide-react';

interface LoginScreenProps {
  needsInitialAdmin?: boolean;
  onLogin: (
    username: string,
    password: string,
    rememberMe: boolean
  ) => Promise<{ ok: boolean; error?: string; lockedMessage?: string }>;
  onOpenForgot: () => void;
  onOpenRegister: () => void;
  onOpenAdminSetup?: () => void;
  onOpenClaimStatus?: () => void;
}

export function LoginScreen({
  needsInitialAdmin = false,
  onLogin,
  onOpenForgot,
  onOpenRegister,
  onOpenAdminSetup,
  onOpenClaimStatus,
}: LoginScreenProps) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lockoutMsg, setLockoutMsg] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setLockoutMsg(null);

    const trimmedUser = username.trim();
    if (!trimmedUser || !password) {
      setErrorMsg('Please enter both username and password.');
      return;
    }

    setSubmitting(true);
    try {
      const result = await onLogin(trimmedUser, password, rememberMe);
      if (!result.ok) {
        if (result.lockedMessage) {
          setLockoutMsg(result.lockedMessage);
        } else {
          setErrorMsg(result.error || 'Invalid username or password.');
        }
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to complete sign-in. Please try again.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-900 flex items-center justify-center p-4 sm:p-6">
      <div className="bg-white rounded-xl border border-slate-200 shadow-xl max-w-5xl w-full grid md:grid-cols-2 overflow-hidden">
        {/* Left Institutional Panel */}
        <div className="bg-gradient-to-br from-slate-900 via-blue-950 to-teal-900 p-8 sm:p-10 text-white flex flex-col justify-between">
          <div>
            <div className="flex items-center gap-3 mb-8">
              <div className="w-12 h-12 bg-white/10 border border-white/20 rounded-lg flex items-center justify-center shrink-0">
                <Shield className="w-6 h-6 text-amber-400" />
              </div>
              <div>
                <div className="font-display font-bold text-lg text-white">
                  CGHS Rate Verifier
                </div>
              </div>
            </div>

            <h1 className="font-display text-[25px] font-bold mb-3 leading-tight text-balance">
              CISF Medical Claim CGHS Ceiling
            </h1>
            <p className="text-slate-300 mb-8 text-sm leading-relaxed">
              Reimbursement scrutiny, ward entitlement verification, and CGHS rate ceiling audit platform for CISF personnel.
            </p>

            <div className="rounded-lg overflow-hidden border border-white/20 bg-slate-950/80 shadow-lg">
              <div className="px-3 py-1.5 bg-slate-900/90 border-b border-white/10 flex items-center justify-between text-xs text-slate-200">
                <span className="font-semibold text-emerald-300">
                  Post-Login User Action Guide
                </span>
                <span className="text-slate-400">10s Video</span>
              </div>
              <video
                src="/user-workflow-guide.mp4"
                autoPlay
                loop
                muted
                playsInline
                controls
                preload="auto"
                className="w-full aspect-video block bg-slate-950"
              />
            </div>
          </div>

          <div className="mt-10 pt-6 border-t border-white/15 text-xs text-slate-300 flex items-center justify-between gap-4 flex-wrap">
            <span>CISF Unit ASG Nagpur</span>
            <div className="flex flex-col sm:items-end gap-1">
              <span className="text-slate-200 font-medium">
                Developed by{' '}
                <span className="italic font-bold text-red-500">
                  ASI/Min Pawan Kr. Choubey
                </span>
              </span>
              <span className="inline-flex items-center gap-1.5 text-slate-200 font-medium">
                <Smartphone className="w-3.5 h-3.5 text-slate-300 shrink-0" />
                <span>+91 7021257563</span>
              </span>
            </div>
          </div>
        </div>

        {/* Right Sign-In Form */}
        <div className="p-8 sm:p-10 flex flex-col justify-center bg-white">
          <div className="mb-6">
            <div className="flex items-center gap-2 text-blue-700 font-medium text-sm mb-1">
              <Lock className="w-4 h-4" />
              <span>Authorized Access</span>
            </div>
            <h2 className="font-display text-2xl font-bold text-slate-900">Sign In</h2>
            <p className="text-slate-500 text-sm mt-1">
              Enter your credentials to access the audit workspace.
            </p>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label
                htmlFor="loginUsername"
                className="text-sm font-medium text-slate-700 mb-1.5 block"
              >
                Email or Username
              </label>
              <div className="relative">
                <UserIcon className="w-4 h-4 absolute left-3.5 top-3.5 text-slate-400" />
                <input
                  id="loginUsername"
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="Enter registered email or username"
                  required
                  autoComplete="username"
                  className="w-full pl-10 pr-4 py-2.5 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 focus:border-blue-600 outline-none text-slate-900"
                />
              </div>
            </div>

            <div>
              <label
                htmlFor="loginPassword"
                className="text-sm font-medium text-slate-700 mb-1.5 block"
              >
                Password
              </label>
              <div className="relative">
                <Lock className="w-4 h-4 absolute left-3.5 top-3.5 text-slate-400" />
                <input
                  id="loginPassword"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter password"
                  required
                  autoComplete="current-password"
                  className="w-full pl-10 pr-11 py-2.5 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 focus:border-blue-600 outline-none text-slate-900"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  className="absolute right-3 top-2.5 p-1 text-slate-400 hover:text-slate-600"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between pt-1">
              <label className="flex items-center gap-2 text-sm text-slate-600 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={rememberMe}
                  onChange={(e) => setRememberMe(e.target.checked)}
                  className="rounded border-slate-300 text-blue-700 focus:ring-blue-600"
                />
                <span>Remember me</span>
              </label>
              <button
                type="button"
                onClick={onOpenForgot}
                className="text-sm font-medium text-blue-700 hover:underline whitespace-nowrap shrink-0"
              >
                Forgot password?
              </button>
            </div>

            {errorMsg && (
              <div
                role="alert"
                className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-800 text-sm p-3 rounded-lg"
              >
                <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                <span>{errorMsg}</span>
              </div>
            )}

            {lockoutMsg && (
              <div
                role="alert"
                className="flex items-start gap-2 bg-amber-50 border border-amber-200 text-amber-900 text-sm p-3 rounded-lg"
              >
                <Hourglass className="w-4 h-4 mt-0.5 shrink-0" />
                <span>{lockoutMsg}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white py-2.5 px-4 rounded-lg text-sm font-semibold transition-colors flex items-center justify-center gap-2 whitespace-nowrap"
            >
              <LogIn className="w-4 h-4" />
              <span>{submitting ? 'Signing In...' : 'Sign In Securely'}</span>
            </button>

            <button
              type="button"
              onClick={onOpenRegister}
              className="w-full border border-slate-300 hover:bg-slate-50 text-slate-800 py-2.5 px-4 rounded-lg text-sm font-semibold transition-colors flex items-center justify-center gap-2 whitespace-nowrap"
            >
              <UserPlus className="w-4 h-4 text-blue-700" />
              <span>New User? Register Account</span>
            </button>

            {onOpenClaimStatus && (
              <button
                type="button"
                onClick={onOpenClaimStatus}
                className="w-full border border-emerald-300 bg-emerald-50 hover:bg-emerald-100 text-emerald-900 py-2.5 px-4 rounded-lg text-sm font-semibold transition-colors flex items-center justify-center gap-2 whitespace-nowrap"
              >
                <FileSearch className="w-4 h-4 text-emerald-700" />
                <span>Check Your Medical Claim Status</span>
              </button>
            )}

            {needsInitialAdmin && onOpenAdminSetup && (
              <button
                type="button"
                onClick={onOpenAdminSetup}
                className="w-full border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 py-2.5 px-4 rounded-lg text-sm font-semibold transition-colors flex items-center justify-center gap-2 whitespace-nowrap"
              >
                <Shield className="w-4 h-4 text-amber-700" />
                <span>First-Time Admin Setup</span>
              </button>
            )}
          </form>

          {/* Application Info & Developer Credit */}
          <div className="mt-6 bg-slate-50 border border-slate-200 rounded-lg p-4 text-center space-y-1">
            <div className="font-display font-bold text-sm text-slate-900">
              CGHS rate verifier
            </div>
            <div className="text-xs font-medium text-slate-600">
              Developed by ASI/Min Pawan Kr. Choubey
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
