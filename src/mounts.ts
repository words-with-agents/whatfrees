import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

const DATA = "/System/Volumes/Data";

/** `/` sorts below every other character, so a folder comes right before what it holds. */
export const pathKey = (path: string) => path.replaceAll("/", "\0");

export function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root === "/" ? "/" : `${root}/`);
}

/** Use the Data mount's spelling for paths also reachable through a macOS firmlink. */
async function diskPaths(platform: NodeJS.Platform) {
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

async function deviceRoot(path: string, dev: number): Promise<string> {
  let root = path;
  while (root !== "/") {
    const parent = dirname(root);
    if ((await stat(parent)).dev !== dev) break;
    root = parent;
  }
  return root;
}

interface LinuxMount {
  device: string;
  root: string;
  point: string;
  type: string;
  source: string;
}

function parseMounts(table: string): LinuxMount[] {
  const decode = (path: string) =>
    path.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
  return table
    .split("\n")
    .flatMap((line) => {
      const [before, after] = line.split(" - ");
      const [, , device, root, point] = before!.split(" ");
      const [type, source] = after?.split(" ") ?? [];
      return device && root && point && type && source
        ? [{ device, root: decode(root), point: decode(point), type, source: decode(source) }]
        : [];
    })
    .reverse()
    .sort((left, right) => right.point.length - left.point.length);
}

export interface MountView {
  path: string;
  root: string;
  volume: string;
  whole: boolean;
}

/** Separates the walk's mount from the filesystem whose usage statfs reports. */
export async function mounts(platform: NodeJS.Platform) {
  const canonical = await diskPaths(platform);
  const table =
    platform === "linux"
      ? parseMounts(await readFile("/proc/self/mountinfo", "utf8").catch(() => ""))
      : [];
  const lookup = (path: string) => table.find(({ point }) => within(path, point));
  const nested = (root: string) =>
    table.filter(({ point }) => point !== root && within(point, root));
  const volume = (mount: LinuxMount | undefined, dev: number) => {
    if (mount === undefined) return `dev:${dev}`;
    if (mount.type === "btrfs" && mount.source.startsWith("/dev/")) return `btrfs:${mount.source}`;
    return `linux:${mount.device}`;
  };
  return {
    place(path: string, dev: number) {
      const real = canonical(path, dev);
      const mount = lookup(real);
      return {
        path: mount === undefined ? real : join(mount.root, real.slice(mount.point.length)),
        volume: volume(mount, dev),
      };
    },
    async view(path: string, dev: number): Promise<MountView> {
      const real = canonical(path, dev);
      const mount = lookup(real);
      const point = mount?.point ?? (await deviceRoot(real, dev));
      return {
        path: point,
        root: mount?.root ?? point,
        volume: volume(mount, dev),
        // A bind mount, subvolume or subtree shows part of its file system, while `statfs` counts all of it.
        whole:
          mount === undefined
            ? platform === "darwin"
            : mount.root === "/" &&
              mount.type !== "btrfs" &&
              !nested(point).some(({ device }) => device === mount.device),
      };
    },
    canonical,
    boundaries(root: string) {
      return nested(root).map(({ point }) => point);
    },
  };
}
