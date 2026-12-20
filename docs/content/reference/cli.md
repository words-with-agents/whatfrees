---
title: Command line
description: Look up all four whatfrees commands, every CLI flag with its default, report line formats, exit codes and XDG_CACHE_HOME.
navigation.order: 1
icon: i-lucide-terminal
---

`whatfrees` runs on Linux and macOS and stops with an error on any other platform. Pass `--` before a path starting with `-`.

```sh
whatfrees --help
```

<!-- prettier-ignore -->
```text [Output]
whatfrees: what deleting each thing on this disk frees, whether it's safe, and the command to run. It deletes nothing.

Usage:
  whatfrees [options]       report what can go, biggest first
  whatfrees sources         list the sources
  whatfrees check <path>    re-check one path right before deleting it
  whatfrees map [<path>]    list the largest folders no entry holds, on the file system of
                            <path> (default /); walks under it, with no budget

Options:
  --only <ids>     run only these sources, comma-separated
  --root <dir>     also look in this directory; repeatable
  --budget <s>     seconds for the whole scan (default 5, or 2 once a run left
                   records); 0 asks owners and walks nothing
  --min <size>     hide entries, and map rows, that take less, such as 200MB (default 50MB)
  --exact          walk every tree to the end, whatever the budget
  --all            also show entries in use or under --min
  --no-cache       don't read or write the cache
  --offline        don't ask a checkout's remotes whether its unpushed HEAD is a pull
                   request's head; such a checkout stays unsaved
  --require=<verdict>  with check, succeed only for the given verdict (safe or orphan)
  --json           print the whatfrees/report@1 document, or with map whatfrees/map@1
  --version        print the version
```

## Commands

### `whatfrees`

Scans sources and prints reclaimable space, biggest first.

```sh
whatfrees --only worktrees
```

<!-- prettier-ignore -->
```text [Output]
✔ no problems in 3 entries (0.6 s)

Free now: 108 MB (safe). Ask first: 72 MB. Unsaved work: 72 MB.
/ has 104 GB free of 916 GB.
whatfrees explains 252 MB of the 793 GB used on /; 793 GB it doesn't.
Totals include entries under --min and can overlap (a project's node_modules is also part of its folder), so deleting everything can free less.

Free now: 96 MB in 1 entry
96 MB safe Codex worktree of app on fix-queue. Clean, pushed and untouched for 9 days. run: whatfrees check --require=safe /home/you/.codex/worktrees/9f2c/app && git -C /home/you/app worktree remove /home/you/.codex/worktrees/9f2c/app

Ask first: 64 MB in 1 entry
64 MB orphan Codex worktree of a repository that is gone. Its repository no longer knows it: /home/you/app/.git/worktrees/app4 is gone, so git can't tell what it holds. run: whatfrees check --require=orphan /home/you/.codex/worktrees/bb03/app && rm -rf -- /home/you/.codex/worktrees/bb03/app

Unsaved work: 72 MB in 1 entry
72 MB unsaved Codex worktree of app on wip. git status lists 2 changed or untracked: a.txt, big.bin. run: whatfrees check /home/you/.codex/worktrees/56bb/app

To free 96 MB now, run:
  whatfrees check --require=safe /home/you/.codex/worktrees/9f2c/app && git -C /home/you/app worktree remove /home/you/.codex/worktrees/9f2c/app

next: whatfrees --all   (7 entries hidden: in use or under the minimum)
next: whatfrees map / --only worktrees   (no entry explains 793 GB used on /; map lists the largest folders no source owns)
next: whatfrees check /home/you/.codex/worktrees/9f2c/app   (re-checks a path right before you delete it)
```

### `whatfrees sources`

Lists every built-in source as `<id>  <platforms>  <description>`. [Sources](/guide/sources) shows the output.

### `whatfrees check`

Re-checks one Git checkout or agent leftover (`whatfrees check <path>`) right before you delete it. See [Check a path](/guide/check).

```sh
whatfrees check ~/.codex/worktrees/9f2c/app
```

<!-- prettier-ignore -->
```text [Output]
✔ no problems /home/you/.codex/worktrees/9f2c/app is safe: deletable

Clean, pushed and untouched for 9 days.
```

### `whatfrees map`

Walks folders under `<path>` (`whatfrees map [<path>]`, default `/`) outside every entry, on one file system, with no budget. See [Find unexplained space](/guide/map).

```sh
whatfrees map ~
```

