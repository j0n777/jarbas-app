import { foldText } from './text';
import { numberWord } from './commands';
import { promptName } from './whisper-output';

/**
 * TinyASR (dkaraush/tinyasr, Apache-2.0): the fast recognition engine, CPU only. The files are pinned in
 * engine-table.ts; this module holds the decisions that need no I/O.
 */

/** Which of the four prebuilt WebAssembly builds runs: threads or not, relaxed SIMD or plain SIMD. */
export type TinyAsrVariant = 'mt-relaxed' | 'mt' | 'st-relaxed' | 'st';

export interface TinyAsrPlan {
  variant: TinyAsrVariant;
  threads: number;
}

/** The measured setting (bench of 30/12/2026): more threads did not help on short commands. */
const MAX_THREADS = 4;

/**
 * Threads and build for this machine: half the logical processors at most (the user keeps the rest), and the
 * relaxed-SIMD build only when the runtime accepts it (`usable`: WebAssembly.validate on the file). Undefined when
 * no build can run.
 */
export function tinyAsrPlan(processors: number, usable: (variant: TinyAsrVariant) => boolean): TinyAsrPlan | undefined {
  const threads = Math.max(1, Math.min(MAX_THREADS, Math.floor((Number.isFinite(processors) ? processors : 1) / 2)));
  const order: TinyAsrVariant[] = threads > 1 ? ['mt-relaxed', 'mt', 'st-relaxed', 'st'] : ['st-relaxed', 'st'];
  const variant = order.find(usable);
  return variant === undefined ? undefined : { variant, threads: variant.startsWith('mt') ? threads : 1 };
}

/** The context-biasing phrase and score measured on the bench: the default score does nothing, 11 wrecks the text. */
export const TINYASR_CONTEXT = 'Usamos o Claude Code, o Codex, o Hermes, o Jarbas e o Pull Request';
export const TINYASR_SCORE = 9;
/** Session names that bias the decoder, at most (newest first): every extra phrase is a chance to print it unasked. */
const CONTEXT_NAMES_MAX = 6;

const ANSWER_WORDS: ReadonlySet<string> = new Set(['sim', 'nao', 'pode', 'autorizo', 'permito', 'permite', 'aprovo', 'aprovado', 'libera', 'confirmo', 'confirma', 'nega', 'nego', 'negado', 'recuso', 'recusa', 'manda']);

export interface TinyAsrContext {
  /** Highest priority for the library. */
  title: string;
  /** Lower priority: the names of the sessions the app knows. */
  description: string;
  score: number;
}

/** A session name never pushes the decoder towards an answer to an approval, nor towards a number. */
export function tinyAsrContext(names: readonly string[]): TinyAsrContext {
  const seen = new Set<string>();
  const list: string[] = [];
  for (const title of names) {
    if (list.length >= CONTEXT_NAMES_MAX) break;
    const name = promptName(title)
      .split(' ')
      .filter((w) => !ANSWER_WORDS.has(foldText(w)) && numberWord(w) === undefined && !/\p{N}/u.test(w))
      .join(' ');
    const key = foldText(name);
    if (!/\p{L}/u.test(name) || seen.has(key)) continue;
    seen.add(key);
    list.push(name);
  }
  return { title: TINYASR_CONTEXT, description: list.join(', '), score: TINYASR_SCORE };
}
