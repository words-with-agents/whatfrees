---
title: Installation
description: Run whatfrees once with npx, install it as a command, or add it to a Node program as a library.
navigation.order: 2
icon: i-lucide-download
---

Requires Node.js 22.20 or later on Linux or macOS. whatfrees refuses to run on Windows.

## Run it once

```sh
npx whatfrees
```

## Install the command

```sh
npm install --global whatfrees
```

## Use it as a library

```sh pm
pnpm add whatfrees
```

The library has one runtime dependency, [readerly](https://readerly.wordswithagents.com), which shapes the command line's output for the reader. Its entries are `whatfrees`, `whatfrees/measure`, `whatfrees/sources` and `whatfrees/schema`. See the [JavaScript API](/reference/api).

## First run

::steps
### Scan

```sh
whatfrees
```

It prints what you can free now, what to ask about first and the unsaved work, then the free space on the disk. Below that, the entries come in sections by verdict, each with its total: free now (`safe`), ask first (`ask` and `orphan`), unsaved work. Each entry is one line, biggest first, holding the size, the verdict, what it is, why, and the command. A last block lists one-line commands for entries confirmed `safe` in this scan. Entries that free less than 50 MB, and entries in use, are hidden. The totals still count the small ones.

### Show everything

```sh
whatfrees --all --min 0
```

`--all` adds the entries that are in use or under `--min`. `--min 0` shows the small ones too.

### Look in another folder

```sh
whatfrees --root ~/scratch
```

`--root` adds a folder to the worktrees source. Everything in it is a candidate: a git checkout gets the git checks, anything else is a leftover. Repeat the flag for more folders.

### Re-check before you delete

```sh
whatfrees check --json ~/.codex/worktrees/9f2c/app
```

It exits with 0 when the path is `safe` or `orphan`. Check the verdict too: an orphan can still contain unique files. See [whatfrees check](/guide/check).
::

whatfrees prints the command and stops there. An agent should run it automatically only for a `safe` entry after a recheck both succeeds and still reports `safe`. Leave orphans for manual review.

## Where the cache goes

whatfrees keeps sizes, slow answers such as `git status`, and the last entry it reported for each place in `records-v4.json`. See [How it stays fast](/guide/speed#the-cache). The folder is `$XDG_CACHE_HOME/whatfrees` when that is set. Otherwise it is `~/Library/Caches/whatfrees` on macOS and `~/.cache/whatfrees` elsewhere. `--no-cache` neither reads nor writes it.
