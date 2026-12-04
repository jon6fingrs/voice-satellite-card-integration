// Wake word verification through Home Assistant 2026.12+ voice support.
// Run with: node --experimental-vm-modules --test tests/wake-word-verification.test.cjs
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');
const noop = () => {};
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

/** A module graph in its own context, with the given files replaced. */
async function loadModule(entry, stubs, globals) {
  const timers = new Map();
  let timerId = 0;
  let now = 0;
  const sent = [];
  class FakeSocket { send(buf) { sent.push(new Uint8Array(buf)); } }
  FakeSocket.OPEN = 1;
  const context = vm.createContext({
    __VERSION__: 'test', console, Int16Array, Float32Array, Uint8Array, Math, Date,
    WebSocket: FakeSocket,
    performance: { now: () => now },
    setTimeout(fn, delay) { timers.set(++timerId, { fn, delay }); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    ...globals,
  });
  const modules = new Map();
  function load(filename) {
    if (modules.has(filename)) return modules.get(filename);
    const stub = stubs[path.relative(root, filename)];
    const module = stub
      ? new vm.SyntheticModule(Object.keys(stub), function () {
        for (const [key, value] of Object.entries(stub)) this.setExport(key, value);
      }, { context, identifier: filename })
      : new vm.SourceTextModule(readFileSync(filename, 'utf8'), { context, identifier: filename });
    modules.set(filename, module);
    return module;
  }
  const module = load(path.join(root, entry));
  await module.link((specifier, parent) => load(path.resolve(path.dirname(parent.identifier), specifier)));
  await module.evaluate();
  /** Run the earliest-scheduled timer after advancing the clock to it. */
  const runNext = async () => {
    await flush();
    const next = [...timers.entries()][0];
    assert.ok(next, 'expected scheduled work');
    timers.delete(next[0]);
    now += next[1].delay;
    next[1].fn();
    await flush();
  };
  return { ns: module.namespace, timers, sent, runNext, socket: new FakeSocket(), advance: ms => { now += ms; } };
}

// ─── Pipeline: what the run asks for and sends ─────────────────────────

async function pipelineFixture({ initSaysYes }) {
  const m = await loadModule('src/pipeline/index.js', {
    'src/wake-word/native-handoff.js': { resumeNativeWake: async () => {} },
    'src/pipeline/kiosk-transport.js': { nativePipelinePreferred: () => false, subscribeKioskPipelineRun: noop },
    'src/audio/chime.js': { CHIME_WAKE: {}, getChimeDuration: () => 0 },
    'src/session/events.js': { onTTSComplete: noop },
    'src/shared/tool-name.js': { humanizeToolName: x => x },
  });
  const calls = { sends: 0, stopSends: 0, cancelChime: 0, restarts: 0 };
  let subscribed = null;
  const card = {
    config: { satellite_entity: 'assist_satellite.test' },
    hass: { states: { 'assist_satellite.test': { attributes: { muted: false } } } },
    logger: { log: noop, error: noop }, currentState: 'WAKE_WORD_DETECTED',
    toast: { show: noop, dismiss: noop },
    chat: { clear: noop }, ui: { hideBar: noop, hideBlurOverlay: noop, showStartButton: noop },
    mediaPlayer: { resumeAfterInterrupt: noop },
    tts: { storeStreamingUrl: noop },
    wakeWord: { cancelPendingChime: () => { calls.cancelChime++; return true; }, clearPendingWakeLatency: noop },
    setState(state) { this.currentState = state; },
    audio: {
      _mediaStream: {}, audioBuffer: ['stale'],
      stopSending: () => { calls.stopSends++; }, stopBuffering: noop,
      startMicrophone: async () => {},
      startSending: () => { calls.sends++; },
    },
    connection: {
      socket: null,
      addEventListener: noop, removeEventListener: noop,
      async subscribeMessage(callback, msg) {
        subscribed = msg;
        const init = { type: 'init', handler_id: 7 };
        if (initSaysYes !== undefined) init.wake_word_audio = initSaysYes;
        callback(init);
        callback({ type: 'run-start', data: {} });
        return async () => {};
      },
    },
  };
  card.connection.socket = m.socket;
  m.socket.readyState = 1;
  const pipeline = new m.ns.PipelineManager(card);
  card.pipeline = pipeline;
  card.onPipelineMessage = (msg) => { if (msg.type === 'run-start') pipeline.handleRunStart(msg.data); };
  const origRestart = pipeline.restart.bind(pipeline);
  pipeline.restart = (d) => { calls.restarts++; return origRestart(d); };
  return { ...m, card, pipeline, calls, subscribed: () => subscribed };
}

const preRoll = (ms) => {
  const a = new Int16Array(ms * 16);
  for (let i = 0; i < a.length; i++) a[i] = i % 1000;
  return a;
};
const wakeOpts = (audio) => ({
  start_stage: 'stt', wake_word_phrase: 'Okay Nabu', wake_word_slot: 1,
  wake_word_audio: audio, defer_audio_start: true,
});

test('without wake word audio the run is what it always was', async () => {
  const f = await pipelineFixture({});
  await f.pipeline.start({ start_stage: 'stt', wake_word_phrase: 'Okay Nabu', wake_word_slot: 1, defer_audio_start: true });
  assert.equal('wake_word_audio_ms' in f.subscribed(), false);
  assert.equal(f.sent.length, 0);
  assert.equal(f.calls.sends, 0, 'audio stays deferred until the chime');
  assert.equal(f.pipeline.wakeWordVerdictPending, false);
});

test('an integration that does not answer (older version) gets no wake word audio', async () => {
  const f = await pipelineFixture({});
  await f.pipeline.start(wakeOpts(preRoll(2000)));
  assert.equal(f.subscribed().wake_word_audio_ms, 2000);
  assert.equal(f.sent.length, 0);
  assert.equal(f.calls.sends, 0);
  assert.equal(f.pipeline.wakeWordVerdictPending, false);
});

test('Home Assistant without verification (init says no) gets no wake word audio', async () => {
  const f = await pipelineFixture({ initSaysYes: false });
  await f.pipeline.start(wakeOpts(preRoll(2000)));
  assert.equal(f.sent.length, 0);
  assert.equal(f.calls.sends, 0);
  assert.equal(f.pipeline.wakeWordVerdictPending, false);
});

test('with verification the run starts with the wake word audio, then the muted mic', async () => {
  const f = await pipelineFixture({ initSaysYes: true });
  const audio = preRoll(1520);
  await f.pipeline.start(wakeOpts(audio));
  assert.equal(f.subscribed().wake_word_audio_ms, 1520);
  // 200 ms frames, each prefixed with the handler id, together exactly the audio
  assert.ok(f.sent.length >= 8);
  const bytes = [];
  for (const frame of f.sent) {
    assert.equal(frame[0], 7);
    bytes.push(...frame.subarray(1));
  }
  assert.equal(bytes.length, audio.length * 2);
  const back = new Int16Array(new Uint8Array(bytes).buffer);
  assert.deepEqual([...back], [...audio]);
  assert.equal(f.calls.sends, 1, 'muted live audio follows so the verifier is not starved');
  assert.equal(f.card.audio.audioBuffer.length, 0, 'stale buffer dropped');
  assert.equal(f.pipeline.wakeWordVerdictPending, true);
});

test('a confirmed wake word ends the wait and changes nothing else', async () => {
  const f = await pipelineFixture({ initSaysYes: true });
  await f.pipeline.start(wakeOpts(preRoll(2000)));
  f.pipeline.handleWakeWordEnd({ wake_word_output: { wake_word_phrase: 'Okay Nabu', wake_word_audio_ms: 1840 } });
  assert.equal(f.pipeline.wakeWordVerdictPending, false);
  assert.equal(f.card.currentState, 'WAKE_WORD_DETECTED');
  assert.equal(f.calls.restarts, 0);
});

test('a rejected wake word goes quietly back to listening', async () => {
  const f = await pipelineFixture({ initSaysYes: true });
  await f.pipeline.start(wakeOpts(preRoll(2000)));
  f.pipeline.handleWakeWordRejected({ wake_word_output: { wake_word_phrase: 'Okay Nabu', reason: 'no wake word' } });
  assert.equal(f.pipeline.wakeWordVerdictPending, false);
  assert.equal(f.calls.cancelChime, 1, 'the held chime is cancelled');
  assert.equal(f.card.currentState, 'IDLE');
  assert.equal(f.calls.restarts, 1);
});

test('no-pause (seamless) wake: wake word audio, then what followed it, then the live buffer', async () => {
  const f = await pipelineFixture({ initSaysYes: true });
  const audio = preRoll(1200);
  const post = new Int16Array(800).fill(-5);
  f.card.audio.audioBuffer = ['live'];
  await f.pipeline.start({
    start_stage: 'stt', wake_word_phrase: 'Okay Nabu', wake_word_slot: 1,
    wake_word_audio: audio, post_wake_audio: post, preserve_audio_buffer: true,
  });
  const bytes = [];
  for (const frame of f.sent) bytes.push(...frame.subarray(1));
  const back = new Int16Array(new Uint8Array(bytes).buffer);
  assert.equal(back.length, audio.length + post.length);
  assert.deepEqual([...back.subarray(0, audio.length)], [...audio]);
  assert.ok([...back.subarray(audio.length)].every(v => v === -5));
  assert.equal(f.subscribed().wake_word_audio_ms, 1200, 'the boundary is the wake word audio only');
  assert.equal(f.card.audio.audioBuffer.length, 1, 'the live buffer is kept and sent next');
  assert.equal(f.calls.sends, 1);
});

test('no-pause wake without verification sends nothing extra', async () => {
  const f = await pipelineFixture({ initSaysYes: false });
  await f.pipeline.start({
    start_stage: 'stt', wake_word_phrase: 'Okay Nabu', wake_word_slot: 1,
    wake_word_audio: preRoll(1200), post_wake_audio: new Int16Array(800), preserve_audio_buffer: true,
  });
  assert.equal(f.sent.length, 0);
});

test('stopping the run forgets a pending verdict', async () => {
  const f = await pipelineFixture({ initSaysYes: true });
  await f.pipeline.start(wakeOpts(preRoll(2000)));
  await f.pipeline.stop();
  assert.equal(f.pipeline.wakeWordVerdictPending, false);
});

// ─── Wake word manager: the pre-roll and the held chime ────────────────

async function wakeFixture() {
  const m = await loadModule('src/wake-word/index.js', {
    'src/audio/chime.js': { CHIME_WAKE: {}, getChimeDuration: () => 0 },
    'src/wake-word/micro-models.js': { loadTFLite: noop, getMicroModelParams: noop, resetRuntime: noop },
    'src/wake-word/vww/manifest-cache.js': { getVwwModelParams: noop, loadVwwModelParams: noop },
    'src/wake-word/worker/proxy-backend.js': { WorkerProxyBackend: class {} },
    'src/shared/satellite-notification.js': { clearNotificationUI: noop },
    'src/shared/notification-comms.js': { sendAck: noop },
    'src/kiosk/index.js': { isKiosk: () => false },
    'src/wake-word/oww/sensitivity.js': { OWW_WAKE_SENSITIVITY_OFFSETS: {}, OWW_STOP_SENSITIVITY_OFFSETS: {} },
  });
  const session = { logger: { log: noop, error: noop }, pipeline: { wakeWordVerdictPending: false } };
  const wakeWord = new m.ns.WakeWordManager(session);
  return { ...m, session, wakeWord };
}
const frame = (start) => {
  const f = new Float32Array(1280);
  for (let i = 0; i < f.length; i++) f[i] = ((start + i) % 1000) / 1000;
  return f;
};

test('the pre-roll is the last 2 s of processed frames, oldest first', async () => {
  const f = await wakeFixture();
  for (let n = 0; n < 40; n++) f.wakeWord._rememberFrame(frame(n * 1280), 1000 + n * 80);
  const out = f.wakeWord._takePreRoll();
  assert.equal(out.length, 32000);
  const firstSample = 40 * 1280 - 32000;
  for (let i = 1; i < out.length; i++) {
    const expect = (((firstSample + i) % 1000) / 1000) * 0x7FFF;
    assert.ok(Math.abs(out[i] - expect) <= 1, `sample ${i}`);
  }
  assert.equal(f.wakeWord._takePreRoll(), null, 'taking it empties the ring');
});

test('a gap between frames starts the pre-roll over', async () => {
  const f = await wakeFixture();
  for (let n = 0; n < 20; n++) f.wakeWord._rememberFrame(frame(0), 1000 + n * 80);
  for (let n = 0; n < 14; n++) f.wakeWord._rememberFrame(frame(0), 60000 + n * 80);
  assert.equal(f.wakeWord._takePreRoll().length, 14 * 1280);
});

test('the audio after the triggering frame is kept for a no-pause command', async () => {
  const f = await wakeFixture();
  const w = f.wakeWord;
  w._frameQueue = [{ buf: new Float32Array(1280).fill(0.5), t: 1 }, { buf: new Float32Array(1280).fill(-0.5), t: 2 }];
  w._sampleBuf = new Float32Array(4000); w._sampleBuf.fill(0.25, 0, 300); w._sampleBufLen = 300;
  const out = w._collectPostWakeAudio();
  assert.equal(out.length, 2560 + 300);
  assert.equal(out[0], Math.trunc(0.5 * 0x7FFF));
  assert.equal(out[1280], -0x4000);
  assert.equal(out[2560], Math.trunc(0.25 * 0x7FFF));
  w._frameQueue = []; w._sampleBufLen = 0;
  assert.equal(w._collectPostWakeAudio(), null);
});

test('less than a second of audio is not offered for verification', async () => {
  const f = await wakeFixture();
  for (let n = 0; n < 12; n++) f.wakeWord._rememberFrame(frame(0), 1000 + n * 80);
  assert.equal(f.wakeWord._takePreRoll(), null);
});

test('without verification the chime waits only the dedupe window', async () => {
  const f = await wakeFixture();
  let chimed = 0;
  f.wakeWord._afterDedupeWindow('_pendingChimeHandle', () => { chimed++; });
  assert.equal([...f.timers.values()][0].delay, 250);
  await f.runNext();
  assert.equal(chimed, 1);
  assert.equal(f.timers.size, 0);
});

test('with verification the chime waits for the verdict', async () => {
  const f = await wakeFixture();
  f.session.pipeline.wakeWordVerdictPending = true;
  let chimed = 0;
  f.wakeWord._afterDedupeWindow('_pendingChimeHandle', () => { chimed++; });
  await f.runNext();                 // dedupe window
  await f.runNext(); await f.runNext();
  assert.equal(chimed, 0);
  assert.ok(f.wakeWord._pendingChimeHandle, 'still cancellable while waiting');
  f.session.pipeline.wakeWordVerdictPending = false;   // wake_word-end
  await f.runNext();
  assert.equal(chimed, 1);
});

test('a rejected wake cancels the held chime: no sound at all', async () => {
  const f = await wakeFixture();
  f.session.pipeline.wakeWordVerdictPending = true;
  let chimed = 0;
  f.wakeWord._afterDedupeWindow('_pendingChimeHandle', () => { chimed++; });
  await f.runNext(); await f.runNext();
  assert.equal(f.wakeWord.cancelPendingChime(), true);
  assert.equal(f.timers.size, 0);
  assert.equal(chimed, 0);
});

test('no verdict in time: the chime goes on after the hold limit', async () => {
  const f = await wakeFixture();
  f.session.pipeline.wakeWordVerdictPending = true;
  let chimed = 0;
  f.wakeWord._afterDedupeWindow('_pendingChimeHandle', () => { chimed++; });
  let ticks = 0;
  while (chimed === 0 && ticks < 100) { await f.runNext(); ticks++; }
  assert.equal(chimed, 1);
  assert.ok(ticks > 20 && ticks < 40, `about 1.5 s of 40 ms polls (${ticks})`);
});
