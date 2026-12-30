import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { HudStats } from '../../../shared/ipc';
import { BridgeWaitStatus } from '../../bridge-wait/BridgeWaitStatus';
import { Core3D } from '../../orb/Core3D';
import type { CoreState } from '../../orb/core3d-params';
import { effectiveEffects3d, qualityOf, useSavedEffects3d } from '../../orb/effects3d';
import { useReducedMotion } from '../../orb/hooks';
import { useOrbView } from '../../orb/OrbDock';
import { type ConnInfo, CONN_LABEL, type PageHost } from '../page-host';
import { BOOT_MS, type CameraState, IDLE_CAMERA, PulseTracker, bootProgress, cameraLook, cameraPalm, easeOut, effectsPlan, frozenAt, leanOf } from './effects';
import { type PulseLine, drawBackground, drawPulses, makeParticles } from './fx';
import { useSessionLines } from './lines';
import type { HudHost } from './host';
import { activeTasks, agoLabel, buildSessionPanels, clockLabel, deriveCoreState, nextRoutines, pendingCardRows, transcriptRows, worldIndexLabel } from './model';
import { HudSounds, loadSoundsPref, saveSoundsPref } from './sounds';
import './hud.css';

const CORE_LABEL: Record<CoreState, string> = { idle: 'pronto', listening: 'ouvindo', thinking: 'pensando', speaking: 'falando', error: 'erro', confirm: 'aguardando você', muted: 'voz desligada' };
const AMBER = '255, 179, 71';

/** A still ring: the core when "Efeitos 3D" is off or WebGL is not available (the HUD works the same). */
function StaticRing({ state }: { state: CoreState }) {
  return (
    <svg className="hud-ring" data-state={state} viewBox="0 0 200 200" aria-hidden="true">
      <circle className="hud-ring-a" cx="100" cy="100" r="92" />
      <circle className="hud-ring-b" cx="100" cy="100" r="74" />
      <circle className="hud-ring-c" cx="100" cy="100" r="54" />
      <circle className="hud-ring-core" cx="100" cy="100" r="28" />
    </svg>
  );
}

