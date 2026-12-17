---
title: JavaScript API
description: Use whatfrees from Node.js with scan, summarize, check, measure, defineSource, runSources and typed schema exports.
navigation.order: 3
icon: i-lucide-code
---

whatfrees is an ES module for Node.js 22.20 or later on Linux or macOS, with one runtime dependency (`readerly`). Nothing here deletes or modifies user files; `scan` writes only its cache and temporary T3 Code snapshots.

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

```ts [schema.ts]
const value = { ...(await import("whatfrees/schema")) };
console.log(JSON.stringify(value, null, 2));
```

```json [Output]
{
  "CHECK_SCHEMA": "whatfrees/check@1",
  "MAP_SCHEMA": "whatfrees/map@1",
  "REPORT_SCHEMA": "whatfrees/report@1"
}
```

## `scan`

Runs sources and returns a `Promise<Report>` ([JSON report](/reference/report)). Rejects on Windows (`whatfrees runs on Linux and macOS, not <platform>.`) and throws `No source named <ids>.` for unknown `only` ids.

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

Reduces a `Report` to a `Summary` of counts and provable bounds without paths, ids, commands or text. It ignores `report.totals`. Pass `scan({ all: true })` to avoid hidden entries.

| Field / Rule | Meaning |
| --- | --- |
| `verdicts` | Per verdict: `{ entries, atLeast, atMost, estimated }`. `atLeast` sums `exact`, `owner`, `lower-bound`; `atMost` adds `upper-bound` and is `null` if estimates, lower bounds, unmeasured items or shared blocks (with other entries or incomplete report) leave no ceiling |
| `nested`, `demoted`, `unplaced` | Counts of folded, demoted and pathless entries |
| `disks`, `complete`, `reasons` | `{ free, total, unexplained, partial? }[]` without paths; `complete` is `false` when `reasons` holds `partial`, `skipped`, `hidden` (`next` has `whatfrees --all`) or `mount` |
| Folding | Whole-tree removals (`rm -rf`, `git worktree remove`, guarded or bare) absorb inner entries with the strictest inner verdict; narrower commands (`make clean`) keep them separate and drop the outer lower bound. Same-path entries fold; paths compare as written. Dated `safe` counts as `ask`; inspection-only entries (`ls -l`, `whatfrees check`, Ollama) add no bytes unless `then` cleans up (verdicts still propagate); hidden entries demote placed `safe` to `ask` and drop non-`live` lower bounds |

```ts [summarize.ts]
import { scan, summarize } from "whatfrees";

const value = summarize(await scan({ all: true }));
console.log(JSON.stringify(value, null, 2));
```

```json [Output]
{
  "verdicts": {
    "safe": {
      "entries": 3,
      "atLeast": 138514432,
      "atMost": 138514432,
      "estimated": 0
    },
    "orphan": {
      "entries": 3,
      "atLeast": 75554816,
      "atMost": 75554816,
      "estimated": 0
    },
    "ask": {
      "entries": 2,
      "atLeast": 62922752,
      "atMost": null,
      "estimated": 32505856
    },
    "unchecked": {
      "entries": 0,
      "atLeast": 0,
      "atMost": 0,
      "estimated": 0
    },
    "unsaved": {
      "entries": 0,
      "atLeast": 0,
      "atMost": 0,
      "estimated": 0
    },
    "live": {
      "entries": 1,
      "atLeast": 83902464,
      "atMost": 83902464,
      "estimated": 0
    }
  },
  "nested": 0,
  "demoted": 0,
  "unplaced": 0,
  "disks": [
    {
      "free": 111822270464,
      "total": 983040749568,
      "unexplained": 850732814336
    }
  ],
  "complete": true,
  "reasons": []
}
```

## `check`

Re-checks one path and returns a `Promise<CheckResult>`. Rejects on unsupported platforms. Check `verdict === "safe"` for automatic deletion because `deletable` is also `true` for `orphan`.

```ts [check.ts]
import { check } from "whatfrees";

const value = await check("/home/you/.codex/worktrees/56bb/app");
console.log(JSON.stringify(value, null, 2));
```

```json [Output]
{
  "schema": "whatfrees/check@1",
  "path": "/home/you/.codex/worktrees/56bb/app",
  "exists": true,
  "verdict": "unsaved",
  "deletable": false,
  "evidence": [
    "git status lists 2 changed or untracked: a.txt, big.bin."
  ]
}
```

## `measure`

Walks `paths` in parallel (`Promise<Measured[]>`) without following symlinks or crossing file systems. Aborting `signal` rejects the call. Use `diskUsage(path)` for `{ free, total }` in bytes.

| Option / Field | Default / Type | Meaning |
| --- | --- | --- |
| `deadlineMs` | none | Time budget; unfinished trees return `lower-bound` |
| `workers` | `4` | Walker threads (`0` runs in the calling thread) |
| `signal` | none | `AbortSignal` that rejects on abort |
| `Measured` | `{ path, frees, apparent, shared, precision, files, error? }` | `precision` is `exact`, `lower-bound`, `upper-bound` (macOS complete walks due to APFS clones) or `unmeasured`; `files` counts non-folders; `error` holds codes like `ENOENT` |

```ts [measure.ts]
import { measure } from "whatfrees/measure";

const value = await measure(["/home/you/app/node_modules", "/home/you/.local/share/pnpm/store"]);
console.log(JSON.stringify(value, null, 2));
```

```json [Output]
[
  {
    "path": "/home/you/app/node_modules",
    "frees": 20983808,
    "apparent": 23080960,
    "shared": 2097152,
    "precision": "exact",
    "files": 17
  },
  {
    "path": "/home/you/.local/share/pnpm/store",
    "frees": 32518144,
    "apparent": 34615296,
    "shared": 2097152,
    "precision": "exact",
    "files": 256
  }
]
```

## `defineSource`

Validates a custom `Source` for `scan({ sources })`. Invalid ids throw `Source id "<id>" must be lowercase words joined by "-".` Throw `new SkipSource("remote", message)` inside `entries` to skip with reason `remote`.

| Field / Helper | Meaning |
| --- | --- |
| `id`, `description`, `platforms` | Lowercase hyphenated id, description for `whatfrees sources`, and `["linux"]`, `["darwin"]` or both |
| `detect(ctx)`, `entries(ctx)` | Cheap check and sync/async finder returning `Found[]`; `ctx` holds `platform`, `home`, `env`, `roots`, `signal`, `deadline` |
| `Found` | Needs `what`, `verdict`, `command` (argv words checked against `ALLOWED_COMMANDS`; disallowed verbs throw `whatfrees doesn't print this command: <words>` and skip as `error`). Optional: `key` (defaults to `path`; missing both throws `Source <id> found "<what>" with no key.`), `path`, `bytes` (omitted measures `path`), `precision`, `evidence`, `then`, `lastUsed` |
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
