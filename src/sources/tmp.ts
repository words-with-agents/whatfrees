// Folders and files that sit untouched in the system temp folders. Tools and people leave PR
// checkouts, extracted archives and test fixtures there, and nothing cleans them up between reboots
// on a server.
import type { Stats } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { defineSource, type Found, type SourceContext } from "../source.ts";
import { lstat } from "./agent-roots.ts";
import { removeTree } from "./places.ts";
import { busyDirs } from "./process.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const IDLE_DAYS = 3;

/** What other programs keep in the temp folder while they run; their state goes with them. */
const LIVE_NAMES =
  /^(tmux-|ssh-|systemd-private-|claude-|whatfrees|snap-private-tmp$|\.X11-unix$|\.ICE-unix$|\.font-unix$|\.XIM-unix$|\.Test-unix$)/;

/** `TMPDIR` when it names a folder, as programs read it; else where Linux puts temp files. */
async function tempFolders(ctx: SourceContext): Promise<string[]> {
  const named = ctx.env.TMPDIR?.startsWith("/") ? ctx.env.TMPDIR : undefined;
  const folders =
    named !== undefined ? [named] : ctx.platform === "linux" ? ["/tmp", "/var/tmp"] : [];
  const physical = await Promise.all(folders.map((path) => realpath(path).catch(() => undefined)));
  return [...new Set(physical.filter((path) => path !== undefined))];
}

/** The newest change among a folder and its direct children; a folder it can't finish reading has none. */
async function newestChange(
  path: string,
  own: Stats,
  stop: () => boolean,
): Promise<number | undefined> {
  let newest = own.mtimeMs;
  if (!own.isDirectory()) return newest;
  let names: string[];
  try {
    names = await readdir(path);
  } catch {
    return undefined;
  }
  for (const name of names) {
    if (stop()) return undefined;
    const child = lstat(join(path, name));
    if (child !== undefined) newest = Math.max(newest, child.mtimeMs);
  }
  return newest;
}

export const tmp = defineSource({
  id: "tmp",
  description: `Folders and files in the temp folders that are yours and have sat untouched for ${IDLE_DAYS} days.`,
  platforms: ["linux", "darwin"],
  detect: () => true,
  async entries(ctx): Promise<Found[]> {
    const stop = () => ctx.signal.aborted;
    const [folders, busy] = await Promise.all([
      tempFolders(ctx),
      busyDirs(ctx.platform, ctx.signal),
    ]);
    const uid = process.getuid?.();
    const now = Date.now();
    const found = await Promise.all(
      folders.map(async (folder) => {
        let names: string[];
        try {
          names = await readdir(folder);
        } catch {
          // A temp folder we can't list holds nothing we can report.
          return [];
        }
        return Promise.all(
          names
            .filter((name) => !LIVE_NAMES.test(name))
            .map(async (name): Promise<Found | undefined> => {
              const path = join(folder, name);
              const own = lstat(path);
              // Sockets and links belong to a program or point elsewhere; deleting them frees nothing.
              if (own === undefined || own.uid !== uid || !(own.isDirectory() || own.isFile()))
                return undefined;
              if (own.isDirectory() && busy.has(path)) return undefined;
              const newest = await newestChange(path, own, stop);
              if (newest === undefined || now - newest < IDLE_DAYS * DAY_MS) return undefined;
              const days = Math.floor((now - newest) / DAY_MS);
              return {
                what: own.isDirectory() ? "Old temp folder" : "Old temp file",
                path,
                verdict: "ask",
                evidence: [
                  `Untouched for ${days} days; no process works in it.`,
                  "Some tools keep state in the temp folder, so look at it before you delete it.",
                ],
                command: removeTree(path),
                stamp: `${own.ino}:${own.mtimeMs}:${newest}`,
                lastUsed: new Date(newest),
              };
            }),
        );
      }),
    );
    return found.flat().filter((entry) => entry !== undefined);
  },
});
