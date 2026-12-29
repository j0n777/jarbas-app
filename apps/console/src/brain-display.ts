import type { BrainRequest, BrainStatus, MemoryProposal } from '@jarbas/protocol';
import { sanitize, sanitizeBlock } from '@jarbas/client';

/**
 * Each brain_message is a whole assistant text block (final:false = a block mid-turn, final:true = the last
 * block of the turn, emitted once). Every one is printed as its own line; nothing is concatenated or deduped.
 */
export function formatBrainMessage(text: string): string {
  return `Jarbas: ${sanitizeBlock(text)}`;
}

/** Keeps the last `max` items; used for brain output that arrives while attached. */
export class BoundedBuffer<T> {
  private items: T[] = [];
  constructor(private readonly max = 50) {}
  push(item: T): void {
    this.items.push(item);
    if (this.items.length > this.max) this.items.shift();
  }
  drain(): T[] {
    const out = this.items;
    this.items = [];
    return out;
  }
}

/** Text to show for a brain status, or undefined when nothing should be printed. */
export function formatBrainStatus(status: BrainStatus, detail?: string): string | undefined {
  switch (status) {
    case 'thinking':
      return '…';
    case 'idle':
      return undefined;
    case 'stopped':
      return 'Jarbas: o cérebro parou';
    case 'error':
      return `Jarbas: erro${detail ? ` - ${sanitize(detail, 2000)}` : ''}`;
  }
}

/** The exact text the user is approving is shown whole (sanitized, never truncated) between rules. */
export function formatBrainRequest(r: BrainRequest, opts: { bell?: boolean } = {}): string {
  const id = sanitize(r.id, 200);
  const target = r.sessionId ? ` (sessão ${sanitize(r.sessionId.slice(0, 8))})` : '';
  const number = r.number !== undefined ? ` #${r.number}` : '';
  const lines = [`${opts.bell === false ? '' : '\u0007'}JARBAS PEDE CONFIRMAÇÃO${number} ${id}: ${sanitize(r.action, 40)}${target}`];
  if (r.risk) {
    const label = r.risk.kind === 'unparseable' ? '⚠ destrutivo (comando ilegível)' : r.risk.kind === 'conexao' ? '⚠ liga um serviço novo ao Jarbas' : '⚠ destrutivo';
    lines.push(`${label}: ${r.risk.reasons.map((x) => sanitize(x, 200)).join('; ')}`);
    if (r.risk.does !== undefined) lines.push(`  O que faz: ${sanitize(r.risk.does, 200)}`);
    if (r.risk.may !== undefined) lines.push(`  O que pode acontecer: ${sanitize(r.risk.may, 200)}`);
  }
  if (r.objetivo !== undefined && r.objetivo !== '') lines.push(`Segundo o Jarbas: ${sanitize(r.objetivo, 160)}`);
  // a destructive request is confirmed only by the click on the card (no typed form, no `confirm` here)
  const clickOnly = r.risk !== undefined || r.reviewOnly === true;
  const typed = clickOnly ? '' : r.number !== undefined ? `   (ou: j confirmo ${r.number})` : '';
  const choices = clickOnly ? `só o clique na barra do topo confirma  |  reject ${id}` : `confirm ${id}  |  reject ${id}${typed}`;
  const shown = r.body === undefined ? r.summary : `${r.summary}\n${r.body}`;
  lines.push('---', ...sanitizeBlock(shown).split('\n').map((l) => `│ ${l}`), '---', choices);
  return lines.join('\n');
}

export const MIN_PREFIX = 4;

/** Exact id, else a unique prefix of at least MIN_PREFIX chars. Messages are PT-BR. */
export function resolveRequestId(ids: string[], prefix: string): string {
  if (ids.includes(prefix)) return prefix;
  if (prefix.length < MIN_PREFIX) throw new Error(`informe pelo menos ${MIN_PREFIX} caracteres do id (ou o id completo)`);
  const hits = ids.filter((i) => i.startsWith(prefix));
  if (hits.length === 1 && hits[0]) return hits[0];
  const p = sanitize(prefix, 40);
  throw new Error(hits.length === 0 ? `nenhum pedido corresponde a '${p}'` : `'${p}' é ambíguo (${hits.map((h) => sanitize(h, 20)).join(', ')})`);
}

/** A `paired_client` push: someone got a control credential through pairing just now. */
export function formatPairedClient(at: number): string {
  const d = new Date(at);
  const hh = [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
  return `AVISO: um cliente foi pareado com o Jarbas às ${hh}. Se não foi você, feche o Jarbas e reinicie.`;
}

/** OWASP ASI06 provenance: the proposal was made in a conversation where `read_session` or `buscar_conversas` returned content. */
export const UNTRUSTED_CONTEXT_WARNING = '⚠ feita numa conversa que leu saídas de sessões ou o histórico: confira com atenção';

/** A memory proposal, every operation shown whole (old → new), sanitized. */
export function formatMemoryProposal(p: MemoryProposal, opts: { bell?: boolean } = {}): string {
  const lines = [`${opts.bell === false ? '' : '\u0007'}JARBAS PROPÕE MEMÓRIA #${p.id}: ${sanitize(p.reason, 200)}`];
  if (p.untrustedContext) lines.push(UNTRUSTED_CONTEXT_WARNING);
  lines.push('---');
  for (const op of p.operations) {
    if (op.tipo === 'adicionar') lines.push(`+ [${op.categoria}] ${sanitize(op.texto, 200)}`);
    else if (op.tipo === 'substituir') {
      lines.push(`~ #${op.id} [${op.anterior.categoria}] ${sanitize(op.anterior.texto, 200)}`);
      lines.push(`  → [${op.categoria}] ${sanitize(op.texto, 200)}`);
    } else lines.push(`- #${op.id} [${op.anterior.categoria}] ${sanitize(op.anterior.texto, 200)}`);
  }
  lines.push('---', `aprovar ${p.id}  |  recusar ${p.id}   (ou: j confirmo ${p.id})`);
  return lines.join('\n');
}

const RESOLVED_LABEL = { aprovada: 'aprovada', recusada: 'recusada', expirada: 'expirou' } as const;

export function formatProposalResolved(id: number, status: keyof typeof RESOLVED_LABEL, by: 'user' | 'timeout' | 'stale'): string {
  const why = by === 'timeout' ? ' (7 dias sem resposta)' : by === 'stale' ? ' (a memória mudou antes)' : '';
  return `Jarbas: proposta de memória #${id} ${RESOLVED_LABEL[status]}${why}`;
}
