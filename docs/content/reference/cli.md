---
title: Command line
description: Every whatfrees command, flag, default and exit code, with the output a scan prints and what each exit code means.
navigation.order: 1
icon: i-lucide-terminal
---

```text
whatfrees [options]       report what can go, biggest first
whatfrees sources         list the sources
whatfrees check <path>    re-check one path right before deleting it
```

## Options

| Flag | Default | Meaning |
| --- | --- | --- |
| `--only <ids>` | all sources | Run only these sources, comma-separated. Repeatable. An unknown id is a usage error |
| `--root <dir>` | none | Also look in this folder. Repeatable. See [Sources](/guide/sources#agent-worktrees) |
| `--budget <s>` | `5`, or `2` with records | Seconds for the whole scan, counted from the start of the process. Once a run has left records, the default is `2` and what isn't checked again shows as last known. `0` asks owners and walks nothing |
| `--min <size>` | `50MB` | Hide entries that free less. Takes `200MB`, `1.5G`, `200 MiB` or plain bytes, in powers of 1024 |
| `--exact` | off | Walk every tree to the end and check every place again, whatever the budget. Reads nothing from the cache, then writes what it found |
| `--all` | off | Also show entries that are in use or under `--min` |
| `--no-cache` | off | Don't read or write the cache |
| `--json` | off | Print the `whatfrees/report@1` document |
| `--help`, `-h` | | Print the usage |
| `--version` | | Print the version. It answers before anything else loads |


[readerly](https://readerly.loadsheet.dev) shapes the output and reads its own flags too, such as `--format`, `--full`, `--max-chars` and `--color`.

## Output

The first line says how the run went and how long it took. The second says how much you can free: `Free now` counts entries verified `safe` in this scan, `Ask first` the `ask` and `orphan` entries, and `Unsaved work` the `unsaved` ones. The next line gives the current free space on the disk. The totals include entries under `--min` and can overlap, so deleting everything can free less than the sum.

```text
whatfrees: ok. no problems in 3 entries (0.1 s).
Free now: 20 MB (safe). Ask first: 29 MB. Unsaved work: 11 MB.
/ has 180 GB free of 916 GB.
Totals include entries under --min and can overlap (a project's node_modules is also part of its folder), so deleting everything can free less.

Free now: 20 MB in 1 entry
20 MB safe Codex worktree of app on fix-queue. Clean, pushed and untouched for 9 days. run: git -C /home/you/app worktree remove /home/you/.codex/worktrees/9f2c/app

Ask first: 29 MB in 1 entry
29 MB orphan Codex worktree of a repository that is gone. Its repository no longer knows it: /home/you/app/.git/worktrees/app3 is gone, so git can't tell what it holds. run: rm -rf -- /home/you/.codex/worktrees/bb03/app

Unsaved work: 11 MB in 1 entry
11 MB unsaved Codex worktree of app on wip. git status lists 2 changed or untracked: a.txt, big.bin. run: whatfrees check /home/you/.codex/worktrees/56bb/app

To free 20 MB now, run:
  git -C /home/you/app worktree remove /home/you/.codex/worktrees/9f2c/app
next: whatfrees --all   (2 entries hidden: in use or under the minimum)
next: whatfrees check /home/you/.codex/worktrees/9f2c/app   (re-checks a path right before you delete it)
```

Then the entries, in sections by verdict: free now, ask first, and unsaved work. Each section shows its total and the number of entries it lists, and each entry is one line, biggest first: the size, the verdict, what it is, why, and the command. Entries that were `safe` on an earlier run appear under **Recheck first**, with a count but no total and a check command instead of a cleanup command. Entries in use and unchecked ones come in a last section with `--all`; without it, one line counts them. A `Partial:` line appears when sizes are lower bounds or missing, and a `skipped:` line for each source with no answer. After the sections comes `To free <size> now, run:`, with one-line cleanup commands for displayed entries confirmed `safe` in this scan. Inspect orphan entries and get approval before removing them. Last come the `next:` lines.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | The run finished. For `check`, the path is `safe` or `orphan` |
| 1 | The run failed. For `check`, the path is anything else, or doesn't exist |
| 2 | Usage error: an unknown flag, a bad `--min` or `--budget`, an unknown source id, or a wrong number of arguments |

A finished scan exits with 0 even when it found nothing, or when it is partial. Read `partial` and `skipped` for that.

For `check`, exit code 0 alone does not clear a path for automatic deletion. An `orphan` still needs manual review. See [whatfrees check](/guide/check).

## Environment

| Variable | Effect |
| --- | --- |
| `XDG_CACHE_HOME` | Where the cache goes. See [Installation](/guide/installation#where-the-cache-goes) |
| `CODEX_HOME` | Where whatfrees looks for Codex's `worktrees` folder |
| `CLAUDE_CONFIG_DIR` | Where whatfrees reads `.claude.json` to find Claude Code's projects |

whatfrees runs on Linux and macOS. On any other platform it stops with an error.
