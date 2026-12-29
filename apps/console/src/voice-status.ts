import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { VoiceStatusFile } from '@jarbas/protocol';
import { type VoiceItemSpec, itemsFor } from '@jarbas/voice';

const PHASE: Record<VoiceStatusFile['phase'], string> = {
  off: 'desligada',
  sleeping: 'aguardando',
  listening: 'ouvindo',
  thinking: 'pensando',
  speaking: 'falando',
  error: 'erro',
};
const MIC: Record<VoiceStatusFile['mic'], string> = { off: 'desligado', watching: 'vigiando', listening: 'ouvindo', recording: 'gravando (assistente de voz)' };
const ENGINE: Record<VoiceStatusFile['engines']['whisper'], string> = { ready: 'pronto', missing: 'faltando', downloading: 'baixando', error: 'erro' };
/** status.json is written by the desktop: anything bigger is not ours. */
const STATUS_MAX_BYTES = 4096;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * The data dir the console's daemon uses: `--data-dir` exactly as the console forwards it to jarbasd (pnpm may pass a
 * leading `--`), else the platform default.
 */
export function consoleDataDir(args: readonly string[], fallback: string): string {
  const a = args[0] === '--' ? args.slice(1) : [...args];
  try {
    const { values } = parseArgs({ args: a, options: { 'data-dir': { type: 'string' } }, strict: false, allowPositionals: true });
    const d = values['data-dir'];
    return typeof d === 'string' && d.length > 0 ? d : fallback;
  } catch {
    return fallback;
  }
}

/** Presence by size (files) or by the executable (archives); links are not followed. Never reads the content. */
function presence(voiceDir: string, s: VoiceItemSpec): string {
  const dest = path.join(voiceDir, ...s.dest.split('/'));
  try {
    const st = fs.lstatSync(dest);
    if (s.kind === 'file') {
      if (!st.isFile()) return 'não é um arquivo comum';
      return st.size === s.bytes ? 'presente (tamanho confere)' : 'tamanho diferente';
    }
    if (!st.isDirectory()) return 'não é uma pasta comum';
    const exe = fs.lstatSync(path.join(dest, ...(s.exe ?? '').split('/')), { throwIfNoEntry: false });
    return exe?.isFile() ? 'extraído' : 'incompleto';
  } catch {
    return 'faltando';
  }
}

function readStatus(voiceDir: string): VoiceStatusFile | undefined {
  try {
    const file = path.join(voiceDir, 'status.json');
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > STATUS_MAX_BYTES) return undefined;
    const r = VoiceStatusFile.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')));
    return r.success ? r.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `voice status` (spec §6), read-only: the desktop's last voice state (`<dataDir>/voice/status.json`, codes only — a file
 * with anything else is ignored) and each item of the fixed table with its pinned URL (the version is in it) and
 * SHA-256, and whether it is in place (by size; the app verifies the hash before every run).
 */
export async function voiceStatus(
  dataDir: string,
  o: { specs?: readonly VoiceItemSpec[]; now?(): number; isAlive?(pid: number): boolean } = {},
): Promise<string[]> {
  const voiceDir = path.join(dataDir, 'voice');
  const out: string[] = ['Voz do Jarbas'];
  const status = readStatus(voiceDir);
  if (!status) out.push('  estado: o app não registrou estado (o desktop nunca ligou a voz aqui)');
  else {
    const live = (o.isAlive ?? alive)(status.pid);
    const age = o.now ? Math.max(0, Math.round((o.now() - status.updatedAt) / 1000)) : undefined;
    out.push(
      `  estado: ${PHASE[status.phase]} · microfone ${MIC[status.mic]}${status.muted ? ' (mudo)' : ''}${
        live ? (age !== undefined ? ` (há ${age} s)` : '') : ' — último estado conhecido (o app não está rodando)'
      }`,
    );
    out.push(`  motores: whisper ${ENGINE[status.engines.whisper]} · piper ${ENGINE[status.engines.piper]} · palavra ${ENGINE[status.engines.wake]}`);
    if (status.cpuFallback) out.push('  transcrição em CPU (CUDA indisponível)');
  }
  const specs = o.specs ?? itemsFor(process.platform, process.arch);
  out.push(specs.length > 0 ? 'Itens (versões e hashes fixos):' : 'Itens: nenhum motor nesta plataforma');
  for (const s of specs) {
    out.push(`  ${s.id}  ${presence(voiceDir, s)}  sha256 ${s.sha256}${s.treeSha256 ? `  árvore ${s.treeSha256}` : ''}`);
    out.push(`      ${s.url}`);
  }
  return out;
}
