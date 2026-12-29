import { useSyncExternalStore } from 'react';

/** How long "Desfazer" stays available after the user deleted one of the Jarbas' own records. */
export const UNDO_MS = 30_000;

export interface PendingDelete {
  /** `kind:id`, e.g. `memoria:12`. */
  key: string;
  kind: string;
  label: string;
  expiresAt: number;
}
export interface FailedDelete {
  key: string;
  kind: string;
  message: string;
}
interface Entry extends PendingDelete {
  commit(): Promise<unknown>;
  onUndo: (() => void) | undefined;
  timer: ReturnType<typeof setTimeout>;
}
interface Snapshot {
  pending: readonly PendingDelete[];
  failed: readonly FailedDelete[];
}

/**
 * Deleting a memory, a routine or a task is ONE real click plus a 30 s "Desfazer": the record is hidden at once but the
 * daemon deletes it only when the window ends, so until then undoing is just not deleting (nothing to restore, nothing
 * lost if the app is closed in the meantime: the record stays). Lives at module level so closing the dialog does not
 * end the window. UX only: the daemon still validates the delete when it finally arrives.
 */
class UndoStore {
  readonly #entries = new Map<string, Entry>();
  #failed: FailedDelete[] = [];
  readonly #listeners = new Set<() => void>();
  #snap: Snapshot = { pending: [], failed: [] };

  subscribe = (l: () => void): (() => void) => {
    this.#listeners.add(l);
    return () => {
      this.#listeners.delete(l);
    };
  };
  getSnapshot = (): Snapshot => this.#snap;

  #emit(): void {
    this.#snap = {
      pending: [...this.#entries.values()].map(({ key, kind, label, expiresAt }) => ({ key, kind, label, expiresAt })),
      failed: this.#failed,
    };
    for (const l of [...this.#listeners]) l();
  }

  /**
   * Hides `key` and deletes it for real after `ttl`, unless `undo(key)` comes first. A second schedule of the same key is ignored.
   * `onUndo`: what "Desfazer" must put back when the caller changed something while the delete waits (a routine is switched off).
   */
  schedule(kind: string, id: string | number, label: string, commit: () => Promise<unknown>, ttl = UNDO_MS, onUndo?: () => void): void {
    const key = `${kind}:${id}`;
    if (this.#entries.has(key)) return;
    this.#failed = this.#failed.filter((f) => f.key !== key);
    const timer = setTimeout(() => {
      this.#entries.delete(key);
      commit().then(
        () => this.#emit(),
        (e: unknown) => {
          this.#failed = [...this.#failed, { key, kind, message: `Não consegui apagar: ${label}. ${e instanceof Error ? e.message : String(e)}` }];
          this.#emit();
        },
      );
      this.#emit();
    }, ttl);
    this.#entries.set(key, { key, kind, label, expiresAt: Date.now() + ttl, commit, onUndo, timer });
    this.#emit();
  }

  /** "Desfazer": cancels the delete; the record is simply shown again. */
  undo(key: string): void {
    const e = this.#entries.get(key);
    if (!e) return;
    clearTimeout(e.timer);
    this.#entries.delete(key);
    this.#emit();
    e.onUndo?.();
  }

  dismissFailure(key: string): void {
    this.#failed = this.#failed.filter((f) => f.key !== key);
    this.#emit();
  }

  /** Tests only: cancels every timer and forgets everything. */
  reset(): void {
    for (const e of this.#entries.values()) clearTimeout(e.timer);
    this.#entries.clear();
    this.#failed = [];
    this.#emit();
  }
}

export const undoDeletes = new UndoStore();

/** The deletes waiting out their 30 s (and the ones that failed), re-rendered as they change. */
export function useUndoDeletes(kind: string) {
  const snap = useSyncExternalStore(undoDeletes.subscribe, undoDeletes.getSnapshot);
  const pending = snap.pending.filter((p) => p.kind === kind);
  const hidden = new Set(pending.map((p) => p.key));
  return {
    pending,
    failed: snap.failed.filter((f) => f.kind === kind),
    /** Is record `id` waiting out its undo window (so it must not be listed)? */
    isHidden: (id: string | number) => hidden.has(`${kind}:${id}`),
  };
}
