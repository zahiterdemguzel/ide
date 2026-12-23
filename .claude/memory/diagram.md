# Diagram panel

A center-area overlay (opened from the `#diagram-btn` toolbar button, exactly like the [browser](architecture.md#browser-panel)) that shows the open project as **a map of named parts**, with a sidebar that explains the selection in words.

**Who it is for.** Someone building with agents who does not read the code but is happy to look at a picture of it. That decides everything: no classes, call graphs, UML or graph-theory switches; parts, plain sentences, and things to act on. (An earlier version had five diagram types and eight "passes"; it was correct and nobody could read it. Don't grow it back.)

It answers three questions: *what is this made of and how does it work together* (map + walkthroughs), *what did the agents just change* (badges, live glow), *is anything getting messy* ("Worth a look", with a button that hands the fix to an agent).

## Files

| File | Role |
|---|---|
| `src/main/diagram.js` | Main-side proxy: spawns the worker, correlates calls, registers `diagram-build`, `diagram-map`, `diagram-explain`. |
| `src/main/diagram-explain.js` | IO for the AI plan: README, the model call, the saved plan. |
| `src/main/diagram-worker.js` | Worker thread: grammars, file walk, per-file parse cache, and the calls into the pure modules below. Also serves `story` for the [Change story](change-story.md). |
| `src/main/diagram-extract.js` | **Pure.** Per-language queries, capture→symbol mapping, the GDScript scanner, `extractOutline`. |
| `src/main/diagram-comments.js` | **Pure.** Descriptions already written in the project: opening comments, comments above functions/classes, docstrings, README introductions. |
| `src/main/diagram-lib.js` | **Pure.** Records → the complete graph (`buildGraph`). Shared with the Change story. |
| `src/main/diagram-map.js` | **Pure.** Graph → per-file facts → parts → one level's cards and arrows. |
| `src/main/diagram-plan.js` | **Pure.** The request to the model and the validation of its answer. |
| `src/main/diagram-findings.js` | **Pure.** "Worth a look". |
| `src/main/diagram-layout.js` | **Pure.** Card positions and arrow routes. |
| `src/renderer/viewer/diagram/` | `index.js` (state, input, live refresh), `canvas.js` (cards + arrows), `sidebar.js` (words), `viewport.js` (pan/zoom). |
| `src/renderer/shared/diagram-view.js` | **Pure.** Viewport math, search, change marks, the requests sent to agents. |

`diagram-build` is the only call that reads source; `diagram-map` works from the index in the worker's memory (and builds first if the worker forgot it). Builds are coalesced; a `force` in a burst is sticky.

## Parts

With no plan, `topLevelParts` groups by folder: start at the common folder, keep opening the biggest group until there are about 7, so a project that lives in `src/` shows what is *inside* src. Flat folders split on filename prefix (`diagram-*`). Tests are always one part and never draw arrows into the code. Opening a part (`openGroup`) uses the same rules until ≤ 12 files are left, then shows files; it always makes progress. No level exceeds 12 cards.

## Descriptions without AI

The map must explain a project **without spending tokens**; the AI plan below is an optional extra, and its box sits last in the sidebar for that reason. `diagram-comments.js` reads what is already written, during the normal scan:

- **File:** the comment before its first line of code (below the imports too, if a blank line or a `--- banner ---` separates it from the code), else the comment on the symbol the file is named after.
- **Function/class:** the comment directly above it, or its Python docstring.
- **Folder:** its README's first paragraph, else `package.json` `description`, else the comment of its lead file (`index`, `main`, or the one named like the folder), unless that only says it is an entry point. A prefix group (`diagram-*`) uses the file named exactly like the prefix.
- **Project:** the root README's introduction.

Only the first sentence is shown, in the language it was written in. Licences, linter switches, generated-file notices, commented-out code and a comment glued to a single import are skipped: **a wrong description is worse than none**, and without one a card lists what it contains. When there is a plan, its sentences win for the top-level parts; everything below still uses comments.

## The AI plan

**Explain my project** asks the user's AI for part names, one sentence each, words for the arrows, and 3–4 "what happens when…" walkthroughs. Rules:

- **Only on a click.** It spends the user's allowance. Never run it automatically.
- **Sends file names, function names and the start of the README, never file contents.** The sidebar promises exactly this; change `buildPlanPrompt` and the `diagram.explain.privacy` string together.
- **The model describes, the code proves.** Arrows come from the graph. A link only the plan claims (a network call, IPC) is drawn dashed (`inferred`); a label pointing against the code's direction makes a two-headed arrow. Parts matching no real file are dropped by `parsePlan`.
- Claude first (API, then CLI), else the commit-message model if one was picked (not `auto`: it can be a tiny local model).
- Saved per project (not per worktree) in the app's data folder, `project-maps/<sha1 of path>.json`; nothing is written to the repo. Files added later join the part that owns their neighbours, and the sidebar says how many files the plan has missed.

## Arrows have to be true

`buildGraph` resolves a name: **same file → a file this one imports → globally unique → same folder**, and an ambiguous name resolves to nothing. For **calls and `new`**, the last two are guesses and are refused in JS/TS/Python, where a name has to be imported (exception: plain calls from a file with no imports at all, i.e. a classic `<script>`). Without that, every `map.get()` pointed at the one class defining `get()`, and unrelated processes looked tightly coupled. In the other languages, `COMMON_METHOD_NAMES` never link files by themselves.

Imports understand `@/` and `~/` root aliases, `./x.js` meaning `x.ts`, Python dotted/relative modules, C++ include folders and Godot `res://`. `import('…')` is marked `lazy`: a connection, but not part of a circle.

At most ~1.4 arrows per card are drawn (labelled ones and each card's strongest first); the status line counts the rest and the sidebar lists all of them.

## Layout

A grid with arrows routed only through the corridors between cards, so none can cross a card (a test checks this on random graphs). ELK was tried and dropped: it turned a chain of 10 parts into a 2000px ladder. Placement ignores link strength, so cards don't move while an agent edits. `CARD_SIZE` lives only in `diagram-layout.js`; the renderer uses the sizes it is handed.

## Staying current

While open, `tree-changed` makes the touched cards glow at once and re-indexes after a 1.2 s pause, keeping camera and selection. "Changed" badges are `git status` against the last commit.

## Languages

Parsed with tree-sitter wasm (`web-tree-sitter` + `@repomix/tree-sitter-wasms`; the older `tree-sitter-wasms` package has dylink metadata the runtime rejects): JavaScript, TypeScript, TSX, Python, Java, C#, C/C++. **GDScript** has no wasm grammar, so `extractGdscript` is a hand-written line scanner. Everything in `OUTLINE_EXTS` (Go, Rust, HTML, CSS, Vue, …) is shown as files; only web files also say what they load. When unparsed languages are a quarter of the project, the status line says arrows are missing.

Queries are hand-written because each grammar's `tags.scm` says nothing about inheritance. `@call.method` (`x.foo()`) may only resolve to a method, never a free function. C# base lists are split into class/interfaces by the `I[A-Z]` convention.

To add a language: a row in `LANG_BY_EXT`, a query in `QUERIES`, the grammar allowed in `package.json` `build.files`, and a sample row in `test/diagram-extract.test.js`, which runs the *real* grammar.

## Gotchas

- Reachable only through `center.js`'s lazy `importers` map. `index.js` imports `center.js` and `sessions.js` **dynamically** for the same reason.
- Agent requests always start a **new session**, so they can't land in the middle of another agent's work. They are written in English whatever the UI language.
- Findings are measured, never model-generated. Keep the thresholds generous: a list that cries wolf stops being read.
