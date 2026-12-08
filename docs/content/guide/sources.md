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

For a checkout under `~/.t3/worktrees`, whatfrees also reads T3 Code's thread database, in a separate process that never opens T3's files for writing. Without sidecar files, it reads the database file alone and doesn't need a writable cache. While T3 Code runs, SQLite would open the write-ahead log (WAL) for writing even on a read-only connection, so whatfrees reads a snapshot instead: a hard link to the database file in its cache folder, opened read-only, and a private copy of the WAL's current transactions. SQLite builds its own index from that copy. Whatfrees opens T3's `-wal` only to copy it and doesn't open its `-shm`. If the database or WAL changes during the read, whatfrees tries once more. The thread state stays unknown when neither attempt can verify the read, when the cache folder is on another filesystem than the database, or when a rollback journal exists. Whatfrees removes each snapshot folder after reading it and cleans up stale snapshots before making another one. The database must have the v2 thread table. During an upgrade, open threads awaiting import still count. Once imported, the v2 record takes precedence. An open thread makes the checkout `ask`. So does a database it can't read safely. A deleted or archived thread adds a line of evidence and changes nothing else, and a checkout no thread names is judged by git alone.

When `~/.t3/userdata/statev2.sqlite` has an older sibling, `state.sqlite`, whatfrees reports the legacy database and any `-wal` or `-shm` sidecars as `unchecked`, with `ls -l` commands for inspection. A newer database does not prove that migration completed. Keep the files together and let T3 Code verify whether it can remove them.

## pnpm stores

The `pnpm-store` source looks for versioned stores, such as `v10`. It checks environment variables, settings files and the usual store folders without starting pnpm.

Each store gets `pnpm store prune --store-dir <store>`, pinned to that store. Without `links/`, the size counts content files no project hard-links to. With a global virtual store (`links/`), it counts the whole store so the upper bound also covers pruned slots. Prune keeps slots still in use, and pnpm 12 also keeps files a registered project copied or cloned. The verdict is `ask`: run the command with the pnpm major that wrote the store (`v3` is pnpm 7 to 9, `v10` is pnpm 10, `v11` is pnpm 11 and 12).

## Docker

The `docker` source asks the Docker daemon what its images, containers, volumes and build cache take, over its socket, or through the `docker` CLI for a named context. Every command targets the host or context that supplied the sizes, so scan again after you change a context's endpoint. OrbStack and Docker Desktop are read through their Docker sockets. Podman isn't read yet: querying its disk usage can initialize or update its store.

Image sizes are Docker's unique-byte estimates. Each `image rm` entry shows an upper bound on unique bytes freed: Docker may refuse removal or keep a parent image as a dangling image. The estimate omits shared layers, including ones a prune may free if it removes every image that shares them. On macOS pruning frees space inside Docker's VM disk first, and the host may get back less space or none until the disk is trimmed.

| Entry | Verdict | Command |
| --- | --- | --- |
| Idle build cache | `safe`, or `ask` with an upper-bound size when Buildx may prune another builder | `docker builder prune -a -f`, without `-f` when it asks |
| Dangling images | `safe` | `docker image prune -f` |
| Each image with a full ID and no reported containers based on it; the tag is a label | `ask`: check for container image mounts and confirm you can pull or rebuild it. Docker may refuse to remove an image with several tags | `docker image rm <id>` |
| Stopped containers | `ask`: their writable layers may hold data | `docker container prune` |
| Unused volumes | `ask` | `docker volume rm <name>` |

A daemon on another machine, through `tcp://`, `ssh://`, a bare `host:port` or a context that points there, is skipped with reason `remote`: its bytes aren't on this disk.

## Caches and models

Package-manager, dev-tool and model caches each have a source: npm, yarn, bun, pip, uv, cargo, go, gradle, maven, Homebrew, Playwright, Puppeteer, Xcode DerivedData and simulators, Android SDK packages and virtual devices, JetBrains, Ollama, LM Studio and Hugging Face. Paths come from each tool's environment variables and defaults. Go discovery reads its settings file without starting Go. Simulator discovery runs `xcrun simctl list` with a timeout.

Ollama rows show a local manifest inspection command, not a deletion command. Verify which store the server uses before removing a model by name.

A tool's own clean command is used when it can target the measured folder, such as `npm cache clean --force --cache <root>` or `uv cache clean --cache-dir <path>`. Otherwise the command is `rm -rf -- <path>`: `safe` on the tool's default folder, and `ask` when an environment variable names the folder, since it may hold files the tool never wrote. Data that exists nowhere else, such as a virtual device or a model you pulled, is `ask`.

## Build output in projects

