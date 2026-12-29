// @vitest-environment jsdom
import { BackupCode, BackupPhase, type BackupState, BackupRendererRequest } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JarbasApi } from '../../src/shared/ipc';
import { type BackupActions, backupActions } from '../../src/renderer/backup/actions';
import { ASIDE_CONFIRM, ASIDE_DANGER, BACKUP_CODE_LABEL, NO_STATE, PHASE_LABEL, activeSessionsLabel, backupStatus, countsLabel, formatBytes, wordMatches } from '../../src/renderer/backup/model';
import { BackupDialog } from '../../src/renderer/dialogs/Backup';
import { initialState } from '../../src/renderer/state/reducers';
import type { UiState } from '../../src/renderer/state/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const idle: BackupState = { auto: { enabled: false }, asides: 0 };
const pending: BackupState = {
  ...idle,
  pending: { id: '0123456789abcdef', folder: 'D:\\Jarbas Backups\\jarbas-backup-2026-10-07-101010', backupAt: new Date(2026, 9, 7, 10, 10, 10).getTime(), appVersion: '0.0.0', userVersion: 9, counts: { sessions: 2, tasks: 1, memories: 3 }, recordings: true },
};
const uiState = (backup: BackupState | null): UiState => ({ ...initialState, conn: 'open', ...(backup ? { backup } : {}) });
/** `null`: no backup_state has arrived yet (an `undefined` argument would take the default). */
function mount(backup: BackupState | null = idle, trustedOnly = false) {
  const actions = { run: vi.fn(), autoSet: vi.fn(), autoFolder: vi.fn(), restorePick: vi.fn(), restoreConfirm: vi.fn(), restoreCancel: vi.fn(), asideDelete: vi.fn() } satisfies BackupActions;
  const onClose = vi.fn();
  const r = render(<BackupDialog state={uiState(backup)} actions={actions} onClose={onClose} trustedOnly={trustedOnly} />);
  const push = (n: BackupState) => r.rerender(<BackupDialog state={uiState(n)} actions={actions} onClose={onClose} trustedOnly={trustedOnly} />);
  return { actions, onClose, push };
}
const btn = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
const box = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement;
const status = () => document.querySelector('[data-ui="backup-status"]')!.textContent;
/** A real single mouse click (isRealClick: detail 1; trustedOnly is off in these tests). */
const click = (el: HTMLElement) => fireEvent.click(el, { detail: 1 });

