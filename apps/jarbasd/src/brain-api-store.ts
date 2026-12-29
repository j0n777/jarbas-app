import fs from 'node:fs';
import path from 'node:path';
import type { ChatMessage, ConversationStore } from '@jarbas/brain';

type Logger = (msg: string, extra?: Record<string, unknown>) => void;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/i;
const TMP = /^[0-9a-f-]{36}\.json\.\d+\.tmp$/i;
const VERSION = 1;
/** Largest conversation file; beyond it the oldest whole turns are dropped. */
export const API_STORE_MAX_BYTES = 4 * 1024 * 1024;

const errCode = (err: unknown) => (err as NodeJS.ErrnoException).code ?? 'error';

/**
 * The API brain's conversation on disk: `<dir>/<uuid>.json` = `{ v, savedAt, messages }` (private text of the conversation
 * and of tool results; never a key, never the system prompt). Only the CURRENT conversation is kept: saving one deletes the
 * others, and `sweep()` deletes all (the daemon calls it whenever the brain's session is dropped).
 *
 * The directory is under `<dataDir>/brain/`, which is user-only (0700, or the inherited ACL on Windows); files are 0600
 * and written through a temporary file + rename.
 */
export class FileConversationStore implements ConversationStore {
  constructor(
    private readonly dir: string,
    private readonly log: Logger,
    private readonly maxBytes: number = API_STORE_MAX_BYTES,
  ) {}

  private file(id: string): string {
    return path.join(this.dir, `${id.toLowerCase()}.json`);
  }

  async load(id: string): Promise<ChatMessage[] | undefined> {
    if (typeof id !== 'string' || !UUID.test(id)) return undefined;
    let raw: string;
    try {
      raw = fs.readFileSync(this.file(id), 'utf8');
    } catch (err) {
      if (errCode(err) !== 'ENOENT') this.log('brain(api): could not read the conversation', { code: errCode(err) });
      return undefined;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== 'object' || parsed === null) return undefined;
      const rec = parsed as { v?: unknown; messages?: unknown };
      if (rec.v !== VERSION || !Array.isArray(rec.messages)) return undefined;
      return rec.messages as ChatMessage[];
    } catch {
      this.log('brain(api): the conversation file is unreadable; ignored');
      return undefined;
    }
  }

  async save(id: string, messages: ChatMessage[]): Promise<void> {
    if (typeof id !== 'string' || !UUID.test(id)) throw new Error('invalid conversation id');
    const kept = this.fit(messages);
    if (kept === undefined) {
      this.log('brain(api): the last turn alone passes the size cap; the conversation was not saved', { messages: messages.length });
      return;
    }
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const target = this.file(id);
    const tmp = `${target}.${process.pid}.tmp`;
    try {
      fs.rmSync(tmp, { force: true });
      fs.writeFileSync(tmp, JSON.stringify({ v: VERSION, savedAt: Date.now(), messages: kept }), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, target);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
    this.sweep(id);
  }

  /** Deletes every conversation file except `keepId` (none kept when omitted), and leftover temporary files. */
  sweep(keepId?: string): void {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return; // no directory: nothing to sweep
    }
    const keep = keepId !== undefined && UUID.test(keepId) ? keepId.toLowerCase() : undefined;
    for (const name of names) {
      const m = FILE.exec(name);
      if (m ? m[1]!.toLowerCase() === keep : !TMP.test(name)) continue; // the kept file; or something that is not ours
      try {
        fs.rmSync(path.join(this.dir, name), { force: true });
      } catch (err) {
        this.log('brain(api): could not remove a conversation file', { code: errCode(err) });
      }
    }
  }

  /** The messages that fit the cap: oldest whole turns (cut only before a user message) dropped; undefined when even the last turn does not fit. */
  private fit(messages: ChatMessage[]): ChatMessage[] | undefined {
    let kept = messages;
    for (;;) {
      if (Buffer.byteLength(JSON.stringify(kept), 'utf8') <= this.maxBytes) return kept;
      const next = kept.findIndex((m, i) => i > 0 && m.role === 'user');
      if (next === -1) return undefined;
      kept = kept.slice(next);
    }
  }
}
