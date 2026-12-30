import { describe, expect, it } from 'vitest';
import { ISLAND_BASE_H, ISLAND_W, dragIsland, islandBounds } from '../../src/main/windows/island';
import { feedDemand } from '../../src/main/world/service';
import { CONTROLS_ROW_H, HUB_TABS, ISLAND_SIZE, TONE_LABEL, islandTone, islandView, isHubTab, readyGreetings, sessionRows, tabForKey, tasksInProgress } from '../../src/renderer/pages/island/model';

const WA = { x: 1920, y: 40, w: 1280, h: 700 };

describe('island window bounds', () => {
  it('top centre of the work area, at a fixed width; taller only for a card, never past 80% of the display', () => {
    expect(islandBounds(WA, 1)).toEqual({ x: 1920 + (1280 - ISLAND_W) / 2, y: 40, w: ISLAND_W, h: ISLAND_BASE_H });
    expect(islandBounds(WA, 300.2).h).toBe(301);
    expect(islandBounds(WA, 5000).h).toBe(560);
  });

  it('the remembered position and a drag stay inside the display; only x moves', () => {
    expect(islandBounds(WA, 1, 0).x).toBe(1920);
    expect(islandBounds(WA, 1, 1).x).toBe(1920 + 1280 - ISLAND_W);
    const start = islandBounds(WA, 1);
    const moved = dragIsland(WA, start, 100);
    expect(moved.bounds).toEqual({ ...start, x: start.x + 100 });
    expect(islandBounds(WA, 1, moved.center).x).toBe(start.x + 100);
    expect(dragIsland(WA, start, 9999).bounds.x).toBe(1920 + 1280 - ISLAND_W);
  });
});

