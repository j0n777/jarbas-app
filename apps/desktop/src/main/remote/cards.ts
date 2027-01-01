import { createHash } from 'node:crypto';
import { sanitize, sanitizeBlock } from '@jarbas/client';
import type { BrainRequest, PermissionCard, PhoneView, RemoteCard } from '@jarbas/protocol';

const BODY_MAX = 8000;
const AGENT: Readonly<Record<string, string>> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', opencode: 'OpenCode' };
const ACTION: Readonly<Record<BrainRequest['action'], string>> = {
  send_to_session: 'Enviar texto a uma sessão',
  stop_session: 'Parar uma sessão',
  spawn_session: 'Abrir uma sessão',
  resume_session: 'Retomar uma sessão',
  hermes_ask: 'Perguntar ao Hermes',
  grok_send: 'Enviar ao Grok Bot',
  muse_ask: 'Perguntar ao Muse',
  run_command: 'Rodar um comando',
  open_link: 'Abrir um endereço',
  mcp_tool: 'Usar uma conexão',
  run_skill: 'Rodar uma skill',
  connect_mcp: 'Adicionar uma conexão',
};

/**
 * A card as the phone shows it. It may be approved there only when the daemon says so (`phone`; without it, never) and the
 * whole text is on screen exactly as it is (nothing cut, nothing invisible removed). The daemon decides again on the answer.
 */
function card(c: Pick<RemoteCard, 'id' | 'kind' | 'agent' | 'title' | 'risk' | 'expiresAt'> & { number: number | undefined }, phone: PhoneView | undefined, fallback: string): RemoteCard {
  const raw = phone?.body ?? fallback;
  const clean = sanitizeBlock(raw);
  const hidden = clean !== raw.replace(/\r\n?/g, '\n').replace(/\t/g, ' ');
  const truncated = phone?.truncated === true || clean.length > BODY_MAX;
  const { number, ...fields } = c;
  return {
    ...fields,
    ...(number !== undefined ? { number } : {}),
    agent: sanitize(c.agent, 40),
    title: sanitize(c.title, 200),
    body: clean.slice(0, BODY_MAX),
    truncated,
    canApprove: phone?.mayApprove === true && !truncated && !hidden,
  };
}

export function permissionRemoteCard(c: PermissionCard, sessionTitle: string | undefined): RemoteCard {
  return card(
    { id: c.id, kind: 'permission', number: c.number, agent: AGENT[c.spoken?.agent ?? 'claude']!, title: c.title ?? sessionTitle ?? 'Sessão', risk: c.risk !== undefined, expiresAt: c.expiresAt },
    c.phone,
    `${c.tool}: ${c.summary}`,
  );
}

export function brainRemoteCard(r: BrainRequest): RemoteCard {
  return card({ id: r.id, kind: 'brain', number: r.number, agent: 'Jarbas', title: ACTION[r.action], risk: r.risk !== undefined, expiresAt: r.expiresAt }, r.phone, r.summary);
}

/** What an approval's challenge is bound to: the card and the text the phone was shown. */
export const cardHash = (c: RemoteCard): string => createHash('sha256').update(JSON.stringify([c.kind, c.id, c.body])).digest('base64url');
