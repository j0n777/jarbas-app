import { sanitize } from '@jarbas/client';
import type { McpServerView, McpState, McpTestResult } from '@jarbas/protocol';
import { type MouseEvent, useCallback, useEffect, useRef, useState } from 'react';
import { type ConnectionActions, looksReadOnly, type Preset } from '../connections/actions';
import presetsFile from '../connections/presets.json';
import { isRealClick } from '../real-click';
import { errMsg } from '../rpc';
import { Modal } from './Modal';
import './abilities.css';

const PRESETS = presetsFile.presets as Preset[];
const STATE_LABEL: Record<McpServerView['state'], string> = {
  pronto: 'pronta',
  desativado: 'desativada',
  faltam_segredos: 'faltam segredos',
  indisponivel: 'indisponível neste Claude',
};
/** The command (or address) a connection runs, whole: never cut. */
const launchLine = (c: { transport: 'stdio' | 'http'; command?: string | undefined; args?: readonly string[] | undefined; url?: string | undefined }): string =>
  sanitize(c.transport === 'stdio' ? [c.command ?? '', ...(c.args ?? [])].join(' ') : (c.url ?? ''));

export interface ConnectionsDialogProps {
  actions: ConnectionActions;
  onClose(): void;
  /** The connection to show first (the brain's abrir_tela): scrolled into view and marked. */
  focusId?: string;
  /** Only browser-generated (trusted) clicks confirm a removal; tests turn it off. */
  trustedOnly?: boolean;
}

/**
 * Menu → Capacidades → Conexões: the user's own MCP servers, on one screen. "Adicionar" saves the connection, tests it at
 * once and pre-marks the tools that look read-only as "sempre permitir" (every other call asks on a card); the user looks at
 * the list and presses "Ativar" — adding never turns a connection on by itself. Only the add/list calls lock the dialog;
 * what happens on one connection (test, toggle, secret) only holds that connection's own buttons, and marking tools never
 * holds anything. Secret fields are write-only (password inputs, cleared after saving; the list only says "definido" or "vazio").
 */
