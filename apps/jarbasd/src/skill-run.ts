import { type SessionManager, stripControl } from '@jarbas/core';
import type { BrainSkillBrief, BrainSkillDetail, BrainSkillPort } from '@jarbas/brain';
import { SKILL_ARGS_MAX, SKILL_NAME_RE, TERMINAL_STATUSES, type SessionInfo } from '@jarbas/protocol';
import type { SkillService } from './skill-service';

/** The plugin the base is loaded as (`--plugin-dir`): its skills run as `/jarbas-skills:<name>`. Verified on claude 2.1.327. */
export const SKILL_COMMAND_PREFIX = '/jarbas-skills:';
export const SKILL_VERSION_CHANGED = 'a skill mudou desde que foi mostrada: confira a versão atual e peça de novo';
export const SKILL_RUN_UNSUPPORTED = 'Para rodar skills daqui, atualize o Claude Code e reabra o Jarbas.';
/** Mirrors the claude preset's command-line limits for a prompt (quotes, %, !, line breaks, NUL). */
const ARGS_UNSAFE = /["%!\r\n\0]/;

/**
 * The first prompt of a skill session, built HERE from a validated name: neither the model nor a routine ever writes the
 * slash. `args` is one clean line (the claude preset would refuse anything its command line cannot carry).
 */
export function skillPrompt(name: string, args?: string): string {
  if (!SKILL_NAME_RE.test(name)) throw new Error('nome de skill inválido');
  if (args === undefined) return `${SKILL_COMMAND_PREFIX}${name}`;
  const clean = stripControl(args).trim();
  if (clean === '' || clean.length > SKILL_ARGS_MAX || ARGS_UNSAFE.test(clean)) throw new Error('pedido inválido para a skill: uma linha, sem aspas, % ou !');
  return `${SKILL_COMMAND_PREFIX}${name} ${clean}`;
}

export interface SkillRunnerDeps {
  service: SkillService;
  manager: Pick<SessionManager, 'spawn' | 'get'>;
  /** The probe saw `--plugin-dir` on this claude (and claude is offered at all). */
  supported(): boolean;
}

/**
 * Starts the Claude session that runs one skill. One skill session per project at a time. Every refusal is a fixed PT-BR
 * sentence. The session is an ordinary one: its tools pass the same gate and the project's level as any other.
 */
export class SkillRunner {
  readonly #d: SkillRunnerDeps;
  /** project root → the session of the skill running there. */
  readonly #active = new Map<string, string>();

  constructor(d: SkillRunnerDeps) {
    this.#d = d;
  }

  /** Why a skill cannot run now, or undefined: off for sessions, altered outside the Jarbas, or no plugin support. */
  block(name: string): string | undefined {
    if (!this.#d.supported()) return SKILL_RUN_UNSUPPORTED;
    const rec = this.#d.service.record(name);
    if (!rec) return 'skill desconhecida';
    return this.blockOf(rec);
  }

  /** The same reasons for a record already in hand (the list asks it for every skill without verifying the disk again each time). */
  blockOf(rec: { state: string; available: boolean }): string | undefined {
    if (!this.#d.supported()) return SKILL_RUN_UNSUPPORTED;
    const problem = this.#d.service.baseProblem();
    if (problem !== undefined) return problem;
    if (rec.state !== 'ok') return 'a skill foi alterada fora do Jarbas: restaure a versão aprovada pela tela';
    if (!rec.available) return 'a skill está desligada para sessões';
    return undefined;
  }

  async run(q: { name: string; projectRoot: string; args?: string | undefined; title: string; actor: 'brain' | 'user'; /** the short hash of the version the user saw (card or list): refused when another is installed now */ expectVersion?: string | undefined }): Promise<SessionInfo> {
    const why = this.block(q.name);
    if (why !== undefined) throw new Error(why);
    if (q.expectVersion !== undefined && this.#d.service.record(q.name)?.versionSha !== q.expectVersion) throw new Error(SKILL_VERSION_CHANGED);
    const running = this.#active.get(q.projectRoot);
    if (running !== undefined) {
      const s = this.#d.manager.get(running);
      if (s && !TERMINAL_STATUSES.includes(s.status)) throw new Error('já há uma skill rodando neste projeto: espere terminar');
      this.#active.delete(q.projectRoot);
    }
    // built from the validated name, never from the model's text
    const prompt = skillPrompt(q.name, q.args);
    const info = await this.#d.manager.spawn({ kind: 'pty', preset: 'claude', projectRoot: q.projectRoot, title: q.title, initialPrompt: prompt }, { actor: q.actor });
    this.#active.set(q.projectRoot, info.id);
    return info;
  }
}

/** The brain's view of the skill base: list and read from the service, run through the runner (actor 'brain'). */
export function createBrainSkillPort(service: SkillService, runner: SkillRunner): BrainSkillPort {
  return {
    list: (): BrainSkillBrief[] =>
      service
        .verifyAll()
        .filter((r) => r.available && r.state === 'ok')
        .map((r) => ({ nome: r.name, descricao: r.description, origem: r.origin, versao: r.versionSha })),
    get: (nome): BrainSkillDetail | undefined => {
      const rec = service.record(nome);
      if (!rec) return undefined;
      const integra = rec.state === 'ok';
      const bloqueio = runner.block(nome);
      return {
        nome: rec.name,
        descricao: rec.description,
        origem: rec.origin,
        versao: rec.versionSha,
        skillMd: integra ? service.get(nome).skillMd : '',
        integra,
        ...(bloqueio !== undefined ? { bloqueio } : {}),
      };
    },
    run: (q) => runner.run({ name: q.nome, projectRoot: q.projectRoot, args: q.pedido, title: q.title, actor: 'brain', expectVersion: q.versao }),
  };
}
