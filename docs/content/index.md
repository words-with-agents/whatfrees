---
title: whatfrees
description: Find what deleting each thing on a Linux or macOS disk frees, whether it is safe, and the command to run. It deletes nothing.
layout: home
seo.title: whatfrees · What deleting it really frees
---

::whatfrees-hero
# What does deleting it really free?

Inspect a Linux or macOS disk to see what deleting each item frees, whether it is safe, and the command to run. It deletes nothing.

#agents
```text
Install whatfrees with npm install --global whatfrees and run whatfrees --json. Follow https://whatfrees.wordswithagents.com/guide/agents to delete only safe entries with their own commands. Right before deleting a worktree, run whatfrees check --json <path> and skip it unless the check exits with 0 and still reports safe.
```

#humans
```sh
npx whatfrees
```

#code
```sh
npx whatfrees
```

#output
<!-- prettier-ignore -->
```text [Output]
✔ no problems in 4 entries (0.5 s)

Free now: 132 MB (safe). Ask first: 163 MB. Unsaved work: 72 MB.
/ has 104 GB free of 916 GB.
whatfrees explains 449 MB of the 793 GB used on /; 792 GB it doesn't.
Totals include entries under --min and can overlap (a project's node_modules is also part of its folder), so deleting everything can free less.

Free now: 96 MB in 1 entry
96 MB safe Codex worktree of app on fix-queue. Clean, pushed and untouched for 9 days. run: whatfrees check --require=safe /home/you/.codex/worktrees/9f2c/app && git -C /home/you/app worktree remove /home/you/.codex/worktrees/9f2c/app

Ask first: 124 MB in 2 entries
64 MB orphan Codex worktree of a repository that is gone. Its repository no longer knows it: /home/you/app/.git/worktrees/app4 is gone, so git can't tell what it holds. run: whatfrees check --require=orphan /home/you/.codex/worktrees/bb03/app && rm -rf -- /home/you/.codex/worktrees/bb03/app
60 MB ask Old temp folder. Untouched for 10 days; no process works in it. Some tools keep state in the temp folder, so look at it before you delete it. run: rm -rf -- /tmp/build-4f1a

Unsaved work: 72 MB in 1 entry
72 MB unsaved Codex worktree of app on wip. git status lists 2 changed or untracked: a.txt, big.bin. run: whatfrees check /home/you/.codex/worktrees/56bb/app

To free 96 MB now, run:
  whatfrees check --require=safe /home/you/.codex/worktrees/9f2c/app && git -C /home/you/app worktree remove /home/you/.codex/worktrees/9f2c/app

next: whatfrees --all   (10 entries hidden: in use or under the minimum)
next: whatfrees map /   (no entry explains 792 GB used on /; map lists the largest folders no source owns)
next: whatfrees check /home/you/.codex/worktrees/9f2c/app   (re-checks a path right before you delete it)
```
::

## Four things it does

::card-group
:::card{title="Counts what deleting frees" icon="i-lucide-scale" to="/guide/sizes"}
Hard-linked files kept outside the folder do not count.
:::

:::card{title="Says whether it is safe" icon="i-lucide-shield-check" to="/guide/verdicts"}
Six verdicts with evidence: `live`, `unsaved`, `orphan`, `safe`, `ask`, `unchecked`.
:::

:::card{title="Stays within a budget" icon="i-lucide-gauge" to="/guide/speed"}
Asks each tool first, walks under a deadline, and caches results.
:::

:::card{title="Re-checks before a delete" icon="i-lucide-badge-check" to="/guide/check"}
`whatfrees check` verifies a worktree right before removal.
:::
::

`npx whatfrees` is a look without installing. To run a command it prints, [install whatfrees first](/guide/installation). It writes only its cache and temporary snapshots of the hosts' thread databases. Handing it to an agent? Read [the agent guide](/guide/agents).
