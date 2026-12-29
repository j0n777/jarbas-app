/*
 * Front 4: a unified line diff (Myers, O(ND)), no dependency. Used to show the user what an update or an improvement
 * changes in a skill before the click. Output is plain text: `--- instalada` / `+++ nova`, hunks with 3 lines of context.
 */

export interface DiffOptions {
  /** Above this many output lines the diff is replaced by a one-line summary. */
  maxLines?: number;
  context?: number;
  labelA?: string;
  labelB?: string;
}

type Op = { t: ' ' | '-' | '+'; line: string };

/** The lines of a text (a final newline does not add an empty line). */
const split = (s: string): string[] => {
  if (s === '') return [];
  const lines = s.replace(/\r\n/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
};

/** Hard bounds on the work: beyond them the diff is summarized instead of computed. */
const MAX_INPUT_LINES = 20_000;
const MAX_EDIT_DISTANCE = 1_500;

function myers(a: string[], b: string[]): Op[] | null {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, MAX_EDIT_DISTANCE);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) x = v[offset + k + 1]!;
      else x = v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    if (found >= 0) break;
  }
  if (found < 0) return null;
  const ops: Op[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const vv = trace[d]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && vv[offset + k - 1]! < vv[offset + k + 1]!) ? k + 1 : k - 1;
    const prevX = vv[offset + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ t: ' ', line: a[x - 1]! });
      x--;
      y--;
    }
    if (x === prevX) {
      ops.push({ t: '+', line: b[y - 1]! });
      y--;
    } else {
      ops.push({ t: '-', line: a[x - 1]! });
      x--;
    }
  }
  while (x > 0 && y > 0) {
    ops.push({ t: ' ', line: a[x - 1]! });
    x--;
    y--;
  }
  return ops.reverse();
}

/** Empty string when equal; otherwise a unified diff, or a one-line summary when it is too large to show. */
export function unifiedDiff(a: string, b: string, opts: DiffOptions = {}): string {
  const maxLines = opts.maxLines ?? 2000;
  const ctx = opts.context ?? 3;
  const la = split(a);
  const lb = split(b);
  if (la.length === lb.length && la.every((l, i) => l === lb[i])) return '';
  const tooMuch = (n: number) => `diferenças demais para mostrar (${n} linhas): leia a versão nova inteira`;
  if (la.length + lb.length > MAX_INPUT_LINES) return tooMuch(la.length + lb.length);
  const ops = myers(la, lb);
  if (ops === null) return tooMuch(la.length + lb.length);

  const out: string[] = [`--- ${opts.labelA ?? 'instalada'}`, `+++ ${opts.labelB ?? 'nova'}`];
  // hunks: runs of changes joined when closer than 2*ctx unchanged lines
  const changed: number[] = [];
  ops.forEach((o, i) => {
    if (o.t !== ' ') changed.push(i);
  });
  let i = 0;
  while (i < changed.length) {
    const start = Math.max(0, changed[i]! - ctx);
    let last = changed[i]!;
    let j = i + 1;
    while (j < changed.length && changed[j]! - last <= 2 * ctx + 1) {
      last = changed[j]!;
      j++;
    }
    const end = Math.min(ops.length - 1, last + ctx);
    let aStart = 1;
    let bStart = 1;
    for (let p = 0; p < start; p++) {
      if (ops[p]!.t !== '+') aStart++;
      if (ops[p]!.t !== '-') bStart++;
    }
    let aLen = 0;
    let bLen = 0;
    const body: string[] = [];
    for (let p = start; p <= end; p++) {
      const o = ops[p]!;
      if (o.t !== '+') aLen++;
      if (o.t !== '-') bLen++;
      body.push(`${o.t}${o.line}`);
    }
    out.push(`@@ -${aLen === 0 ? aStart - 1 : aStart},${aLen} +${bLen === 0 ? bStart - 1 : bStart},${bLen} @@`, ...body);
    i = j;
  }
  if (out.length > maxLines) return tooMuch(out.length);
  return out.join('\n');
}

export interface DiffFile {
  path: string;
  content: string;
}

/**
 * A diff of two file sets (a skill package against the installed one): one unified diff per file that differs
 * (`instalada/<path>` against `nova/<path>`), files only on one side as all-added or all-removed. '' when identical.
 */
export function diffFiles(a: readonly DiffFile[], b: readonly DiffFile[], opts: { maxLines?: number } = {}): string {
  const maxLines = opts.maxLines ?? 2000;
  const mapA = new Map(a.map((f) => [f.path, f.content]));
  const mapB = new Map(b.map((f) => [f.path, f.content]));
  const paths = [...new Set([...mapA.keys(), ...mapB.keys()])].sort();
  const parts: string[] = [];
  let lines = 0;
  for (const p of paths) {
    const d = unifiedDiff(mapA.get(p) ?? '', mapB.get(p) ?? '', { maxLines, labelA: mapA.has(p) ? `instalada/${p}` : '/dev/null', labelB: mapB.has(p) ? `nova/${p}` : '/dev/null' });
    if (d === '') continue;
    parts.push(d);
    lines += d.split('\n').length;
    if (lines > maxLines) return `diferenças demais para mostrar (${lines} linhas): leia a versão nova inteira`;
  }
  return parts.join('\n');
}