<!-- prettier-ignore -->
```text [Output]
✔ no problems 3 rows (0.1 s walking)

793 GB used on the file system of /home/you: entries explain 449 MB, 83 MB sits under /home/you outside every entry.

Largest outside every entry:
  57 MB /home/you/scratch
    56 MB /home/you/scratch/unpacked
      56 MB /home/you/scratch/unpacked/data.bin (file)
```

## Options

| Flag | Default | Meaning |
| --- | --- | --- |
| `--only <ids>` | all sources | Run comma-separated source ids; repeatable. Unknown id exits `2` |
| `--root <dir>` | none | Also scan this folder for worktrees and build output; repeatable |
| `--budget <s>` | `5`, or `2` with records | Seconds from process start; `0` asks owners and walks nothing |
| `--min <size>` | `50MB` | Hide smaller entries and map rows. Takes bytes or `K`/`M`/`G`/`T` (`B`/`iB`, powers of 1024) |
| `--exact` | off | No deadline; ignore cache and records, re-check all, then write cache |
| `--all` | off | Include entries in use or below `--min` |
| `--no-cache` | off | Neither read nor write the cache |
| `--require=<verdict>` | none | With `check` only: exit `0` only for `safe` or `orphan` |
| `--json` | off | Print the JSON document ([JSON report](/reference/report)) |
| `--help`, `-h` | off | Print usage and exit `0` |
| `--version` | off | Print version |

[readerly](https://readerly.wordswithagents.com) formats output and adds flags such as `--format`, `--full`, `--max-chars`, `--color` and `--quiet`.

`whatfrees --version` prints the version:

```sh
whatfrees --version
```

```text [Output]
0.1.0
```

## Text report lines

The `≥` prefix and `then:` suffix are shapes no captured run printed; custom sources emit `then:` via [`defineSource`](/reference/api#definesource).

| Line or shape | Meaning |
| --- | --- |
| `✔ no problems in <n> entries (<s> s)` | Header (`whatfrees: ok.` with `--format agent`) |
| `Free now: … Ask first: … Unsaved work: …` | Totals for fresh `safe`, `ask + orphan`, and `unsaved` ([Verdicts](/guide/verdicts)) |
| `<path> has <free> free of <total>.` | Free space per disk ([What deleting frees](/guide/sizes)) |
| `whatfrees explains … of the … used on <path>; … it doesn't.` | Explained vs unexplained space; adds partial-mount warning or cached map rows ([Find unexplained space](/guide/map)) |
| `Totals include entries under --min and can overlap …` | Shown whenever any total is above zero ([What deleting frees](/guide/sizes)) |
| `Partial: some sizes are lower bounds or missing.` | Timeout or `lower-bound`/`unmeasured` size ([Budget and cache](/guide/speed)) |
| `skipped: <source> (<why>)` | Skipped source: `no answer within the budget`, message, or `failed` ([Budget and cache](/guide/speed)) |
| `Nothing to free.` | Shown when `entries` is empty |
| `<Section>: <size> in <n> entries` | `Free now`, `Ask first`, `Unsaved work`, `Recheck first` (count only), `In use or unchecked` (`--all` lists it; else one count line) |
| `<size> <verdict> <what>[ <path>]. <evidence> run: <cmd>[  then: <cmd>]` | Entry line; `≥`/`≤`/`~`/`unmeasured` prefix ([Precision](/reference/report#precision)), optional path, cache date, shared note. Multiline prints `See --json for the multiline command.`; `Recheck first` prints `run: whatfrees check <path>` (or `Recheck before deleting; see --json for entry details.`) |
| `To free <size> now, run:` | One-line commands for displayed fresh `safe` entries (`&& <then>`, no `ls ` entries; counts multiline commands) |
| `next: <command>   (<reason>)` | Follow-up commands, last (omits multiline commands) |

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Finished (even if empty or partial). For `check`, path exists and is `safe` or `orphan` (or matches `--require`) |
| `1` | Failed. For `check`, verdict did not pass or path is missing |
| `2` | Usage error: unknown flag or command, bad `--min`/`--budget`/`--max-chars`, unknown source id, or wrong arguments |

For `check`, exit code `0` without `--require=safe` includes `orphan` and does not clear automatic deletion.

## Environment

| Variable | Effect |
| --- | --- |
| `XDG_CACHE_HOME` | Cache folder (`$XDG_CACHE_HOME/whatfrees`); defaults to `~/Library/Caches/whatfrees` on macOS and `~/.cache/whatfrees` on Linux |

Per-source environment variables live on [Sources](/guide/sources).
