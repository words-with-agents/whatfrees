// `whatfrees map`: where the used space no entry explains sits. It scans first, for the entries'
// paths, then walks one folder's file system outside them, in the walker process, with no budget.
import { realpath, stat, statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { cacheDir, openCache } from "./cache.ts";
import { createWalkHost } from "./measure/index.ts";
import { mounts } from "./mounts.ts";
import { platformOf, scanWith, type ScanOptions } from "./scan.ts";
import { MAP_SCHEMA, type MapReport } from "./schema.ts";
import { mapExclusions, mapKey, mapStamp, usedBytes } from "./unexplained.ts";

/** Maps the folders and files under `path` that no entry holds, and keeps the map for a day's scans. */
export async function map(path: string, options: ScanOptions): Promise<MapReport> {
  const real = await realpath(path);
  const { dev } = await stat(real);
  const platform = platformOf();
  const layout = await mounts(platform);
  const root = layout.canonical(real, dev);
  const view = await layout.view(real, dev);
  const cache =
    options.cache === false
      ? undefined
      : await openCache(cacheDir(process.env, platform, homedir()));
  // Hidden entries are owned too: in use or small, they still aren't what the map looks for.
  const scan = await scanWith(options, cache, layout);
  const owned = scan.owned.get(view.volume) ?? [];
  const explained = owned.reduce((sum, place) => sum + place.bytes, 0);
  const used = usedBytes(await statfs(root));
  const whole = view.whole && root === view.path;
  const exclude = mapExclusions(view, root, owned, layout.boundaries(root));

  const started = performance.now();
  const host = createWalkHost();
  try {
    const mapped = exclude.includes(root)
      ? { bytes: 0, rows: [], unreadable: [] }
      : await host.map(root, exclude, options.min ?? 0);
    const result: MapReport = {
      schema: MAP_SCHEMA,
      path: root,
      used,
      explained,
      mapped: mapped.bytes,
      unreadable: {
        bytes: whole ? Math.max(0, used - explained - mapped.bytes) : null,
        folders: mapped.unreadable.length,
        paths: mapped.unreadable.slice(0, 10),
      },
      rows: mapped.rows,
      mappedAt: new Date().toISOString(),
      ms: Math.round(performance.now() - started),
    };
    if (cache !== undefined && whole && scan.scope !== undefined) {
      cache.setFact(mapKey(view, scan.scope), mapStamp(exclude), result);
      await cache.save((file, text) => host.write(file, text, Infinity));
    }
    return result;
  } finally {
    host.close();
  }
}
