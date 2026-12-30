// The fast recognition engine (TinyASR, dkaraush/tinyasr @ c2e03f26, Apache-2.0) in its own process: an Electron
// utilityProcess (parentPort) or, for tests and measurements, a forked Node child (process.send). Loads the pinned
// WebAssembly build and models once, then decodes one clip at a time. The same file is the helper thread of the
// multi-thread build. The wasm glue mirrors the project's web/index.html. No dependencies.
import fs from 'node:fs';
import zlib from 'node:zlib';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

const SPIN = 2000;
const STACK = 1 << 20;
const now = () => performance.now() / 1000;

if (!isMainThread && workerData?.tinyasrHelper) helper(workerData.tinyasrHelper);
else serve();

/** A helper thread: the same module on the shared memory, with its own stack and TLS. */
function helper(w) {
  const e = new WebAssembly.Instance(w.mod, { env: { memory: w.memory, now, parallel_for: () => { throw new Error('nested parallel step'); } } }).exports;
  e.__stack_pointer.value = w.top;
  e.__wasm_init_tls(w.tls);
  parentPort.postMessage('up');
  const ctl = w.ctl;
  let seen = 0;
  for (;;) {
    for (let k = 0; Atomics.load(ctl, 0) === seen; k++) if (k > SPIN) Atomics.wait(ctl, 0, seen);
    seen = Atomics.load(ctl, 0);
    const n = ctl[1], task = ctl[4], ctx = ctl[5];
    for (;;) { const i = Atomics.add(ctl, 2, 1); if (i >= n) break; e.tinyasr_web_task(task, ctx, i); }
    Atomics.add(ctl, 3, 1);
    Atomics.notify(ctl, 3);
  }
}

async function load({ wasm, model, vad, threads }) {
  const mod = new WebAssembly.Module(fs.readFileSync(wasm));
  const mt = WebAssembly.Module.imports(mod).some((i) => i.name === 'parallel_for');
  let memory, x, ctl, runTask;
  let helpers = 0;
  if (!mt) {
    x = new WebAssembly.Instance(mod, { env: { now } }).exports;
    memory = x.memory;
  } else {
    memory = new WebAssembly.Memory({ initial: 1024, maximum: 16384, shared: true });
    ctl = new Int32Array(new SharedArrayBuffer(64)); // step, n, next task, helpers done, task, ctx
    const parallel_for = (n, task, ctx) => {
      ctl[1] = n; ctl[4] = task; ctl[5] = ctx; Atomics.store(ctl, 2, 0); Atomics.store(ctl, 3, 0);
      Atomics.add(ctl, 0, 1); Atomics.notify(ctl, 0);
      for (;;) { const i = Atomics.add(ctl, 2, 1); if (i >= n) break; runTask(task, ctx, i); }
      for (let k = 0, done; (done = Atomics.load(ctl, 3)) < helpers; k++) if (k > SPIN) Atomics.wait(ctl, 3, done, 1);
    };
    x = new WebAssembly.Instance(mod, { env: { memory, now, parallel_for } }).exports;
    runTask = x.tinyasr_web_task;
    const up = [];
    for (let i = 1; i < threads; i++) {
      const top = x.tinyasr_alloc(STACK) + STACK;
      const tls = x.tinyasr_alloc(x.__tls_size.value);
      const w = new Worker(new URL(import.meta.url), { workerData: { tinyasrHelper: { mod, memory, ctl, top, tls } } });
      up.push(new Promise((resolve, reject) => { w.once('message', resolve); w.once('error', reject); }));
    }
    await Promise.all(up);
    helpers = up.length;
  }

  // memory views are re-created on every use: the buffer changes when the wasm memory grows
  const u8 = () => new Uint8Array(memory.buffer);
  const str = (p) => { if (!p) return ''; const m = u8(); let e = p; while (m[e]) e++; return new TextDecoder().decode(m.slice(p, e)); };
  const put = (b) => { const p = x.tinyasr_alloc(b.length); u8().set(b, p); return [p, b.length]; };
  const cstr = (s) => (s ? put(Buffer.from(`${s}\0`, 'utf8')) : [0, 0]);
  const free = ([p, n]) => { if (p) x.tinyasr_dealloc(p, n); };

  const a = put(zlib.gunzipSync(fs.readFileSync(model))), v = put(zlib.gunzipSync(fs.readFileSync(vad)));
  const err = x.tinyasr_alloc(256);
  u8()[err] = 0;
  const models = x.tinyasr_load(a[0], a[1], v[0], v[1], err, 256);
  const why = str(err);
  free(a); free(v); x.tinyasr_dealloc(err, 256);
  if (!models) throw new Error(why || 'tinyasr_load failed');
  if (helpers) x.tinyasr_set_parallel_for(models, x.tinyasr_web_parallel_for(), 0, helpers + 1);

  /** Full-context pass over one clip (the library's "file" API, beam 4), Portuguese, with context biasing. */
  return (pcm, context) => {
    const lang = cstr('pt'), e = x.tinyasr_alloc(512);
    u8()[e] = 0;
    const f = x.tinyasr_file_new(models, lang[0], 4, e, 512);
    const msg = str(e);
    free(lang); x.tinyasr_dealloc(e, 512);
    if (!f) throw new Error(msg || 'could not start recognition');
    const title = cstr(context?.title), desc = cstr(context?.description);
    if (title[0] || desc[0]) x.tinyasr_file_set_context(f, title[0], desc[0], 0, context.score);
    free(title); free(desc);
    const words = [];
    const drain = () => { for (let r; (r = x.tinyasr_file_next(f));) words.push(...JSON.parse(str(r))); };
    for (let off = 0; off < pcm.length; off += 80_000) {
      const chunk = pcm.subarray(off, off + 80_000);
      const p = x.tinyasr_alloc(chunk.length * 4);
      new Float32Array(memory.buffer, p, chunk.length).set(chunk);
      x.tinyasr_file_push(f, p, chunk.length);
      x.tinyasr_dealloc(p, chunk.length * 4);
      drain();
    }
    x.tinyasr_file_finish(f);
    drain();
    x.tinyasr_file_free(f);
    return words.map((w) => w.text).join(' ');
  };
}

function serve() {
  const port = process.parentPort;
  const send = port ? (m) => port.postMessage(m) : (m) => process.send(m);
  let decode;
  const handle = async (m) => {
    try {
      if (m.type === 'load') {
        const t0 = performance.now();
        decode = await load(m);
        send({ type: 'ready', loadMs: performance.now() - t0 });
      } else if (m.type === 'transcribe') {
        send({ type: 'result', id: m.id, text: decode(m.pcm, m.context) });
      }
    } catch (e) {
      // a trap leaves the instance unusable: say why and leave; the app starts a new process
      send({ type: 'error', id: m.id, message: String(e?.message ?? e) });
      setTimeout(() => process.exit(1), 50);
    }
  };
  if (port) port.on('message', (e) => void handle(e.data));
  else process.on('message', (m) => void handle(m));
}
