# whatfrees

whatfrees gives a coding agent the context to decide what to delete to free disk space on a Linux or macOS machine: agent worktrees and their leftovers, package-manager caches with the bytes deleting really frees, Docker images, volumes and build cache, and other dev caches. It reads and prints; it deletes nothing. `docs/` is the docs site (whatfrees.wordswithagents.com), a separate Nuxt app on ViteHub Docs.

## Entries

- `whatfrees` (`src/index.ts`): the library API.
- `whatfrees/measure` (`src/measure.ts`, `src/measure/`): sizes on disk and the bytes deleting really frees.
- `whatfrees/sources` (`src/sources.ts`): the places that hold reclaimable space.
- `whatfrees/schema` (`src/schema.ts`): the shape of the output.
- `whatfrees` bin (`src/cli.ts`): the command line, built to `dist/cli.mjs`. It answers `--version` itself and imports `src/main.ts` for everything else, so `--version` stays under 80 ms; keep its imports lazy. Once stdout has taken the answer it ends through `process.execve` into `sh -c 'exit <code>'`: `process.exit` joins the libuv pool and every worker thread, and a read on a stalled mount held that for as long as the mount stalled. Nothing may rely on an `exit` listener.

Each source lives in its own file under `src/sources/` and imports `defineSource` and its types from `src/source.ts`, never from `src/sources.ts`, which imports every source to list them. `src/sources/process.ts` runs subprocesses with a timeout and a concurrency cap, and reads every process's working directory once for the `live` checks.