export function ConnectionsDialog({ actions, onClose, focusId, trustedOnly = true }: ConnectionsDialogProps) {
  const [state, setState] = useState<McpState | undefined>();
  /** `at`: the connection whose button caused it, 'add' for the form, 'list' for the load. */
  const [error, setError] = useState<{ at: string; text: string } | undefined>();
  const [busy, setBusy] = useState(false);
  /** Connections with a call in flight (their own buttons only). */
  const [rowBusy, setRowBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [tests, setTests] = useState<Record<string, McpTestResult>>({});
  const [removing, setRemoving] = useState<string | undefined>();
  const [adding, setAdding] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const run = useCallback(<T,>(at: string, op: Promise<T>, then: (v: T) => void) => {
    setBusy(true);
    setError(undefined);
    op.then(
      (v) => {
        if (!alive.current) return;
        setBusy(false);
        then(v);
      },
      (e: unknown) => {
        if (!alive.current) return;
        setBusy(false);
        setError({ at, text: errMsg(e) });
      },
    );
  }, []);
  /** A call about one connection: only its own buttons wait. */
  const runRow = useCallback(<T,>(id: string, op: Promise<T>, then: (v: T) => void) => {
    setRowBusy((s) => new Set(s).add(id));
    setError(undefined);
    const done = () => setRowBusy((s) => (s.has(id) ? new Set([...s].filter((x) => x !== id)) : s));
    op.then(
      (v) => {
        if (!alive.current) return;
        done();
        then(v);
      },
      (e: unknown) => {
        if (!alive.current) return;
        done();
        setError({ at: id, text: errMsg(e) });
      },
    );
  }, []);
  const applyRow = (id: string, op: Promise<McpState>) => runRow(id, op, setState);
  useEffect(() => run('list', actions.list(), setState), [actions, run]);

  // "sempre permitir": marked at once on screen, sent one after the other (each carries the whole list: two quick marks lose nothing)
  const latestAllowed = useRef<Record<string, string[]>>({});
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const setAllowed = (id: string, tools: string[]) => {
    latestAllowed.current[id] = tools;
    setState((st) => st && { ...st, servers: st.servers.map((x) => (x.id === id ? { ...x, allowedTools: tools } : x)) });
    queue.current = queue.current
      .catch(() => undefined)
      .then(() => actions.update(id, { allowedTools: latestAllowed.current[id] ?? tools }))
      .then(
        (v) => {
          // the last answer wins only when nothing newer was marked meanwhile
          if (alive.current && JSON.stringify(latestAllowed.current[id]) === JSON.stringify(tools)) setState(v);
        },
        (e: unknown) => {
          if (!alive.current) return;
          setError({ at: id, text: errMsg(e) });
          void actions.list().then((v) => alive.current && setState(v), () => undefined);
        },
      );
  };

  const test = (id: string, markReadOnly = false) =>
    runRow(id, actions.test(id), (t) => {
      setTests((x) => ({ ...x, [id]: t }));
      if (!markReadOnly) return;
      const reads = t.tools.map((x) => x.name).filter(looksReadOnly);
      if (reads.length > 0) setAllowed(id, reads);
    });

  return (
    <Modal title="Conexões" onClose={onClose} busy={busy} className="jdlg-wide jdlg-abilities">
      <p className="jdlg-hint">Ligue o Jarbas a outros serviços. Ele pede confirmação antes de usar, salvo o que você liberar. Suas senhas ficam cifradas e ele não as vê.</p>
      {state && !state.supported && (
        <>
          <p className="jdlg-warning" role="note">
            {sanitize(state.reason ?? 'conexões indisponíveis', 300)}
          </p>
          <details className="jdlg-more">
            <summary>Detalhes</summary>
            <div className="jdlg-more-body">
              <p className="jdlg-hint">O Claude instalado não tem a opção --permission-prompt-tool, que o Jarbas usa para pedir a sua confirmação a cada ferramenta.</p>
            </div>
          </details>
        </>
      )}
      {error?.at === 'list' && (
        <p role="alert" className="jdlg-error">
          {error.text}
        </p>
      )}
      {state?.servers.length === 0 && !adding && <p className="jdlg-empty">Nenhuma conexão ainda. Comece em “Adicionar conexão”.</p>}
      {state?.servers.map((s) => (
        <ServerRow
          key={s.id}
          server={s}
          focused={focusId === s.id}
          busy={busy || rowBusy.has(s.id)}
          test={tests[s.id]}
          error={error?.at === s.id ? error.text : undefined}
          trustedOnly={trustedOnly}
          confirmingRemove={removing === s.id}
          onToggle={() => applyRow(s.id, actions.update(s.id, { enabled: !s.enabled }))}
          onTest={() => test(s.id)}
          onAllowed={(tools) => setAllowed(s.id, tools)}
          onSecret={(name, value) => applyRow(s.id, actions.setSecret(s.id, name, value))}
          onAskRemove={() => setRemoving(s.id)}
          onRemove={(e) => {
            if (!isRealClick(e, trustedOnly)) return;
            setRemoving(undefined);
            applyRow(s.id, actions.remove(s.id));
          }}
          onCancelRemove={() => setRemoving(undefined)}
        />
      ))}
      {adding ? (
        <AddForm
          busy={busy}
          error={error?.at === 'add' ? error.text : undefined}
          onCancel={() => {
            setError(undefined);
            setAdding(false);
          }}
          onAdd={(input) =>
            run('add', actions.add(input), (v) => {
              setState(v);
              setAdding(false);
              // one screen: the new connection is tested at once and its read-only-looking tools come pre-marked; "Ativar" stays the user's
              if (v.servers.some((x) => x.id === input.name)) test(input.name, true);
            })
          }
        />
      ) : (
        <button type="button" className={`jdlg-btn jab-start${state?.servers.length ? '' : ' primary'}`} onClick={() => setAdding(true)} disabled={busy || (state?.servers.length ?? 0) >= 12}>
          Adicionar conexão
        </button>
      )}
      <div className="jdlg-buttons">
        <button type="button" className="jdlg-btn ghost" onClick={onClose} disabled={busy}>
          Fechar
        </button>
      </div>
    </Modal>
  );
}

interface RowProps {
  server: McpServerView;
  focused: boolean;
  busy: boolean;
  test: McpTestResult | undefined;
  error: string | undefined;
  trustedOnly: boolean;
  confirmingRemove: boolean;
  onToggle(): void;
  onTest(): void;
  onAllowed(tools: string[]): void;
  onSecret(name: string, value: string): void;
  onAskRemove(): void;
  onRemove(e: MouseEvent<HTMLButtonElement>): void;
  onCancelRemove(): void;
}

function ServerRow(p: RowProps) {
  const s = p.server;
  const [values, setValues] = useState<Record<string, string>>({});
  /** The secret whose "Apagar" was clicked once: the value cannot be read back, so erasing takes a second click. */
  const [erasing, setErasing] = useState<string | undefined>();
  const names = new Set([...(p.test?.tools.map((t) => t.name) ?? []), ...s.allowedTools]);
  const described = new Map(p.test?.tools.map((t) => [t.name, t.description]));
  const toggleTool = (tool: string) => p.onAllowed(s.allowedTools.includes(tool) ? s.allowedTools.filter((t) => t !== tool) : [...s.allowedTools, tool]);
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (p.focused) ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [p.focused]);
  return (
    <section ref={ref} className={p.focused ? 'jdlg-card jcn-server jcn-focused' : 'jdlg-card jcn-server'} aria-label={`Conexão ${s.id}`} {...(p.focused ? { 'aria-current': true as const } : {})}>
      <div className="jab-head">
        <strong className="jab-name">{s.id}</strong>
        <span className="jcn-state">{STATE_LABEL[s.state]}</span>
      </div>
      {/* open until it is turned on: what will run is on screen beside "Ativar" */}
      <details key={`cmd-${s.enabled}`} className="jdlg-more" open={!s.enabled}>
        <summary>Detalhes</summary>
        <div className="jdlg-more-body">
          <span className="jdlg-hint">{s.transport === 'stdio' ? 'Programa que roda neste computador' : 'Endereço'}</span>
          <span className="jab-code">{launchLine(s)}</span>
        </div>
      </details>
      {Object.entries(s.secrets).map(([name, status]) => (
        <div className="jcn-row" key={name}>
          <label>
            {sanitize(name, 64)} ({status})
            <input
              type="password"
              autoComplete="off"
              aria-label={`Segredo ${name}`}
              value={values[name] ?? ''}
              onChange={(e) => setValues((v) => ({ ...v, [name]: e.target.value }))}
            />
          </label>
          <button
            type="button"
            className="jdlg-btn"
            disabled={p.busy || (values[name] ?? '') === ''}
            onClick={() => {
              p.onSecret(name, values[name] ?? '');
              setValues((v) => ({ ...v, [name]: '' }));
            }}
          >
            Guardar
          </button>
          {status === 'definido' &&
            (erasing === name ? (
              <>
                <button
                  type="button"
                  className="jdlg-btn danger"
                  disabled={p.busy}
                  onClick={(e) => {
                    if (!isRealClick(e, p.trustedOnly)) return;
                    setErasing(undefined);
                    p.onSecret(name, '');
                  }}
                >
                  Confirmar: apagar
                </button>
                <button type="button" className="jdlg-btn ghost" onClick={() => setErasing(undefined)}>
                  Cancelar
                </button>
              </>
            ) : (
              <button type="button" className="jdlg-btn danger" disabled={p.busy} onClick={() => setErasing(name)}>
                Apagar
              </button>
            ))}
        </div>
      ))}
      <div className="jab-head">
        <button type="button" className={`jdlg-btn${s.enabled ? '' : ' primary'}`} onClick={p.onToggle} disabled={p.busy}>
          {s.enabled ? 'Desativar' : 'Ativar'}
        </button>
        <button type="button" className="jdlg-btn" onClick={p.onTest} disabled={p.busy}>
          Testar
        </button>
        {p.confirmingRemove ? (
          <>
            <button type="button" className="jdlg-btn danger jab-end" onClick={p.onRemove} disabled={p.busy}>
              Confirmar remoção
            </button>
            <button type="button" className="jdlg-btn ghost" onClick={p.onCancelRemove}>
              Cancelar
            </button>
          </>
        ) : (
          <button type="button" className="jdlg-btn danger jab-end" onClick={p.onAskRemove} disabled={p.busy}>
            Remover
          </button>
        )}
      </div>
      {p.error !== undefined && (
        <p role="alert" className="jdlg-error">
          {p.error}
        </p>
      )}
      {names.size > 0 && (
        // open while there is something just marked to check before "Ativar"
        <details key={`tools-${s.enabled}-${p.test !== undefined}`} className="jdlg-more" open={!s.enabled && p.test !== undefined}>
          <summary>{`Ferramentas liberadas sem perguntar (${s.allowedTools.length})`}</summary>
          <div className="jdlg-more-body">
            {p.test && (
              <button
                type="button"
                className="jdlg-btn ghost jab-start"
                onClick={() => p.onAllowed([...new Set([...s.allowedTools, ...(p.test?.tools ?? []).map((t) => t.name).filter(looksReadOnly)])])}
              >
                Marcar só as de leitura
              </button>
            )}
            <ul className="jcn-tools">
              {[...names].map((tool) => (
                <li key={tool}>
                  <label className="jdlg-check">
                    <input type="checkbox" checked={s.allowedTools.includes(tool)} onChange={() => toggleTool(tool)} /> {sanitize(tool, 128)}
                    {looksReadOnly(tool) ? ' (leitura)' : ''}
                  </label>
                  {described.get(tool) && <div className="jcn-desc">{sanitize(described.get(tool) ?? '', 300)}</div>}
                </li>
              ))}
            </ul>
            {p.test?.truncated && <p className="jcn-desc">Lista cortada nas primeiras ferramentas.</p>}
          </div>
        </details>
      )}
    </section>
  );
}

