import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  createBrainPcPort,
  foldName,
  matchPrograms,
  nameScore,
  PC_UNSUPPORTED,
  type PcCommand,
  type PcRunResult,
  type ProgramEntry,
  parseStartApps,
  scanStartMenu,
  START_APPS_SCRIPT,
} from '../src/brain-pc';

// FIXTURES: fake Start Menu folders in a temp dir and a FAKE runner. The real Start Menu is never read, nothing is launched.
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-pc-'));
afterAll(() => fs.rmSync(work, { recursive: true, force: true }));

function startMenu(): string[] {
  const machine = path.join(work, 'ProgramData', 'Programs');
  const user = path.join(work, 'AppData', 'Programs');
  const files: [string, string][] = [
    [machine, 'Spotify.lnk'],
    [machine, 'Calculadora.lnk'],
    [machine, 'Google Chrome.lnk'],
    [machine, 'Bloco de Notas.lnk'],
    [machine, 'Microsoft Word.lnk'],
    [machine, 'Word Viewer.lnk'],
    [machine, 'Desinstalar Spotify.lnk'],
    [path.join(machine, 'Acessórios'), 'Paint.lnk'],
    [path.join(machine, 'Jogos'), 'Steam.url'],
    [user, 'Spotify.lnk'], // duplicate of the machine one
    [user, 'Discord.lnk'],
    [user, 'leia-me.txt'],
  ];
  for (const [dir, f] of files) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, f), '');
  }
  return [machine, user];
}
const roots = startMenu();

function world(o: { platform?: NodeJS.Platform; out?: Partial<PcRunResult>; startApps?: string; startAppsRuns?: Partial<PcRunResult>[]; failLaunch?: boolean; failLnk?: boolean; clock?: { t: number } } = {}) {
  const runs: { cmd: PcCommand; env: Record<string, string> }[] = [];
  const audits: { actor: string; action: string; detail: Record<string, unknown> }[] = [];
  const port = createBrainPcPort({
    audit: (actor, action, detail) => audits.push({ actor, action, detail }),
    now: () => o.clock?.t ?? 0,
    run: async (cmd, env) => {
      runs.push({ cmd, env });
      if (o.failLaunch && !cmd.capture) throw new Error('boom C:\\secret');
      if (o.failLnk && !cmd.capture && cmd.args[0]!.endsWith('.lnk')) throw new Error('stale shortcut');
      if (cmd.capture && cmd.args.at(-1) === Buffer.from(START_APPS_SCRIPT, 'utf16le').toString('base64')) {
        const next = o.startAppsRuns?.shift();
        if (next) return { code: 0, output: '', truncated: false, timedOut: false, ...next };
        return { code: 0, output: o.startApps ?? '[]', truncated: false, timedOut: false };
      }
      return { code: 0, output: '', truncated: false, timedOut: false, ...o.out };
    },
    platform: o.platform ?? 'win32',
    env: { SystemRoot: 'C:\\Windows', SECRET_TOKEN: 'nope', PATH: 'C:\\Windows' },
    startMenuRoots: roots,
    home: work,
  });
  return { port, runs, audits };
}
const decode = (b64: string) => Buffer.from(b64, 'base64').toString('utf16le');

