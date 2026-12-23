// Speech-to-text for voice input: owns the sherpa-onnx offline Whisper recognizer
// and the Silero VAD, and turns a stream of mic samples from the renderer into
// recognized phrases pushed back as `stt-text`.
//
// Why the split: the renderer captures the audio (only it has getUserMedia and the
// cursor state that decides *when* to listen) and decides what to do with the
// text; main does the recognition (sherpa-onnx on the CPU, or the whisper.cpp GPU
// sidecar in stt-gpu.js on macOS), because the native addon and the ~1 GB of
// weights belong nowhere near the renderer sandbox. All pure decisions — paths,
// model registry, which transcripts are worth typing — live in stt-lib.js.
//
// Nothing loads until the user actually hovers a terminal with voice input on:
// requiring this module only registers IPC handlers.

const os = require('os');
const path = require('path');
const { app } = require('electron');
const bridge = require('./remote-bridge');
const { sendToRenderer } = require('./window');
const { createLimiter } = require('./concurrency');
const {
  pickModelId, findModel, modelsRoot, modelFiles, vadPath, modelReady, modelStates,
  normalizeTranscript, shouldEmit, statSize, pickLanguage, whisperLanguage, pinnedRetryLanguage, LANGUAGES,
  SAMPLE_RATE, VAD_BUFFER_SECONDS, recognizerThreads,
  TAIL_PADDING_SECONDS, withTailPadding, LEAD_PADDING_SECONDS, withSilence,
  MAX_CLIP_SECONDS, wavToSamples, concatSamples, joinClipPhrases,
  ENGINE_GPU, ENGINE_CPU, gpuEngineReady, gpuEngineFiles, pickEngine, serverLanguage, vadConfigFor, decodePrompt,
  hasRepetitionLoop, collapseRepetitions,
} = require('./stt-lib');
const { createGpuEngine } = require('./stt-gpu');

const TAIL_PADDING = Math.round(SAMPLE_RATE * TAIL_PADDING_SECONDS);
const LEAD_PADDING = Math.round(SAMPLE_RATE * LEAD_PADDING_SECONDS);
const IDLE_RELEASE_MS = 5 * 60 * 1000;
const CLIP_IDLE_RELEASE_MS = 60 * 1000;

let sherpa = null;      // the native module, loaded on first use
let loadError = null;   // why it couldn't load (reported as unavailable, not thrown)
let recognizer = null;  // LRU-of-1: loading Whisper weights is the expensive step
let recognizerModel = null; // the model id the loaded recognizer holds
let recognizerConfig = null; // its full config — setConfig() must be handed it whole
let loading = null;     // in-flight load, so warm + first arm share one
let engine = null;      // ENGINE_GPU or ENGINE_CPU: which one the loaded recognizer is
let gpu = null;         // the whisper.cpp sidecar when the GPU engine is in use
let startingGpu = null; // a sidecar still starting, so a release can stop it too
let releases = 0;       // bumped by stopStt: a load that began before it must not land
let engineRequests = 0; // bumped by every warm/start/clip: a queued release yields to it
let clipsInProgress = 0; // clips from the phone being transcribed, across their phrases
let vad = null;
let vadEngine = null;   // the engine `vad` was tuned for (see vadConfigFor)
let clipVad = null;
let clipVadEngine = null;
let idleTimer = null;
let captureContext = { text: '' }; // what this capture has said so far, the next phrase's prompt
let target = null;      // the session id the current capture is dictating into
let targetLanguage = null; // the spoken-language setting that capture was started with
let audioErrorReported = false; // report a broken audio path once, not per chunk

function clearIdleTimer() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function scheduleIdleRelease(ms = IDLE_RELEASE_MS) {
  clearIdleTimer();
  if (target || !recognizer) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (!target) releaseWhenIdle();
  }, ms);
  if (idleTimer.unref) idleTimer.unref();
}

// The addon is not reentrant, so decodes run strictly one at a time. A limiter
// rather than a hand-rolled promise chain: each task settles on its own promise, so
// one failed decode can't poison the queue for the rest of the session.
const decodeQueue = createLimiter(1);
const activeDecodes = new Set();

