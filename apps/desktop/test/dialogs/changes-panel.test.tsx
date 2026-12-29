// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChangesButton, ChangesPanel, sessionHasGit } from '../../src/renderer/canvas/ChangesPanel';
import { SessionWindow, type WindowActions } from '../../src/renderer/canvas/SessionWindow';
import type { Rpc } from '../../src/renderer/rpc';
import type { SessionView } from '../../src/renderer/state/types';

vi.mock('../../src/renderer/canvas/Terminal', () => ({ Terminal: () => null }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const session = (over: Partial<SessionView> = {}): SessionView => ({
  id: 's1', nodeId: 'n1', role: 'worker', status: 'running', createdAt: 1, updatedAt: 1, kind: 'pty', preset: 'shell',
  projectRoot: 'C:\\proj', title: 'Landing', askingUser: false, ...over,
});

const file = (path: string, over: Record<string, unknown> = {}) => ({
  path, staged: false, unstaged: true, untracked: false, kind: 'M', added: 2, removed: 1, binary: false, secret: false, ...over,
});
const baseStatus = (over: Record<string, unknown> = {}) => ({
  folder: 'C:\\proj', isolated: false, branch: 'feat/x', hasCommits: true, upstream: null, ahead: 0, behind: 0, defaultBranch: 'main',
  files: [file('a.txt'), file('.env', { secret: true, untracked: true, kind: 'A' }), file('new.png', { binary: true, untracked: true, kind: 'A' })],
  truncated: false, hasOrigin: true, ...over,
});

type Req = { type: string; [k: string]: unknown };
function mount(handler: (r: Req) => unknown, s: SessionView = session()) {
  const request = vi.fn(async (r: Req) => handler(r));
  const rpc = { request, pickFolder: vi.fn(), dispose: vi.fn() } as unknown as Rpc;
  const onClose = vi.fn();
  render(<ChangesPanel session={s} rpc={rpc} onClose={onClose} />);
  return { request, onClose };
}
const flush = async () => {
  for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); });
};
const sent = (request: ReturnType<typeof vi.fn>, type: string) => request.mock.calls.map((c) => c[0] as Req).filter((r) => r.type === type);

const CARD = { cardId: 'c'.repeat(32), action: 'push', branch: 'feat/x', remote: 'https://example.com/o/r.git', base: null, commits: 2, direct: false, text: 'Enviar o ramo "feat/x" (2 commits) para o remoto origin (https://example.com/o/r.git).', expiresAt: 9 };

const daemon = (over: Partial<Record<string, (r: Req) => unknown>> = {}) => (r: Req): unknown => {
  const h = over[r.type];
  if (h) return h(r);
  switch (r.type) {
    case 'git_status': return baseStatus();
    case 'git_diff': {
      const p = (r.paths as string[])[0]!;
      return { files: [{ path: p, diff: `--- a/${p}\n+++ b/${p}\n@@ -1 +1,2 @@\n-old\n+new <b>bold</b>\n`, binary: p === 'new.png', secret: p === '.env', truncated: false, omitted: false }], truncated: false };
    }
    default: throw new Error(`unexpected ${r.type}`);
  }
};

describe('Mudanças: lista e diff', () => {
  it('lists the files with counts, shows the diff as text, and keeps secret-like names out', async () => {
    const t = mount(daemon());
    await flush();
    expect(screen.getByText('a.txt')).toBeTruthy();
    expect(screen.getAllByText('+2 -1').length).toBeGreaterThan(0);
    expect(screen.getByText(/ramo feat\/x/)).toBeTruthy();
    expect(screen.getByText(/ainda não enviado ao origin/)).toBeTruthy();
    // the diff is rendered as text: the markup in it is NOT interpreted
    expect(screen.getByText(/new <b>bold<\/b>/)).toBeTruthy();
    expect(document.body.querySelector('pre b')).toBeNull();
    expect(screen.getByText('adicionada')).toBeTruthy();
    expect(sent(t.request, 'git_diff')[0]).toMatchObject({ sessionId: 's1', paths: ['a.txt'] });
    const secret = screen.getByRole('checkbox', { name: /Incluir \.env/ }) as HTMLInputElement;
    expect(secret.disabled).toBe(true);
    expect(secret.checked).toBe(false);
    expect(screen.getByText(/nome de segredo: fica fora do commit/)).toBeTruthy();
    fireEvent.click(screen.getByText('new.png'));
    await flush();
    expect(screen.getByText(/Arquivo binário/)).toBeTruthy();
    fireEvent.click(screen.getByText('.env'));
    await flush();
    expect(screen.getByText(/Conteúdo oculto/)).toBeTruthy();
  });

  it('read-only mode (a session window): status and diff only, no Commit / Enviar / Abrir PR, and a line saying where to do them', async () => {
    const request = vi.fn(async (r: Req) => daemon()(r));
    const rpc = { request, pickFolder: vi.fn(), dispose: vi.fn() } as unknown as Rpc;
    render(<ChangesPanel session={session()} rpc={rpc} readOnly onClose={vi.fn()} />);
    await flush();
    expect(screen.getByText('a.txt')).toBeTruthy();
    expect(screen.getByText(/new <b>bold<\/b>/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Commit/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Enviar/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Abrir PR/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Gerar mensagem/ })).toBeNull();
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.getByText(/Commit, envio \(push\) e PR são feitos na janela principal do Jarbas/)).toBeTruthy();
    expect(request.mock.calls.every((c) => ['git_status', 'git_diff'].includes((c[0] as Req).type))).toBe(true);
  });

  it('shows the daemon refusal in Portuguese', async () => {
    mount(() => { throw new Error('esta pasta não é um repositório git'); });
    await flush();
    expect(screen.getByText('esta pasta não é um repositório git')).toBeTruthy();
  });
});

