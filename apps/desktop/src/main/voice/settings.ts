import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_VOICE_SETTINGS, VoiceSettings } from '@jarbas/protocol';
import { z } from 'zod';
import type { Log } from '../layout-store';
import { renameOver } from '../rename-over';

/** The verified user wake model (Plan 3B.1 §3): `<dataDir>/voice/wake/jarbas-user.onnx` with exactly this SHA-256. */
export const WakeModelPin = z
  .object({
    kind: z.literal('user'),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    trainedAt: z.number().int().nonnegative(),
    clips: z.number().int().min(0).max(99),
  })
  .strict();
export type WakeModelPin = z.infer<typeof WakeModelPin>;

export const VoicePrefs = z
  .object({
    enabled: z.boolean(),
    muted: z.boolean(),
    settings: VoiceSettings,
    /** Plan 3B.1: the voice assistant was finished (absent = first run: it opens by itself). */
    setupDone: z.literal(true).optional(),
    /** Plan 3B.1: the active user wake model (absent = the repository's jarbas.onnx). */
    wakeModel: WakeModelPin.optional(),
    /** Plan 3B.1: a verified user model put aside by "Voltar ao modelo padrão" (can be reactivated). */
    savedUserModel: WakeModelPin.optional(),
  })
  .strict();
export type VoicePrefs = z.infer<typeof VoicePrefs>;

/** The voice starts off: the user turns it on in the "Voz" dialog (and downloads the engines there). */
export const DEFAULT_VOICE_PREFS: VoicePrefs = Object.freeze({ enabled: false, muted: false, settings: DEFAULT_VOICE_SETTINGS }) as VoicePrefs;

/** `<userData>/voice-settings.json` (Electron's profile, next to layout.json). Invalid or unreadable → defaults. */
export class VoicePrefsStore {
  readonly #file: string;
  readonly #log: Log;
  #saving: Promise<void> = Promise.resolve();

  constructor(file: string, log: Log) {
    this.#file = file;
    this.#log = log;
  }

  async load(): Promise<VoicePrefs> {
    let raw: string | undefined;
    try {
      raw = await fs.promises.readFile(this.#file, 'utf8');
    } catch {
      // first run
    }
    if (raw !== undefined) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = undefined;
      }
      const r = VoicePrefs.safeParse(parsed);
      if (r.success) return r.data;
      this.#log('voice: settings file invalid; using the defaults');
    }
    return { ...DEFAULT_VOICE_PREFS, settings: { ...DEFAULT_VOICE_SETTINGS } };
  }

  /**
   * Validated first (an invalid shape throws and writes nothing); atomic (a unique tmp + rename); serialized, so two
   * quick changes land in order and never share a tmp file.
   */
  save(p: VoicePrefs): Promise<void> {
    const parsed = VoicePrefs.safeParse(p);
    if (!parsed.success) return Promise.reject(new Error('preferências de voz inválidas'));
    const data = parsed.data;
    const run = this.#saving.then(async () => {
      await fs.promises.mkdir(path.dirname(this.#file), { recursive: true });
      const tmp = `${this.#file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        await fs.promises.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`);
        await renameOver(tmp, this.#file);
      } catch (e) {
        await fs.promises.rm(tmp, { force: true }).catch(() => {});
        throw e;
      }
    });
    this.#saving = run.catch(() => {});
    return run;
  }

  /** Plan 3S-1: resolves once every save queued so far has finished (a restore must not race a write). */
  idle(): Promise<void> {
    return this.#saving;
  }
}