// Electron's paths never change after ready, so resolve the model tree once.
let modelRoot = null;
function root() {
  if (!modelRoot) {
    modelRoot = modelsRoot(
      { isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath: app.getAppPath() },
      path.join,
    );
  }
  return modelRoot;
}

function load() {
  if (sherpa || loadError) return sherpa;
  try { sherpa = require('sherpa-onnx-node'); }
  catch (err) {
    loadError = err && err.message ? err.message : String(err);
    console.error('[voice] sherpa-onnx failed to load:', loadError);
  }
  return sherpa;
}

// Deduped: `stt-warm` (on enable) and `stt-start` (on the first hover) both ask for
// the recognizer, and without sharing the in-flight promise they would each load
// ~1 GB of weights concurrently — double the memory and slower than either alone,
// which showed up as an indicator stuck on "Starting…".
// Keyed by model only: the spoken language is swapped per decode with setConfig(),
// which costs nothing (measured: 0 ms, the weights untouched) — so changing language
// never reloads, and the Turkish + English mode can re-decode a phrase pinned.
function ensureRecognizer(modelId) {
  if (recognizer && recognizerModel === modelId) return Promise.resolve(recognizer);
  if (loading && loading.key === modelId) return loading.promise;
  const promise = loadRecognizer(modelId).finally(() => {
    if (loading && loading.promise === promise) loading = null;
  });
  loading = { key: modelId, promise };
  return promise;
}

// The GPU engine when it's installed and starts; the CPU engine otherwise — a sidecar
// that won't start must cost the user their dictation speed, not their dictation.
async function loadRecognizer(modelId) {
  const releasesAtStart = releases;
  const dir = root();
  if (gpuEngineReady(dir, modelId, statSize, path.join, process.platform)) {
    const candidate = createGpuEngine(gpuEngineFiles(dir, modelId, path.join));
    startingGpu = candidate;
    try {
      await candidate.start();
      assertNotReleased(releasesAtStart);
      if (gpu && gpu !== candidate) gpu.stop();
      gpu = candidate;
      engine = ENGINE_GPU;
      recognizer = candidate;
      recognizerModel = modelId;
      recognizerConfig = null;
      return recognizer;
    } catch (err) {
      candidate.stop();
      assertNotReleased(releasesAtStart);
      // On a Mac with the GPU engine installed the CPU model usually isn't (the fetch
      // skips it), and "the voice model is missing" would send the user after the
      // wrong problem — so the GPU engine's own error is what they see.
      if (!modelReady(dir, modelId, statSize, path.join)) throw err;
      console.warn('[voice] GPU engine failed, falling back to the CPU one:', err && err.message);
    } finally {
      if (startingGpu === candidate) startingGpu = null;
    }
  }
  return loadCpuRecognizer(modelId);
}

function assertNotReleased(releasesAtStart) {
  if (releases !== releasesAtStart) throw new Error('voice input was switched off while its model was loading');
}

async function loadCpuRecognizer(modelId) {
  const releasesAtStart = releases;
  const lib = load();
  if (!lib) throw new Error(`speech recognition is unavailable on this platform: ${loadError}`);
  const dir = root();
  const files = modelFiles(dir, modelId, path.join);
  if (!modelReady(dir, modelId, statSize, path.join)) {
    throw new Error('the voice model is missing — run "npm run fetch:stt" to download it');
  }
  const config = {
    modelConfig: {
      whisper: {
        encoder: files.encoder,
        decoder: files.decoder,
        language: 'en', // replaced per decode, see setWhisperLanguage
        // Never 'translate' — the user must get back what they actually said.
        task: 'transcribe',
      },
      tokens: files.tokens,
      numThreads: recognizerThreads(os.cpus().length),
      provider: 'cpu',
      debug: false,
    },
    decodingMethod: 'greedy_search',
  };
  const created = await lib.OfflineRecognizer.createAsync(config);
  assertNotReleased(releasesAtStart);
  if (gpu) gpu.stop();
  gpu = null;
  recognizer = created;
  recognizerModel = modelId;
  recognizerConfig = config;
  engine = ENGINE_CPU;
  return recognizer;
}

