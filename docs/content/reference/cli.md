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
whatfrees map [<path>]    list the largest folders no entry holds, on the file system of
                          <path> (default /); walks under it, with no budget
```

## Options

| Flag | Default | Meaning |
| --- | --- | --- |
| `--only <ids>` | all sources | Run only these sources, comma-separated. Repeatable. An unknown id is a usage error |
| `--root <dir>` | none | Also look in this folder. Repeatable. See [Sources](/guide/sources#agent-worktrees) |
| `--budget <s>` | `5`, or `2` with records | Seconds for the whole scan, counted from the start of the process. Once a run has left records, the default is `2` and what isn't checked again shows as last known. `0` asks owners and walks nothing |
| `--min <size>` | `50MB` | Hide entries that free less, and with `map`, folders and files that take less. Takes `200MB`, `1.5G`, `200 MiB` or plain bytes, in powers of 1024 |
| `--exact` | off | Walk every tree to the end and check every place again, whatever the budget. Reads nothing from the cache, then writes what it found |
| `--all` | off | Also show entries that are in use or under `--min` |
| `--no-cache` | off | Don't read or write the cache |
| `--json` | off | Print the `whatfrees/report@1` document, or with `map` the `whatfrees/map@1` one |
| `--help`, `-h` | | Print the usage |
| `--version` | | Print the version. It answers before anything else loads |


[readerly](https://readerly.wordswithagents.com) shapes the output and reads its own flags too, such as `--format`, `--full`, `--max-chars` and `--color`.

## Output

The first line says how the run went and how long it took. The second says how much you can free: `Free now` counts entries verified `safe` in this scan, `Ask first` the `ask` and `orphan` entries, and `Unsaved work` the `unsaved` ones. The next line gives the current free space on the disk, and the one after it how much of the used space the entries explain: their sizes on that disk, each place once, against what `df` counts as used. What they don't explain sits in places no source knows. When that is over 10 GB on a whole-file-system mount and there is no fresh map, `next` suggests `whatfrees map`. A partial mount gets a warning instead; you can still run `whatfrees map <path>` to see what the walk can reach. The totals include entries under `--min` and can overlap, so deleting everything can free less than the sum.

```text
whatfrees: ok. no problems in 3 entries (0.1 s).
Free now: 20 MB (safe). Ask first: 29 MB. Unsaved work: 11 MB.
/ has 180 GB free of 916 GB.
whatfrees explains 3.1 GB of the 736 GB used on /; 733 GB it doesn't.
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
next: whatfrees map /   (no entry explains 733 GB used on /; map lists the largest folders no source owns)
next: whatfrees check /home/you/.codex/worktrees/9f2c/app   (re-checks a path right before you delete it)
```

Then the entries, in sections by verdict: free now, ask first, and unsaved work. Each section shows its total and the number of entries it lists, and each entry is one line, biggest first: the size, the verdict, what it is, why, and the command. Entries that were `safe` on an earlier run appear under **Recheck first**, with a count but no total and a check command instead of a cleanup command. Entries in use and unchecked ones come in a last section with `--all`; without it, one line counts them. A `Partial:` line appears when sizes are lower bounds or missing, and a `skipped:` line for each source with no answer. After the sections comes `To free <size> now, run:`, with one-line cleanup commands for displayed entries confirmed `safe` in this scan. Inspect orphan entries and get approval before removing them. Last come the `next:` lines.

## whatfrees map

`whatfrees map /` lists where the used space no entry explains sits. It runs a scan for the entries' paths, then reads the folders under the given path, without crossing mount boundaries or reading space already accounted for by an entry. The walk has no budget: on a disk with millions of files it takes minutes. The walker process does the reading, so `whatfrees` exits as soon as it has the answer.

```text
whatfrees map: ok. no problems 9 rows (194.2 s walking).
243 GB used on the file system of /: entries explain 47 GB, 191 GB sits under / outside every entry.

Largest outside every entry:
  180 GB /home
    179 GB /home/you
      176 GB /home/you/overflow
        176 GB /home/you/overflow/mirror
      1.4 GB /home/you/.local
  9.2 GB /usr

5.0 GB only root can read, or the file system keeps for itself.
12 folders only root can read, such as /root, /var/lib/docker, /etc/ssl/private.
```

Each level lists its five biggest folders and files over `--min`, and goes one level deeper into the folder that holds over half of its parent. A file with several hard links counts its share. Folders only root can read are named. For a whole file system, the estimate is what's left of `used` once the entries and the walk are taken out; that holds the file system's own space too. The rows are not entries: they have no verdict and no command, because no source knows what made them.

Only a map of the whole file system is kept in the cache. For a day, a scan with the same sources, extra roots and excluded paths lists five of its rows under the explained line, with the map's age: the biggest where the space spreads out, so no row under one holds over half of it and none sits under another. `next` then doesn't suggest a new map. A subtree, a bind mount of a subtree, or a Btrfs walk isn't treated as a map of the whole file system. On Linux, skipping a nested mount of the same file system can leave some of its data out, so that map isn't kept either. `--exact` does not replay a map. `--only`, `--root` and `--budget` apply to the scan that finds the entries. `--json` prints the [`whatfrees/map@1` document](/reference/report#other-documents).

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
