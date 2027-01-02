// Folders and files that sit untouched in the system temp folders. Tools and people leave PR
// checkouts, extracted archives and test fixtures there, and nothing cleans them up between reboots
// on a server. What other users left can't be yours to delete; on Linux, a systemd-tmpfiles rule
// that ages /tmp clears it.
import { readdirSync, type Stats } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineSource, type Found, type SourceContext } from "../source.ts";
import { lstat, readText } from "./agent-roots.ts";
import { ownerBytes } from "./containers.ts";
import { envPaths, removeTree } from "./places.ts";
import { busyDirs } from "./process.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const IDLE_DAYS = 3;

/** What other programs keep in the temp folder while they run; their state goes with them. */
const LIVE_NAMES =
  /^(tmux-|ssh-|systemd-private-|claude-|whatfrees|snap-private-tmp$|node-compile-cache$|\.X11-unix$|\.ICE-unix$|\.font-unix$|\.XIM-unix$|\.Test-unix$)/;

/** `TMPDIR` when it names a folder, as programs read it; else where Linux puts temp files. */
export async function tempFolders(ctx: SourceContext): Promise<string[]> {
  const named = ctx.env.TMPDIR?.startsWith("/") ? ctx.env.TMPDIR : undefined;
  const folders =
    named !== undefined ? [named] : ctx.platform === "linux" ? ["/tmp", "/var/tmp"] : [];
  const physical = await Promise.all(folders.map((path) => realpath(path).catch(() => undefined)));
  return [...new Set(physical.filter((path) => path !== undefined))];
}

export async function customCompileCache(ctx: SourceContext) {
  const [path] = envPaths(ctx, "NODE_COMPILE_CACHE");
  if (path === undefined) return undefined;
  const stat = lstat(path);
  if (!stat?.isDirectory()) return undefined;
  try {
    return { path, stat, physical: await realpath(path) };
  } catch {
    // Vanished or unreadable between lstat and realpath.
    return undefined;
  }
}

/** The newest change among a folder and its direct children; stops early once newer than `cutoff`. */
async function newestChange(
  path: string,
  own: Stats,
  cutoff: number,
  stop: () => boolean,
): Promise<number | undefined> {
  let newest = own.mtimeMs;
  if (!own.isDirectory() || newest > cutoff) return newest;
  let names: string[];
  try {
    names = await readdir(path);
  } catch {
    return undefined;
  }
  for (const name of names) {
    if (stop()) return undefined;
    const child = lstat(join(path, name));
    if (child !== undefined && child.mtimeMs > newest) {
      newest = child.mtimeMs;
      if (newest > cutoff) return newest;
    }
  }
  return newest;
}

/** Where systemd-tmpfiles reads its rules; a file overrides one of the same name in a later folder. */
const TMPFILES_DIRS = [
  "/etc/tmpfiles.d",
  "/run/tmpfiles.d",
  "/usr/local/lib/tmpfiles.d",
  "/usr/lib/tmpfiles.d",
];

/** The rule whatfrees ships: `q /tmp 1777 root root 3d`. */
const RULE = fileURLToPath(new URL("../../tmpfiles/whatfrees-tmp.conf", import.meta.url));

/**
 * Where the rule goes. Of the lines that make /tmp, the one in the file whose name sorts first
 * wins, and most systems ship `tmp.conf` with one, so the name starts with `00-`.
 */
const INSTALLED = "/etc/tmpfiles.d/00-whatfrees-tmp.conf";

const AGE_UNITS = new Map<string, number>([
  ["us", 0.001],
  ["ms", 1],
  ["", 1000],
  ["s", 1000],
  ["sec", 1000],
  ["m", 60_000],
  ["min", 60_000],
  ["h", 3_600_000],
  ["hr", 3_600_000],
  ["d", DAY_MS],
  ["w", 7 * DAY_MS],
  ["M", 30.44 * DAY_MS],
  ["y", 365.25 * DAY_MS],
]);

/** The age field of a tmpfiles line in milliseconds; undefined when it ages nothing directly inside. */
function parseAge(field: string | undefined): number | undefined {
  // An `aAbBcCmM:` prefix picks which times count; `~` spares the folder's direct entries.
  const age = field?.replace(/^[aAbBcCmM]+:/, "");
  if (age === undefined || !/^(\d+(\.\d+)?[a-zA-Z]*)+$/.test(age)) return undefined;
  let ms = 0;
  for (const [, count, unit = ""] of age.matchAll(/(\d+(?:\.\d+)?)([a-zA-Z]*)/g)) {
    const scale = AGE_UNITS.get(unit);
    if (scale === undefined) return undefined;
    ms += Number(count) * scale;
  }
  return ms;
}

