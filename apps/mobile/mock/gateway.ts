import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';
import type { RemoteState } from '@jarbas/protocol';

/*
 * A fake gateway for `pnpm --filter @jarbas/mobile dev` and for screenshots: made-up data, verifies nothing. It is a
 * dev-server plugin (`apply: 'serve'`), so nothing of it reaches the build.
 */
export function sampleState(at = Date.now()): RemoteState {
  return {
    pc: { name: 'Computador de casa', daemon: true, at },
    busy: true,
    sessions: [
      { id: 's1', title: 'Arrumar o site', agent: 'claude', status: 'running', updatedAt: at, canWrite: true },
      { id: 's2', title: 'Revisar os testes', agent: 'codex', status: 'waiting_user', updatedAt: at - 60_000, canWrite: false },
      { id: 's3', title: 'Relatório da semana', agent: 'claude', status: 'done', updatedAt: at - 3_600_000, canWrite: false },
    ],
    tasks: [
      { id: '1', title: 'Publicar a página nova', status: 'em_andamento' },
      { id: '2', title: 'Comprar café', status: 'a_fazer' },
    ],
    cards: [
      { id: 'c1', kind: 'permission', number: 1, agent: 'claude', title: 'Rodar os testes do projeto', body: 'pnpm vitest run test/site.test.ts --maxWorkers=2', truncated: false, risk: false, canApprove: true, expiresAt: at + 600_000 },
      { id: 'c2', kind: 'permission', number: 2, agent: 'codex', title: 'Apagar a pasta de compilação', body: 'rm -rf ./dist ./coverage && pnpm build', truncated: false, risk: true, canApprove: false, expiresAt: at + 600_000 },
    ],
    chat: [
      { id: 'm1', from: 'user', text: 'Como está o site?', at: at - 120_000 },
      { id: 'm2', from: 'jarbas', text: 'Quase pronto. Falta rodar os testes; pedi a sua permissão.', at: at - 60_000 },
    ],
  };
}

export function mockGateway(): Plugin {
  return {
    name: 'jarbas-mock-gateway',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use(mockApi());
    },
  };
}

export function mockApi() {
  let paired = true;
  let loggedIn = false;
  const challenge = 'bW9jay1jaGFsbGVuZ2UtbW9jay1jaGFsbGVuZ2U';
  const assertion = { challenge, rpId: 'localhost', userVerification: 'required' };
  return (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const url = (req.url ?? '').split('?')[0]!;
    if (!url.startsWith('/api/')) return next();
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (url === '/api/pair/start') {
      paired = false;
      return json({ challenge, rp: { id: 'localhost', name: 'Jarbas' }, user: { id: 'bW9jaw', name: 'mock', displayName: 'mock' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }], authenticatorSelection: { residentKey: 'required', userVerification: 'required' } });
    }
    if (url === '/api/pair/finish') return json({ check: '482913' });
    if (url === '/api/pair/status') return json({ status: 'waiting' });
    if (url === '/api/login/start') return json(assertion);
    if (url === '/api/login/finish') return (loggedIn = paired = true), json({});
    if (!paired) return json({ error: 'not_paired' }, 401);
    if (!loggedIn) return json({ error: 'login' }, 401);
    if (url === '/api/logout') return (loggedIn = false), json({});
    if (url === '/api/me') return json({ name: 'Celular' });
    if (url === '/api/state') return json(sampleState());
    if (url === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      res.write(`event: state\ndata: ${JSON.stringify(sampleState())}\n\n`);
      return;
    }
    if (url === '/api/card/approve/start') return json(assertion);
    json({});
  };
}
