---
title: Budget, cache and partial results
navigation.title: Budget and cache
description: Understand scan time budgets, partial reports, how caching speeds up repeat scans, and why a second run prints Recheck first.
navigation.order: 8
navigation.group: Concepts
icon: i-lucide-gauge
---

Every scan runs under a **budget**, a time limit for the whole run, counted from CLI startup. The default is `5` seconds, or `2` seconds once an earlier run left records.

## Owners first, then budgeted walks

Owners answer before any walk: Docker's socket, pnpm config without running pnpm, the process table, and Git metadata. With caching enabled, each source walks previously measured trees largest first, then unmeasured trees oldest first. `live`, `unchecked` and dated entries are sized only if time is left.

A report is **partial** (`partial: true`, text `Partial: some sizes are lower bounds or missing.`) when a source times out or any size is `lower-bound` or `unmeasured`. Entries stay whole. Unfinished walks return `lower-bound`, unreached paths are `unmeasured`, and timed-out sources fall back to records or `skipped`. Timeouts suggest `whatfrees --budget <n>` (twice the budget, at least `10`).

```sh
whatfrees --budget 0
```

<!-- prettier-ignore -->
```text [Output]
✔ no problems in 0 entries (0.3 s)

Free now: 0 B (safe). Ask first: 0 B. Unsaved work: 0 B.
Partial: some sizes are lower bounds or missing.
skipped: build-output (no answer within the budget)
skipped: tmp (no answer within the budget)
skipped: worktrees (no answer within the budget)
Nothing to free.

next: whatfrees --budget 10   (the budget ran out, so some entries or sizes may be incomplete or missing)
next: whatfrees --all   (2 entries hidden: in use or under the minimum)
```

## Cache, dated records and Recheck first

The **cache** (`records-v4.json`) holds stamped sizes (mtime, blocks and links for files; source stamps or 24 hours for trees), slow answers like `git status`, a 24-hour disk map, and each place's last entry.

A **dated record** is an entry reused with `checkedAt` when the budget expires first. Scans rotate: never-recorded places first, then oldest. Dated `safe` becomes `ask`, dated `live` stays visible, and never-recorded places are `unchecked`. A stopped `git status` stays `unchecked` until folder, index or `HEAD` moves, git gets twice that time, or 24 hours pass.

Clean `git status` answers are also reused while folder, index and `HEAD` hold. Those entries appear under **`Recheck first`**, a section with a count, no size total and `whatfrees check <path>`, because in-place edits move no watched stamp.

A second `whatfrees`, run right after a full first one, prints:

```sh
whatfrees
```

<!-- prettier-ignore -->
```text [Output]
✔ no problems in 4 entries (0.3 s)

Free now: 24 MB (safe). Ask first: 163 MB. Unsaved work: 72 MB.
/ has 104 GB free of 916 GB.
whatfrees explains 449 MB of the 793 GB used on /; 792 GB it doesn't.
Totals include entries under --min and can overlap (a project's node_modules is also part of its folder), so deleting everything can free less.

Ask first: 124 MB in 2 entries
64 MB orphan Codex worktree of a repository that is gone. Its repository no longer knows it: /home/you/app/.git/worktrees/app4 is gone, so git can't tell what it holds. Size measured at 2026-12-17T12:49:23.642Z. run: whatfrees check --require=orphan /home/you/.codex/worktrees/bb03/app && rm -rf -- /home/you/.codex/worktrees/bb03/app
60 MB ask Old temp folder. Untouched for 10 days; no process works in it. Some tools keep state in the temp folder, so look at it before you delete it. Size measured at 2026-12-17T12:49:23.425Z. run: rm -rf -- /tmp/build-4f1a

Unsaved work: 72 MB in 1 entry
72 MB unsaved Codex worktree of app on wip. git status lists 2 changed or untracked: a.txt, big.bin. git status said so less than a minute ago; its folder, index and HEAD haven't changed since. Size measured at 2026-12-17T12:49:23.642Z. run: whatfrees check /home/you/.codex/worktrees/56bb/app

Recheck first: 1 entry
96 MB safe Codex worktree of app on fix-queue. git status was clean less than a minute ago; its folder, index and HEAD haven't changed since. Pushed and untouched for 9 days, and clean when git status last ran; whatfrees check runs it again right before a delete. Size measured at 2026-12-17T12:49:23.642Z. run: whatfrees check /home/you/.codex/worktrees/9f2c/app

next: whatfrees --all   (10 entries hidden: in use or under the minimum)
next: whatfrees map /   (no entry explains 792 GB used on /; map lists the largest folders no source owns)
next: whatfrees check /home/you/.codex/worktrees/9f2c/app   (re-checks a path right before you delete it)
```

## Flags for fresh reads

| Flag | Effect |
| --- | --- |
| `--budget 10` | Ten seconds for the scan, records or not |
| `--budget 0` | Owners answer briefly, no walks; reads cache, writes nothing |
| `--exact` | No deadline; ignores cache and records, re-checks all, writes cache |
| `--no-cache` | Neither reads nor writes the cache |

## Cache path and writes

The cache lives in `$XDG_CACHE_HOME/whatfrees` (default `~/Library/Caches/whatfrees` on macOS, `~/.cache/whatfrees` on Linux). Runs write `records-v4.json` via rename and ignore caches from other builds. While a host such as T3 Code runs, whatfrees creates and removes a temporary `host-snapshots` folder there.

```sh
touch /tmp/before; whatfrees >/dev/null; find ~ /tmp -newer /tmp/before
```

```text [Output]
/home/you/.cache
/home/you/.cache/whatfrees
/home/you/.cache/whatfrees/records-v4.json
```

## Related

- [Troubleshooting](/reference/troubleshooting), `Recheck first` and `Partial:`.
- [Command line](/reference/cli), budget and cache flags.
- [JSON report](/reference/report), `cached`, `checkedAt` and `skipped`.
