import { TASK_STATUSES, type TaskStatus } from '@jarbas/protocol';

export type Command =
  | { kind: 'help' }
  | { kind: 'quit' }
  | { kind: 'noop' }
  | { kind: 'ls' }
  | { kind: 'projects' }
  | { kind: 'pending' }
  | { kind: 'jnew' }
  | { kind: 'jstop' }
  | { kind: 'requests' }
  | { kind: 'j'; text: string }
  | { kind: 'confirm' | 'reject'; id: string }
  | { kind: 'proposals' }
  | { kind: 'mapprove' | 'mreject'; id: number }
  | { kind: 'add-project'; root: string; name: string }
  | { kind: 'rules'; root: string }
  | { kind: 'allow-cmd'; root: string; command: string }
  | { kind: 'new'; preset: string; root: string; title: string; prompt?: string }
  | { kind: 'say'; id: string; text: string }
  | { kind: 'attach'; id: string }
  | { kind: 'stop'; id: string }
  | { kind: 'approve' | 'deny'; id: string; requestId: string }
  | { kind: 'log'; id: string; n: number }
  | { kind: 'voice-status' }
  | { kind: 'autonomy' }
  | { kind: 'tasks'; all: boolean }
  | { kind: 'task-show'; id: number }
  | { kind: 'task-new'; title: string; root?: string }
  | { kind: 'task-status'; id: number; status: TaskStatus }
  | { kind: 'error'; message: string };

export const HELP = `Commands:
  ls                                   list sessions
  pending                              list open permission requests
  projects                             list registered projects
  add-project <root> [name]            register a project
  rules <root>                         show a project's allow rules
  allow-cmd <root> "<command>"         auto-allow a command (exact, or as a prefix followed by a space)
  new <preset> <root> ["title"] ["initial prompt"]
                                       start a session (presets: shell, codex, hermes, gemini, antigravity, opencode, claude)
  say <id> <text...>                   send a line of text to a session
  attach <id>                          attach to the terminal (Ctrl+] detaches)
  stop <id>                            stop a session
  approve|deny <id> <requestId>        answer a manager-level permission request
  log <id> [n=50]                      show the last n output events
  j <texto...>                         conversar com o Jarbas (texto cru da linha)
  jnew                                 nova conversa com o Jarbas (a anterior é resumida e fechada)
  jstop                                parar o Jarbas (a conversa é mantida)
  requests                             listar pedidos de confirmação do Jarbas
  confirm|reject <id>                  aprovar ou recusar um pedido do Jarbas (prefixo do id basta)
  propostas                            listar as propostas de memória do Jarbas
  aprovar|recusar <N>                  aprovar ou recusar a proposta de memória #N (ou: j confirmo N)
  tasks [all]                          listar as tarefas (all: também as arquivadas)
  task <T>                             mostrar uma tarefa (ex.: task T7)
  task new "<título>" [root]           criar uma tarefa (root: projeto registrado)
  task status <T> <status>             a_fazer, em_andamento, em_espera, concluida ou cancelada
  voice status                         estado da voz do desktop e dos motores (versões, hashes; só leitura)
  nivel                                nível de autonomia global e de cada projeto (só leitura)
  help | quit
Ids may be abbreviated to a unique prefix. For Claude terminal asks, answer inside 'attach'.`;

