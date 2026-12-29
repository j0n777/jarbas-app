import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_LAYOUT, Layout } from '../shared/ipc';

export type Log = (msg: string, extra?: Record<string, unknown>) => void;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Canvas layout in a JSON file (normally `userData/layout.json`). Reads fall back to the default on any problem;
 * writes are validated and atomic (temp file + rename). Concurrent saves are coalesced: only the newest is written.
 */
export class LayoutStore {
  #next: Layout | undefined;
  #writing: Promise<void> | undefined;

  constructor(
    private readonly file: string,
    private readonly log: Log = () => {},
  ) {}

  async load(): Promise<Layout> {
    let text: string;
    try {
      text = await fs.readFile(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.log('layout: unreadable, using default', { code: (err as NodeJS.ErrnoException).code });
      return DEFAULT_LAYOUT;
    }
    try {
      const parsed = Layout.safeParse(JSON.parse(text));
      if (parsed.success) return parsed.data;
      this.log('layout: invalid, using default');
    } catch {
      this.log('layout: corrupt JSON, using default');
    }
    return DEFAULT_LAYOUT;
  }

  /** Resolves once a write that includes this layout (or a newer one) is on disk. */
  save(layout: Layout): Promise<void> {
    const parsed = Layout.safeParse(layout);
    if (!parsed.success) return Promise.reject(new Error('layout inválido'));
    this.#next = parsed.data;
    this.#writing ??= this.#drain().finally(() => {
      this.#writing = undefined;
    });
    return this.#writing;
  }

  async #drain(): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    while (this.#next) {
      const layout = this.#next;
      this.#next = undefined;
      await this.#write(layout);
    }
  }

  async #write(layout: Layout): Promise<void> {
    const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(layout), { mode: 0o600 });
    try {
      // Windows: rename over a file another process has open fails transiently (EPERM/EBUSY).
      for (let attempt = 0; ; attempt++) {
        try {
          await fs.rename(tmp, this.file);
          return;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (attempt >= 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err;
          await sleep(20 * (attempt + 1));
        }
      }
    } catch (err) {
      await fs.rm(tmp, { force: true });
      throw err;
    }
  }
}
