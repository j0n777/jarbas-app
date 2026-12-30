import fs from 'node:fs';

const BUSY: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES']);
/** About 1 s in all: an antivirus or a backup holds a small file for less than that. */
const WAITS_MS = [20, 40, 80, 160, 300, 400];

/**
 * The last step of an atomic save (temp file, then rename over the real one). Windows refuses it while another program
 * has the file open, for a moment only: tried again, so a setting is not lost. Any other error, or a file held for
 * longer, rejects as before.
 */
export async function renameOver(tmp: string, file: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      return await fs.promises.rename(tmp, file);
    } catch (err) {
      const wait = WAITS_MS[i];
      if (wait === undefined || !BUSY.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}
