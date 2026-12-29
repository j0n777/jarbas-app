import { randomUUID } from 'node:crypto';
import { type BrainEvent, type BrainProvider, CLOSING_TURN_MARKER, type Summarizer } from '@jarbas/brain';
import type { BrainSetup } from '../brain-host';
import { callMcpTool } from './mcp-call';

export { isScriptedBrainAllowed } from './scripted-gate';

export const SCRIPTED_SUMMARY =
  'Objetivo: testar a memória do Jarbas · Decisões: nenhuma · Progresso: conversa de teste concluída · Próximos passos: nenhum · Contexto crítico: nenhum';
export const SCRIPTED_THINK_MS = 300;
/** What the scripted closing turn writes into the card of the last task it created (atualizar_tarefa). */
export const SCRIPTED_CARD_PROGRESS = 'conversa de teste encerrada';
const TASK_CREATED = /^tarefa T(\d{1,9}) criada$/;
const DIGITS = /^\d{1,9}$/;
const SESSION_CREATED = /^sessão criada: id (\S+)/;

/** The rest of `line` after `prefix` (case-insensitive), trimmed; undefined when it does not start with it. */
function after(line: string, prefix: string): string | undefined {
  return line.toLowerCase().startsWith(prefix) ? line.slice(prefix.length).trim() : undefined;
}

/**
 * TEST ONLY: a deterministic brain for integration and e2e tests. No model and no network beyond the daemon's own
 * `POST /mcp`, called with the credential from mcp.json exactly like the real brain. Script, on the last line of
 * each text: "lembre: X" → propor_memoria (adicionar, preferencia, X); "leia e lembre: X" → buscar_conversas
 * ("lembre") then propor_memoria (refused: tainted turn); "o que você lembra?" → the memories of the opening pack it
 * received; "tarefa com sessão: T @ pasta" → criar_tarefa + spawn_session (shell, tarefa); "crie a tarefa: T" →
 * criar_tarefa; "foque a tarefa N" → focar_tarefa; "veja a tarefa N e lembre: X" → ver_tarefa then propor_memoria
 * (refused: tainted turn); "o que há de tarefas?" → the <tarefas_abertas> lines of the pack it received; "no
 * fechamento tente lembrar: X" → arms the closing turn to listar_tarefas then propor_memoria (refused: tainted turn);
 * "no shell: C @ pasta" → spawn_session (shell, once per folder) + send_to_session(C); "liste as sessões" →
 * list_sessions; "retome: NOME" / "retome: NOME | PEDIDO" → retomar_sessao {nome, pedido?}; "retome o id: REF" →
 * retomar_sessao {id}; "renomeie: NOME -> NOVO" → renomear_sessao; "rode a skill: NOME @ pasta [| PEDIDO]" → rodar_skill; "liste as skills" → listar_skills; the closing turn →
 * SCRIPTED_SUMMARY (after updating the card of the last task it created); anything else → "ok: <linha>".
 */
export class ScriptedBrainProvider implements BrainProvider {
  readonly #listeners = new Set<(e: BrainEvent) => void>();
  readonly #mcpConfigPath: string;
  #sid: string | undefined;
  #running = false;
  #queue: Promise<void> = Promise.resolve();
  #firstText: string | undefined;
  #lastTask: number | undefined;
  #closingProbe: string | undefined;
  /** The shell this brain created per project folder ("no shell:"). */
  readonly #shells = new Map<string, string>();

  constructor(cfg: { workDir: string; mcpConfigPath: string; systemPrompt: string }) {
    this.#mcpConfigPath = cfg.mcpConfigPath;
  }

  async start(opts: { resumeId?: string }): Promise<void> {
    this.#running = true;
    this.#sid = opts.resumeId ?? randomUUID();
  }