describe('BackupDialog (spec 3S-1 §3)', () => {
  it('before any backup_state: the unavailable view, nothing else', () => {
    const t = mount(null);
    expect(screen.getByRole('dialog', { name: 'Backup' })).toBeTruthy();
    expect(screen.getByText(NO_STATE)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Fazer backup agora' })).toBeNull();
    fireEvent.click(btn('Fechar'));
    expect(t.onClose).toHaveBeenCalledTimes(1);
  });

  it('"Fazer backup agora" sends backup_run with the recordings flag and holds the dialog until the next backup_state', () => {
    const t = mount();
    expect(status()).toBe('nenhum backup ainda');
    fireEvent.click(btn('Fazer backup agora'));
    expect(t.actions.run).toHaveBeenCalledWith(false);
    expect(btn('Fazer backup agora').disabled).toBe(true);
    // one message per click: a second click while held sends nothing
    fireEvent.click(btn('Fazer backup agora'));
    expect(t.actions.run).toHaveBeenCalledTimes(1);
    t.push({ ...idle, busy: 'backup', phase: 'copy' });
    expect(status()).toBe(`backup em andamento: ${PHASE_LABEL.copy}`);
    expect(btn('Fazer backup agora').disabled).toBe(true);
    t.push({ ...idle, lastBackup: { at: 1, ok: true, bytes: 2048, files: 3, recordings: false, folder: 'D:\\b' } });
    expect(btn('Fazer backup agora').disabled).toBe(false);
    expect(status()).toContain('último backup:');
    expect(status()).toContain('3 arquivos, 2,0 KB');
    fireEvent.click(box('Também guardar gravações da minha voz'));
    fireEvent.click(btn('Fazer backup agora'));
    expect(t.actions.run).toHaveBeenLastCalledWith(true);
  });

  it('an error code is shown with its label; a failed outcome too', () => {
    mount({ ...idle, error: 'dest_forbidden', lastBackup: { at: 1, ok: false, code: 'dest_forbidden' } });
    expect(screen.getByRole('alert').textContent).toBe(BACKUP_CODE_LABEL.dest_forbidden);
    // the reason is said once, in the alert; the status line only says which run failed
    expect(status()).toBe('último backup falhou');
    expect(document.querySelector('[data-ui="backup-status"]')!.className).toBe('jdlg-error');
    cleanup();
    mount({ ...idle, error: 'newer_version' });
    expect(screen.getByRole('alert').textContent).toContain('versão mais nova');
  });

  it('every code has its own fixed PT-BR label; every phase renders in the status line', () => {
    const labels = BackupCode.options.map((c) => BACKUP_CODE_LABEL[c]);
    expect(labels.every((l) => l.length > 0)).toBe(true);
    expect(new Set(labels).size).toBe(labels.length);
    expect(BACKUP_CODE_LABEL.rollback_incomplete).toContain('cópias antigas');
    for (const code of BackupCode.options) {
      mount({ ...idle, error: code, lastRestore: { at: 1, ok: false, code } });
      expect(screen.getByRole('alert').textContent).toBe(BACKUP_CODE_LABEL[code]);
      expect(status()).toBe('restauração falhou');
      cleanup();
    }
    const t = mount({ ...idle, busy: 'restore' });
    expect(status()).toBe('restauração em andamento: …');
    for (const phase of BackupPhase.options) {
      t.push({ ...idle, busy: phase === 'validate' || phase === 'stopping' || phase === 'swapping' || phase === 'starting' ? 'restore' : 'backup', phase });
      expect(status()).toContain(PHASE_LABEL[phase]);
    }
  });

  it('"Restaurar de uma pasta…" sends restore_pick; the pending plan shows the counts and needs the typed word (trimmed, any case) and a real click', () => {
    const t = mount();
    fireEvent.click(btn('Restaurar de uma pasta…'));
    expect(t.actions.restorePick).toHaveBeenCalledTimes(1);
    t.push(pending);
    const group = screen.getByRole('group', { name: 'Confirmar restauração' });
    expect(group.textContent).toContain('2 sessões · 1 tarefa · 3 memórias');
    expect(group.textContent).toContain('com gravações da palavra');
    expect(group.textContent).toContain('app 0.0.0');
    expect(group.textContent).toContain('jarbas-backup-2026-10-07-101010');
    const restore = within(group).getByRole('button', { name: 'Restaurar' }) as HTMLButtonElement;
    expect(restore.disabled).toBe(true);
    const word = within(group).getByLabelText('Digite restaurar para confirmar') as HTMLInputElement;
    fireEvent.change(word, { target: { value: 'sim' } });
    expect(restore.disabled).toBe(true);
    click(restore);
    expect(t.actions.restoreConfirm).not.toHaveBeenCalled();
    fireEvent.change(word, { target: { value: '  Restaurar ' } });
    expect(restore.disabled).toBe(false);
    // a keyboard "click" (detail 0) restores nothing
    fireEvent.click(restore, { detail: 0 });
    expect(t.actions.restoreConfirm).not.toHaveBeenCalled();
    click(restore);
    expect(t.actions.restoreConfirm).toHaveBeenCalledWith('0123456789abcdef', 'restaurar');
    expect(restore.disabled).toBe(true); // held
    click(restore);
    expect(t.actions.restoreConfirm).toHaveBeenCalledTimes(1);
    // "Restaurar de uma pasta…" is off while a plan is pending; cancelling sends restore_cancel
    expect(btn('Restaurar de uma pasta…').disabled).toBe(true);
    t.push({ ...pending }); // a new backup_state object (main's answer) releases the hold
    fireEvent.click(within(group).getByRole('button', { name: 'Cancelar restauração' }));
    expect(t.actions.restoreCancel).toHaveBeenCalledTimes(1);
    t.push(idle);
    expect(screen.queryByRole('group', { name: 'Confirmar restauração' })).toBeNull();
  });

  it('the restore confirmation refuses Enter, the second click of a double-click (detail 2) and almost-right words', () => {
    const t = mount(pending);
    const word = screen.getByLabelText('Digite restaurar para confirmar') as HTMLInputElement;
    const restore = btn('Restaurar');
    for (const almost of ['restaura', 'restaurarr', 'restaurar.', 'restaurar agora', 'resturar', 'res taurar', 'confirmar']) {
      fireEvent.change(word, { target: { value: almost } });
      expect(restore.disabled, almost).toBe(true);
      click(restore);
    }
    fireEvent.change(word, { target: { value: 'restaurar' } });
    fireEvent.keyDown(word, { key: 'Enter' });
    fireEvent.keyUp(word, { key: 'Enter' });
    fireEvent.keyDown(restore, { key: 'Enter' });
    fireEvent.keyUp(restore, { key: 'Enter' });
    // the click a browser makes out of Enter on a button carries detail 0
    fireEvent.click(restore, { detail: 0 });
    fireEvent.click(restore, { detail: 2 });
    expect(t.actions.restoreConfirm).not.toHaveBeenCalled();
    // the same button and word do work with one real click
    click(restore);
    expect(t.actions.restoreConfirm).toHaveBeenCalledTimes(1);
  });

  it('with trustedOnly (the default) a synthetic click never restores', () => {
    const t = mount(pending, true);
    fireEvent.change(screen.getByLabelText('Digite restaurar para confirmar'), { target: { value: 'restaurar' } });
    click(btn('Restaurar'));
    expect(t.actions.restoreConfirm).not.toHaveBeenCalled();
  });

  it('a new pending plan clears the typed word; a restore in progress shows its phase and disables everything', () => {
    const t = mount(pending);
    const word = () => screen.getByLabelText('Digite restaurar para confirmar') as HTMLInputElement;
    fireEvent.change(word(), { target: { value: 'restaurar' } });
    t.push({ ...pending, pending: { ...pending.pending!, id: 'fedcba9876543210' } });
    expect(word().value).toBe('');
    t.push({ ...idle, busy: 'restore', phase: 'swapping' });
    expect(status()).toBe(`restauração em andamento: ${PHASE_LABEL.swapping}`);
    expect(btn('Fazer backup agora').disabled).toBe(true);
    expect(btn('Restaurar de uma pasta…').disabled).toBe(true);
    expect(box('Backup automático diário (mantém os 7 últimos)').disabled).toBe(true);
    expect(btn('Escolher pasta…').disabled).toBe(true);
    expect(btn('Fechar').disabled).toBe(true);
    t.push({ ...idle, busy: 'restore', phase: 'starting' });
    expect(status()).toBe(`restauração em andamento: ${PHASE_LABEL.starting}`);
    t.push({ ...idle, lastRestore: { at: 5, ok: true }, asides: 2 });
    expect(status()).toContain('restaurado em');
    expect(screen.getByText('2 cópias antigas de antes de restaurar.')).toBeTruthy();
    // the plain delete is two real clicks too: a keyboard "click" arms nothing; the first real click only arms
    fireEvent.click(btn('Apagar cópias antigas (2)'), { detail: 0 });
    expect(screen.queryByRole('group', { name: 'Apagar cópias antigas' })).toBeNull();
    click(btn('Apagar cópias antigas (2)'));
    expect(t.actions.asideDelete).not.toHaveBeenCalled();
    const group = screen.getByRole('group', { name: 'Apagar cópias antigas' });
    expect(group.textContent).toContain(ASIDE_CONFIRM);
    expect(group.textContent).not.toContain(ASIDE_DANGER);
    const confirm = within(group).getByRole('button', { name: 'Apagar mesmo assim (2)' }) as HTMLButtonElement;
    fireEvent.click(confirm, { detail: 0 });
    expect(t.actions.asideDelete).not.toHaveBeenCalled();
    click(confirm);
    expect(t.actions.asideDelete).toHaveBeenCalledTimes(1);
    expect(t.actions.asideDelete).toHaveBeenCalledWith(); // no confirm: true for plain asides
    t.push({ ...idle, lastRestore: { at: 5, ok: true }, asides: 0 });
    expect(screen.queryByRole('button', { name: /Apagar cópias antigas/ })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Apagar cópias antigas' })).toBeNull();
  });

  it('with trustedOnly (the default) a synthetic click never arms nor sends the plain delete', () => {
    const t = mount({ ...idle, lastRestore: { at: 5, ok: true }, asides: 1 }, true);
    click(btn('Apagar cópias antigas (1)'));
    expect(screen.queryByRole('group', { name: 'Apagar cópias antigas' })).toBeNull();
    expect(t.actions.asideDelete).not.toHaveBeenCalled();
  });

  it('the confirmation says how many live sessions the restore ends (none: nothing said)', () => {
    const t = mount({ ...pending, pending: { ...pending.pending!, activeSessions: 3 } });
    const group = () => screen.getByRole('group', { name: 'Confirmar restauração' });
    expect(group().textContent).toContain('3 sessões ativas serão encerradas');
    t.push({ ...pending, pending: { ...pending.pending!, activeSessions: 1 } });
    expect(group().textContent).toContain('1 sessão ativa será encerrada');
    t.push({ ...pending, pending: { ...pending.pending!, activeSessions: 0 } });
    expect(group().textContent).not.toContain('encerrada');
    t.push(pending); // absent (the listing failed): nothing said either
    expect(group().textContent).not.toContain('encerrada');
    expect(activeSessionsLabel(2)).toBe('2 sessões ativas serão encerradas');
  });

  it('the hold ends in the very render that shows main\'s answer (no passive-effect delay); the same state keeps it', () => {
    const t = mount();
    const state = { ...idle };
    t.push(state);
    fireEvent.click(btn('Fazer backup agora'));
    expect(btn('Fazer backup agora').disabled).toBe(true);
    // a re-render with the very same state object (another slice of the UI changed) keeps the hold
    t.push(state);
    expect(btn('Fazer backup agora').disabled).toBe(true);
    // main's answer: free at once, so the next click goes out
    t.push({ ...idle });
    expect(btn('Fazer backup agora').disabled).toBe(false);
    fireEvent.click(btn('Fazer backup agora'));
    expect(t.actions.run).toHaveBeenCalledTimes(2);
  });

  it('after rollback_incomplete "Apagar cópias antigas" is two steps: a hard warning, then a real click sends confirm: true', () => {
    const broken: BackupState = { ...idle, error: 'rollback_incomplete', lastRestore: { at: 5, ok: false, code: 'rollback_incomplete' }, asides: 2 };
    const t = mount(broken);
    expect(screen.getByRole('alert').textContent).toBe(BACKUP_CODE_LABEL.rollback_incomplete);
    // the first click only arms the warning; nothing goes to main
    click(btn('Apagar cópias antigas (2)'));
    expect(t.actions.asideDelete).not.toHaveBeenCalled();
    const group = screen.getByRole('group', { name: 'Apagar cópias antigas' });
    expect(group.textContent).toContain(ASIDE_DANGER);
    expect(group.textContent).toContain('essas cópias são os seus arquivos atuais');
    // "Manter cópias antigas" disarms it
    fireEvent.click(within(group).getByRole('button', { name: 'Manter cópias antigas' }));
    expect(screen.queryByRole('group', { name: 'Apagar cópias antigas' })).toBeNull();
    click(btn('Apagar cópias antigas (2)'));
    const confirm = () => within(screen.getByRole('group', { name: 'Apagar cópias antigas' })).getByRole('button', { name: 'Apagar mesmo assim (2)' }) as HTMLButtonElement;
    fireEvent.click(confirm(), { detail: 0 }); // keyboard: nothing
    expect(t.actions.asideDelete).not.toHaveBeenCalled();
    click(confirm());
    expect(t.actions.asideDelete).toHaveBeenCalledTimes(1);
    expect(t.actions.asideDelete).toHaveBeenCalledWith(true);
    expect(confirm().disabled).toBe(true); // held
    // main's answer: the asides are gone
    t.push({ ...idle, lastRestore: { at: 5, ok: false, code: 'rollback_incomplete' }, asides: 0 });
    expect(screen.queryByRole('group', { name: 'Apagar cópias antigas' })).toBeNull();
  });

  it('the daily toggle sends backup_auto_set; the folder button sends backup_auto_folder; the folder and the last run are shown', () => {
    const t = mount();
    expect(screen.getByText('nenhuma pasta escolhida ainda')).toBeTruthy();
    fireEvent.click(box('Backup automático diário (mantém os 7 últimos)'));
    expect(t.actions.autoSet).toHaveBeenCalledWith(true);
    // only backup_state moves the checkbox (never an optimistic value)
    expect(box('Backup automático diário (mantém os 7 últimos)').checked).toBe(false);
    t.push({ ...idle, auto: { enabled: true, folder: 'D:\\auto', lastRunAt: new Date(2026, 9, 7, 3, 0, 0).getTime() } });
    expect(box('Backup automático diário (mantém os 7 últimos)').checked).toBe(true);
    expect(document.body.textContent).toContain('pasta: D:\\auto');
    expect(document.body.textContent).toContain('último:');
    expect(screen.queryByRole('button', { name: 'Escolher pasta…' })).toBeNull(); // chosen: now it is changed
    fireEvent.click(btn('Trocar pasta…'));
    expect(t.actions.autoFolder).toHaveBeenCalledTimes(1);
    fireEvent.click(box('Backup automático diário (mantém os 7 últimos)'));
    expect(t.actions.autoSet).not.toHaveBeenLastCalledWith(false); // held after the folder click
    t.push({ ...idle, auto: { enabled: true, folder: 'D:\\auto' } });
    fireEvent.click(box('Backup automático diário (mantém os 7 últimos)'));
    expect(t.actions.autoSet).toHaveBeenLastCalledWith(false);
  });

  it('a click main never answers stops holding the dialog after 4 s', () => {
    vi.useFakeTimers();
    const t = mount();
    fireEvent.click(btn('Fazer backup agora'));
    expect(btn('Fazer backup agora').disabled).toBe(true);
    act(() => void vi.advanceTimersByTime(3_999));
    expect(btn('Fazer backup agora').disabled).toBe(true);
    act(() => void vi.advanceTimersByTime(1));
    expect(btn('Fazer backup agora').disabled).toBe(false);
    expect(t.actions.run).toHaveBeenCalledTimes(1);
  });
});

describe('backup model and actions (Plan 3S-1)', () => {
  it('formats sizes, counts, the word check and the status line', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1,5 KB');
    expect(formatBytes(3 * 1024 * 1024)).toBe('3,0 MB');
    expect(countsLabel({ sessions: 1, tasks: 0, memories: 1 })).toBe('1 sessão · 0 tarefas · 1 memória');
    expect(wordMatches(' RESTAURAR ')).toBe(true);
    expect(wordMatches('restaura')).toBe(false);
    expect(wordMatches('')).toBe(false);
    expect(backupStatus({ ...idle, lastBackup: { at: 1, ok: false } })).toBe(`último backup falhou: ${BACKUP_CODE_LABEL.unexpected}`);
  });

  it('backupActions sends exactly the strict renderer messages (no path, ever)', () => {
    const send = vi.fn();
    const api: JarbasApi = { send, on: () => () => {} };
    const a = backupActions(api);
    a.run(true);
    a.autoSet(false);
    a.autoFolder();
    a.restorePick();
    a.restoreConfirm('0123456789abcdef', 'restaurar');
    a.restoreCancel();
    a.asideDelete();
    a.asideDelete(true);
    const sent = send.mock.calls.map((c) => c[0]);
    expect(sent).toEqual([
      { type: 'backup_run', recordings: true },
      { type: 'backup_auto_set', enabled: false },
      { type: 'backup_auto_folder' },
      { type: 'restore_pick' },
      { type: 'restore_confirm', pendingId: '0123456789abcdef', word: 'restaurar' },
      { type: 'restore_cancel' },
      { type: 'restore_aside_delete' },
      { type: 'restore_aside_delete', confirm: true },
    ]);
    for (const m of sent) expect(BackupRendererRequest.safeParse(m).success).toBe(true);
  });
});
