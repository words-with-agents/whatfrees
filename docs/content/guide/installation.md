---
title: Quick start
description: Install whatfrees on Linux or macOS, run a scan, delete one safe worktree with its printed command, and confirm it is gone.
navigation.order: 2
navigation.group: Start
icon: i-lucide-download
---

Install `whatfrees`, scan your disk, and remove one safe worktree in four steps. Handing cleanup to a coding agent? Copy the prompt on [Free space with an agent](/guide/agents).

## Before you start

- Node.js 22.20 or later on Linux or macOS. On any other platform, whatfrees stops with `whatfrees runs on Linux and macOS, not <platform>.`

::steps
### Install the command

```sh
npm install --global whatfrees
```

Installing puts `whatfrees` on your `PATH`, because printed worktree commands call it before deleting anything. To add whatfrees to a Node.js program instead, see the [JavaScript API](/reference/api).

### Scan the disk

```sh
whatfrees
```

<!-- prettier-ignore -->
```text [Output]
✔ no problems in 3 entries (0.7 s)

Free now: 132 MB (safe). Ask first: 163 MB. Unsaved work: 32 KB.
/ has 104 GB free of 916 GB.
whatfrees explains 449 MB of the 793 GB used on /; 792 GB it doesn't.
Totals include entries under --min and can overlap (a project's node_modules is also part of its folder), so deleting everything can free less.

Free now: 96 MB in 1 entry
96 MB safe Codex worktree of app on fix-queue. Clean, pushed and untouched for 9 days. run: whatfrees check --require=safe /home/you/.codex/worktrees/9f2c/app && git -C /home/you/app worktree remove /home/you/.codex/worktrees/9f2c/app

Ask first: 124 MB in 2 entries
64 MB orphan Codex worktree of a repository that is gone. Its repository no longer knows it: /home/you/app/.git/worktrees/app4 is gone, so git can't tell what it holds. run: whatfrees check --require=orphan /home/you/.codex/worktrees/bb03/app && rm -rf -- /home/you/.codex/worktrees/bb03/app
60 MB ask Old temp folder. Untouched for 10 days; no process works in it. Some tools keep state in the temp folder, so look at it before you delete it. run: rm -rf -- /tmp/build-4f1a

To free 96 MB now, run:
  whatfrees check --require=safe /home/you/.codex/worktrees/9f2c/app && git -C /home/you/app worktree remove /home/you/.codex/worktrees/9f2c/app

next: whatfrees --all   (11 entries hidden: in use or under the minimum)
next: whatfrees map /   (no entry explains 792 GB used on /; map lists the largest folders no source owns)
next: whatfrees check /home/you/.codex/worktrees/9f2c/app   (re-checks a path right before you delete it)
```

Entries appear biggest first in sections by safety status. By default, entries in use and entries under `50MB` are hidden, though the top totals still count the small ones. If you already ran `npx whatfrees` before installing, this second scan lists unchanged worktrees under [`Recheck first`](/guide/speed) instead of `Free now`. Run `whatfrees --exact` to print their removal commands again.

### Run one safe command

Copy a command from `To free ... now, run:`:

```sh
whatfrees check --require=safe /home/you/.codex/worktrees/9f2c/app && git -C /home/you/app worktree remove /home/you/.codex/worktrees/9f2c/app
```

<!-- prettier-ignore -->
```text [Output]
✔ no problems /home/you/.codex/worktrees/9f2c/app is safe: deletable

Clean, pushed and untouched for 9 days.
```

The command re-checks the worktree first and runs `git worktree remove` only while it is still safe.

### Confirm the worktree is gone

```sh
git -C ~/app worktree list
```

<!-- prettier-ignore -->
```text [Output]
/home/you/app                       b3acdaf [main]
/home/you/.codex/worktrees/56bb/app b3acdaf [wip]
/home/you/.codex/worktrees/7e41/app b3acdaf [spike]
/home/you/.codex/worktrees/a1d0/app 7ccf107 [docs]
/home/you/.codex/worktrees/c3a9/app a3a659c [try-cache]
/home/you/.codex/worktrees/e5b7/app b3acdaf [review]
```

`/home/you/.codex/worktrees/9f2c/app` is no longer in the worktree list.
::

## Next

- [Check a path before you delete it](/guide/check), guard a worktree or leftover delete with `--require`.
- [Verdicts](/guide/verdicts), what `safe`, `orphan`, `ask` and `unsaved` mean.
- [Budget, cache and partial results](/guide/speed), how caching causes `Recheck first` and where the cache lives.
- [Sources](/guide/sources), all 32 places whatfrees looks.
