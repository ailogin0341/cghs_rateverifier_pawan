import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Check,
  ClipboardList,
  Code2,
  Eye,
  EyeOff,
  FileSearch,
  Hourglass,
  Lock,
  LogIn,
  MapPin,
  Phone,
  Search,
  Shield,
  SquarePen,
  User as UserIcon,
  UserCog,
  UserPlus,
  UserRound,
  X,
} from 'lucide-react';
import guardApronImg from '../assets/images/cisf_guard_apron_1795940332419.jpg';
import medicalHeroImg from '../assets/images/cisf_medical_healthcare_1795940332405.jpg';
import cisfLogoPng from '../../image/logo-cisf.png';
import {
  PublicWriterContact,
  PublicWriterContactsGroup,
  WRITER_COY_OPTIONS,
} from '../types/cghs';
import { safeParseJsonResponse } from '../utils/safeJson';
import { MedicalClaimAnalytics } from './MedicalClaimAnalytics';

interface LoginScreenProps {
  needsInitialAdmin?: boolean;
  localWritersFallback?: PublicWriterContact[];
  onLogin: (
    username: string,
    password: string,
    rememberMe: boolean,
    loginMode?: 'admin' | 'user' | 'writer'
  ) => Promise<{
    ok: boolean;
    error?: string;
    lockedMessage?: string;
    registrationStatus?: 'pending' | 'rejected';
    rejectionReason?: string;
  }>;
  onOpenForgot: (mode?: 'admin' | 'user' | 'writer') => void;
  onOpenRegister: () => void;
  onOpenAdminSetup?: () => void;
  onOpenClaimStatus?: () => void;
}

type SignInMode = 'admin' | 'user' | 'writer' | null;

function CisfEmblemSvg() {
  return (
    <svg
      viewBox="0 0 180 180"
      className="w-20 h-20 sm:w-24 sm:h-24 md:w-28 md:h-28 drop-shadow-md shrink-0"
      role="img"
      aria-label="CISF Protection and Security Emblem"
    >
      <defs>
        <linearGradient id="cisfGold" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#FDE68A" />
          <stop offset="50%" stopColor="#F59E0B" />
          <stop offset="100%" stopColor="#B45309" />
        </linearGradient>
        <linearGradient id="cisfRed" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor="#991B1B" />
          <stop offset="50%" stopColor="#DC2626" />
          <stop offset="100%" stopColor="#991B1B" />
        </linearGradient>
      </defs>

      {/* Outer circular shield backdrop */}
      <circle cx="90" cy="86" r="76" fill="#0B2249" stroke="url(#cisfGold)" strokeWidth="2.5" />
      <circle cx="90" cy="86" r="69" fill="none" stroke="#FCD34D" strokeOpacity="0.35" strokeWidth="1" />

      {/* Left & Right Golden Laurel Leaves */}
      <g fill="url(#cisfGold)">
        {/* Left arc leaves */}
        <ellipse cx="32" cy="88" rx="6" ry="12" transform="rotate(-20 32 88)" />
        <ellipse cx="35" cy="68" rx="6" ry="11" transform="rotate(-5 35 68)" />
        <ellipse cx="44" cy="50" rx="5.5" ry="10.5" transform="rotate(18 44 50)" />
        <ellipse cx="57" cy="36" rx="5" ry="9.5" transform="rotate(40 57 36)" />
        <ellipse cx="37" cy="107" rx="6" ry="11.5" transform="rotate(-38 37 107)" />
        <ellipse cx="49" cy="123" rx="6" ry="11" transform="rotate(-55 49 123)" />
        <ellipse cx="66" cy="133" rx="5.5" ry="10" transform="rotate(-72 66 133)" />

        {/* Right arc leaves */}
        <ellipse cx="148" cy="88" rx="6" ry="12" transform="rotate(20 148 88)" />
        <ellipse cx="145" cy="68" rx="6" ry="11" transform="rotate(5 145 68)" />
        <ellipse cx="136" cy="50" rx="5.5" ry="10.5" transform="rotate(-18 136 50)" />
        <ellipse cx="123" cy="36" rx="5" ry="9.5" transform="rotate(-40 123 36)" />
        <ellipse cx="143" cy="107" rx="6" ry="11.5" transform="rotate(38 143 107)" />
        <ellipse cx="131" cy="123" rx="6" ry="11" transform="rotate(55 131 123)" />
        <ellipse cx="114" cy="133" rx="5.5" ry="10" transform="rotate(72 114 133)" />
      </g>

      {/* Stylized Ashoka Crest */}
      <g fill="url(#cisfGold)" stroke="#78350F" strokeWidth="0.7">
        <path d="M77 45 C77 35, 83 28, 90 28 C97 28, 103 35, 103 45 L100 57 L80 57 Z" />
        <circle cx="80" cy="41" r="5.5" />
        <circle cx="100" cy="41" r="5.5" />
        <circle cx="90" cy="34" r="6" />
        <rect x="75" y="57" width="30" height="6" rx="1.5" />
      </g>
      <circle cx="90" cy="60" r="2.2" fill="#0B2249" />

      {/* Center Medallion */}
      <circle cx="90" cy="92" r="28" fill="#FFFFFF" stroke="url(#cisfGold)" strokeWidth="3" />
      <circle cx="90" cy="92" r="24" fill="none" stroke="#1E3A8A" strokeWidth="1.5" />
      <text
        x="90"
        y="98"
        textAnchor="middle"
        fill="#0B2249"
        fontSize="18"
        fontWeight="800"
        fontFamily="Plus Jakarta Sans, Segoe UI, sans-serif"
        letterSpacing="1"
      >
        CISF
      </text>

      {/* Bottom Protection & Security Ribbon */}
      <path
        d="M28 136 Q90 124 152 136 L146 156 Q90 144 34 156 Z"
        fill="url(#cisfRed)"
        stroke="url(#cisfGold)"
        strokeWidth="1.5"
      />
      <text
        x="90"
        y="148"
        textAnchor="middle"
        fill="#FFFFFF"
        fontSize="9.5"
        fontWeight="700"
        fontFamily="Public Sans, Segoe UI, sans-serif"
        letterSpacing="0.8"
      >
        PROTECTION &amp; SECURITY
      </text>
    </svg>
  );
}

