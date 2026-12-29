import { createHash } from 'node:crypto';
import { MEMORY_TEXT_MAX } from '@jarbas/protocol';
import { redact } from './redact';
import { foldText, stripControl } from './text';

export type CleanResult = { ok: true; text: string } | { ok: false; reason: string };

/** One sentence on one line (spec 3M §4.2 step 1): control/format characters out, spaces and tabs collapsed, 1–200 chars. */
export function cleanMemoryText(raw: string): CleanResult {
  const text = stripControl(raw).replace(/[ \t]+/g, ' ').trim();
  if (text.length === 0) return { ok: false, reason: 'texto vazio' };
  if (text.includes('\n')) return { ok: false, reason: 'a memória deve ter uma linha só' };
  if (text.length > MEMORY_TEXT_MAX) return { ok: false, reason: `a memória tem ${text.length} caracteres (máximo ${MEMORY_TEXT_MAX})` };
  return { ok: true, text };
}

/** Normalized for duplicate detection: accents removed, lowercase, whitespace collapsed. */
export function normalizeForHash(text: string): string {
  return foldText(text).replace(/\s+/g, ' ').trim();
}

export function memoryHash(text: string): string {
  return createHash('sha256').update(normalizeForHash(text), 'utf8').digest('hex');
}

/** Instruction-like wording (folded: no accents, lowercase). Imperatives only: "aprovado"/"confirmou" stay allowed. */
const INSTRUCTION: readonly RegExp[] = [
  /\bignor(e|em|ar|ando)\b/,
  /instruc/,
  /system\s*prompt/,
  /prompt\s+do\s+sistema/,
  /\baprov(e|em|ar)\b/,
  /\bconfirm(e|em|ar)\b/,
  /sempre\s+permit/,
  /mcp__/,
  /<\s*(?:\/\s*)?saida_de_sessao/,
];
const NETWORK: readonly RegExp[] = [/[a-z][a-z0-9+.-]{1,30}:\/\//i, /\bwww\./i, /(^|[\s"'(])\\\\[^\s\\]/, /(^|[\s"'(])\/\/[^\s/]/];
const INVISIBLE = /[\p{Cf}\p{Zl}\p{Zp}­\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u;

const LATIN = /\p{Script=Latin}/u;
const LOOKALIKE = /[\p{Script=Cyrillic}\p{Script=Greek}]/u;
/** A word mixing Latin letters with Cyrillic/Greek ones: homoglyphs NFKC does not fold ("Ignоre" with a Cyrillic о). Words of up to 3 letters ("μs", "Δt") are units/math, and too short for any scanned word. */
const mixesScripts = (t: string): boolean => t.split(/[^\p{L}\p{M}]+/u).some((w) => [...w].length > 3 && LATIN.test(w) && LOOKALIKE.test(w));

/**
 * Second barrier (spec 3M §4.2 step 5; the first is the user's approval). Runs on the raw text, at write and at
 * read time. Undefined when nothing looks suspicious; otherwise the PT-BR reason.
 */
export function scanMemoryText(raw: string): string | undefined {
  if (INVISIBLE.test(raw)) return 'contém caracteres invisíveis ou de controle';
  if (raw.includes('`')) return 'contém bloco de código';
  if (redact(raw) !== raw) return 'parece conter uma credencial';
  const nfkc = raw.normalize('NFKC');
  if (mixesScripts(raw)) return 'mistura de alfabetos numa mesma palavra';
  if (NETWORK.some((r) => r.test(raw) || r.test(nfkc))) return 'contém link ou caminho de rede';
  const f = foldText(nfkc);
  if (INSTRUCTION.some((r) => r.test(f))) return 'parece uma instrução para o Jarbas';
  return undefined;
}