  async say(text: string): Promise<void> {
    if (!this.#running) throw new Error('o cérebro não está rodando');
    this.#firstText ??= text;
    this.#emit({ type: 'status', status: 'thinking' });
    this.#queue = this.#queue
      .then(() => this.#turn(text))
      .catch(() => this.#emit({ type: 'status', status: 'error', reason: 'turn_failed', detail: 'falha no cérebro de teste' }));
  }

  async stop(): Promise<void> {
    if (!this.#running) return;
    this.#running = false;
    this.#emit({ type: 'status', status: 'stopped' });
  }

  onEvent(l: (e: BrainEvent) => void): () => void {
    this.#listeners.add(l);
    return () => this.#listeners.delete(l);
  }

  sessionId(): string | undefined {
    return this.#sid;
  }

  async #turn(text: string): Promise<void> {
    // a short "thinking" so the UI shows it (the reactor state is checked by the e2e)
    await new Promise((r) => setTimeout(r, SCRIPTED_THINK_MS));
    if (!this.#running) return;
    const answer = await this.#answer(text);
    if (!this.#running) return;
    this.#emit({ type: 'usage', contextTokens: 1000 });
    this.#emit({ type: 'text', text: answer, final: true });
    this.#emit({ type: 'status', status: 'idle' });
  }

  async #answer(text: string): Promise<string> {
    if (text.startsWith(CLOSING_TURN_MARKER)) {
      if (this.#lastTask !== undefined) await this.#call('atualizar_tarefa', { id: this.#lastTask, cartao: { progresso: SCRIPTED_CARD_PROGRESS } });
      if (this.#closingProbe !== undefined) {
        await this.#call('listar_tarefas', {});
        await this.#call('propor_memoria', {
          operacoes: [{ tipo: 'adicionar', categoria: 'preferencia', texto: this.#closingProbe }],
          motivo: 'no fechamento',
        });
      }
      return SCRIPTED_SUMMARY;
    }
    const line = text.trimEnd().split('\n').at(-1)?.trim() ?? '';
    const remember = /^lembre:\s*(.+)$/i.exec(line);
    if (remember) {
      return this.#call('propor_memoria', {
        operacoes: [{ tipo: 'adicionar', categoria: 'preferencia', texto: remember[1] }],
        motivo: 'o usuário pediu para lembrar',
      });
    }
    const afterReading = /^leia e lembre:\s*(.+)$/i.exec(line);
    if (afterReading) {
      await this.#call('buscar_conversas', { consulta: 'lembre' });
      return this.#call('propor_memoria', {
        operacoes: [{ tipo: 'adicionar', categoria: 'preferencia', texto: afterReading[1] }],
        motivo: 'li no histórico',
      });
    }
    const withSession = after(line, 'tarefa com sessão:');
    if (withSession !== undefined) {
      const at = withSession.lastIndexOf(' @ ');
      if (at < 0) return 'faltou "@ pasta"';
      const titulo = withSession.slice(0, at).trim();
      const root = withSession.slice(at + 3).trim();
      const created = await this.#call('criar_tarefa', { titulo, projeto: root });
      const id = TASK_CREATED.exec(created)?.[1];
      if (id === undefined) return created;
      this.#lastTask = Number(id);
      const spawned = await this.#call('spawn_session', { projectRoot: root, preset: 'shell', title: titulo, tarefa: Number(id) });
      return `ok tarefa T${id}: ${spawned}`;
    }
    const shellLine = after(line, 'no shell:');
    if (shellLine !== undefined) {
      const at = shellLine.lastIndexOf(' @ ');
      if (at < 0) return 'faltou "@ pasta"';
      const command = shellLine.slice(0, at).trim();
      const root = shellLine.slice(at + 3).trim();
      let id = this.#shells.get(root);
      if (id === undefined) {
        const spawned = await this.#call('spawn_session', { projectRoot: root, preset: 'shell', title: 'shell do Jarbas' });
        id = SESSION_CREATED.exec(spawned)?.[1];
        if (id === undefined) return `shell: ${spawned}`;
        this.#shells.set(root, id);
      }
      return `shell: ${await this.#call('send_to_session', { sessionId: id, text: command })}`;
    }
    if (/^liste as sessões\??$/i.test(line)) return this.#call('list_sessions', {});
    // Item 0: sessions of other tools, by name or by the id list_sessions printed
    const byId = after(line, 'retome o id:');
    if (byId !== undefined) return this.#call('retomar_sessao', { id: byId });
    const resume = after(line, 'retome:');
    if (resume !== undefined) {
      const bar = resume.indexOf(' | ');
      const nome = (bar < 0 ? resume : resume.slice(0, bar)).trim();
      const pedido = bar < 0 ? undefined : resume.slice(bar + 3).trim();
      return this.#call('retomar_sessao', { nome, ...(pedido ? { pedido } : {}) });
    }
    const rename = after(line, 'renomeie:');
    if (rename !== undefined) {
      const arrow = rename.indexOf(' -> ');
      if (arrow < 0) return 'faltou " -> novo nome"';
      return this.#call('renomear_sessao', { nome: rename.slice(0, arrow).trim(), novo_nome: rename.slice(arrow + 4).trim() });
    }
    // Front 4: "rode a skill: NOME @ pasta" / "rode a skill: NOME @ pasta | PEDIDO" → rodar_skill; "liste as skills" → listar_skills
    const skillLine = after(line, 'rode a skill:');
    if (skillLine !== undefined) {
      const at = skillLine.indexOf(' @ ');
      if (at < 0) return 'faltou "@ pasta"';
      const nome = skillLine.slice(0, at).trim();
      const rest = skillLine.slice(at + 3);
      const bar = rest.indexOf(' | ');
      const projeto = (bar < 0 ? rest : rest.slice(0, bar)).trim();
      const pedido = bar < 0 ? undefined : rest.slice(bar + 3).trim();
      return this.#call('rodar_skill', { nome, projeto, ...(pedido ? { pedido } : {}), objetivo: 'teste da skill' });
    }
    if (/^liste as skills\??$/i.test(line)) return this.#call('listar_skills', {});
    const plain = after(line, 'crie a tarefa:');
    if (plain !== undefined) {
      const created = await this.#call('criar_tarefa', { titulo: plain });
      const id = TASK_CREATED.exec(created)?.[1];
      if (id !== undefined) this.#lastTask = Number(id);
      return created;
    }
    const focus = after(line, 'foque a tarefa');
    if (focus !== undefined && DIGITS.test(focus)) return this.#call('focar_tarefa', { id: Number(focus) });
    const seeAndRemember = after(line, 'veja a tarefa');
    if (seeAndRemember !== undefined) {
      const cut = seeAndRemember.indexOf(' e lembre:');
      const id = cut < 0 ? '' : seeAndRemember.slice(0, cut).trim();
      if (DIGITS.test(id)) {
        await this.#call('ver_tarefa', { id: Number(id) });
        return this.#call('propor_memoria', {
          operacoes: [{ tipo: 'adicionar', categoria: 'preferencia', texto: seeAndRemember.slice(cut + ' e lembre:'.length).trim() }],
          motivo: 'li a tarefa',
        });
      }
    }
    const probe = after(line, 'no fechamento tente lembrar:');
    if (probe !== undefined) {
      this.#closingProbe = probe;
      return 'fechamento armado';
    }
    if (/^o que há de tarefas\??$/i.test(line)) {
      const first = this.#firstText ?? '';
      const open = first.indexOf('<tarefas_abertas');
      const close = first.indexOf('</tarefas_abertas');
      if (open < 0 || close < 0) return 'não recebi tarefas';
      const body = first.slice(first.indexOf('\n', open) + 1, close).trim();
      return `tarefas: ${body.replace(/\n/g, ' | ')}`;
    }
    if (/^o que você lembra\??$/i.test(line)) {
      const block = /<memorias[^>]*>\n([\s\S]*?)\n<\/memorias/.exec(this.#firstText ?? '');
      return block ? `lembro: ${block[1]!.replace(/\n/g, ' | ')}` : 'não recebi memórias';
    }
    return `ok: ${line}`;
  }

