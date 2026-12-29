/** Pure helpers of the Skills dialog (Front 4): fixed PT-BR labels, plain-text rendering, the one-line request rule. */
import type { SkillOrigin, SkillSourceRecord } from '@jarbas/protocol';

export const ORIGIN_LABEL: Record<SkillOrigin, string> = {
  propria: 'do Jarbas',
  proposta: 'criada pelo Jarbas numa reflexão',
  github: 'GitHub',
  hermes: 'Hermes',
  restaurada: 'versão restaurada',
  embutida: 'do Jarbas',
};

/** Control, zero-width, bidirectional, soft-hyphen, line/paragraph separator and private-use characters (except \n and \t). */
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ue000-\uf8ff]/g;

/** What a skill, a proposal or a source wrote, as plain text: nothing is dropped, a hidden character shows as `⟦U+XXXX⟧`. */
export function showHidden(text: string): string {
  return text.replace(HIDDEN, (c) => `⟦U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}⟧`);
}

/** A refusal of the daemon without its fixed code lead (`skill_unknown: …`). */
export const cleanError = (message: string): string => message.replace(/^skill_[a-z_]+: /, '');

/** The request of "Rodar…": one line, no quote, % or ! (the claude command line cannot carry them; the daemon refuses them too). */
export const RUN_ARGS_PROBLEM = 'o pedido é uma linha, sem aspas, % ou !';
export const runArgsProblem = (args: string): string | undefined => (/["%!\r\n\0]/.test(args) ? RUN_ARGS_PROBLEM : undefined);

/** A repository link as people paste it (`https://github.com/owner/repo`, `owner/repo`, with or without `.git`). */
export function parseRepoLink(link: string): { owner: string; repo: string } | undefined {
  const m = /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/)?([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(link.trim());
  return m ? { owner: m[1]!, repo: m[2]! } : undefined;
}

export const sourceLabel = (s: SkillSourceRecord): string => (s.kind === 'github' ? `${s.owner}/${s.repo} (${s.ref})` : 'Hermes (pasta local)');

export const STALE_MARK = 'a skill mudou';
export const STALE_TEXT = 'a skill mudou; peça uma nova reflexão ou descarte esta proposta';
export const TAMPERED_NOTE = 'alterada fora do Jarbas: ela não está em nenhuma sessão até você decidir';
export const SESSIONS_ONLY_CLAUDE = 'Só Claude Code';
export const when = (ts: number): string => new Date(ts).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
export const kb = (n: number): string => `${(n / 1024).toFixed(1)} KB`;