/** Time of day and date, re-read every second. */
function useClock(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/** The camera's two signals (main → HUD only): the core's lean, and the 2 s freeze on an open palm. */
function useCamera(host: PageHost, enabled: boolean): { lean: number; frozen: boolean } {
  const [lean, setLean] = useState(0);
  const [frozen, setFrozen] = useState(false);
  const cam = useRef<CameraState>(IDLE_CAMERA);
  useEffect(() => {
    if (!enabled) {
      setLean(0);
      setFrozen(false);
      return;
    }
    let leanTimer: ReturnType<typeof setTimeout> | undefined;
    let freezeTimer: ReturnType<typeof setTimeout> | undefined;
    const off = host.api.on((msg) => {
      const now = Date.now();
      if (msg.type === 'hud_look') {
        cam.current = cameraLook(cam.current, msg.x, now);
        setLean(leanOf(cam.current, now));
        clearTimeout(leanTimer);
        // no position for a while (the face left, the camera went off): back to the centre
        leanTimer = setTimeout(() => setLean(leanOf(cam.current, Date.now() + 10_000)), 3200);
      } else if (msg.type === 'hud_palm') {
        cam.current = cameraPalm(cam.current, now);
        setFrozen(true);
        clearTimeout(freezeTimer);
        freezeTimer = setTimeout(() => setFrozen(frozenAt(cam.current, Date.now())), 2050);
      }
    });
    return () => {
      off();
      clearTimeout(leanTimer);
      clearTimeout(freezeTimer);
    };
  }, [host, enabled]);
  return { lean, frozen };
}

/** The HUD (painel de comando): the core in the middle, the sessions around it, the lists below. Read-only, plus a click that focuses a session. */
export function HudApp({ host, sounds: injected }: { host: HudHost; sounds?: HudSounds }) {
  const state = useSyncExternalStore(host.store.subscribe, host.store.getState);
  const [conn, setConn] = useState<ConnInfo>(host.conn());
  useEffect(() => {
    setConn(host.conn());
    return host.onConn(setConn);
  }, [host]);
  const saved = useSavedEffects3d();
  const reduced = useReducedMotion();
  const plan = useMemo(() => effectsPlan(saved, reduced), [saved, reduced]);
  const quality = qualityOf(effectiveEffects3d(saved, reduced) === 'leve' ? 'leve' : 'ligado');
  const orb = useOrbView(state);
  const clock = useClock();
  const nowMs = clock.getTime();

  const { panels, extra } = useMemo(() => buildSessionPanels(state.sessions, state.projects, new Map()), [state.sessions, state.projects]);
  const lines = useSessionLines(host.store, panels.map((p) => p.id));
  const withLines = useMemo(() => panels.map((p) => ({ ...p, line: lines.get(p.id) ?? '' })), [panels, lines]);
  const tasks = useMemo(() => activeTasks(state.tasks), [state.tasks]);
  const routines = useMemo(() => nextRoutines(state.routines, new Date(nowMs)), [state.routines, nowMs]);
  const cards = pendingCardRows(state, nowMs);
  const transcript = useMemo(() => transcriptRows(state.conversation), [state.conversation]);
  const core = deriveCoreState({ reactor: orb.state, pendingCards: cards.count, voice: state.voice });
  const when = clockLabel(clock);
  const world = useSyncExternalStore(host.world.subscribe, host.world.get);
  const worldIndex = world ? worldIndexLabel(world) : undefined;

  const [stats, setStats] = useState<HudStats | undefined>();
  useEffect(
    () =>
      host.api.on((msg) => {
        if (msg.type === 'hud_stats') setStats(msg.stats);
      }),
    [host],
  );
  const { lean, frozen } = useCamera(host, plan.camera);
  const [coreFailed, setCoreFailed] = useState(false);
  const [coreReady, setCoreReady] = useState(false);
  const use3d = plan.core3d && !coreFailed;

  // ---- sounds (off until the user turns them on; never in tests: no AudioContext there) ----
  const sounds = useMemo(() => injected ?? new HudSounds(undefined, loadSoundsPref()), [injected]);
  const [soundsOn, setSoundsOn] = useState(() => sounds.enabled);
  const playRef = useRef((kind: Parameters<HudSounds['play']>[0]) => void sounds.play(kind));
  playRef.current = (kind) => void (plan.sounds && sounds.play(kind));
  const toggleSounds = useCallback(() => {
    const on = !sounds.enabled;
    sounds.setEnabled(on);
    saveSoundsPref(on);
    setSoundsOn(on);
    if (on) sounds.play('pulse');
  }, [sounds]);
  const prevCards = useRef(cards.count);
  useEffect(() => {
    if (cards.count > prevCards.current) playRef.current('confirm');
    prevCards.current = cards.count;
  }, [cards.count]);
  const prevCore = useRef<CoreState>(core);
  useEffect(() => {
    if (core === 'error' && prevCore.current !== 'error') playRef.current('error');
    prevCore.current = core;
  }, [core]);

  // ---- pulses: a session changed state, or the brain / the session did something that is not plain output ----
  const pulses = useRef(new PulseTracker());
  useEffect(
    () =>
      host.api.on((msg) => {
        if (!plan.pulses || msg.type !== 'push') return;
        const m = msg.msg;
        const now = performance.now();
        if (m.type === 'session_update') {
          if (m.session.role === 'worker' && pulses.current.onStatus(m.session.id, m.session.status, now)) playRef.current('pulse');
        } else if (m.type === 'event') {
          const e = m.stored.event;
          // plain output is not a pulse (it would never stop); input typed into the session, a tool, a permission or an end is
          if ((e.type !== 'output' || e.stream === 'user') && pulses.current.onActivity(m.stored.sessionId, now)) playRef.current('pulse');
        }
      }),
    [host, plan.pulses],
  );
  // a session that went away leaves no pulse behind
  useEffect(() => {
    const live = new Set(Object.keys(state.sessions));
    for (const id of Object.keys(state.sessions)) if (!live.has(id)) pulses.current.forget(id);
  }, [state.sessions]);

  // ---- the animation loop: background, pulses, opening. 60 fps at most; asleep while the page is hidden ----
  const root = useRef<HTMLDivElement>(null);
  const bg = useRef<HTMLCanvasElement>(null);
  const fx = useRef<HTMLCanvasElement>(null);
  const coreBox = useRef<HTMLDivElement>(null);
  const panelEls = useRef(new Map<string, HTMLElement>());
  const mouse = useRef({ x: 0.5, y: 0.5 });
  const frozenRef = useRef(frozen);
  frozenRef.current = frozen;
  const [booting, setBooting] = useState(plan.boot);
  const bootAt = useRef<number | undefined>(undefined);
  const skipBoot = useCallback(() => {
    if (bootAt.current !== undefined) bootAt.current = performance.now() - BOOT_MS;
  }, []);
  useEffect(() => {
    if (!plan.boot) {
      setBooting(false);
      return;
    }
    setBooting(true);
    bootAt.current = performance.now();
    playRef.current('boot');
  }, [plan.boot]);

  useEffect(() => {
    const el = root.current;
    const cvBg = bg.current;
    const cvFx = fx.current;
    const gBg = cvBg?.getContext('2d');
    const gFx = cvFx?.getContext('2d');
    if (!el || !cvBg || !cvFx || !gBg || !gFx) return;
    const particles = makeParticles(plan.particles);
    let raf = 0;
    let last = 0;
    let t = 0;
    let w = 0;
    let h = 0;
    const fit = () => {
      const cw = el.clientWidth;
      const ch = el.clientHeight;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (cw === w && ch === h) return;
      w = cw;
      h = ch;
      for (const [cv, g] of [[cvBg, gBg], [cvFx, gFx]] as const) {
        cv.width = Math.round(w * dpr);
        cv.height = Math.round(h * dpr);
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
    };
    const centre = (box: DOMRect, base: DOMRect) => ({ x: box.left - base.left + box.width / 2, y: box.top - base.top + box.height / 2 });
    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      if (last && now - last < 1000 / 60 - 1) return;
      const real = last ? Math.min(0.1, (now - last) / 1000) : 0;
      last = now;
      const dt = frozenRef.current ? 0 : real;
      t += dt;
      fit();
      if (!w) return;
      drawBackground(gBg, w, h, particles, { grid: plan.grid, parallax: plan.parallax, t, dt, mouse: mouse.current });
      // the opening: the core assembles, then the panels fly in one after the other (CSS variables, no React render per frame)
      if (bootAt.current !== undefined) {
        const p = bootProgress(now - bootAt.current);
        const core = easeOut(p.core);
        const box = coreBox.current;
        if (box) {
          box.style.opacity = String(core);
          box.style.transform = `scale(${(0.45 + 0.55 * core).toFixed(3)})`;
        }
        const nodes = el.querySelectorAll<HTMLElement>('[data-boot]');
        nodes.forEach((n, i) => {
          const k = easeOut(p.panel(i, nodes.length));
          const side = n.dataset.boot === 'r' ? 1 : n.dataset.boot === 'l' ? -1 : 0;
          n.style.opacity = String(k);
          n.style.transform = `translate(${(side * (1 - k) * 80).toFixed(1)}px, ${((side === 0 ? 1 : 0) * (1 - k) * 40).toFixed(1)}px)`;
        });
        if (p.done) {
          bootAt.current = undefined;
          for (const n of [...nodes, ...(box ? [box] : [])]) {
            n.style.opacity = '';
            n.style.transform = '';
          }
          setBooting(false);
        }
      }
      if (plan.pulses) {
        const live = pulses.current.live(performance.now());
        const lines: PulseLine[] = [];
        if (live.length > 0 && coreBox.current) {
          const base = el.getBoundingClientRect();
          const from = centre(coreBox.current.getBoundingClientRect(), base);
          for (const p of live) {
            const target = panelEls.current.get(p.sessionId);
            if (!target) continue;
            const waiting = target.dataset.state === 'aguardando';
            lines.push({ from, to: centre(target.getBoundingClientRect(), base), t: p.t, ...(waiting ? { color: AMBER } : {}) });
          }
        }
        drawPulses(gFx, w, h, lines);
      } else gFx.clearRect(0, 0, w, h);
    };
    const start = () => {
      if (raf || document.hidden) return;
      last = 0;
      raf = requestAnimationFrame(frame);
    };
    const stop = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    };
    const onVis = () => (document.hidden ? stop() : start());
    document.addEventListener('visibilitychange', onVis);
    start();
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      stop();
    };
  }, [plan.grid, plan.particles, plan.parallax, plan.pulses]);

  // Only the single-display overlay ever has the focus, and only it can be closed: a HUD with a display of its own shows no ✕.
  const [closable, setClosable] = useState(() => document.hasFocus());
  useEffect(() => {
    const onFocus = () => setClosable(true);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);
  // Esc closes the single-display overlay (main ignores it for a HUD on a display of its own, which never has the focus)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') host.api.send({ type: 'hud_close' });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [host]);

  const focusSession = useCallback((sessionId: string) => host.api.send({ type: 'session_focus', sessionId }), [host]);
  const onMove = useCallback((e: React.PointerEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    mouse.current = { x: (e.clientX - r.left) / Math.max(1, r.width), y: (e.clientY - r.top) / Math.max(1, r.height) };
  }, []);

  const left = withLines.filter((_, i) => i % 2 === 0);
  const right = withLines.filter((_, i) => i % 2 === 1);
  const renderPanel = (p: (typeof withLines)[number], side: 'l' | 'r') => (
    <button
      key={p.id}
      type="button"
      className="hud-panel hud-session"
      data-session={p.id}
      data-state={p.state}
      data-boot={side}
      ref={(n) => {
        if (n) panelEls.current.set(p.id, n);
        else panelEls.current.delete(p.id);
      }}
      onClick={() => focusSession(p.id)}
      title="Trazer esta sessão para a frente"
    >
      <span className="hud-session-head">
        <span className="hud-dot" aria-hidden="true" />
        <span className="hud-session-name">{p.name}</span>
        <span className="hud-session-state">{p.state}</span>
      </span>
      <span className="hud-session-meta">
        {p.project} · {p.preset}
      </span>
      <span className="hud-session-line">{p.line || '—'}</span>
    </button>
  );
  const mem = stats ? `${(stats.memUsedMb / 1024).toFixed(1)} de ${(stats.memTotalMb / 1024).toFixed(0)} GB` : '—';
  const bar = (pct: number | undefined): CSSProperties => ({ width: `${pct ?? 0}%` });

  return (
    <div className="hud" data-ui="hud" ref={root} data-booting={booting ? '' : undefined} data-effects={plan.core3d ? 'on' : 'off'} data-frozen={frozen ? '' : undefined} onPointerMove={onMove} onPointerDown={skipBoot}>
      <canvas className="hud-bg" ref={bg} aria-hidden="true" />
      <header className="hud-top" data-boot="t">
        <div className="hud-clock">
          <span className="hud-time">{when.time}</span>
          <span className="hud-date">{when.date}</span>
        </div>
        <div className="hud-title">
          JARBAS <span className="hud-conn" data-conn={conn.state}>{CONN_LABEL[conn.state]}</span>
        </div>
        <div className="hud-stats" aria-label="Sistema">
          <span className="hud-stat">
            CPU <b>{stats ? `${stats.cpu}%` : '—'}</b>
            <i className="hud-meter"><i style={bar(stats?.cpu)} /></i>
          </span>
          <span className="hud-stat">
            Memória <b>{mem}</b>
            <i className="hud-meter"><i style={bar(stats?.memUsedPct)} /></i>
          </span>
          {stats?.gpu !== undefined && (
            <span className="hud-stat">
              GPU <b>{stats.gpu}%</b>
              <i className="hud-meter"><i style={bar(stats.gpu)} /></i>
            </span>
          )}
          <button type="button" className="hud-close" title="Recolher para a ilha (Ctrl+Alt+J)" onClick={() => host.api.send({ type: 'island_collapse' })}>
            Recolher para a ilha
          </button>
          {closable && (
            <button type="button" className="hud-close" onClick={() => host.api.send({ type: 'hud_close' })}>
              ✕ Fechar (Esc)
            </button>
          )}
        </div>
      </header>

      <main className="hud-mid">
        <div className="hud-col hud-col-l">{left.length > 0 ? left.map((p) => renderPanel(p, 'l')) : <div className="hud-panel hud-empty" data-boot="l">Nenhuma sessão ativa</div>}</div>
        <div className="hud-center">
          <div className="hud-core" ref={coreBox} data-state={core} {...(use3d && coreReady ? { 'data-core3d': '' } : {})}>
            {use3d ? <Core3D state={core} level={orb.level} quality={quality} maxFps={60} tilt={plan.camera ? lean : 0} frozen={frozen} onReady={() => setCoreReady(true)} onFail={() => setCoreFailed(true)} /> : null}
            {!use3d || !coreReady ? <StaticRing state={core} /> : null}
          </div>
          <div className="hud-core-label" data-state={core}>
            {CORE_LABEL[core]}
          </div>
          {/* read-only: no onCancel, the HUD never answers or cancels */}
          <BridgeWaitStatus waits={state.bridgeWaits} />
        </div>
        <div className="hud-col hud-col-r">
          {right.map((p) => renderPanel(p, 'r'))}
          {extra > 0 ? (
            <div className="hud-panel hud-more" data-boot="r">
              + {extra} {extra === 1 ? 'sessão' : 'sessões'}
            </div>
          ) : null}
        </div>
      </main>

      <footer className="hud-bottom">
        <section className="hud-panel hud-list" data-boot="b" aria-label="Tarefas ativas">
          <h2>Tarefas</h2>
          {tasks.rows.length === 0 ? <p className="hud-none">Nenhuma tarefa ativa</p> : null}
          <ul>
            {tasks.rows.map((t) => (
              <li key={t.id}>
                <span>{t.title}</span>
                <em>{t.status}</em>
              </li>
            ))}
          </ul>
          {tasks.extra > 0 ? <p className="hud-none">+ {tasks.extra}</p> : null}
        </section>
        <section className="hud-panel hud-list" data-boot="b" aria-label="Próximas rotinas">
          <h2>Próximas rotinas</h2>
          {routines.length === 0 ? <p className="hud-none">Nenhuma rotina por horário</p> : null}
          <ul>
            {routines.map((r) => (
              <li key={r.id}>
                <span>{r.name}</span>
                <em>{r.when}</em>
              </li>
            ))}
          </ul>
        </section>
        <section className="hud-panel hud-list" data-boot="b" data-cards={cards.count > 0 ? '' : undefined} aria-label="Cartões pendentes">
          <h2>
            Cartões pendentes <b>{cards.count}</b>
          </h2>
          {cards.count === 0 ? <p className="hud-none">Nada esperando por você</p> : <p className="hud-hint">Decida no cartão no topo da tela principal</p>}
          <ul>
            {cards.rows.map((c) => (
              <li key={c.id}>
                <span>{c.text}</span>
                <em>{c.kind === 'claude' ? 'Claude' : c.kind === 'codex' ? 'Codex' : c.kind === 'antigravity' ? 'Gemini (Antigravity)' : c.kind === 'opencode' ? 'OpenCode' : 'Jarbas'}</em>
              </li>
            ))}
          </ul>
        </section>
        <section className="hud-panel hud-list hud-talk" data-boot="b" aria-label="Conversa">
          <h2>Conversa</h2>
          {transcript.length === 0 ? <p className="hud-none">Sem conversa ainda</p> : null}
          <ul>
            {transcript.map((r) => (
              <li key={r.id} data-who={r.who}>
                <em>{r.who === 'voce' ? 'você' : 'Jarbas'}</em>
                <span>{r.text}</span>
              </li>
            ))}
          </ul>
        </section>
        <section className="hud-panel hud-list hud-world" data-boot="b" aria-label="Mundo agora">
          <h2>
            Mundo agora {world?.stale ? <b className="hud-stale">sem atualização</b> : null}
          </h2>
          {worldIndex ? <p className="hud-index">{worldIndex}</p> : null}
          {!world || world.headlines.length === 0 ? <p className="hud-none">Sem manchetes por agora</p> : null}
          <ul>
            {world?.headlines.map((h, i) => (
              <li key={i}>
                <span title={h.title}>{h.title}</span>
                {h.place ? <em className="hud-place">{h.place}</em> : null}
                <em>{agoLabel(h.at, nowMs)}</em>
              </li>
            ))}
          </ul>
          <p className="hud-source">fonte: endtimes.live</p>
        </section>
      </footer>

      <canvas className="hud-pulse" ref={fx} aria-hidden="true" />
      {plan.sounds ? (
        <button type="button" className="hud-sound" aria-pressed={soundsOn} onClick={toggleSounds} title="Sons curtos de interface (desligados por padrão)">
          Sons: {soundsOn ? 'ligados' : 'desligados'}
        </button>
      ) : null}
    </div>
  );
}
