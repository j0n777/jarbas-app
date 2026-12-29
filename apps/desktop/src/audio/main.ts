import { SAMPLE_RATE } from '@jarbas/voice';
import type { MainToAudio } from '../shared/audio-ipc';
import type { WorkletOut } from './capture-core';
import { captureConstraints } from './capture-constraints';
import { captureErrorCode } from './capture-errors';
import type { ModelRunner } from './model-runner';
import workletUrl from './capture-worklet.ts?worker&url';
import { noiseFloor } from './inject';
import { initOrt, makeTensor, modelRunner } from './ort';
import { AudioPipeline } from './pipeline';
import { Player } from './player';
import { SileroVad } from './vad-model';
import { WakeWordPipeline } from './wake';

/** The echo tail after the player goes idle, during which the clap detector keeps its playback gate (spec §2). */
const ECHO_TAIL_MS = 300;

const api = window.jarbasAudio;
let ctx: AudioContext | undefined;
let node: AudioWorkletNode | undefined;
let stream: MediaStream | undefined;
let floorSrc: AudioBufferSourceNode | undefined;
/** Bumped on every (re)start: a getUserMedia that resolves after a newer restart is discarded. */
let generation = 0;
let tailTimer: ReturnType<typeof setTimeout> | undefined;

const player = new Player((idle) => {
  api.send({ type: 'playback', idle });
  clearTimeout(tailTimer);
  if (!idle) pipeline.playback(true);
  else tailTimer = setTimeout(() => pipeline.playback(false), ECHO_TAIL_MS);
});
const pipeline = new AudioPipeline({
  send: (m) => api.send(m),
  toWorklet: (m) => node?.port.postMessage(m),
  outputDb: () => player.levelDb(),
});

api.on((m) => {
  switch (m.type) {
    case 'config':
      applyConfig(m);
      return;
    case 'models':
      loadModels(m);
      return;
    case 'play':
      player.play(m.pcm, m.sampleRate, m.robot);
      return;
    case 'stop_playback':
      player.stop();
      return;
    case 'chime':
      player.chime();
      return;
    case 'inject':
      inject(m.samples);
      return;
    case 'record':
      // no capture graph (muted, still starting, failed): no frame would ever come
      if (!node) api.send({ type: 'record_failed', id: m.id, reason: pipeline.config?.muted ? 'muted' : 'not_ready' });
      else pipeline.record(m.ms, m.id);
      return;
    case 'drop_preroll':
      pipeline.dropPreroll();
      return;
    case 'meter':
      pipeline.meter(m.on);
      return;
  }
});

/** The live ONNX sessions (released when main sends the models again, e.g. after a resend). */
let runners: ModelRunner[] = [];
let modelsChain: Promise<void> = Promise.resolve();

function loadModels(m: Extract<MainToAudio, { type: 'models' }>): void {
  // one load at a time; the previous sessions are released only once no frame is using them
  modelsChain = modelsChain.then(() => replaceModels(m));
}

async function replaceModels(m: Extract<MainToAudio, { type: 'models' }>): Promise<void> {
  pipeline.setModels(undefined, undefined);
  await pipeline.idle();
  const old = runners;
  runners = [];
  await Promise.all(old.map((r) => r.release?.().catch(() => {})));
  try {
    initOrt(m.ortWasm);
    const load = async (bytes: Uint8Array) => {
      const r = await modelRunner(bytes);
      runners.push(r);
      return r;
    };
    const vad = new SileroVad(await load(m.vad), makeTensor);
    // no jarbas.onnx (Task 12 not done, or its hash did not match in main): the wake-word stage stays off
    const wake =
      m.mel && m.embedding && m.wake
        ? new WakeWordPipeline({ mel: await load(m.mel), embedding: await load(m.embedding), classifier: await load(m.wake), tensor: makeTensor })
        : undefined;
    pipeline.setModels(vad, wake);
    api.send({ type: 'ready', wake: wake !== undefined });
  } catch {
    api.send({ type: 'error', code: 'model_failed' });
  }
}

function applyConfig(c: Extract<MainToAudio, { type: 'config' }>): void {
  player.setSink(c.outputDeviceId);
  // the graph restarts only when the device, the source, mute or the epoch changed (main bumps the epoch to retry)
  if (pipeline.configure(c)) void restartCapture();
}

