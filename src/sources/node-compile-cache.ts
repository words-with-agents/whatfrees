// Node's on-disk V8 bytecode compile cache. Because Node writes to it under the temp folder on
// every run, the `tmp` source's 3-day idle window skips it even as it grows to gigabytes.
import { readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { defineSource, type Found } from "../source.ts";
import { lstat } from "./agent-roots.ts";
import { envPaths, removeTree } from "./places.ts";
import { busyDirs } from "./process.ts";
import { tempFolders } from "./tmp.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const DIR_NAME = "node-compile-cache";

export const nodeCompileCache = defineSource({
  id: "node-compile-cache",
  description: "Node's on-disk V8 compile cache, per runtime directory.",
  platforms: ["linux", "darwin"],
  async detect(ctx) {
    const [override] = envPaths(ctx, "NODE_COMPILE_CACHE");
    if (override !== undefined && lstat(override)?.isDirectory()) return true;
    const folders = await tempFolders(ctx);
    return folders.some((folder) => lstat(join(folder, DIR_NAME))?.isDirectory());
  },
  async entries(ctx): Promise<Found[]> {
    const stop = () => ctx.signal.aborted;
    const [folders, busy] = await Promise.all([
      tempFolders(ctx),
      busyDirs(ctx.platform, ctx.signal),
    ]);
    const uid = process.getuid?.();
    const now = Date.now();
    const cutoff = now - DAY_MS;
    const defaultRoots = new Set<string>();
    for (const folder of folders) {
      const candidate = join(folder, DIR_NAME);
      if (!lstat(candidate)?.isDirectory()) continue;
      try {
        defaultRoots.add(await realpath(candidate));
      } catch {
        // Vanished or unreadable between lstat and realpath.
      }
    }

    const out: Found[] = [];
    const [override] = envPaths(ctx, "NODE_COMPILE_CACHE");
    if (override !== undefined) {
      const stat = lstat(override);
      if (stat?.isDirectory()) {
        let physical: string | undefined;
        try {
          physical = await realpath(override);
        } catch {
          // Vanished or unreadable between lstat and realpath.
        }
        if (physical !== undefined && !defaultRoots.has(physical)) {
          const inUse = busy.has(override) || busy.has(physical);
          out.push({
            what: "Node compile cache",
            path: override,
            verdict: inUse ? "live" : "ask",
            evidence: [
              ...(inUse ? ["A running process works in it."] : []),
              "Node compiles scripts again on a cache miss.",
              "NODE_COMPILE_CACHE names this directory; rm -rf removes everything in it.",
            ],
            command: removeTree(override),
            lastUsed: stat.mtime,
          });
        }
      }
    }

    for (const root of defaultRoots) {
      let names: string[];
      try {
        names = (await readdir(root)).sort();
      } catch {
        // Unreadable or vanished compile cache directory.
        continue;
      }
      for (const name of names) {
        if (stop()) return out;
        const path = join(root, name);
        const stat = lstat(path);
        // Skip symlinks, files and other users' caches inside a shared temp directory.
        if (!stat?.isDirectory() || (uid !== undefined && stat.uid !== uid)) continue;
        const inUse = busy.has(path);
        const idle = stat.mtimeMs <= cutoff;
        const days = Math.floor((now - stat.mtimeMs) / DAY_MS);
        out.push({
          what: `Node compile cache ${name}`,
          path,
          verdict: inUse ? "live" : idle ? "safe" : "ask",
          evidence: [
            inUse
              ? "A running process works in it."
              : idle
                ? `Untouched for ${days} ${days === 1 ? "day" : "days"}; no process works in it.`
                : "Written in the last 24 hours; deleting it drops Node's active bytecode cache.",
            "Node compiles scripts again on a cache miss.",
          ],
          command: removeTree(path),
          lastUsed: stat.mtime,
        });
      }
    }
    return out;
  },
});
