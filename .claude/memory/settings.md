# Settings: theme, language & panels

The gear button at the right end of the top toolbar (`#settings-btn`) opens the
settings dialog (`#settings-dialog`), where the user picks a **theme**, a
**language**, a **notification sound**, a few **general** on/off preferences, and
which **panels** are visible. Every choice applies instantly and persists across
restarts.

**How `localStorage` persists.** The renderer's `localStorage` LevelDB lives in the
disposable per-instance profile (`instance.js`) and used to reach the shared dir
only through a copy on a *clean* quit, so a crash, force-kill or killed dev run lost
every change from that run. It is now mirrored, write by write, into
`settings.json` in `sharedDataDir`:
- `renderer/shared/storage-sync.js` (imported right after `bootstrap.js` in
  `index.js`) wraps `Storage.prototype.setItem/removeItem/clear` for `localStorage`
  and sends batched diffs (200 ms, flushed on `pagehide`/`beforeunload`) over
  `settings-store-changes`. Only method calls are caught, so **always use
  `setItem`/`removeItem`, never `localStorage.foo = …`**.
- `main/settings-store.js` re-reads the file and applies each diff per key
  (`applyChanges` in the pure `settings-store-lib.js`), so two windows changing
  different settings both keep theirs. Writes are atomic (`atomic-write.js`).
  A file that exists but can't be read (locked by antivirus) is retried, then
  **never written over**: the batches are held and retried every second, because
  writing would replace every setting with one batch. A corrupt file is copied to
  `settings.json.bak` before being replaced.
- `preload/settings-store.js` runs first in the preload and restores the file into
  `localStorage` (exactly — clear then set) through a sync IPC, before any page
  module reads it.
- No file yet (first run after the upgrade): the preload leaves the LevelDB copy in
  place and the renderer's `settings-store-seed` adopts it. The old quit-time
  LevelDB copy in `instance.js` still runs but is only that migration source now.

**Layout: sidebar + pages.** The dialog (`#settings-dialog`) is a two-column grid:
a sidebar (`.settings-nav` — title, search box `#settings-search`, page list of
`.settings-nav-item[data-page]` buttons) and the content pane, which shows **one
`.settings-page[data-page]` at a time**: Appearance, Notifications, Sessions
(agent models + the General toggles), Panels, Editor, Voice input, Remote access,
Local models. Each page is a header (`h2` + one-line description,
`settings.page.*` strings) over titled `.settings-group`s whose rows sit in a
`.settings-card` (hairline-separated). There is no footer — the × (`#settings-close`),
Escape, or a backdrop click closes it. Every control kept its id, so the module
owning it wires it unchanged.

- **Row shapes.** `.settings-row` is a two-column grid: label left (optionally a
  `.settings-label` wrapping the label span + a `.settings-desc` description),
  control right. `.panel-toggle` is the same with a switch. A card that is also a
  `.panel-grid` lays bare switches out two-up (hairlines drawn by a 1px grid gap
  over the line colour). Below 640px the sidebar becomes a top bar and rows stack.
- **Theme cards.** The theme is picked from `#settings-theme-grid`, cards rendered
  by `renderThemeCards()` in `settings.js` (a `role=radiogroup`, arrow keys move
  the pick). Each card's miniature carries `data-theme="<id>"`, so `themes.css`
  scopes that palette to it — which is why `base.css` declares the default palette
  on `:root, [data-theme="dark"]`: without it a Dark preview under another theme
  would inherit the active palette.
