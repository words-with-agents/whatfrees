// The copies of checkouts that fleetjobs leaves on a host it ran jobs on: a checkout at <root> is
// mirrored at ~/overflow/mirror<root>. A mirror is the first folder on a path under
// ~/overflow/mirror that holds a file, as fleetjobs itself finds them, and fleetjobs touches
// `.fleetjobs-mirror-used` in it each time a job runs there. Mirrors older than that marker have
// none.
import { lstatSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { defineSource, type Found } from "../source.ts";
import { removeTree } from "./places.ts";
import { busyDirs } from "./process.ts";

const MARKER = ".fleetjobs-mirror-used";
const IDLE_MS = 3 * 24 * 60 * 60 * 1000;

interface Mirror {
  path: string;
  /** The marker's mtime, or the folder's own for a mirror without one. */
  lastUsed: Date;
  marked: boolean;
}

async function mirrorsUnder(root: string, signal: AbortSignal): Promise<Mirror[]> {
  const found: Mirror[] = [];
  const pending = [root];
  while (pending.length > 0) {
    signal.throwIfAborted();
    const dir = pending.pop()!;
    try {
      const children = await readdir(dir, { withFileTypes: true });
      if (dir === root || children.every((child) => child.isDirectory())) {
        for (const child of children) if (child.isDirectory()) pending.push(join(dir, child.name));
        continue;
      }
      const marker = children.some((child) => child.name === MARKER && child.isFile());
      const used = await lstat(marker ? join(dir, MARKER) : dir);
      found.push({ path: dir, lastUsed: used.mtime, marked: marker });
    } catch (error) {
      // A folder that vanished or that this user can't read holds no mirror it could judge; the
      // others are still worth reporting.
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (!["ENOENT", "EACCES", "EPERM"].includes(String(code))) throw error;
    }
  }
  return found;
}

export const fleetjobsMirrors = defineSource({
  id: "fleetjobs-mirrors",
  description:
    "The copies of checkouts that fleetjobs keeps in ~/overflow/mirror on a host it runs jobs on.",
  platforms: ["linux", "darwin"],
  detect: (ctx) => {
    try {
      return lstatSync(join(ctx.home, "overflow", "mirror")).isDirectory();
    } catch {
      // No such folder: fleetjobs never ran a job here.
      return false;
    }
  },
  async entries(ctx) {
    const root = join(ctx.home, "overflow", "mirror");
    const busy = await busyDirs(ctx.platform, ctx.signal);
    const now = Date.now();
    return (await mirrorsUnder(root, ctx.signal)).map(({ path, lastUsed, marked }): Found => {
      const activity = busy.has(path)
        ? "A running process works inside it."
        : now - lastUsed.getTime() < IDLE_MS
          ? marked
            ? "A job used it in the last 3 days."
            : "It changed in the last 3 days."
          : undefined;
      return {
        what: `fleetjobs mirror of ${path.slice(root.length)}`,
        path,
        verdict: activity !== undefined ? "live" : marked ? "safe" : "ask",
        evidence: [
          activity ??
            (marked
              ? "No process works inside it, and no job used it for 3 days."
              : "No process works inside it, and it hasn't changed for 3 days."),
          ...(marked
            ? []
            : [
                `It has no fleetjobs marker (${MARKER}): it is the first folder here that holds a file, the shape of a mirror, but a stray file can give a parent folder that shape too.`,
              ]),
          "fleetjobs copies the checkout again on the next job that runs here.",
        ],
        command: removeTree(path),
        lastUsed,
      };
    });
  },
});
