import React from 'react';
import { Calculator, RotateCcw } from 'lucide-react';
import { SystemConfig } from '../types/cghs';
import { computeWard, inr } from '../utils/calculations';

export interface WardCalculatorDraft {
  basicPay: string;
  cityClass: string;
  tier: string;
  facility: string;
  wardOverride: string;
}

export const INITIAL_WARD_CALCULATOR_DRAFT: WardCalculatorDraft = {
  basicPay: '',
  cityClass: 'Y',
  tier: 'TIER II',
  facility: 'NABH',
  wardOverride: '',
};

interface WardEntitlementCalculatorPageProps {
  config: SystemConfig;
  value: WardCalculatorDraft;
  onChange: React.Dispatch<React.SetStateAction<WardCalculatorDraft>>;
  onLogAudit: (action: string, details: string) => void;
}

export function WardEntitlementCalculatorPage({
  config,
  value,
  onChange,
  onLogAudit,
}: WardEntitlementCalculatorPageProps) {
  const autoWard = computeWard(value.basicPay, config);
  const activeWardDisplay = value.wardOverride
    ? `${value.wardOverride} (Manual Override)`
    : autoWard || '—';

  const handleOverrideChange = (val: string) => {
    onChange((prev) => ({ ...prev, wardOverride: val }));
    if (val) {
      onLogAudit('WARD_OVERRIDE', `Ward entitlement calculator override to ${val}`);
    }
  };

  const hasInputs = Boolean(value.basicPay.trim() || value.wardOverride);

  return (
    <div className="max-w-4xl space-y-5">
      <section className="bg-white rounded-xl border border-slate-200 p-5 sm:p-6">
        <div className="flex items-center justify-between gap-4 mb-5 flex-wrap">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-blue-50 border border-blue-200 flex items-center justify-center shrink-0">
              <Calculator className="w-4 h-4 text-blue-700" />
            </div>
            <div>
              <h3 className="font-display font-bold text-slate-900 text-base">
                Ward Entitlement Calculator
              </h3>
              <p className="text-xs text-slate-500">
                Determine CGHS inpatient ward eligibility from Basic Pay slabs
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3 flex-wrap">
            <span className="text-xs text-slate-500 tabular-nums">
              General &le; {inr(config.slab1)} · Semi-Private &le; {inr(config.slab2)} · Private &gt;{' '}
              {inr(config.slab2)}
            </span>
            {hasInputs && (
              <button
                type="button"
                onClick={() => onChange(INITIAL_WARD_CALCULATOR_DRAFT)}
                className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg inline-flex items-center gap-1 whitespace-nowrap"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Reset</span>
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div>
            <label
              htmlFor="ward-calc-basic-pay"
              className="text-xs font-medium text-slate-600 mb-1 block"
            >
              Basic Pay (₹)
            </label>
            <input
              id="ward-calc-basic-pay"
              type="number"
              value={value.basicPay}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, basicPay: e.target.value }))
              }
              placeholder="e.g., 55000"
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none tabular-nums"
            />
          </div>

          <div>
            <label
              htmlFor="ward-calc-city-class"
              className="text-xs font-medium text-slate-600 mb-1 block"
            >
              City Classification
            </label>
            <select
              id="ward-calc-city-class"
              value={value.cityClass}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, cityClass: e.target.value }))
              }
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:ring-2 focus:ring-blue-600 outline-none"
            >
              <option value="X">X-City</option>
              <option value="Y">Y-City</option>
              <option value="Z">Z-City</option>
            </select>
          </div>

          <div>
            <label
              htmlFor="ward-calc-tier"
              className="text-xs font-medium text-slate-600 mb-1 block"
            >
              CGHS Tier
            </label>
            <select
              id="ward-calc-tier"
              value={value.tier}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, tier: e.target.value }))
              }
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:ring-2 focus:ring-blue-600 outline-none"
            >
              <option value="TIER I">Tier I</option>
              <option value="TIER II">Tier II</option>
              <option value="TIER III">Tier III</option>
            </select>
          </div>

          <div>
            <label
              htmlFor="ward-calc-facility"
              className="text-xs font-medium text-slate-600 mb-1 block"
            >
              Hospital Accreditation
            </label>
            <select
              id="ward-calc-facility"
              value={value.facility}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, facility: e.target.value }))
              }
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:ring-2 focus:ring-blue-600 outline-none"
            >
              <option value="NABH">NABH</option>
              <option value="NON-NABH">Non-NABH</option>
            </select>
          </div>
        </div>

        <div className="mt-5 pt-4 border-t border-slate-200 flex items-center justify-between flex-wrap gap-3">
          <div>
            <div className="text-xs text-slate-500">Computed Ward Entitlement</div>
            <div
              className={`font-display font-bold text-lg ${
                value.wardOverride ? 'text-amber-700' : 'text-blue-800'
              }`}
            >
              {activeWardDisplay}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <label
              htmlFor="ward-calc-override"
              className="text-xs font-medium text-slate-600 whitespace-nowrap"
            >
              Manual Override:
            </label>
            <select
              id="ward-calc-override"
              value={value.wardOverride}
              onChange={(e) => handleOverrideChange(e.target.value)}
              className="px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white focus:ring-2 focus:ring-blue-600 outline-none"
            >
              <option value="">Use Auto</option>
              <option value="GENERAL WARD">General Ward</option>
              <option value="SEMI PRIVATE WARD">Semi-Private Ward</option>
              <option value="PRIVATE WARD">Private Ward</option>
            </select>
          </div>
        </div>
      </section>

      <section className="bg-white rounded-xl border border-slate-200 p-5 text-xs text-slate-600">
        <div className="font-semibold text-slate-800 mb-2">Configured CGHS Ward Pay Slabs</div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 tabular-nums">
          <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
            <div className="text-slate-500">General Ward</div>
            <div className="font-semibold text-slate-900 mt-0.5">Up to {inr(config.slab1)}</div>
          </div>
          <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
            <div className="text-slate-500">Semi-Private Ward</div>
            <div className="font-semibold text-slate-900 mt-0.5">
              {inr(config.slab1 + 1)} – {inr(config.slab2)}
            </div>
          </div>
          <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
            <div className="text-slate-500">Private Ward</div>
            <div className="font-semibold text-slate-900 mt-0.5">Above {inr(config.slab2)}</div>
          </div>
        </div>
      </section>
    </div>
  );
}
