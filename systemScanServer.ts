import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import type { Express, Request, Response } from 'express';
import {
  isSupabaseConfiguredOnServer,
  verifySupabaseSessionIfConfigured,
} from './supabaseServer.ts';

const execFileAsync = promisify(execFile);

export interface SystemScannerDevice {
  id: string;
  name: string;
  manufacturer: string;
  backend: 'windows-wia' | 'linux-sane';
}

const MAX_SCAN_BYTES = 20 * 1024 * 1024;
const ALLOWED_DPIS = new Set([150, 200, 300]);
const ALLOWED_COLOR_MODES = new Set(['color', 'grayscale', 'bw']);

// Static PowerShell scripts encoded as UTF-16LE base64 (zero untrusted string interpolation)
const WIN_LIST_WIA_SCRIPT = `
$ErrorActionPreference = 'Stop'
$dm = New-Object -ComObject WIA.DeviceManager
$out = @()
foreach ($info in $dm.DeviceInfos) {
  if ($info.Type -eq 1) {
    $name = ''
    $mfg = ''
    try { $name = [string]$info.Properties('Name').Value } catch {}
    try { $mfg = [string]$info.Properties('Manufacturer').Value } catch {}
    if (-not $name) { $name = 'System WIA Scanner' }
    $out += [PSCustomObject]@{
      id = [string]$info.DeviceID
      name = $name
      manufacturer = $mfg
    }
  }
}
if ($out.Count -eq 0) {
  Write-Output '[]'
} else {
  $out | ConvertTo-Json -Compress
}
`;

const WIN_SCAN_WIA_SCRIPT = `
$ErrorActionPreference = 'Stop'
$targetId = $env:CGHS_SCAN_DEVICE_ID
$dpi = [int]$env:CGHS_SCAN_DPI
$intent = [int]$env:CGHS_SCAN_INTENT
$outPath = $env:CGHS_SCAN_OUT
if (-not $targetId -or -not $outPath) { throw 'Missing scan parameters.' }

$dm = New-Object -ComObject WIA.DeviceManager
$matchedInfo = $null
foreach ($info in $dm.DeviceInfos) {
  if ($info.Type -eq 1 -and [string]$info.DeviceID -eq $targetId) {
    $matchedInfo = $info
    break
  }
}
if ($null -eq $matchedInfo) {
  throw 'Selected scanner device is no longer connected.'
}

$device = $matchedInfo.Connect()
$item = $device.Items(1)
try { $item.Properties('6146').Value = $intent } catch {}
try { $item.Properties('6147').Value = $dpi } catch {}
try { $item.Properties('6148').Value = $dpi } catch {}

# WIA PNG format GUID
$wiaPngFormat = '{B96B3CAE-0728-11D3-9D7B-0000F81EF32E}'
$img = $null
try {
  $img = $item.Transfer($wiaPngFormat)
} catch {
  $img = $item.Transfer()
}
if ($null -eq $img) {
  throw 'Scanner returned empty image data.'
}
if (Test-Path $outPath) { Remove-Item -Force $outPath }
$img.SaveFile($outPath)
`;

