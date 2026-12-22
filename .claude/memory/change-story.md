# Change story (animated diff)

The session Diff dialog's third mode, **Story**: one agent's change replayed as an animated diagram. Files appear, classes and functions grow into them, arrows draw in as connections are made, changed bodies glow yellow, removals fade red. It is there because developers increasingly don't read the code an agent wrote; they need to *see* what it built.

**Entry points.** The **Story** button in the dialog's Unified/Split toggle, or **right-click** on the session bar's **Diff** button (Windows/Linux), or **Force Click** on it (macOS, via the `session-force-click` event). Both open the dialog straight into Story and autoplay. Story is not remembered across opens: a plain click still opens the last text mode (`diffTextMode` in `renderer/sessions.js`).

## Pipeline

| File | Role |
|---|---|
| `src/main/change-story.js` | IPC `session-change-story(id)`. Gathers the session's changed files as `{path, before, after}` text: shared-tree sessions use the **same** `sessionEntries` as Diff/Commit (before = `HEAD:path`), so the story can't disagree with the diff; worktree sessions use `merge-base..working tree`. Hands them to the diagram worker. |
| `src/main/change-story-files.js` | **Pure.** `storyFileFromBlobs`: binary or >800 KB content is kept only as presence (`binary: true`), never parsed. |
| `src/main/diagram-worker.js` `story()` | Re-uses the Diagram panel's index of the disk (`build(repo)`, mtime-cached) for every *other* file, extracts the changed files twice (before text, after text), and builds two full graphs, so names resolve across files exactly as in the panel. Context always comes from the open project, even for a worktree session. |
| `src/main/change-story-lib.js` | **Pure.** `diffGraphs` (added/removed symbols, *modified* callables by whitespace-normalized body text, added/removed `imports/extends/implements/calls/instantiates` edges touching a changed file) and `buildStory` (the narrative order + the scene). |
| `src/renderer/shared/change-story-layout.js` | **Pure.** Card layout, `stateAt(story, k)`, camera framing, captions (i18n key + params). |
| `src/renderer/change-story/player.js` | DOM/SVG painter + playback. Lazily imported by `sessions.js` the first time Story is shown. |
| `src/styles/change-story.css` | All motion and colour. |

## Narrative order (`buildStory`)

Per changed file, in the order the agent first touched them (`s.edits` insertion order): the file step (`file-add`/`file-touch`/`file-remove`); each **added** symbol in source order, each followed immediately by the connections it makes; **modified** callables, same; any other new connection from the file (e.g. module-level imports); removed connections between surviving symbols; removed symbols **children first** (an edge that vanished with its endpoint is not its own step). Last: new edges *into* the change from untouched files. Capped at 400 steps / 220 nodes (`truncated` is reported in the summary line).

Only callables get `node-modify`; a class counts as changed through its members' steps. Hunks have no timestamps, so this is a logical order, not a literal replay of the agent's keystrokes.

## Rendering rules

- **State, not animation code.** `stateAt` returns `hidden | shown | new | changed | gone` for every node and edge after `k` steps; the player only sets `data-state`, CSS transitions do the motion. That is why scrubbing backwards and clicking a step in the list cost nothing.
- **Layout is final from the start.** Boxes for symbols that don't exist yet reserve their space and fade/scale in. Changed files fill up to three masonry columns; untouched files a connection reaches sit dimmed (dashed) in a column to the right, so most arrows read left to right. Methods are rows inside their class box.
- **Camera** follows each step (`stepFocus` → `frameRect`, zoom capped at 1.25×) and pulls back to fit-all at the end. Wheel/drag turns following off; **Fit** or Play turns it back on.
- Edges draw in by animating `stroke-dashoffset` from the measured path length (`--len`).

## Agents, one by one

The agent bar lists every non-archived session with a non-empty diff (`storyAgents()`). Picking one replays its story in place; **Play all agents** chains them, moving on after each finishes; **Go to agent** closes the dialog and selects that session. Clicking a step jumps to it, double-clicking a step or a box opens the file at that line. Keys: Space play/pause, ←/→ step.

Change detection itself (which edits count as a session's) is the [Per-session diff](architecture.md#per-session-diff) / [Tracking filesystem changes](architecture.md#tracking-filesystem-changes) machinery; this feature only reads it.