describe('Mudanças: por que um arquivo fica oculto (nome | conteúdo | link)', () => {
  const hiddenFiles = [
    file('.env', { secret: true, hidden: 'name', untracked: true, kind: 'A' }),
    file('notes.txt', { secret: true, hidden: 'content', untracked: true, kind: 'A' }),
    file('junc/leak.txt', { secret: true, hidden: 'link', untracked: true, kind: 'A' }),
    file('old.txt', { secret: true, untracked: true, kind: 'A' }),
  ];
  const hiddenDaemon = daemon({
    git_status: () => baseStatus({ files: hiddenFiles }),
    git_diff: (r) => {
      const p = (r.paths as string[])[0]!;
      return { files: [{ path: p, diff: '', binary: false, secret: true, hidden: (hiddenFiles.find((f) => f.path === p) as { hidden?: string } | undefined)?.hidden, truncated: false, omitted: false }], truncated: false };
    },
  });
  it('each reason has its own PT-BR label; a status without a reason (older daemon) keeps "nome de segredo"; the paths show as before', async () => {
    mount(hiddenDaemon);
    await flush();
    const row = (name: string) => screen.getByText(name).closest('li')!;
    expect(within(row('.env')).getByText(/^nome de segredo/)).toBeTruthy();
    expect(within(row('notes.txt')).getByText(/^conteúdo de segredo/)).toBeTruthy();
    expect(within(row('junc/leak.txt')).getByText(/^aponta para fora da pasta/)).toBeTruthy();
    expect(within(row('old.txt')).getByText(/^nome de segredo/)).toBeTruthy();
    expect(within(row('notes.txt')).queryByText(/nome de segredo/)).toBeNull();
    expect(within(row('junc/leak.txt')).queryByText(/nome de segredo/)).toBeNull();
    for (const n of ['.env', 'notes.txt', 'junc/leak.txt']) expect((screen.getByRole('checkbox', { name: new RegExp(`Incluir ${n.replace('.', '\\.')}`) }) as HTMLInputElement).disabled).toBe(true);
  });
  it('the note where the diff would be follows the reason and never shows content', async () => {
    mount(hiddenDaemon);
    await flush();
    fireEvent.click(screen.getByText('notes.txt'));
    await flush();
    expect(screen.getByText(/Conteúdo oculto: o arquivo tem uma chave privada/)).toBeTruthy();
    fireEvent.click(screen.getByText('junc/leak.txt'));
    await flush();
    expect(screen.getByText(/Conteúdo oculto: o arquivo aponta para fora da pasta/)).toBeTruthy();
    fireEvent.click(screen.getByText('.env'));
    await flush();
    expect(screen.getByText(/Conteúdo oculto: o nome parece de um segredo/)).toBeTruthy();
  });
});

