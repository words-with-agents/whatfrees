// The copies of checkouts that fleetjobs leaves on a host it ran jobs on: a checkout at <root> is
// mirrored at ~/overflow/mirror<root>, and fleetjobs touches `.fleetjobs-mirror-used` in the copy
// each time a job runs there.
import { lstatSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { defineSource, type Found } from "../source.ts";
import { removeTree } from "./places.ts";
import { busyDirs } from "./process.ts";

const MARKER = ".fleetjobs-mirror-used";
const IDLE_MS = 3 * 24 * 60 * 60 * 1000;

async function* mirrorsUnder(root: string, signal: AbortSignal) {
  const pending = [root];
  while (pending.length > 0) {
    signal.throwIfAborted();
    const dir = pending.pop()!;
    try {
      const children = await readdir(dir, { withFileTypes: true });
      if (dir !== root && children.some((child) => child.name === MARKER && child.isFile())) {
        const used = await lstat(join(dir, MARKER));
        if (used.isFile()) {
          yield { path: dir, lastUsed: used.mtime };
          continue;
        }
      }
      for (const child of children) if (child.isDirectory()) pending.push(join(dir, child.name));
    } catch (error) {
      signal.throwIfAborted();
      // Other branches remain useful if this path disappears or can't be read.
      if (!(
        error instanceof Error &&
        "code" in error &&
        ["ENOENT", "EACCES", "EPERM"].includes(String(error.code))
      ))
        throw error;
    }
  }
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
    const out: Found[] = [];
    for await (const { path, lastUsed } of mirrorsUnder(root, ctx.signal)) {
      const activity = busy.has(path)
        ? "A running process works inside it."
        : now - lastUsed.getTime() < IDLE_MS
          ? "A job used it in the last 3 days."
          : undefined;
      out.push({
        what: `fleetjobs mirror of ${path.slice(root.length)}`,
        path,
        verdict: activity === undefined ? "safe" : "live",
        evidence: [
          activity ?? "No process works inside it, and no job used it for 3 days.",
          "fleetjobs copies the checkout again on the next job that runs here.",
        ],
        command: removeTree(path),
        lastUsed,
      });
    }
    return out;
  },
});