The `build-output` source looks inside your projects for what a build made and a build makes again. It never walks your home folder. It takes projects from their owners first: T3 Code's projects table, the projects in `~/.claude.json`, and the repositories behind Codex, Conductor and Cursor worktrees. Then it looks up to three levels into the folders people keep code in, such as `~/code`, `~/src`, `~/projects`, `~/dev`, `~/work`, `~/aosp`, `~/android`, `~/AndroidStudioProjects` and each `--root`, plus each git or `repo` checkout right in your home folder. It stops at each checkout it finds. T3 Code's projects table uses the same snapshot reader as its thread database, including committed changes in the write-ahead log. If it can't read the projects, whatfrees looks at T3 Code's worktrees instead.

| Output | How it's found | Verdict | Command |
| --- | --- | --- | --- |
| AOSP `out/` | `out/soong` or `out/target` | `ask`: a rebuild takes hours | `rm -rf -- <out>` |
| Kernel `O=` folder | `.config` and the `source` link make leaves | `ask` | `rm -rf -- <folder>` |
| Kernel built in place | `Kconfig`, `.config` and `vmlinux` or a boot image | `ask`, `upper-bound`: the size counts the sources too | `make -C <tree> clean` |
| Gradle | `.gradle/`, and `build/`, `.cxx/` and `.externalNativeBuild/` next to each build script | `safe` | `rm -rf -- <path>` |
| Cargo | `target/` next to `Cargo.toml` | `safe` | `rm -rf -- <path>` |
| CMake and Emscripten builds | A folder with `CMakeCache.txt` pointing to a source tree outside that folder | `safe` | `rm -rf -- <path>` |
| Tagged caches | A folder with a `CACHEDIR.TAG` | `safe`; `ask` for a Python virtual environment | `rm -rf -- <path>` |

Output a build wrote to in the last 24 hours, or that a running process works inside, is `live`. If whatfrees can't finish checking the folder for recent writes, it reports `ask` rather than `safe`. Output of a project that isn't a git checkout is also `ask`, since whatfrees can't tell its sources are still there. JavaScript output such as `dist` or `.next` isn't reported: across 82 projects on one machine it came to 13 MB.

### node_modules and Nuxt output

The same source reports `node_modules`, `.nuxt` and `.output` next to a `package.json`, in the projects it finds, up to two levels below each project's folder, and in each folder under `~/.t3/scratch`, up to three levels down. T3 Code gives each thread a scratch folder, with no checkout behind it.

These are `ask` when idle, with `rm -rf -- <path>` for use after approval. The folder name and `package.json` do not prove the contents can be rebuilt or that nobody edited them by hand.

These are `live` when the project changed in the last 7 days, or when a process works in it. The project changed when its folder, or anything directly in it, has a newer modification time: a commit, a new lockfile, an install or a build. For a scratch folder, that includes the thread's own files. The size counts what deleting frees: bytes hard-linked from the pnpm store stay on disk, and the entry reports them as `shared`.

### Cargo and tool caches in scratch folders

In each folder under `~/.t3/scratch`, up to three levels down, the same source also reports a Cargo `target/` next to a `Cargo.toml`, and `.cache` and `unitcache` folders. They are `live` before the thread has been idle for 7 days by the rule above. After that, Cargo output and folders with a valid `CACHEDIR.TAG` are `safe`, but a cache name alone is `ask`. The command is `rm -rf -- <path>`.

### Compiler caches

The `ccache`, `sccache` and `emscripten-cache` sources find the compiler caches: ccache through `CCACHE_DIR` or the `cache_dir` in its settings file, sccache through `SCCACHE_DIR`, and Emscripten through `EM_CACHE`, `~/.emscripten`, emsdk and `~/.emscripten_cache`. Each is `safe` with `rm -rf -- <path>` on its default folder. A cache named directly by an environment variable or settings file is `ask` because `rm -rf` removes everything in that folder. When ccache's settings live in its cache folder, the command is `env CCACHE_DIR=<path> ccache -C` instead, which keeps them along with its statistics and folders, so the entry is `ask` with an `upper-bound` size. whatfrees skips that entry if the path contains `$`, which ccache could expand to a different path. An Emscripten cache with `FROZEN_CACHE` on is `ask`: emcc can't build it again.

## fleetjobs mirrors

The `fleetjobs-mirrors` source looks in `~/overflow/mirror`, where fleetjobs copies a checkout at `<path>` to `~/overflow/mirror<path>` before a job runs on this host. A mirror is the first folder on a path there that holds a file, the rule fleetjobs itself uses. fleetjobs touches a `.fleetjobs-mirror-used` file in it on each job, and that file's modification time is the last use; a mirror without one dates from its folder's modification time. A folder it can't read is skipped.

A mirror is `live` while a process works inside it or for 3 days after its last use. After that, a marked mirror is `safe` and one without a marker is `ask`, since a stray file can give a parent folder the same shape. The command is `rm -rf -- <path>`: fleetjobs copies the checkout again on the next job. The size counts what deleting frees, so bytes hard-linked from elsewhere show as `shared`.

## Old agent versions