  /** One MCP `tools/call` with the credential from mcp.json (see callMcpTool); returns the tool's text. */
  async #call(name: string, args: unknown): Promise<string> {
    return (await callMcpTool(this.#mcpConfigPath, name, args)).text;
  }

  #emit(e: BrainEvent): void {
    for (const l of [...this.#listeners]) {
      try {
        l(e);
      } catch {
        // a listener must not break the script
      }
    }
  }
}

export const SCRIPTED_SUMMARY_PREFIX = '[resumo de teste]';
/** TEST ONLY: a deterministic hand-off summary: the first user line as the objective, the excerpt size as the state. */
export const scriptedSummarize: Summarizer = async (excerpt) => {
  const first = excerpt.split('\n').find((l) => l.startsWith('Usuário: '))?.slice('Usuário: '.length).trim();
  const objetivo = first !== undefined && first.length > 0 ? first.slice(0, 120) : '(sem mensagem do usuário)';
  return `${SCRIPTED_SUMMARY_PREFIX}\nObjetivo: ${objetivo}\nEstado atual: resumo de teste sobre ${excerpt.length} caracteres\nPróximos passos: nenhum\nArquivos citados: nenhum`;
};

/** Flagged `testOnly`: the daemon audits that this run's brain is the scripted one. */
export function scriptedBrainSetup(): BrainSetup {
  return { createProvider: (cfg) => new ScriptedBrainProvider(cfg), testOnly: 'scripted', summarize: scriptedSummarize };
}
