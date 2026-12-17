---
title: Troubleshooting
description: Fix four common whatfrees messages that do not state their own fix, including Recheck first, Partial reports and command not found.
navigation.order: 4
icon: i-lucide-wrench
---

Usage errors print their own `fix:` line. These four messages do not.

## `Recheck first`

On a second scan, an unchanged worktree reuses its cached clean `git status`. In-place edits move no watched stamp, so whatfrees lists it under `Recheck first` without a delete command.

Run `whatfrees check <path>`, or `whatfrees --exact` to re-check all checkouts and print delete commands.

## `Partial: some sizes are lower bounds or missing.`

Any `lower-bound` or `unmeasured` entry triggers this line, even one hidden under `--min` or `live`. Without a timeout, `next` lists no `--budget` command.

```sh
whatfrees
```

<!-- prettier-ignore -->
```text [Output]
✔ no problems in 2 entries (0.4 s)

Free now: 24 MB (safe). Ask first: 163 MB. Unsaved work: 32 KB.
/ has 104 GB free of 916 GB.
whatfrees explains 353 MB of the 793 GB used on /; 792 GB it doesn't.
Totals include entries under --min and can overlap (a project's node_modules is also part of its folder), so deleting everything can free less.
Partial: some sizes are lower bounds or missing.

Ask first: 124 MB in 2 entries
64 MB orphan Codex worktree of a repository that is gone. Its repository no longer knows it: /home/you/app/.git/worktrees/app4 is gone, so git can't tell what it holds. Size measured at 2026-12-17T12:50:27.209Z. run: whatfrees check --require=orphan /home/you/.codex/worktrees/bb03/app && rm -rf -- /home/you/.codex/worktrees/bb03/app
60 MB ask Old temp folder. Untouched for 10 days; no process works in it. Some tools keep state in the temp folder, so look at it before you delete it. Size measured at 2026-12-17T12:50:26.966Z. run: rm -rf -- /tmp/build-4f1a

next: whatfrees --all   (12 entries hidden: in use or under the minimum)
next: whatfrees map /   (no entry explains 792 GB used on /; map lists the largest folders no source owns)
next: whatfrees check /home/you/.codex/worktrees/bb03/app   (re-checks a path right before you delete it)
```

Run `whatfrees --all --min 0` to see the unmeasured entry (like `unmeasured live folder in Codex's worktrees`). Run `whatfrees --exact` to measure everything again, which clears the line unless a folder cannot be read.

## `whatfrees: command not found`

Printed worktree commands start with `whatfrees check`. After `npx whatfrees` without an install, `whatfrees` is not on your `PATH`, so the shell exits `127` and deletes nothing. Your shell chooses the prefix before `whatfrees:`.

```sh
bash -c 'whatfrees check --require=safe /home/you/.codex/worktrees/a1d0/app && git -C /home/you/app worktree remove /home/you/.codex/worktrees/a1d0/app'; echo "exit $?"
```

```text [Output]
bash: line 1: whatfrees: command not found
exit 127
```

Install with `npm install --global whatfrees`, or prefix `whatfrees check` with `npx`.

```sh
npx whatfrees check --require=safe /home/you/.codex/worktrees/a1d0/app && git -C /home/you/app worktree remove /home/you/.codex/worktrees/a1d0/app
```

<!-- prettier-ignore -->
```text [Output]
✔ no problems /home/you/.codex/worktrees/a1d0/app is safe: deletable

Clean, pushed and untouched for 9 days.
```

## `fatal: '<path>' contains modified or untracked files, use --force to delete it`

Git refuses `git worktree remove` when the worktree holds modified or untracked files.

```sh
git -C ~/app worktree remove ~/.codex/worktrees/56bb/app
```

<!-- prettier-ignore -->
```text [Output]
fatal: '/home/you/.codex/worktrees/56bb/app' contains modified or untracked files, use --force to delete it
```

Never add `--force`. Run `git -C <path> status` to see the files, save or discard them yourself, then scan again and run the command the report prints for that worktree.
