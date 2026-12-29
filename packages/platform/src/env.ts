const BASE_ALLOW = [
  'PATH', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE', 'HOMEDRIVE',
  'HOMEPATH', 'HOME', 'USERNAME', 'USER', 'LOGNAME', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'ProgramFiles',
  'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'COLORTERM',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
];

export function minimalEnv(
  source: NodeJS.ProcessEnv,
  extraAllow: readonly string[],
  osName: NodeJS.Platform = process.platform,
): Record<string, string> {
  const caseInsensitive = osName === 'win32';
  const norm = (k: string) => (caseInsensitive ? k.toUpperCase() : k);
  const allow = new Set([...BASE_ALLOW, ...extraAllow].map(norm));
  const out: Record<string, string> = {};
  const byNorm = new Map<string, string>(); // normalized name -> spelling kept in `out`
  const canonical = new Set([...BASE_ALLOW, ...extraAllow]);
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined || !allow.has(norm(k))) continue;
    const prev = byNorm.get(norm(k));
    if (prev !== undefined) {
      // duplicate spelling (Windows only): keep the first, unless this one is the canonical allowlist spelling
      if (prev === k || canonical.has(prev) || !canonical.has(k)) continue;
      delete out[prev];
    }
    byNorm.set(norm(k), k);
    out[k] = v;
  }
  if (!Object.keys(out).some((k) => norm(k) === norm('TERM'))) out.TERM = 'xterm-256color';
  return out;
}
