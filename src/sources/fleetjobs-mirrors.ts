// The copies of checkouts that fleetjobs leaves on a host it ran jobs on: a checkout at <root> is
// mirrored at ~/overflow/mirror<root>, and fleetjobs touches `.fleetjobs-mirror-used` in the copy
// each time a job runs there.
import { lstatSync, readdirSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { defineSource, type Found } from "../source.ts";
import { removeTree } from "./places.ts";
import { busyDirs } from "./process.ts";

const MARKER = ".fleetjobs-mirror-used";
const IDLE_MS = 3 * 24 * 60 * 60 * 1000;

const readDir = (dir: string): Dirent[] => readdirSync(dir, { withFileTypes: true });

/** The first folder on each path down from `dir` that holds a file: the mirror of one checkout. */
function mirrorsUnder(dir: string): string[] {
  const children = readDir(dir);
  if (children.some((child) => !child.isDirectory())) return [dir];
  return children.flatMap((child) => mirrorsUnder(join(dir, child.name)));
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
    return mirrorsUnder(root).map((path): Found => {
      const used = lstatSync(join(path, MARKER), { throwIfNoEntry: false });
      const lastUsed = (used ?? lstatSync(path)).mtime;
      const idle = busy.has(path)
        ? "A running process works inside it."
        : now - lastUsed.getTime() < IDLE_MS
          ? "A job used it in the last 3 days."
          : undefined;
      return {
        what: `fleetjobs mirror of ${path.slice(root.length)}`,
        path,
        verdict: idle === undefined ? "safe" : "live",
        evidence: [
          idle ?? "No process works inside it, and no job used it for 3 days.",
          "fleetjobs copies the checkout again on the next job that runs here.",
        ],
        command: removeTree(path),
        lastUsed,
      };
    });
  },
});
