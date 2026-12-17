import React from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Award,
  BadgeCheck,
  Building2,
  CalendarClock,
  CheckCircle2,
  Code2,
  Compass,
  Eye,
  FileDown,
  Handshake,
  IndianRupee,
  Info,
  Layers,
  LayoutGrid,
  Lock,
  Megaphone,
  PhoneOff,
  PieChart,
  SearchCheck,
  ShieldCheck,
  Smartphone,
  Stethoscope,
  Target,
  Users,
} from 'lucide-react';

interface AboutPortalSectionProps {
  onBackHome: () => void;
}

interface FeatureItem {
  num: string;
  title: string;
  description: string;
  bullets?: string[];
  icon: React.ComponentType<{ className?: string }>;
  accentBg: string;
  accentText: string;
  accentBorder: string;
}

const KEY_FEATURES: FeatureItem[] = [
  {
    num: '01',
    title: 'Online Medical Claim Status Tracking',
    description:
      'Enables personnel to check the current status of their medical reimbursement claims anytime and anywhere.',
    icon: SearchCheck,
    accentBg: 'bg-blue-50',
    accentText: 'text-[#0759C7]',
    accentBorder: 'border-blue-200/80',
  },
  {
    num: '02',
    title: 'Transparency in Medical Claims',
    description: 'Provides clear, stage-wise information regarding medical claims:',
    bullets: [
      'Not Yet Received in Unit',
      'Unit Level Pending',
      'Pending with Management',
      'Passed',
      'Returned / Objection',
    ],
    icon: Layers,
    accentBg: 'bg-amber-50',
    accentText: 'text-amber-700',
    accentBorder: 'border-amber-200/80',
  },
  {
    num: '03',
    title: 'No Login Required for Claim Status Checking',
    description:
      'Personnel can check their individual medical claim status by verifying their CISF Number and the last four digits of their registered bank account number.',
    icon: BadgeCheck,
    accentBg: 'bg-emerald-50',
    accentText: 'text-[#16A34A]',
    accentBorder: 'border-emerald-200/80',
  },
  {
    num: '04',
    title: 'Financial Transparency',
    description: 'Provides a clear overview of:',
    bullets: [
      'Total Number of Medical Claims',
      'Total Amount Claimed',
      'Total Amount Passed',
      'Total Amount Pending',
      'Status-wise Claim Distribution',
    ],
    icon: IndianRupee,
    accentBg: 'bg-blue-50',
    accentText: 'text-[#0759C7]',
    accentBorder: 'border-blue-200/80',
  },
  {
    num: '05',
    title: 'Interactive Medical Claim Analytics',
    description:
      'Displays medical claim statistics through interactive 3D Pie Charts, structured status-wise tables, financial summaries and year-wise and month-wise filters.',
    icon: PieChart,
    accentBg: 'bg-indigo-50',
    accentText: 'text-indigo-700',
    accentBorder: 'border-indigo-200/80',
  },
  {
    num: '06',
    title: 'IPD & OPD Classification',
    description:
      'Provides separate information regarding Inpatient Department (IPD) and Outpatient Department (OPD) claims pending with Management.',
    icon: Stethoscope,
    accentBg: 'bg-purple-50',
    accentText: 'text-[#7C3AED]',
    accentBorder: 'border-purple-200/80',
  },
  {
    num: '07',
    title: 'Company-wise Claim Monitoring',
    description:
      'Facilitates systematic monitoring and coordination of medical claims pertaining to different companies by authorised personnel.',
    icon: Building2,
    accentBg: 'bg-amber-50',
    accentText: 'text-amber-700',
    accentBorder: 'border-amber-200/80',
  },
  {
    num: '08',
    title: 'Improved Administrative Coordination',
    description:
      'Strengthens communication between CISF personnel, Coy Writers, Accounts Section and Unit Administration.',
    icon: Users,
    accentBg: 'bg-blue-50',
    accentText: 'text-[#0759C7]',
    accentBorder: 'border-blue-200/80',
  },
  {
    num: '09',
    title: 'Reduced Repeated Enquiries',
    description:
      'Minimises unnecessary visits, telephone calls and repeated enquiries regarding the status of medical reimbursement claims.',
    icon: PhoneOff,
    accentBg: 'bg-emerald-50',
    accentText: 'text-[#16A34A]',
    accentBorder: 'border-emerald-200/80',
  },
  {
    num: '10',
    title: 'Secure and Restricted Access',
    description:
      'Provides separate role-based access for Administrators, Registered Users and Coy Writers, with appropriate verification mechanisms to protect personal claim information.',
    icon: ShieldCheck,
    accentBg: 'bg-slate-100',
    accentText: 'text-[#082653]',
    accentBorder: 'border-slate-200',
  },
  {
    num: '11',
    title: 'Medical Data Update Information',
    description:
      'Displays the latest medical claim data update date and time, helping personnel understand how recently the available information has been updated.',
    icon: CalendarClock,
    accentBg: 'bg-blue-50',
    accentText: 'text-[#0759C7]',
    accentBorder: 'border-blue-200/80',
  },
  {
    num: '12',
    title: 'Latest Portal Updates',
    description:
      'Keeps visitors informed about newly introduced services, feature enhancements and important portal improvements.',
    icon: Megaphone,
    accentBg: 'bg-amber-50',
    accentText: 'text-amber-700',
    accentBorder: 'border-amber-200/80',
  },
  {
    num: '13',
    title: 'Mobile-Friendly Accessibility',
    description:
      'Provides convenient access through smartphones, tablets, laptops and desktop computers.',
    icon: Smartphone,
    accentBg: 'bg-emerald-50',
    accentText: 'text-[#16A34A]',
    accentBorder: 'border-emerald-200/80',
  },
  {
    num: '14',
    title: 'User-Friendly Interface',
    description:
      'Designed with simple navigation, clear information, colour-coded claim statuses and easy-to-understand financial summaries.',
    icon: LayoutGrid,
    accentBg: 'bg-blue-50',
    accentText: 'text-[#0759C7]',
    accentBorder: 'border-blue-200/80',
  },
  {
    num: '15',
    title: 'Online Medical Claim Form Download',
    description:
      'Enables CISF personnel to download medical claim forms directly from the portal without repeatedly visiting the Accounts Section or Company Office.',
    icon: FileDown,
    accentBg: 'bg-emerald-50',
    accentText: 'text-[#16A34A]',
    accentBorder: 'border-emerald-200/80',
  },
];