- **Navigation + search** are `src/renderer/settings-nav.js` (`initSettingsNav()`
  returns a reset that `open()` calls — each open starts unfiltered on the last
  page, `ide.settingsPage`). Search matches a row by its **label/description
  only** (not a select's options, which would make "en" match half the dialog);
  a page whose title matches shows whole; groups with no matching row hide, and
  groups with nothing searchable (QR, model catalog) hide on a partial match.
  Non-matching pages dim in the sidebar. Escape clears a filled search before it
  closes the dialog; Cmd/Ctrl+F focuses the box. The matching rules (case/accent
  fold incl. Turkish ı/İ, every word must appear) are the pure, unit-tested
  `shared/settings-search.js`. A new row is searchable automatically; a custom
  block opts in with `data-search-item`.
- `#settings-dialog [hidden]` is forced `display:none !important`, because the
  blocks modules toggle with `hidden` (`#cm-body`, `#remote-qr-wrap`) are flex here.

## Editor group

The **Editor** page is generated at startup by
`src/renderer/editor/settings-section.js` from a field table (value rows —
font size/family, tab size, line numbers, whitespace, auto save — into the
`#editor-settings` card, switches into the `#editor-settings-switches` card), so every preference in `editor/editor-settings.js`
has exactly one control. Labels carry `data-i18n` (`settings.editor*`,
`settings.editorOpt.*`), so a language switch relabels them live. A change calls
`setEditorSettings()` in `viewer/file.js`, which persists the blob
(`ide.editorSettings`) and applies it to the live editor at once; opening the
dialog re-syncs the controls, since the editor itself changes settings too
(Cmd/Ctrl+= zoom, Alt+Z wrap). Details: [editor.md](editor.md#settings).

## Paired-device rows

The rows `remote-pane.js` renders into `#remote-device-list` use their own
`.remote-device` class, **not** `.settings-row`: `.settings-row` is a *column*
flex built for a label above its control, so borrowing it stacked the device name
over a centred Revoke button. `.remote-device` is a horizontal row — name left
(ellipsised), Revoke pinned right.

## Notification sound

The **Notification sound** combobox (`#settings-sound`) picks the chime that
plays when a session finishes (working → completed; see
[status-detection.md](status-detection.md#finish-notification)). The sounds are
the `SOUNDS` registry in `src/renderer/shared/notify.js` — synthesized with the
Web Audio API, so there's no binary asset and they work offline. `settings.js`
fills the dropdown from `SOUNDS` (showing `getSound()` as selected), and on change
persists the id via `setSound()` (`localStorage` `ide.notifySound`, default
`chime`) and **previews it immediately** with `playNotification(id)`. The rest of
the app reaches the chosen sound only through `playNotification()` — nothing else
reads the setting. Add a sound by appending an entry to `SOUNDS` (id + display
name + oscillator voices); the dropdown and the test pick it up automatically.

**Muting.** The first entry, **None** (`id: 'none'`), is the mute option — there
is no separate on/off toggle. It carries empty `notes`, so selecting it (and the
finish chime that reads it) plays nothing: `playNotification('none')` is a silent
no-op. Its label is the only `SOUNDS` name that's translated (`settings.soundNone`),
since "None" is a word, not a product name; `settings.js` substitutes the
translation when filling the dropdown. For backward compatibility `getSound()`
maps the old mute flag (`localStorage` `ide.notifySoundEnabled === 'false'`, from
the former Completion-sound toggle) to `none`; `setSound()` clears that stale flag
once the user picks anything.

**Volume.** The slider below it (`#settings-volume`, 0–100 in steps of 5) scales
every note's peak gain. `getVolume()`/`setVolume()` persist it as a 0..1
multiplier (`localStorage` `ide.notifyVolume`, default `1`); the pure
`normalizeVolume()` clamps any stored or UI value into that range and is what's
unit-tested, since `localStorage` isn't available under the Node test runner (see
[testing.md](testing.md)). `settings.js` persists and previews on the slider's
`change` event (not `input`), so dragging it doesn't replay the chime on every
tick. `playNotification(id, volume)` defaults both args to the saved choices, so
the sound dropdown's own preview automatically plays at the current volume. A
volume of `0` short-circuits `playTones()` before scheduling any oscillator
(same silent path as picking "None") rather than ramping to a zero gain, which
the Web Audio API rejects for an exponential ramp target.

## Agent models

The **Agent models** group lets the user pick which model a new Claude session
runs with — both the **main** session model and the model its **subagents**
(Explore / Plan / general-purpose / Task) use. There is no env var that picks an
agent *type*; the lever Claude Code exposes is the model, via two environment
variables the spawned CLI reads:

- `ANTHROPIC_MODEL` — the main session's model.
- `CLAUDE_CODE_SUBAGENT_MODEL` — the model used for every subagent.

The group also holds the **Run GPT in Claude Code** toggle (`#settings-gpt-via-claude-code`,
`ide.gptViaClaudeCode`, off by default): it picks whether GPT models run on the Codex CLI
(`codex:`) or inside Claude Code (`chatgpt:`). See [codex.md](codex.md).

Two dropdowns in the settings dialog (`#settings-model`, `#settings-subagent-model`)
set the **defaults** for newly created sessions; `settings.js` owns the registry
(the `MODELS` array — the source of truth for both dropdowns and the per-session
picker) and persists each choice to `localStorage` (`ide.sessionModel`,
`ide.subagentModel`) via `getSessionModel()` / `getSubagentModel()`. The `default`
option is a sentinel meaning *don't set the env var* — the CLI then resolves the
model normally (subagents inherit the main model). A stored value no longer in
`MODELS` falls back to `default`. Add a model by appending `{ id, name }` to
`MODELS` (the `id` is the alias/model id the CLI gets; labels stay untranslated
since they're product names).

**Codex models.** `CODEX_MODELS` (`codex:gpt-…` ids) sit in the same merged list;
picking one spawns the OpenAI Codex CLI instead of `claude`, and the session is
locked to the codex family for life — menus filter through `switchableModels()`
(family-only rows; a local model offers none) and main's `set-session-model`
enforces the same rule. Codex has its own effort ladder (`low…xhigh`, no `max` —
and no `minimal`, which the API rejects alongside Codex's web_search tool;
`effortLevelsFor(family)` in `agent-effort.js`) and no subagent-model
override (the subagent dropdown skips codex ids). See [codex.md](codex.md).

**Custom (Ollama) models.** Installed local open-source models are folded into the
same dropdowns/caret menu/badge, namespaced `ollama:<name>`, via
`getMergedModels()`/`getOllamaModels()`/`modelLabel()` in `settings.js` (re-rendered
off the `ollama-models-updated` window event). They route through a local proxy
rather than `ANTHROPIC_MODEL` alone — see [custom-models.md](custom-models.md).

**Per-session override.** The New session button is a split button: the main
action creates a session with the saved defaults, and the caret (`#new-session-opts`)
opens a dropdown (`#session-model-menu`) listing **every** model from
`getMergedModels()` — Claude first, then a *Codex* divider and the Codex models, then a
*Local models* divider and installed Ollama models. There are no effort rows. A row
spawns a session on that model at the remembered effort and is remembered as the next
session's default (`setSessionModel`); the current default is highlighted. The inherit
`default` is never a row (the plain button covers it). `sessions.js`'s
`newSession(opts)` takes `{ model, effort }` overrides and passes them through the
`new-session` IPC.

**Quick effort buttons.** Optional (Settings → General → *Quick effort buttons*,
`#settings-quick-effort`, `ide.quickEffortButtons`, off by default): **Low / Mid / High**
buttons (`#new-session-quick`, levels from `QUICK_EFFORTS` in `shared/effort-levels.js`)
continue the split-button pill after the caret. Each spawns a session at that effort on
the default model (`getSessionModel()`, i.e. the last caret/badge/Settings pick) and does
**not** change the remembered effort, so the plain button keeps its default.

**Quick model buttons.** Own toggle (Settings → General → *Quick model buttons*,
`#settings-quick-model`, `ide.quickModelButtons`, off by default): a row under
the split button (`#new-session-quick-models`), one button per model. The list is
user-editable (Settings → General, under the toggle: move up/down, remove, and an "add" picker over
`getMergedModels()`), at most 6 (`MAX_QUICK_MODELS`), stored as JSON ids in `ide.quickModels`
(`getQuickModels`/`setQuickModels` in `sessions.js`); default Sol, Astra, Haiku, Sonnet, Opus, Fable.
Labels are the model name minus any parenthetical. Click a model
to start at Mid effort. Press and drag up or down at least 12 px, then release to start
at High or Low. The matching effort button lights up during the gesture, or an effort
label appears if the quick-effort buttons are hidden. While a model button is focused,
Alt+Up and Alt+Down launch at High and Low. Launches use per-session overrides. The
right-click prompt still uses the remembered effort. The ordering and drag threshold
live in `shared/quick-models.js` and are tested in `test/quick-models.test.mjs`.

**Right-click message box.** Right-clicking New session or a Low/Mid/High button
(`openDraftBox` in `sessions.js`) boots the session behind it at once via `startVoiceDraft`
(the same draft a voice hold uses) and floats a large `.draft-box` textarea centred over `#center-body` (session area dimmed, `pointer-events: none` backdrop). A capture `focusin` guard returns focus to it whenever the booting session's xterm grabs it.
Enter submits the text to that session, Shift+Enter adds a line, Esc (or a click outside while
empty) closes it and discards the unused session. Placeholder: `sessions.draftPlaceholder`.

**Mobile.** `mobile/src/screens/SessionsScreen.tsx` mirrors the same split button:
the wide half creates with the last-picked model (its label carries the suffix —
"New session (Opus)"), the caret half opens a menu listing the concrete models.
React Native has no menu widget, so the menu is `Modal` + `Animated` reproducing
the CSS reverse-dropdown by hand (opacity/translateY/scaleY over 140ms, and the
menu is measured because RN transforms are center-origin where the CSS is
bottom-origin).
Picking one both creates the session *and* becomes the remembered default. The
list and the persistence live in `mobile/src/api/models.ts` (a copy of `MODELS`,
stored in SecureStore under the same `ide.sessionModel` key — keep it in step with
`src/renderer/settings.js`). The `model` rides on the existing `new-session` req,
which main already accepts from remote clients — no protocol change.

**Where it's applied.** Main stores the choice on the session record and turns it
into the env at spawn time: `modelEnv()` (the pure, unit-tested
`src/main/agent-models.js`) builds the `ANTHROPIC_MODEL` /
`CLAUDE_CODE_SUBAGENT_MODEL` overrides, which `sessionEnv()` merges over the
cleaned process env. The choice is persisted with the session
(`session-persist.js`), so a restored/resumed session keeps running the model it
was created with. The settings-panel defaults only affect the *next* session; a live
session is retargeted only from the session-bar model badge (below).

**Effort step buttons.** `−` / `+` flank the session-bar badge (`#session-effort-down`/`-up`,
joined into one segmented pill) and move the active session one level along its family's
ladder via `stepEffort()` (`shared/effort-levels.js`, unit-tested); they disable at either
end rather than wrapping, and go through `chooseEffort()` like a menu pick. On by default;
Settings → General → *Effort step buttons* (`#settings-effort-step`, `ide.effortStepButtons`,
off only when stored as `'false'`) hides them.

**Session-bar indicator.** The active session's model is shown and changeable
**live** from a pill next to the session name in `#session-bar`
(`#session-model` + its `#session-model-badge-menu` dropdown, wired in `sessions.js`;
it uses the `.effort-badge`/`.effort-menu` pill+dropdown chrome for size/look, with
the neutral default `--ec`, and the dropdown omits the `default` inherit sentinel —
only the concrete models are pickable).
Choosing a model updates the record + badge,
remembers it as the new default (`setSessionModel()`), and switches the live session by
**typing the CLI's own `/model <id>` into it** (`set-session-model` IPC → `s.pty.write`),
the same way the user would. A Codex session respawns instead (its `/model` opens a TUI
picker whose outcome isn't readable — see [codex.md](codex.md)).

This deliberately **queues**: a typed slash command waits in the composer until the
current turn ends, so a switch made mid-run lands when the agent stops, not at once. An
earlier version scripted the CLI's Alt+P picker with arrow keystrokes to get a mid-turn
switch; it was removed as not worth its weight — the plan encoded the picker's row order
and slider stops, so it silently landed on the wrong row whenever the CLI's own layout
moved. **Don't reintroduce it without a way to read back what the TUI actually did.**
A `/model <id>` typed
straight into the session is caught by `feedSessionCommand()` (the pure, unit-tested
`session-cmd-parse.js`, which uses the line-buffer engine `slash-parse.js`) in
`pty-input`, which pushes a **`session-model`** event the
renderer repaints from. Only the direct-argument form is detected — a bare `/model`
opens an interactive picker whose result isn't in the input stream, so it's untracked.
The badge label maps model ids to their `MODELS` names (the `default` inherit id shows
the short "Default").

**A model change can now arrive from a phone**, which is why `set-session-model` pushes
`session-model` back out at all (it used to be terminal-typed changes only): the two
clients draw the same session, and a switch made on one that left the other showing the
old model would be a badge that lies. The push carries **`typed`** — true only for a
`/model` pressed at *this* machine's keyboard — and only that origin also moves the
desktop's default for the **next new session**. A phone is choosing a model for one
session, not for this machine.

## Reasoning effort (per session)

**Effort is a session's own setting, like its model** — how hard the model thinks before
it answers. It is stored on the session record (`effort`), persisted, and applied in the
CLI's two places, which is why it needs both: `--effort <level>` as a **spawn flag**
(`effortArgs()`, the pure, unit-tested `src/main/agent-effort.js`), so a session resumed
after a restart comes back thinking as hard as it was last told to; and, on a live PTY,
**typing `/effort <level>`** into the session (the model's story exactly — it queues
behind the current turn). The command is sent through `draftSafeSlashCommand()` (`slash-command.js`): a leading
Ctrl+S makes the CLI stash whatever the user is half-way through typing and restore it
after the submit (same for `/model`). Caveats: Ctrl+S is the CLI's stash *toggle*, so two
switches fired before the first submit lands (e.g. queued behind a running turn) may pop
the stash back into the composer; and the draft only returns once the queued command is
submitted. Levels are the CLI's — `low`/`medium`/`high`/`xhigh`/`max`.
There is deliberately **no `auto` and no unset state**: a session whose level the badge
can't name is one reasoning at a level the user never chose and can't see, so
`defaultEffortFor(family, remembered)` resolves every empty, stale or off-ladder value
to a real level. A Codex session takes its level as a spawn-time config override and has no
`/effort` command, so it respawns instead — see [codex.md](codex.md), including the
predecessor-exit race that used to kill the session on a Codex effort switch.

Unlike a model alias (which `agent-models.js` forwards verbatim, the CLI resolving it),
an **unrecognized level is dropped rather than passed through**: an unknown `--effort`
value is a hard CLI error, so forwarding one would leave the session unable to spawn at
all — a session that won't start is worse than one running at the default effort.

**Session-bar indicator.** The effort badge (`#session-effort` + its
`#session-effort-badge-menu` dropdown) sits next to the model badge and is its mirror
image: same `.effort-badge`/`.effort-menu` chrome, same open/close/outside-click/Escape
wiring, and choosing a level updates the record + badge and sends `set-session-effort`.
Like the model, **the level is remembered as the default for the next session**:
`setSessionEffort()` stores the last pick (`ide.sessionEffort` in localStorage, SecureStore
`sessionEffort` on the phone) and `newSession()` passes it as `effort`, which main clamps
to the family's ladder — a remembered `max` can't follow you into a Codex session.
**The badge always names a real level.** Sessions persisted by a build that had `auto`
are normalized on load (`deserializeSession`), so such a session resumes at a *stated*
level rather than the CLI's unstated one — the deliberate cost of the badge telling the
truth. The phone (`ChatScreen.tsx`) carries the same two badges, and its `effortName()`
is family-aware for the same reason the desktop's is.

**The ladder the menu offers** is the pure, unit-tested
`src/renderer/shared/effort-levels.js` (`EFFORTS`/`CODEX_EFFORTS`, keyed by CLI family —
`settings.js` wraps it with `modelFamily()`). It is a *mirror* of main's
`agent-effort.js`, which owns the levels that actually work and silently drops the rest,
so `test/effort-levels.test.mjs` asserts the two stay in step: a row offered here but
dropped there would be a menu item that does nothing when clicked.

**Detecting a change made elsewhere.** A `/effort <level>` typed straight into the
terminal is tracked by the same `feedSessionCommand()` that tracks `/model`, off **one**
line buffer (the user is typing one line; a second parser fed the same keystrokes would
have to repeat the same backspace/kill bookkeeping to stay in step with it). That, and a
switch made on a paired phone, both push **`session-effort`**, which the desktop badge
repaints from (`onSessionEffort`) — the same reason `set-session-effort` echoes at all:
two clients draw the same session, and a switch made on one that left the other showing
the old level would be a badge that lies. Note this is **not** hook-driven: hook payloads
carry no model or effort field (see [status-detection.md](status-detection.md)), so the
input stream is the only signal. Same blind spot as the model, and for the same reason:
a level changed via the CLI's **own Alt+P picker** (or a bare `/effort`) isn't in the
input stream, so the badge won't see it until something else pushes. See
[remote-access.md](remote-access.md) — "The session as a chat".

## Voice input

The **Voice input** page (`#voice-input`) holds the dictate-into-the-focused-session
toggle (`#settings-voice`, default **off**), the voice-model dropdown
(`#settings-voice-model`) and the spoken-language dropdown
(`#settings-voice-language`, Auto-detect / English / Turkish, default English —
the language list comes from main so it can't drift from what the recognizer accepts). Unlike the other settings groups this one is owned by its
own module — `src/renderer/voice.js` wires both controls, persists them
(`localStorage` `ide.voiceEnabled` / `ide.voiceModel`) and drives the mic capture;
`settings.js` only calls `initVoice()` once and `refreshVoiceSection()` on dialog
open (the same split as the Custom Models section). Both controls disable themselves
when main reports the speech weights are missing, with the reason in `#voice-note`.
See [voice-input.md](voice-input.md).

## General preferences

The **General** group (on the Sessions page; switch rows with descriptions) holds standalone
on/off toggles wired in `src/renderer/settings.js`:

- **Diff stats on sessions** (`#settings-session-diff`, default **off**) shows a
  per-row `+added -removed` badge in the sessions list (the same numbers as the
  session bar's Diff button). `sessions.js` owns the flag (`localStorage`
  `ide.sessionDiffBadge`) via `isSessionDiffBadgeEnabled()` /
  `setSessionDiffBadge()`; `renderRowDiff(s)` paints each row's `.sess-diff` badge
  from the session's `diffStat` whenever the stat refreshes, and flipping the
  toggle re-renders every row.
- **Double session** (`#settings-double-session`, default **on**) gates
  Shift+click opening a second session beside the active one (see
  [architecture.md](architecture.md#renderer) — "Double session"). `sessions.js`
  owns the flag (`localStorage` `ide.doubleSession`) via
  `isDoubleSessionEnabled()` / `setDoubleSessionEnabled()`; off, a Shift+click
  is a plain click, and switching it off while split collapses to the focused
  session.
- **Context & usage group** (Sessions page, its own group since the context
  gauge landed) holds the two meter toggles below; they were pulled out of
  "General" so everything about context/token visibility sits together.
- **Status line meter** (`#settings-statusline`, default **on**; was "Token cost
  meter") gates the per-session model/context/token/cost status line at the bottom of each session's terminal
  (see [architecture.md](architecture.md#per-session-token-meter)). Unlike the
  other two — whose effect is renderer-side — this one is *applied in main* at
  spawn time, so `settings.js` both persists the flag (`localStorage`
  `ide.statusLine`, `isStatusLineEnabled()` / `setStatusLineEnabled()`) **and
  pushes it to main over IPC** (`set-statusline-enabled` → `statusline.setEnabled`).
  It's pushed on startup (before any session spawns) and on every change; main
  defaults on until told otherwise, and `statusLineCommand()` returns null when
  off so the next-spawned session gets no statusLine. A **live session keeps the
  meter it spawned with** — the toggle affects the next session, like the agent
  model defaults.
- **Context in session bar** (`#settings-context-badge`, default **on**) shows the
  live context badge beside the effort stepper (see
  [architecture.md](architecture.md#per-session-token-meter)). Renderer-only and
  applied instantly: `sessions.js` owns the flag (`localStorage`
  `ide.sessionContextBadge`, `isContextBadgeEnabled()` /
  `setContextBadgeEnabled()`). Its data comes from the status line script, so a
  session spawned with the status line meter off shows no badge.
- **Session bar shows** (`#settings-context-badge-mode`, default **Token count**)
  picks the badge text: `tokens` (`84k / 200k`), `percent` (`42%`) or `both`.
  `sessions.js` owns it (`localStorage` `ide.sessionContextBadgeMode`,
  `getContextBadgeMode()` / `setContextBadgeMode()`, cleaned by
  `cleanContextBadgeMode`); disabled while the badge toggle is off.
- **Delete worktree** (`#settings-worktree-cleanup`, under Worktrees, default
  **When archived**) — `never` / `archive` / `delete` in `localStorage`
  `ide.worktreeCleanup`; main reads it from the mirrored settings store. See
  [worktrees.md](worktrees.md#when-the-folder-is-deleted).
- **Track every tool call** (`#settings-tool-hooks`, default **on**) — same
  push-to-main, apply-at-spawn shape as the token meter (`localStorage`
  `ide.toolHooks`, `isToolHooksEnabled()` / `setToolHooksEnabled()`, IPC
  `set-tool-hooks-enabled`). Off narrows each new session's tool hooks to the
  few tools that drive status/asks/edit tracking — the fix for sessions with
  many subagents lagging the app. See
  [status-detection.md](status-detection.md#light-tool-hooks-settings--track-every-tool-call).
- **Desktop notifications** (`#settings-notifications`, default **off**, and
  grouped under *Notifications* rather than *General* since it shares that
  group's working → completed trigger) sends an
  OS-level notification on the same working → completed transition that triggers
  the chime (see [Finish notification](status-detection.md#finish-notification)).
  Off by default since, unlike the chime, it can pull focus away from whatever the
  user is doing. `sessions.js` owns the flag (`localStorage` `ide.osNotifications`)
  via `isOsNotificationsEnabled()` / `setOsNotificationsEnabled()`, checked inside
  `celebrateFinish()`. When on, it sends the already-translated title/body to main
  over the `notify-session-finished` IPC channel (main never loads i18n, so the
  renderer composes the strings); `src/main/window.js` builds an Electron
  `Notification` and shows it — unless the app window is already focused, in
  which case it's skipped (`win.isFocused()`), since there's no point pulling
  attention to a window the user is already looking at. Clicking it raises and
  focuses the window (restoring it first if minimized) and pushes
  `select-session` back to the renderer, which calls `selectSession(id)` to
  open the session the notification was about.

## Where it lives

- `src/renderer/settings.js` — theme + language wiring. Reads/writes
  `localStorage` (`ide.theme`, `ide.locale`), applies the theme, sets the
  locale, builds the two dropdowns, and opens/closes the dialog. `initSettings()`
  is called once from `src/renderer/index.js` before the rest of the UI loads.
- `src/renderer/panels.js` — the panel-visibility toggles (see [Panel
  visibility](#panel-visibility)).
- `src/styles/themes.css` — theme palettes.
- `src/styles/settings.css` — the gear button + dialog styling.
- `src/i18n/` — the translation engine and locale files.

## Panel visibility

The dialog's **Panels** page is a 2-up card of switch rows, one per
toggleable area: **Explorer**, **Git**, **Terminal**, **Launch configs**,
**Tasks**, **Browser**, and **Usage metrics**.
Each row is a hidden `<input type="checkbox">` styled as a sliding toggle (the
`.switch-ui` span draws the track + knob; see `settings.css`). The sessions list
is deliberately *not* toggleable — it's the app's primary surface.

`src/renderer/panels.js` is the only wiring. It persists one JSON object to
`localStorage` (`ide.panels`, all panels default-on), exposes `isPanelEnabled(id)`
and an `onPanelsChanged(fn)` listener registry, and `applyPanels()` enforces the
current state. `initPanels()` runs once from `index.js` (after `initSettings()`),
syncing the checkboxes and applying the saved state on load.

- **Explorer / Git / Terminal** flip a panel's `.is-hidden` class
  (`display:none !important`, defined in `layout.css`, to beat the ID selectors
  that set `display:flex`). Hiding a panel also hides its drag-gutter and lets
  the surviving sibling grow: `#sidebar.no-explorer` expands the sessions list,
  `#git.solo-console` expands the terminal. The whole right aside
  (`#git`) + its column gutter hide only when **both** Git and Terminal are off;
  the console gutter shows only when **both** are on.
- **Browser** / **Diagram** flip their top-toolbar button's `.is-hidden` class.
  The three toolbar buttons (diagram, browser, gear) share one style block in
  `settings.css`; a CSS chain (`#diagram-btn.is-hidden + #browser-btn`, and the
  same plus `.is-hidden + #settings-btn`) hands the right-edge `margin-left:auto`
  to the first button still visible so the group stays pinned to the corner.
- **Usage metrics** gates the toolbar's usage meter (the 5-hour + weekly
  subscription sliders). `usage-meter.js` checks `isPanelEnabled('usage')` in its
  `render()` (staying hidden when off, regardless of available data) and
  registers `onPanelsChanged` to re-render the cached view when the toggle flips
  — no re-fetch. The meter still hides on its own when there's no usage data.
- **Launch configs / Tasks** don't hide a DOM node — they filter what the run
  toolbar renders. `toolbar.js` reads `isPanelEnabled('launch'|'tasks')` in
  `loadToolbar()` and registers `onPanelsChanged(loadToolbar)`, so toggling
  either rebuilds the toolbar (the "No .vscode/…" hint still shows only for a
  folder that genuinely has no configs).

Adding a panel toggle: append an entry to the `PANELS` array in `panels.js`, add
its checkbox (`#settings-panel-<id>`) to the dialog in `index.html`, handle its
effect in `applyPanels()`, and add the `settings.panel.<id>` string to every
locale.

Nothing else in the app reads settings directly: **theme** flows entirely
through CSS custom properties, and **language** through `data-i18n*` attributes.

## Theming

Every color is a CSS custom property defined on `:root` in `base.css` (the
default "dark" palette). A theme is a block in `themes.css` that overrides those
properties, scoped to `html[data-theme="<id>"]`. `settings.js` sets
`document.documentElement.dataset.theme`.

**Add a theme:**
1. Add a `[data-theme="<id>"] { … }` block in `src/styles/themes.css` with the
   full variable set.
2. Add `{ id: '<id>', name: '<Display Name>' }` to the `THEMES` array in
   `src/renderer/settings.js` (this array drives the theme cards).
3. For a light theme, also add the id to the light list in `syncAppearance()`
   (`viewer/asset/dwg-editor.js`); the DWG editor only knows light or dark.

`dark` is the base `:root` palette and needs no `themes.css` block.

**`--on-accent`** is the text/icon color drawn on top of an `--accent`/`--accent-hi`
fill (active tabs, primary buttons, toolbar/settings hover). It defaults to white
in `:root`, which reads well on the dark and blue accents. A theme with a *bright*
accent must override it — e.g. `high-contrast` uses a near-cyan accent, so it sets
`--on-accent: #000000` to keep the label legible instead of white-on-cyan.

### Terminals (xterm)

The session and console terminals render to a `<canvas>`, so they can't read CSS
variables on their own. Each palette therefore also defines four terminal colors
— `--term-bg`, `--term-fg`, `--term-cursor`, `--term-sel` — and
`src/renderer/shared/terminal.js` bridges them in:

- `termTheme()` reads those variables off `<html>` and returns an xterm theme
  object; every terminal is constructed with it, so new terminals match the
  active theme.
- Live terminals register with `trackTermTheme()` (and drop out with
  `untrackTermTheme()` on dispose). When the user switches theme, `settings.js`
  calls `refreshTermThemes()`, which pushes the new palette into every open
  terminal so they recolor in realtime.

When you add a theme, include the four `--term-*` variables in its block (the
console-host background uses `--term-bg` too, so the pane behind the canvas
matches).

## Internationalization (i18n)

`src/i18n/index.js` is a tiny dependency-free engine:

- Locales are registered in the `LOCALES` list. Each is
  `src/i18n/locales/<code>.js` exporting `{ meta: { code, name, dir }, strings }`.
- `t(key)` looks up the active locale, falling back to English (`BASE_LOCALE`),
  then the key itself — so a partial translation is safe to ship.
- `applyTranslations(root)` re-renders every translatable node. Elements opt in
  with attributes:
  - `data-i18n` → `textContent`
  - `data-i18n-html` → `innerHTML` (only for trusted markup that lives in the
    locale files, e.g. the empty-session hint)
  - `data-i18n-placeholder` → `placeholder`
  - `data-i18n-title` → `title`
  - `data-i18n-label` → option-group label
  - `data-i18n-aria-label` → accessible label

  Dynamic controls can use `setTranslatedText(element, key, params)` to bind text that updates on language changes. Named placeholders such as `{file}` accept literal values. Remove `element.dataset.i18n` when replacing a bound message with a raw error.

  Buttons that mix an icon with text wrap the text in a `<span data-i18n="…">`
  so the SVG/`<img>` is preserved.

**Add a language:**
1. Create `src/i18n/locales/<code>.js` (copy `en.js`, translate the values).
2. Add it to the `LOCALES` import list in `src/i18n/index.js`. The dropdown is
   built from that list, so no other wiring is needed.

**Add a translatable string:** add the key to `en.js` **and every other locale**,
then mark the element with the matching `data-i18n*` attribute. A missing key
falls back to English at runtime, but `npm test` enforces **full key parity** —
every locale must carry exactly the `en` key set (see [testing.md](testing.md)),
so adding a key to `en` alone fails `npm test`. Dynamic strings built in JS (e.g. the
commit-count button label) are not yet routed through `t()`; do that in the
owning module when needed. The [first-time onboarding](onboarding.md) (guided
tour, cheat sheet, hints) follows these same i18n and `localStorage` patterns.

> The i18n engine is loaded as an ES module by both the browser and Node's test
> runner; `src/i18n/package.json` (`{"type":"module"}`) marks the folder ESM for
> Node. The browser ignores it and the Electron main process never imports i18n,
> so runtime is unaffected.

The default theme is dark; it's used until the user changes it.

**Language is auto-detected on first run.** When no `ide.locale` is stored yet
(a fresh install on a device), `initSettings()` seeds it from the system
language via `pickLocale(navigator.languages)` — it matches each preferred
language tag's primary subtag (e.g. `tr-TR` → `tr`) against a registered locale
in order, and falls back to English when none of ours match. The detected pick
is written to `localStorage` immediately, so a later OS-language change won't
silently switch the app; the user can always override it in the dialog.
