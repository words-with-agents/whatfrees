---
title: Verdicts
description: Understand the six whatfrees verdicts, the evidence behind each one, who may delete them, and how guarded commands work.
navigation.order: 6
navigation.group: Concepts
icon: i-lucide-shield-check
---

Every entry carries a **verdict**, which says whether deleting it is safe, and **evidence**, one short sentence per fact behind it.

| Verdict | Meaning | Who may delete |
| --- | --- | --- |
| `safe` | Deleting loses nothing; clean, pushed and unused for a checkout | Person or agent, after a worktree re-check |
| `orphan` | Missing worktree metadata, or an old agent leftover file | Only after a person inspects it and approves |
| `ask` | A person should decide | Only with a person's approval of that entry; an `ask` worktree is left to the person |
| `unsaved` | Holds work that exists nowhere else | Nobody until work is saved |
| `live` | Something uses it now | Nobody while in use |
| `unchecked` | whatfrees could not tell | Nobody until checked |

Totals count fresh `safe` bytes as `Free now`, `ask` plus `orphan` as `Ask first`, and `unsaved` as `Unsaved work`. A `safe` entry whose clean `git status` was reused from an earlier run prints under `Recheck first` without a total. `live` and `unchecked` never enter totals.

## What decides each verdict

### `live`

`live` beats every other verdict. An entry is `live` if a running process works inside it (`/proc/<pid>/cwd` on Linux, `lsof` for your user on macOS), or if it changed within 24 hours (or a source's window). Checkouts check folder, index, `HEAD` and `HEAD` log times; other folders check the folder and up to 256 direct children. Fresh `live` entries stay hidden without `--all`.

### `unsaved`

A checkout is `unsaved` when any of these hold:

- A stash exists on its branch, or anywhere in the repository for a standalone clone.
- Its `HEAD` is on no remote branch and is no pull request's head on any remote.

A squash merge leaves the branch's commits on no remote branch. GitHub keeps them as `refs/pull/<n>/head`, and GitLab as `refs/merge-requests/<n>/head`, after the merge and after the branch is deleted. So for a `HEAD` on no remote branch, whatfrees asks each remote of the repository for those refs with `git ls-remote`. It never prompts for credentials and gives each remote 1.5 seconds. Only an exact match counts: a `HEAD` with commits after the one the pull request ended on stays `unsaved`. A match makes the checkout's `git status` decide, and later runs reuse it without asking again. `--offline` asks no remote.
- `git status` lists changed or untracked files.
- For a standalone clone, any local branch has unpushed commits.

```sh
whatfrees check ~/.codex/worktrees/c3a9/app
```

<!-- prettier-ignore -->
```text [Output]
✖ no problems /home/you/.codex/worktrees/c3a9/app is unsaved: don't delete it

Its HEAD a3a659c is on no remote branch and is no pull request's head on origin.
```

### `orphan`

An `orphan` cannot be verified as backed up. A worktree whose `.git` file points to a missing gitdir is `orphan` because git cannot inspect it. Regular files in an agent's worktree folder untouched for 30 days are also `orphan`, never under `--root`.

```sh
whatfrees check ~/.codex/worktrees/bb03/app
```

<!-- prettier-ignore -->
```text [Output]
✔ no problems /home/you/.codex/worktrees/bb03/app is orphan: deletable

Its repository no longer knows it: /home/you/app/.git/worktrees/app4 is gone, so git can't tell what it holds.
```

### `ask`

A linked worktree is `ask` if its gitdir holds submodule repositories or whatfrees can't confirm that each submodule folder is empty. `git status` can miss files there. Folders omitted by sparse checkout don't count.

A checkout is `ask` when `git status` lists ignored files, git locked it, or a standalone clone has linked worktrees elsewhere or uninspected submodules. Non-checkout folders in agent roots and pnpm stores are `ask`. A T3 Code checkout that would be `safe` or `orphan` becomes `ask` when its thread is open or the database is unreadable. Checkouts without a thread follow git alone.

```sh
whatfrees check ~/.codex/worktrees/repro-notes
```

```text [Output]
✖ no problems /home/you/.codex/worktrees/repro-notes is ask: don't delete it

It isn't a git checkout. There isn't enough evidence to remove this path.
```

### `unchecked` and `safe`

A checkout is `unchecked` when git cannot resolve `HEAD`, `git status` fails, the budget expires with no record, or a `check` path is missing.

Nothing above applies for `safe`. A reused clean `git status` carries `checkedAt` under `Recheck first` ([Budget and cache](/guide/speed)).

## Guarded commands

Each entry carries one `command`. For a `safe` or `orphan` worktrees entry, whatfrees prints a **guarded command**: `whatfrees check --require=<verdict> <path> &&` ahead of the delete. Linked `safe` worktrees run `git worktree remove` without `--force`, so git refuses new changes too. Standalone `safe` clones and `orphan` entries run `rm -rf -- <path>`. Other checkout and leftover verdicts print `whatfrees check <path>`.

The guard refuses every other verdict and the delete never runs. Here the worktree changed after the report, so `rm` is skipped:

```sh
whatfrees check --require=orphan /home/you/.codex/worktrees/56bb/app && rm -rf -- /home/you/.codex/worktrees/56bb/app
```

```text [Output]
✖ no problems /home/you/.codex/worktrees/56bb/app is live: don't delete it

It changed less than an hour ago.
```

## Related

- [Check a path](/guide/check), using `--require`.
- [Budget and cache](/guide/speed), dated records.
- [Sources](/guide/sources), per-source verdicts.
