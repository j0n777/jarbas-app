import { describe, expect, it } from 'vitest';
import { DISKS_COMMAND, detectHardware, parseDisks, parseNvidiaSmi, parseVideoControllers } from '../../../src/main/local-model/hardware';

// Real samples captured on the reference PC (10/12/2026), except where marked.
const NVIDIA_REF = 'NVIDIA GeForce GTX 1080, 8192, 6784\n';
const VIDEO_REF = '{"Name":"NVIDIA GeForce GTX 1080","AdapterCompatibility":"NVIDIA"}';
const DISKS_REF =
  '[{"DriveLetter":"C","SizeRemaining":40143024128,"MediaType":"SSD","BusType":"NVMe"},{"DriveLetter":"E","SizeRemaining":143602499584,"MediaType":"","BusType":""},{"DriveLetter":"F","SizeRemaining":183787397120,"MediaType":"","BusType":""},{"DriveLetter":"D","SizeRemaining":43277058048,"MediaType":"SSD","BusType":"RAID"}]';

describe('parseNvidiaSmi', () => {
  it('reads name, total and free MiB (real sample)', () => {
    expect(parseNvidiaSmi(NVIDIA_REF)).toEqual([{ name: 'NVIDIA GeForce GTX 1080', vendor: 'nvidia', vramTotalMb: 8192, vramFreeMb: 6784 }]);
  });
  it('reads several GPUs and CRLF line endings', () => {
    const out = parseNvidiaSmi('NVIDIA GeForce RTX 4090, 24564, 23000\r\nNVIDIA GeForce RTX 3060, 12288, 100\r\n');
    expect(out.map((g) => [g.name, g.vramTotalMb, g.vramFreeMb])).toEqual([['NVIDIA GeForce RTX 4090', 24564, 23000], ['NVIDIA GeForce RTX 3060', 12288, 100]]);
  });
  it('keeps a name that contains a comma', () => {
    expect(parseNvidiaSmi('NVIDIA RTX A2000, 12GB edition, 12282, 11000')).toEqual([{ name: 'NVIDIA RTX A2000, 12GB edition', vendor: 'nvidia', vramTotalMb: 12282, vramFreeMb: 11000 }]);
  });
  it('keeps the GPU without numbers when a field is [N/A] (shared-memory or odd driver)', () => {
    expect(parseNvidiaSmi('NVIDIA T400, [N/A], [N/A]')).toEqual([{ name: 'NVIDIA T400', vendor: 'nvidia' }]);
  });
  it('returns [] for empty output, a localized error line or a missing tool message', () => {
    expect(parseNvidiaSmi('')).toEqual([]);
    expect(parseNvidiaSmi('   \n')).toEqual([]);
    expect(parseNvidiaSmi('NVIDIA-SMI não pôde se comunicar com o driver NVIDIA. Verifique se o driver está instalado.')).toEqual([]);
    expect(parseNvidiaSmi("'nvidia-smi' não é reconhecido como um comando interno")).toEqual([]);
  });
});

describe('parseVideoControllers', () => {
  it('maps a single object (ConvertTo-Json of one adapter) — real sample', () => {
    expect(parseVideoControllers(VIDEO_REF)).toEqual([{ name: 'NVIDIA GeForce GTX 1080', vendor: 'nvidia' }]);
  });
  it('maps an array and every vendor by name or manufacturer', () => {
    const json = JSON.stringify([
      { Name: 'AMD Radeon RX 6600', AdapterCompatibility: 'Advanced Micro Devices, Inc.' },
      { Name: 'Intel(R) UHD Graphics 630', AdapterCompatibility: 'Intel Corporation' },
      { Name: 'Microsoft Basic Display Adapter', AdapterCompatibility: 'Microsoft' },
      { Name: 'NVIDIA GeForce RTX 3060', AdapterCompatibility: 'NVIDIA' },
    ]);
    expect(parseVideoControllers(json).map((g) => g.vendor)).toEqual(['amd', 'intel', 'other', 'nvidia']);
  });
  it('skips entries without a name and tolerates a missing manufacturer', () => {
    expect(parseVideoControllers(JSON.stringify([{ Name: null }, { Name: 'AMD Radeon Graphics' }]))).toEqual([{ name: 'AMD Radeon Graphics', vendor: 'amd' }]);
  });
  it('returns [] for empty, invalid or non-object JSON', () => {
    expect(parseVideoControllers('')).toEqual([]);
    expect(parseVideoControllers('Get-CimInstance : acesso negado')).toEqual([]);
    expect(parseVideoControllers('42')).toEqual([]);
    expect(parseVideoControllers('null')).toEqual([]);
  });
});