function tmpRules(dirs: readonly string[]) {
  const files = new Map<string, string>();
  for (const dir of dirs) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      return undefined;
    }
    for (const name of names)
      if (name.endsWith(".conf") && !files.has(name)) files.set(name, join(dir, name));
  }
  const rules = [];
  for (const name of [...files.keys()].sort()) {
    const body = readText(files.get(name)!);
    if (body === undefined || name === "00-whatfrees-tmp.conf") return undefined;
    for (const line of body.split("\n")) {
      const [type = "", path, , , , age] = line.trim().split(/\s+/);
      if (!type || type.startsWith("#") || type.includes("!")) continue;
      if (!path) return undefined;
      // systemd-tmpfiles takes a quoted path as the same path.
      rules.push({ name, type, path: path.replace(/^(["'])(.*)\1$/, "$2"), age });
    }
  }
  return rules;
}

/** A literal prefix is enough to rule out an exclusion; uncertain syntax stays excluded. */
function couldExclude(pattern: string, path: string): boolean {
  const prefix = pattern
    .replace(/^['"]/, "")
    .split(/[%*?[\\'"]/)[0]!
    .replace(/\/{2,}/g, "/");
  if (prefix !== pattern) return path.startsWith(prefix) || prefix.startsWith(`${path}/`);
  return path === prefix || path.startsWith(`${prefix.replace(/\/$/, "")}/`);
}

/**
 * Estimate an immediate /tmp cleanup using only eligible top-level regular files. A nested tree
 * can contain exclusions, newer files or mount points, so its size is not evidence of savings.
 * @internal Exported for the tests, which can't own files as another user or write the rules.
 */
export async function ageRule(options: {
  dirs: readonly string[];
  folder: string;
  uid: number | undefined;
  stop: () => boolean;
  now?: number;
  otherFiles?: readonly { name: string; stat: Stats }[];
}): Promise<Found | undefined> {
  const rules = tmpRules(options.dirs);
  if (!rules) return undefined;
  const makesTmp = rules.find(({ path, type }) => path === "/tmp" && /^[dDevqQ]/.test(type));
  const age = parseAge(makesTmp?.age);
  if (makesTmp && makesTmp.name < "00-whatfrees-tmp.conf") return undefined;
  if (age !== undefined && age <= IDLE_DAYS * DAY_MS) return undefined;
  const exclusions = rules.filter(({ type }) => /^[xX]/.test(type));
  const cutoff = (options.now ?? Date.now()) - IDLE_DAYS * DAY_MS;
  const device = lstat(options.folder)?.dev;
  let bytes = 0;
  let files = 0;
  const count = (name: string, stat: Stats | undefined) => {
    if (
      !stat?.isFile() ||
      stat.uid === options.uid ||
      stat.dev !== device ||
      stat.nlink !== 1 ||
      Math.max(stat.atimeMs, stat.mtimeMs, stat.ctimeMs, stat.birthtimeMs) >= cutoff
    )
      return;
    bytes += stat.blocks * 512;
    files++;
  };
  if (options.otherFiles !== undefined) {
    for (const { name, stat } of options.otherFiles) {
      if (options.stop()) return undefined;
      if (exclusions.some(({ path }) => couldExclude(path, `/tmp/${name}`))) continue;
      count(name, stat);
    }
  } else {
    let names: string[];
    try {
      names = await readdir(options.folder);
    } catch {
      // A temp folder we can't list holds nothing we can report.
      return undefined;
    }
    for (const name of names) {
      if (options.stop()) return undefined;
      if (
        LIVE_NAMES.test(name) ||
        exclusions.some(({ path }) => couldExclude(path, `/tmp/${name}`))
      )
        continue;
      count(name, lstat(join(options.folder, name)));
    }
  }
  if (bytes === 0) return undefined;
  return {
    key: "age-rule",
    what: `Other users' temp files in /tmp, with no rule to delete them after ${IDLE_DAYS} days`,
    bytes: ownerBytes(bytes, "estimate"),
    verdict: "ask",
    evidence: [
      age === undefined
        ? "No systemd-tmpfiles rule deletes what sits in /tmp."
        : `The systemd-tmpfiles rule for /tmp deletes entries after ${Math.round(age / DAY_MS)} days.`,
      `The estimate counts ${files} old regular files directly under /tmp, omitting potential exclusions and all directories. Locks or shared extents can reduce what it frees.`,
      `The rule (q /tmp 1777 root root ${IDLE_DAYS}d) cleans eligible entries now and on systemd-tmpfiles' daily timer.`,
      `A program that keeps state in /tmp longer than ${IDLE_DAYS} days loses it.`,
    ],
    command: [
      "sudo",
      "install",
      "-m",
      "644",
      "--",
      RULE,
      INSTALLED,
      "&&",
      "sudo",
      "systemd-tmpfiles",
      "--clean",
      "--prefix=/tmp",
    ],
    lastUsed: null,
  };
}

export const tmp = defineSource({
  id: "tmp",
  description: `Folders and files in the temp folders that are yours and have sat untouched for ${IDLE_DAYS} days, and on Linux, a rule that deletes what other users left in /tmp when none does.`,
  platforms: ["linux", "darwin"],
  detect: () => true,
  async entries(ctx): Promise<Found[]> {
    const stop = () => ctx.signal.aborted;
    const [folders, busy, cache] = await Promise.all([
      tempFolders(ctx),
      busyDirs(ctx.platform, ctx.signal),
      customCompileCache(ctx),
    ]);
    const uid = process.getuid?.();
    const now = Date.now();
    const cutoff = now - IDLE_DAYS * DAY_MS;
    let tmpOtherFiles: { name: string; stat: Stats }[] | undefined;
    const entryOf = (path: string, isDirectory: boolean, newest: number): Found => {
      const days = Math.floor((now - newest) / DAY_MS);
      return {
        what: isDirectory ? "Old temp folder" : "Old temp file",
        path,
        verdict: "ask",
        evidence: [
          `Untouched for ${days} days; no process works in it.`,
          "Some tools keep state in the temp folder, so look at it before you delete it.",
        ],
        command: removeTree(path),
        lastUsed: new Date(newest),
      };
    };
    const found = await Promise.all(
      folders.map(async (folder): Promise<Found[]> => {
        let names: string[];
        try {
          names = await readdir(folder);
        } catch {
          // A temp folder we can't list holds nothing we can report.
          return [];
        }
        const collectOther = ctx.platform === "linux" && folder === "/tmp";
        const otherFiles: { name: string; stat: Stats }[] = [];
        const entries: Found[] = [];
        const dirs: { path: string; own: Stats }[] = [];
        for (const name of names) {
          if (stop()) return entries;
          if (LIVE_NAMES.test(name)) continue;
          const path = join(folder, name);
          const own = lstat(path);
          if (own === undefined) continue;
          if (own.uid !== uid) {
            if (collectOther && own.isFile()) otherFiles.push({ name, stat: own });
            continue;
          }
          // Sockets and links belong to a program or point elsewhere; deleting them frees nothing.
          if (!(own.isDirectory() || own.isFile())) continue;
          if (own.mtimeMs > cutoff) continue;
          if (own.isDirectory()) {
            if (cache?.physical === path || cache?.physical.startsWith(`${path}/`)) continue;
            if (!busy.has(path)) dirs.push({ path, own });
          } else {
            entries.push(entryOf(path, false, own.mtimeMs));
          }
        }
        if (collectOther) tmpOtherFiles = otherFiles;
        const checkedDirs = await Promise.all(
          dirs.map(async ({ path, own }) => {
            const newest = await newestChange(path, own, cutoff, stop);
            return newest === undefined || newest > cutoff
              ? undefined
              : entryOf(path, true, newest);
          }),
        );
        for (const entry of checkedDirs) if (entry !== undefined) entries.push(entry);
        return entries;
      }),
    );
    const rule =
      ctx.platform === "linux"
        ? await ageRule({
            dirs: TMPFILES_DIRS,
            folder: "/tmp",
            uid,
            stop,
            now,
            ...(tmpOtherFiles === undefined ? {} : { otherFiles: tmpOtherFiles }),
          })
        : undefined;
    return [...found.flat(), rule].filter((entry) => entry !== undefined);
  },
});
