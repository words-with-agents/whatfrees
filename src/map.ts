// `whatfrees map`: where the used space no entry explains sits. It scans first, for the entries'
// paths, then walks one folder's file system outside them, in the walker process, with no budget.
import { realpath, stat, statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { cacheDir, openCache } from "./cache.ts";
import { createWalkHost } from "./measure/index.ts";
import { diskPaths, mountRoot, within } from "./mounts.ts";
import { platformOf, scanWith, type ScanOptions } from "./scan.ts";
import { MAP_SCHEMA, type MapReport } from "./schema.ts";
import { mapKey, usedBytes } from "./unexplained.ts";

/** Maps the folders and files under `path` that no entry holds, and keeps the map for a day's scans. */
export async function map(path: string, options: ScanOptions): Promise<MapReport> {
  const real = await realpath(path);
  const { dev } = await stat(real);
  const platform = platformOf();
  const diskPath = await diskPaths(platform);
  const root = diskPath(real, dev);
  const cache =
    options.cache === false
      ? undefined
      : await openCache(cacheDir(process.env, platform, homedir()));
  // Hidden entries are owned too: in use or small, they still aren't what the map looks for.
  const scan = await scanWith(options, cache, diskPath);
  const owned = scan.owned.get(dev) ?? [];
  const explained = owned.reduce((sum, place) => sum + place.bytes, 0);
  const used = usedBytes(await statfs(root));
  const mountPoint = root === (await mountRoot(root, dev));

  const started = performance.now();
  const host = createWalkHost();
  try {
    const mapped = owned.some((place) => within(root, place.path))
      ? { bytes: 0, rows: [], unreadable: [] }
      : await host.map(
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
    if (cache !== undefined && mountPoint && scan.scope !== undefined) {
      cache.setFact(mapKey(dev, root, scan.scope), MAP_SCHEMA, result);
      await cache.save((file, text) => host.write(file, text, Infinity));
    }
    return result;
  } finally {
    host.close();
  }
}