describe('island state model', () => {
  const none = { attention: false, routine: undefined, active: false, hover: false };
  it('rest is the small pill; hover opens the hub; activity, a routine and a card grow it, the card winning', () => {
    expect(islandView(none)).toEqual({ mode: 'rest', controls: false, ...ISLAND_SIZE.rest });
    expect(islandView({ ...none, hover: true })).toEqual({ mode: 'hub', controls: false, ...ISLAND_SIZE.hub });
    expect(islandView({ ...none, active: true })).toEqual({ mode: 'active', controls: false, ...ISLAND_SIZE.active });
    expect(islandView({ ...none, routine: 'bom dia' }).mode).toBe('routine');
    expect(islandView({ ...none, active: true, routine: 'bom dia' }).mode).toBe('routine');
    expect(islandView({ attention: true, routine: 'x', active: true, hover: true, pinned: true })).toEqual({ mode: 'attention', controls: false, width: ISLAND_SIZE.attention.width, height: undefined });
  });

  it('a pinned hub stays open whatever the voice does; hovering a caption or a routine adds the controls row', () => {
    expect(islandView({ ...none, pinned: true }).mode).toBe('hub');
    expect(islandView({ ...none, pinned: true, active: true, routine: 'x' }).mode).toBe('hub');
    expect(islandView({ ...none, active: true, hover: true })).toEqual({ mode: 'active', controls: true, width: ISLAND_SIZE.active.width, height: ISLAND_SIZE.active.height + CONTROLS_ROW_H });
    expect(islandView({ ...none, routine: 'x', hover: true }).height).toBe(ISLAND_SIZE.routine.height + CONTROLS_ROW_H);
  });

  it('every pill fits the window, ears and glow included', () => {
    for (const size of Object.values(ISLAND_SIZE)) {
      expect(size.width + 2 * 12).toBeLessThanOrEqual(ISLAND_W);
      if (size.height !== undefined) expect(size.height + 24).toBeLessThanOrEqual(ISLAND_BASE_H);
    }
  });

  it('tabs: arrows wrap, Home and End jump, other keys do nothing', () => {
    expect(HUB_TABS.map((t) => t.label)).toEqual(['Agora', 'Sessões', 'Tarefas', 'Mundo', 'Rotinas']);
    expect(tabForKey('agora', 'ArrowLeft')).toBe('rotinas');
    expect(tabForKey('rotinas', 'ArrowRight')).toBe('agora');
    expect(tabForKey('mundo', 'Home')).toBe('agora');
    expect(tabForKey('agora', 'End')).toBe('rotinas');
    expect(tabForKey('agora', 'Tab')).toBeUndefined();
    expect(isHubTab('mundo')).toBe(true);
    expect(isHubTab('<x>')).toBe(false);
  });

  it('sessions: live workers only, the waiting ones first, four at most, text sanitized', () => {
    const s = (id: string, over: object) => ({ id, role: 'worker', status: 'running', askingUser: false, preset: 'claude', title: id, updatedAt: 1, ...over }) as never;
    const { rows, extra } = sessionRows([s('a', {}), s('b', { updatedAt: 9 }), s('c', { status: 'waiting_user' }), s('d', { status: 'done' }), s('e', { role: 'brain' }), s('f', { title: 'x\u202Ey\u001b[31m', preset: 'codex' }), s('g', {}), s('h', {})]);
    expect(rows.map((r) => r.id)).toEqual(['c', 'b', 'a', 'f']);
    expect(extra).toBe(2);
    expect(rows[0]).toMatchObject({ dot: 'waiting', agent: 'Claude Code' });
    expect(rows[3]!.agent).toBe('Codex');
    expect(rows[3]!.title).not.toMatch(/[\u202e\u001b]/);
  });

  it('tasks in progress and the ready greetings the user added', () => {
    expect(tasksInProgress([{ status: 'em_andamento', archivedAt: null }, { status: 'em_andamento', archivedAt: 5 }, { status: 'pendente', archivedAt: null }] as never)).toBe(1);
    expect(readyGreetings(undefined)).toEqual([]);
    expect(readyGreetings({ routines: [{ id: 'outra', name: 'Outra' }, { id: 'rotina-boa-noite', name: 'Boa noite' }, { id: 'rotina-bom-dia', name: 'Bom dia' }] } as never)).toEqual([{ id: 'rotina-bom-dia', name: 'Bom dia' }, { id: 'rotina-boa-noite', name: 'Boa noite' }]);
  });
});

describe('island tone and its label', () => {
  const calm = { attention: false, voice: 'idle', waiting: 0, muted: false } as const;
  it.each([
    ['idle', {}, 'pronto'],
    ['listening', { voice: 'listening', waiting: 2, muted: true }, 'ouvindo'],
    ['thinking', { voice: 'thinking' }, 'pensando'],
    ['speaking', { voice: 'speaking' }, 'falando'],
    ['error', { voice: 'error' }, 'erro na voz'],
    ['attention', { waiting: 1, muted: true }, 'aguardando você'],
    ['attention', { attention: true, voice: 'speaking' }, 'aguardando você'],
    ['muted', { muted: true }, 'sem microfone'],
  ] as const)('%s', (tone, over, label) => {
    const got = islandTone({ ...calm, ...over });
    expect(got).toBe(tone);
    expect(TONE_LABEL[got]).toBe(label);
  });
});

describe('the world feed demand', () => {
  it('runs while the HUD or the island is on screen and stops when neither is', () => {
    let running = false;
    const demand = feedDemand({ start: () => (running = true), stop: () => (running = false) });
    demand('island', true);
    expect(running).toBe(true);
    demand('hud', true);
    demand('island', false);
    expect(running).toBe(true);
    demand('hud', false);
    expect(running).toBe(false);
    // an open Mundo view of the canvas or the dock holds it, and lets it go when closed
    demand('canvas', true);
    demand('dock', true);
    demand('canvas', false);
    expect(running).toBe(true);
    demand('dock', false);
    expect(running).toBe(false);
    demand('hud', false);
    demand('island', true);
    expect(running).toBe(true);
  });
});