// Point the recognizer at a Whisper language code ('' = detect) before a decode.
// Only ever called inside decodeQueue, so it can't change under a running decode.
function setWhisperLanguage(language) {
  const whisper = recognizerConfig.modelConfig.whisper;
  if (whisper.language === language) return;
  const next = { ...recognizerConfig, modelConfig: { ...recognizerConfig.modelConfig, whisper: { ...whisper, language } } };
  recognizer.setConfig(next);
  recognizerConfig = next;
}

async function decodeOnce(samples, language, prompt) {
  if (engine === ENGINE_GPU) {
    return gpu.decode(withSilence(samples, LEAD_PADDING, TAIL_PADDING), serverLanguage(language), prompt);
  }
  setWhisperLanguage(language);
  const stream = recognizer.createStream();
  // Padded: a segment whose audio stops on the final phoneme loses that syllable
  // ("kaydet" -> "kay"). See TAIL_PADDING_SECONDS.
  stream.acceptWaveform({ samples: withTailPadding(samples, TAIL_PADDING), sampleRate: SAMPLE_RATE });
  // sherpa's async worker holds raw native pointers. Keep both JS owners alive
  // until it returns, including if the capture is cancelled or released.
  const decoding = { recognizer, stream };
  activeDecodes.add(decoding);
  try {
    const result = await decoding.recognizer.decodeAsync(stream);
    return { text: (result && result.text) || '', lang: (result && result.lang) || '' };
  } finally {
    activeDecodes.delete(decoding);
  }
}

// One phrase in the capture's language setting. An English-only model is always
// pinned to `en` — letting one of those guess produces garbage. In the Turkish +
// English mode a phrase detected as anything else is decoded again pinned.
// `context` is what the capture already said: the GPU engine reads it (plus the
// vocabulary) as its prompt; the CPU engine has no prompt input. Resolves the decode
// plus the `prompt` it used, for shouldEmit's echo check.
async function decodeSegment(samples, languageId, context = '') {
  const prompt = engine === ENGINE_GPU ? decodePrompt(context) : '';
  const result = await decodeInLanguage(samples, languageId, prompt);
  if (!prompt || !hasRepetitionLoop(result.text)) return { ...result, prompt };
  // A prompt can tip unclear audio into a loop; the same phrase without one usually
  // reads clean. Whatever loop is left is cut to a single occurrence.
  const plain = await decodeInLanguage(samples, languageId, '');
  return { ...plain, text: collapseRepetitions(plain.text), prompt: '' };
}

async function decodeInLanguage(samples, languageId, prompt) {
  const multilingual = !!(findModel(recognizerModel) || {}).multilingual;
  if (!multilingual) return decodeOnce(samples, 'en', prompt);
  const first = await decodeOnce(samples, whisperLanguage(languageId), prompt);
  const retry = pinnedRetryLanguage(languageId, first.lang, first.probabilities);
  return retry ? decodeOnce(samples, retry, prompt) : first;
}

function createVad() {
  const lib = load();
  if (!lib) throw new Error('speech recognition is unavailable on this platform');
  const model = vadPath(root(), path.join);
  if (!statSize(model)) throw new Error('the voice activity model is missing — run "npm run fetch:stt"');
  return new lib.Vad({
    sileroVad: { model, ...vadConfigFor(engine) },
    sampleRate: SAMPLE_RATE,
    numThreads: 1,
    provider: 'cpu',
    debug: false,
  }, VAD_BUFFER_SECONDS);
}

function ensureVad() {
  if (!vad || vadEngine !== engine) {
    vad = createVad();
    vadEngine = engine;
  }
  return vad;
}

// Copy every finished segment out of `v` (see drain() for why `front(false)`).
function popSegments(v, into) {
  while (!v.isEmpty()) {
    const seg = v.front(false);
    v.pop();
    if (seg && seg.samples && seg.samples.length) into.push(seg.samples);
  }
}

