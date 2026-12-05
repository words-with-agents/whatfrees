---
title: Sources
description: Every place whatfrees looks for space, what it finds there, who it asks, and the verdict it gives.
navigation.order: 5
icon: i-lucide-folder-search
---

A source is one place that holds space. Each one has an id, the platforms it runs on, a cheap `detect` and an `entries` step. A source whose tool isn't on the machine reports nothing and raises no error.

`whatfrees sources` prints the sources your installed version has. `--only worktrees,docker` runs just those.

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

For a checkout under `~/.t3/worktrees`, whatfrees also reads T3 Code's thread database in read-only, immutable mode. An open thread makes the checkout `ask`. So does a database it can't read safely. A deleted or archived thread adds a line of evidence and changes nothing else.

## Package managers and caches

These caches download again when an install needs them, so deleting one costs time and bandwidth, never work. The paths come from each tool's environment variables, settings and defaults. No package manager starts.

| Source | Finds | Verdict |
| --- | --- | --- |
| `pnpm-store` | Versioned pnpm stores, such as `v10` | `ask`. Link counts don't tell what `pnpm store prune` keeps, so the size is `unmeasured` |
| `npm` | `~/.npm/_cacache`, or `npm_config_cache` | `safe` |
| `yarn` | The Yarn classic cache and the Yarn berry global cache | `safe` |
| `bun` | The bun install cache | `safe`. Projects hard-link from it, so `shared` bytes stay |
| `pip` | pip's wheel and download cache | `safe` |
| `uv` | uv's cache | `safe` |
| `cargo` | `registry` and `git` under `CARGO_HOME`. With `cargo-cache` installed, only the extracted crate sources and git checkouts | `ask`, or `safe` for the extracted parts when `cargo-cache` is installed |
| `go` | The module cache and the build cache, paths read from the environment and the `go env` file, without starting `go` | `safe` |
| `gradle` | `caches` under `GRADLE_USER_HOME` | `safe` |
| `maven` | `~/.m2/repository` | `ask`. It also holds what `mvn install` put there from your own projects |
| `homebrew` | Downloaded bottles and casks | `safe` |

## Developer tools

| Source | Finds | Verdict |
| --- | --- | --- |
| `playwright` | Browsers Playwright downloaded | `safe` |
| `puppeteer` | Browsers Puppeteer downloaded | `safe` |
| `xcode-derived-data` | Xcode build products and indexes. macOS only | `safe` |
| `xcode-simulators` | Simulators whose runtime is gone, from `xcrun simctl`. macOS only | `ask`. Deleting one removes its apps and data |
| `android-sdk` | Platforms, build tools, NDKs, CMake and emulator images, one entry each | `ask` |
| `android-avd` | Android virtual devices | `ask`. The disk image exists nowhere else |
| `jetbrains` | One cache per IDE version | `ask`. Removing it can erase Local History |

## Containers

| Source | Finds | Verdict |
| --- | --- | --- |
| `docker` | Idle build cache, untagged images, images no container uses, stopped containers and unused volumes. It also covers OrbStack and Docker Desktop, which are Docker daemons | `safe` for untagged images and stopped containers. `ask` for the rest |
| `orbstack` | The size of OrbStack's whole disk image on macOS, as context for the Docker entries inside it | `ask`. Prune inside Docker instead of deleting it |
| `podman` | Skipped. A disk-usage query can initialize or update Podman's store, and whatfrees doesn't write | None |

Docker sizes itself. The `docker` source reads `/system/df` over the daemon's socket, or `docker system df -v` when there is no socket, as with a remote `DOCKER_HOST`. It follows `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_CONFIG` and the usual socket paths. It never walks a path, so its `precision` is `owner`.

Docker's numbers estimate unique bytes. Layers that images share stay until the last image that uses them goes.

## Models

| Source | Finds | Verdict |
| --- | --- | --- |
| `ollama` | Each pulled model, sized from its manifest. A layer another model also uses is `shared` | `ask` |
| `lm-studio` | Models LM Studio downloaded | `ask` |
| `huggingface` | Models, datasets and spaces in the hub cache | `ask` |

Models are big and slow to download again, so all of them are `ask`.

## Write your own

A source is a plain object built with `defineSource`. See [the JavaScript API](/reference/api#defining-a-source).
