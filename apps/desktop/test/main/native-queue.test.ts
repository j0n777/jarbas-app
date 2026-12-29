import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createNativeQueue, nativeDialog, queuedBox } from '../../src/main/windows/native-queue';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = (f: string) => fs.readFileSync(path.join(here, '../../src/main', f), 'utf8');

describe('native message boxes: one at a time app-wide (Task 8 fix round 1 L6)', () => {
  it('a second box waits until the first is answered; a failing one never blocks the next', async () => {
    const q = createNativeQueue();
    const order: string[] = [];
    let answerA!: () => void;
    const a = q(() => {
      order.push('a open');
      return new Promise<string>((r) => (answerA = () => r('a')));
    });
    const b = q(async () => {
      order.push('b open');
      throw new Error('box failed');
    });
    const c = q(async () => {
      order.push('c open');
      return 'c';
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual(['a open']);
    answerA();
    await expect(a).resolves.toBe('a');
    await expect(b).rejects.toThrow('box failed');
    await expect(c).resolves.toBe('c');
    expect(order).toEqual(['a open', 'b open', 'c open']);
  });

  it('round 2: queuedBox checks the parent when the box really opens — a parent destroyed while queued gives a parentless box', async () => {
    const q = createNativeQueue();
    const shown: (string | undefined)[] = [];
    const parent = { name: 'dialogs', destroyed: false, isDestroyed() {
      return this.destroyed;
    } };
    let answerFirst!: () => void;
    const first = q(() => new Promise<void>((r) => (answerFirst = r)));
    const second = queuedBox(async (p: typeof parent | undefined, opts: string) => void shown.push(p ? `${p.name}:${opts}` : `none:${opts}`), parent, 'a', q);
    const third = queuedBox(async (p: typeof parent | undefined, opts: string) => void shown.push(p ? `${p.name}:${opts}` : `none:${opts}`), parent, 'b', q);
    await new Promise((r) => setTimeout(r, 0));
    parent.destroyed = true;
    answerFirst();
    await Promise.all([first, second, third]);
    expect(shown).toEqual(['none:a', 'none:b']);
    await queuedBox(async (p: typeof parent | undefined) => void shown.push(p ? 'parent' : 'none'), { ...parent, destroyed: false }, 'c', q);
    expect(shown.at(-1)).toBe('parent');
  });

  it('the app-wide chain serves the close question, the autonomy confirmation, the training box and main\'s info boxes; every one picks a live parent only when it opens', () => {
    expect(typeof nativeDialog).toBe('function');
    const factory = src('windows/electron-factory.ts');
    expect(factory).toContain('return nativeDialog(run);');
    expect(factory).not.toContain('let asking');
    const index = src('index.ts');
    // one place shows a message box in main: through the chain, the parent checked when it opens
    expect(index).toMatch(/function nativeBox\(parent: BrowserWindow \| undefined, opts: Electron\.MessageBoxOptions\): Promise<Electron\.MessageBoxReturnValue> \{\s*return queuedBox\(\(p, o\) => \(p \? dialog\.showMessageBox\(p, o\) : dialog\.showMessageBox\(o\)\), parent, opts\);\s*\}/);
    expect((index.match(/dialog\.showMessageBox\(/g) ?? []).length).toBe(2);
    const autonomy = index.slice(index.indexOf('confirmAutonomy: async (scope) =>'), index.indexOf('onPush: (m) =>'));
    expect(autonomy).toContain('await nativeBox(dialogParent(), opts)');
    const guard = index.slice(index.indexOf('function guardTrainingQuit('), index.indexOf('function onLoaded('));
    expect(guard).toContain('void nativeBox(dialogParent(), opts).then(');
    const box = index.slice(index.indexOf('function messageBox('), index.indexOf('function messageBox(') + 300);
    expect(box).toContain('return nativeBox(dialogParent(), opts);');
  });

  it('every native file picker in main goes through the same chain, so two native dialogs never stack', () => {
    const index = src('index.ts');
    const queued = 'await queuedBox((p, o) => (p ? dialog.showOpenDialog(p, o) : dialog.showOpenDialog(o)), parent, opts)';
    expect(index.split(queued).length - 1).toBe(3);
    expect((index.match(/dialog\.showOpenDialog\(/g) ?? []).length).toBe(6);
    expect(index).not.toContain('await dialog.showOpenDialog(');
  });
});
