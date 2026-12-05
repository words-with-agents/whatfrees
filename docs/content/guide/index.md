---
title: Introduction to whatfrees
description: whatfrees tells a coding agent what deleting each thing on the disk really frees, whether it's safe, and the command to run.
navigation.order: 1
navigation.title: Introduction
icon: i-lucide-book-open
---

An agent that has to free disk space has a bad choice. It can run `du`, guess which folders are safe, and delete. Or it can ask a person. whatfrees gives it the facts instead.

For each thing that holds space, whatfrees reports:

- **What deleting it frees.** Not what `du` prints. A file that has a hard link outside the folder stays on disk, so it doesn't count.
- **A verdict.** `safe`, `orphan`, `ask`, `unsaved`, `live` or `unchecked`, with the evidence behind it. See [Verdicts](/guide/verdicts).
- **The command.** A POSIX shell command, quoted, built from a short list of known verbs.

It runs on Linux and macOS. It reads and prints. It never deletes, moves or changes your files. The one file it writes is its own size cache.

```sh
whatfrees --min 10MB
```

## Where it looks

A source is a place that holds space. The built-in sources look for agent worktrees and pnpm stores, using Git metadata or pnpm settings when available. See [Sources](/guide/sources) for details, or run `whatfrees sources` to list the sources your installed version supports.

## Pages

| Page | What it answers |
| --- | --- |
| [Installation](/guide/installation) | How to install it and run it the first time |
| [How it stays fast](/guide/speed) | Owners first, a walker with a deadline, hard links counted once |
| [Verdicts](/guide/verdicts) | What each verdict means and which facts decide it |
| [Sources](/guide/sources) | Every place whatfrees looks |
| [whatfrees check](/guide/check) | The re-check to run right before a delete |
| [For agents](/guide/agents) | The loop an agent follows |
| [Command line](/reference/cli) | Every flag and exit code |
| [JSON report](/reference/report) | `whatfrees/report@1`, field by field |
| [JavaScript API](/reference/api) | `scan`, `check`, `measure` and `defineSource` |
