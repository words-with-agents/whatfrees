// What the entries account for on each disk, and the maps `whatfrees map` keeps of the rest.
import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Cache } from "./cache.ts";
import { by } from "./deadline.ts";
import { pathKey, within, type MountView, type mounts } from "./mounts.ts";
import { MAP_SCHEMA, type Entry, type MapReport } from "./schema.ts";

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
 * The entries' filesystem-relative paths by the volume that holds them, each with its
 * `bytes.apparent`. A path not resolved by `deadline` (`performance.now()` time) is left out.
 */
export async function ownedByDisk(
  entries: readonly Entry[],
  deadline: number,
  place: Awaited<ReturnType<typeof mounts>>["place"],
  shown: readonly Entry[] = entries,
  inspection?: ReadonlySet<Entry>,
): Promise<{ owned: Map<string, Owned[]>; aliases: Map<string, string> }> {
  const visible = new Set(shown);
  const parents = new Map<string, Promise<string>>();
  const placed = await Promise.all(
    entries.flatMap((entry) => {
      const { path, bytes } = entry;
      const inspect = inspection?.has(entry);
      return path === undefined || (inspect && !visible.has(entry))
        ? []
        : [
            by(
              (async () => {
                try {
                  const parent = dirname(path);
                  let resolved = parents.get(parent);
                  if (!resolved) {
                    resolved = realpath(parent);
                    parents.set(parent, resolved);
                  }
                  const real = join(await resolved, basename(path));
                  const { dev } = await lstat(real);
                  const location = place(real, dev);
                  return {
                    original: path,
                    entry,
                    ...location,
                    key: pathKey(location.path),
                    dev,
                    bytes: inspect ? undefined : bytes.apparent,
                  };
                } catch {
                  // Gone since its source found it: it takes no space.
                  return undefined;
                }
              })(),
              deadline,
              undefined,
            ),
          ];
    }),
  );
  const sorted = placed
    .filter((p) => p !== undefined)
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const out = new Map<string, Owned[]>();
  const last = new Map<number, string>();
  const roots = new Map<number, { path: string; original: string }>();
  const aliases = new Map<string, string>();
  for (const { path, original, dev, volume, bytes, entry } of sorted) {
    // Match only visible names so a hidden parent never leaks into the report.
    if (visible.has(entry)) {
      const root = roots.get(dev);
      if (root && within(path, root.path)) {
        const alias = join(root.original, path.slice(root.path.length));
        if (alias !== original) aliases.set(original, alias);
      } else roots.set(dev, { path, original });
    }
    if (bytes === undefined) continue;
    const ancestor = last.get(dev);
    if (ancestor !== undefined && within(path, ancestor)) continue;
    last.set(dev, path);
    const list = out.get(volume) ?? [];
    list.push({ path, bytes });
    out.set(volume, list);
  }
  return { owned: out, aliases };
}

export function mapExclusions(
  view: MountView,
  root: string,
  owned: readonly Owned[],
  boundaries: readonly string[],
): string[] {
  const inside = owned.flatMap(({ path }) => {
    if (within(view.root, path)) return [view.path];
    return within(path, view.root) ? [join(view.path, path.slice(view.root.length))] : [];
  });
  if (inside.some((path) => within(root, path))) return [root];
  return [...new Set([...boundaries, ...inside.filter((path) => within(path, root))])].sort();
}

export const mapKey = (view: MountView, scope: string) =>
  `map:${JSON.stringify([view.volume, view.path, scope])}`;

export const mapStamp = (exclude: readonly string[]) =>
  `${MAP_SCHEMA}:${createHash("sha256").update(JSON.stringify(exclude)).digest("hex")}`;

/** The last map of this view and coverage when it is under a day old. */
export function freshMap(
  cache: Cache | undefined,
  view: MountView,
  scope: string,
  exclude: readonly string[],
  now: number,
): MapReport | undefined {
  // SAFETY: `whatfrees map` stores a `MapReport` under this key, and records of another build start empty.
  const map = cache?.fact(mapKey(view, scope), mapStamp(exclude)) as MapReport | undefined;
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