`src/scan.ts` runs the sources and builds the report, `src/command.ts` quotes every printed command and holds the allowlist of verbs, and `src/cache.ts` keeps sizes by path under a stamp, what sources learned that is slow to ask again (`git status` by the checkout's folder, index and HEAD; which `HEAD`s `rev-list` found unpushed, by the repository's remote tips, shallow file and grafts; which agent-root folders hold checkouts, by mtime; which repositories' Claude Code worktree folders discovery reached, through which roots, so a run replays and prunes only the records of those its roots reach), and records: the last entry each source reported per place. A file's stamp is its mtime with block and link counts; a tree's stamp comes from its source (folder mtimes, git index and HEAD, `.modules.yaml`), and a tree with no git stamp is walked again after a day. A reused size has `cached: true` and `bytes.measuredAt`; a sampled one (the pnpm store, 16 of 256 buckets) is `estimate`. Liveness (process cwds, recent changes) is never cached. `--exact` reads nothing from the cache and stores what it found; `--no-cache` neither reads nor writes it.

The default budget is 5 s, or 2 s (`WARM_BUDGET`) once the cache holds records; the CLI counts it from process start. Worktree places are read in rank order: never recorded first, then the oldest record, so cut runs rotate. Discovery gets 0.55 of the budget, counted from when its listing thread is up: starting the threads takes 0.2–0.7 s on a busy machine, so a fixed share left a 2 s run almost no reading. The time moves its deadline back, at most to 0.8 of the budget. `src/source-runner.ts` holds the deadline: a source still working 0.4 s past the budget is let go, and one without an answer shows its records. A place the budget didn't reach comes out as its last record with `checkedAt` and a dated evidence line, and a recorded `safe` comes out `ask`; with no record it stays `unchecked`. `whatfrees check` reads no facts and no records, so it always asks git again: a tracked file rewritten in place moves none of the stamps a scan watches.

The walker threads run in a child process (`createWalkHost` in `src/measure/index.ts` starts `src/measure/walk-host.ts`, which the package ships as its own entry). Node joins every worker thread before it exits, and a thread inside a read on a slow disk held exits 1–4 s past the report; `close` kills the child instead. The child also writes the cache (temp file, then rename), and the report waits for that write at most 0.5 s (`SAVE_MS`) past the deadline; the child finishes it after the scan exits. With no time to walk (`--budget 0`), there is no child and the cache isn't written: in process, a 1.2 MB write took 4 s at 73 % IO pressure. Git calls that answer for a whole repository (`cat-file`, `for-each-ref`, `rev-list`) go ahead of per-checkout `git status` in the git gate. A scan with a cache reads each repository's remote tips from its ref files (`src/sources/remote-tips.ts`), and asks `for-each-ref` only for a layout or a ref that reader doesn't list exactly as git does (reftable, a symlink, a malformed `packed-refs`, a name git would quote); `whatfrees check` and `--no-cache` always ask git.

The `build-output` source reads a big folder's mtimes for recent writes in a worker thread of its own (`src/sources/newest-write.ts`), not in the walk child: past 1000 entries read and 1000 more waiting, the calling thread hands the rest over, since a blocking read costs 7 µs a file against 35–70 µs for an async one and the thread costs 35–40 ms to start. It gives up on the thread at the source's activity cutoff and ends it unawaited, so a stalled read is left to the `execve` exit above.

## Rules

- **No backwards compatibility.** When a format, flag, name or behaviour changes, delete the old one in the same change: no alias, fallback, migration, redirect or deprecation period, and no comment, test or doc about what it used to be. Code that reads the user's installed framework version or another tool's current format is not compatibility code.
- whatfrees never deletes, modifies or moves user files. It only reads and prints commands for someone else to run. The one file it writes is its own cache. `test/package.test.ts` runs the packed bin on a fixture and fails if anything in it changes.
- Bytes are what the entry's command frees, never zeroed. When the command can't be pinned to exactly what was measured (another builder, daemon or cache root could answer it), keep the real bytes, mark the precision `upper-bound` or `lower-bound`, use verdict `ask`, and say why in the evidence. No entry is "context only".
- A source returns each command as words; whatfrees quotes them. A new verb goes in `ALLOWED_COMMANDS` and in `test/command.test.ts` in the same change.
- No runtime dependency besides `readerly`; `test/package.test.ts` fails on any other `dependencies` field.
- A change to an exported name or signature is a breaking change: put `!` in the commit title and delete the old name.
- `docs/` is a separate Nuxt app with its own style. The root lint and format skip it; its build and Vite Doctor check it.

## Easy to break

- The public API is the four entries in `vite.config.ts` (`pack.entry`). A new subpath needs an entry there and an `exports` entry in `package.json`; `test/package.test.ts` packs the package and loads every export from the build.
- `docs/STRUCTURE.md` lists every docs page with its kind, its word budget and what it holds. Read it before you add or move a page, and keep a fact on the one page that holds it.
- The docs pages (`docs/content`) quote flags, defaults, verdicts and fields from `src/`. A change to one changes those pages, and `pnpm lint:words` checks their wording.
- `doctor-baseline.json` records the strict Vite Doctor warnings that `src/` had when the docs site landed. `pnpm check:doctor` reports only findings absent from it, so fix a recorded one and regenerate the file with `--update-baseline`, never add to it.
- `whatfrees check` knows git checkouts and the agents' leftovers only. A path outside them is `ask`, so a page must not tell an agent to check a cache or an image.

## Quick checks

| Change                        | Command                                            |
| ----------------------------- | -------------------------------------------------- |
| One module                    | `pnpm test run test/<module>.test.ts`              |
| Lint and format changed files | `vp check --fix <files>`                           |
| Lint, format, types and words | `pnpm check`                                       |
| Unused files and exports      | `pnpm knip`                                        |
| Package contents and exports  | `pnpm build && pnpm test run test/package.test.ts` |
| Everything before a PR        | `pnpm ready`                                       |
| Docs site                     | `pnpm --filter whatfrees-docs build`               |
| Vite Doctor, strict           | `pnpm check:doctor`                                |

## Conventions

- Comments say why, never what.
- A `catch` that swallows an error says why in one line.
- A fallback needs a caller that produces that input.
- If a change contradicts a statement in a doc, fix that statement in the same commit. Docs describe the current state.
