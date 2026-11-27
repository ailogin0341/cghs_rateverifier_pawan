import React, { useMemo, useState } from 'react';
import { CghsRate } from '../types/cghs';
import { formatRate } from '../utils/calculations';

interface RateMasterPageProps {
  cghsMaster: CghsRate[];
}

export function RateMasterPage({ cghsMaster }: RateMasterPageProps) {
  const [code, setCode] = useState('');
  const [proc, setProc] = useState('');
  const [spec, setSpec] = useState('');
  const [tier, setTier] = useState('');
  const [ward, setWard] = useState('');

  const filtered = useMemo(() => {
    const c = code.toLowerCase();
    const p = proc.toLowerCase();
    const s = spec.toLowerCase();
    return cghsMaster.filter((r) => {
      if (c && !String(r.cghs_code || '').toLowerCase().includes(c)) return false;
      if (p && !String(r.procedure_name || '').toLowerCase().includes(p)) return false;
      if (s && !String(r.speciality_classification || '').toLowerCase().includes(s))
        return false;
      if (tier && r.tier !== tier) return false;
      if (ward && r.ward !== ward) return false;
      return true;
    });
  }, [cghsMaster, code, proc, spec, tier, ward]);

  const visible = filtered.slice(0, 500);

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-xl border border-slate-200 p-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          <input
            type="text"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="CGHS Code"
            className="px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
          />
          <input
            type="text"
            value={proc}
            onChange={(e) => setProc(e.target.value)}
            placeholder="Procedure Name"
            className="px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
          />
          <input
            type="text"
            value={spec}
            onChange={(e) => setSpec(e.target.value)}
            placeholder="Speciality"
            className="px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
          />
          <select
            value={tier}
            onChange={(e) => setTier(e.target.value)}
            className="px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
          >
            <option value="">All Tiers</option>
            <option value="TIER I">TIER I</option>
            <option value="TIER II">TIER II</option>
            <option value="TIER III">TIER III</option>
          </select>
          <select
            value={ward}
            onChange={(e) => setWard(e.target.value)}
            className="px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
          >
            <option value="">All Wards</option>
            <option value="GENERAL WARD">GENERAL WARD</option>
            <option value="SEMI PRIVATE WARD">SEMI PRIVATE WARD</option>
            <option value="PRIVATE WARD">PRIVATE WARD</option>
          </select>
        </div>

        <div className="mt-3 text-xs text-slate-500 tabular-nums">
          Showing <span className="font-semibold text-slate-800">{visible.length}</span> of{' '}
          <span className="font-semibold text-slate-800">
            {filtered.length.toLocaleString('en-IN')}
          </span>{' '}
          matching records ({cghsMaster.length.toLocaleString('en-IN')} total loaded)
        </div>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
        <div className="overflow-auto max-h-[600px]">
          <table className="w-full text-sm">
            <thead className="bg-slate-900 text-white text-xs font-semibold sticky top-0">
              <tr>
                <th className="px-3 py-2.5 text-left">SNo</th>
                <th className="px-3 py-2.5 text-left">Procedure Name</th>
                <th className="px-3 py-2.5 text-left">Speciality</th>
                <th className="px-3 py-2.5 text-left">Tier</th>
                <th className="px-3 py-2.5 text-left">Facility</th>
                <th className="px-3 py-2.5 text-left">Ward</th>
                <th className="px-3 py-2.5 text-left">CGHS Code</th>
                <th className="px-3 py-2.5 text-right">Rate (₹)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {cghsMaster.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-10 text-center text-slate-400">
                    No CGHS master data loaded. Administrators can upload MASTER LIST.xlsx in Import Master.
                  </td>
                </tr>
              ) : visible.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-10 text-center text-slate-400">
                    No records match the current filters.
                  </td>
                </tr>
              ) : (
                visible.map((r) => (
                  <tr key={r.id} className="hover:bg-slate-50">
                    <td className="px-3 py-2 text-xs text-slate-500 tabular-nums">{r.sno}</td>
                    <td className="px-3 py-2 text-slate-900">{r.procedure_name}</td>
                    <td className="px-3 py-2 text-xs text-slate-600">
                      {r.speciality_classification}
                    </td>
                    <td className="px-3 py-2 text-xs font-medium text-blue-700">{r.tier}</td>
                    <td className="px-3 py-2 text-xs text-slate-600">{r.facility}</td>
                    <td className="px-3 py-2 text-xs text-slate-600">{r.ward}</td>
                    <td className="px-3 py-2 text-xs font-mono text-slate-800">{r.cghs_code}</td>
                    <td className="px-3 py-2 text-right font-semibold tabular-nums text-emerald-700">
                      {formatRate(r.rate)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