/** Split on whitespace; double quotes group words. Returns undefined for an unterminated quote. */
function tokenize(line: string): string[] | undefined {
  const out: string[] = [];
  let cur = '';
  let inQuote = false;
  let has = false;
  for (const ch of line) {
    if (ch === '"') {
      inQuote = !inQuote;
      has = true;
    } else if (!inQuote && /\s/.test(ch)) {
      if (has) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (inQuote) return undefined;
  if (has) out.push(cur);
  return out;
}

const err = (message: string): Command => ({ kind: 'error', message });
const taskId = (s: string | undefined): number | undefined => {
  const n = Number(/^[Tt]?(\d{1,9})$/.exec(s ?? '')?.[1]);
  return n >= 1 ? n : undefined;
};

function parseTask(a: string[]): Command {
  const [sub, x, y] = a;
  if (sub === 'new') {
    if (a.length < 2 || a.length > 3 || !a.every((v) => v.trim().length > 0)) return err('uso: task new "<título>" [root]');
    return { kind: 'task-new', title: x as string, ...(y !== undefined ? { root: y } : {}) };
  }
  if (sub === 'status') {
    const id = taskId(x);
    const status = TASK_STATUSES.find((s) => s === y);
    return a.length === 3 && id !== undefined && status !== undefined ? { kind: 'task-status', id, status } : err(`uso: task status <T> <${TASK_STATUSES.join('|')}>`);
  }
  const id = taskId(sub);
  return a.length === 1 && id !== undefined ? { kind: 'task-show', id } : err('uso: task <T> | task new "<título>" [root] | task status <T> <status>');
}

const baseName = (p: string) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;

export function parseCommand(line: string): Command {
  // `say` payload is the raw remainder of the line: matched before tokenizing so odd quotes are sent as typed.
  const sayMatch = /^\s*say(?:\s+(\S+)(?:\s([\s\S]*))?)?$/.exec(line);
  if (sayMatch) {
    const [, id, text] = sayMatch;
    if (!id || !text || text.trim() === '') return err('usage: say <id> <text...>');
    return { kind: 'say', id, text };
  }
  // `j` payload is also the raw remainder (one separating space dropped); `jnew`/`jstop` never match.
  const jMatch = /^\s*j(?:\s([\s\S]*))?$/.exec(line);
  if (jMatch) {
    const text = jMatch[1];
    if (!text || text.trim() === '') return err('uso: j <texto...>');
    return { kind: 'j', text };
  }
  const t = tokenize(line);
  if (!t) return err('unterminated quote');
  const [cmd, ...a] = t;
  if (cmd === undefined) return { kind: 'noop' };
  const usage = (u: string) => err(`usage: ${u}`);
  /** Number of args must be within [min,max] and none may be empty. */
  const arity = (min: number, max: number) => a.length >= min && a.length <= max && a.every((x) => x.length > 0);
  switch (cmd) {
    case 'help':
    case 'quit':
    case 'ls':
    case 'projects':
    case 'pending':
      return a.length === 0 ? { kind: cmd } : usage(cmd);
    case 'jnew':
    case 'jstop':
    case 'requests':
      return a.length === 0 ? { kind: cmd } : err(`uso: ${cmd} (sem argumentos)`);
    case 'add-project':
      if (!arity(1, 2)) return usage('add-project <root> [name]');
      return { kind: 'add-project', root: a[0] as string, name: a[1] ?? baseName(a[0] as string) };
    case 'rules':
      if (!arity(1, 1)) return usage('rules <root>');
      return { kind: 'rules', root: a[0] as string };
    case 'allow-cmd':
      if (!arity(2, 2)) return usage('allow-cmd <root> "<command>"  (exactly one quoted command)');
      return { kind: 'allow-cmd', root: a[0] as string, command: a[1] as string };
    case 'new': {
      if (!arity(2, 4)) return usage('new <preset> <root> ["title"] ["initial prompt"]  (quoted values must not be empty)');
      const c: Command = { kind: 'new', preset: a[0] as string, root: a[1] as string, title: a[2] ?? (a[0] as string) };
      if (a[3] !== undefined) c.prompt = a[3];
      return c;
    }
    case 'attach':
    case 'stop':
      if (!arity(1, 1)) return usage(`${cmd} <id>`);
      return { kind: cmd, id: a[0] as string };
    case 'approve':
    case 'deny':
      if (!arity(2, 2)) return usage(`${cmd} <id> <requestId>`);
      return { kind: cmd, id: a[0] as string, requestId: a[1] as string };
    case 'confirm':
    case 'reject':
      if (!arity(1, 1)) return err(`uso: ${cmd} <id>  (mínimo 4 caracteres do id)`);
      return { kind: cmd, id: a[0] as string };
    case 'log': {
      if (!arity(1, 2)) return usage('log <id> [n=50]');
      if (a[1] === undefined) return { kind: 'log', id: a[0] as string, n: 50 };
      if (!/^\d+$/.test(a[1]) || Number(a[1]) < 1) return err('n must be a positive integer');
      return { kind: 'log', id: a[0] as string, n: Number(a[1]) };
    }
    case 'propostas':
      return a.length === 0 ? { kind: 'proposals' } : err('uso: propostas (sem argumentos)');
    case 'aprovar':
    case 'recusar': {
      const n = a.length === 1 ? /^#?(\d{1,9})$/.exec(a[0] as string) : null;
      if (!n || Number(n[1]) < 1) return err(`uso: ${cmd} <N>  (número da proposta, ex.: ${cmd} 7)`);
      return { kind: cmd === 'aprovar' ? 'mapprove' : 'mreject', id: Number(n[1]) };
    }
    case 'tasks':
      return a.length === 0 ? { kind: 'tasks', all: false } : a.length === 1 && a[0] === 'all' ? { kind: 'tasks', all: true } : err('uso: tasks [all]');
    case 'task':
      return parseTask(a);
    case 'nivel':
      // read only on purpose: autonomy never changes by text or voice
      return a.length === 0 ? { kind: 'autonomy' } : err('o nível de autonomia só muda no app (Menu → Autonomia); aqui: nivel (sem argumentos)');
    case 'voice':
      return a.length === 1 && a[0] === 'status' ? { kind: 'voice-status' } : err('uso: voice status');
    default:
      return err(`unknown command: ${cmd} (try 'help')`);
  }
}