describe('parseDisks', () => {
  it('maps the real sample: NVMe, RAID SSD as ssd, unmapped volumes as unknown', () => {
    expect(parseDisks(DISKS_REF)).toEqual([
      { mount: 'C:\\', kind: 'nvme', freeBytes: 40143024128 },
      { mount: 'E:\\', kind: 'unknown', freeBytes: 143602499584 },
      { mount: 'F:\\', kind: 'unknown', freeBytes: 183787397120 },
      { mount: 'D:\\', kind: 'ssd', freeBytes: 43277058048 },
    ]);
  });
  it('maps HDD, a single object, and a lower-case drive letter', () => {
    expect(parseDisks('{"DriveLetter":"g","SizeRemaining":500,"MediaType":"HDD","BusType":"SATA"}')).toEqual([{ mount: 'G:\\', kind: 'hdd', freeBytes: 500 }]);
  });
  it('treats numeric MediaType/BusType codes as unknown (not guessed)', () => {
    expect(parseDisks('[{"DriveLetter":"C","SizeRemaining":1,"MediaType":4,"BusType":17}]')[0]?.kind).toBe('unknown');
  });
  it('skips entries without a letter or a usable size', () => {
    expect(parseDisks(JSON.stringify([{ DriveLetter: '', SizeRemaining: 5 }, { DriveLetter: 'C', SizeRemaining: null }, { DriveLetter: 'D', SizeRemaining: 7 }]))).toEqual([{ mount: 'D:\\', kind: 'unknown', freeBytes: 7 }]);
  });
  it('returns [] for empty, invalid JSON or an error text', () => {
    expect(parseDisks('')).toEqual([]);
    expect(parseDisks('Get-Volume : Acesso negado')).toEqual([]);
  });
  it('exports the PowerShell command and it joins volumes with physical disks', () => {
    expect(DISKS_COMMAND).toContain('Get-Volume');
    expect(DISKS_COMMAND).toContain('Get-PhysicalDisk');
    expect(DISKS_COMMAND).toContain('ConvertTo-Json');
  });
});

type Run = (cmd: string, args: string[]) => Promise<{ code: number; stdout: string }>;
const ok = (stdout: string) => ({ code: 0, stdout });
const isSmi = (cmd: string) => /nvidia-smi/.test(cmd);
const psText = (args: string[]) => args.join(' ');

describe('detectHardware', () => {
  it('assembles the reference PC; RAM and cores come from node:os', async () => {
    const calls: string[] = [];
    const run: Run = async (cmd, args) => {
      calls.push(cmd);
      if (isSmi(cmd)) return ok(NVIDIA_REF);
      if (psText(args).includes('Win32_VideoController')) return ok(VIDEO_REF);
      if (psText(args).includes('Get-PhysicalDisk')) return ok(DISKS_REF);
      return { code: 1, stdout: '' };
    };
    const hw = await detectHardware(run);
    expect(hw.gpus).toEqual([{ name: 'NVIDIA GeForce GTX 1080', vendor: 'nvidia', vramTotalMb: 8192, vramFreeMb: 6784 }]);
    expect(hw.disks).toHaveLength(4);
    expect(hw.ramTotalMb).toBeGreaterThan(0);
    expect(hw.ramFreeMb).toBeGreaterThan(0);
    expect(hw.cpuCores).toBeGreaterThan(0);
  });
  it('falls back to Win32_VideoController (no VRAM numbers) when nvidia-smi is missing', async () => {
    const run: Run = async (cmd, args) => {
      if (isSmi(cmd)) throw new Error('spawn nvidia-smi ENOENT');
      if (psText(args).includes('Win32_VideoController')) return ok('[{"Name":"AMD Radeon RX 6600","AdapterCompatibility":"Advanced Micro Devices, Inc."}]');
      return ok('');
    };
    expect((await detectHardware(run)).gpus).toEqual([{ name: 'AMD Radeon RX 6600', vendor: 'amd' }]);
  });
  it('falls back when nvidia-smi exits non-zero or prints nothing', async () => {
    for (const smi of [{ code: 9, stdout: 'NVIDIA-SMI has failed' }, ok('')]) {
      const run: Run = async (cmd, args) => (isSmi(cmd) ? smi : psText(args).includes('Win32_VideoController') ? ok(VIDEO_REF) : ok(''));
      expect((await detectHardware(run)).gpus).toEqual([{ name: 'NVIDIA GeForce GTX 1080', vendor: 'nvidia' }]);
    }
  });
  it('never throws: every command failing gives no GPUs and no disks', async () => {
    const hw = await detectHardware(async () => {
      throw new Error('boom');
    });
    expect(hw.gpus).toEqual([]);
    expect(hw.disks).toEqual([]);
    expect(hw.cpuCores).toBeGreaterThan(0);
  });
  it('a failing disk command leaves an empty list while the GPU is still read', async () => {
    const run: Run = async (cmd) => (isSmi(cmd) ? ok(NVIDIA_REF) : { code: 1, stdout: 'erro' });
    const hw = await detectHardware(run);
    expect(hw.gpus).toHaveLength(1);
    expect(hw.disks).toEqual([]);
  });
});
