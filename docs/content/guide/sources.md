---
title: Sources
description: Look up all 32 built-in whatfrees sources, their paths, environment variables, default verdicts, exceptions and commands.
navigation.order: 9
navigation.group: Lookup
icon: i-lucide-folder-search
---

An absent tool reports nothing and raises no error. Run `whatfrees sources` to list all 32 sources. Pass `--only <ids>` (comma-separated or repeated) to filter, and `--root <dir>` for extra folders.

```sh
whatfrees sources
```

<!-- prettier-ignore -->
```text [Output]
✔ no problems

worktrees  linux, darwin  Worktrees of T3 Code, Claude Code, Codex, Conductor, Cursor and --root, what agents leave next to them, and T3 Code's database.
pnpm-store  linux, darwin  pnpm content-addressable stores: the files no project links to, which prune removes.
docker  linux, darwin  Docker (also OrbStack and Docker Desktop): build cache, unused images, stopped containers, unused volumes.
npm  linux, darwin  npm's cache of downloaded packages.
yarn  linux, darwin  Yarn's cache of downloaded packages, classic and berry.
bun  linux, darwin  bun's install cache.
pip  linux, darwin  pip's cache of downloads and wheels.
uv  linux, darwin  uv's cache of downloads and builds.
cargo  linux, darwin  cargo's downloaded crates and git dependencies.
go  linux, darwin  Go's module cache and build cache.
gradle  linux, darwin  Gradle's dependency caches.
maven  linux, darwin  Maven's local repository.
homebrew  linux, darwin  Homebrew's downloaded bottles and casks.
playwright  linux, darwin  Browsers Playwright downloaded.
puppeteer  linux, darwin  Browsers Puppeteer downloaded.
xcode-derived-data  darwin  Xcode's build products and indexes.
xcode-simulators  darwin  iOS simulators whose runtime is gone.
android-sdk  linux, darwin  Android SDK packages: platforms, build tools, NDKs and emulator images.
android-avd  linux, darwin  Android virtual devices.
jetbrains  linux, darwin  JetBrains IDE caches, one per IDE version.
ollama  linux, darwin  Models Ollama pulled, sized from their manifests.
lm-studio  linux, darwin  Models LM Studio downloaded.
huggingface  linux, darwin  Models and datasets in the Hugging Face hub cache.
build-output  linux, darwin  Build output in your projects: AOSP out/, kernel builds, Gradle, Cargo and CMake build folders, and the node_modules and Nuxt output of idle projects.
ccache  linux, darwin  ccache's compiler cache.
sccache  linux, darwin  sccache's local compiler cache.
emscripten-cache  linux, darwin  Emscripten's cache of system libraries built for WebAssembly.
tmp  linux, darwin  Folders and files in the temp folders that are yours and have sat untouched for 3 days, and on Linux, a rule that deletes what other users left in /tmp when none does.
swap  linux  A swap file 4 GiB or more bigger than twice the swap in use, or half the RAM, on a machine that doesn't resume from swap.
codex-sessions  linux, darwin  Codex's session transcripts from before last month: compressed in place when zstd is installed and some are still plain, deleted otherwise.
fleetjobs-mirrors  linux, darwin  The copies of checkouts that fleetjobs keeps in ~/overflow/mirror on a host it runs jobs on.
agent-versions  linux, darwin  Old installed versions of T3 Code, Codex, Claude Code and Corepack's package managers, next to the one in use.
```

Filter to one source with `--only`.

```sh
whatfrees --only worktrees
```