describe('name matching (fixtures, never the real Start Menu)', () => {
  const entries: ProgramEntry[] = scanStartMenu(roots);

  it('scans .lnk and .url (sub-folders included), ignores other files', () => {
    const names = entries.map((e) => e.name).sort();
    expect(names).toContain('Paint');
    expect(names).toContain('Steam');
    expect(names).not.toContain('leia-me');
  });

  it('folds case, accents and punctuation', () => {
    expect(foldName('  Acessórios — Calculadora! ')).toBe('acessorios calculadora');
    expect(nameScore('CALCULADORA', 'Calculadora')).toBe(100);
    expect(nameScore('acessorios', 'Acessórios')).toBe(100);
  });

  it('exact, prefix, word-prefix and typo matches open the one program', () => {
    for (const [q, want] of [
      ['spotify', 'Spotify'],
      ['SPOTIFY', 'Spotify'],
      ['calculadora', 'Calculadora'],
      ['calcul', 'Calculadora'],
      ['bloco notas', 'Bloco de Notas'],
      ['chrome', 'Google Chrome'],
      ['google', 'Google Chrome'],
      ['discord', 'Discord'],
      ['paint', 'Paint'],
      ['calculadroa', 'Calculadora'],
      ['spotfy', 'Spotify'],
    ] as const) {
      const m = matchPrograms(q, entries);
      expect(m.kind, q).toBe('one');
      if (m.kind === 'one') expect(m.entry.name, q).toBe(want);
    }
  });

  it('a duplicate name in the two folders is one program; uninstallers are skipped unless asked for', () => {
    const m = matchPrograms('spotify', entries);
    expect(m.kind).toBe('one');
    const u = matchPrograms('desinstalar spotify', entries);
    expect(u.kind === 'one' && u.entry.name).toBe('Desinstalar Spotify');
  });

  it('several candidates at the top: the list comes back, nothing is chosen', () => {
    const m = matchPrograms('word', entries);
    expect(m.kind).toBe('many');
    if (m.kind === 'many') expect(m.entries.map((e) => e.name)).toEqual(['Microsoft Word', 'Word Viewer']);
    expect(matchPrograms('microsoft word', entries).kind).toBe('one');
  });

  it('no match at all: none; very short or empty queries do not fuzz into random programs', () => {
    expect(matchPrograms('photoshop', entries).kind).toBe('none');
    expect(matchPrograms('', entries).kind).toBe('none');
    expect(matchPrograms('zq', entries).kind).toBe('none');
  });

  it('Get-StartApps JSON: only well-formed AppIDs become shell:AppsFolder targets', () => {
    const r = parseStartApps(
      JSON.stringify([
        { Name: 'Calculadora', AppID: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App' },
        { Name: 'Evil', AppID: 'x" & calc & "' },
        { Name: 'Bad', AppID: 12 },
      ]),
    );
    expect(r).toEqual([{ name: 'Calculadora', target: 'shell:AppsFolder\\Microsoft.WindowsCalculator_8wekyb3d8bbwe!App' }]);
    expect(parseStartApps('not json')).toEqual([]);
    expect(parseStartApps(JSON.stringify({ Name: 'Um', AppID: 'A.B_c!App' }))).toHaveLength(1);
  });
});

describe('openProgram', () => {
  it('launches the one match through explorer.exe with ONE argument (the shortcut path); audit = display name only', async () => {
    const { port, runs, audits } = world();
    const r = await port.openProgram('spotfy');
    expect(r).toEqual({ status: 'opened', name: 'Spotify' });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.cmd.file).toBe('C:\\Windows\\explorer.exe');
    expect(runs[0]!.cmd.args).toHaveLength(1);
    expect(runs[0]!.cmd.args[0]!.endsWith('Spotify.lnk')).toBe(true);
    expect(runs[0]!.cmd.capture).toBe(false);
    expect(audits).toEqual([{ actor: 'brain', action: 'brain_pc', detail: { op: 'abrir_programa', ok: true, programa: 'Spotify' } }]);
  });

  it('several matches: nothing launched, audited as a count', async () => {
    const { port, runs, audits } = world();
    expect(await port.openProgram('word')).toEqual({ status: 'many', names: ['Microsoft Word', 'Word Viewer'] });
    expect(runs).toEqual([]);
    expect(audits[0]!.detail).toEqual({ op: 'abrir_programa', ok: false, code: 'ambiguous', matches: 2 });
  });

  it('no Start Menu match: falls back to Get-StartApps (one fixed script) and launches shell:AppsFolder', async () => {
    const { port, runs, audits } = world({ startApps: JSON.stringify([{ Name: 'Fotos', AppID: 'Microsoft.Windows.Photos_8wekyb3d8bbwe!App' }]) });
    expect(await port.openProgram('fotos')).toEqual({ status: 'opened', name: 'Fotos' });
    expect(runs).toHaveLength(2);
    expect(decode(runs[0]!.cmd.args.at(-1)!)).toBe(START_APPS_SCRIPT);
    expect(runs[1]!.cmd.args).toEqual(['shell:AppsFolder\\Microsoft.Windows.Photos_8wekyb3d8bbwe!App']);
    expect(JSON.stringify(audits)).not.toContain('"fotos"');
  });

  it('nothing found: "none", and the audit has no query text', async () => {
    const { port, audits } = world();
    expect(await port.openProgram('photoshop pessoal secreto')).toEqual({ status: 'none' });
    expect(JSON.stringify(audits)).not.toContain('secreto');
    expect(audits[0]!.detail).toEqual({ op: 'abrir_programa', ok: false, code: 'not_found', matches: 0 });
  });

  const SPOTIFY_STORE = JSON.stringify([
    { Name: 'Spotify', AppID: 'SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify' },
    { Name: 'Calculadora', AppID: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App' },
  ]);

  it('a Store app (Spotify) with no shortcut: found by its AppUserModelID and launched through explorer shell:AppsFolder', async () => {
    const runs: { cmd: PcCommand; env: Record<string, string> }[] = [];
    const empty = createBrainPcPort({ audit: () => {}, run: async (cmd) => { runs.push({ cmd, env: {} }); return { code: 0, output: SPOTIFY_STORE, truncated: false, timedOut: false }; }, platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, startMenuRoots: [path.join(work, 'vazio')] });
    expect(await empty.openProgram('spotify')).toEqual({ status: 'opened', name: 'Spotify' });
    expect(runs.at(-1)!.cmd.file).toBe('C:\\Windows\\explorer.exe');
    expect(runs.at(-1)!.cmd.args).toEqual(['shell:AppsFolder\\SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify']);
  });

  it('the first Get-StartApps times out (first use of PowerShell): it is tried again and Spotify opens', async () => {
    const { port, runs } = world({ startApps: SPOTIFY_STORE, startAppsRuns: [{ timedOut: true, output: 'Preparando módulos para primeiro uso' }] });
    expect(await port.openProgram('discord premium')).toEqual({ status: 'none' }); // not in either list: both attempts spent
    const captured = runs.filter((r) => r.cmd.capture);
    expect(captured).toHaveLength(2);
    expect(captured[0]!.cmd.timeoutMs).toBe(30_000);
  });

  it('a timed-out first list then a good one: the app is found and launched by AppUserModelID', async () => {
    const runs: PcCommand[] = [];
    let calls = 0;
    const port = createBrainPcPort({
      audit: () => {},
      run: async (cmd) => {
        runs.push(cmd);
        if (cmd.capture) return ++calls === 1 ? { code: null, output: '', truncated: false, timedOut: true } : { code: 0, output: SPOTIFY_STORE, truncated: false, timedOut: false };
        return { code: 1, output: '', truncated: false, timedOut: false };
      },
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      startMenuRoots: [path.join(work, 'vazio')],
    });
    expect(await port.openProgram('Spotify')).toEqual({ status: 'opened', name: 'Spotify' });
    expect(calls).toBe(2);
    expect(runs.at(-1)!.args).toEqual(['shell:AppsFolder\\SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify']);
  });

  it('a good app list is reused (one PowerShell run for two opens); an empty one never is', async () => {
    const runs: PcCommand[] = [];
    let t = 0;
    let list = '[]';
    const port = createBrainPcPort({
      audit: () => {},
      now: () => t,
      run: async (cmd) => {
        runs.push(cmd);
        return { code: 0, output: cmd.capture ? list : '', truncated: false, timedOut: false };
      },
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      startMenuRoots: [path.join(work, 'vazio')],
    });
    expect(await port.openProgram('spotify')).toEqual({ status: 'none' }); // empty answer, two attempts, nothing cached
    const afterEmpty = runs.filter((r) => r.capture).length;
    list = SPOTIFY_STORE;
    await port.openProgram('spotify');
    expect(runs.filter((r) => r.capture).length).toBe(afterEmpty + 1);
    await port.openProgram('calculadora');
    expect(runs.filter((r) => r.capture).length).toBe(afterEmpty + 1); // cached
    t = 11 * 60_000;
    await port.openProgram('calculadora');
    expect(runs.filter((r) => r.capture).length).toBe(afterEmpty + 2); // expired
  });

  it('a stale shortcut that fails to launch falls back to the same app in the Store list', async () => {
    const { port, runs } = world({ failLnk: true, startApps: SPOTIFY_STORE });
    expect(await port.openProgram('spotify')).toEqual({ status: 'opened', name: 'Spotify' });
    expect(runs.at(-1)!.cmd.args).toEqual(['shell:AppsFolder\\SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify']);
  });

  it('a failing launch: a fixed reason, never the process error', async () => {
    const { port } = world({ failLaunch: true });
    await expect(port.openProgram('spotify')).rejects.toThrow('não consegui abrir o programa');
  });
});

describe('openLink', () => {
  it('rundll32 url.dll,FileProtocolHandler with ONE link argument; audit = scheme and host only', async () => {
    const { port, runs, audits } = world();
    await port.openLink('https://Example.com/a?q=1');
    expect(runs[0]!.cmd.file).toBe('C:\\Windows\\System32\\rundll32.exe');
    expect(runs[0]!.cmd.args).toEqual(['url.dll,FileProtocolHandler', 'https://example.com/a?q=1']);
    await port.openLink('spotify:search:x');
    expect(audits.map((a) => a.detail)).toEqual([
      { op: 'abrir_link', ok: true, scheme: 'https', host: 'example.com' },
      { op: 'abrir_link', ok: true, scheme: 'spotify', host: '' },
    ]);
    expect(JSON.stringify(audits)).not.toContain('q=1');
  });

  it('the daemon re-judges: a refused scheme or injection never reaches the runner', async () => {
    const { port, runs } = world();
    for (const url of ['javascript:alert(1)', 'file:///c:/x', 'ms-settings:x', 'https://a.com" calc', 'https://u:p@a.com', 'calc.exe']) {
      await expect(port.openLink(url), url).rejects.toThrow('pedido inválido');
    }
    expect(runs).toEqual([]);
  });
});

describe('run (a PowerShell command)', () => {
  it('fixed flags, the command only inside the base64 script, minimal env, 60 s, capped, the folder as cwd', async () => {
    const { port, runs } = world({ out: { code: 0, output: 'olá' } });
    const evil = `Get-Date; "quoted" & calc | more ^ %PATH% $(whoami)`;
    const r = await port.run(evil, work);
    expect(r).toEqual({ output: 'olá', exitCode: 0, timedOut: false, truncated: false });
    const { cmd, env } = runs[0]!;
    expect(cmd.file).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(cmd.args.slice(0, 4)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
    expect(cmd.args).toHaveLength(5);
    expect(decode(cmd.args[4]!)).toBe(`$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ${evil}`);
    expect(cmd.args.slice(0, 4).join(' ')).not.toContain('calc');
    expect(cmd.cwd).toBe(work);
    expect(cmd.timeoutMs).toBe(60_000);
    expect(cmd.maxBytes).toBe(64 * 1024);
    expect(cmd.capture).toBe(true);
    expect(env).not.toHaveProperty('SECRET_TOKEN');
    expect(env.PATH).toBeDefined();
  });

  it('never elevates: no runas, no -Verb in what the port itself adds', async () => {
    const { port, runs } = world();
    await port.run('Get-Date');
    const full = `${runs[0]!.cmd.file} ${runs[0]!.cmd.args.slice(0, 4).join(' ')}`;
    expect(full).not.toMatch(/runas|verb|-File|-ExecutionPolicy/i);
  });

  it('audit: exit code and flags only — never the command or the output', async () => {
    const { port, audits } = world({ out: { code: 2, output: 'segredo-na-saida', truncated: true, timedOut: false } });
    await port.run('Write-Output segredo-no-comando');
    expect(audits).toEqual([{ actor: 'brain', action: 'brain_pc', detail: { op: 'executar_comando', ok: false, exit: 2, timedOut: false, truncated: true } }]);
    const log = JSON.stringify(audits);
    expect(log).not.toContain('segredo');
  });

  it('a folder that does not exist: a fixed reason, nothing runs', async () => {
    const { port, runs } = world();
    await expect(port.run('dir', path.join(work, 'nao-existe'))).rejects.toThrow('a pasta pedida não existe');
    expect(runs).toEqual([]);
  });
});

describe('not Windows', () => {
  it('every operation answers "não suportado neste sistema", runs nothing, audits the code', async () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const { port, runs, audits } = world({ platform });
      await expect(port.openProgram('x')).rejects.toThrow(PC_UNSUPPORTED);
      await expect(port.openLink('https://a.com')).rejects.toThrow(PC_UNSUPPORTED);
      await expect(port.run('ls')).rejects.toThrow(PC_UNSUPPORTED);
      expect(runs).toEqual([]);
      expect(audits.map((a) => a.detail.code)).toEqual(['unsupported', 'unsupported', 'unsupported']);
    }
  });
});

