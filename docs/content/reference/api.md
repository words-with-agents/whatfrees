---
title: JavaScript API
description: scan, check, measure, defineSource and the report types, for programs that use whatfrees as a library.
navigation.order: 3
icon: i-lucide-code
---

whatfrees is an ES module for Node.js 22.20 or later on Linux or macOS. It has four entries.

| Import | Exports |
| --- | --- |
| `whatfrees` | `scan`, `check`, `ScanOptions` and every report type |
| `whatfrees/measure` | `measure`, `diskUsage` and their types |
| `whatfrees/sources` | `sources`, `defineSource`, `runSources`, `quote`, `isAllowed`, `ALLOWED_COMMANDS` and the source types |
| `whatfrees/schema` | `REPORT_SCHEMA`, `CHECK_SCHEMA` and the report types |

Nothing here deletes, moves or changes a file. `scan` writes only its own cache.

## scan

```ts
import { scan } from "whatfrees";

const report = await scan({ min: 10 * 1024 ** 2, budget: 2 });
console.log(report.totals, report.partial);
```

`scan(options?)` returns a `Report`. It rejects on Windows. See [the JSON report](/reference/report) for its shape.

| Option | Type | Default | Meaning |
| --- | --- | --- | --- |
| `only` | `string[]` | all sources | Source ids to run. An unknown id throws |
| `roots` | `string[]` | none | Extra folders for the `worktrees` source |
| `budget` | number | `5`, or `2` with records | Seconds for the whole scan. Once a run has left records, the default is `2`. With `0`, owners answer and nothing is walked |
| `startedAt` | number | now | The `performance.now()` time the budget counts from. The CLI passes `0`, the start of the process |
| `exact` | boolean | `false` | Walk every tree to the end and check every place again, reading nothing from the cache |
| `cache` | boolean | `true` | Read and write the cache |
| `min` | number | `0` | Leave out entries that free fewer bytes. The totals still count them. The command line passes 50 MB |
| `all` | boolean | `false` | Keep the entries `min` and `live` would leave out |
| `sources` | `Source[]` | the built-in ones | Sources to run instead |

The library's `min` defaults to `0`. The command line's `--min` defaults to 50 MB.

## summarize

```ts
import { scan, summarize } from "whatfrees";

const summary = summarize(await scan({ all: true }));
console.log(summary.verdicts.safe, summary.sources.worktrees?.safe, summary.complete);
```

`summarize(report)` reduces a `Report` to counts and sizes, with no path, entry id, command or text from it, so it is safe to log or send. It does not use `report.totals`, and it gives only bounds it can prove.

- An entry whose command removes its whole folder (`rm -rf` or `git worktree remove`, including commands guarded by `whatfrees check`) holds the entries inside it: they count once, and the folder takes the strictest verdict among them, so a `safe` folder with `unsaved` work inside is `unsaved`. A narrower command such as `make clean` is not known to remove what is inside, so the entries inside keep their own verdict and lower bound, and the outer entry counts no lower bound.
- Entries with the same path are folded the same way. Entries without a path count as they are.
- Entries with shared hard-linked blocks can free more together than the sum of each, so `atMost` is `null` for them when other entries exist or the report is incomplete. A finite `atMost` covers only the listed actions, not any omitted entries.
- When the report hides entries (`min`, or entries in use), a placed `safe` entry counts as `ask`, and only placed `live` entries can keep a lower bound: a hidden one inside another folder may be in use. Use `scan({ all: true })` to include entries the scan would otherwise hide.
- Paths are compared as written. Two spellings of one place, such as a symlink or a bind mount, are not seen as the same, so the summary can count both.

Each verdict (`safe`, `orphan`, `ask`, `unsaved`, `live`, `unchecked`) has `entries`, `atLeast`, `atMost` and `estimated`. `atLeast` is the bytes whose size is `exact`, `owner` or a `lower-bound`. `atMost` adds `upper-bound` sizes and is `null` when an estimate, a lower bound or an unmeasured entry leaves no ceiling. `estimated` holds the scaled-up samples. A `safe` entry with a `checkedAt` date counts as `ask`. Inspection-only entries, such as Ollama manifests and T3 Code databases, add no entries or bytes. Their verdict still applies if a whole-tree removal covers their path. An inspection followed by cleanup in `then` counts as a cleanup action.