<!-- prettier-ignore -->
```text [Output]
✔ no problems in 3 entries (0.6 s)

Free now: 108 MB (safe). Ask first: 72 MB. Unsaved work: 72 MB.
/ has 104 GB free of 916 GB.
whatfrees explains 252 MB of the 793 GB used on /; 793 GB it doesn't.
Totals include entries under --min and can overlap (a project's node_modules is also part of its folder), so deleting everything can free less.

Free now: 96 MB in 1 entry
96 MB safe Codex worktree of app on fix-queue. Clean, pushed and untouched for 9 days. run: whatfrees check --require=safe /home/you/.codex/worktrees/9f2c/app && git -C /home/you/app worktree remove /home/you/.codex/worktrees/9f2c/app

Ask first: 64 MB in 1 entry
64 MB orphan Codex worktree of a repository that is gone. Its repository no longer knows it: /home/you/app/.git/worktrees/app4 is gone, so git can't tell what it holds. run: whatfrees check --require=orphan /home/you/.codex/worktrees/bb03/app && rm -rf -- /home/you/.codex/worktrees/bb03/app

Unsaved work: 72 MB in 1 entry
72 MB unsaved Codex worktree of app on wip. git status lists 2 changed or untracked: a.txt, big.bin. run: whatfrees check /home/you/.codex/worktrees/56bb/app

To free 96 MB now, run:
  whatfrees check --require=safe /home/you/.codex/worktrees/9f2c/app && git -C /home/you/app worktree remove /home/you/.codex/worktrees/9f2c/app

next: whatfrees --all   (7 entries hidden: in use or under the minimum)
next: whatfrees map / --only worktrees   (no entry explains 793 GB used on /; map lists the largest folders no source owns)
next: whatfrees check /home/you/.codex/worktrees/9f2c/app   (re-checks a path right before you delete it)
```

Only absolute environment-variable paths apply. Unless another command is listed, the command is `rm -rf -- <path>`. Cache entries using `rm -rf` are `safe` on defaults (unless noted) and `ask` when an env var or config names the folder.

## Worktrees and agent leftovers