The `agent-versions` source reports the versions that agents' updaters leave next to the one in use. Each version is its own entry, with `rm -rf -- <path>`.

| Tool | Versions | Kept |
| --- | --- | --- |
| T3 Code | `~/.t3/runtime/versions/<version>` | `activeVersion` and the update's `fromVersion` and `targetVersion` in `~/.t3/runtime/service-state.json`, and any version newer than the active one |
| Codex | `~/.codex/packages/standalone/releases/<version>` | the release `current` links to |
| Claude Code | `~/.local/share/claude/versions/<version>` | the version `~/.local/bin/claude` links to |
| Corepack | `<corepack-home>/v1/<manager>/<version>` | the versions in `lastKnownGood.json`, excluding their hash suffixes |

Corepack uses `COREPACK_HOME` when set. Otherwise it looks under `node/corepack` in `XDG_CACHE_HOME`, `LOCALAPPDATA`, or `~/.cache`, in that order.

An old version is `safe`, because its tool downloads it again when it needs it. A version a running process executes from, or works inside, is `live`. When a tool names no version in use, such as a Claude Code link that is gone, its versions are `ask`.

## Old temp folders

The `tmp` source looks at the top level of the temp folder: `TMPDIR` when it names one, else `/tmp` and `/var/tmp` on Linux. It reports folders and files that you own and that haven't changed for 3 days: neither the entry nor anything directly in it. A process working in the folder (its current directory) keeps it out. So do sockets, links, other users' files, and names programs keep while they run: `tmux-*`, `ssh-*`, `systemd-private-*`, `claude-*`, `snap-private-tmp` and the X11 and ICE socket folders.

Each is `ask`, with `rm -rf -- <path>`: some tools keep state in the temp folder, and a change deeper in the folder isn't seen.

Other users' files in `/tmp` aren't yours to delete one by one, so on Linux the `tmp` source offers a rule instead. It reads the systemd-tmpfiles rules in `/etc/tmpfiles.d`, `/run/tmpfiles.d`, `/usr/local/lib/tmpfiles.d` and `/usr/lib/tmpfiles.d`, where a file overrides one of the same name in a later folder. Of the lines that make `/tmp`, the one in the file whose name sorts first wins, and a line marked `!` runs only at boot. When that line deletes entries after 3 days or less, the source keeps quiet. Otherwise, when other users left entries in `/tmp` untouched for 3 days, one `ask` entry installs the rule `q /tmp 1777 root root 3d`, which ships with whatfrees, and runs it:

```sh
sudo install -m 644 -- <package>/tmpfiles/whatfrees-tmp.conf /etc/tmpfiles.d/00-whatfrees-tmp.conf && sudo systemd-tmpfiles --clean --prefix=/tmp
```

The name starts with `00-` so the rule sorts before the `tmp.conf` most systems ship. The immediate cleanup is limited to `/tmp`. The size is an `estimate` based on old regular files directly under `/tmp`, after checking timestamps and leaving out potential exclusions. It omits directories and files with multiple hard links; locks and shared extents can reduce what it frees. The daily timer then applies the new rule, so check for programs that keep state in `/tmp` longer than three days.

## Swap file

The `swap` source reads `/proc/swaps` on Linux and looks at each swap file, never a partition. A file is reported when it is at least 4 GiB bigger than what the machine needs: twice the swap in use, or half the RAM when that is more, rounded up to a whole GiB. It skips a machine with `resume=` on the kernel command line, which resumes from swap. Without `nohibernate` or `hibernate=no` there either, the evidence says that systemd can still hibernate to the file through EFI, which needs swap as big as the RAM. It leaves files on file systems other than ext4 or XFS alone, where `fallocate` may not make a file `swapon` takes.

The entry is `ask`, its size is `exact`, the file's size minus the new one, and the command rebuilds the file at the same path:

```sh
sudo swapoff /swapfile && sudo rm -f -- /swapfile && sudo fallocate -l 8G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
```

`swapoff` moves what is in swap back to RAM first, so run it when the RAM has room for it.

## Codex sessions

The `codex-sessions` source looks at month folders, `<year>/<month>`, under `$CODEX_HOME/sessions` (else `~/.codex/sessions`) that are older than last month. Each entry is `ask`.

When zstd is installed and the month still holds plain `.jsonl` transcripts, each eligible regular transcript gets its own command: `zstd -q --rm -- <path>`. It compresses only that file in place, leaving neighboring files alone. Codex since June 2026 and loadsheet read the `.jsonl.zst` files, and `codex resume` decompresses one before it writes to it. The size counts the plain transcript whole, as an `upper-bound`.

Otherwise the command is `rm -rf -- <path>`: Codex keeps the transcripts that `codex resume` reads, and deleting a month ends those sessions for good.

## Write your own

A source is a plain object built with `defineSource`. See [the JavaScript API](/reference/api#defining-a-source).