describe('parseStartApps with a BOM', () => {
  it('reads Get-StartApps JSON that starts with a UTF-8 BOM (the real PowerShell output)', async () => {
    const { parseStartApps } = await import('../src/brain-pc');
    const out = '\uFEFF[{"Name":"Spotify","AppID":"SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify"}]\r\n';
    expect(parseStartApps(out)).toEqual([{ name: 'Spotify', target: 'shell:AppsFolder\\SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify' }]);
  });
});

describe('parseStartApps with stderr mixed in', () => {
  it("reads the JSON even when PowerShell's first-use progress (CLIXML on stderr) surrounds it", async () => {
    const { parseStartApps } = await import('../src/brain-pc');
    const clixml = '#< CLIXML\r\n<Objs Version="1.1.0.1"><Obj S="progress" RefId="0"><AV>Preparando módulos para primeiro uso.</AV></Obj></Objs>';
    const json = '[{"Name":"Bloco de Notas","AppID":"{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\\\notepad.exe"},{"Name":"Spotify","AppID":"SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify"}]';
    for (const out of [`﻿${json}\r\n${clixml}`, `${clixml}\r\n${json}`]) {
      const r = parseStartApps(out);
      expect(r.map((e) => e.name)).toEqual(['Bloco de Notas', 'Spotify']);
      expect(r[0]!.target).toBe('shell:AppsFolder\\{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\notepad.exe');
    }
  });
});