| Source | Paths & variables | Verdict & exceptions | Command |
| --- | --- | --- | --- |
| `worktrees` | `~/.t3/worktrees`; `$CODEX_HOME/worktrees` (`~/.codex/worktrees`); `~/conductor/workspaces`; `~/.cursor/worktrees`; `<project>/.claude/worktrees` (`$CLAUDE_CONFIG_DIR/.claude.json`, `~/.claude.json`, other agents' repos); `--root` | [Git rules](/guide/verdicts); grouping dirs list children; non-checkouts `ask`; agent-root files (not `--root`) `orphan` after 30d. T3 checkouts `ask` if thread open or `~/.t3/userdata/statev2.sqlite` unreadable (deleted/archived add evidence; legacy rows count until imported). `worktrees:t3-database` `ask`; legacy `state.sqlite`/`-wal`/`-shm` `unchecked` (keep together for T3 Code) | Guarded `git worktree remove` or `rm -rf`; `whatfrees check <p>`; `ls -l -- <p>` (legacy db) |
| `agent-versions` | `~/.t3/runtime/versions/<v>` (keeps active/update/newer in `service-state.json`); `~/.codex/packages/standalone/releases/<v>` (`current`); `~/.local/share/claude/versions/<v>` (`~/.local/bin/claude`); Corepack `COREPACK_HOME`/`XDG_CACHE_HOME`/`LOCALAPPDATA`/`~/.cache` `node/corepack/v1/<m>/<v>` (`lastKnownGood.json`) | `safe`; `live` if busy; `ask` if active version unknown | — |
| `codex-sessions` | `$CODEX_HOME/sessions/<y>/<m>` (`~/.codex/sessions`), older than last month | `ask`; plain single-link `.jsonl` (no `.zst`) compresses in place (`upper-bound`, read by Codex/`loadsheet`) if `zstd` is on `PATH`; `rm -rf` ends sessions for good | `zstd -q --rm -- <p>`, else — |
| `fleetjobs-mirrors` | `~/overflow/mirror` (first dir with a file); `.fleetjobs-mirror-used` or mtime; unreadable skipped | `live` if busy or used in 3d; `safe` with marker, `ask` without | — |

## Package managers

| Source | Paths & variables | Verdict & exceptions | Command |
| --- | --- | --- | --- |
| `pnpm-store` | `npm_config_store_dir`, `XDG_CONFIG_HOME` (`pnpm/rc`), `~/.npmrc`, `$PNPM_HOME/store`, `$XDG_DATA_HOME/pnpm/store`, `~/Library/pnpm/store` (macOS), `~/.local/share/pnpm/store` (Linux); `v<N>/files` | `ask` (matching major: `v3` 7–9, `v10` 10, `v11` 11–12). No `links/`: unlinked (`estimate`, 16/256). With `links/`: whole store (`upper-bound`); prune keeps active slots and pnpm 12 clones | `pnpm store prune --store-dir <store>` |
| `npm` | `<root>/_cacache` (`npm_config_cache`, `NPM_CONFIG_CACHE`, `~/.npm`) | `safe` | `npm cache clean --force --cache <root>` |
| `yarn` | `YARN_CACHE_FOLDER`, `$XDG_CACHE_HOME/yarn`, `~/Library/Caches/Yarn` (classic); `$YARN_GLOBAL_FOLDER/cache`, `~/.yarn/berry/cache` (berry) | `safe` (classic `ask` via env) | — |
| `bun` | `BUN_INSTALL_CACHE_DIR`, `$BUN_INSTALL/install/cache`, `$XDG_CACHE_HOME/.bun/install/cache`, `~/.bun/install/cache` | `safe` (`ask` via `BUN_INSTALL_CACHE_DIR`) | — |
| `pip` | `PIP_CACHE_DIR` (`http`, `http-v2`, `wheels`) or default `pip` cache | `safe` default; `ask` via env | — |
| `uv` | `UV_CACHE_DIR`, default `uv` cache, `~/.cache/uv` | `safe` | `uv cache clean --cache-dir <path>` |
| `cargo` | `CARGO_HOME`, `~/.cargo` | `safe` (`registry/src`, `git/checkouts`) with `cargo-cache` on `PATH`; else `ask` (`registry`, `git`) | — |
| `go` | `GOENV` (`off` skips file), `<config>/go/env`, `GOPATH`, `GOMODCACHE`, `GOCACHE` | `safe` | `env GOMODCACHE=<p> go clean -modcache`; `env GOCACHE=<p> go clean -cache` |
| `gradle` | `caches` under `GRADLE_USER_HOME`, `~/.gradle` | `safe` | — |
| `maven` | `~/.m2/repository` | `ask` on default (local `mvn install`) | — |
| `homebrew` | `downloads` under `HOMEBREW_CACHE` or default `Homebrew` | `safe` | — |

## Docker

This source reads `DOCKER_CONFIG`, `DOCKER_HOST`, `DOCKER_CONTEXT`, `BUILDX_BUILDER`, `BUILDX_CONFIG` and `XDG_RUNTIME_DIR`. It queries `/var/run/docker.sock`, `$XDG_RUNTIME_DIR/docker.sock`, `~/.docker/run/docker.sock`, `~/.docker/desktop/docker.sock` and `~/.orbstack/run/docker.sock` via `GET /system/df`, or `docker system df` for named contexts. Commands target the measured endpoint; rescan if a context changes. Remote daemons (`tcp://`, `ssh://`, `host:port`) skip as `remote`. Podman is skipped because querying can initialize its store. On macOS, pruning frees VM disk space first (`upper-bound` on build cache, containers and volumes).

| Entry | Verdict & exceptions | Command |
| --- | --- | --- |
| Idle build cache | `safe`; `ask`, `upper-bound`, no `-f` if Buildx may prune another builder | `docker <ep> builder prune -a -f` |
| Dangling images | `safe` | `docker <ep> image prune -f` |
| Unused images (full ID) | `ask`, `upper-bound` unique bytes (no shared layers; multi-tag may refuse) | `docker <ep> image rm <id>` |
| Stopped containers | `ask` (writable layers may hold data) | `docker <ep> container prune` |
| Unused volumes | `ask` (anonymous: first 12 chars) | `docker <ep> volume rm <name>` |

```sh
DOCKER_HOST=tcp://10.0.0.2:2375 whatfrees --only docker --no-cache
```

<!-- prettier-ignore -->
```text [Output]
✔ no problems in 0 entries (0.2 s)

Free now: 0 B (safe). Ask first: 0 B. Unsaved work: 0 B.
/ has 104 GB free of 916 GB.
whatfrees explains 0 B of the 793 GB used on /; 793 GB it doesn't.
skipped: docker (Docker runs on tcp://10.0.0.2:2375; its bytes aren't on this disk.)
Nothing to free.

next: whatfrees map / --only docker   (no entry explains 793 GB used on /; map lists the largest folders no source owns)
```

## Dev tools and local models

| Source | Paths & variables | Verdict & exceptions | Command |
| --- | --- | --- | --- |
| `playwright` | `PLAYWRIGHT_BROWSERS_PATH` or default `ms-playwright` | `safe` (`ask` via env) | — |
| `puppeteer` | `PUPPETEER_CACHE_DIR` or `~/.cache/puppeteer` | `safe` (`ask` via env) | — |
| `xcode-derived-data` | `~/Library/Developer/Xcode/DerivedData` (macOS) | `safe` | — |
| `xcode-simulators` | `xcrun simctl list devices unavailable -j` (macOS) | `ask`; never cached | `xcrun simctl delete <udid>` |
| `android-sdk` | `ANDROID_HOME`, `ANDROID_SDK_ROOT`, `~/Library/Android/sdk`, `~/Android/Sdk` | `ask` | `sdkmanager --uninstall <id> --sdk_root=<root>` |
| `android-avd` | `ANDROID_AVD_HOME`, `$ANDROID_USER_HOME/avd`, `~/.android/avd` | `ask` | `env ANDROID_AVD_HOME=<r> avdmanager delete avd -n <n>`, or — |
| `jetbrains` | Default `JetBrains` cache, per IDE version | `ask` on default (Local History) | — |
| `ollama` | `OLLAMA_MODELS`, `~/.ollama/models`, `/usr/share/ollama/.ollama/models` (Linux) | `ask`, `upper-bound`; verify server store | `ls -l -- <manifest>` |
| `lm-studio` | `<publisher>/<model>` in `~/.lmstudio/models`, `~/.cache/lm-studio/models` | `ask` | — |
| `huggingface` | `HF_HUB_CACHE`, `HUGGINGFACE_HUB_CACHE`, `$HF_HOME/hub`, `~/.cache/huggingface/hub` | `ask` | `hf cache rm -y <repo> --cache-dir <root>` if `hf` on `PATH`, else — |

## Build output and compiler caches

The `build-output` source never walks `~`. Projects come from T3 Code's projects table (or worktrees), `~/.claude.json`, other agents' worktrees, and direct git/`.repo` checkouts in `~`. It also looks 3 levels into `--root` and common code folders, stopping at checkouts and skipping `node_modules`, `build`, `out`, `target`, `dist` and `vendor`. Busy or 24-hour-recent outputs are `live`; non-git projects and cut-off checks are `ask`. JS `dist`/`.next` are skipped.

| Source | Paths & variables | Verdict & exceptions | Command |
| --- | --- | --- | --- |
| `build-output` | Code dirs (`code`, `src`, `projects`, `Projects`, `dev`, `work`, `workspace`, `repos`, `git`, `github`, `Developer`, `aosp`, `android`, `AndroidStudioProjects`, `kernel`, `linux`): AOSP `out/soong`\|`target`; Kernel `O=` (`.config`+`source`); Kernel in-tree (`Kconfig`+`.config`+image); Gradle `.gradle/`, `build/`, `.cxx/`, `.externalNativeBuild/`; Cargo `target/`; out-of-tree `CMakeCache.txt`; `CACHEDIR.TAG` | AOSP/Kernel `ask` (in-tree `upper-bound`); Gradle/Cargo/CMake/tagged `safe` (`pyvenv.cfg` `ask`) | —; in-tree kernel: `make -C <tree> clean` |
| `build-output` (JS & scratch) | `node_modules`, `.nuxt`, `.output` (2 levels in projects, 3 in `~/.t3/scratch`); Cargo `target/`, `.cache`, `unitcache` in `~/.t3/scratch` | `live` if busy or changed in 7d; JS and untagged scratch caches `ask`; scratch Cargo and valid `CACHEDIR.TAG` `safe` | — |
| `ccache` | `CCACHE_DIR`, `cache_dir` (`CCACHE_CONFIGPATH`, `~/.ccache/ccache.conf`, `<config>/ccache/ccache.conf`), `~/.ccache`, default `ccache` | `safe` default (`ask` env/config); `ask` + `upper-bound` if `ccache.conf` inside cache (skip if `$` in path) | —, or `env CCACHE_DIR=<p> ccache -C` |
| `sccache` | `SCCACHE_DIR` or default `sccache` | `safe` (`ask` via env) | — |
| `emscripten-cache` | `EM_CACHE`, `CACHE` in `~/.emscripten`, `$EMSDK` (`~/emsdk`), `~/.emscripten_cache` | `safe` default (`ask` env, `CACHE`, `EM_FROZEN_CACHE`/`FROZEN_CACHE`) | — |

## System temp and swap

| Source | Paths & rules | Verdict & exceptions | Command |
| --- | --- | --- | --- |
| `tmp` | Top level of `TMPDIR`, else `/tmp` and `/var/tmp` (Linux); owned, untouched 3d (skips busy dirs, links, sockets, `tmux-*`, `ssh-*`, `systemd-private-*`, `claude-*`, `snap-private-tmp`, `whatfrees*`, `.X11-unix`, `.ICE-unix`, `.font-unix`, `.XIM-unix`, `.Test-unix`). On Linux, adds `age-rule` (`q /tmp 1777 root root 3d`, `estimate` of direct single-link files) if no rule cleans `/tmp` in ≤ 3d and other users left 3d-old files | `ask` (daily timer applies rule after install) | —; rule: `sudo install -m 644 -- <pkg>/tmpfiles/whatfrees-tmp.conf /etc/tmpfiles.d/00-whatfrees-tmp.conf && sudo systemd-tmpfiles --clean --prefix=/tmp` |
| `swap` | Linux `/proc/swaps` files (not partitions) on ext4/XFS ≥ 4 GiB over `max(2× swap used, RAM/2)` rounded up to GiB; skips `resume=`; warns on EFI hibernation without `nohibernate`/`hibernate=no` | `ask`, `exact`; run when RAM has room | `sudo swapoff <p> && sudo rm -f -- <p> && sudo fallocate -l <n>G <p> && sudo chmod 600 <p> && sudo mkswap <p> && sudo swapon <p>` |

```sh
whatfrees --only swap --no-cache
```

<!-- prettier-ignore -->
```text [Output]
✔ no problems in 1 entry (0.3 s)

Free now: 0 B (safe). Ask first: 4.0 GB. Unsaved work: 0 B.
/ has 98 GB free of 916 GB.
whatfrees explains 4.0 GB of the 799 GB used on /; 795 GB it doesn't.
Totals include entries under --min and can overlap (a project's node_modules is also part of its folder), so deleting everything can free less.

Ask first: 4.0 GB in 1 entry
4.0 GB ask Oversized swap file. It takes 6.0 GiB; the machine has 4.0 GiB of RAM and 0.0 GiB of swap in use. Twice the swap in use, or half the RAM when that is more, rounded up, is 2 GiB. swapoff moves what is in swap back to RAM first, so run it when the RAM has room for it. The new file keeps the path, so /etc/fstab still names it. Nothing on the kernel command line turns hibernation off, and systemd can hibernate to a swap file through EFI without resume=. Hibernating needs swap as big as the RAM, so check that this machine never hibernates first. run: sudo swapoff /swapfile && sudo rm -f -- /swapfile && sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile

next: whatfrees map / --only swap   (no entry explains 795 GB used on /; map lists the largest folders no source owns)
next: whatfrees check /swapfile   (re-checks a path right before you delete it)
```

To build your own source, see [`defineSource`](/reference/api#definesource).