function toEncodedPs(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function detectImageMime(buffer: Buffer): 'image/png' | 'image/jpeg' | null {
  if (buffer.length >= 8) {
    const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (pngSig.every((b, idx) => buffer[idx] === b)) return 'image/png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  return null;
}

export function attachSystemScannerServer(app: Express) {
  const discoveredDevices = new Map<string, SystemScannerDevice>();

  async function enumerateScanners(): Promise<{
    platform: string;
    isCloudHosted: boolean;
    driverAvailable: boolean;
    driverName: string;
    devices: SystemScannerDevice[];
    hint: string;
  }> {
    const platform = process.platform;
    const isCloudHosted = Boolean(process.env.K_SERVICE || process.env.CLOUD_RUN_JOB);

    if (platform === 'win32') {
      try {
        const { stdout } = await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-EncodedCommand', toEncodedPs(WIN_LIST_WIA_SCRIPT)],
          { timeout: 15000, windowsHide: true }
        );
        const trimmed = (stdout || '[]').trim() || '[]';
        const parsed = JSON.parse(trimmed) as
          | { id?: string; name?: string; manufacturer?: string }
          | Array<{ id?: string; name?: string; manufacturer?: string }>;
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        const devices: SystemScannerDevice[] = arr
          .filter((d) => Boolean(d?.id))
          .map((d) => ({
            id: String(d.id),
            name: String(d.name || 'Windows WIA Scanner'),
            manufacturer: String(d.manufacturer || ''),
            backend: 'windows-wia' as const,
          }));

        discoveredDevices.clear();
        for (const dev of devices) discoveredDevices.set(dev.id, dev);

        return {
          platform,
          isCloudHosted,
          driverAvailable: true,
          driverName: 'Windows WIA (USB & Wi-Fi Printers)',
          devices,
          hint:
            devices.length > 0
              ? `Found ${devices.length} connected scanner(s). Place bill on flatbed/feeder and click Scan Page.`
              : 'No WIA scanner detected on this Windows PC. Ensure printer is powered on and connected via USB/Wi-Fi, or import a scanned file below.',
        };
      } catch (err) {
        console.error('Windows WIA enumeration failed:', err);
        return {
          platform,
          isCloudHosted,
          driverAvailable: false,
          driverName: 'Windows WIA',
          devices: [],
          hint: 'Unable to query Windows WIA scanners. You can still import scanned bills or use a USB document camera below.',
        };
      }
    }

    if (platform === 'linux') {
      try {
        const { stdout } = await execFileAsync(
          'scanimage',
          ['-f', '%d|%v %m%n'],
          { timeout: 10000 }
        );
        const devices: SystemScannerDevice[] = (stdout || '')
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => {
            const sep = line.indexOf('|');
            if (sep === -1) {
              return { id: line, name: line, manufacturer: '', backend: 'linux-sane' as const };
            }
            const id = line.slice(0, sep).trim();
            const label = line.slice(sep + 1).trim();
            return {
              id,
              name: label || id,
              manufacturer: '',
              backend: 'linux-sane' as const,
            };
          })
          .filter((d) => d.id.length > 0 && !d.id.startsWith('-'));

        discoveredDevices.clear();
        for (const dev of devices) discoveredDevices.set(dev.id, dev);

        return {
          platform,
          isCloudHosted,
          driverAvailable: true,
          driverName: 'SANE / AirScan',
          devices,
          hint: isCloudHosted
            ? 'App is running on the cloud server, so USB/Wi-Fi printers plugged into your local PC cannot be accessed directly from the cloud. Run locally on your PC for direct hardware scan, or import printer scan files / use USB document camera below.'
            : devices.length > 0
              ? `Found ${devices.length} SANE scanner(s). Place bill on scanner and click Scan Page.`
              : 'No physical SANE scanner detected on this Linux system. Connect a scanner or import scanned files below.',
        };
      } catch {
        return {
          platform,
          isCloudHosted,
          driverAvailable: false,
          driverName: 'SANE',
          devices: [],
          hint: isCloudHosted
            ? 'App is running in the cloud sandbox — direct USB/Wi-Fi printer scanning works when running locally on your PC. You can import files from your printer scan folder or use a connected USB camera right here.'
            : 'Scanner utility (SANE scanimage) is not installed on this machine. Import files from your printer scan folder or use a connected USB camera below.',
        };
      }
    }

    // macOS / other platforms
    return {
      platform,
      isCloudHosted,
      driverAvailable: false,
      driverName: platform === 'darwin' ? 'macOS Image Capture' : platform,
      devices: [],
      hint: 'Direct driver bridge is built-in for local Windows WIA & Linux SANE. On macOS, scan via Image Capture / Preview and import the file below, or capture with a connected camera.',
    };
  }

  app.get('/api/system-scanner/devices', verifySupabaseSessionIfConfigured, async (_req: Request, res: Response) => {
    const result = await enumerateScanners();
    res.json(result);
  });

  app.post('/api/system-scanner/scan', verifySupabaseSessionIfConfigured, async (req: Request, res: Response) => {
    const { username, deviceId, dpi, colorMode } = req.body as {
      username?: string;
      deviceId?: string;
      dpi?: number;
      colorMode?: string;
    };

    const sbUser = (req as { sbAuth?: { profile?: { username?: string } } }).sbAuth?.profile?.username;
    const actorUsername = isSupabaseConfiguredOnServer()
      ? String(sbUser || '').trim()
      : String(username || '').trim();

    if (!actorUsername) {
      res.status(401).json({ error: 'Authenticated user session is required to scan.' });
      return;
    }

    const cleanDeviceId = String(deviceId || '').trim();
    const device = discoveredDevices.get(cleanDeviceId);
    if (!device) {
      res.status(400).json({
        error: 'Selected scanner was not found in active system devices. Click Refresh Scanners and try again.',
      });
      return;
    }

    const numericDpi = Number(dpi) || 200;
    const safeDpi = ALLOWED_DPIS.has(numericDpi) ? numericDpi : 200;
    const cleanMode = String(colorMode || 'color').toLowerCase();
    const safeMode = ALLOWED_COLOR_MODES.has(cleanMode) ? cleanMode : 'color';

    const tmpBase = path.resolve(os.tmpdir());
    const tempOutPath = path.resolve(tmpBase, `cghs-scan-${crypto.randomUUID()}.png`);
    if (!tempOutPath.startsWith(tmpBase + path.sep)) {
      res.status(500).json({ error: 'Invalid temporary scan output path.' });
      return;
    }

    try {
      if (device.backend === 'windows-wia') {
        const intentMap: Record<string, string> = {
          color: '1',
          grayscale: '2',
          bw: '4',
        };
        await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-EncodedCommand', toEncodedPs(WIN_SCAN_WIA_SCRIPT)],
          {
            timeout: 60000,
            windowsHide: true,
            env: {
              ...process.env,
              CGHS_SCAN_DEVICE_ID: device.id,
              CGHS_SCAN_DPI: String(safeDpi),
              CGHS_SCAN_INTENT: intentMap[safeMode] || '1',
              CGHS_SCAN_OUT: tempOutPath,
            },
          }
        );
      } else {
        const saneModeMap: Record<string, string> = {
          color: 'Color',
          grayscale: 'Gray',
          bw: 'Lineart',
        };
        await execFileAsync(
          'scanimage',
          [
            '--device-name',
            device.id,
            '--resolution',
            String(safeDpi),
            '--mode',
            saneModeMap[safeMode] || 'Color',
            '--format=png',
            '-o',
            tempOutPath,
          ],
          { timeout: 60000 }
        );
      }

      const fileBuf = await fs.readFile(tempOutPath);
      if (fileBuf.length === 0) {
        res.status(502).json({ error: 'Scanner produced an empty file. Check paper placement.' });
        return;
      }
      if (fileBuf.length > MAX_SCAN_BYTES) {
        res.status(413).json({ error: 'Scanned page exceeds 20 MB limit. Try 150 or 200 DPI.' });
        return;
      }

      const mime = detectImageMime(fileBuf);
      if (!mime) {
        res.status(502).json({ error: 'Scanner output was not a valid PNG or JPEG image.' });
        return;
      }

      const ext = mime === 'image/png' ? 'png' : 'jpg';
      const safeStamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const docName = `Printer_Scan_${safeStamp}.${ext}`;
      const dataUrl = `data:${mime};base64,${fileBuf.toString('base64')}`;

      res.json({
        ok: true,
        document: {
          id: `pscan-${crypto.randomUUID()}`,
          name: docName,
          type: mime,
          size: fileBuf.length,
          dataUrl,
          deviceName: device.name,
          dpi: safeDpi,
          colorMode: safeMode,
        },
      });
    } catch (err) {
      console.error('Printer scan failed:', err);
      res.status(500).json({
        error: 'Printer scan failed. Check scanner connection and try again.',
      });
    } finally {
      await fs.unlink(tempOutPath).catch(() => {});
    }
  });
}
