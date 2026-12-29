import os from 'node:os';

export type GpuVendor = 'nvidia' | 'amd' | 'intel' | 'other';
export type DiskKind = 'nvme' | 'ssd' | 'hdd' | 'unknown';
export type Hardware = {
  gpus: { name: string; vendor: GpuVendor; vramTotalMb?: number; vramFreeMb?: number }[];
  ramTotalMb: number;
  ramFreeMb: number;
  cpuCores: number;
  disks: { mount: string; kind: DiskKind; freeBytes: number }[];
};

/** Runs an external command. Resolves `{ code, stdout }`; it may also reject (missing binary). The CALLER owns the timeout (kill the child after N seconds and resolve/reject): nothing here waits on a clock. */
export type RunCommand = (cmd: string, args: string[]) => Promise<{ code: number; stdout: string }>;

export const NVIDIA_SMI_ARGS = ['--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits'];
export const VIDEO_CONTROLLERS_COMMAND = 'Get-CimInstance Win32_VideoController | Select Name,AdapterCompatibility | ConvertTo-Json -Compress';
/**
 * Joins each lettered volume (Get-Volume: DriveLetter, SizeRemaining) with its physical disk (Get-Partition -> Get-Disk -> Get-PhysicalDisk: MediaType, BusType).
 * Run once on the reference PC (10/12/2026): C (NVMe) and D (RAID controller, SSD) resolved; E and F came back with empty MediaType/BusType (-> 'unknown').
 * NOT run on a multi-disk RAID / Storage Spaces machine: a pooled volume may map to several physical disks (we take the first) or none (-> 'unknown').
 */
export const DISKS_COMMAND =
  'Get-Volume | Where-Object { $_.DriveLetter } | ForEach-Object { $l = $_.DriveLetter; $d = $null; try { $d = Get-Partition -DriveLetter $l -ErrorAction Stop | Get-Disk -ErrorAction Stop | Get-PhysicalDisk -ErrorAction Stop | Select-Object -First 1 } catch {}; [pscustomobject]@{ DriveLetter = [string]$l; SizeRemaining = [int64]$_.SizeRemaining; MediaType = [string]$d.MediaType; BusType = [string]$d.BusType } } | ConvertTo-Json -Compress';

const vendorOf = (s: string): GpuVendor => (/nvidia/i.test(s) ? 'nvidia' : /\bamd\b|advanced micro|radeon|\bati\b/i.test(s) ? 'amd' : /intel/i.test(s) ? 'intel' : 'other');
const num = (s: string | undefined): number | undefined => (s !== undefined && /^\d+$/.test(s.trim()) ? Number(s.trim()) : undefined);

/** One GPU per line `name, total, free` (MiB, no units). Names may contain commas, so the two last fields are the numbers. Non-numeric fields ("[N/A]") drop the numbers, keep the GPU. Error text yields []. */
export function parseNvidiaSmi(csv: string): Hardware['gpus'] {
  const gpus: Hardware['gpus'] = [];
  for (const line of csv.split(/\r?\n/)) {
    const parts = line.split(',').map((p) => p.trim());
    if (parts.length < 3) continue;
    const free = num(parts.at(-1));
    const total = num(parts.at(-2));
    const name = parts.slice(0, -2).join(', ');
    if (!/nvidia/i.test(name) && total === undefined) continue;
    if (name === '') continue;
    gpus.push(total !== undefined && free !== undefined ? { name, vendor: 'nvidia', vramTotalMb: total, vramFreeMb: free } : { name, vendor: 'nvidia' });
  }
  return gpus;
}

function jsonRows(json: string): Record<string, unknown>[] {
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return [];
  }
  const rows = Array.isArray(v) ? v : [v]; // ConvertTo-Json emits a bare object for a single row
  return rows.filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null && !Array.isArray(r));
}

/** `Get-CimInstance Win32_VideoController | Select Name,AdapterCompatibility | ConvertTo-Json`: name and vendor only (WMI's AdapterRAM is a 32-bit field, wrong above 4 GB, so it is not read). */
export function parseVideoControllers(json: string): Hardware['gpus'] {
  const gpus: Hardware['gpus'] = [];
  for (const r of jsonRows(json)) {
    const name = typeof r.Name === 'string' ? r.Name.trim() : '';
    if (name === '') continue;
    const maker = typeof r.AdapterCompatibility === 'string' ? r.AdapterCompatibility : '';
    gpus.push({ name, vendor: vendorOf(`${name} ${maker}`) });
  }
  return gpus;
}

const diskKind = (media: string, bus: string): DiskKind => (/nvme/i.test(bus) ? 'nvme' : /^ssd$/i.test(media) ? 'ssd' : /^hdd$/i.test(media) ? 'hdd' : 'unknown');

/** Output of DISKS_COMMAND. MediaType/BusType that are empty, numeric codes or "Unspecified" give 'unknown' (never guessed). */
export function parseDisks(json: string): Hardware['disks'] {
  const disks: Hardware['disks'] = [];
  for (const r of jsonRows(json)) {
    const letter = typeof r.DriveLetter === 'string' ? r.DriveLetter.trim() : '';
    if (!/^[A-Za-z]$/.test(letter) || typeof r.SizeRemaining !== 'number' || !Number.isFinite(r.SizeRemaining)) continue;
    disks.push({ mount: `${letter.toUpperCase()}:\\`, kind: diskKind(typeof r.MediaType === 'string' ? r.MediaType : '', typeof r.BusType === 'string' ? r.BusType : ''), freeBytes: r.SizeRemaining });
  }
  return disks;
}

const POWERSHELL = (command: string): [string, string[]] => ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]];

/** A failing, rejecting or non-zero command gives '' — never throws. */
async function out(run: RunCommand, cmd: string, args: string[]): Promise<string> {
  try {
    const r = await run(cmd, args);
    return r.code === 0 ? r.stdout : '';
  } catch {
    return '';
  }
}

/**
 * RAM and cores from node:os; GPUs and disks through the injected `run` (so tests need no real machine). Never throws:
 * without nvidia-smi the GPUs come from Win32_VideoController (no VRAM numbers); without disk info the list is empty.
 * Timeouts are the caller's job (wrap `run`): a hung command would hang this call.
 */
export async function detectHardware(run: RunCommand): Promise<Hardware> {
  const smi = parseNvidiaSmi(await out(run, 'nvidia-smi', NVIDIA_SMI_ARGS));
  const gpus = smi.length > 0 ? smi : parseVideoControllers(await out(run, ...POWERSHELL(VIDEO_CONTROLLERS_COMMAND)));
  const disks = parseDisks(await out(run, ...POWERSHELL(DISKS_COMMAND)));
  return { gpus, ramTotalMb: Math.round(os.totalmem() / 1048576), ramFreeMb: Math.round(os.freemem() / 1048576), cpuCores: os.cpus().length, disks };
}