function AddForm({ busy, error, onCancel, onAdd }: { busy: boolean; error: string | undefined; onCancel(): void; onAdd(input: Parameters<ConnectionActions['add']>[0]): void }) {
  const [preset, setPreset] = useState('');
  const [name, setName] = useState('');
  const [transport, setTransport] = useState<'stdio' | 'http'>('stdio');
  const [command, setCommand] = useState('');
  const [args, setArgs] = useState('');
  const [url, setUrl] = useState('');
  const [envNames, setEnvNames] = useState('');
  const pick = (id: string) => {
    setPreset(id);
    const x = PRESETS.find((p) => p.id === id);
    if (!x) return;
    setName(x.id);
    setTransport(x.transport);
    setCommand(x.command);
    setArgs(x.args.join('\n'));
    setUrl(x.url);
    setEnvNames(x.envNames.join(', '));
  };
  const submit = () =>
    onAdd({
      name: name.trim(),
      transport,
      ...(transport === 'stdio' ? { command: command.trim(), args: args.split('\n').filter((l) => l !== '') } : { url: url.trim() }),
      envNames: envNames.split(/[,\s]+/).filter((n) => n !== ''),
    });
  const line = launchLine({ transport, command, args: args.split('\n').filter((l) => l !== ''), url });
  return (
    <div className="jdlg-card jdlg-form">
      <label className="jab-field">
        <span className="jdlg-label">Modelo</span>
        <select value={preset} autoFocus onChange={(e) => pick(e.target.value)}>
          <option value="">Personalizada</option>
          {PRESETS.map((x) => (
            <option key={x.id} value={x.id}>
              {x.label}
            </option>
          ))}
        </select>
      </label>
      <label className="jab-field">
        <span className="jdlg-label">Nome (minúsculas e hífen)</span>
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      {/* a ready template fills these: closed; written by hand: open */}
      <details key={preset} className="jdlg-more" open={preset === ''}>
        <summary>Avançado</summary>
        <div className="jdlg-more-body">
          <label className="jab-field">
            <span className="jdlg-label">Tipo</span>
            <select value={transport} onChange={(e) => setTransport(e.target.value as 'stdio' | 'http')}>
              <option value="stdio">Programa neste computador</option>
              <option value="http">Endereço (HTTP)</option>
            </select>
          </label>
          {transport === 'stdio' ? (
            <>
              <label className="jab-field">
                <span className="jdlg-label">Programa (caminho completo ou nome)</span>
                <input value={command} onChange={(e) => setCommand(e.target.value)} />
              </label>
              <label className="jab-field">
                <span className="jdlg-label">Opções (uma por linha)</span>
                <textarea rows={3} value={args} onChange={(e) => setArgs(e.target.value)} />
              </label>
            </>
          ) : (
            <label className="jab-field">
              <span className="jdlg-label">Endereço</span>
              <input value={url} onChange={(e) => setUrl(e.target.value)} />
            </label>
          )}
          <label className="jab-field">
            <span className="jdlg-label">{`${transport === 'stdio' ? 'Nomes das variáveis de ambiente secretas' : 'Nomes dos cabeçalhos secretos'} (separados por vírgula; os valores vêm depois)`}</span>
            <input value={envNames} onChange={(e) => setEnvNames(e.target.value)} />
          </label>
        </div>
      </details>
      {line.trim() !== '' && (
        <div className="jab-field">
          <span className="jdlg-label">{transport === 'stdio' ? 'Vai rodar neste computador' : 'Vai conectar em'}</span>
          <span className="jab-code">{line}</span>
        </div>
      )}
      <p className="jdlg-hint">Ao adicionar, o Jarbas testa a conexão e já libera sem perguntar as ferramentas que só leem. Confira e clique em Ativar.</p>
      <div className="jdlg-buttons">
        {error !== undefined && (
          <div role="alert" className="jdlg-error jab-error">
            {error}
          </div>
        )}
        <button type="button" className="jdlg-btn primary" onClick={submit} disabled={busy || name.trim() === ''}>
          Adicionar
        </button>
        <button type="button" className="jdlg-btn ghost" onClick={onCancel} disabled={busy}>
          Cancelar
        </button>
      </div>
    </div>
  );
}
