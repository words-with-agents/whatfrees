---
title: What deleting frees
description: Learn how whatfrees separates bytes freed from hard-linked shared bytes, what precision marks mean, and when disk recovery differs.
navigation.order: 7
navigation.group: Concepts
icon: i-lucide-scale
---

Running `du` counts every file in a folder once, even when an outside hard link keeps its blocks on disk. Instead, whatfrees counts 512-byte blocks (`st_blocks`, so sparse files count allocated blocks only) per inode. It splits those blocks into three numbers.

- **`frees`**: blocks of files whose hard links are all inside the folder.
- **`shared`**: blocks of hard-linked files kept alive by an outside link.
- **`apparent`**: `frees + shared`, what `du` prints.

## Hard links between two trees

A pnpm or bun project hard-links package files from its store into `node_modules`. Measuring both folders shows the shared `2097152` bytes in each.

```ts [measure.ts]
import { measure } from "whatfrees/measure";

const value = await measure(["/home/you/app/node_modules", "/home/you/.local/share/pnpm/store"]);
console.log(JSON.stringify(value, null, 2));
```

```json [Output]
[
  {
    "path": "/home/you/app/node_modules",
    "frees": 20983808,
    "apparent": 23080960,
    "shared": 2097152,
    "precision": "exact",
    "files": 17
  },
  {
    "path": "/home/you/.local/share/pnpm/store",
    "frees": 32518144,
    "apparent": 34615296,
    "shared": 2097152,
    "precision": "exact",
    "files": 256
  }
]
```

Deleting `node_modules` alone frees `20983808` bytes while shared bytes stay in the store. Non-`owner` entries with `shared > 0` note shared bytes in text reports.

## Precision

**Precision** says how far to trust an entry's size. See all six values and their marks in the [precision table](/reference/report#precision).

A `~` prefix marks a sampled `estimate`, such as 16 of 256 pnpm folders.

```sh
whatfrees --only npm,pnpm-store --min 0
```

<!-- prettier-ignore -->
```text [Output]
✔ no problems in 2 entries (0.3 s)

Free now: 24 MB (safe). Ask first: 31 MB. Unsaved work: 0 B.
/ has 104 GB free of 916 GB.
whatfrees explains 57 MB of the 793 GB used on /; 793 GB it doesn't.
Totals include entries under --min and can overlap (a project's node_modules is also part of its folder), so deleting everything can free less.

Free now: 24 MB in 1 entry
24 MB safe npm cache /home/you/.npm/_cacache. npm downloads a package again when an install needs it. run: npm cache clean --force --cache /home/you/.npm

Ask first: 31 MB in 1 entry
~31 MB ask pnpm v10 store /home/you/.local/share/pnpm/store/v10/files. Counts the content files no project hard-links to. pnpm 12 keeps those a project uses through a copy or clone. Run it with pnpm 10; another pnpm prunes an empty store nested inside this one. Its size is estimated from 16 of its 256 folders; --exact reads them all. du counts 33 MB; 2.0 MB stays, hard-linked from outside. run: pnpm store prune --store-dir /home/you/.local/share/pnpm/store/v10

To free 24 MB now, run:
  npm cache clean --force --cache /home/you/.npm

next: whatfrees map / --only npm,pnpm-store   (no entry explains 793 GB used on /; map lists the largest folders no source owns)
next: whatfrees check /home/you/.local/share/pnpm/store/v10/files   (re-checks a path right before you delete it)
```

A `≤` prefix marks an `upper-bound` where deleting can free less. Here, `BUILDX_BUILDER` selects another builder.

```sh
DOCKER_CONFIG=~/.docker DOCKER_CONTEXT=box BUILDX_BUILDER=other whatfrees --only docker --no-cache
```

<!-- prettier-ignore -->
```text [Output]
✔ no problems in 1 entry (0.3 s)

Free now: 0 B (safe). Ask first: 95 MB. Unsaved work: 0 B.
/ has 104 GB free of 916 GB.
whatfrees explains 0 B of the 793 GB used on /; 793 GB it doesn't.
Totals include entries under --min and can overlap (a project's node_modules is also part of its folder), so deleting everything can free less.

Ask first: 95 MB in 1 entry
≤95 MB ask Idle, non-shared Docker build cache. 1 idle cache records no image shares; a build fetches or rebuilds them. The command may prune another builder than the one measured: BUILDX_BUILDER selects the builder other. run: docker --config /home/you/.docker --context box builder prune -a

next: whatfrees map / --only docker   (no entry explains 793 GB used on /; map lists the largest folders no source owns)
```

## Limits

Your disk can recover less free space than `frees` reports. On macOS, APFS clones share blocks without hard links, so complete walks report `upper-bound`. Docker on macOS frees VM disk space before the host trims it. Entries can overlap, totals mix bounds with owner estimates, open file descriptors hold deleted blocks, and other processes write concurrently. The walker never follows symlinks or crosses file systems.

## Related

- [JSON report](/reference/report#precision), all six `precision` values.
- [Budget and cache](/guide/speed), when walks stop early.
- [JavaScript API](/reference/api#measure), calling `measure()`.