function ensureClipVad() {
  if (!clipVad || clipVadEngine !== engine) {
    clipVad = createVad();
    clipVadEngine = engine;
  }
  clipVad.reset();
  return clipVad;
}

// A whole recorded clip cut into phrases, with a dedicated reusable VAD so a clip
// from the phone can't disturb a live desktop capture's segmenter mid-phrase.
function clipSegments(samples) {
  const v = ensureClipVad();
  const segments = [];
  const window = vadConfigFor(engine).windowSize;
  for (let at = 0; at < samples.length; at += window) {
    v.acceptWaveform(samples.subarray(at, at + window));
    popSegments(v, segments);
  }
  v.flush();
  popSegments(v, segments);
  return segments;
}

// Decode every speech segment the VAD has finished and push its text. The pop loop
// is synchronous (`vad.pop()` invalidates the front, so each segment is copied out
// before any await) and the decoding is queued behind whatever is already running.
function drain() {
  if (!vad || !recognizer) return;
  const segments = [];
  while (!vad.isEmpty()) {
    // `false` = don't hand back an *external* buffer. sherpa-onnx defaults to
    // wrapping its own memory in an external ArrayBuffer, which plain Node accepts
    // but **Electron rejects** with "External buffers are not allowed" (V8 sandbox /
    // pointer compression). Popping a segment then throws, so every phrase is lost
    // while everything up to that point looks healthy. Don't drop this argument.
    const seg = vad.front(false);
    vad.pop();
    if (seg && seg.samples && seg.samples.length) segments.push(seg.samples);
  }
  if (!segments.length) return;
  const forSession = target;
  const language = targetLanguage;
  const context = captureContext;
  decodeQueue(async () => {
    // Decoding a phrase takes ~1s, which reads as "nothing happened" unless the
    // indicator says otherwise — so the renderer is told when we're working.
    sendToRenderer('stt-busy', { sessionId: forSession, busy: true });
    try {
      for (const samples of segments) {
        // A stop mid-decode means the user has moved on; drop the rest.
        if (target !== forSession) return;
        const result = await decodeSegment(samples, language, context.text);
        // Filter here rather than in the renderer so a silence hallucination never
        // crosses the IPC boundary at all; the renderer only decides spacing.
        const text = normalizeTranscript(result && result.text);
        if (shouldEmit(text, result.prompt)) {
          context.text = `${context.text} ${text}`.trim();
          sendToRenderer('stt-text', { sessionId: forSession, text });
        }
      }
    } catch (err) {
      console.error('[voice] decode failed:', err && err.message);
      sendToRenderer('stt-error', { message: err && err.message ? err.message : String(err) });
    } finally {
      sendToRenderer('stt-busy', { sessionId: forSession, busy: false });
    }
  });
}

// --- IPC ---------------------------------------------------------------------
// Desktop-only: voice input is driven by this machine's keyboard focus (or a held
// New session button) and microphone, so these channels are not exposed to a
// paired phone — except `stt-transcribe-clip`, which takes audio the phone recorded
// itself and arms nothing here.

bridge.handle('stt-status', async () => {
  const dir = root();
  const models = modelStates(dir, statSize, path.join, process.platform);
  const vadReady = !!statSize(vadPath(dir, path.join));
  const lib = load();
  const modelId = pickModelId(recognizerModel);
  return {
    available: !!lib && vadReady && models.some((m) => m.ready),
    models,
    // Which engine decodes (or will): the loaded one, else the best installed.
    engine: engine || pickEngine({
      gpuReady: gpuEngineReady(dir, modelId, statSize, path.join, process.platform),
      cpuReady: modelReady(dir, modelId, statSize, path.join),
    }),
    languages: LANGUAGES.map(({ id, labelKey }) => ({ id, labelKey })),
    error: lib ? null : loadError,
  };
});

