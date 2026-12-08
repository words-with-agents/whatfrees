---
title: How it stays fast
description: whatfrees asks the owner of each thing first, walks only what no one sized, stops at a deadline, and counts a hard-linked file once.
navigation.order: 3
icon: i-lucide-gauge
---

A scan has a budget of 5 seconds, or 2 once an earlier run left records to fall back on. The clock starts when `whatfrees` starts. Owners get at least 150 ms from startup, slow sizes get another 400 ms after the owners' deadline, and disk stats and cache writes have their own limits. Startup, synchronous source work and writing the output are not interrupted by the timers, so a busy disk adds to the budget: on a machine whose IO pressure stood at 55–94 %, the slowest of 10 runs took 3,591 ms at the 2 second budget and 2,195 ms with `--budget 0`.

## Owners first

The owner of a thing already knows its size and its state. whatfrees asks the owner before it reads a single file.

- **Git.** A checkout's `.git` file, `HEAD`, `commondir`, `packed-refs` and stash log are read from disk. Git lists the effective remote tips once per worktree repository. A match needs no walk. One `git rev-list` answers for the remaining `HEAD`s, and its answers are kept while the remote tips, the shallow boundary and the grafts stay exactly the same, so the next run asks only about `HEAD`s it hasn't seen. `git status` can run alongside that walk for checkouts already known to be pushed, and skips checkouts already decided by a cheaper check. It waits behind the per-repository calls, runs for checkouts never checked before and then the biggest, and only when a checkout's folder, index or `HEAD` moved since its last answer. Otherwise the last answer stands, and the evidence says when git gave it.
- **The process table.** One read of every working directory (`/proc` on Linux, `lsof` on macOS) tells which checkouts are in use.
- **Settings files.** The pnpm store path comes from the environment, `pnpm/rc` and `~/.npmrc`. pnpm doesn't start.

Agent roots are listed in one thread while others read the checkouts it finds. Whether a folder holds checkouts is remembered by the folder's mtime.

A source that can't answer in time shows what it reported last time, dated. One with nothing to show, because it never reported or the records couldn't be read in time, is named in `skipped` with reason `budget`. So is one whose deadline came before it listed anything, while one that ran to the end and found nothing is not named. The rest of the report still prints.

## A walker with a deadline

What no owner sized, a pool of four worker threads walks. It never follows a symlink and never crosses into another file system. The threads live in a child process: a thread inside a read on a busy disk can't hold `whatfrees` open once the report is printed, because the child is killed instead of waited for.

The likeliest deletions go first: `orphan`, then `safe`, `ask`, `unchecked`, `unsaved`, and `live` last. `git status` gets half of what is left of the budget, and sizing gets the rest.

The pnpm store is sized from 16 of its 256 content folders, scaled up, with precision `estimate`. `--exact` and stores with a global virtual store (`links/`) use the whole tree instead.

When the deadline comes, a tree still being read returns what was counted so far. Its `precision` is `lower-bound`, and the text report prints it as `≥4.2 GB`. A tree the walker never reached is `unmeasured`. The report sets `partial` to `true`, and its `next` list suggests a longer budget.

| Flag | Effect |
| --- | --- |
| `--budget 10` | Ten seconds for the whole scan, records or not |
| `--budget 0` | Owners get a short time to answer, but no trees are walked |
| `--exact` | No deadline, and nothing read from the cache or the records. Every tree is read to the end and every place checked again |

## Bytes that come back

`du` counts a file once however many links it has. That isn't what deleting frees. A file with a second link outside the folder stays on disk.

whatfrees counts disk blocks per inode and splits them in two:

| Field | Meaning |
| --- | --- |
| `frees` | Blocks of files whose links are all inside the folder |
| `shared` | Blocks of hard-linked files that a link outside the folder keeps |
| `apparent` | `frees + shared`, what `du` prints |

A pnpm or bun project links its `node_modules` files to the store. Deleting the project frees little of them, and deleting the store frees little while projects still link to it. `shared` shows that.

Sizes come from `st_blocks`, so a sparse file counts the blocks it uses, not the length it claims.

## Last-known records

Each run keeps what it reported for each place, with the time of the check. The next run reads the places no run has read first, then the ones read longest ago, so a run that can't read them all refreshes different ones each time. When the budget runs out before a place is checked again, or before the listing reaches it, the report shows its record instead of `unchecked`:

- `checkedAt` holds the time of the check, and the evidence ends with `Checked 3 h ago; the budget ran out before whatfrees checked again.`
- A record that was `safe` comes out `ask`, since what made it safe may have changed. `whatfrees check` tells whether it still is.
- A place with no record yet stays `unchecked`.
- A dated `live` record stays visible with its check command. Only a checkout known to be in use now is hidden by default.

A source still working past the budget is let go 0.4 s after it, and reports what it found with the sizes it had, or its records.

A clean `git status` is reused while the checkout's folder, index and `HEAD` hold, so a scan's `safe` means clean when `git status` last ran, and `checkedAt` dates that run. Dated `safe` rows do not count toward `totals.safe`. `whatfrees check` never reads a record or a cached `git status`. A tracked file rewritten in place moves no stamp a scan watches, so a scan can still show the checkout as clean; `check` runs `git status` again and catches it.

A `git status` the budget stopped is kept with its date and the time it ran. Scans don't ask it again until the checkout's folder, index or `HEAD` moves, a run gives git twice that time, or a day passes; until then the checkout is `unchecked`, and its evidence names `whatfrees check <path>`.

## Partial results

A report is always whole entries. A budget cut never leaves half an entry. Three fields say what is missing:

- `partial` is `true` when a source or a walk didn't finish.
- `skipped` names each source that has nothing in the report because it had no answer in time (`budget`), failed (`error`) or measures another machine (`remote`).
- Each entry's `bytes.precision` says how far to trust its size. See [the JSON report](/reference/report#precision).

## The map

`whatfrees map` has no budget: it reads every folder on one file system outside the entries' paths, which takes minutes on a disk with millions of files. A scan never walks for it. It compares the disk's used bytes with the entries' sizes, which costs one `statfs` and one `lstat` per entry, and shows the last map when it is under a day old. The map runs in the walker process, which writes the cache, so `whatfrees` exits once it has printed the answer.

## The cache

One file, `records-v4.json`, holds three things:

- **Sizes**, by path and a stamp. A file's stamp is its mtime with its block and link counts. A tree's stamp comes from its source, such as folder mtimes, the git index and `HEAD`, or `.modules.yaml`. A tree with no stamp from its source is walked again after a day. A reused size has `cached: true` and `bytes.measuredAt`.
- **Answers that are slow to get**, such as `git status` and which folders hold checkouts, by the stamp they were given under.
- **Records**, the last entry each source reported for each place.
- **Maps**, the last `whatfrees map` of each whole file system, by source selection, extra roots and excluded paths. A scan with the same coverage shows one for a day unless it runs with `--exact`.

Budgeted scans stop waiting for the cache read 500 ms after startup and for disk stats 150 ms after the budget. A pending filesystem read can still delay process exit after the report is printed. The file is written whole to a temporary name and renamed over the old one. A budgeted scan skips the write when no walker process is available. The report waits for the write no more than half a second past the budget. A write the walker has received can finish after `whatfrees` exits; a write still queued in the CLI may not get through. `--budget 0` can read the cache but doesn't write it.

See [Installation](/guide/installation#where-the-cache-goes) for the folder. `--exact` writes the cache but reads none of it. `--no-cache` neither reads nor writes it.