function stopCapture(): void {
  generation++;
  for (const t of stream?.getTracks() ?? []) t.stop();
  stream = undefined;
  try {
    floorSrc?.stop();
  } catch {
    // not started
  }
  floorSrc = undefined;
  if (node) node.port.onmessage = null;
  node?.disconnect();
  node = undefined;
  void ctx?.close().catch(() => {});
  ctx = undefined;
  pipeline.resetStreams();
}

async function restartCapture(): Promise<void> {
  stopCapture();
  const c = pipeline.config;
  if (!c || c.muted) return; // mute cuts the whole graph (spec §2): no worklet, no analysis
  const gen = generation;
  const stale = () => gen !== generation;
  try {
    const context = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
    ctx = context;
    await context.audioWorklet.addModule(workletUrl);
    if (stale()) return;
    await context.resume().catch(() => {});
    const n = new AudioWorkletNode(context, 'jarbas-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
    node = n;
    // the worklet must be pulled by the graph: route it to the destination through a muted gain
    const sink = context.createGain();
    sink.gain.value = 0;
    n.connect(sink).connect(context.destination);
    n.port.onmessage = (e: MessageEvent<WorkletOut>) => pipeline.onWorklet(e.data);
    pipeline.syncWorklet(); // the new node gets the current flags (capture, claps, sensitivity)
    if (c.source === 'inject') {
      // TEST ONLY: no microphone; a looping −60 dBFS floor under the injected audio (a real mic is never silent)
      const floor = context.createBuffer(1, SAMPLE_RATE, SAMPLE_RATE);
      floor.getChannelData(0).set(noiseFloor(SAMPLE_RATE));
      const src = context.createBufferSource();
      src.buffer = floor;
      src.loop = true;
      src.connect(n);
      src.start();
      floorSrc = src;
      return;
    }
    const s = await navigator.mediaDevices.getUserMedia({
      audio: captureConstraints(c.inputDeviceId),
      video: false,
    });
    if (stale()) {
      for (const t of s.getTracks()) t.stop();
      return;
    }
    stream = s;
    for (const t of s.getAudioTracks()) t.addEventListener('ended', () => api.send({ type: 'error', code: 'device_lost' }));
    context.createMediaStreamSource(s).connect(n);
    void sendDevices();
    watchDevices();
  } catch (e) {
    if (stale()) return;
    api.send({ type: 'error', code: captureErrorCode(e) });
    stopCapture();
  }
}

let watching = false;
/**
 * 3B.2: a microphone plugged or removed while capturing refreshes the list (labels are only known once a capture was
 * granted, hence after getUserMedia). Only while a stream is live: main reads `devices` as "the device works again".
 */
function watchDevices(): void {
  if (watching) return;
  watching = true;
  navigator.mediaDevices.addEventListener('devicechange', () => {
    if (stream) void sendDevices();
  });
}

async function sendDevices(): Promise<void> {
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    // main reads `devices` as "the capture works": after the await the stream must still be live (a devicechange that
    // raced the track's `ended` must not undo the device_lost just reported)
    if (!stream?.active || !stream.getAudioTracks().some((t) => t.readyState === 'live')) return;
    const list = (kind: MediaDeviceKind) =>
      all
        .filter((d) => d.kind === kind && d.deviceId.length > 0 && d.deviceId.length <= 256)
        .slice(0, 32)
        .map((d) => ({ id: d.deviceId, label: (d.label || 'Dispositivo').slice(0, 200) }));
    api.send({ type: 'devices', inputs: list('audioinput'), outputs: list('audiooutput') });
  } catch {
    // the device list is a convenience: the capture itself already works
  }
}

/** TEST ONLY: plays 16 kHz samples into the capture graph (only when main chose source 'inject'). */
function inject(samples: Float32Array): void {
  if (!ctx || !node || pipeline.config?.source !== 'inject' || samples.length === 0) return;
  const buf = ctx.createBuffer(1, samples.length, SAMPLE_RATE);
  buf.getChannelData(0).set(samples);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(node);
  src.start();
}

// main answers with `models` and `config`
api.send({ type: 'hello' });
