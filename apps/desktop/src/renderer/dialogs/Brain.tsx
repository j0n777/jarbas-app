import { sanitize } from '@jarbas/client';
import { BRAIN_API_PROVIDERS, type BrainApiProviderId, type BrainModel, type BrainProfile, type BrainProviderId, type BrainSettings, type BrainTestResult, ROUTER_THRESHOLD_PRESETS, type RouterSettings } from '@jarbas/protocol';
import { type FormEvent, type KeyboardEvent, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { BrainActions } from '../brain/actions';
import { isLocalAddress, missingForUse, suggestModel } from '../brain/suggest';
import type { LocalModelPrefs } from '../local-model/prefs';
import { errMsg } from '../rpc';
import { LocalModelSection, useAutoOpen, useLocalModelView } from './LocalModel';
import { Modal } from './Modal';
import './settings.css';

export const BRAIN_MODEL_OPTIONS: readonly { value: BrainModel; label: string }[] = [
  { value: 'sonnet', label: 'Sonnet (equilibrado, padrão)' },
  { value: 'haiku', label: 'Haiku (mais rápido)' },
  { value: 'opus', label: 'Opus (mais forte, mais lento)' },
  { value: 'default', label: 'Padrão da assinatura' },
];

const PROVIDER_OPTIONS: readonly { value: BrainProviderId; label: string }[] = [
  { value: 'claude', label: 'Claude (assinatura)' },
  { value: 'openrouter', label: BRAIN_API_PROVIDERS.openrouter.label },
  { value: 'openai', label: BRAIN_API_PROVIDERS.openai.label },
  { value: 'gemini', label: BRAIN_API_PROVIDERS.gemini.label },
  { value: 'opencode-zen', label: BRAIN_API_PROVIDERS['opencode-zen'].label },
  { value: 'opencode-go', label: BRAIN_API_PROVIDERS['opencode-go'].label },
  { value: 'custom', label: BRAIN_API_PROVIDERS.custom.label },
];

export const API_BRAIN_NOTICE =
  'No cérebro por API, o conteúdo da conversa (e o que as ferramentas devolvem) vai para o provedor. Ao trocar de provedor de API, a conversa em andamento é enviada ao novo provedor.';
export const ROUTER_PRIVACY_NOTICE = 'O texto de cada pedido é enviado ao OpenRouter para escolher o caminho (e, numa resposta rápida, as últimas mensagens também).';
export const BRAIN_INVALID_NOTICE = 'configuração do cérebro inválida: escolha o cérebro em Menu → Capacidades → Cérebro';

/** "Claude (assinatura) · Sonnet" / "OpenRouter · anthropic/claude-sonnet-4": the brain that answers right now. */
export function activeBrainLabel(settings: BrainSettings, claudeModel: BrainModel | undefined): string {
  if (settings.provider === 'claude') {
    const model = BRAIN_MODEL_OPTIONS.find((o) => o.value === claudeModel)?.label.replace(/ [(].*[)]$/, '');
    return model !== undefined ? `Claude (assinatura) · ${model}` : 'Claude (assinatura)';
  }
  const model = settings.apis.find((a) => a.provider === settings.provider)?.model ?? '';
  return `${BRAIN_API_PROVIDERS[settings.provider].label} · ${model === '' ? 'sem modelo' : model}`;
}

const MISSING_TEXT = { modelo: 'Falta escolher o modelo.', chave: 'Falta salvar a chave da API.', endereço: 'Falta informar o endereço.' } as const;

export const PROFILE_OPTIONS = [
  { value: 'compact', label: 'Leve (rápido, só conversa e leitura)' },
  { value: 'full', label: 'Completo (tudo, lento em modelo pequeno)' },
] as const;

export interface BrainDialogProps {
  actions: BrainActions;
  onClose(): void;
  /** "Modelo local": main's managed llama.cpp (the App creates it with createLocalModelPrefs(window.jarbas)); absent: no such section. */
  localModel?: LocalModelPrefs;
}

/**
 * Cérebro: which brain Jarbas thinks with. The Claude subscription (its model is the old seletor) or an OpenAI-compatible API
 * (model, address for Personalizado, key, test). Every control shows what the daemon reports, never an optimistic value; the
 * key field is write-only (cleared as it is sent, the screen only ever learns "chave definida").
 */
export function BrainDialog({ actions, onClose, localModel }: BrainDialogProps) {
  const [settings, setSettings] = useState<BrainSettings | undefined>();
  const [claudeModel, setClaudeModel] = useState<BrainModel | undefined>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | undefined>();
  // the router's errors show under it, the others under the brain choice
  const [errorInRouter, setErrorInRouter] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [test, setTest] = useState<{ provider: BrainApiProviderId; result: BrainTestResult } | undefined>();
  const [router, setRouter] = useState<RouterSettings | undefined>();
  // The provider the screen is looking at. Choosing one is a DRAFT: the active brain only changes with "Usar este cérebro".
  const [draft, setDraft] = useState<BrainProviderId | undefined>();
  const providerId = useId();
  const modelId = useId();
  const localView = useLocalModelView(localModel);
  const localBrain = localView?.brainModelId;
  // a relaunch brings the same model back on another port: the address shown must follow it
  const localServer = localView?.server;
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    actions.settings().then(
      (s) => {
        if (!alive.current) return;
        setSettings(s);
        setDraft((d) => d ?? (s.providerInvalid === true ? undefined : s.provider));
        setBusy(false);
      },
      (e: unknown) => {
        if (!alive.current) return;
        setError(errMsg(e));
        setBusy(false);
      },
    );
    // the Claude model is optional here: a daemon without it still lets the API be chosen
    actions.getModel().then(
      (m) => alive.current && setClaudeModel(m),
      () => undefined,
    );
  }, [actions, attempt]);

  const retry = () => {
    setError(undefined);
    setBusy(true);
    setAttempt((n) => n + 1);
  };

  // "Usar" on a local model makes main change the brain behind this screen's back: what it shows is read again
  useEffect(() => {
    if (localBrain === undefined) return;
    actions.settings().then(
      (s) => {
        if (!alive.current) return;
        setSettings(s);
        setDraft(s.provider);
      },
      () => undefined,
    );
  }, [actions, localBrain, localServer]);

  // the router is optional too (a daemon without it); its key is the OpenRouter one, so it is read again when that key changes
  const openrouterKey = settings?.apis.find((a) => a.provider === 'openrouter')?.keySet;
  useEffect(() => {
    actions.routerSettings().then(
      (r) => alive.current && setRouter(r),
      () => undefined,
    );
  }, [actions, openrouterKey]);

  const run = useCallback(<T,>(op: Promise<T>, then: (v: T) => void, inRouter = false) => {
    setBusy(true);
    setError(undefined);
    setErrorInRouter(inRouter);
    op.then(
      (v) => {
        if (!alive.current) return;
        setBusy(false);
        then(v);
      },
      (e: unknown) => {
        if (!alive.current) return;
        setBusy(false);
        setError(errMsg(e));
      },
    );
  }, []);

  const chooseProvider = (value: string) => {
    if (busy) return;
    setTest(undefined);
    setDraft(value as BrainProviderId);
  };
  /** "Usar este cérebro": the only place the active provider changes (the daemon refuses an incomplete one). */
  const useBrain = (provider: BrainProviderId, before?: Promise<unknown>) =>
    run((before ?? Promise.resolve()).then(() => actions.setProvider(provider)), (s) => {
      setSettings(s);
      setDraft(s.provider);
    });
  const chooseClaudeModel = (value: string) => {
    if (busy) return;
    run(actions.setModel(value as BrainModel), setClaudeModel);
  };

  const active = settings?.provider;
  const invalid = settings?.providerInvalid === true;
  const provider = draft ?? active;
  const api = provider !== undefined && provider !== 'claude' ? provider : undefined;
  const errorLine = error !== undefined && (
    <p className="jdlg-error" role="alert">
      {sanitize(error, 300)}
    </p>
  );

  return (
    <Modal title="Cérebro" onClose={onClose} busy={busy}>
      {settings === undefined && !error ? (
        <p className="jdlg-empty">carregando…</p>
      ) : (
        settings !== undefined &&
        provider !== undefined && (
          <>
            {!invalid && (
              <p className="jdlg-status" role="status" data-ui="brain-active">
                Ativo agora: {activeBrainLabel(settings, claudeModel)}
              </p>
            )}
            {settings.repaired !== undefined && <p className="jdlg-warning">{settings.repaired}</p>}
            <div className="jdlg-field">
              <label htmlFor={providerId}>Provedor</label>
              <select id={providerId} value={invalid && draft === undefined ? '' : provider} disabled={busy} onChange={(e) => chooseProvider(e.target.value)} data-autofocus>
                {invalid && draft === undefined && (
                  <option value="" disabled>
                    escolha o cérebro…
                  </option>
                )}
                {PROVIDER_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
              {invalid && (
                <span className="jdlg-error" role="alert">
                  {BRAIN_INVALID_NOTICE}
                </span>
              )}
            </div>
            {api === undefined ? (
              (!invalid || draft !== undefined) &&
              claudeModel !== undefined && (
                <div className="jdlg-field">
                  <label htmlFor={modelId}>Modelo</label>
                  <select id={modelId} value={claudeModel} disabled={busy} onChange={(e) => chooseClaudeModel(e.target.value)}>
                    {BRAIN_MODEL_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                  <span className="jdlg-hint">Vale a partir da próxima resposta (um turno em andamento termina no modelo atual).</span>
                </div>
              )
            ) : (
              <ApiSection
                key={api}
                provider={api}
                settings={settings}
                busy={busy}
                actions={actions}
                run={run}
                setSettings={setSettings}
                test={test?.provider === api ? test.result : undefined}
                setTest={(result) => setTest(result === undefined ? undefined : { provider: api, result })}
                active={active === api}
                onUse={(before) => useBrain(api, before)}
              />
            )}
            {api === undefined && draft === 'claude' && (active !== 'claude' || invalid) && (
              <div className="jdlg-row">
                <button type="button" className="jdlg-btn primary" disabled={busy} onClick={() => useBrain('claude')} data-ui="use-brain">
                  Usar este cérebro
                </button>
              </div>
            )}
            {!errorInRouter && errorLine}
            {localModel !== undefined && <LocalModelSection prefs={localModel} view={localView} />}
            {router !== undefined && <RouterSection router={router} busy={busy} actions={actions} run={(op, then) => run(op, then, true)} setRouter={setRouter} />}
            {errorInRouter && errorLine}
          </>
        )
      )}
      {settings === undefined && errorLine}
      {settings === undefined && error !== undefined && (
        <div className="jdlg-row">
          <button type="button" className="jdlg-btn primary" data-autofocus onClick={retry}>
            Tentar de novo
          </button>
        </div>
      )}
      <div className="jdlg-buttons">
        <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={onClose}>
          Fechar
        </button>
      </div>
    </Modal>
  );
}

interface ApiSectionProps {
  provider: BrainApiProviderId;
  settings: BrainSettings;
  busy: boolean;
  actions: BrainActions;
  run<T>(op: Promise<T>, then: (v: T) => void): void;
  setSettings(s: BrainSettings): void;
  test: BrainTestResult | undefined;
  setTest(r: BrainTestResult | undefined): void;
  /** This provider is the brain that answers now. */
  active: boolean;
  /** Makes it the active brain (the model typed is saved first). */
  onUse(before?: Promise<unknown>): void;
}

function ApiSection({ provider, settings, busy, actions, run, setSettings, test, setTest, active, onUse }: ApiSectionProps) {
  const preset = BRAIN_API_PROVIDERS[provider];
  const entry = settings.apis.find((a) => a.provider === provider);
  const model = entry?.model ?? '';
  const keySet = entry?.keySet === true;
  const [modelDraft, setModelDraft] = useState(model);
  const [urlDraft, setUrlDraft] = useState(settings.customUrl);
  useEffect(() => setUrlDraft(settings.customUrl), [settings.customUrl]);
  const [keyDraft, setKeyDraft] = useState('');
  const [suggested, setSuggested] = useState<string | undefined>();
  // a failed test is told beside the button, not at the end of the form
  const [testError, setTestError] = useState<string | undefined>();
  const modelId = useId();
  const urlId = useId();
  const keyId = useId();
  const listId = useId();
  const profileId = useId();

  const commitModel = () => {
    const value = modelDraft.trim();
    if (value === model) return;
    run(actions.setApiModel(provider, value), (s) => {
      setSettings(s);
      setTest(undefined);
    });
  };
  const commitUrl = () => {
    const value = urlDraft.trim();
    if (value === settings.customUrl) return;
    setTestError(undefined);
    run(actions.setCustomUrl(value), setSettings);
  };
  const onEnter = (commit: () => void) => (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    commit();
  };
  const saveKey = (e: FormEvent) => {
    e.preventDefault();
    if (busy || keyDraft === '') return;
    // the value leaves the screen's state as it is sent: only the daemon's "chave definida" is kept
    const value = keyDraft;
    setKeyDraft('');
    setTestError(undefined);
    run(actions.setKey(provider, value), setSettings);
  };
  const removeKey = () => run(actions.setKey(provider, ''), (s) => {
    setSettings(s);
    setTest(undefined);
  });
  // A test with no model chosen: the connection works, so the first model the provider lists (OpenRouter: a Sonnet or GPT one)
  // fills the field and is saved for this provider. Nothing becomes active until "Usar este cérebro".
  const runTest = () => {
    const wasEmpty = modelDraft.trim() === '';
    setTestError(undefined);
    setTest(undefined);
    const answer = actions.test(provider).catch((e: unknown) => {
      setTestError(errMsg(e));
      return undefined;
    });
    run(answer, (r) => {
      if (r === undefined) return;
      setTest(r);
      const pick = wasEmpty ? suggestModel(provider, r.models) : undefined;
      if (pick === undefined) return;
      setModelDraft(pick);
      setSuggested(pick);
      run(actions.setApiModel(provider, pick), setSettings);
    });
  };
  const missing = missingForUse(provider, { model: modelDraft, keySet, customUrl: settings.customUrl });
  const useIt = () => {
    const value = modelDraft.trim();
    onUse(value !== model ? actions.setApiModel(provider, value).then(setSettings) : undefined);
  };

  return (
    <>
      {provider === 'custom' ? (
        <div className="jdlg-field">
          <label htmlFor={urlId}>Endereço</label>
          <input
            id={urlId}
            type="url"
            value={urlDraft}
            disabled={busy}
            autoComplete="off"
            spellCheck={false}
            placeholder="https://… ou http://localhost:11434/v1"
            onChange={(e) => setUrlDraft(e.target.value)}
            onBlur={commitUrl}
            onKeyDown={onEnter(commitUrl)}
          />
          <span className="jdlg-hint">Use https://, ou http:// só para o próprio computador.</span>
        </div>
      ) : (
        <span className="jdlg-hint">Endereço: {preset.baseUrl}</span>
      )}
      <form className="jdlg-field" onSubmit={saveKey}>
        <label htmlFor={keyId}>Chave da API</label>
        <input
          id={keyId}
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={keyDraft}
          disabled={busy}
          placeholder={keySet ? 'chave definida; digite para trocar' : 'cole a chave aqui'}
          onChange={(e) => setKeyDraft(e.target.value)}
        />
        <span className="jdlg-hint">{keySet ? 'chave definida' : 'sem chave'}</span>
        <span className="jdlg-hint">
          {provider === 'custom' ? 'Um servidor no próprio computador (como o Ollama) pode ficar sem chave. ' : ''}Guardada cifrada pelo sistema; não aparece depois de salva.
        </span>
        <div className="jdlg-row">
          <button type="submit" className="jdlg-btn" disabled={busy || keyDraft === ''}>
            Salvar chave
          </button>
          {keySet && (
            <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={removeKey}>
              Remover chave
            </button>
          )}
        </div>
      </form>
      <div className="jb-test">
        <button type="button" className="jdlg-btn" disabled={busy || (!keySet && provider !== 'custom')} onClick={runTest}>
          Testar
        </button>
        <div className="jb-test-result" aria-live="polite">
          {testError !== undefined && (
            <p className="jdlg-error" role="alert">
              {sanitize(testError, 300)}
            </p>
          )}
          {test && (
            <>
              <p className="jdlg-ok">{test.models.length === 1 ? 'ok, 1 modelo' : `ok, ${test.models.length} modelos`}</p>
              {test.needsModel === true && suggested === undefined && <p className="jdlg-warning">a conexão funciona, mas falta escolher o modelo</p>}
              {suggested !== undefined && <p className="jdlg-hint">modelo sugerido: {sanitize(suggested, 100)} (troque se quiser)</p>}
              {model !== '' && !test.modelKnown && <p className="jdlg-warning">o modelo {sanitize(model, 100)} não está na lista</p>}
              {test.toolsSupported === false && <p className="jdlg-warning">o modelo pode não aceitar ferramentas</p>}
            </>
          )}
        </div>
      </div>
      <div className="jdlg-field">
        <label htmlFor={modelId}>Modelo</label>
        <input
          id={modelId}
          type="text"
          value={modelDraft}
          list={listId}
          disabled={busy}
          autoComplete="off"
          spellCheck={false}
          placeholder="id do modelo, como o provedor publica"
          onChange={(e) => setModelDraft(e.target.value)}
          onBlur={commitModel}
          onKeyDown={onEnter(commitModel)}
        />
        <datalist id={listId}>
          {(test?.models ?? []).map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
      </div>
      {provider === 'custom' && isLocalAddress(settings.customUrl) && (
        <div className="jdlg-field">
          <label htmlFor={profileId}>Modo</label>
          <select id={profileId} value={settings.profile ?? 'compact'} disabled={busy} onChange={(e) => run(actions.setProfile(e.target.value as BrainProfile), setSettings)} data-ui="brain-profile">
            {PROFILE_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          <span className="jdlg-hint">Um modelo pequeno no seu computador responde muito mais rápido no modo Leve (prompt curto e só ferramentas de leitura).</span>
        </div>
      )}
      <p className="jdlg-hint">{API_BRAIN_NOTICE}</p>
      <div className="jdlg-row">
        <button type="button" className="jdlg-btn primary" disabled={busy || missing !== undefined || active} onClick={useIt} data-ui="use-brain">
          Usar este cérebro
        </button>
        <span className="jdlg-hint" data-ui="use-brain-hint">
          {active ? 'Este é o cérebro ativo agora.' : missing === undefined ? 'Pronto para usar.' : MISSING_TEXT[missing]}
        </span>
      </div>
    </>
  );
}

interface RouterSectionProps {
  router: RouterSettings;
  busy: boolean;
  actions: BrainActions;
  run<T>(op: Promise<T>, then: (v: T) => void): void;
  setRouter(r: RouterSettings): void;
}

const usd = (v: number) => `US$ ${v.toFixed(4).replace('.', ',')}`;
const OUTCOME_LABEL: Record<RouterSettings['decisions'][number]['outcome'], string> = { routine: 'rotina', quick: 'resposta rápida', brain: 'cérebro', skipped: 'pulou' };

/**
 * Roteador (Jev): a small model decides, before the brain, whether a request is one of the user's phrase routines, a quick answer or
 * work for the brain, and can only raise the risk. Off by default and only possible with an OpenRouter key. The decisions listed are
 * codes (never the request text).
 */
function RouterSection({ router, busy, actions, run, setRouter }: RouterSectionProps) {
  const [quick, setQuick] = useState(router.quickModel);
  // the models OpenRouter lists, fetched on demand (the Testar of the OpenRouter provider; free, needs its key)
  const [listed, setListed] = useState<string[] | undefined>();
  const [cap, setCap] = useState(String(router.dailyCapUsd));
  const enabledId = useId();
  const thresholdId = useId();
  const quickId = useId();
  const capId = useId();
  // on is "running": open by itself
  const disclosure = useAutoOpen(router.enabled);
  const num = (s: string): number => Number(s.replace(',', '.'));
  const commit = (patch: Parameters<BrainActions['setRouter']>[0], resync: () => void) =>
    run(
      actions.setRouter(patch).catch((e: unknown) => {
        resync();
        throw e;
      }),
      setRouter,
    );
  const onEnter = (fn: () => void) => (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    fn();
  };
  const preset = ROUTER_THRESHOLD_PRESETS.find((p) => p.value === router.threshold);
  const loadModels = () => run(actions.test('openrouter'), (r) => setListed(r.models));
  const pickQuick = (v: string) => {
    if (v === '') return;
    setQuick(v);
    commit({ quickModel: v }, () => setQuick(router.quickModel));
  };
  const commitQuick = () => {
    const v = quick.trim();
    if (v === router.quickModel) return;
    commit({ quickModel: v }, () => setQuick(router.quickModel));
  };
  const commitCap = () => {
    const v = num(cap);
    if (!Number.isFinite(v) || v === router.dailyCapUsd) return setCap(String(router.dailyCapUsd));
    commit({ dailyCapUsd: v }, () => setCap(String(router.dailyCapUsd)));
  };

  return (
    <section aria-label="Roteador (Jev)" className="jb-section">
      <details className="jdlg-more" {...disclosure}>
        <summary>Roteador (Jev)</summary>
        <div className="jdlg-more-body">
          <div className="jdlg-field">
            <label htmlFor={enabledId} className="jdlg-check">
              <input
                id={enabledId}
                type="checkbox"
                checked={router.enabled}
                disabled={busy || (!router.keySet && !router.enabled)}
                onChange={(e) => commit({ enabled: e.target.checked }, () => undefined)}
              />
              Ligar o roteador
            </label>
            <span className="jdlg-hint">{router.keySet ? 'Usa a chave do OpenRouter, mesmo com o cérebro em Claude.' : 'Precisa da chave do OpenRouter (escolha OpenRouter acima e salve a chave).'}</span>
            <span className="jdlg-hint">{ROUTER_PRIVACY_NOTICE}</span>
          </div>
          <div className="jdlg-field">
            <label htmlFor={thresholdId}>Confiança para agir</label>
            <select id={thresholdId} value={String(router.threshold)} disabled={busy} onChange={(e) => commit({ threshold: Number(e.target.value) }, () => undefined)}>
              {ROUTER_THRESHOLD_PRESETS.map((p) => (
                <option key={p.id} value={String(p.value)}>
                  {`${p.label} (${String(p.value).replace('.', ',')})${p.id === 'equilibrado' ? ' · padrão' : ''}`}
                </option>
              ))}
              {preset === undefined && <option value={String(router.threshold)}>{`Personalizado (${String(router.threshold).replace('.', ',')})`}</option>}
            </select>
            <span className="jdlg-hint">Cauteloso manda mais pedidos ao cérebro; Solto deixa o Jev decidir mais sozinho.</span>
          </div>
          <div className="jdlg-field">
            <label htmlFor={quickId}>Modelo rápido</label>
            <input
              id={quickId}
              type="text"
              value={quick}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
              placeholder="id de um modelo barato do OpenRouter"
              onChange={(e) => setQuick(e.target.value)}
              onBlur={commitQuick}
              onKeyDown={onEnter(commitQuick)}
            />
            {quick.trim() === '' ? (
              <span className="jdlg-warning" data-ui="no-quick-model">
                sem modelo rápido: perguntas simples vão para o cérebro
              </span>
            ) : (
              <span className="jdlg-hint">Responde na hora as perguntas curtas, com um modelo barato.</span>
            )}
            {quick.trim() === '' && router.keySet && (
              <div className="jdlg-row">
                {listed === undefined ? (
                  <button type="button" className="jdlg-btn" disabled={busy} onClick={loadModels}>
                    Escolher da lista do OpenRouter
                  </button>
                ) : (
                  <select aria-label="Modelos do OpenRouter" value="" disabled={busy} onChange={(e) => pickQuick(e.target.value)}>
                    <option value="">escolha um modelo…</option>
                    {listed.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            )}
          </div>
          <div className="jdlg-field">
            <label htmlFor={capId}>Teto por dia (US$)</label>
            <input id={capId} type="text" inputMode="decimal" value={cap} disabled={busy} onChange={(e) => setCap(e.target.value)} onBlur={commitCap} onKeyDown={onEnter(commitCap)} />
            <span className="jdlg-hint">Gasto de hoje: {usd(router.spentTodayUsd)} (Jev e modelo rápido juntos). Passou do teto, o roteador pausa até amanhã.</span>
          </div>
          {router.decisions.length > 0 && (
            <div className="jdlg-field">
              <span>Últimas decisões</span>
              <ul className="jdlg-list" aria-label="Últimas decisões do roteador">
                {[...router.decisions].reverse().map((d, i) => (
                  <li key={`${d.at}-${i}`} className="jdlg-hint">
                    {[d.tier ?? 'trabalho', d.action ?? '-', `risco ${d.risk}`, OUTCOME_LABEL[d.outcome]].join(' / ')}
                    {d.reason !== undefined ? ` (${d.reason})` : ''}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </details>
    </section>
  );
}