const PERSONNEL_BENEFITS: string[] = [
  'Easy access to individual medical claim status.',
  'Better understanding of claim progress.',
  'Greater financial transparency.',
  'Reduced dependency on repeated manual enquiries.',
  'Savings in time and effort.',
  'Improved communication with Unit Administration.',
  'Convenient access to updated information.',
  'Greater confidence and trust in administrative services.',
];

const CORE_VALUES: Array<{
  title: string;
  icon: React.ComponentType<{ className?: string }>;
  iconBg: string;
  iconText: string;
}> = [
  {
    title: 'Transparency',
    icon: Eye,
    iconBg: 'bg-blue-50 border-blue-200/80',
    iconText: 'text-[#0759C7]',
  },
  {
    title: 'Accountability',
    icon: ShieldCheck,
    iconBg: 'bg-emerald-50 border-emerald-200/80',
    iconText: 'text-[#16A34A]',
  },
  {
    title: 'Accessibility',
    icon: Smartphone,
    iconBg: 'bg-amber-50 border-amber-200/80',
    iconText: 'text-amber-700',
  },
  {
    title: 'Reliability',
    icon: BadgeCheck,
    iconBg: 'bg-indigo-50 border-indigo-200/80',
    iconText: 'text-indigo-700',
  },
  {
    title: 'Confidentiality',
    icon: Lock,
    iconBg: 'bg-slate-100 border-slate-200',
    iconText: 'text-[#082653]',
  },
  {
    title: 'Service Excellence',
    icon: Handshake,
    iconBg: 'bg-purple-50 border-purple-200/80',
    iconText: 'text-[#7C3AED]',
  },
];

const IMPORTANT_NOTES: string[] = [
  'This portal (CGHS Rate Verifier Pawan / CISF Medical Reimbursement Portal) is specifically designed as a unit-level digital initiative for CISF Unit ASG Nagpur and is not the official nationwide CISF or CGHS website.',
  'The information displayed is based on the latest available unit medical claim records and helps personnel check CISF Nagpur medical claim status and perform CISF medical claim form download.',
  'The portal does not replace the prescribed procedure for submission, verification, sanction or settlement of medical reimbursement claims.',
  'All medical reimbursement claims shall remain subject to applicable Government rules, departmental instructions and approval by the competent authority.',
];