// Load the weights without arming anything. Called when the user switches voice
// input on, so the ~2.7s model load happens then rather than inside the first
// hover, where it would swallow the opening words of the first phrase.
bridge.handle('stt-warm', async (_e, { modelId } = {}) => {
  engineRequests += 1;
  try {
    clearIdleTimer();
    await ensureRecognizer(pickModelId(modelId));
    ensureVad();
    scheduleIdleRelease(IDLE_RELEASE_MS);
    return { ok: true };
  } catch (err) {
    console.error('[voice] warm failed:', err && err.message);
    return { error: err && err.message ? err.message : String(err) };
  }
});

// Arm a capture for one session. Cheap once warmed — it only points the recognizer
// at a session and resets the VAD.
let rowSilence = null;
let rowPreview = null;

function newRowPreview() {
  return { chunks: [], length: 0, sincePreview: 0, decoding: false };
}

// Whisper revises its guess as a phrase grows. Only final VAD segments are sent
// as stt-text. A segment boundary invalidates any unfinished preview.
function previewSpeech(samples) {
  const preview = rowPreview;
  if (!preview || !target) return;
  if (!vad.isEmpty()) {
    rowPreview = newRowPreview();
    return;
  }
  preview.chunks.push(samples);
  preview.length += samples.length;
  const speaking = vad.isDetected();
  const limit = (speaking ? vadConfigFor(engine).maxSpeechDuration : 0.5) * SAMPLE_RATE;
  while (preview.length > limit && preview.chunks.length > 1) {
    preview.length -= preview.chunks.shift().length;
  }
  preview.sincePreview += samples.length;
  if (!speaking || preview.decoding || preview.sincePreview < SAMPLE_RATE || preview.length < SAMPLE_RATE) return;
  const sessionId = target;
  const language = targetLanguage;
  const context = captureContext;
  const audio = concatSamples(preview.chunks);
  preview.sincePreview = 0;
  preview.decoding = true;
  decodeQueue(async () => {
    if (preview !== rowPreview || target !== sessionId) return;
    const result = await decodeSegment(audio, language, context.text);
    const text = normalizeTranscript(result.text);
    if (preview === rowPreview && target === sessionId && shouldEmit(text, result.prompt)) {
      sendToRenderer('stt-row-preview', { sessionId, text });
    }
  }).catch(err => console.warn('[voice] preview failed:', err.message))
    .finally(() => { preview.decoding = false; });
}

bridge.handle('stt-start', async (_e, { sessionId, modelId, language } = {}) => {
  engineRequests += 1;
  try {
    clearIdleTimer();
    const id = pickModelId(modelId);
    const lang = pickLanguage(language);
    await ensureRecognizer(id);
    const isRow = typeof sessionId === 'string' && sessionId.startsWith('row-draft:');
    ensureVad();
    rowPreview = isRow ? newRowPreview() : null;
    rowSilence = null;
    vad.reset();
    audioErrorReported = false;
    captureContext = { text: '' };
    target = sessionId || null;
    targetLanguage = lang;
    return { ok: true, modelId: id, language: lang };
  } catch (err) {
    console.error('[voice] start failed:', err && err.message);
    return { error: err && err.message ? err.message : String(err) };
  }
});

bridge.on('stt-audio', (_e, samples) => {
  if (!vad || !target || !samples || !samples.length) return;
  try {
    vad.acceptWaveform(samples);
    if (rowPreview) {
      previewSpeech(samples);
      if (vad.isDetected() || !vad.isEmpty()) rowSilence = 0;
      else if (rowSilence !== null) rowSilence += samples.length;
      if (rowSilence >= SAMPLE_RATE) {
        sendToRenderer('stt-row-silence', target);
        rowSilence = null;
      }
    }
    drain();
  } catch (err) {
    console.error('[voice] accepting audio failed:', err && err.message);
    // Surface it once. Audio arrives ~16x a second, so reporting every failure
    // would spam a dialog per chunk — but reporting none is how a totally broken
    // pipeline ends up looking like "the indicator is on and nothing happens".
    if (!audioErrorReported) {
      audioErrorReported = true;
      sendToRenderer('stt-error', { message: err && err.message ? err.message : String(err) });
    }
  }
});