function IndianTricolourSvg() {
  return (
    <svg
      viewBox="0 0 48 30"
      className="w-11 h-7 rounded-[3px] border border-white/30 shadow-sm shrink-0"
      role="img"
      aria-label="Indian Tricolour"
    >
      <rect x="0" y="0" width="48" height="10" fill="#FF9933" />
      <rect x="0" y="10" width="48" height="10" fill="#FFFFFF" />
      <rect x="0" y="20" width="48" height="10" fill="#138808" />
      <circle cx="24" cy="15" r="3.6" fill="none" stroke="#000080" strokeWidth="0.9" />
      <circle cx="24" cy="15" r="0.8" fill="#000080" />
    </svg>
  );
}

function FeatureChecklistItem({
  text,
  circleClass,
}: {
  text: string;
  circleClass: string;
}) {
  return (
    <li className="flex items-start gap-2.5 text-[13.5px] font-medium text-slate-800 leading-snug">
      <span
        className={`w-4 h-4 rounded-full flex items-center justify-center shrink-0 mt-0.5 text-white ${circleClass}`}
      >
        <Check className="w-2.5 h-2.5 stroke-[3]" />
      </span>
      <span>{text}</span>
    </li>
  );
}

function CoyWriterContactsTicker({
  localWritersFallback,
}: {
  localWritersFallback?: PublicWriterContact[];
}) {
  const [writers, setWriters] = useState<PublicWriterContact[]>([]);
  const [loading, setLoading] = useState(true);
  const [isPaused, setIsPaused] = useState(false);

  useEffect(() => {
    let active = true;

    const buildFallbackWriters = (): PublicWriterContact[] => {
      const list = Array.isArray(localWritersFallback) ? localWritersFallback : [];
      const ordered: PublicWriterContact[] = [];
      for (const coy of WRITER_COY_OPTIONS) {
        const matches = list
          .filter((w) => w.coy === coy && Boolean(w.fullName) && Boolean(w.mobile))
          .map((w) => ({ fullName: w.fullName, coy: w.coy, mobile: w.mobile }))
          .sort((a, b) => a.fullName.localeCompare(b.fullName));
        ordered.push(...matches);
      }
      return ordered;
    };

    const loadContacts = async () => {
      try {
        const resp = await fetch('/api/public/writers/contacts', { cache: 'no-store' });
        const { data, isJson } = await safeParseJsonResponse<{
          ok?: boolean;
          writersByCoy?: PublicWriterContactsGroup[];
          groups?: PublicWriterContactsGroup[];
          writers?: PublicWriterContact[];
        }>(resp);
        if (!active) return;

        const sourceGroups = Array.isArray(data?.writersByCoy)
          ? data.writersByCoy
          : Array.isArray(data?.groups)
            ? data.groups
            : null;

        if (resp.ok && isJson && data?.ok) {
          const ordered: PublicWriterContact[] = [];
          if (sourceGroups) {
            for (const coy of WRITER_COY_OPTIONS) {
              const found = sourceGroups.find((g) => g.coy === coy);
              if (Array.isArray(found?.writers)) {
                for (const w of found.writers) {
                  if (w?.fullName && w?.mobile) {
                    ordered.push({ fullName: w.fullName, coy, mobile: w.mobile });
                  }
                }
              }
            }
          } else if (Array.isArray(data?.writers)) {
            for (const coy of WRITER_COY_OPTIONS) {
              for (const w of data.writers) {
                if (w?.coy === coy && w?.fullName && w?.mobile) {
                  ordered.push({ fullName: w.fullName, coy, mobile: w.mobile });
                }
              }
            }
          }
          setWriters(ordered);
        } else {
          setWriters(buildFallbackWriters());
        }
      } catch {
        if (active) {
          setWriters(buildFallbackWriters());
        }
      } finally {
        if (active) setLoading(false);
      }
    };

    void loadContacts();

    const onRefreshEvent = () => {
      void loadContacts();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void loadContacts();
    };

    window.addEventListener('focus', onRefreshEvent);
    window.addEventListener('cisf:writers-updated', onRefreshEvent);
    document.addEventListener('visibilitychange', onVisibility);

    const pollId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadContacts();
      }
    }, 15000);

    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel('cisf-writer-contacts');
        channel.onmessage = () => {
          void loadContacts();
        };
      } catch {
        channel = null;
      }
    }

    return () => {
      active = false;
      window.removeEventListener('focus', onRefreshEvent);
      window.removeEventListener('cisf:writers-updated', onRefreshEvent);
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(pollId);
      if (channel) channel.close();
    };
  }, [localWritersFallback]);

  // Repeat inside each half when list is short so both halves always fill desktop width cleanly with zero gaps
  const segmentRepeatCount = writers.length > 0 ? Math.max(1, Math.ceil(6 / writers.length)) : 0;
  const segmentItems: PublicWriterContact[] = [];
  for (let i = 0; i < segmentRepeatCount; i++) {
    segmentItems.push(...writers);
  }

  const speedClass =
    segmentItems.length > 16
      ? 'cisf-writer-marquee-track-lg'
      : segmentItems.length > 8
        ? 'cisf-writer-marquee-track-md'
        : '';

  const renderTickerSegment = (prefix: string, ariaHidden?: boolean) => (
    <div
      className="flex items-center shrink-0"
      aria-hidden={ariaHidden || undefined}
    >
      {segmentItems.map((w, idx) => {
        const sanitizedTel = w.mobile.replace(/[^\d+]/g, '');
        return (
          <span
            key={`${prefix}-${w.coy}-${w.fullName}-${idx}`}
            className="inline-flex items-center whitespace-nowrap shrink-0 text-xs sm:text-[13px]"
          >
            <span className="inline-flex items-center gap-1.5">
              <span className="font-extrabold text-[#FACC15] tracking-wide">{w.coy}</span>
              <span className="text-white/45 font-normal" aria-hidden="true">|</span>
              <span className="font-semibold text-white">{w.fullName}</span>
              <span className="text-white/45 font-normal" aria-hidden="true">|</span>
              {sanitizedTel ? (
                <a
                  href={`tel:${sanitizedTel}`}
                  tabIndex={ariaHidden ? -1 : undefined}
                  className="font-mono font-bold text-white hover:text-[#FACC15] transition-colors tabular-nums"
                >
                  {w.mobile}
                </a>
              ) : (
                <span className="font-mono font-bold text-white tabular-nums">{w.mobile}</span>
              )}
            </span>
            <span
              className="text-[#FACC15]/75 mx-4 sm:mx-6 select-none font-bold"
              aria-hidden="true"
            >
              •
            </span>
          </span>
        );
      })}
    </div>
  );

  return (
    <section aria-label="Company Writer Contact Ticker" className="w-full max-w-full">
      <div className="h-[42px] sm:h-[44px] w-full max-w-full rounded-xl border border-[#1D3B6E] bg-gradient-to-r from-[#071D3E] via-[#0D2E61] to-[#081F44] shadow-sm overflow-hidden flex items-center">
        {/* Fixed Left Label */}
        <div className="shrink-0 z-10 h-full px-3 sm:px-4 bg-[#071833] border-r-2 border-[#FACC15] flex items-center gap-2">
          <Phone className="w-3.5 h-3.5 text-[#FACC15] shrink-0" />
          <span className="font-display text-[11px] sm:text-xs font-extrabold tracking-wider text-[#FACC15] uppercase whitespace-nowrap">
            COY WRITERS
          </span>
        </div>

        {/* Continuous Right-to-Left River-Flow Viewport */}
        <div
          className="cisf-writer-marquee-viewport flex-1 min-w-0 h-full overflow-hidden flex items-center relative select-none"
          onMouseEnter={() => setIsPaused(true)}
          onMouseLeave={() => setIsPaused(false)}
          onTouchStart={() => setIsPaused(true)}
          onTouchEnd={() => setIsPaused(false)}
          onTouchCancel={() => setIsPaused(false)}
        >
          {loading ? (
            <div className="px-4 text-xs text-slate-200 whitespace-nowrap truncate">
              Loading approved Company Writers...
            </div>
          ) : writers.length === 0 ? (
            <div className="px-4 text-xs sm:text-[13px] font-medium text-white whitespace-nowrap truncate">
              No registered Company Writer available at present.
            </div>
          ) : (
            <>
              <div
                className="pointer-events-none absolute inset-y-0 left-0 w-4 sm:w-6 bg-gradient-to-r from-[#092146] to-transparent z-10"
                aria-hidden="true"
              />
              <div
                className="pointer-events-none absolute inset-y-0 right-0 w-4 sm:w-6 bg-gradient-to-l from-[#081F44] to-transparent z-10"
                aria-hidden="true"
              />
              <div
                className={`cisf-writer-marquee-track ${speedClass} ${isPaused ? 'is-paused' : ''}`}
              >
                {renderTickerSegment('primary')}
                {renderTickerSegment('duplicate', true)}
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}

let homepageVisitTrackSent = false;

export function LoginScreen({
  needsInitialAdmin = false,
  localWritersFallback,
  onLogin,
  onOpenForgot,
  onOpenRegister,
  onOpenAdminSetup,
  onOpenClaimStatus,
}: LoginScreenProps) {
  const [signInMode, setSignInMode] = useState<SignInMode>(null);

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lockoutMsg, setLockoutMsg] = useState<string | null>(null);
  const [registrationNotice, setRegistrationNotice] = useState<{
    status: 'pending' | 'rejected';
    message: string;
    reason?: string;
  } | null>(null);

  const [guardImgError, setGuardImgError] = useState(false);
  const [medImgError, setMedImgError] = useState(false);

  useEffect(() => {
    if (homepageVisitTrackSent || typeof window === 'undefined') return;
    if (window.navigator?.webdriver) return;
    const pathname = (window.location.pathname || '/').replace(/\/+$/, '') || '/';
    if (pathname !== '/') return;
    const hash = window.location.hash || '';
    if (hash.includes('access_token=') || hash.includes('type=recovery')) return;

    homepageVisitTrackSent = true;
    void fetch('/api/public/visitor-track', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      keepalive: true,
    }).catch(() => {});
  }, []);

  useEffect(() => {
    if (!signInMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSignInMode(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [signInMode]);

  const openSignInModal = (mode: 'admin' | 'user' | 'writer') => {
    setErrorMsg(null);
    setLockoutMsg(null);
    setRegistrationNotice(null);
    setSignInMode(mode);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setLockoutMsg(null);
    setRegistrationNotice(null);

    const trimmedUser = username.trim();
    if (!trimmedUser || !password) {
      setErrorMsg('Please enter both username and password.');
      return;
    }

    setSubmitting(true);
    try {
      const result = await onLogin(
        trimmedUser,
        password,
        rememberMe,
        signInMode ?? undefined
      );
      if (!result.ok) {
        if (result.lockedMessage) {
          setLockoutMsg(result.lockedMessage);
        } else if (
          result.registrationStatus === 'pending' ||
          result.registrationStatus === 'rejected'
        ) {
          setRegistrationNotice({
            status: result.registrationStatus,
            message: result.error || '',
            reason: result.rejectionReason,
          });
        } else {
          setErrorMsg(result.error || 'Invalid username or password.');
        }
      } else {
        setSignInMode(null);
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
    <div className="min-h-screen flex flex-col bg-[#EEF3F9] text-slate-900 overflow-x-hidden">
      {/* ==================== SECTION A: HEADER & HERO BANNER ==================== */}
      <header className="relative bg-white shadow-sm">
        {/* Top Deep Navy Institutional Masthead */}
        <div className="relative bg-gradient-to-r from-[#071D3E] via-[#0D2E61] to-[#081F44] text-white">
          <div className="max-w-[1400px] mx-auto px-4 sm:px-6 lg:px-8 pt-3.5 pb-6 sm:pb-7">
            <div className="flex flex-col sm:flex-row items-center justify-between gap-4">
              {/* Left Emblem + Title Lockup */}
              <div className="flex flex-col sm:flex-row items-center gap-3.5 sm:gap-5 text-center sm:text-left">
                <div className="w-20 h-20 sm:w-24 sm:h-24 md:w-28 md:h-28 p-1.5 rounded-2xl bg-white/95 border-2 border-[#FACC15] shadow-md flex items-center justify-center shrink-0">
                  <img
                    src={cisfLogoPng}
                    alt="CISF Protection and Security Logo"
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-contain block"
                  />
                </div>

                <div className="hidden sm:block w-px h-16 bg-white/30 shrink-0" />

                <div>
                  <h1 className="font-display text-2xl sm:text-3xl lg:text-[38px] font-extrabold tracking-tight text-white leading-tight text-balance">
                    CISF Medical Claim Portal
                  </h1>
                  <div className="mt-1.5 flex items-center justify-center sm:justify-start gap-3">
                    <span className="h-[1.5px] w-8 sm:w-12 bg-[#FACC15]" />
                    <span className="font-display text-base sm:text-xl font-bold text-[#FACC15] tracking-wide">
                      CISF Unit ASG Nagpur
                    </span>
                    <span className="h-[1.5px] w-8 sm:w-12 bg-[#FACC15]" />
                  </div>
                </div>
              </div>

              {/* Top-Right Developer Name */}
              <div className="sm:self-start text-center sm:text-right whitespace-nowrap">
                <div className="text-[10px] font-bold tracking-wider uppercase text-[#FACC15]">
                  Developed by
                </div>
                <div className="text-xs sm:text-sm font-semibold text-white/95 tracking-wide">
                  ASI/Min Pawan Kr. Choubey
                </div>
              </div>
            </div>
          </div>

          {/* Golden-Yellow Curved Swoosh Divider */}
          <div
            className="h-2.5 sm:h-3 w-full bg-gradient-to-r from-[#EAB308] via-[#FACC15] to-[#D97706]"
            aria-hidden="true"
          />
        </div>

        {/* Hero Visual Strip with CISF Personnel, Clinical Center Copy & Medical Graphic */}
        <div className="relative overflow-hidden bg-gradient-to-r from-[#CFE4F7] via-[#F3F8FE] to-[#D4EAFD] border-b border-slate-200">
          <div className="max-w-[1400px] mx-auto relative min-h-[145px] sm:min-h-[168px] grid grid-cols-1 md:grid-cols-12 items-center">
            {/* Left CISF Officer Photo */}
            <div className="hidden md:block md:col-span-3 h-full relative overflow-hidden">
              {!guardImgError ? (
                <img
                  src={guardApronImg}
                  alt="CISF security officer on airport duty"
                  referrerPolicy="no-referrer"
                  onError={() => setGuardImgError(true)}
                  className="w-full h-44 object-cover object-top block"
                />
              ) : (
                <div className="w-full h-44 bg-gradient-to-br from-[#0F2F5E] to-[#3B82F6] flex items-center justify-center text-white/90">
                  <Shield className="w-12 h-12" />
                </div>
              )}
              <div
                className="absolute inset-y-0 right-0 w-24 bg-gradient-to-l from-[#F3F8FE] via-[#F3F8FE]/75 to-transparent pointer-events-none"
                aria-hidden="true"
              />
            </div>

            {/* Center Banner Message */}
            <div className="col-span-1 md:col-span-6 px-4 sm:px-6 py-5 sm:py-6 text-center relative z-10">
              <h2 className="font-display text-xl sm:text-2xl lg:text-[30px] font-extrabold text-[#0A2756] leading-snug text-balance">
                Secure and Easy Access to
                <span className="block">Medical Claim Services</span>
              </h2>
              <div className="mt-2.5 flex items-center justify-center gap-3">
                <span className="h-[2px] w-10 sm:w-16 bg-gradient-to-r from-transparent to-[#EAB308]" />
                <p className="text-sm sm:text-base font-bold italic text-[#0F2F5E]">
                  Transparency is our priority
                </p>
                <span className="h-[2px] w-10 sm:w-16 bg-gradient-to-l from-transparent to-[#EAB308]" />
              </div>
            </div>

            {/* Right Medical Stethoscope & Cross Graphic */}
            <div className="hidden md:block md:col-span-3 h-full relative overflow-hidden">
              {!medImgError ? (
                <img
                  src={medicalHeroImg}
                  alt="Medical stethoscope and clinical heart care emblem"
                  referrerPolicy="no-referrer"
                  onError={() => setMedImgError(true)}
                  className="w-full h-44 object-cover object-center block"
                />
              ) : (
                <div className="w-full h-44 bg-gradient-to-bl from-[#BAE6FD] to-[#F3F8FE] flex items-center justify-center text-[#0B4D9B]">
                  <FileSearch className="w-12 h-12" />
                </div>
              )}
              <div
                className="absolute inset-y-0 left-0 w-20 bg-gradient-to-r from-[#F3F8FE] via-[#F3F8FE]/75 to-transparent pointer-events-none"
                aria-hidden="true"
              />
            </div>
          </div>
        </div>
      </header>

      {/* ==================== MAIN CONTENT ==================== */}
      <main className="flex-1 max-w-[1400px] w-full mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8 space-y-6">
        {/* SECTION B: FOUR HORIZONTAL SERVICE & LOGIN CARDS */}
        <section aria-label="Portal Services and Login Options">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5 items-stretch">
            {/* ---------- CARD 1: ADMIN LOGIN ---------- */}
            <article className="bg-white rounded-2xl border border-slate-200 shadow-sm hover:shadow-md transition-shadow flex flex-col overflow-hidden">
              <div className="bg-gradient-to-br from-[#1360B5] to-[#0B3E7D] text-white px-5 py-5 border-b-4 border-[#FACC15] flex items-center gap-3.5 min-h-[116px]">
                <div className="w-12 h-12 rounded-xl bg-white/15 flex items-center justify-center shrink-0">
                  <UserCog className="w-7 h-7 text-white" />
                </div>
                <div className="min-w-0">
                  <h3 className="font-display text-lg font-extrabold leading-tight">
                    Admin Login
                  </h3>
                  <p className="text-xs text-blue-100 mt-1 leading-snug">
                    Upload &amp; Manage Medical Claim Data
                  </p>
                </div>
              </div>

              <div className="p-5 flex-1 flex flex-col justify-between gap-5">
                <ul className="space-y-2.5">
                  <FeatureChecklistItem text="Upload Excel File" circleClass="bg-[#0B4D9B]" />
                  <FeatureChecklistItem text="Preview & Import Data" circleClass="bg-[#0B4D9B]" />
                  <FeatureChecklistItem text="View Import History" circleClass="bg-[#0B4D9B]" />
                </ul>

                <div className="space-y-2">
                  <button
                    type="button"
                    onClick={() => openSignInModal('admin')}
                    className="w-full py-2.5 px-4 rounded-lg bg-[#0B4D9B] hover:bg-[#083B78] text-white font-bold text-sm transition-colors flex items-center justify-center gap-2 whitespace-nowrap shadow-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0B4D9B]"
                  >
                    <Shield className="w-4 h-4 shrink-0" />
                    <span>Admin Login</span>
                  </button>
                  {needsInitialAdmin && onOpenAdminSetup && (
                    <button
                      type="button"
                      onClick={onOpenAdminSetup}
                      className="w-full py-1.5 px-3 rounded-md text-xs font-semibold text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200 transition-colors"
                    >
                      First-Time Admin Setup
                    </button>
                  )}
                </div>
              </div>
            </article>

            {/* ---------- CARD 2: USER LOGIN ---------- */}
            <article className="bg-white rounded-2xl border border-slate-200 shadow-sm hover:shadow-md transition-shadow flex flex-col overflow-hidden">
              <div className="bg-gradient-to-br from-[#1FA94B] to-[#117A34] text-white px-5 py-5 border-b-4 border-[#FACC15] flex items-center gap-3.5 min-h-[116px]">
                <div className="w-12 h-12 rounded-xl bg-white/15 flex items-center justify-center shrink-0">
                  <UserRound className="w-7 h-7 text-white" />
                </div>
                <div className="min-w-0">
                  <h3 className="font-display text-lg font-extrabold leading-tight">
                    User Login
                  </h3>
                  <p className="text-xs text-emerald-50 mt-1 leading-snug">
                    Access Your Medical Claim Details
                  </p>
                </div>
              </div>

              <div className="p-5 flex-1 flex flex-col justify-between gap-5">
                <ul className="space-y-2.5">
                  <FeatureChecklistItem text="View Your Claims" circleClass="bg-[#169B42]" />
                  <FeatureChecklistItem text="Check Claim Status" circleClass="bg-[#169B42]" />
                  <FeatureChecklistItem text="Download Details" circleClass="bg-[#169B42]" />
                </ul>

                <button
                  type="button"
                  onClick={() => openSignInModal('user')}
                  className="w-full py-2.5 px-4 rounded-lg bg-[#169B42] hover:bg-[#117A34] text-white font-bold text-sm transition-colors flex items-center justify-center gap-2 whitespace-nowrap shadow-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#169B42]"
                >
                  <LogIn className="w-4 h-4 shrink-0" />
                  <span>Login</span>
                </button>
              </div>
            </article>

            {/* ---------- CARD 3: CHECK YOUR MEDICAL CLAIM STATUS ---------- */}
            <article className="bg-white rounded-2xl border border-slate-200 shadow-sm hover:shadow-md transition-shadow flex flex-col overflow-hidden">
              <div className="bg-gradient-to-br from-[#7824B2] to-[#4E1478] text-white px-5 py-4 border-b-4 border-[#C4B5FD] flex items-center gap-3.5 min-h-[116px]">
                <div className="w-12 h-12 rounded-xl bg-white/15 flex items-center justify-center shrink-0">
                  <FileSearch className="w-7 h-7 text-white" />
                </div>
                <div className="min-w-0">
                  <h3 className="font-display text-[17px] font-extrabold leading-tight">
                    Check Your Medical Claim Status
                  </h3>
                  <p className="text-xs text-purple-100 mt-1 leading-snug">
                    Verify with CISF No. &amp; Account No.
                  </p>
                </div>
              </div>

              <div className="p-5 flex-1 flex flex-col justify-between gap-5">
                <ul className="space-y-2.5">
                  <FeatureChecklistItem text="Enter Your Details" circleClass="bg-[#671E99]" />
                  <FeatureChecklistItem text="View Claim Summary" circleClass="bg-[#671E99]" />
                  <FeatureChecklistItem text="Check Individual Claims" circleClass="bg-[#671E99]" />
                </ul>

                <button
                  type="button"
                  onClick={() => onOpenClaimStatus?.()}
                  className="w-full py-2.5 px-4 rounded-lg bg-[#671E99] hover:bg-[#51157A] text-white font-bold text-sm transition-colors flex items-center justify-center gap-2 whitespace-nowrap shadow-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#671E99]"
                >
                  <Search className="w-4 h-4 shrink-0" />
                  <span>Check Status</span>
                </button>
              </div>
            </article>

            {/* ---------- CARD 4: WRITER LOGIN ---------- */}
            <article className="bg-white rounded-2xl border border-slate-200 shadow-sm hover:shadow-md transition-shadow flex flex-col overflow-hidden">
              <div className="bg-gradient-to-br from-[#FB920B] to-[#D96802] text-white px-5 py-4 flex items-center gap-3.5 min-h-[92px]">
                <div className="w-12 h-12 rounded-xl bg-white/15 flex items-center justify-center shrink-0">
                  <SquarePen className="w-7 h-7 text-white" />
                </div>
                <div className="min-w-0">
                  <h3 className="font-display text-lg font-extrabold leading-tight">
                    Writer Login
                  </h3>
                  <p className="text-xs font-medium text-amber-50 mt-0.5">
                    Company Writer Access
                  </p>
                </div>
              </div>

              <div className="p-5 flex-1 flex flex-col justify-between gap-4">
                <ul className="space-y-2.5">
                  <FeatureChecklistItem
                    text="Receive Personnel Medical Bills"
                    circleClass="bg-[#E07A06]"
                  />
                  <FeatureChecklistItem
                    text="Fill & Manage Claim Details"
                    circleClass="bg-[#E07A06]"
                  />
                  <FeatureChecklistItem
                    text="Forward to Unit Administration"
                    circleClass="bg-[#E07A06]"
                  />
                </ul>

                <button
                  type="button"
                  onClick={() => openSignInModal('writer')}
                  className="w-full py-2.5 px-4 rounded-lg bg-[#D96802] hover:bg-[#B45309] text-white font-bold text-sm transition-colors flex items-center justify-center gap-2 whitespace-nowrap shadow-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D96802]"
                >
                  <LogIn className="w-4 h-4 shrink-0" />
                  <span>Writer Login</span>
                </button>
              </div>
            </article>
          </div>
        </section>

        {/* SECTION B1: COY WRITERS HORIZONTAL CONTACT TICKER */}
        <CoyWriterContactsTicker localWritersFallback={localWritersFallback} />

        {/* SECTION C: NEW USER REGISTRATION BANNER */}
        <section aria-label="New User Registration">
          <div className="rounded-2xl bg-gradient-to-r from-[#0A6C86] via-[#1086A3] to-[#129CBE] text-white px-6 py-5 shadow-md">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-5">
              {/* Left Registration Title & Lead */}
              <div className="flex items-start sm:items-center gap-4">
                <div className="w-12 h-12 rounded-xl bg-white/15 flex items-center justify-center shrink-0">
                  <UserCog className="w-7 h-7 text-white" />
                </div>
                <div>
                  <h3 className="font-display text-xl sm:text-2xl font-extrabold leading-tight">
                    New User Registration
                  </h3>
                  <p className="text-xs sm:text-sm text-cyan-50 mt-1">
                    New to the portal? Register here as a User or Company Writer
                  </p>
                </div>
              </div>

              {/* Center Registration Checklist */}
              <div className="flex items-center gap-4 lg:border-l lg:border-white/25 lg:pl-6">
                <ClipboardList className="w-9 h-9 text-cyan-100 shrink-0 hidden sm:block" />
                <ul className="space-y-1.5 text-xs sm:text-sm font-medium text-white">
                  <li className="flex items-center gap-2">
                    <span className="w-4 h-4 rounded-full bg-white text-[#0B748F] flex items-center justify-center shrink-0">
                      <Check className="w-2.5 h-2.5 stroke-[3]" />
                    </span>
                    <span>Create New Account</span>
                  </li>
                  <li className="flex items-center gap-2">
                    <span className="w-4 h-4 rounded-full bg-white text-[#0B748F] flex items-center justify-center shrink-0">
                      <Check className="w-2.5 h-2.5 stroke-[3]" />
                    </span>
                    <span>Register Your Details</span>
                  </li>
                  <li className="flex items-center gap-2">
                    <span className="w-4 h-4 rounded-full bg-white text-[#0B748F] flex items-center justify-center shrink-0">
                      <Check className="w-2.5 h-2.5 stroke-[3]" />
                    </span>
                    <span>Get Access to Claims Portal</span>
                  </li>
                </ul>
              </div>

              {/* Right CTA Button */}
              <div className="lg:border-l lg:border-white/25 lg:pl-6 shrink-0">
                <button
                  type="button"
                  onClick={onOpenRegister}
                  className="w-full sm:w-auto px-6 py-3 rounded-xl bg-white hover:bg-slate-50 text-[#0A6C86] font-extrabold text-sm sm:text-base transition-colors flex items-center justify-center gap-2 whitespace-nowrap shadow-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
                >
                  <span>Register Now</span>
                  <ArrowRight className="w-4 h-4 shrink-0" />
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* SECTION C2: LIVE MEDICAL CLAIM ANALYTICS (AGGREGATE REGISTER STATS) */}
        <MedicalClaimAnalytics />

        {/* SECTION D: DEVELOPER INFORMATION & TECHNICAL SUPPORT */}
        <section aria-label="Developer Information and Technical Support">
          <div className="rounded-2xl bg-gradient-to-r from-[#0B2347] via-[#102E5C] to-[#0B2347] text-white px-6 py-4 shadow-md">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-center">
              {/* Left Developer Credit */}
              <div className="flex items-center gap-3.5">
                <div className="w-10 h-10 rounded-lg bg-white/10 flex items-center justify-center shrink-0">
                  <Code2 className="w-6 h-6 text-[#FACC15]" />
                </div>
                <div className="min-w-0">
                  <div className="text-[11px] font-bold tracking-wider text-[#FACC15] uppercase">
                    DESIGNED &amp; DEVELOPED BY
                  </div>
                  <div className="text-sm sm:text-[15px] font-bold text-white leading-snug">
                    ASI/Min Pawan Kr. Choubey, CISF Unit ASG Nagpur
                  </div>
                </div>
              </div>

              {/* Center Technical Support Contact */}
              <div className="flex items-center md:justify-center gap-3 md:border-l md:border-white/20 md:pl-4">
                <div className="w-9 h-9 rounded-full bg-[#FACC15] text-[#0B2347] flex items-center justify-center shrink-0">
                  <Phone className="w-4 h-4 fill-current" />
                </div>
                <div>
                  <a
                    href="tel:+917021257563"
                    className="text-base sm:text-lg font-extrabold text-white hover:text-[#FACC15] transition-colors tabular-nums"
                  >
                    +91 7021257563
                  </a>
                  <div className="text-xs text-slate-300">
                    For Technical Support &amp; Assistance
                  </div>
                </div>
              </div>

              {/* Right Motto */}
              <div className="md:border-l md:border-white/20 md:pl-4 md:text-right">
                <p className="text-base sm:text-lg font-semibold italic text-white/95">
                  Together for Better Service
                </p>
              </div>
            </div>
          </div>
        </section>
      </main>

      {/* ==================== SECTION E: BOTTOM FOOTER ==================== */}
      <footer className="mt-auto">
        <div
          className="h-1.5 w-full bg-gradient-to-r from-[#FF9933] via-[#FACC15] to-[#138808]"
          aria-hidden="true"
        />
        <div className="bg-[#071833] text-white py-3.5 px-4 sm:px-6 lg:px-8">
          <div className="max-w-[1400px] mx-auto flex flex-col sm:flex-row items-center justify-between gap-3 text-xs sm:text-sm font-semibold">
            <div className="flex items-center gap-2">
              <MapPin className="w-4 h-4 text-[#FACC15] shrink-0" />
              <span>CISF Unit ASG Nagpur</span>
            </div>

            <div className="hidden sm:block h-4 w-px bg-white/25" aria-hidden="true" />

            <a
              href="tel:+917021257563"
              className="flex items-center gap-2 hover:text-[#FACC15] transition-colors tabular-nums"
            >
              <Phone className="w-4 h-4 text-[#FACC15] shrink-0" />
              <span>+91 7021257563</span>
            </a>

            <div className="hidden sm:block h-4 w-px bg-white/25" aria-hidden="true" />

            <div className="flex items-center gap-3">
              <span className="italic text-white/95">Serving the Nation with Pride</span>
              <IndianTricolourSvg />
            </div>
          </div>
        </div>
      </footer>

      {/* ==================== SIGN-IN MODAL (ADMIN, USER & WRITER LOGIN) ==================== */}
      {signInMode && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/65 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={() => setSignInMode(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="portal-signin-heading"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-md w-full overflow-hidden"
          >
            {/* Modal Header */}
            <div
              className={`px-6 py-4 text-white flex items-center justify-between gap-3 border-b-4 border-[#FACC15] ${
                signInMode === 'admin'
                  ? 'bg-gradient-to-r from-[#1360B5] to-[#0B3E7D]'
                  : signInMode === 'writer'
                    ? 'bg-gradient-to-r from-[#FB920B] to-[#D96802]'
                    : 'bg-gradient-to-r from-[#1FA94B] to-[#117A34]'
              }`}
            >
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-lg bg-white/15 flex items-center justify-center shrink-0">
                  {signInMode === 'admin' ? (
                    <UserCog className="w-5 h-5" />
                  ) : signInMode === 'writer' ? (
                    <SquarePen className="w-5 h-5" />
                  ) : (
                    <UserRound className="w-5 h-5" />
                  )}
                </div>
                <div>
                  <h2 id="portal-signin-heading" className="font-display text-lg font-extrabold leading-tight">
                    {signInMode === 'admin'
                      ? 'Admin Login'
                      : signInMode === 'writer'
                        ? 'Writer Login'
                        : 'User Login'}
                  </h2>
                  <p className="text-xs text-white/90">
                    {signInMode === 'admin'
                      ? 'Administrator access to claim data & portal controls'
                      : signInMode === 'writer'
                        ? 'Sign in with your approved Writer credentials'
                        : 'Sign in with your approved account credentials'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSignInMode(null)}
                aria-label="Close sign in dialog"
                className="p-1.5 rounded-lg text-white/80 hover:text-white hover:bg-white/15 transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Modal Form */}
            <form onSubmit={handleSubmit} className="p-6 space-y-4">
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
                    autoFocus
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

              <div className="flex items-center justify-between pt-0.5">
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
                  onClick={() => {
                    const currentMode = signInMode || undefined;
                    setSignInMode(null);
                    onOpenForgot(currentMode);
                  }}
                  className="text-sm font-medium text-blue-700 hover:underline whitespace-nowrap shrink-0"
                >
                  Forgot password?
                </button>
              </div>

              {registrationNotice?.status === 'pending' && (
                <div
                  role="alert"
                  className="flex items-start gap-2.5 bg-amber-50 border border-amber-300 text-amber-900 text-sm p-3.5 rounded-lg"
                >
                  <Hourglass className="w-4 h-4 text-amber-700 mt-0.5 shrink-0" />
                  <span className="font-medium leading-snug">{registrationNotice.message}</span>
                </div>
              )}

              {registrationNotice?.status === 'rejected' && (
                <div
                  role="alert"
                  className="flex items-start gap-2.5 bg-red-50 border border-red-300 text-red-900 text-sm p-3.5 rounded-lg"
                >
                  <AlertCircle className="w-4 h-4 text-red-700 mt-0.5 shrink-0" />
                  <div className="space-y-1.5">
                    <p className="font-medium leading-snug">{registrationNotice.message}</p>
                    {registrationNotice.reason && (
                      <p className="text-xs text-red-800 bg-red-100/70 border border-red-200 rounded px-2.5 py-1">
                        <span className="font-semibold">Reason:</span> {registrationNotice.reason}
                      </p>
                    )}
                  </div>
                </div>
              )}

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
                className={`w-full py-2.5 px-4 rounded-lg text-sm font-semibold text-white transition-colors flex items-center justify-center gap-2 whitespace-nowrap disabled:opacity-60 ${
                  signInMode === 'admin'
                    ? 'bg-[#0B4D9B] hover:bg-[#083B78]'
                    : signInMode === 'writer'
                      ? 'bg-[#D96802] hover:bg-[#B45309]'
                      : 'bg-[#169B42] hover:bg-[#117A34]'
                }`}
              >
                <LogIn className="w-4 h-4 shrink-0" />
                <span>{submitting ? 'Signing In...' : 'Sign In Securely'}</span>
              </button>

              <div className="pt-2 border-t border-slate-100 flex flex-col gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setSignInMode(null);
                    onOpenRegister();
                  }}
                  className="w-full border border-slate-300 hover:bg-slate-50 text-slate-800 py-2 px-4 rounded-lg text-xs font-semibold transition-colors flex items-center justify-center gap-2 whitespace-nowrap"
                >
                  <UserPlus className="w-4 h-4 text-[#0B748F]" />
                  <span>New User? Register Account</span>
                </button>

                {needsInitialAdmin && onOpenAdminSetup && (
                  <button
                    type="button"
                    onClick={() => {
                      setSignInMode(null);
                      onOpenAdminSetup();
                    }}
                    className="w-full border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 py-2 px-4 rounded-lg text-xs font-semibold transition-colors flex items-center justify-center gap-2 whitespace-nowrap"
                  >
                    <Shield className="w-4 h-4 text-amber-700" />
                    <span>First-Time Admin Setup</span>
                  </button>
                )}
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