describe('Mudanças: mensagem e commit', () => {
  it('"Gerar mensagem" fills the commit message and the PR fields; Commit sends the checked files only', async () => {
    const t = mount(
      daemon({
        git_draft_message: () => ({ title: 'feat: add a', body: '- changes a', source: 'cerebro' }),
        git_commit: () => ({ sha: 'abcdef1234567', branch: 'feat/x', committed: 1, skipped: [], warnings: ['deixei de fora 1 arquivo(s) com nome de segredo: .env'] }),
      }),
    );
    await flush();
    fireEvent.click(screen.getByRole('checkbox', { name: /Incluir new\.png/ })); // un-check the binary
    fireEvent.click(screen.getByRole('button', { name: 'Gerar mensagem' }));
    await flush();
    expect(sent(t.request, 'git_draft_message')[0]).toMatchObject({ paths: ['a.txt'] });
    expect((screen.getByLabelText('Mensagem do commit') as HTMLTextAreaElement).value).toBe('feat: add a\n\n- changes a');
    expect((screen.getByLabelText('Título do PR') as HTMLInputElement).value).toBe('feat: add a');
    expect((screen.getByLabelText('Corpo do PR') as HTMLTextAreaElement).value).toBe('- changes a');
    expect(screen.getByText(/revise antes de usar/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Commit \(1\)/ }));
    await flush();
    expect(sent(t.request, 'git_commit')[0]).toEqual({ type: 'git_commit', sessionId: 's1', message: 'feat: add a\n\n- changes a', paths: ['a.txt'] });
    expect(screen.getByText(/Commit abcdef1234 feito com 1 arquivo\(s\)\. deixei de fora/)).toBeTruthy();
    // the commit is local: no card was asked
    expect(sent(t.request, 'git_push')).toHaveLength(0);
  });

  it('Commit needs a message and at least one file', async () => {
    mount(daemon());
    await flush();
    const commit = () => screen.getByRole('button', { name: /^Commit \(/ }) as HTMLButtonElement;
    expect(commit().disabled).toBe(true);
    expect(screen.getByText(/Escreva a mensagem/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Mensagem do commit'), { target: { value: 'x' } });
    expect(commit().disabled).toBe(false);
    expect(screen.queryByText(/Escreva a mensagem/)).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: /Incluir a\.txt/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Incluir new\.png/ }));
    expect(commit().disabled).toBe(true);
  });
});

