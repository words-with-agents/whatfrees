---
title: JSON report
description: The whatfrees/report@1 document that whatfrees --json prints, field by field.
navigation.order: 2
icon: i-lucide-braces
---

`whatfrees --json` prints one JSON document. Its `schema` is `whatfrees/report@1`. The number changes only when a field changes meaning or goes away. New optional fields can appear without a new number, so ignore fields you don't know.

The types are in `whatfrees/schema`. See [the JavaScript API](/reference/api#types).

## An example

This report has two entries, cut to fit.

```json
{
  "schema": "whatfrees/report@1",
  "disk": [
    {
      "path": "/",
      "free": 190215979008,
      "total": 983040749568
    }
  ],
  "unexplained": [
    {
      "path": "/",
      "used": 790246346752,
      "explained": 3328599654,
      "bytes": 786917747098
    }
  ],
  "totals": {
    "safe": 21016576,
    "orphan": 30019584,
    "ask": 5005312,
    "unsaved": 11534336
  },
  "skipped": [],
  "partial": false,
  "budget": {
    "ms": 5000,
    "spent": 122
  },
  "next": [
    {
      "command": "whatfrees --all",
      "reason": "2 entries hidden: in use or under the minimum"
    }
  ],
  "entries": [
    {
      "id": "worktrees:/home/you/.codex/worktrees/bb03/app",
      "source": "worktrees",
      "what": "Codex worktree of a repository that is gone",
      "path": "/home/you/.codex/worktrees/bb03/app",
      "bytes": {
        "frees": 30019584,
        "apparent": 30019584,
        "shared": 0,
        "precision": "exact"
      },
      "verdict": "orphan",
      "evidence": [
        "Its repository no longer knows it: /home/you/app/.git/worktrees/app3 is gone, so git can't tell what it holds."
      ],
      "command": "rm -rf -- /home/you/.codex/worktrees/bb03/app",
      "lastUsed": "2026-11-26T05:57:39.494Z"
    },
    {
      "id": "worktrees:/home/you/.codex/worktrees/9f2c/app",
      "source": "worktrees",
      "what": "Codex worktree of app on fix-queue",
      "path": "/home/you/.codex/worktrees/9f2c/app",
      "bytes": {
        "frees": 21016576,
        "apparent": 21016576,
        "shared": 0,
        "precision": "exact"
      },
      "verdict": "safe",
      "evidence": [
        "Clean, pushed and untouched for 9 days."
      ],
      "command": "git -C /home/you/app worktree remove /home/you/.codex/worktrees/9f2c/app",
      "lastUsed": "2026-11-26T05:57:39.494Z"
    }
  ]
}
```

## Report

| Field | Type | Meaning |
| --- | --- | --- |
| `schema` | `"whatfrees/report@1"` | The document's version |
| `disk` | `Disk[]` | One item per file system among `/`, your home folder and each `--root` |
| `unexplained` | `Unexplained[]` | One item per item of `disk`, in the same order: how much of its used space the entries explain |
| `totals` | `{ safe, orphan, ask, unsaved }` | Sums of `bytes.frees` for the `safe`, `orphan`, `ask` and `unsaved` entries, before `--min` hides any entry. Dated `safe` entries are left out, as are Ollama models: their command only inspects a manifest. These can mix bounds and owner estimates, and entries can overlap: a project's `node_modules` is also part of the project's folder. Deleting everything can free less than the sum |
| `skipped` | `Skipped[]` | Sources that have nothing in the report, and why |
| `partial` | boolean | `true` when a source or a walk didn't finish, so some bytes are lower bounds or missing |
| `budget` | `{ ms, spent }` | The budget in milliseconds, `null` with `--exact`, and the time spent |
| `next` | `Next[]` | Commands worth running next |
| `entries` | `Entry[]` | The things that can go, biggest `bytes.frees` first |

### Disk

| Field | Meaning |
| --- | --- |
| `path` | The root where the file system is mounted |
| `free` | Bytes an unprivileged process may still write |
| `total` | Bytes the file system holds |

### Unexplained

| Field | Meaning |
| --- | --- |
| `path` | The disk's `path` |
| `used` | Bytes in use on the file system, as `df` counts them |
| `explained` | `bytes.apparent` of entries whose bytes live under their paths on this file system. Overlapping paths on the same file system count once. Entries without paths, such as Docker images, and Ollama entries whose bytes describe model blobs rather than their manifests do not count |
| `bytes` | `used` minus `explained`, at least 0. When the top-level `report.partial` is `true`, sizes cut short can make this gap look larger |
| `partial` | `true` when the disk is a bind mount, subvolume or subtree of its file system, or has that file system mounted again under it. `used` counts the whole file system, so `bytes` may include space outside this mount; `whatfrees` suggests no map and keeps none for it. Absent otherwise |
| `largest` | `MapRow[]`: the five biggest rows of a `whatfrees map` of this disk where the space spreads out: no row under one holds over half of it, and none is under another. Only while that map is under a day old |
| `mappedAt` | ISO 8601 time of that map |

### Skipped

| Field | Meaning |
| --- | --- |
| `source` | The source id |
| `reason` | `budget` when the time ran out before it answered, `error` when it failed, `remote` when its data is on another machine |
| `message` | Why it failed or was skipped. Only with `error` and `remote` |

### Next

| Field | Meaning |
| --- | --- |
| `command` | A command to run, such as `whatfrees --budget 10` |
| `reason` | Why it helps |

## Entry

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | `<source>:<path or name>`. Stable across runs |
| `source` | string | The id of the source that found it |
| `what` | string | What it is, in a few words |
| `path` | string | The absolute path. Left out when the thing has none, as a Docker image |
| `bytes` | `Bytes` | What deleting it frees. See below |
| `verdict` | string | One of the [six verdicts](/guide/verdicts) |
| `evidence` | string[] | The facts behind the verdict, one short sentence each |
| `command` | string | A POSIX shell command, its arguments quoted. It may join several commands with `&&`, each one whatfrees prints on its own too, and may start with `sudo`. whatfrees never runs it |
| `then` | string | A command to run after `command` for the bytes to come back. Optional |
| `lastUsed` | string or `null` | An ISO 8601 time, or `null` when unknown |
| `cached` | `true` | The size came from the size cache. Optional |
| `checkedAt` | string | An ISO 8601 time. Set when the verdict comes from an earlier run's check: because the budget ran out, when a record that was `safe` comes out `ask`, or because a worktree's clean `git status` still holds, when `safe` means clean when `git status` last ran. The evidence dates it. Optional |

The text report hides entries that are `live` without `checkedAt`, and entries that free less than `--min`. A dated `live` entry is not known to be in use now. The JSON report applies the same filter. Pass `--all` for both.

## Bytes

| Field | Meaning |
| --- | --- |
| `frees` | What deleting it frees: blocks that no hard link outside it keeps |
| `apparent` | What it takes on disk, as `du` counts it. Always `frees + shared` |
| `shared` | Hard-linked bytes that stay because a link outside it keeps them |
| `precision` | How far to trust the numbers |
| `measuredAt` | When a cached size was measured, as an ISO 8601 timestamp. Optional |

### Precision

| Value | Meaning |
| --- | --- |
| `exact` | The whole tree was read |
| `lower-bound` | The budget or an unreadable folder cut the walk short. The real number is at least this |
| `upper-bound` | Part of it may be shared and wasn't checked. The real number is at most this |
| `owner` | The tool that owns it reported the size, such as Docker |
| `estimate` | A sample of the tree was read and scaled up, such as 16 of the pnpm store's 256 content folders. The evidence says how many. `--exact` reads all of it |
| `unmeasured` | Nothing was read in time. All three numbers are `0` |

The text report prints a lower bound as `≥4.2 GB`, an upper bound as `≤4.2 GB`, an estimate as `~4.2 GB`, and an unmeasured entry as `unmeasured`.

## Other documents

Three more commands print JSON of their own.

| Command | `schema` | Shape |
| --- | --- | --- |
| `whatfrees check <path> --json` | `whatfrees/check@1` | See [whatfrees check](/guide/check#json) |
| `whatfrees sources --json` | `whatfrees/sources@1` | `{ schema, sources: [{ id, platforms, description }] }` |
| `whatfrees map [<path>] --json` | `whatfrees/map@1` | See below |

### whatfrees/map@1

| Field | Meaning |
| --- | --- |
| `path` | The folder mapped. The walk stays on its file system |
| `used` | Bytes in use on that file system |
| `explained` | Bytes the entries on it take, as in `unexplained` |
| `mapped` | Bytes the walk counted under `path` outside every entry |
| `unreadable` | `{ bytes, folders, paths }`: what only root can read. `folders` counts the folders whose listing was refused and `paths` names the first ten, shallowest first. `bytes` is `used` minus `explained` and `mapped`, which also holds what the file system keeps for itself, or `null` when the walk covers only part of the file system's usage |
| `rows` | `MapRow[]` in the order the text prints them |
| `mappedAt` | ISO 8601 time of the walk |
| `ms` | Milliseconds the walk took |

A `MapRow` is `{ path, bytes, kind, depth }`: `kind` is `folder` or `file`, and `depth` is 0 for what sits right under `path`, 1 a level deeper, and so on. Each level lists its five biggest over `--min`, and the next level opens under the one that holds over half of its parent. A row is not an entry: it has no verdict or command.

A failure prints `{ schema, status, error }` in place of the document, with the exit code of the failure.
