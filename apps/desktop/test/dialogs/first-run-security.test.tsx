// @vitest-environment jsdom
import type { ExternalIndexStatus, ExternalSession } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExternalSessionsDialog } from '../../src/renderer/dialogs/ExternalSessions';
import { FirstRunAccounts } from '../../src/renderer/dialogs/FirstRunAccounts';
import { FirstRunSessions } from '../../src/renderer/dialogs/FirstRunSessions';
import type { ExternalActions } from '../../src/renderer/external/actions';
import type { OnboardingActions } from '../../src/renderer/first-run/actions';
import { initialState } from '../../src/renderer/state/reducers';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

/** Everything the daemon could send a page that must be plain text: bidi, ESC sequences, zero width, markup. */
const EVIL = 'x\u202E\u001b[2J\u200B<img src=x onerror=alert(1)>';
const UUID = '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d';
const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const click = (el: HTMLElement) => fireEvent.click(el, { detail: 1 });

/** No element came from the text, no control or invisible character is on screen. */
function expectPlainText(): void {
  expect(document.body.innerHTML).not.toContain('<img');
  expect(document.querySelector('img')).toBeNull();
  const text = document.body.textContent ?? '';
  for (const c of ['\u202E', '\u001b', '\u200B']) expect(text.includes(c), JSON.stringify(c)).toBe(false);
}

describe('first-run and names: nothing the daemon sends reaches the DOM unsanitized', () => {
  it('the accounts step: version and every state are plain text; a raw error becomes a fixed label', async () => {
    const onboarding: OnboardingActions = {
      accounts: vi.fn(async () => ({ accounts: [{ provider: 'claude' as const, state: 'logged_out' as const, version: EVIL }, { provider: 'codex' as const, state: 'unknown' as const }], checkedAt: 1 })),
      openLogin: vi.fn(async () => {
        throw new Error(`C:\\segredo ${EVIL}`);
      }),
      firstRun: vi.fn(),
      getName: vi.fn(async () => ''),
      setName: vi.fn(async () => {}),
      getStyle: vi.fn(),
      setStyle: vi.fn(),
      autonomyLevel: vi.fn(),
      setLevel: vi.fn(),
    };
    render(<FirstRunAccounts onboarding={onboarding} trustedOnly={false} />);
    await flush();
    expectPlainText();
    click(screen.getAllByRole('button', { name: /Abrir o terminal para conectar/ })[0]!);
    await flush();
    expectPlainText();
    expect(document.body.textContent).not.toContain('segredo');
  });

  it('the sessions step: folder names are clean and an error shows only the fixed label', async () => {
    const status: ExternalIndexStatus = {
      mode: 'off',
      scanning: false,
      persisted: false,
      total: 2,
      byProvider: { claude: 2, codex: 0, opencode: 0 },
      folders: [{ cwd: `C:\\${EVIL}`, count: 1 }, { cwd: 'C:\\ok', count: 1 }],
      scopeFolders: [],
    };
    const external = { indexStatus: vi.fn(async () => status), setIndex: vi.fn(async () => Promise.reject(new Error(`C:\\segredo ${EVIL}`))) } as unknown as ExternalActions;
    render(<FirstRunSessions external={external} trustedOnly={false} />);
    await flush();
    click(screen.getByRole('button', { name: /Escolher pastas/ }));
    expectPlainText();
    click(screen.getByRole('button', { name: 'Voltar' }));
    click(screen.getByRole('button', { name: /Sim, conhecer todas/ }));
    await flush();
    expectPlainText();
    expect(document.body.textContent).toContain('não consegui falar com o Jarbas');
    expect(document.body.textContent).not.toContain('segredo');
  });

  it('the external sessions dialog: title, alias and folder are clean; a refused rename is a fixed label', async () => {
    const session: ExternalSession = { provider: 'claude', externalId: UUID, title: EVIL, alias: EVIL, cwd: `D:\\${EVIL}`, startedAt: 1, updatedAt: 2, messages: 1, resumable: true, recentlyActive: true };
    const status: ExternalIndexStatus = { mode: 'all', scanning: false, persisted: true, total: 1, byProvider: { claude: 1, codex: 0, opencode: 0 }, folders: [{ cwd: 'D:\\x', count: 1 }], scopeFolders: [] };
    const actions = {
      list: vi.fn(async () => [session]),
      indexStatus: vi.fn(async () => status),
      setIndex: vi.fn(async () => status),
      renameExternal: vi.fn(async () => Promise.reject(new Error(`C:\\segredo ${EVIL}`))),
      importSession: vi.fn(),
      handoff: vi.fn(),
      createTask: vi.fn(),
      spawn: vi.fn(),
      chatExportPick: vi.fn(),
      copy: vi.fn(),
      openChat: vi.fn(),
    } as unknown as ExternalActions;
    render(<ExternalSessionsDialog state={{ ...initialState, conn: 'open' }} actions={actions} onClose={vi.fn()} trustedOnly={false} windows />);
    await flush();
    click(screen.getAllByRole('option')[0]!);
    expectPlainText();
    click(screen.getByRole('button', { name: 'Renomear…' }));
    fireEvent.change(screen.getByRole('textbox', { name: /Apelido/ }), { target: { value: 'Novo' } });
    click(screen.getByRole('button', { name: 'Salvar' }));
    await flush();
    expectPlainText();
    expect(document.body.textContent).toContain('não consegui renomear');
    expect(document.body.textContent).not.toContain('segredo');
  });
});