export function AboutPortalSection({ onBackHome }: AboutPortalSectionProps) {
  return (
    <div id="about-portal-section" className="w-full">
      {/* ==================== 1. ABOUT US INTRODUCTORY BANNER ==================== */}
      <section
        aria-labelledby="about-portal-heading"
        className="relative overflow-hidden bg-gradient-to-r from-[#082653] via-[#0B3C82] to-[#0759C7] text-white border-b-[3px] border-[#FFD21F]"
      >
        <div
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top_right,rgba(255,210,31,0.12)_0%,transparent_60%)]"
          aria-hidden="true"
        />

        <div className="max-w-[1400px] mx-auto px-4 sm:px-6 lg:px-8 py-7 sm:py-9 relative z-10 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <button
              type="button"
              onClick={onBackHome}
              className="min-h-[40px] px-4 py-2 rounded-xl bg-white/15 hover:bg-white/25 border border-white/25 text-white text-xs sm:text-sm font-bold inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <ArrowLeft className="w-4 h-4 text-[#FFD21F] shrink-0" />
              <span>Back to Home</span>
            </button>

            <div className="inline-flex items-center gap-2 text-xs font-bold tracking-wide text-[#FFD21F]">
              <span className="inline-flex h-2 w-4 overflow-hidden rounded-[2px] border border-white/35 shrink-0">
                <span className="w-1/3 bg-[#FF9933]" />
                <span className="w-1/3 bg-white" />
                <span className="w-1/3 bg-[#138808]" />
              </span>
              <span>A Digital Initiative — CISF Unit ASG Nagpur</span>
            </div>
          </div>

          <div className="max-w-4xl space-y-3.5">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-white/15 border border-[#FFD21F]/40 flex items-center justify-center shrink-0">
                <Info className="w-5 h-5 text-[#FFD21F]" />
              </div>
              <h2
                id="about-portal-heading"
                className="font-display text-2xl sm:text-3xl lg:text-[34px] font-extrabold tracking-tight text-white leading-tight text-balance"
              >
                About CISF Medical Claim Portal
              </h2>
            </div>

            <div className="w-20 h-[2px] bg-gradient-to-r from-[#FF9933] via-[#FFD21F] to-[#138808] rounded-full" />

            <div className="space-y-3 text-sm sm:text-[15px] text-blue-50 leading-relaxed max-w-4xl">
              <p>
                The <strong className="text-white">CISF Medical Claim Portal</strong>{' '}
                (also known as the <strong className="text-white">CISF Medical Reimbursement Portal</strong>{' '}
                for <strong className="text-white">CISF ASG Nagpur</strong>) has been designed and
                developed with the primary objective of enhancing transparency, accountability and
                accessibility in medical reimbursement services.
              </p>
              <p>
                This unit-level initiative provides CISF ASG Nagpur personnel with convenient access
                to check <strong className="text-white">CISF Nagpur medical claim status</strong>{' '}
                online and complete <strong className="text-white">CISF medical claim form download</strong>{' '}
                without repeatedly approaching the Accounts Section.
              </p>
              <p>
                Developed under the initiative <strong className="text-white">CGHS Rate Verifier Pawan</strong>{' '}
                (<span className="text-[#FFD21F] font-semibold">cghs-rateverifier-pawan</span>), the
                portal serves as an information-sharing and monitoring platform strengthening
                coordination between personnel, Coy Writers and Unit Administration.
              </p>
            </div>
          </div>
        </div>
      </section>

      <main className="max-w-[1400px] mx-auto px-4 sm:px-6 lg:px-8 py-7 sm:py-9 space-y-8">
        {/* ==================== 2. KEY FEATURES & SERVICES ==================== */}
        <section aria-labelledby="about-features-heading" className="space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-2">
            <div>
              <h3
                id="about-features-heading"
                className="font-display text-xl sm:text-2xl font-extrabold text-[#082653] tracking-tight"
              >
                Key Features &amp; Services
              </h3>
              <p className="text-xs sm:text-sm text-slate-600 mt-0.5">
                Core capabilities enabling clear tracking, analytics and unit-level coordination
              </p>
            </div>
            <span className="text-xs font-semibold text-[#0759C7] tabular-nums">
              15 Portal Capabilities
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 items-stretch">
            {KEY_FEATURES.map((feat) => {
              const IconComp = feat.icon;
              return (
                <article
                  key={feat.num}
                  className="rounded-xl border border-slate-200/90 bg-gradient-to-b from-white to-[#F8FBFF] p-4 sm:p-5 shadow-xs hover:shadow-md hover:border-[#0759C7]/40 transition-all duration-200 flex flex-col justify-between gap-3 h-full"
                >
                  <div className="space-y-2.5">
                    <div className="flex items-start gap-3">
                      <div
                        className={`w-10 h-10 rounded-xl ${feat.accentBg} ${feat.accentText} border ${feat.accentBorder} flex items-center justify-center shrink-0`}
                      >
                        <IconComp className="w-5 h-5" />
                      </div>
                      <div className="min-w-0">
                        <h4 className="font-display text-sm sm:text-[15px] font-extrabold text-[#082653] leading-snug">
                          <span className="text-[#0759C7] mr-1.5 tabular-nums">{feat.num}.</span>
                          {feat.title}
                        </h4>
                      </div>
                    </div>

                    <p className="text-xs sm:text-[13px] text-slate-600 leading-relaxed">
                      {feat.description}
                    </p>

                    {feat.bullets && feat.bullets.length > 0 && (
                      <ul className="space-y-1 pt-0.5 text-xs text-slate-700 font-medium">
                        {feat.bullets.map((item) => (
                          <li key={item} className="flex items-start gap-2">
                            <span
                              className="w-1.5 h-1.5 rounded-full bg-[#0759C7] mt-1.5 shrink-0"
                              aria-hidden="true"
                            />
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        </section>

        {/* ==================== 3. BENEFITS TO CISF PERSONNEL ==================== */}
        <section
          aria-labelledby="about-benefits-heading"
          className="rounded-2xl border border-emerald-200/90 bg-white shadow-xs overflow-hidden"
        >
          <div className="bg-gradient-to-r from-[#082653] to-[#0759C7] px-5 py-3.5 text-white border-b-2 border-[#FFD21F] flex items-center gap-2.5">
            <CheckCircle2 className="w-5 h-5 text-[#FFD21F] shrink-0" />
            <h3
              id="about-benefits-heading"
              className="font-display text-base sm:text-lg font-extrabold tracking-tight"
            >
              Benefits to CISF Personnel
            </h3>
          </div>

          <div className="p-4 sm:p-6 bg-gradient-to-b from-white to-emerald-50/35">
            <ul className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {PERSONNEL_BENEFITS.map((benefit) => (
                <li
                  key={benefit}
                  className="rounded-xl border border-slate-200/80 bg-white px-3.5 py-2.5 flex items-center gap-2.5 text-xs sm:text-sm font-semibold text-[#082653]"
                >
                  <CheckCircle2 className="w-4 h-4 text-[#16A34A] shrink-0" />
                  <span>{benefit}</span>
                </li>
              ))}
            </ul>
          </div>
        </section>

        {/* ==================== 4 & 5. OUR MISSION & OUR VISION (SIDE BY SIDE) ==================== */}
        <section
          aria-label="Our Mission and Vision"
          className="grid grid-cols-1 md:grid-cols-2 gap-4 items-stretch"
        >
          {/* Our Mission */}
          <article className="rounded-2xl border border-blue-200/90 bg-gradient-to-br from-white to-[#F0F6FC] p-5 sm:p-6 shadow-xs flex flex-col justify-between gap-3">
            <div className="space-y-3">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-xl bg-[#0759C7] text-white flex items-center justify-center shrink-0 shadow-xs">
                  <Target className="w-5 h-5 text-[#FFD21F]" />
                </div>
                <div>
                  <h3 className="font-display text-lg sm:text-xl font-extrabold text-[#082653]">
                    Our Mission
                  </h3>
                  <div className="h-0.5 w-10 bg-[#FFD21F] rounded-full mt-0.5" />
                </div>
              </div>
              <p className="text-sm sm:text-[15px] text-slate-700 leading-relaxed">
                To make medical claim information easily accessible to CISF personnel and promote
                transparency, accountability and trust in medical reimbursement services.
              </p>
            </div>
          </article>

          {/* Our Vision */}
          <article className="rounded-2xl border border-amber-200/90 bg-gradient-to-br from-white to-[#FFFBEB]/70 p-5 sm:p-6 shadow-xs flex flex-col justify-between gap-3">
            <div className="space-y-3">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-xl bg-[#082653] text-white flex items-center justify-center shrink-0 shadow-xs">
                  <Compass className="w-5 h-5 text-[#FFD21F]" />
                </div>
                <div>
                  <h3 className="font-display text-lg sm:text-xl font-extrabold text-[#082653]">
                    Our Vision
                  </h3>
                  <div className="h-0.5 w-10 bg-[#0759C7] rounded-full mt-0.5" />
                </div>
              </div>
              <p className="text-sm sm:text-[15px] text-slate-700 leading-relaxed">
                To establish a technology-driven information platform that strengthens
                administrative efficiency, improves communication and ensures greater transparency
                for the welfare of CISF personnel.
              </p>
            </div>
          </article>
        </section>

        {/* ==================== 6. OUR CORE VALUES ==================== */}
        <section aria-labelledby="about-values-heading" className="space-y-3.5">
          <div>
            <h3
              id="about-values-heading"
              className="font-display text-xl sm:text-2xl font-extrabold text-[#082653] tracking-tight"
            >
              Our Core Values
            </h3>
            <p className="text-xs sm:text-sm text-slate-600 mt-0.5">
              Guiding principles supporting reliable and transparent service delivery
            </p>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            {CORE_VALUES.map((val) => {
              const IconComp = val.icon;
              return (
                <div
                  key={val.title}
                  className="rounded-xl border border-slate-200/90 bg-white p-4 text-center shadow-xs hover:border-[#0759C7]/45 hover:bg-[#F8FBFF] transition-all duration-200 flex flex-col items-center justify-center gap-2.5"
                >
                  <div
                    className={`w-10 h-10 rounded-xl border ${val.iconBg} ${val.iconText} flex items-center justify-center`}
                  >
                    <IconComp className="w-5 h-5" />
                  </div>
                  <div className="font-display text-xs sm:text-sm font-extrabold text-[#082653]">
                    {val.title}
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* ==================== 7. IMPORTANT INFORMATION ==================== */}
        <section
          aria-labelledby="about-important-heading"
          className="rounded-2xl border border-amber-300/90 bg-gradient-to-br from-amber-50/75 to-white p-5 sm:p-6 shadow-xs space-y-3.5"
        >
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-amber-100 text-amber-800 border border-amber-200 flex items-center justify-center shrink-0">
              <AlertCircle className="w-5 h-5" />
            </div>
            <h3
              id="about-important-heading"
              className="font-display text-base sm:text-lg font-extrabold text-[#082653]"
            >
              Important Information
            </h3>
          </div>

          <ul className="space-y-2 text-xs sm:text-sm text-slate-700 leading-relaxed">
            {IMPORTANT_NOTES.map((note) => (
              <li key={note} className="flex items-start gap-2.5">
                <span
                  className="w-1.5 h-1.5 rounded-full bg-amber-600 mt-2 shrink-0"
                  aria-hidden="true"
                />
                <span>{note}</span>
              </li>
            ))}
          </ul>
        </section>

        {/* ==================== 8. DEVELOPER RECOGNITION ==================== */}
        <section
          aria-labelledby="about-developer-heading"
          className="rounded-2xl bg-gradient-to-r from-[#082653] via-[#0B3C82] to-[#0759C7] text-white border border-blue-900/40 border-b-[3px] border-b-[#FFD21F] p-5 sm:p-7 shadow-sm"
        >
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-5">
            <div className="space-y-2.5 max-w-3xl">
              <div className="inline-flex items-center gap-2 text-[11px] font-bold uppercase tracking-wider text-[#FFD21F]">
                <Code2 className="w-4 h-4 shrink-0" />
                <span>DESIGNED &amp; DEVELOPED BY</span>
              </div>

              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-white/15 border border-[#FFD21F]/40 flex items-center justify-center shrink-0">
                  <Award className="w-5 h-5 text-[#FFD21F]" />
                </div>
                <div>
                  <h3
                    id="about-developer-heading"
                    className="font-display text-lg sm:text-xl font-extrabold text-white"
                  >
                    ASI/Min Pawan Kumar Choubey
                  </h3>
                  <div className="text-xs sm:text-sm font-semibold text-[#FFD21F]">
                    CISF Unit ASG Nagpur
                  </div>
                </div>
              </div>

              <p className="text-xs sm:text-sm text-blue-100 leading-relaxed">
                Developed with the objective of promoting digital innovation, administrative
                transparency and better information accessibility for the welfare of CISF personnel.
              </p>

              <div className="pt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-semibold text-[#FFD21F]">
                <span>Technology for Transparency, Accountability &amp; Better Service.</span>
                <span className="text-white/50" aria-hidden="true">
                  ·
                </span>
                <span className="text-white italic">Together for Better Service.</span>
              </div>
            </div>

            <div className="shrink-0">
              <button
                type="button"
                onClick={onBackHome}
                className="min-h-[44px] px-5 py-2.5 rounded-xl bg-[#FFD21F] hover:bg-[#F5C500] text-[#082653] font-extrabold text-xs sm:text-sm inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap shadow-sm"
              >
                <ArrowLeft className="w-4 h-4 shrink-0" />
                <span>Back to Home</span>
              </button>
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}
