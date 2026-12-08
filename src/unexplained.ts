// What the entries account for on each disk, and the maps `whatfrees map` keeps of the rest.
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Cache } from "./cache.ts";
import { by } from "./deadline.ts";
import { within } from "./mounts.ts";
import type { Entry, MapReport } from "./schema.ts";

/** How long a map stands in a scan's report. */
const MAP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Rows of a stored map a scan prints. */
const LARGEST = 5;

interface Owned {
  path: string;
  bytes: number;
}

/** Bytes in use on a file system, from `statfs`. */
export function usedBytes(fs: { blocks: number; bfree: number; bsize: number }): number {
  return (fs.blocks - fs.bfree) * fs.bsize;
}

/**
 * The entries' real paths by the device that holds them, none inside another, each with its
 * `bytes.apparent`. A path not resolved by `deadline` (`performance.now()` time) is left out.
 */
export async function ownedByDisk(
  entries: readonly Entry[],
  deadline: number,
  diskPath: (path: string, dev: number) => string,
): Promise<Map<number, Owned[]>> {
  const placed = await Promise.all(
    entries.flatMap(({ path, bytes }) =>
      path === undefined
        ? []
        : [
            by(
              (async () => {
                try {
                  const real = join(await realpath(dirname(path)), basename(path));
                  const { dev } = await lstat(real);
                  return { path: diskPath(real, dev), dev, bytes: bytes.apparent };
                } catch {
                  // Gone since its source found it: it takes no space.
                  return undefined;
                }
              })(),
              deadline,
              undefined,
            ),
          ],
    ),
  );
  // Sorted with `/` below every other character, so a folder comes right before what it holds.
  const key = (path: string) => path.replaceAll("/", "\0");
  const sorted = placed
    .filter((p) => p !== undefined)
    .sort((a, b) => (key(a.path) < key(b.path) ? -1 : 1));
  const out = new Map<number, Owned[]>();
  for (const { path, dev, bytes } of sorted) {
    const list = out.get(dev) ?? [];
    const last = list.at(-1);
    if (last !== undefined && within(path, last.path)) continue;
    list.push({ path, bytes });
    out.set(dev, list);
  }
  return out;
}

export const mapKey = (dev: number, root: string, scope: string) =>
  `map:${JSON.stringify([dev, root, scope])}`;

/** The last map of the disk `dev` when it is under a day old. */
export function freshMap(
  cache: Cache | undefined,
  dev: number,
  root: string,
  scope: string,
  now: number,
): MapReport | undefined {
  // SAFETY: `whatfrees map` stores a `MapReport` under this key, and records of another build start empty.
  const map = cache?.lastFact(mapKey(dev, root, scope)) as MapReport | undefined;
  if (map === undefined || now - Date.parse(map.mappedAt) > MAP_MAX_AGE_MS) return undefined;
  return map;
}

/**
 * The biggest rows of a map where its space spreads out: no row listed under one holds over half
 * of it. Nothing under a picked row is picked, so none counts another's bytes.
 */
export function largest(map: MapReport): MapReport["rows"] {
  const children = Map.groupBy(map.rows, (row) => dirname(row.path));
  const picked = new Set<string>();
  // Rows under a picked one, which `picked` already counts.
  const covered = new Set<string>();
  for (const row of map.rows)
    if (picked.has(dirname(row.path)) || covered.has(dirname(row.path))) covered.add(row.path);
    else if (!(children.get(row.path) ?? []).some((child) => child.bytes * 2 > row.bytes))
      picked.add(row.path);
  return map.rows
    .filter((row) => picked.has(row.path))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, LARGEST);
}
