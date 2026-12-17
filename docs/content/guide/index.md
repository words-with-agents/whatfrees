---
title: Introduction
description: Learn what whatfrees reports on Linux and macOS disks, when to use it, and how to preview a scan without installing.
navigation.order: 1
navigation.group: Start
icon: i-lucide-book-open
---

whatfrees inspects a Linux or macOS disk. It reports what deleting each item frees, whether it is safe, and the command to run. It deletes nothing and never modifies your files.

A **source** is one place that holds reclaimable space, such as agent worktrees, pnpm stores, Docker, build output or dev caches. Each item found is an **entry** with three parts:

- **Bytes freed**, not `du` size: blocks kept by an outside hard link do not count.
- **A safety status** with the facts behind it.
- **A quoted POSIX shell command**, built from a fixed list of commands whatfrees may print.

Preview without installing.

```sh
npx whatfrees
```

## When to use it

- Agent worktrees, caches, Docker data or build output filled your disk.
- You want a coding agent to clean up from facts instead of guesses.

Use something else on Windows, or if you want a tool that deletes files itself.

## Next

- [Quick start](/guide/installation), install the command and remove one safe worktree.
