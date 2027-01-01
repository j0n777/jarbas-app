import type { AuthenticationResponseJSON, PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON, RegistrationResponseJSON } from '@simplewebauthn/browser';
import type { RemoteState } from '@jarbas/protocol';

/** Same value as REMOTE_TEXT_MAX (a test keeps them equal); importing it would ship zod to the phone. */
export const TEXT_MAX = 4000;
export const TASK_MAX = 120;

export type Kind = 'permission' | 'brain';
export type PairStatus = { status: 'waiting' | 'approved' | 'refused' | 'expired'; check?: string };
export type PushSub = { endpoint: string; keys: { p256dh: string; auth: string } };

const MESSAGES: Record<string, string> = {
  not_paired: 'Este celular não está pareado.',
  login: 'Entre de novo.',
  locked: 'Muitas tentativas. Espere um pouco.',
  expired: 'O código venceu. Gere outro no computador.',
  pc_only: 'Esse só no PC.',
  too_long: 'Texto longo demais.',
  gone: 'Isso já não está mais disponível.',
  offline: 'Sem contato com o computador.',
  rate: 'Muito rápido. Espere um instante.',
  bad_request: 'O computador não entendeu o pedido.',
};

export class ApiError extends Error {
  /** `detail`: the PC's own sentence about a refusal; plain text, shown instead of the general one. */
  constructor(
    readonly code: string,
    detail?: unknown,
  ) {
    super(typeof detail === 'string' && detail.trim() !== '' ? detail.trim().charAt(0).toUpperCase() + detail.trim().slice(1, 300) : (MESSAGES[code] ?? 'Algo deu errado. Tente de novo.'));
  }
}

/** A passkey prompt the person closed is not a failure of the app: say what to do. */
export function errorText(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof Error && (e.name === 'NotAllowedError' || e.name === 'AbortError')) return 'Biometria cancelada. Toque de novo.';
  return 'Algo deu errado. Tente de novo.';
}

export function createApi(fetchImpl: typeof fetch = (...a) => fetch(...a)) {
  async function call<T>(path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetchImpl(path, {
        method: body === undefined ? 'GET' : 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new ApiError('offline');
    }
    const json = (await res.json().catch(() => null)) as { error?: unknown; message?: unknown } | null;
    if (!res.ok) throw new ApiError(typeof json?.error === 'string' ? json.error : res.status >= 500 ? 'offline' : 'bad_request', json?.message);
    return json as T;
  }
  /** WebAuthn options, bare or as `{ options }`. */
  const options = async <T>(path: string, body: unknown): Promise<T> => {
    const r = await call<T | { options: T }>(path, body);
    return (r as { options?: T }).options ?? (r as T);
  };
  return {
    me: () => call<unknown>('/api/me'),
    pairStart: (code: string, name: string) => options<PublicKeyCredentialCreationOptionsJSON>('/api/pair/start', { code, name }),
    pairFinish: (response: RegistrationResponseJSON) => call<{ check: string }>('/api/pair/finish', { response }),
    pairStatus: () => call<PairStatus>('/api/pair/status'),
    loginStart: () => options<PublicKeyCredentialRequestOptionsJSON>('/api/login/start', {}),
    loginFinish: (assertion: AuthenticationResponseJSON) => call<unknown>('/api/login/finish', { assertion }),
    logout: () => call<unknown>('/api/logout', {}),
    state: () => call<RemoteState>('/api/state'),
    say: (text: string) => call<unknown>('/api/say', { text }),
    stopBrain: () => call<unknown>('/api/stop', {}),
    stopSession: (id: string) => call<unknown>('/api/session/stop', { id }),
    sendSession: (id: string, text: string) => call<unknown>('/api/session/send', { id, text }),
    addTask: (title: string) => call<unknown>('/api/task', { title }),
    deny: (id: string, kind: Kind) => call<unknown>('/api/card/deny', { id, kind }),
    approveStart: (id: string, kind: Kind) => options<PublicKeyCredentialRequestOptionsJSON>('/api/card/approve/start', { id, kind }),
    approveFinish: (id: string, kind: Kind, assertion: AuthenticationResponseJSON) => call<unknown>('/api/card/approve/finish', { id, kind, assertion }),
    pushKey: () => call<{ key: string }>('/api/push/key'),
    pushSubscribe: (sub: PushSub) => call<unknown>('/api/push/subscribe', sub),
    pushUnsubscribe: (endpoint: string) => call<unknown>('/api/push/unsubscribe', { endpoint }),
    pushTest: () => call<unknown>('/api/push/test', {}),
  };
}
export type Api = ReturnType<typeof createApi>;
