import React, { useRef, useState } from 'react';
import { Database, Download, FileSpreadsheet, Trash2, Upload } from 'lucide-react';
import { CghsRate, ImportHistoryEntry } from '../types/cghs';
import { exportMasterExcel, parseMasterExcelBuffer } from '../utils/calculations';

interface MasterImportPageProps {
  cghsMaster: CghsRate[];
  importHistory: ImportHistoryEntry[];
  currentUsername: string;
  onImportMaster: (records: CghsRate[], fileName: string, skippedHeaders: number) => void;
  onClearMaster: () => void;
  onLogAudit: (action: string, details: string) => void;
  onToast: (msg: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
}

export function MasterImportPage({
  cghsMaster,
  importHistory,
  onImportMaster,
  onClearMaster,
  onLogAudit,
  onToast,
}: MasterImportPageProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const processFile = async (file: File) => {
    setErrorMsg(null);
    setStatusMsg(`Reading ${file.name}...`);
    try {
      const buffer = await file.arrayBuffer();
      const { imported, skippedHeaders } = parseMasterExcelBuffer(buffer, file.name);
      onImportMaster(imported, file.name, skippedHeaders);
      setStatusMsg(
        `Imported ${imported.length.toLocaleString('en-IN')} valid records (skipped ${skippedHeaders} header rows).`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to parse Excel file';
      setErrorMsg(msg);
      setStatusMsg(null);
      onToast('Import failed: ' + msg, 'error');
    }
  };

  const handleBackup = () => {
    if (cghsMaster.length === 0) {
      onToast('No master data to export.', 'warning');
      return;
    }
    exportMasterExcel(cghsMaster);
    onLogAudit('MASTER_EXPORT', 'Downloaded CGHS master DB backup');
    onToast('Master DB exported.', 'success');
  };

  const handleClear = () => {
    if (cghsMaster.length === 0) return;
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    setConfirmClear(false);
    onClearMaster();
  };

  const generalCount = cghsMaster.filter((r) => r.ward === 'GENERAL WARD').length;
  const semiCount = cghsMaster.filter((r) => r.ward === 'SEMI PRIVATE WARD').length;
  const privateCount = cghsMaster.filter((r) => r.ward === 'PRIVATE WARD').length;
  const lastImport = importHistory[0];

  return (
    <div className="space-y-6">
      <div className="grid md:grid-cols-2 gap-6">
        <div className="bg-white rounded-xl border border-slate-200 p-6">
          <h3 className="font-display font-bold text-slate-900 mb-2 flex items-center gap-2">
            <FileSpreadsheet className="w-5 h-5 text-emerald-700" />
            <span>Import CGHS Master Excel</span>
          </h3>
          <p className="text-sm text-slate-600 mb-4">
            Upload <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded">MASTER LIST.xlsx</code> to update procedure rates.
          </p>

          <div
            onClick={() => fileInputRef.current?.click()}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              const file = e.dataTransfer.files?.[0];
              if (file) processFile(file);
            }}
            className={`border-2 border-dashed rounded-xl p-8 text-center cursor-pointer transition-colors ${
              dragOver
                ? 'border-blue-600 bg-blue-50'
                : 'border-slate-300 hover:border-slate-400 bg-slate-50/50'
            }`}
          >
            <Upload className="w-10 h-10 text-emerald-600 mx-auto mb-3" />
            <div className="font-medium text-sm text-slate-800">
              Drop MASTER LIST.xlsx here or click to browse
            </div>
            <div className="text-xs text-slate-500 mt-1">Supports .xlsx and .xls</div>
            <input
              ref={fileInputRef}
              type="file"
              accept=".xlsx,.xls"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) processFile(file);
                e.target.value = '';
              }}
            />
          </div>

          {statusMsg && (
            <div className="mt-4 bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs p-3 rounded-lg">
              {statusMsg}
            </div>
          )}
          {errorMsg && (
            <div className="mt-4 bg-red-50 border border-red-200 text-red-800 text-xs p-3 rounded-lg">
              {errorMsg}
            </div>
          )}
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-6">
          <h3 className="font-display font-bold text-slate-900 mb-4 flex items-center gap-2">
            <Database className="w-5 h-5 text-blue-700" />
            <span>Database Status</span>
          </h3>

          <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg text-sm">
            <div className="flex justify-between px-4 py-2.5">
              <span className="text-slate-600">Total Records</span>
              <span className="font-bold text-slate-900 tabular-nums">
                {cghsMaster.length.toLocaleString('en-IN')}
              </span>
            </div>
            <div className="flex justify-between px-4 py-2.5">
              <span className="text-slate-600">General Ward</span>
              <span className="font-semibold text-slate-800 tabular-nums">
                {generalCount.toLocaleString('en-IN')}
              </span>
            </div>
            <div className="flex justify-between px-4 py-2.5">
              <span className="text-slate-600">Semi-Private Ward</span>
              <span className="font-semibold text-slate-800 tabular-nums">
                {semiCount.toLocaleString('en-IN')}
              </span>
            </div>
            <div className="flex justify-between px-4 py-2.5">
              <span className="text-slate-600">Private Ward</span>
              <span className="font-semibold text-slate-800 tabular-nums">
                {privateCount.toLocaleString('en-IN')}
              </span>
            </div>
            <div className="flex justify-between px-4 py-2.5">
              <span className="text-slate-600">Last Import</span>
              <span className="font-medium text-slate-800 text-xs tabular-nums">
                {lastImport ? new Date(lastImport.date).toLocaleString('en-IN') : 'Never'}
              </span>
            </div>
          </div>

          <div className="mt-4 flex gap-2">
            <button
              type="button"
              onClick={handleBackup}
              className="flex-1 bg-blue-700 hover:bg-blue-800 text-white py-2 px-3 rounded-lg text-sm font-medium flex items-center justify-center gap-1.5"
            >
              <Download className="w-4 h-4" />
              <span>Backup DB</span>
            </button>
            <button
              type="button"
              onClick={handleClear}
              onBlur={() => setConfirmClear(false)}
              className={`flex-1 text-white py-2 px-3 rounded-lg text-sm font-medium flex items-center justify-center gap-1.5 ${
                confirmClear ? 'bg-red-800 hover:bg-red-900' : 'bg-red-600 hover:bg-red-700'
              }`}
            >
              <Trash2 className="w-4 h-4" />
              <span>{confirmClear ? 'Confirm Clear DB' : 'Clear DB'}</span>
            </button>
          </div>
        </div>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200">
          <h3 className="font-display font-bold text-slate-900 text-base">Import History</h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-slate-600 text-xs font-semibold border-b border-slate-200">
              <tr>
                <th className="px-4 py-2.5 text-left">Date</th>
                <th className="px-4 py-2.5 text-left">File Name</th>
                <th className="px-4 py-2.5 text-right">Records</th>
                <th className="px-4 py-2.5 text-left">Imported By</th>
                <th className="px-4 py-2.5 text-left">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {importHistory.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-slate-400">
                    No imports recorded yet.
                  </td>
                </tr>
              ) : (
                importHistory.map((h, idx) => (
                  <tr key={`${h.date}-${idx}`} className="hover:bg-slate-50">
                    <td className="px-4 py-2.5 text-xs tabular-nums text-slate-600">
                      {new Date(h.date).toLocaleString('en-IN')}
                    </td>
                    <td className="px-4 py-2.5 text-slate-900">{h.fileName}</td>
                    <td className="px-4 py-2.5 text-right font-semibold tabular-nums">
                      {h.records.toLocaleString('en-IN')}
                    </td>
                    <td className="px-4 py-2.5 text-xs font-mono text-slate-600">{h.user}</td>
                    <td className="px-4 py-2.5 text-xs font-medium text-emerald-700">
                      {h.status}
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
