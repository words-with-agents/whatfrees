// `whatfrees map`: where the used space no entry explains sits. It scans first, for the entries'
// paths, then walks one folder's file system outside them, in the walker process, with no budget.
import { lstat, statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { cacheDir, openCache } from "./cache.ts";
import { createWalkHost } from "./measure/index.ts";
import { platformOf, scanWith, type ScanOptions } from "./scan.ts";
import { MAP_SCHEMA, type MapReport } from "./schema.ts";
import { mapKey, ownedByDisk, usedBytes } from "./unexplained.ts";

/** Maps the folders and files under `path` that no entry holds, and keeps the map for a day's scans. */
export async function map(path: string, options: ScanOptions): Promise<MapReport> {
  const root = resolve(path);
  const { dev } = await lstat(root);
  const cache =
    options.cache === false
      ? undefined
      : await openCache(cacheDir(process.env, platformOf(), homedir()));
  // Hidden entries are owned too: in use or small, they still aren't what the map looks for.
  const report = await scanWith({ ...options, all: true }, cache);
  const owned = (await ownedByDisk(report.entries, Infinity)).get(dev) ?? [];
  const explained = owned.reduce((sum, place) => sum + place.bytes, 0);
  const used = usedBytes(await statfs(root));
  const mountPoint = root === "/" || (await lstat(dirname(root))).dev !== dev;

  const started = performance.now();
  const host = createWalkHost();
  try {
    const mapped = await host.map(
      root,
      owned.map((place) => place.path),
      options.min ?? 0,
    );
    const result: MapReport = {
      schema: MAP_SCHEMA,
      path: root,
      used,
      explained,
      mapped: mapped.bytes,
      unreadable: {
        bytes: mountPoint ? Math.max(0, used - explained - mapped.bytes) : null,
        folders: mapped.unreadable.length,
        paths: mapped.unreadable.slice(0, 10),
      },
      rows: mapped.rows,
      mappedAt: new Date().toISOString(),
      ms: Math.round(performance.now() - started),
    };
    if (cache !== undefined) {
      cache.setFact(mapKey(dev), MAP_SCHEMA, result);
      await cache.save((file, text) => host.write(file, text, Infinity));
    }
    return result;
  } finally {
    host.close();
  }
}
