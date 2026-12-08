import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

const DATA = "/System/Volumes/Data";

export function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root === "/" ? "/" : `${root}/`);
}

/** Use the Data mount's spelling for paths also reachable through a macOS firmlink. */
export async function diskPaths(platform: NodeJS.Platform) {
  if (platform === "darwin") {
    try {
      const [{ dev }, table] = await Promise.all([
        stat(DATA),
        readFile("/usr/share/firmlinks", "utf8"),
      ]);
      const links = table.split("\n").flatMap((line) => {
        const [from, to] = line.trim().split(/\s+/);
        return from?.startsWith("/") && to ? [{ from, to: join(DATA, to) }] : [];
      });
      links.sort((a, b) => b.from.length - a.from.length);
      return (path: string, device: number): string => {
        if (device !== dev || within(path, DATA)) return path;
        const link = links.find(({ from }) => within(path, from));
        return link ? join(link.to, path.slice(link.from.length)) : path;
      };
    } catch {
      // macOS without a separate Data volume has no aliases to reconcile.
    }
  }
  return (path: string): string => path;
}

export async function mountRoot(path: string, dev: number): Promise<string> {
  let root = path;
  while (root !== "/") {
    const parent = dirname(root);
    if ((await stat(parent)).dev !== dev) break;
    root = parent;
  }
  return root;
}
