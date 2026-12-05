---
title: Sources
description: Every place whatfrees looks for space, what it finds there, who it asks, and the verdict it gives.
navigation.order: 5
icon: i-lucide-folder-search
---

A source is one place that holds space. Each one has an id, the platforms it runs on, a cheap `detect` and an `entries` step. A source whose tool isn't on the machine reports nothing and raises no error.

`whatfrees sources` prints the sources your installed version has. Run `whatfrees --only pnpm-store --all` to list detected pnpm stores, or `whatfrees --only worktrees,pnpm-store,docker --all` to include entries from those three sources.

## Agent worktrees

The `worktrees` source looks in the folders where coding agents keep checkouts.

| Agent | Folder |
| --- | --- |
| T3 Code | `~/.t3/worktrees` |
| Codex | `$CODEX_HOME/worktrees`, else `~/.codex/worktrees` |
| Conductor | `~/conductor/workspaces` |
| Cursor | `~/.cursor/worktrees` |
| Claude Code | `<project>/.claude/worktrees`, for each project in `~/.claude.json` and each repository found in the folders above |
| Anything else | Each folder you pass with `--root` |

Under each folder, a git checkout is judged with git. A folder that holds checkouts, such as `<bucket>/<repo>`, is listed by its children. Anything else is a leftover: a folder that isn't a checkout is `ask`, and a regular file in an agent's folder is `orphan` after 30 days without a change.

For a checkout under `~/.t3/worktrees`, whatfrees also reads T3 Code's thread database. If a write-ahead log or other SQLite sidecar exists, whatfrees leaves the thread state unknown rather than risk changing the database files or missing a committed thread. Closing T3 Code and checking again can clear that uncertainty. Threads not yet imported during an upgrade still count. An open thread makes the checkout `ask`. So does a database it can't read safely. A deleted or archived thread adds a line of evidence and changes nothing else, and a checkout no thread names is judged by git alone.

## pnpm stores

The `pnpm-store` source looks for versioned stores, such as `v10`. It checks environment variables, settings files and the usual store folders without starting pnpm.

Each store gets `pnpm store prune --store-dir <store>`, pinned to that store. Without `links/`, the size counts content files no project hard-links to. With a global virtual store (`links/`), it counts the whole store so the upper bound also covers pruned slots. Prune keeps slots still in use, and pnpm 12 also keeps files a registered project copied or cloned. The verdict is `ask`: run the command with the pnpm major that wrote the store (`v3` is pnpm 7 to 9, `v10` is pnpm 10, `v11` is pnpm 11 and 12).

## Docker

The `docker` source asks the Docker daemon what its images, containers, volumes and build cache take, over its socket, or through the `docker` CLI for a named context. Every command targets the host or context that supplied the sizes, so scan again after you change a context's endpoint. OrbStack and Docker Desktop are read through their Docker sockets. Podman isn't read yet: querying its disk usage can initialize or update its store.

Image sizes are Docker's unique-byte estimates, not upper bounds: pruning can also free a layer shared only by the images it removes. On macOS pruning frees space inside Docker's VM disk first, and the host may get back less space or none until the disk is trimmed.

| Entry | Verdict | Command |
| --- | --- | --- |
| Idle build cache | `safe`, or `ask` with an upper-bound size when Buildx may prune another builder | `docker builder prune -a -f`, without `-f` when it asks |
| Dangling images | `safe` | `docker image prune -f` |
| Unused images | `ask` | `docker image prune -a` |
| Stopped containers | `ask`: their writable layers may hold data | `docker container prune` |
| Unused volumes | `ask` | `docker volume rm <name>` |

A daemon on another machine, through `tcp://`, `ssh://`, a bare `host:port` or a context that points there, is skipped with reason `remote`: its bytes aren't on this disk.

## Caches and models

Package-manager, dev-tool and model caches each have a source: npm, yarn, bun, pip, uv, cargo, go, gradle, maven, Homebrew, Playwright, Puppeteer, Xcode DerivedData and simulators, Android SDK packages and virtual devices, JetBrains, Ollama, LM Studio and Hugging Face. Paths come from each tool's environment variables and defaults. Go discovery reads its settings file without starting Go. Simulator discovery runs `xcrun simctl list` with a timeout.

Ollama rows show a local manifest inspection command, not a deletion command. Verify which store the server uses before removing a model by name.

A tool's own clean command is used when it can target the measured folder, such as `npm cache clean --force --cache <root>` or `uv cache clean --cache-dir <path>`. Otherwise the command is `rm -rf -- <path>`: `safe` on the tool's default folder, and `ask` when an environment variable names the folder, since it may hold files the tool never wrote. Data that exists nowhere else, such as a virtual device or a model you pulled, is `ask`.

## Write your own

A source is a plain object built with `defineSource`. See [the JavaScript API](/reference/api#defining-a-source).