`sources` splits the same counted places by source id, each with the same six verdicts. A place counts under the source of the entry that holds it, so a `build-output` folder inside a removed worktree counts under `worktrees`, and each verdict's sources add up to its figures. A source's `atMost` is `null` when one of its places has no ceiling, and then so is the verdict's. A source with no counted place is absent.

`complete` is `false` when `reasons` is not empty: `partial` (a source ran out of budget or a size is missing), `skipped` (a source has no entries), `hidden` (entries are left out of the report) or `mount` (a disk shows part of its file system, so paths can overlap in ways the report can't see). `disks` gives each disk's `free`, `total` and `unexplained` bytes without its path.

## check

```ts
import { check } from "whatfrees";

const answer = await check("/home/you/.codex/worktrees/9f2c/app");
if (answer.verdict === "safe") console.log("go on");
```

`check(path)` returns a `CheckResult`: `{ schema, path, exists, verdict, deletable, evidence }`. `deletable` is `true` only for `safe` and `orphan` on a path that exists. Check the `verdict` itself before automatic cleanup: an `orphan` still needs manual review. See [whatfrees check](/guide/check).

## measure

```ts
import { measure } from "whatfrees/measure";

const [tree] = await measure(["/home/you/app/node_modules"], { deadlineMs: 2000 });
console.log(tree.frees, tree.apparent, tree.shared, tree.precision);
```

`measure(paths, options?)` walks trees in parallel and returns one `Measured` per path. It doesn't follow symlinks or cross into another file system.

| Option | Default | Meaning |
| --- | --- | --- |
| `deadlineMs` | none | Time budget. A tree still being read comes back as a `lower-bound` |
| `workers` | `4` | Walker threads. `0` walks in the calling thread |
| `signal` | none | An `AbortSignal`. Aborting rejects the call |

A `Measured` has `path`, `frees`, `apparent`, `shared`, `precision`, `files` and, when the path couldn't be read, `error` with the code, such as `ENOENT`. Here `precision` is `exact`, `lower-bound`, `upper-bound` or `unmeasured`. A complete walk on macOS reports an `upper-bound`: APFS clones can share blocks even when there are no hard links. `files` counts everything that isn't a folder.

`diskUsage(path)` returns `{ free, total }` in bytes for the file system that holds `path`.

## Defining a source

A source is one place that holds space. Build it with `defineSource`, then pass it to `scan`.

```ts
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
```

| Field | Meaning |
| --- | --- |
| `id` | Lowercase words joined by `-`. Anything else throws |
| `description` | What it covers. `whatfrees sources` prints it |
| `platforms` | `"linux"`, `"darwin"` or both |
| `detect(ctx)` | Whether there is anything to look at. Keep it cheap: a file check or a `PATH` lookup |
| `entries(ctx)` | What it found, as `Found` items. May be async |

`ctx` holds `platform`, `home`, `env`, `roots`, a `signal` that aborts when the budget runs out, and a `deadline`. Stop work when the signal aborts.

A `Found` has `what`, `verdict` and `command`. It may also have `key`, `path`, `bytes`, `evidence`, `then` and `lastUsed`.

- Leave out `bytes` and whatfrees measures `path`. Pass `bytes` when the owner already knows the size.
- `command` is the words of a command, verb first. whatfrees quotes them. A command whose verb isn't in `ALLOWED_COMMANDS` throws, and the source is skipped with `reason: "error"`.
- `key` is unique within the source. It defaults to `path`. The entry's id is `<source id>:<key>`.

Ask the owner first. Run subprocesses with a timeout and pass them `ctx.signal`. Never delete in a source.

### runSources

`runSources(list, options)` runs sources under one budget and returns `{ entries, skipped, partial }`. `options` needs `budgetMs`, `platform`, `home` and `env`. `scan` builds on it and adds the totals, the disk and the filters.

## Types

`whatfrees` exports `Summary`, `Reclaimable` and `DiskSummary`. `whatfrees` and `whatfrees/schema` export `Report`, `Entry`, `Bytes`, `Disk`, `Skipped`, `Next`, `CheckResult`, `Verdict` and `Precision`. `whatfrees/schema` also exports the two schema ids as constants.

```ts
import { CHECK_SCHEMA, REPORT_SCHEMA, type Report } from "whatfrees/schema";

function isReport(value: { schema?: string }): value is Report {
  return value.schema === REPORT_SCHEMA;
}
```
