// @vitest-environment jsdom
import type { Project, Routine, SkillPreview, SkillProposal, SkillSourceRecord, SkillView } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LINK_PROBLEM, SkillsDialog } from '../../src/renderer/dialogs/Skills';
import type { SkillActions } from '../../src/renderer/skills/actions';
import { RUN_ARGS_PROBLEM, STALE_TEXT, TAMPERED_NOTE } from '../../src/renderer/skills/model';
import { initialState } from '../../src/renderer/state/reducers';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => cleanup());

const A12 = 'a'.repeat(12);
const view = (nome: string, patch: Partial<SkillView> = {}): SkillView => ({ nome, descricao: `faz ${nome}`, origem: 'proposta', versao: A12, disponivelParaSessoes: true, automatica: false, estado: 'ok', instaladaEm: 1_700_000_000_000, fonte: null, ...patch });
const proposal = (id: number, patch: Partial<SkillProposal> = {}): SkillProposal => ({ id, name: 'eco', description: 'Ecoa o pedido', body: 'Repita o pedido.', reason: 'repetiu', status: 'pendente', reflectionId: 4, createdAt: 1, expiresAt: 1_800_000_000_000, kind: 'nova', baseSha: null, ...patch } as SkillProposal);
const preview = (patch: Partial<SkillPreview> = {}): SkillPreview => ({
  previewId: 'pv1',
  contentSha256: 'b'.repeat(64),
  origem: 'proposta',
  kind: 'nova',
  nome: 'eco',
  skillMdFinal: '---\nname: eco\ndescription: Ecoa o pedido\ndisable-model-invocation: true\n---\nRepita o pedido.\n',
  arquivos: [{ caminho: 'SKILL.md', bytes: 90 }],
  bytes: 90,
  removidoNaNormalizacao: [],
  diff: null,
  aviso: [],
  fonte: null,
  expiraEm: 1_900_000_000_000,
  ...patch,
});
const project: Project = { root: 'c:\\work\\app', displayRoot: 'C:\\Work\\App', realRoot: 'C:\\Work\\App', name: 'app', createdAt: 1 };
const github: SkillSourceRecord = { id: 1, kind: 'github', owner: 'acme', repo: 'skills', ref: 'main', addedAt: 1 };

function mount(o: { skills?: SkillView[]; proposals?: SkillProposal[]; routines?: Routine[]; sources?: SkillSourceRecord[]; trustedOnly?: boolean; actions?: Partial<SkillActions> } = {}) {
  const actions = {
    list: vi.fn(async () => o.skills ?? []),
    get: vi.fn(),
    setFlags: vi.fn(async (name: string) => view(name)),
    remove: vi.fn(async () => null),
    restore: vi.fn(),
    proposals: vi.fn(async () => o.proposals ?? []),
    dismissProposal: vi.fn(async () => null),
    previewProposal: vi.fn(async () => preview()),
    approve: vi.fn(async () => view('eco')),
    sources: vi.fn(async () => o.sources ?? []),
    addSource: vi.fn(async () => github),
    removeSource: vi.fn(async () => null),
    browse: vi.fn(),
    previewFromSource: vi.fn(),
    checkUpdate: vi.fn(),
    run: vi.fn(),
    ...o.actions,
  } as unknown as SkillActions;
  const dispatch = vi.fn();
  const state = { ...initialState, skills: o.skills ?? [], skillProposals: o.proposals ?? [], projects: [project], ...(o.routines ? { routines: { routines: o.routines } } : {}) };
  const r = render(<SkillsDialog state={state} actions={actions} dispatch={dispatch} onClose={vi.fn()} trustedOnly={o.trustedOnly ?? false} />);
  return { actions, dispatch, ...r };
}
const btn = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
const click = (el: HTMLElement, detail = 1) => fireEvent.click(el, { detail });
const tab = (name: string) => click(screen.getByRole('tab', { name: new RegExp(name) }));
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