describe('Mudanças: push e PR (cartão, só com clique de verdade)', () => {
  it('push: a keyboard "click" does nothing; the real click asks the card, whose text is shown; only a real click on it pushes', async () => {
    const t = mount(daemon({ git_push: (r) => (r.cardId ? { branch: 'feat/x', remote: 'origin', commits: 2, summary: 'Enviei 2 commits do ramo feat/x para o origin.' } : { card: CARD }) }));
    await flush();
    const push = screen.getByRole('button', { name: 'Enviar (push)' });
    fireEvent.click(push, { detail: 0 });
    await flush();
    expect(sent(t.request, 'git_push')).toHaveLength(0);
    fireEvent.click(push, { detail: 1 });
    await flush();
    expect(sent(t.request, 'git_push')).toEqual([{ type: 'git_push', sessionId: 's1' }]);
    const card = screen.getByRole('alertdialog', { name: 'Confirmar o envio' });
    expect(within(card).getByText(/feat\/x.*2 commits.*origin/)).toBeTruthy();
    const confirm = within(card).getByRole('button', { name: 'Confirmar envio' });
    fireEvent.click(confirm, { detail: 0 });
    await flush();
    expect(sent(t.request, 'git_push')).toHaveLength(1);
    fireEvent.click(confirm, { detail: 1 });
    await flush();
    expect(sent(t.request, 'git_push')[1]).toEqual({ type: 'git_push', sessionId: 's1', cardId: CARD.cardId });
    expect(screen.getByText('Enviei 2 commits do ramo feat/x para o origin.')).toBeTruthy();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('Cancelar drops the card without pushing', async () => {
    const t = mount(daemon({ git_push: () => ({ card: CARD }) }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Enviar (push)' }), { detail: 1 });
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(sent(t.request, 'git_push')).toHaveLength(1);
  });

  it('on the default branch push stays off unless "enviar direto" is ticked (and never for an isolated branch)', async () => {
    mount(daemon({ git_status: () => baseStatus({ branch: 'main' }) }));
    await flush();
    const push = () => screen.getByRole('button', { name: 'Enviar (push)' }) as HTMLButtonElement;
    expect(push().disabled).toBe(true);
    expect(screen.getByText(/não envia direto para ele/)).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: /enviar direto para main/ }));
    expect(push().disabled).toBe(false);
    cleanup();
    mount(daemon({ git_status: () => baseStatus({ branch: 'main', isolated: true }) }));
    await flush();
    expect(screen.queryByRole('checkbox', { name: /enviar direto/ })).toBeNull();
    expect(push().disabled).toBe(true);
  });

  it('a "direto" push asks the card with direto and confirms with it', async () => {
    const card = { ...CARD, direct: true, branch: 'main' };
    const t = mount(daemon({ git_status: () => baseStatus({ branch: 'main' }), git_push: (r) => (r.cardId ? { branch: 'main', remote: 'origin', commits: 1, summary: 'ok' } : { card }) }));
    await flush();
    fireEvent.click(screen.getByRole('checkbox', { name: /enviar direto para main/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Enviar (push)' }), { detail: 1 });
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar envio' }), { detail: 1 });
    await flush();
    expect(sent(t.request, 'git_push')).toEqual([
      { type: 'git_push', sessionId: 's1', direto: true },
      { type: 'git_push', sessionId: 's1', cardId: CARD.cardId, direto: true },
    ]);
  });

  it('PR: needs a title and a real click; the card is shown and a real click on it opens the PR', async () => {
    const prCard = { ...CARD, action: 'pr', base: 'main', text: 'Abrir um pull request no GitHub: de "feat/x" para "main" (2 commits), no remoto o.' };
    const t = mount(daemon({ git_pr: (r) => (r.cardId ? { url: 'https://github.com/o/r/pull/7', draft: true } : { card: prCard }) }));
    await flush();
    const open = screen.getByRole('button', { name: 'Abrir PR' }) as HTMLButtonElement;
    expect(open.disabled).toBe(true); // no title yet
    fireEvent.change(screen.getByLabelText('Título do PR'), { target: { value: 'feat: x' } });
    fireEvent.change(screen.getByLabelText('Corpo do PR'), { target: { value: 'corpo' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /rascunho/ }));
    fireEvent.click(open, { detail: 0 });
    await flush();
    expect(sent(t.request, 'git_pr')).toHaveLength(0);
    fireEvent.click(open, { detail: 1 });
    await flush();
    expect(sent(t.request, 'git_pr')[0]).toEqual({ type: 'git_pr', sessionId: 's1', title: 'feat: x', body: 'corpo', draft: true });
    expect(screen.getByText(/de "feat\/x" para "main"/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar PR' }), { detail: 1 });
    await flush();
    expect(sent(t.request, 'git_pr')[1]).toEqual({ type: 'git_pr', sessionId: 's1', title: 'feat: x', body: 'corpo', cardId: CARD.cardId, draft: true });
    expect(screen.getByText(/Pull request aberto \(rascunho\): https:\/\/github\.com\/o\/r\/pull\/7/)).toBeTruthy();
  });

  it('shows a refusal of the daemon in Portuguese and stays usable', async () => {
    mount(daemon({ git_push: () => { throw new Error('o repositório não tem o remoto "origin"'); } }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Enviar (push)' }), { detail: 1 });
    await flush();
    expect(screen.getByText('o repositório não tem o remoto "origin"')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Enviar (push)' }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('o botão "Mudanças" da janela da sessão', () => {
  const actions: WindowActions = { focus: vi.fn(), move: vi.fn(), resize: vi.fn(), minimize: vi.fn(), toggleMaximize: vi.fn(), stop: vi.fn(), close: vi.fn() };
  const win = { x: 0, y: 0, w: 720, h: 420, z: 1, minimized: false, maximized: false };
  const view = (git: boolean | undefined) => {
    const request = vi.fn(async () => baseStatus({ files: [] }));
    const rpc = { request, pickFolder: vi.fn(), dispose: vi.fn() } as unknown as Rpc;
    render(<SessionWindow session={session()} win={win} focused zoom={() => 1} actions={actions} rpc={rpc} subscribeOutput={() => () => {}} {...(git !== undefined ? { git } : {})} />);
    return request;
  };

  it('appears only for a git project and opens the panel', async () => {
    view(undefined);
    expect(screen.queryByRole('button', { name: 'Mudanças' })).toBeNull();
    cleanup();
    view(false);
    expect(screen.queryByRole('button', { name: 'Mudanças' })).toBeNull();
    cleanup();
    const request = view(true);
    fireEvent.click(screen.getByRole('button', { name: 'Mudanças' }));
    await flush();
    expect(screen.getByRole('dialog', { name: 'Mudanças do projeto' })).toBeTruthy();
    expect(request).toHaveBeenCalledWith({ type: 'git_status', sessionId: 's1' }, expect.any(Number));
  });
});

describe('Mudanças: the brain\'s proposed commit message (propor_commit) only fills the box', () => {
  const PROPOSAL = 'feat: add the landing page\n\n- a.txt';
  function open(over: { proposal?: string; readOnly?: boolean } = {}) {
    const request = vi.fn(async (r: Req) => daemon()(r));
    const rpc = { request, pickFolder: vi.fn(), dispose: vi.fn() } as unknown as Rpc;
    const taken = vi.fn();
    const ui = (proposal: string | undefined) => (
      <ChangesPanel session={session()} rpc={rpc} onClose={() => {}} onProposalTaken={taken} {...(proposal !== undefined ? { proposal } : {})} {...(over.readOnly ? { readOnly: true } : {})} />
    );
    const r = render(ui(over.proposal));
    return { request, taken, rerender: (p: string | undefined) => r.rerender(ui(p)) };
  }
  const box = () => document.getElementById('jch-message') as HTMLTextAreaElement;

  it('fills an empty box, says it is a proposal to review, hands the proposal back once, and sends no commit, push or PR', async () => {
    const t = open({ proposal: PROPOSAL });
    await flush();
    expect(box().value).toBe(PROPOSAL);
    expect(screen.getByText(/proposta do Jarbas/i)).toBeTruthy();
    expect(screen.getByText(/nada foi commitado/i)).toBeTruthy();
    expect(t.taken).toHaveBeenCalledTimes(1);
    for (const type of ['git_commit', 'git_push', 'git_pr']) expect(sent(t.request, type), type).toEqual([]);
  });

  it('a proposal that arrives while the panel is open fills the box too; typing in the box clears the "proposal" note', async () => {
    const t = open();
    await flush();
    expect(box().value).toBe('');
    t.rerender(PROPOSAL);
    await flush();
    expect(box().value).toBe(PROPOSAL);
    fireEvent.change(box(), { target: { value: `${PROPOSAL} edited` } });
    expect(screen.queryByText(/nada foi commitado/i)).toBeNull();
  });

  it('never overwrites what the user already wrote: the proposal waits behind "Usar a proposta"', async () => {
    const t = open();
    await flush();
    fireEvent.change(box(), { target: { value: 'my own message' } });
    t.rerender(PROPOSAL);
    await flush();
    expect(box().value).toBe('my own message');
    fireEvent.click(screen.getByRole('button', { name: 'Usar a proposta' }));
    expect(box().value).toBe(PROPOSAL);
    expect(screen.queryByRole('button', { name: 'Usar a proposta' })).toBeNull();
    expect(t.taken).toHaveBeenCalled();
  });

  it('the commit still needs the user\'s click: the proposal alone never sends git_commit', async () => {
    const t = open({ proposal: PROPOSAL });
    await flush();
    await flush();
    expect(sent(t.request, 'git_commit')).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: /^Commit \(/ }));
    await flush();
    expect(sent(t.request, 'git_commit')).toHaveLength(1);
    expect(sent(t.request, 'git_commit')[0]).toMatchObject({ message: PROPOSAL });
  });

  it('the read-only panel (a session window) has no box and takes no proposal', async () => {
    const t = open({ proposal: PROPOSAL, readOnly: true });
    await flush();
    expect(box()).toBeNull();
    expect(t.taken).not.toHaveBeenCalled();
  });

  it('the Mudanças button marks a waiting proposal and the panel it opens uses it', async () => {
    const request = vi.fn(async (r: Req) => daemon()(r));
    const rpc = { request, pickFolder: vi.fn(), dispose: vi.fn() } as unknown as Rpc;
    const taken = vi.fn();
    render(<ChangesButton session={session()} rpc={rpc} proposal={PROPOSAL} onProposalTaken={taken} />);
    const btn = screen.getByRole('button', { name: /Mudanças/ });
    expect(btn.getAttribute('data-proposal')).toBe('true');
    expect(btn.getAttribute('title')).toMatch(/proposta/i);
    expect(taken).not.toHaveBeenCalled();
    fireEvent.click(btn);
    await flush();
    expect(box().value).toBe(PROPOSAL);
    expect(taken).toHaveBeenCalledTimes(1);
  });
});

describe('sessionHasGit', () => {
  const project = (over: Record<string, unknown>) => ({ root: 'c:\\proj', displayRoot: 'C:\\proj', realRoot: 'C:\\proj', name: 'p', createdAt: 1, ...over });
  it('is true for an isolated branch or a registered project the daemon saw as git', () => {
    expect(sessionHasGit({ projectRoot: 'C:\\proj', worktree: { path: 'x', branch: 'jarbas/a' } }, [])).toBe(true);
    expect(sessionHasGit({ projectRoot: 'C:\\proj' }, [project({ git: true })] as never)).toBe(true);
    expect(sessionHasGit({ projectRoot: 'C:\\proj\\' }, [project({ git: true })] as never)).toBe(true);
    expect(sessionHasGit({ projectRoot: 'C:\\proj' }, [project({})] as never)).toBe(false);
    expect(sessionHasGit({ projectRoot: 'C:\\other' }, [project({ git: true })] as never)).toBe(false);
  });
});
