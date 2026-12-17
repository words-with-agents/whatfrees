---
title: Find the space no entry explains
navigation.title: Find unexplained space
description: Use whatfrees map to locate large folders outside every built-in source when unexplained disk usage stays high.
navigation.order: 5
navigation.group: Tasks
icon: i-lucide-map
---

Each scan's `explains` line compares `df` usage with entries on that disk. **Unexplained** space is the gap: used bytes no source owns. Past 10 GB on a whole disk with no fresh map, `next` suggests `whatfrees map`.

## Before you start

- Install `whatfrees` ([Quick start](/guide/installation)).

## Map a folder or disk

Run `whatfrees map [<path>]` to scan entries and walk what remains under `<path>` (default `/`) on that file system. The walk has no budget and takes minutes on large disks. Pass `~` to finish faster.

```sh
whatfrees map ~
```

<!-- prettier-ignore -->
```text [Output]
✔ no problems 3 rows (0.1 s walking)

793 GB used on the file system of /home/you: entries explain 449 MB, 83 MB sits under /home/you outside every entry.

Largest outside every entry:
  57 MB /home/you/scratch
    56 MB /home/you/scratch/unpacked
      56 MB /home/you/scratch/unpacked/data.bin (file)
```

A **map row** is one folder or file (` (file)` marks files). Each level lists its top five over `--min` (default `50MB`) and expands folders over half their parent. Hard-linked files count blocks divided by links.

Pass `--min` for smaller folders; `--only`, `--root` and `--budget` apply to the scan only.

```sh
whatfrees map ~ --min 1MB
```

<!-- prettier-ignore -->
```text [Output]
✔ no problems 4 rows (0.1 s walking)

793 GB used on the file system of /home/you: entries explain 449 MB, 83 MB sits under /home/you outside every entry.

Largest outside every entry:
  57 MB /home/you/scratch
    56 MB /home/you/scratch/unpacked
      56 MB /home/you/scratch/unpacked/data.bin (file)
  26 MB /home/you/app
```

A folder with nothing over `--min` prints no rows.

```sh
whatfrees map ~/.config
```

<!-- prettier-ignore -->
```text [Output]
✔ no problems 0 rows (0.1 s walking)

793 GB used on the file system of /home/you/.config: entries explain 449 MB, 4.0 KB sits under /home/you/.config outside every entry.
No folder or file outside the entries reaches --min.
```

## Why rows have no verdict

No source owns a map row, so it carries no verdict and no command. Inspect each path yourself.

Whole-disk maps also show unreadable space (`<size> only root can read, or the file system keeps for itself.` and `<n> folders only root can read, such as <paths>.`). They cache 24 hours (except subtrees, bind mounts, Btrfs or skipped nested mounts). Matching scans show five spread-out rows except with `--exact`.

## Next

- [Command line](/reference/cli#whatfrees-map), `map` flags.
- [JSON report](/reference/report#whatfreesmap1), `map@1` fields.
- [Sources](/guide/sources), built-in sources.