describe('SkillsDialog: Instaladas', () => {
  it('lists each state (ok, alterada_fora) with origin, version and "Só Claude Code" under Detalhes; an altered skill offers restore/accept, not run', () => {
    mount({ skills: [view('eco'), view('velha', { estado: 'alterada_fora', fonte: { tipo: 'github', rotulo: `acme/skills@${A12}` } })] });
    const list = screen.getByRole('list', { name: 'Skills instaladas' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]!.textContent).toContain('criada pelo Jarbas numa reflexão');
    expect(items[0]!.textContent).toContain(`versão ${A12}`);
    expect(items[0]!.textContent).toContain('Só Claude Code');
    expect(items[1]!.textContent).toContain(TAMPERED_NOTE);
    expect(btn('Restaurar a aprovada: velha')).toBeTruthy();
    expect(btn('Aceitar esta: velha')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Rodar: velha' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Verificar atualização: velha' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Verificar atualização: eco' })).toBeNull();
  });

  it('the switches send the flag only on a real activation (not a double click) and nothing on mount', () => {
    const t = mount({ skills: [view('eco')] });
    expect(t.actions.setFlags).not.toHaveBeenCalled();
    const sessions = screen.getByRole('checkbox', { name: 'Usar nas sessões: eco' });
    click(sessions, 2);
    expect(t.actions.setFlags).not.toHaveBeenCalled();
    click(sessions, 1);
    expect(t.actions.setFlags).toHaveBeenCalledWith('eco', { disponivelParaSessoes: false });
    const auto = screen.getByRole('checkbox', { name: 'Usar sem eu pedir: eco' });
    expect((auto as HTMLInputElement).checked).toBe(false);
  });

  it('Rodar is disabled when the computer cannot run skills, and the daemon\'s reason is said once for all cards', () => {
    const why = 'Para rodar skills daqui, atualize o Claude Code e reabra o Jarbas.';
    mount({ skills: [view('eco', { bloqueio: why }), view('outra', { bloqueio: why })] });
    expect(btn('Rodar: eco').disabled).toBe(true);
    expect(btn('Rodar: outra').disabled).toBe(true);
    expect(screen.getAllByText(why)).toHaveLength(1);
    expect(btn('Rodar: eco').getAttribute('aria-describedby')).toBe(screen.getByRole('note').id);
  });

  it('the tabs move with the arrow keys and one panel is named by the chosen tab', () => {
    mount({});
    const first = screen.getByRole('tab', { name: 'Instaladas' });
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    const second = screen.getByRole('tab', { name: 'Propostas' });
    expect(second.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(second);
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(second.id);
  });

  it('Rodar opens the mini form (project, one-line request); a quote is refused; the real click runs it', async () => {
    const t = mount({ skills: [view('eco')], actions: { run: vi.fn(async () => ({ title: 'Skill eco' })) as never } });
    click(btn('Rodar: eco'));
    expect((btn('Abrir sessão')).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Projeto'), { target: { value: project.root } });
    fireEvent.change(screen.getByLabelText('Pedido'), { target: { value: 'diga "oi"' } });
    expect(screen.getByText(RUN_ARGS_PROBLEM)).toBeTruthy();
    expect(btn('Abrir sessão').disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Pedido'), { target: { value: 'resuma o dia' } });
    click(btn('Abrir sessão'), 0);
    expect(t.actions.run).not.toHaveBeenCalled();
    click(btn('Abrir sessão'), 1);
    expect(t.actions.run).toHaveBeenCalledWith('eco', project.root, 'resuma o dia', A12);
    await flush();
    expect(screen.getByRole('status').textContent).toContain('Sessão aberta');
  });

  it('Remover asks "Confirmar: remover" and only a real click on the second button removes', async () => {
    const t = mount({ skills: [view('eco')] });
    click(btn('Remover: eco'), 0);
    expect(screen.queryByRole('button', { name: 'Confirmar: remover eco' })).toBeNull();
    click(btn('Remover: eco'), 1);
    expect(t.actions.remove).not.toHaveBeenCalled();
    click(btn('Confirmar: remover eco'), 2);
    expect(t.actions.remove).not.toHaveBeenCalled();
    click(btn('Confirmar: remover eco'), 1);
    expect(t.actions.remove).toHaveBeenCalledWith('eco');
    await flush();
  });

  it('check update: "sem novidade" is a note; a new version opens the preview with the diff and "usada por N rotinas"', async () => {
    const routine: Routine = { id: 'r', name: 'R', enabled: false, trigger: { kind: 'start' }, actions: [{ kind: 'run_skill', skill: 'eco', projectId: project.root }] };
    const t = mount({
      skills: [view('eco', { fonte: { tipo: 'github', rotulo: `acme/skills@${A12}` }, origem: 'github' })],
      routines: [routine],
      actions: { checkUpdate: vi.fn().mockResolvedValueOnce({ semNovidade: true }).mockResolvedValueOnce(preview({ kind: 'melhoria', origem: 'github', diff: '--- instalada\n+++ nova\n@@ -1,1 +1,2 @@\n Repita.\n+Passo novo.\n-Passo velho.' })) as never },
    });
    click(btn('Verificar atualização: eco'));
    await flush();
    expect(screen.getByRole('status').textContent).toContain('Sem novidade');
    click(btn('Verificar atualização: eco'));
    await flush();
    expect(t.actions.checkUpdate).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/usada por 1 rotina/)).toBeTruthy();
    const diff = screen.getByLabelText('Diferenças com a versão instalada');
    expect(diff.querySelector('[data-kind="add"]')!.textContent).toContain('adicionada +Passo novo.');
    expect(diff.querySelector('[data-kind="del"]')!.textContent).toContain('removida -Passo velho.');
    expect(btn('Atualizar')).toBeTruthy();
  });

  it('a push (new skills in the state) shows the new list', () => {
    const t = mount({ skills: [view('eco')] });
    const state = { ...initialState, skills: [view('eco'), view('nova-skill')], skillProposals: [], projects: [project] };
    t.rerender(<SkillsDialog state={state} actions={t.actions} dispatch={t.dispatch} onClose={vi.fn()} trustedOnly={false} />);
    expect(within(screen.getByRole('list', { name: 'Skills instaladas' })).getAllByRole('listitem')).toHaveLength(2);
  });
});

describe('SkillsDialog: Propostas and the preview rule', () => {
  it('no Aprovar/Instalar button exists before the preview is on screen; the preview then shows the whole text', async () => {
    const t = mount({ proposals: [proposal(1)] });
    tab('Propostas');
    expect(screen.queryByRole('button', { name: /Aprovar e instalar/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Instalar$/ })).toBeNull();
    click(btn('Ver conteúdo e aprovar: eco'));
    await flush();
    expect(t.actions.previewProposal).toHaveBeenCalledWith(1, undefined);
    expect(screen.getByLabelText('Conteúdo da skill').textContent).toContain('Repita o pedido.');
    expect(screen.getByLabelText('Conteúdo da skill').textContent).toContain('disable-model-invocation: true');
    expect(btn('Aprovar e instalar').disabled).toBe(false);
  });

  it('approving sends previewId and the exact hash only after a real click: keyboard, double click and synthetic (trusted only) send nothing', async () => {
    const t = mount({ proposals: [proposal(1)] });
    tab('Propostas');
    click(btn('Ver conteúdo e aprovar: eco'));
    await flush();
    click(btn('Aprovar e instalar'), 0);
    click(btn('Aprovar e instalar'), 2);
    expect(t.actions.approve).not.toHaveBeenCalled();
    click(btn('Aprovar e instalar'), 1);
    expect(t.actions.approve).toHaveBeenCalledWith('pv1', 'b'.repeat(64));
    await flush();
    expect(screen.getByRole('status').textContent).toContain('instalada');
    cleanup();
    // with trusted-only (the real setting) a synthetic click does nothing
    const u = mount({ proposals: [proposal(1)], trustedOnly: true, actions: { previewProposal: vi.fn(async () => preview()) } });
    tab('Propostas');
    fireEvent.click(btn('Ver conteúdo e aprovar: eco'), { detail: 1 });
    await flush();
    expect(u.actions.previewProposal).not.toHaveBeenCalled();
  });

  it('a denied native confirmation (the daemon-side error) keeps the preview and shows the refusal; nothing else is sent', async () => {
    const t = mount({ proposals: [proposal(1)], actions: { approve: vi.fn().mockRejectedValue(new Error('a confirmação foi negada: nada foi instalado nem adicionado')) as never } });
    tab('Propostas');
    click(btn('Ver conteúdo e aprovar: eco'));
    await flush();
    click(btn('Aprovar e instalar'));
    await flush();
    expect(screen.getByRole('alert').textContent).toContain('a confirmação foi negada');
    expect(t.actions.approve).toHaveBeenCalledTimes(1);
    expect(btn('Aprovar e instalar')).toBeTruthy();
  });

  it('an improvement shows the diff; "a skill mudou" disables Aprovar (in the list and in the preview)', async () => {
    const t = mount({
      skills: [view('eco', { versao: 'c'.repeat(12) })],
      proposals: [proposal(2, { kind: 'melhoria', baseSha: 'd'.repeat(64) })],
      actions: { previewProposal: vi.fn(async () => preview({ kind: 'melhoria', diff: '--- instalada\n+++ nova\n+nova', aviso: ['a skill mudou depois desta proposta: peça uma nova reflexão ou descarte esta'] })) as never },
    });
    tab('Propostas');
    expect(screen.getByText(STALE_TEXT)).toBeTruthy();
    click(btn('Ver conteúdo e aprovar: eco'));
    await flush();
    expect(screen.getByLabelText('Diferenças com a versão instalada')).toBeTruthy();
    expect(btn('Atualizar').disabled).toBe(true);
    expect(t.actions.approve).not.toHaveBeenCalled();
  });

  it('editing the draft previews the edited fields; dismissing needs a real click and installs nothing', async () => {
    const t = mount({ proposals: [proposal(1)] });
    tab('Propostas');
    click(btn('Editar rascunho: eco'));
    fireEvent.change(screen.getByLabelText('Texto do rascunho'), { target: { value: 'Outro texto.' } });
    click(btn('Ver prévia do rascunho: eco'));
    await flush();
    expect(t.actions.previewProposal).toHaveBeenCalledWith(1, { description: 'Ecoa o pedido', body: 'Outro texto.' });
    click(btn('Voltar'));
    click(btn('Descartar: eco'), 0);
    expect(t.actions.dismissProposal).not.toHaveBeenCalled();
    click(btn('Descartar: eco'), 1);
    expect(t.actions.dismissProposal).toHaveBeenCalledWith(1);
    await flush();
    expect(t.actions.approve).not.toHaveBeenCalled();
  });

  it('malicious text is shown as plain text: no element is created and hidden characters are visible', async () => {
    const rlo = String.fromCharCode(0x202e);
    const evil = `<script>alert(1)</script> [[x]] ![](http://x) <a href="http://evil">l</a> ${rlo}oculto`;
    const t = mount({ proposals: [proposal(1, { description: evil, reason: evil })], actions: { previewProposal: vi.fn(async () => preview({ skillMdFinal: evil, aviso: [evil], removidoNaNormalizacao: [evil] })) as never } });
    tab('Propostas');
    expect(t.container.ownerDocument.body.querySelector('script, img, a')).toBeNull();
    click(btn('Ver conteúdo e aprovar: eco'));
    await flush();
    const body = t.container.ownerDocument.body;
    expect(body.querySelector('script, img, a')).toBeNull();
    expect(screen.getByLabelText('Conteúdo da skill').textContent).toContain('<script>alert(1)</script> [[x]] ![](http://x)');
    expect(screen.getByLabelText('Conteúdo da skill').textContent).toContain('⟦U+202E⟧oculto');
    expect(body.innerHTML).not.toContain(rlo);
  });

  it('every extra file is shown in full as plain text (hidden characters visible), not only its path and size', async () => {
    const rlo = String.fromCharCode(0x202e);
    const extra = `Passo extra ${rlo}oculto <script>x</script>`;
    mount({ proposals: [proposal(1)], actions: { previewProposal: vi.fn(async () => preview({ arquivos: [{ caminho: 'SKILL.md', bytes: 90 }, { caminho: 'notas/guia.md', bytes: extra.length, conteudo: extra }] })) as never } });
    tab('Propostas');
    click(btn('Ver conteúdo e aprovar: eco'));
    await flush();
    const shown = screen.getByLabelText('Conteúdo de notas/guia.md');
    expect(shown.textContent).toContain('Passo extra ⟦U+202E⟧oculto <script>x</script>');
    expect(shown.ownerDocument.body.querySelector('script')).toBeNull();
  });
});

describe('SkillsDialog: Fontes', () => {
  it('adding a source needs a real click and sends the exact source (main asks the native confirmation); the list starts empty', async () => {
    const t = mount({});
    tab('Fontes');
    await flush();
    expect(screen.getByText(/Escolha de onde buscar skills/)).toBeTruthy();
    expect(screen.queryByLabelText('Busca')).toBeNull();
    fireEvent.change(screen.getByLabelText('Link do repositório no GitHub'), { target: { value: 'https://github.com/acme/skills.git' } });
    click(btn('Adicionar do GitHub'), 0);
    expect(t.actions.addSource).not.toHaveBeenCalled();
    click(btn('Adicionar do GitHub'), 1);
    expect(t.actions.addSource).toHaveBeenCalledWith({ kind: 'github', owner: 'acme', repo: 'skills', ref: 'main' });
    await flush();
  });

  it('a link that is not a repository is refused with a sentence and nothing is sent; "owner/repo" and a branch are accepted', async () => {
    const t = mount({});
    tab('Fontes');
    await flush();
    const link = screen.getByLabelText('Link do repositório no GitHub');
    for (const bad of ['github.com/acme', 'https://gitlab.com/a/b', 'https://github.com/a/b/tree/x', 'a/..']) {
      fireEvent.change(link, { target: { value: bad } });
      click(btn('Adicionar do GitHub'));
      expect(screen.getByRole('alert').textContent).toBe(LINK_PROBLEM);
    }
    expect(t.actions.addSource).not.toHaveBeenCalled();
    fireEvent.change(link, { target: { value: 'acme/skills/' } });
    fireEvent.change(screen.getByLabelText('Branch, tag ou commit'), { target: { value: 'v2' } });
    click(btn('Adicionar do GitHub'));
    expect(t.actions.addSource).toHaveBeenCalledWith({ kind: 'github', owner: 'acme', repo: 'skills', ref: 'v2' });
    await flush();
  });

  it('"Adicionar OpenClaw" (Lote G) is one real click that sends the fixed openclaw/skills source, and it is off once the source is on the list', async () => {
    const t = mount({});
    tab('Fontes');
    await flush();
    expect((btn('Adicionar OpenClaw') as HTMLButtonElement).disabled).toBe(false);
    click(btn('Adicionar OpenClaw'), 0);
    expect(t.actions.addSource).not.toHaveBeenCalled();
    click(btn('Adicionar OpenClaw'), 1);
    expect(t.actions.addSource).toHaveBeenCalledWith({ kind: 'github', owner: 'openclaw', repo: 'skills', ref: 'main' });
    cleanup();
    mount({ sources: [{ ...github, owner: 'openclaw', repo: 'skills' }] });
    tab('Fontes');
    await flush();
    expect((btn('Adicionar OpenClaw') as HTMLButtonElement).disabled).toBe(true);
  });

  it('search lists results with owner/repo@sha12; "Ver e instalar" opens the preview (nothing is installed by it)', async () => {
    const sha = 'e'.repeat(40);
    const t = mount({
      sources: [github],
      actions: {
        browse: vi.fn(async () => ({ commitSha: sha, items: [{ path: 'skills/publicar/SKILL.md', name: 'publicar', description: 'Publica', bytes: 100 }] })) as never,
        previewFromSource: vi.fn(async () => preview({ origem: 'github', nome: 'publicar', fonte: { tipo: 'github', rotulo: `acme/skills@${sha.slice(0, 12)}` } })) as never,
      },
    });
    tab('Fontes');
    await flush();
    click(btn('Procurar em acme/skills (main)'));
    await flush();
    expect(t.actions.browse).toHaveBeenCalledWith(1, undefined);
    expect(screen.getByText(new RegExp(`acme/skills@${sha.slice(0, 12)}`))).toBeTruthy();
    click(btn('Ver e instalar: publicar'));
    await flush();
    expect(t.actions.previewFromSource).toHaveBeenCalledWith(1, 'skills/publicar/SKILL.md', sha);
    expect(screen.getByText(new RegExp(`Origem: GitHub · acme/skills@${sha.slice(0, 12)}`))).toBeTruthy();
    expect(t.actions.approve).not.toHaveBeenCalled();
  });
});