// A clip a paired phone recorded while you spoke a task, transcribed by this
// machine's Whisper (the phone's own recognizer is only its live preview). `clips`
// are base64 WAV files in recording order; `language` is one of LANGUAGES' ids, the
// phone's TR+EN / TR / EN chip. Resolves { text } — possibly '' for silence — or
// { error } when this machine can't transcribe (no model installed), which the phone
// answers by falling back to its own transcript.
bridge.handle('stt-transcribe-clip', async (_e, { clips, language } = {}) => {
  const wasLoaded = !!recognizer;
  engineRequests += 1;
  clipsInProgress += 1;
  clearIdleTimer();
  try {
    if (!Array.isArray(clips) || !clips.length) return { text: '' };
    const samples = concatSamples(clips.map((b64) => wavToSamples(Buffer.from(String(b64), 'base64'))));
    if (samples.length > MAX_CLIP_SECONDS * SAMPLE_RATE) {
      return { error: `recordings over ${MAX_CLIP_SECONDS / 60} minutes aren't transcribed` };
    }
    await ensureRecognizer(pickModelId(recognizerModel));
    const lang = pickLanguage(language);
    const segments = clipSegments(samples);
    const texts = await decodeQueue(async () => {
      const out = [];
      let said = '';
      for (const seg of segments) {
        const result = await decodeSegment(seg, lang, said);
        out.push({ text: result && result.text, prompt: result && result.prompt });
        said = `${said} ${normalizeTranscript(result && result.text)}`.trim();
      }
      return out;
    });
    return { text: joinClipPhrases(texts) };
  } catch (err) {
    console.error('[voice] clip transcription failed:', err && err.message);
    return { error: err && err.message ? err.message : String(err) };
  } finally {
    clipsInProgress -= 1;
    if (!target) scheduleIdleRelease(wasLoaded ? IDLE_RELEASE_MS : CLIP_IDLE_RELEASE_MS);
  }
});

// Flushing on stop transcribes the phrase in progress instead of discarding it —
// the user stopped hovering mid-sentence, but they still said the words. Resolves
// once that last phrase has been decoded and its `stt-text` sent.
function stopCapture() {
  rowPreview = null;
  const stopping = target;
  if (!vad) {
    target = null;
    scheduleIdleRelease(IDLE_RELEASE_MS);
    return Promise.resolve();
  }
  try { vad.flush(); drain(); } catch (err) { console.error('[voice] flush failed:', err && err.message); }
  // Queued behind the flushed phrase's decode, so it still sees the session it was
  // captured for; the limiter runs tasks FIFO. Only clears the target it stopped:
  // a capture armed meanwhile (dictation handing over to the New session hold)
  // must not be cut off by the previous one's late stop.
  return decodeQueue(() => {
    if (target === stopping) {
      target = null;
      scheduleIdleRelease(IDLE_RELEASE_MS);
    }
  });
}

// Stops the capture and waits for its last decode, so the renderer knows every
// phrase of the clip has arrived (e.g. before the New session hold creates the session).
bridge.handle('stt-finish', async () => {
  await stopCapture();
  return { ok: true };
});

// Free the weights (hundreds of MB of RAM) at once, whatever is running: on quit, and
// through releaseWhenIdle.
function stopStt() {
  releases += 1;
  clearIdleTimer();
  rowPreview = null;
  target = null;
  vad = null;
  vadEngine = null;
  clipVad = null;
  clipVadEngine = null;
  if (startingGpu) startingGpu.stop();
  startingGpu = null;
  if (gpu) gpu.stop();
  gpu = null;
  engine = null;
  recognizer = null;
  recognizerModel = null;
  recognizerConfig = null;
  loading = null;
}

// The same once the phrases already queued are decoded, so their words aren't lost.
// Skipped when the engine was asked for again meanwhile, or is busy with a clip, which
// schedules its own idle release when it ends.
function releaseWhenIdle() {
  const requestsAtRelease = engineRequests;
  decodeQueue(() => {
    if (engineRequests === requestsAtRelease && clipsInProgress === 0) stopStt();
  });
}
bridge.on('stt-release', releaseWhenIdle);

module.exports = { stopStt };
