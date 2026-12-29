---
title: JSON report
description: Field reference for whatfrees/report@1, check@1, map@1, sources@1, failure documents and all six precision values.
navigation.order: 2
icon: i-lucide-braces
---

Pass `--json` to get one JSON document with a versioned `schema` id (TypeScript types are in [`whatfrees/schema`](/reference/api#entries-and-exports)). The schema number changes only when a field changes meaning or disappears; ignore unknown optional fields. `--json` applies the same `--min` and `live` filters as text output (`--all` lifts both).

```sh
npx whatfrees --json
```

```json [Output]
{
  "schema": "whatfrees/report@1",
  "disk": [
    {
      "path": "/",
      "free": 111815114752,
      "total": 983040749568
    }
  ],
  "unexplained": [
    {
      "path": "/",
      "used": 851211096064,
      "explained": 471121920,
      "bytes": 850739974144
    }
  ],
  "totals": {
    "safe": 138514432,
    "orphan": 75554816,
    "ask": 95432704,
    "unsaved": 75563008
  },
  "skipped": [],
  "partial": false,
  "budget": {
    "ms": 5000,
    "spent": 499
  },
  "next": [
    {
      "command": "whatfrees --all",
      "reason": "10 entries hidden: in use or under the minimum"
    },
    {
      "command": "whatfrees map /",
      "reason": "no entry explains 792 GB used on /; map lists the largest folders no source owns"
    },
    {
      "command": "whatfrees check /home/you/.codex/worktrees/9f2c/app",
      "reason": "re-checks a path right before you delete it"
    }
  ],
  "entries": [
    {
      "id": "worktrees:/home/you/.codex/worktrees/9f2c/app",
      "source": "worktrees",
      "what": "Codex worktree of app on fix-queue",
      "path": "/home/you/.codex/worktrees/9f2c/app",
      "bytes": {
        "frees": 100700160,
        "apparent": 100700160,
        "shared": 0,
        "precision": "exact"
      },
      "verdict": "safe",
      "evidence": [
        "Clean, pushed and untouched for 9 days."
      ],
      "command": "whatfrees check --require=safe /home/you/.codex/worktrees/9f2c/app && git -C /home/you/app worktree remove /home/you/.codex/worktrees/9f2c/app",
      "lastUsed": "2026-12-08T12:49:17.252Z"
    },
    {
      "id": "worktrees:/home/you/.codex/worktrees/56bb/app",
      "source": "worktrees",
      "what": "Codex worktree of app on wip",
      "path": "/home/you/.codex/worktrees/56bb/app",
      "bytes": {
        "frees": 75530240,
        "apparent": 75530240,
        "shared": 0,
        "precision": "exact"
      },
      "verdict": "unsaved",
      "evidence": [
        "git status lists 2 changed or untracked: a.txt, big.bin."
      ],
      "command": "whatfrees check /home/you/.codex/worktrees/56bb/app",
      "lastUsed": "2026-12-08T12:49:17.315Z"
    },
    {
      "id": "worktrees:/home/you/.codex/worktrees/bb03/app",
      "source": "worktrees",
      "what": "Codex worktree of a repository that is gone",
      "path": "/home/you/.codex/worktrees/bb03/app",
      "bytes": {
        "frees": 67145728,
        "apparent": 67145728,
        "shared": 0,
        "precision": "exact"
      },
      "verdict": "orphan",
      "evidence": [
        "Its repository no longer knows it: /home/you/app/.git/worktrees/app4 is gone, so git can't tell what it holds."
      ],
      "command": "whatfrees check --require=orphan /home/you/.codex/worktrees/bb03/app && rm -rf -- /home/you/.codex/worktrees/bb03/app",
      "lastUsed": "2026-12-08T12:49:17.357Z"
    },
    {
      "id": "tmp:/tmp/build-4f1a",
      "source": "tmp",
      "what": "Old temp folder",
      "path": "/tmp/build-4f1a",
      "bytes": {
        "frees": 62918656,
        "apparent": 62918656,
        "shared": 0,
        "precision": "exact"
      },
      "verdict": "ask",
      "evidence": [
        "Untouched for 10 days; no process works in it.",
        "Some tools keep state in the temp folder, so look at it before you delete it."
      ],
      "command": "rm -rf -- /tmp/build-4f1a",
      "lastUsed": "2026-12-07T12:49:19.579Z"
    }
  ]
}
```

## `whatfrees/report@1`

| Field | Type | Meaning |
| --- | --- | --- |
| `schema` | `"whatfrees/report@1"` | Document schema version |
| `disk` | `Disk[]` | One item per file system among `/`, `~` and each `--root`: `{ path, free, total }` (`free` is bytes an unprivileged process may write) |
| `aliases` | `Record<string, string>` | When two visible paths overlap through a mount or linked parent, the alternate path and its spelling under the first folder. |
| `unexplained` | `Unexplained[]` | One item per `disk` in order: `{ path, used, explained, bytes, partial?, largest?, mappedAt? }` (`used` from `df`; `explained` sums `apparent` of non-Ollama entries with paths on this disk, counting overlaps once; `bytes` is `max(0, used - explained)`; `partial: true` on bind mounts, subvolumes, subtrees, or a file system mounted again under itself; `largest` and `mappedAt` require a [matching cached map](/guide/map) at most 24 hours old and no `--exact`) |
| `totals` | `{ safe, orphan, ask, unsaved }` | Sums of `bytes.frees` before `--min`, excluding `safe` entries that carry `checkedAt`, `live`, `unchecked` and Ollama entries; may mix bounds and overlap |
| `skipped` | `Skipped[]` | Sources that gave no answer: `{ source, reason, message? }`, where `reason` is `budget`, `error` or `remote` (`message` only with `error` or `remote`) |
| `partial` | `boolean` | `true` when a source timed out or any size is `lower-bound` or `unmeasured` |
| `budget` | `{ ms, spent }` | Time budget in milliseconds (`null` with `--exact`) and milliseconds spent |
| `next` | `Next[]` | Follow-up commands: `{ command, reason }` |
| `entries` | `Entry[]` | Entries sorted biggest `bytes.frees` first; hides fresh `live` (no `checkedAt`) and entries below `--min` unless `--all` is set |

### `Entry`

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | `string` | Stable `<source>:<key>` identifier |
| `source` | `string` | Source id |
| `what` | `string` | Short label |
| `path` | `string?` | Absolute path; absent for pathless items such as Docker images |
| `bytes` | `Bytes` | `{ frees, apparent, shared, precision, measuredAt? }` ([What deleting frees](/guide/sizes)); `measuredAt` is the ISO 8601 time a cached size was measured |
| `verdict` | `Verdict` | One of the [six verdicts](/guide/verdicts) |
| `evidence` | `string[]` | One short sentence per fact |
| `command` | `string` | Quoted POSIX command; may chain with `&&` or start with `sudo` |
| `then` | `string?` | Optional follow-up command to run after `command` |
| `lastUsed` | `string \| null` | ISO 8601 timestamp or `null` |
| `cached` | `true?` | Set when `bytes` came from the size cache |
| `checkedAt` | `string?` | ISO 8601 time of an earlier check (dated record or reused clean `git status`) |

### Precision

| Value | Text mark | Meaning |
| --- | --- | --- |
| `exact` | none | Whole tree was read |
| `lower-bound` | `≥` | Budget or an unreadable folder cut the walk short; real size is at least this |
| `upper-bound` | `≤` | Part may be shared or stay on disk; real size is at most this |
| `owner` | none | Owning tool reported the size, such as Docker |
| `estimate` | `~` | Sampled and scaled (such as 16 of 256 pnpm buckets); `--exact` reads all of it |
| `unmeasured` | `unmeasured` | Nothing was read in time; `frees`, `apparent` and `shared` are `0` |

## `whatfrees/check@1`

```sh
whatfrees check --json ~/.codex/worktrees/9f2c/app
```

```json [Output]
{
  "schema": "whatfrees/check@1",
  "path": "/home/you/.codex/worktrees/9f2c/app",
  "exists": true,
  "verdict": "safe",
  "deletable": true,
  "evidence": [
    "Clean, pushed and untouched for 9 days."
  ]
}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `schema` | `"whatfrees/check@1"` | Document schema version |
| `path` | `string` | Resolved absolute path |
| `exists` | `boolean` | Whether anything exists at `path` |
| `verdict` | `Verdict` | Fresh verdict |
| `deletable` | `boolean` | `true` only when `exists` is `true` and `verdict` is `safe` or `orphan` |
| `evidence` | `string[]` | Facts behind `verdict` |

## `whatfrees/map@1`

```sh
whatfrees map ~ --json
```

```json [Output]
{
  "schema": "whatfrees/map@1",
  "path": "/home/you",
  "used": 851216855040,
  "explained": 471126016,
  "mapped": 86988800,
  "unreadable": {
    "bytes": null,
    "folders": 0,
    "paths": []
  },
  "rows": [
    {
      "path": "/home/you/scratch",
      "bytes": 59271168,
      "kind": "folder",
      "depth": 0
    },
    {
      "path": "/home/you/scratch/unpacked",
      "bytes": 58728448,
      "kind": "folder",
      "depth": 1
    },
    {
      "path": "/home/you/scratch/unpacked/data.bin",
      "bytes": 58724352,
      "kind": "file",
      "depth": 2
    }
  ],
  "mappedAt": "2026-12-17T12:50:00.440Z",
  "ms": 113
}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `schema` | `"whatfrees/map@1"` | Document schema version |
| `path` | `string` | Folder mapped |
| `used`, `explained`, `mapped` | `number` | File system bytes used, bytes in entries, and bytes walked outside entries |
| `unreadable` | `{ bytes, folders, paths }` | Refused folders (`EACCES`/`EPERM`), first 10 shallowest `paths`, and `bytes` (`used - explained - mapped`, or `null` for partial walks) |
| `rows` | `MapRow[]` | `{ path, bytes, kind, depth }` (`kind` is `folder` or `file`; `depth` starts at `0`), in print order |
| `mappedAt`, `ms` | `string`, `number` | ISO 8601 walk time and duration in milliseconds |

## `whatfrees/sources@1`

Printed by `whatfrees sources --json`.

| Field | Type | Meaning |
| --- | --- | --- |
| `schema` | `"whatfrees/sources@1"` | Document schema version |
| `sources` | `Array<{ id, platforms, description }>` | Built-in sources with supported platforms (`"linux"`, `"darwin"`) |

## Failure document

A failed `--json` invocation prints `{ schema, status, error }` with the failure's exit code.

```sh
whatfrees --budget soon --json
```

```json [Output]
{
  "schema": "whatfrees/report@1",
  "status": "failed",
  "error": {
    "fix": "Pass --budget 5.",
    "message": "--budget soon is not a number of seconds."
  }
}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `schema` | `string` | Schema id of the invoked command |
| `status` | `"failed"` | Indicates failure |
| `error` | `{ message, fix? }` | Failure message and optional suggested fix |
