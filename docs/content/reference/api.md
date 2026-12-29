---
title: JavaScript API
description: Use whatfrees from Node.js with scan, summarize, check, measure, defineSource, runSources and typed schema exports.
navigation.order: 3
icon: i-lucide-code
---

whatfrees is an ES module for Node.js 22.20 or later on Linux or macOS, with two runtime dependencies ([readerly](https://readerly.wordswithagents.com) and [whohosts](https://github.com/words-with-agents/whohosts)). Nothing here deletes or modifies user files. Only the cache and temporary snapshots of the hosts' thread databases are written.

```sh pm
pnpm add whatfrees
```

## Entries and exports

The package exports four entries plus `./package.json`.

| Entry | Values | Types |
| --- | --- | --- |
| `whatfrees` | `scan`, `summarize`, `check` | `ScanOptions`, `Summary`, `Reclaimable`, `DiskSummary`, `Report`, `Entry`, `Bytes`, `Disk`, `Unexplained`, `MapRow`, `MapReport`, `Skipped`, `Next`, `CheckResult`, `Verdict`, `Precision` |
| `whatfrees/measure` | `measure`, `diskUsage` | `Measured`, `MeasureOptions`, `Precision` |
| `whatfrees/sources` | `sources`, `defineSource`, `runSources`, `SkipSource`, `quote`, `isAllowed`, `ALLOWED_COMMANDS` | `Argv`, `Found`, `Platform`, `Recorded`, `Records`, `Source`, `SourceContext`, `RunOptions`, `RunResult` |
| `whatfrees/schema` | `REPORT_SCHEMA`, `CHECK_SCHEMA`, `MAP_SCHEMA` | `Report`, `Entry`, `Bytes`, `Disk`, `Unexplained`, `MapRow`, `MapReport`, `Skipped`, `Next`, `CheckResult`, `Verdict`, `Precision` |

## `scan`

Runs sources and returns a `Promise<Report>` ([JSON report](/reference/report)). Rejects on any other platform (`whatfrees runs on Linux and macOS, not <platform>.`) and throws `No source named <ids>.` for unknown `only` ids.

| Option | Type | Default | Meaning |
| --- | --- | --- | --- |
| `only` | `string[]` | all sources | Source ids to run |
| `roots` | `string[]` | none | Extra folders for `worktrees` and `build-output` |
| `budget` | `number` | `5`, or `2` with records | Seconds for the scan; `0` asks owners only |
| `startedAt` | `number` | now | `performance.now()` start time (CLI passes `0`) |
| `exact` | `boolean` | `false` | Ignore cache, walk to end, then write cache |
| `cache` | `boolean` | `true` | Enable cache reads and writes |
| `min` | `number` | `0` | Hide smaller entries (totals keep them; CLI passes `50MB`) |
| `all` | `boolean` | `false` | Keep entries `min` and `live` would hide |
| `sources` | `Source[]` | built-in `sources` | Custom sources to run instead |

```ts [scan.ts]
import { scan } from "whatfrees";

const report = await scan({ min: 10 * 1024 ** 2, budget: 2 });
console.log(report.totals, report.partial);
```

```text [Output]
{ safe: 138514432, orphan: 75554816, ask: 95432704, unsaved: 75563008 } false
```

## `summarize`

Reduces a `Report` to a `Summary` of counts and provable bounds without paths, entry ids, commands or text. It ignores `report.totals`. Pass `scan({ all: true })` to avoid hidden entries.

| Field / Rule | Meaning |
| --- | --- |
| `verdicts` | Per verdict: `{ entries, atLeast, atMost, estimated }`. `atLeast` sums `exact`, `owner`, `lower-bound`; `atMost` adds `upper-bound` and is `null` if estimates, lower bounds, unmeasured items or shared blocks (with other entries or incomplete report) leave no ceiling |
| `sources` | Splits the same counted places by source id, each with the same six verdicts. A place counts under the source of the entry that holds it, so a `build-output` folder inside a removed worktree counts under `worktrees`, and each verdict's sources add up to its figures. A source's `atMost` is `null` when one of its places has no ceiling, and then so is the verdict's. A source with no counted place is absent. |
| `nested`, `demoted`, `unplaced` | Counts of folded, demoted and pathless entries |
| `disks`, `complete`, `reasons` | `{ free, total, unexplained, partial? }[]` without paths; `complete` is `false` when `reasons` holds `partial`, `skipped`, `hidden` (`next` has `whatfrees --all`) or `mount` |
| Folding | Whole-tree removals (`rm -rf`, `git worktree remove`, guarded or bare) absorb inner entries with the strictest inner verdict; narrower commands (`make clean`) keep them separate and drop the outer lower bound. Same-path entries fold, including aliases resolved by the scan. |
| Dated and inspection | A `safe` entry that carries `checkedAt` counts as `ask`. Inspection-only entries (`ls -l`, `whatfrees check`, Ollama) add no bytes unless `then` cleans up, though verdicts still propagate. |
| Hidden entries | Hidden entries demote placed `safe` to `ask` and drop placed non-`live` lower bounds. |

```ts [summarize.ts]
import { scan, summarize } from "whatfrees";

const summary = summarize(await scan({ all: true }));
console.log(summary.verdicts.safe, summary.complete);
```

```text [Output]
{ entries: 3, atLeast: 138514432, atMost: 138514432, estimated: 0 } true
```

## `check`

Re-checks one path and returns a `Promise<CheckResult>`. Rejects on unsupported platforms. Check `verdict === "safe"` for automatic deletion because `deletable` is also `true` for `orphan`.

```ts [check.ts]
import { check } from "whatfrees";

const answer = await check("/home/you/.codex/worktrees/9f2c/app");
if (answer.verdict === "safe") console.log("go on");
```

```text [Output]
go on
```

## `measure`

Walks `paths` in parallel (`Promise<Measured[]>`) without following symlinks or crossing file systems. Aborting `signal` rejects the call. Use `diskUsage(path)` for `{ free, total }` in bytes.

| Option / Field | Default / Type | Meaning |
| --- | --- | --- |
| `deadlineMs` | none | Time budget; unfinished trees return `lower-bound` or `unmeasured` |
| `workers` | `4` | Walker threads (`0` runs in the calling thread) |
| `signal` | none | `AbortSignal` that rejects on abort |
| `Measured` | `{ path, frees, apparent, shared, precision, files, error? }` | `precision` is `exact`, `lower-bound`, `upper-bound` (macOS complete walks due to APFS clones) or `unmeasured`; `files` counts non-folders; `error` holds codes like `ENOENT` |

`~/app/node_modules` holds one file of 20 MiB and 16 files of 128 KiB hard-linked from the pnpm store.

```ts [measure.ts]
import { measure } from "whatfrees/measure";

const [tree] = await measure(["/home/you/app/node_modules"], { deadlineMs: 2000 });
console.log(tree.frees, tree.apparent, tree.shared, tree.precision);
```

```text [Output]
20979712 23076864 2097152 exact
```

## `defineSource`

Validates a custom `Source` for `scan({ sources })`. Invalid ids throw `Source id "<id>" must be lowercase words joined by "-".` Throw `new SkipSource("remote", message)` inside `entries` to skip with reason `remote`.

| Field / Helper | Meaning |
| --- | --- |
| `id`, `description`, `platforms` | Lowercase hyphenated id, description for `whatfrees sources`, and `["linux"]`, `["darwin"]` or both |
| `detect(ctx)`, `entries(ctx)` | Cheap check and sync/async finder returning `Found[]`; `ctx` holds `platform`, `home`, `env`, `roots`, `signal`, `deadline` |
| `Found` | Needs `what`, `verdict`, `command` (argv words checked against `ALLOWED_COMMANDS`; disallowed verbs throw `whatfrees doesn't print this command: <words>` and skip as `error`). Optional: `key` (defaults to `path`; missing both throws `Source <id> found "<what>" with no key.` and skips as `error`), `path`, `bytes` (omitted measures `path`), `precision`, `evidence`, `then`, `lastUsed` |
| `quote`, `isAllowed` | `quote(arg)` safely quotes shell words (spaces, `$(...)`); `isAllowed(argv)` checks against `ALLOWED_COMMANDS` |

```ts [source-print.ts]
import { scan } from "whatfrees";
import { defineSource } from "whatfrees/sources";

const scratch = defineSource({
  id: "scratch",
  description: "Folders named scratch in the project.",
  platforms: ["linux", "darwin"],
  detect: () => true,
  entries: () => [
    {
      what: "scratch folder",
      path: "/home/you/app/scratch",
      verdict: "ask",
      evidence: ["Nothing says what it is for."],
      command: ["rm", "-rf", "--", "/home/you/app/scratch"],
    },
  ],
});

const report = await scan({ sources: [scratch], min: 0 });
console.log(JSON.stringify(report, null, 2));
```

```json [Output]
{
  "schema": "whatfrees/report@1",
  "disk": [
    {
      "path": "/",
      "free": 111814565888,
      "total": 983040749568
    }
  ],
  "unexplained": [
    {
      "path": "/",
      "used": 851211644928,
      "explained": 4198400,
      "bytes": 851207446528
    }
  ],
  "totals": {
    "safe": 0,
    "orphan": 0,
    "ask": 4198400,
    "unsaved": 0
  },
  "skipped": [],
  "partial": false,
  "budget": {
    "ms": 5000,
    "spent": 167
  },
  "next": [
    {
      "command": "whatfrees check /home/you/app/scratch",
      "reason": "re-checks a path right before you delete it"
    }
  ],
  "entries": [
    {
      "id": "scratch:/home/you/app/scratch",
      "source": "scratch",
      "what": "scratch folder",
      "path": "/home/you/app/scratch",
      "bytes": {
        "frees": 4198400,
        "apparent": 4198400,
        "shared": 0,
        "precision": "exact"
      },
      "verdict": "ask",
      "evidence": [
        "Nothing says what it is for."
      ],
      "command": "rm -rf -- /home/you/app/scratch",
      "lastUsed": null
    }
  ]
}
```

## `runSources`

Runs `list` under one budget and resolves to `{ entries, skipped, partial }`. Pass `budgetMs`, `platform`, `home` and `env` in `options` (optional: `roots`, `cache`, `refresh`, `workers`, `start`). Calling `scan` wraps it to add totals, disk stats and filters.

```ts [run-sources.ts]
import { runSources, sources } from "whatfrees/sources";

const npm = sources.filter((source) => source.id === "npm");
const value = await runSources(npm, {
  budgetMs: 5000,
  platform: "linux",
  home: "/home/you",
  env: process.env,
});
console.log(JSON.stringify(value, null, 2));
```

```json [Output]
{
  "entries": [
    {
      "id": "npm:/home/you/.npm/_cacache",
      "source": "npm",
      "what": "npm cache",
      "path": "/home/you/.npm/_cacache",
      "bytes": {
        "frees": 25194496,
        "apparent": 25194496,
        "shared": 0,
        "precision": "exact"
      },
      "verdict": "safe",
      "evidence": [
        "npm downloads a package again when an install needs it."
      ],
      "command": "npm cache clean --force --cache /home/you/.npm",
      "lastUsed": "2026-11-17T12:49:19.352Z"
    }
  ],
  "skipped": [],
  "partial": false
}
```
