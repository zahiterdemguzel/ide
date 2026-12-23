# Voice input

Force Click a session pane or list row on macOS or right-click one on Windows.
A list row opens a transcript beside the row and keeps the current session on screen.
Sidebar drafts have unique recognition targets. Local Whisper previews the current phrase during
speech and replaces each provisional guess with the decoded final segment. After VAD ends speech and observes a
further second of silence, or when the user clicks away, the renderer flushes the
last phrase and submits the draft through the background prompt channel. Escape
and Backspace discard the draft, including during the final decode. Pane gestures
select the terminal and type speech into its prompt for review and Enter.

## The parts

1. **Pure lib** — `src/main/stt-lib.js`: the model registry, path resolution
   (packaged vs dev), the readiness check (`statSize`/`modelReady`), the runtime
   tuning (`VAD_CONFIG`, `SAMPLE_RATE`, `recognizerThreads()`), and the transcript
   filter. Electron-free, because `scripts/fetch-stt-model.mjs` (an ES module)
   imports the *same* registry and the *same* `statSize` the main process uses — the
   downloader and the engine must never disagree about a filename or about what
   "installed" means. Tested in `test/stt-lib.test.js`.
2. **Engine + IPC** — `src/main/stt.js`, a thin shell over two decoders (see
   [Two engines](#two-engines-gpu-on-macos-cpu-elsewhere)): the whisper.cpp GPU sidecar
   (`src/main/stt-gpu.js`) on macOS, and
   [`sherpa-onnx-node`](https://www.npmjs.com/package/sherpa-onnx-node) (npm dep with
   prebuilt binaries per platform; no compiler, `npmRebuild` stays false) on the CPU
   everywhere else. Holds an LRU-of-1 recognizer plus a Silero `Vad` (always sherpa's). Channels: `stt-status`,
   `stt-warm`, `stt-start`, `stt-audio`, `stt-finish` (the awaited stop that ends every
   capture), `stt-release`; pushes `stt-text`,
   `stt-busy` and `stt-error`. Decodes run one at a time (the addon is not reentrant)
   through `createLimiter(1)` from `concurrency.js`, so a failed decode settles on its
   own promise instead of poisoning the queue for the rest of the session.
   `stt-release` and the idle timer go through `releaseWhenIdle`: behind the queued
   decodes, and skipped if the engine was asked for again meanwhile or a phone clip is
   being transcribed. `stopStt` (quit) is immediate. A load still in flight when the
   engine is released is discarded when it lands (`releases` counter), including a GPU
   sidecar still starting.
3. **Capture** — `src/renderer/audio/pcm-worklet.js`, an `AudioWorkletProcessor`
   that batches mono Float32 frames to 1024 samples (~64 ms) before posting them.
   It's a **real file, not a blob URL**, because the renderer's CSP is
   `script-src 'self'` and a blob-backed worklet is blocked.
4. **Interaction** — `src/renderer/voice.js`: focus tracking, the guards, the
   indicator, and writing text into the session's PTY via the existing `sendInput`.
   Owns its own settings row, storage and IPC (same shape as `custom-models.js`);
   `settings.js` only calls `initVoice()` and `refreshVoiceSection()`.

## How arming is decided

`sessions.js` resolves the hit to a row or a terminal. Only a pane gesture selects its terminal. A
saved active row resumes in the background on submission. An archived row requires the usual
restore action. On Windows the capture-phase context menu handler takes precedence
over xterm's right-click clipboard action on live session panes. On macOS the
Node-API addon in `src/native/force-click.mm` observes AppKit stage-two pressure
events from the focused window and reports coordinates for renderer hit testing.
`npm start` and `npm run build:mac` compile it for arm64 and x64 with the macOS
command-line tools.

`syncToFocus()` reconciles the requested capture with the focused terminal. The
Voice input setting still supports automatic dictation on focus, with a 120 ms
settle for transient focus changes. A gesture starts immediately, and stopping
with the gesture or Escape pauses automatic dictation until focus leaves that
terminal. Window blur disarms capture and clears any pending gesture.

All terminal panes use `createTermContainer(id)` to set `data-session-id`.
xterm's focused textarea is a descendant of this container. The same ID is used
to route each phrase back to the session that was recording. The renderer awaits
the current capture's final phrase before starting the next capture or a New
session hold.

The indicator is shown while arming and listening. When automatic dictation is
off, stopping a session gesture releases the microphone. The recognizer stays
warm until the idle timer expires.

## The indicator (three states)

The pill is painted **before** arming starts, not when recognition is ready: a cold
first arm pays mic acquisition plus a model load, and each phrase costs ~1 s to
decode — silence through either reads as "the feature is broken".

| state | means | look |
|---|---|---|
| `starting` | arming: acquiring the mic / loading weights | dim dot, breathing |
| `listening` | mic live, waiting for speech | red dot, pulsing |
| `transcribing` | a finished phrase is being decoded | steady accent dot |

`transcribing` is driven by **`stt-busy`** (`{sessionId, busy}`), pushed from main
around each decode batch. The listening terminal also gets an inset ring
(`.term-container.voice-listening`, `layout.css`). `disarm()` clears the pill even
when arming never completed — a leftover "starting" pill would claim the mic is live
when it isn't.

## Two engines: GPU on macOS, CPU elsewhere

**Why it changed (measured Nov 2026, M3 Max, fast TTS at 290 wpm, Turkish/English/mixed).**
The sherpa-onnx int8 decode **cut long, fast phrases off mid-sentence** ("…scroll position
and then add a" — "unit test for the restore logic" lost), turned a whole Turkish sentence
into "Düzelt", and invented one ("Bu dizinin betimlemesi için teşekkür ederim") — that was
the "can't keep up when I talk fast" complaint. whisper.cpp with the *same* model
(large-v3-turbo, ggml q8_0) transcribed every clip in full. Neither the Claude Code nor the
Codex CLI has a local engine to borrow: Claude's `/voice` streams to
`wss://api.anthropic.com/api/ws/speech_to_text/voice_stream`, Codex's voice host is WebRTC
to OpenAI's realtime service — both cloud.

- **GPU engine** (`ENGINE_GPU`, macOS only): `vendor/stt/bin/whisper-server` (whisper.cpp
  `GPU_ENGINE.tag`, Metal) + `vendor/stt/ggml/ggml-large-v3-turbo-q8_0.bin` (874 MB).
  `stt-gpu.js` spawns it on `127.0.0.1` at a port picked free per instance, polls `GET /`
  until it serves, and POSTs each phrase as a 16-bit WAV to `/inference` with
  `response_format=verbose_json` (for `language_probabilities`), `temperature=0`, the
  phrase's language and a prompt. A dead sidecar is relaunched by the next decode, and a decode that takes over 30 s is aborted
  and the sidecar killed (decodes are serialized, so a stall would block every later phrase); if the
  sidecar won't start and no ONNX model is installed, its own error is shown rather than "model missing";
  `stopStt` (switch-off, idle release, quit) kills it. First launch on a machine compiles
  the embedded Metal shaders (~15 s); later launches ~1 s (macOS caches them), so the
  ready wait is 90 s. ~0.5 s per pinned phrase on an idle machine, ~1 s with detection.
- **CPU engine** (`ENGINE_CPU`): sherpa-onnx as before — Windows/Linux, or macOS when the
  build/download failed or the sidecar won't start (`loadRecognizer` falls back with a
  warning rather than failing dictation).
- `pickEngine`/`gpuEngineReady` (stt-lib, tested) decide; `stt-status` reports `engine`.
  The model id stays `turbo` either way, so the renderer and stored settings are untouched;
  `modelStates(..., platform)` counts a model ready when either engine has it.

**What the GPU engine does differently** (all in stt-lib, tested):

- **Context prompt** — `decodePrompt(previousText)`: `VOCABULARY_PROMPT` (one sentence in the
  user's own mix: "Şu pull request'i incele, merge conflict varsa çöz…") plus the last 200
  chars this capture already emitted (`captureContext`, reset per `stt-start`; the clip path
  keeps its own). Measured: "pullukı … merke konflikt" → "pull request'i … merge conflict".
  A bare *word list* prompt made Whisper echo it and loop — don't go back to one.
- **Echo and loop guards** — `shouldEmit(text, prompt)` drops a result that is nothing but
  prompt words (≥2 words; a lone "push" is kept). `hasRepetitionLoop` → the phrase is
  re-decoded **without** the prompt, and `collapseRepetitions` cuts what's left.
- **Lead padding** — `LEAD_PADDING_SECONDS` (0.2 s) before every phrase: a VAD phrase starts
  on its first syllable, and with a prompt whisper.cpp then skipped ahead (a 12 s phrase came
  back as only its last sentence). 0.5 s truncated a different phrase.
- **Timestamps stay on** — `no_timestamps` also lost the start of long phrases. The
  mid-word segment splits timestamps cause ("gün|celle") are undone by `joinSegmentTexts`:
  a segment continuing a word has no leading space, so segment texts are glued with nothing.
- **Fence by probability** — `pinnedRetryLanguage(id, detected, probabilities)` retries in
  whichever fenced language scored higher (a fast mixed phrase detected as `ru` had tr 0.19 vs
  en 0.12), falling back to `fallback` without scores (the CPU engine).
- **Longer phrases** — `vadConfigFor(ENGINE_GPU)` = `GPU_VAD_CONFIG`: `minSilenceDuration` 0.5,
  `maxSpeechDuration` 20. Whisper reads a phrase with its neighbours far better than a
  fragment (the fast mixed sentence alone was noise; inside a longer clip it was right), and
  the faster decode pays for the extra wait. The CPU engine keeps `VAD_CONFIG` (0.35 / 12).

## Why phrase-at-a-pause, not word-by-word

Whisper is not a streaming model, so text can't appear word by word. Silero VAD cuts
the stream on natural pauses (`minSilenceDuration` 0.35 on the CPU engine, 0.5 on the GPU
one) and each segment is decoded whole; `maxSpeechDuration` (12 / 20) force-cuts a monologue
that never pauses. Losing focus mid-phrase **flushes** rather than discards — the user
lost focus, but they still said the words. True word-by-word streaming would
need a transducer (Parakeet), i.e. a second model format and decode path.

## Latency on the CPU engine: thread count is the only lever

Whisper always encodes a **padded 30-second window**, so a phrase costs about the
same to decode however short it is. Measured on turbo int8:

| threads | 2 | 4 | 8 | 12 | 16 |
|---|---|---|---|---|---|
| decode | 3.2 s | 2.7 s | 1.6 s | 1.1 s | 1.1 s |

So `recognizerThreads(cpus)` = `clamp(cpus - 2, 2, 12)` (pure + tested in stt-lib) —
it plateaus past 12, and two cores are left for the IDE itself. On a weak CPU a long
uninterrupted monologue can decode slower than it's spoken; the backlog drains on the
next pause.

Model load is ~2.7 s, which is why **`stt-warm` exists**: the weights load when the
user switches the feature on, not inside the first arm where the delay would swallow
their opening words. At startup (feature already on) the warm is deferred to
`requestIdleCallback` — pulling in a native module and ~1 GB of weights competes with
exactly the window where sessions and terminals are being restored. Warming deliberately does
*not* touch the microphone — that would light the OS recording indicator while the
no session is even focused.

## Hallucination filter

Whisper was trained on subtitles, so a VAD segment that caught only a keystroke or a
breath comes back as a caption artifact ("Thank you.", "Subtitles by the Amara.org
community"). `shouldEmit()` drops a segment whose *entire* content is one of those,
and `normalizeTranscript()` strips bracketed sound events (`[BLANK_AUDIO]`,
`(music)`). Both are pure + tested, and filtering happens **in main**, so an artifact
never crosses the IPC boundary. A phrase that merely *contains* a stock word
("thank you for the review, now fix it") is kept.

## No dots or commas

`normalizeTranscript()` also **removes `.` and `,`** from what Whisper returns. The
text lands in a prompt the user goes on to edit, so auto-punctuation is one more
thing to delete rather than a help. Dots/commas *between digits* survive (`3.14`,
`1,000`) — there they're part of the number. The cost is that a spoken filename
comes back as `sttjs`; that's accepted, since dictating code paths isn't what this
box is for. Other punctuation (`?`, `!`, `:`) is untouched.

## The model, and the 1 GB budget

**Whisper large-v3-turbo, int8** — one model, 990 MB extracted, English + Turkish
(and 97 other languages) with automatic detection, so code-switching mid-sentence
works. It is the highest-quality Whisper that fits the 1 GB budget for bundled
weights: `large-v3` int8 is ~1.5 GB, and fp16 turbo ~1.6 GB.

**Only one model ships**, which is why the Voice model dropdown has a single row — one
model, two formats: macOS carries the ggml q8_0 file (874 MB) *instead of* the ONNX archive
(564 MB compressed), every other platform the ONNX one. `bundledModelBytes(platform)` is what
`test/stt-lib.test.js` holds under 1 GB per platform, so a future entry can't silently blow
it. Everything downstream is already plural — adding a model is one entry in `MODELS` plus
the fetch. (A mac that already had the ONNX tree from before keeps it in `vendor/stt`, and a
build from that machine would ship both — delete `vendor/stt/turbo` before a release build.)

`decodingMethod` is `greedy_search`, and `task` is always `'transcribe'` — never
`'translate'`, so the user gets back what they actually said.

## Spoken language (measured, not assumed)

`LANGUAGES` in stt-lib offers **Turkish + English / Auto-detect / English / Turkish**,
defaulting to **Turkish + English** (`en-tr`). The language is **set per decode**
(`setWhisperLanguage` → the addon's `setConfig`, measured at 0 ms with the weights
untouched), so the recognizer is cached by model only and changing language never
reloads; a capture keeps the language it was started with. An English-only model
ignores the setting and is pinned to `en`.

**Turkish + English = auto-detect, fenced.** Each phrase decodes with `auto`; if
`result.lang` names a third language (Turkish's neighbours az/uz are the realistic
misfire) it's decoded again pinned to `tr` (`pinnedRetryLanguage`). The normal path
costs nothing extra. Measured on the turbo model with macOS `say` clips (Yelda tr_TR,
Samantha en_US): auto detected `tr`/`en` correctly on all four — "Bu dosyayı açar
mısın", "Yeni bir pull request oluştur" (mixed), "Kaydet", and an English sentence —
with text identical to the correctly pinned decode, while a wrong pin invented text
("Bu dosyayı açar mısın" → "This is the same.").

Earlier, measured with Turkish speech (Piper `tr_TR` TTS, six dictation sentences, decoded
three ways):

- **Turkish quality is good.** All six came back correct, differing only in
  punctuation. Turbo being weak in Turkish was *not* the problem.
- **`auto` and `tr` produced identical output on every sentence** — auto-detect was
  not misfiring on clean audio. Auto is still the riskier default in principle
  (detection runs per segment and segments are often under a second), which is why
  the default is a pinned language, but don't claim auto is broken.
- **A wrong pin is catastrophic**, which is the real argument for the setting:
  Turkish forced through `en` came back as invented English ("Bu dosyayı açar mısın"
  → "This document will be opened by the"). Whisper *will* confabulate rather than
  admit the language is wrong.

**Tail padding.** The same test found Whisper drops the final syllable of a clip
whose audio stops on the last phoneme ("kaydet" → "kay", "oluştur" → "oluş"); the
identical clip with trailing silence transcribed perfectly. Every segment therefore
gets `TAIL_PADDING_SECONDS` (0.4 s) of zeros before decoding — free, since Whisper
pads to a 30-second window regardless. On *real* VAD segments the effect is mostly
cosmetic (the VAD already carries some trailing context: 9 of 16 segments changed,
nearly all punctuation, one recovered a dropped word, none got worse) — so keep it as
cheap insurance, but don't expect it to transform real dictation.

## Install & build

The weights are **not committed** (`vendor/` is gitignored). `scripts/fetch-stt-model.mjs`
runs from **`postinstall`** and downloads them once per machine. **On macOS** it first sets up
the GPU engine: `scripts/build-whisper-server.mjs` downloads the pinned whisper.cpp source
tarball and builds `whisper-server` with cmake (`BUILD_SHARED_LIBS=OFF`, `GGML_NATIVE=OFF` for
portability, `GGML_METAL_EMBED_LIBRARY=ON` → one binary linking only system frameworks,
`CMAKE_OSX_ARCHITECTURES=arm64;x86_64` → universal, because the mac build targets both and an Intel
install has no ONNX fallback), then
the ggml weights are downloaded (exact-size checked, resumable like the rest). Needs cmake +
Xcode command-line tools; any failure is logged and the ONNX model is fetched instead.
`SKIP_STT_GPU=1` forces the CPU engine; `node scripts/build-whisper-server.mjs --force`
rebuilds. The binary ships via the same `vendor/stt` → `<resources>/stt` extraResources entry
and is signed with the rest of the bundle by electron-builder (not yet verified in a signed
build). For the ONNX model:

- Idempotent — an already-present, non-empty model is skipped, so repeat installs cost
  nothing.
- **Resumable** via HTTP Range, writing to `.part` and renaming only after the size
  matches the release asset's published byte count. An interrupted run can never leave
  a truncated file that later looks valid. (The release exposes no checksum, so exact
  size + successful bzip2 extraction is the integrity gate.)
- Extraction shells out to the platform **`tar`** — bzip2 isn't in Node's zlib, and
  bsdtar on Windows 10+ and macOS both auto-detect the compression.
- Normalizes the archive's per-model filenames (`turbo-encoder.int8.onnx`, …) to fixed
  `encoder.int8.onnx` / `decoder.int8.onnx` / `tokens.txt`, and **discards the fp32
  weights** the archive also carries. The engine then needs no per-model filename
  knowledge.
- **Non-fatal on failure**: a flaky network must not break `npm install` for the whole
  IDE over one optional feature. It warns, `stt-status` reports the models as missing,
  the Settings toggle stays disabled with that hint, and `npm run fetch:stt` retries.
  `SKIP_STT_MODEL=1` skips it entirely (CI jobs that only lint/test).

electron-builder ships `vendor/stt` → `<resources>/stt` via `extraResources`, so
`modelsRoot()` branches on `app.isPackaged` — **this only shows up in a built
artifact**, never in dev. The native addon is `asarUnpack`'d
(`node_modules/sherpa-onnx-node/**`, `node_modules/sherpa-onnx-*/**`); it can't load
from inside an asar. The platform binary package is an optional dep resolved per
build host — a Windows build machine gets `sherpa-onnx-win-x64`, a mac one the darwin
package, so **each platform's installer must be built on (or cross-installed for)
that platform**.

**macOS needs the microphone entitlement**: `build/entitlements.mac.plist` carries
`com.apple.security.device.audio-input` and `mac.extendInfo` carries
`NSMicrophoneUsageDescription`. Without them a signed build's `getUserMedia` resolves
but delivers **silence, with no error to catch** — the single most common way this
feature breaks.

## Four ways this broke (all fixed — don't reintroduce)

Every one of these left the feature looking *healthy* while doing nothing, which is
why they're listed rather than just fixed:

1. **`vad.front()` must be `vad.front(false)`.** sherpa-onnx defaults to returning an
   **external** ArrayBuffer wrapping its own memory. Plain Node accepts that;
   **Electron rejects it** — "External buffers are not allowed" (V8 sandbox / pointer
   compression) — so popping a speech segment throws and *every phrase is lost*,
   after the model, the mic and the VAD all report fine. Same argument exists on
   `CircularBuffer.get()` and `readWave()`. **A Node-only test cannot catch this**;
   it only appears under Electron.
2. **The trigger itself was wrong (historical).** While it was hover-driven,
   `pointerover` alone never armed a cursor that was *already* resting over the
   terminal — the normal flow after closing the Settings dialog — because it fires
   only when the cursor enters a *new* element. That was patched with `pointermove`
   plus an `elementFromPoint` re-read, and then removed entirely when the trigger
   moved to keyboard focus, where "is this session ready for input" is a state to
   read rather than an intent to infer.
3. **`data-session-id` on both container paths** — see the note above.
4. **`ensureRecognizer` needed in-flight dedupe.** `stt-warm` (on enable) and
   `stt-start` (first arm) both asked for the recognizer, each loading ~1 GB of
   weights concurrently: double the memory, slower than either alone, and the
   indicator sat on "Starting…". The pending promise is now shared.

Also: a failure inside the `stt-audio` handler is now reported to the renderer
**once** (`audioErrorReported`), not just logged. Audio arrives ~16×/second, so
reporting every failure would spam a dialog per chunk — but reporting none is exactly
how a dead pipeline masquerades as "the indicator is on and nothing happens".

## Environment facts (measured, don't re-investigate)

Probed headlessly under Electron 31.7.7 (Node 20.18, ABI 125) on Windows:

- `sherpa-onnx-node` **loads fine under Electron** — it's a Node-API addon, so the
  prebuilt binary is ABI-stable and needs no rebuild (`npmRebuild` stays false).
- The whole chain was verified under Electron by a throwaway probe that loaded the
  real `index.html` + preload, synthesized a `pointermove` over a `.term-container`,
  and fed a real WAV through `window.api.sttAudio()` in 1024-sample chunks — the
  recognizer pushed back correct phrases tagged with the right session id. If this
  breaks again, that shape of probe (plus spying on `window.js`'s `sendToRenderer`
  export *before* `stt.js` destructures it) is the fastest way to find out where.
- The renderer **is a secure context under `file://`**: `window.isSecureContext` is
  true, `navigator.mediaDevices.getUserMedia` exists and resolves with a track, and
  `AudioWorklet.addModule()` loads the worklet **file** fine under the app's
  `script-src 'self'` CSP. (A blob-URL worklet would be blocked — that's why the
  worklet is a real file.) No `setPermissionRequestHandler` is installed, and
  Electron grants by default, so the mic needs no extra wiring on Windows. macOS
  still needs the entitlement below.

## Not exposed to a phone

Voice input is driven by this machine's cursor and microphone, so none of the `stt-*`
channels are in the `server/protocol.js` allowlist. A paired phone can't arm, stop, or
configure it — with one exception, below. Console terminals are deliberately excluded too — only
`.term-container` (the panes where the user talks to Claude) arms the mic, not the
build-output consoles.

## Transcribing a phone's clip

`stt-transcribe-clip {clips: base64 WAV[], language}` is the one `stt-*` channel in `server/protocol.js`'s allowlist: a paired phone records the task it speaks (widget / held New session, see [remote-access.md](remote-access.md#voice-sessions-and-the-home-screen-widget-phone)) and this machine transcribes it, because the phone's recognizer handles one language per capture and Whisper's `en-tr` fence handles the mix. It arms nothing and never touches this machine's mic. `wavToSamples` (stt-lib, pure) reads PCM16 or Float32, downmixes and resamples to 16 kHz; the clip is cut by a **VAD of its own** (`clipSegments`) so it can't disturb a live desktop capture's segmenter, decoded phrase by phrase through `decodeSegment` on the shared `decodeQueue`, and joined with the live path's hallucination filter (`joinClipPhrases`). Capped at `MAX_CLIP_SECONDS` (3 min) to stay under the relay frame. Failures come back as `{ error }` and the phone falls back to its own text.

## Hold New session to say the task

Holding the sidebar's **New session** button for `HOLD_TO_TALK_MS` (400 ms) turns it
into a microphone; letting go starts a session with the transcript as its first
message (unlike dictation it **is submitted**), and
**Esc**, a window blur or a `pointercancel` drops it. A plain click is untouched. The
decisions are in `src/renderer/shared/hold-to-talk.js` (tested); the DOM, mic and IPC
in `voice.js`'s `initHoldToTalk`, wired from `sessions.js`. The optional **Low/Mid/High**
quick-effort buttons get the same hold: the session starts at that button's effort on
the caret-menu family's last model (`startVoiceDraft(opts)`). They have no
`[data-i18n]` label, so their text stays put and only the colour shows the hold state.
Holding a quick-model button is used to [choose effort](settings.md#agent-models).

- **The mic opens on the press, not at the threshold.** `pointerdown` starts the mic
  graph (`ensureGraph`, deduped with dictation's arm) and every chunk from then on is
  kept in `h.pending`; at 400 ms `stt-start` is sent and the pending chunks are flushed
  to main once it resolves. So neither getUserMedia (200–500 ms), the threshold nor a
  cold ~2.7 s weight load eats the first word. A press let go before the threshold was
  a click: its audio is dropped and, with dictation off, the mic closed at once
  (`releaseMic` — the weights stay loaded) so the OS indicator doesn't linger.
  The cost: every New session click briefly opens the mic.
- **The session boots while you talk.** When the press becomes a recording,
  `startDraft()` (sessions.js `startVoiceDraft`) spawns the session in the background
  (`newSession({select: false})`). Release *reveals* it at once and `submit(text)`
  types the transcript as soon as it's decoded — no spawn and no fixed 1 s TUI wait,
  since `promptTypingDelay` (`shared/prompt-timing.js`, tested) counts from the
  session's first output. Cancel, Esc or an empty transcript `discard()`s it
  (`closeSession`). Worktree mode can't pre-spawn — its copy dialogs can't open under a
  held button — so there the session is made on submit, as before.
- **One engine, one capture.** The hold points main at the sentinel target
  `HOLD_TARGET` via the same `stt-start`, so its phrases come back as `stt-text`
  addressed to it and `onText` collects them instead of typing them anywhere. Starting
  a hold disarms dictation, and `syncToFocus` stands down until `endHold()` re-syncs.
- **Doesn't need dictation switched on.** The held button is the explicit act that
  opens the mic, and it turns red while it's live (neutral while starting, accent while
  the last phrase decodes) — the two guards dictation needs are satisfied by the press.
- **Stays "Listening" for the whole hold.** Phrases cut at each pause decode in the
  background while the mic keeps feeding the VAD, so nothing is lost — but the hold
  ignores `stt-busy`: flashing "Transcribing" at every pause made it feel like the mic
  had stopped. Only the release paints `transcribing`, while `stt-finish` waits.
  A missing model surfaces as `stt-start`'s error in a warning.
- **Release waits only for the last phrase.** `stt-finish` flushes the VAD and resolves
  after that decode (~1.1 s at 12 threads), so the transcript is complete before it's
  typed. An empty one shows "Didn't catch any words" and closes the booted session.
- **A late stop can't cut off the next capture.** `stopCapture()` only clears the
  target it stopped. The renderer orders engine changes so the previous capture
  flushes before the next starts.
- `MAX_HOLD_MS` (2 min) ends a hold whose pointerup never arrived.

## Dev wrapper reads models from `vendor/stt`

`modelsRoot` doesn't trust `app.isPackaged` alone: Electron derives it from the
executable's *name*, and the macOS Dock-icon wrapper (`Claude Session Editor (Dev).app`,
whose `Electron` shell script execs a renamed `Electron-real` on the repo) reports
packaged. That sent the lookup to the bundle's `Resources/stt`, which doesn't exist,
and voice failed with "the voice model is missing" although `vendor/stt` was full. A
build is only treated as packaged when its app path is inside `resourcesPath`.
