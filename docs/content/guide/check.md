---
title: Check a path before you delete it
navigation.title: Check a path
description: Re-check one worktree or agent leftover right before deleting it, and guard removal commands with --require=safe or --require=orphan.
navigation.order: 3
navigation.group: Tasks
icon: i-lucide-badge-check
---

A report is a snapshot, and a worktree can change right afterwards. `whatfrees check <path>` re-runs process, file-time, `git status`, unpushed-commit and stash checks for one path, without reading the [cache](/guide/speed) or sizing files.

## Before you start

- Install `whatfrees` ([Quick start](/guide/installation)), or prefix with `npx`.

## Re-check one path

```sh
whatfrees check ~/.codex/worktrees/9f2c/app
```

```text [Output]
✔ no problems /home/you/.codex/worktrees/9f2c/app is safe: deletable

Clean, pushed and untouched for 9 days.
```

Unsaved checkouts exit `1`. Pass `--format agent` for a `whatfrees check: ok.` or `failed.` header.

```sh
whatfrees check ~/.codex/worktrees/56bb/app
```

```text [Output]
✖ no problems /home/you/.codex/worktrees/56bb/app is unsaved: don't delete it

git status lists 2 changed or untracked: a.txt, big.bin.
```

## Guard deletes with --require

Without flags, `check` exits `0` for `safe` and `orphan`. **`--require`** (`--require=safe` or `--require=orphan`) restricts exit `0` to one [verdict](/guide/verdicts), so `&&` stops a delete if the path changed.

```sh
whatfrees check --require=safe ~/.codex/worktrees/56bb/app && echo deleting
```

```text [Output]
✖ no problems /home/you/.codex/worktrees/56bb/app is unsaved: don't delete it

git status lists 2 changed or untracked: a.txt, big.bin.
```

Use `--require=orphan` for an approved orphan (`--require=safe` rejects orphans).

```sh
whatfrees check --require=orphan ~/.codex/worktrees/bb03/app
```

<!-- prettier-ignore -->
```text [Output]
✔ no problems /home/you/.codex/worktrees/bb03/app is orphan: deletable

Its repository no longer knows it: /home/you/app/.git/worktrees/app4 is gone, so git can't tell what it holds.
```

> [!WARNING]
> Exit `0` without `--require=safe` includes `orphan`, which Git cannot inspect.

## What check does not know

`check` knows Git checkouts and agents' leftovers only, not caches, Docker or pnpm stores. A missing path is `unchecked`:

```sh
whatfrees check ~/.codex/worktrees/none/app
```

```text [Output]
✖ no problems /home/you/.codex/worktrees/none/app is unchecked: don't delete it

The path doesn't exist.
```

- Missing or unresolvable physical paths are `unchecked` (`exists: false` when missing).
- Symlinks are judged through their parent folder, not their target.
- Folders grouping checkouts are `ask`, or `live` if busy.
- Other folders are `ask`; regular files in agent roots (or grouping folders under them) are `orphan` after 30 days.

Pass `--json` for [`whatfrees/check@1`](/reference/report#whatfreescheck1).

## Next

- [Verdicts](/guide/verdicts), verdict rules.
- [JSON report](/reference/report#whatfreescheck1), `check@1` fields.
- [Free space with an agent](/guide/agents), agent loop.
