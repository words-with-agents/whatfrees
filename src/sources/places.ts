// What the cache sources share: where a tool keeps its cache (an env override first, then the
// platform default), and turning the directories that exist into entries without running the tool.
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { defineSource, type Found, type Source, type SourceContext } from "../source.ts";
import { isAllowed, type Argv } from "../command.ts";
import type { Bytes, Verdict } from "../schema.ts";

/** A parsed JSON object, before its fields are checked. */
export type Row = Record<string, unknown>;

export const isRow = (value: unknown): value is Row => value !== null && typeof value === "object";
export const row = (value: unknown): Row => (isRow(value) ? value : {});

/** A directory a tool keeps, and what to say and print about it. */
export interface Place {
  path: string;
  what: string;
  verdict: Verdict;
  command: Argv;
  evidence?: string[];
  /** Unique within the source; defaults to the path. */
  key?: string;
  /** Set when the command frees less (`upper-bound`) or more than the folder holds. */
  precision?: Found["precision"];
  /** What the command frees, when it isn't the whole folder; leave out to have whatfrees measure it. */
  bytes?: Bytes;
}

/** `rm -rf -- <path>`, for a tool with no clean command of its own. */
export function removeTree(path: string): Argv {
  return ["rm", "-rf", "--", path];
}

export function cacheTree(path: string, what: string, verdict: Verdict, evidence: string): Place {
  return { path, what, verdict, command: removeTree(path), evidence: [evidence] };
}

/**
 * `rm -rf -- <path>` for a tool's cache directory: `safe` on the tool's own default, `ask` when
 * `variable` or a config setting points there, since that directory may hold other files.
 */
export function removeCache(
  ctx: SourceContext,
  path: string,
  variable: string,
  evidence: string,
  configuredBy?: string,
): Pick<Place, "verdict" | "command" | "evidence"> {
  const namedBy = envPaths(ctx, variable).includes(path) ? variable : configuredBy;
  return {
    verdict: namedBy === undefined ? "safe" : "ask",
    command: removeTree(path),
    evidence: [
      evidence,
      ...(namedBy === undefined
        ? []
        : [`${namedBy} names this directory; rm -rf removes everything in it.`]),
    ],
  };
}

/** The absolute paths the env variables `names` hold; a relative one means nothing to whatfrees. */
export function envPaths(ctx: SourceContext, ...names: string[]): string[] {
  return names.flatMap((name) => {
    const value = ctx.env[name];
    return value && isAbsolute(value) ? [resolve(value)] : [];
  });
}

/** Where the tool puts its cache by default: `$XDG_CACHE_HOME/<linux>` on Linux, `~/Library/Caches/<darwin>` on macOS. */
export function userCache(ctx: SourceContext, linux: string, darwin: string): string {
  if (ctx.platform === "darwin") return join(ctx.home, "Library", "Caches", darwin);
  const [xdg] = envPaths(ctx, "XDG_CACHE_HOME");
  return join(xdg ?? join(ctx.home, ".cache"), linux);
}

/** Whether `bin` is in a directory on `$PATH`. Reads directories; runs nothing. */
export function onPath(ctx: SourceContext, bin: string): boolean {
  return (ctx.env.PATH ?? "")
    .split(delimiter)
    .some((dir) => isAbsolute(dir) && existsSync(join(dir, bin)));
}

/** The directories under `dir` whose names `pick` accepts; none when `dir` isn't there. */
export function childDirs(dir: string, pick: (name: string) => boolean = () => true): string[] {
  let names: string[];
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && pick(entry.name))
      .map((entry) => entry.name);
  } catch {
    // No such directory: the tool was never used here.
    return [];
  }
  return names.sort();
}

/** The places that exist as directories, once each. Their mtime is when the tool last wrote there. */
function found(places: readonly Place[]): Found[] {
  const seen = new Set<string>();
  const out: Found[] = [];
  const uid = process.geteuid?.();
  for (const place of places) {
    if (seen.has(place.path) || !isAllowed(place.command)) continue;
    seen.add(place.path);
    let mtime: Date;
    let issue: string | undefined;
    try {
      const stat = lstatSync(place.path);
      if (!stat.isDirectory()) continue;
      mtime = stat.mtime;
      if (place.verdict === "safe") {
        if (uid !== undefined && stat.uid !== uid) issue = "Another user owns this cache folder.";
        else if ((stat.mode & 0o700) !== 0o700)
          issue = "The owner lacks read, write or search permission on this cache folder.";
      }
    } catch {
      // Absent or unreadable: nothing to report.
      continue;
    }
    out.push({
      ...(place.key === undefined ? {} : { key: place.key }),
      ...(place.precision === undefined ? {} : { precision: place.precision }),
      ...(place.bytes === undefined ? {} : { bytes: place.bytes }),
      what: place.what,
      path: place.path,
      verdict: issue ? "ask" : place.verdict,
      evidence: issue ? [...(place.evidence ?? []), issue] : (place.evidence ?? []),
      command: place.command,
      lastUsed: mtime,
    });
  }
  return out;
}

/** A source whose entries are the directories `places` names that exist; whatfrees measures them. */
export function placeSource(spec: {
  id: string;
  description: string;
  platforms?: Source["platforms"];
  places: (ctx: SourceContext) => Place[];
}): Source {
  return defineSource({
    id: spec.id,
    description: spec.description,
    platforms: spec.platforms ?? ["linux", "darwin"],
    detect: (ctx) => spec.places(ctx).some((place) => existsSync(place.path)),
    entries: (ctx) => found(spec.places(ctx)),
  });
}
