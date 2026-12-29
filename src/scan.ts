import { lstatSync } from "node:fs";
import { realpath, stat, statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { cacheDir, openCache, type Cache } from "./cache.ts";
import { quote } from "./command.ts";
import { by } from "./deadline.ts";
import { mounts, type MountView } from "./mounts.ts";
import { CHECK_SCHEMA, REPORT_SCHEMA } from "./schema.ts";
import type { CheckResult, Disk, Next, Report, Unexplained } from "./schema.ts";
import { runSourcesWithOutcome } from "./source-runner.ts";
import { sources as registry, type Platform, type Source } from "./sources.ts";
import { ollama } from "./sources/models.ts";
import { checkPath } from "./sources/worktrees.ts";
import { freshMap, largest, mapExclusions, ownedByDisk, usedBytes } from "./unexplained.ts";

/** Seconds a scan takes when the caller sets no budget. */
export const DEFAULT_BUDGET = 5;
/**
 * Seconds a scan takes when the caller sets no budget and earlier runs left records: what it
 * doesn't check again in that time it shows as last known, dated.
 */
export const WARM_BUDGET = 2;

/**
 * How long the scan waits for the records. Without them a warm run can't list what discovery has
 * no time to reach, so the wait is longer than `--budget 0`'s target, and counts toward the budget.
 */
const CACHE_READ_MS = 500;
const DISK_GRACE_MS = 150;
/** Unexplained bytes on a disk past which the report suggests `whatfrees map`. */
const MAP_HINT_BYTES = 10 * 1024 ** 3;

export interface ScanOptions {
  /** Source ids to run; all of them when left out. */
  only?: readonly string[];
  /** Extra directories to look in, such as an agent's worktree root. */
  roots?: readonly string[];
  /**
   * Seconds for the whole scan: by default 5, or 2 when earlier runs left records. With 0, owners
   * still answer and nothing is walked.
   */
  budget?: number;
  /** The `performance.now()` time the budget counts from; when `scan` is called by default. */
  startedAt?: number;
  /** Walk every tree to the end, however long it takes, and keep the sizes for later runs. */
  exact?: boolean;
  /** Read and write the cache: sizes, slow answers and records; true by default. */
  cache?: boolean;
  /** Leave out entries that free fewer bytes than this. The totals still count them. */
  min?: number;
  /** Keep entries below `min` and those known to be in use now. */
  all?: boolean;
  /** Don't ask a checkout's remotes whether its unpushed HEAD is a pull request's head. */
  offline?: boolean;
  /** Sources to choose from instead of the built-in ones. */
  sources?: readonly Source[];
}

export function platformOf(): Platform {
  if (process.platform === "linux" || process.platform === "darwin") return process.platform;
  throw new Error(`whatfrees runs on Linux and macOS, not ${process.platform}.`);
}

/** One `Disk` per file system among `paths`. */
async function disks(
  paths: readonly string[],
  layout: ReturnType<typeof mounts>,
  deadline: number,
) {
  const results = await Promise.all(
    paths.map((path) =>
      by(
        (async () => {
          try {
            const real = await realpath(path);
            const [{ dev }, fs, snapshot] = await Promise.all([stat(real), statfs(real), layout]);
            const view = await snapshot.view(real, dev);
            return {
              view,
              used: usedBytes(fs),
              disk: { path: view.path, free: fs.bavail * fs.bsize, total: fs.blocks * fs.bsize },
            };
          } catch {
            // An unavailable root has no file system to report.
            return undefined;
          }
        })(),
        deadline,
        null,
      ),
    ),
  );
  const out = new Map<string, { view: MountView; used: number; disk: Disk }>();
  for (const result of results) {
    if (!result) continue;
    const prior = out.get(result.view.volume);
    if (!prior || (!prior.view.whole && result.view.whole)) out.set(result.view.volume, result);
  }
  return { disks: [...out.values()], timedOut: results.includes(null) };
}

/** Picks the sources `only` names; throws on an id no source has. */
function pick(list: readonly Source[], only: readonly string[] | undefined): Source[] {
  if (only === undefined) return [...list];
  const unknown = only.filter((id) => !list.some((source) => source.id === id));
  if (unknown.length > 0) throw new Error(`No source named ${unknown.join(", ")}.`);
  return list.filter((source) => only.includes(source.id));
}

/** Reports what deleting each thing would free, whether it's safe, and the command for it. Reads only. */
export async function scan(options: ScanOptions = {}): Promise<Report> {
  return (await scanWith(options)).report;
}

/** `scan`, with the cache `opened` by the caller, which keeps adding to it: `whatfrees map` does. */
export async function scanWith(
  options: ScanOptions,
  opened?: Cache,
  mapLayout?: Awaited<ReturnType<typeof mounts>>,
): Promise<{
  report: Report;
  owned: Awaited<ReturnType<typeof ownedByDisk>>["owned"];
  scope?: string;
}> {
  const start = options.startedAt ?? performance.now();
  const platform = platformOf();
  const home = homedir();
  const env = process.env;
  const roots = (options.roots ?? []).map((root) => resolve(root));
  const picked = pick(options.sources ?? registry, options.only);
  const scope =
    options.sources === undefined
      ? JSON.stringify([picked.map((source) => source.id), roots])
      : undefined;
  const layout = mapLayout === undefined ? mounts(platform) : Promise.resolve(mapLayout);
  // `--exact` reads nothing from the cache but keeps the whole sizes it measures there.
  const cache =
    opened ??
    (options.cache === false
      ? undefined
      : await by(
          openCache(cacheDir(env, platform, home)),
          options.exact ? Infinity : start + CACHE_READ_MS,
          null,
        ));
  // A missing file answers at once, so a read too slow to wait for is a records file: a warm run,
  // held to the warm budget. Asking the stalled disk again could hold the report.
  const warm = cache === null || cache?.hasRecords() === true;
  const budget = options.budget ?? (warm && !options.exact ? WARM_BUDGET : DEFAULT_BUDGET);
  const budgetMs = options.exact ? Infinity : budget * 1000;

  const [disk, run] = await Promise.all([
    disks(["/", home, ...roots], layout, start + budgetMs + DISK_GRACE_MS),
    runSourcesWithOutcome(
      picked,
      {
        budgetMs,
        platform,
        home,
        env,
        roots,
        ...(cache ? { cache } : {}),
        ...(options.exact ? { refresh: true } : {}),
        ...(options.offline ? { offline: true } : {}),
        start,
      },
      ollama,
    ),
  ]);

  const totals = { safe: 0, orphan: 0, ask: 0, unsaved: 0 };
  for (const entry of run.entries) {
    // Ollama rows print `ls -l` to inspect a manifest; nothing the report prints frees their bytes.
    // A dated `safe` is not a current cleanup total.
    if (run.inspection.has(entry) || (entry.verdict === "safe" && entry.checkedAt !== undefined))
      continue;
    if (entry.verdict === "safe") totals.safe += entry.bytes.frees;
    else if (entry.verdict === "orphan") totals.orphan += entry.bytes.frees;
    else if (entry.verdict === "ask") totals.ask += entry.bytes.frees;
    else if (entry.verdict === "unsaved") totals.unsaved += entry.bytes.frees;
  }

  const min = options.min ?? 0;
  const shown = options.all
    ? run.entries
    : run.entries.filter(
        (entry) =>
          (entry.verdict !== "live" || entry.checkedAt !== undefined) && entry.bytes.frees >= min,
      );

  const placementDeadline =
    options.exact || mapLayout !== undefined ? Infinity : performance.now() + DISK_GRACE_MS;
  const snapshot = await by(layout, placementDeadline, undefined);
  const { owned, aliases } = await ownedByDisk(
    run.entries.filter((entry) => !run.inspection.has(entry)),
    placementDeadline,
    (path, dev) => snapshot?.place(path, dev) ?? { path, volume: `dev:${dev}` },
    shown,
  );
  const now = Date.now();
  const unexplained = disk.disks.map(({ view, used, disk: { path } }): Unexplained => {
    const places = owned.get(view.volume) ?? [];
    const explained = places.reduce((sum, place) => sum + place.bytes, 0);
    const map =
      options.exact || scope === undefined || !view.whole || snapshot === undefined
        ? undefined
        : freshMap(
            cache ?? undefined,
            view,
            scope,
            mapExclusions(view, path, places, snapshot.boundaries(path)),
            now,
          );
    return {
      path,
      used,
      explained,
      bytes: Math.max(0, used - explained),
      ...(view.whole ? {} : { partial: true as const }),
      ...(map === undefined ? {} : { largest: largest(map), mappedAt: map.mappedAt }),
    };
  });

  const next: Next[] = [];
  if (run.timedOut || disk.timedOut || cache === null) {
    const longer = Math.max(10, budget * 2);
    next.push({
      command: `whatfrees --budget ${longer}`,
      reason: "the budget ran out, so some entries or sizes may be incomplete or missing",
    });
  }
  const hidden = run.entries.length - shown.length;
  if (hidden > 0)
    next.push({
      command: "whatfrees --all",
      reason: `${hidden} ${hidden === 1 ? "entry" : "entries"} hidden: in use or under the minimum`,
    });
  const mapFlags = [
    ...(options.only === undefined ? [] : ["--only", quote(options.only.join(","))]),
    ...roots.flatMap((root) => ["--root", quote(root)]),
  ];
  for (const [index, space] of unexplained.entries())
    if (
      scope !== undefined &&
      disk.disks[index]?.view.whole &&
      space.bytes > MAP_HINT_BYTES &&
      space.mappedAt === undefined
    )
      next.push({
        command: ["whatfrees map", quote(space.path), ...mapFlags].join(" "),
        reason: `no entry explains ${Math.round(space.bytes / 1024 ** 3)} GB used on ${space.path}; map lists the largest folders no source owns`,
      });
  const first = shown.find((entry) => entry.path !== undefined);
  if (first?.path !== undefined)
    next.push({
      command: `whatfrees check ${quote(first.path)}`,
      reason: "re-checks a path right before you delete it",
    });

  const report: Report = {
    schema: REPORT_SCHEMA,
    disk: disk.disks.map((d) => d.disk),
    unexplained,
    totals,
    skipped: run.skipped,
    partial: run.partial || disk.timedOut || cache === null,
    budget: {
      ms: Number.isFinite(budgetMs) ? budgetMs : null,
      spent: Math.round(performance.now() - start),
    },
    next,
    ...(aliases.size ? { aliases: Object.fromEntries(aliases) } : {}),
    entries: shown,
  };
  return { report, owned, scope };
}

/** Whether `path` is safe to delete now: it re-runs the liveness and unsaved checks, so run it right before deleting. */
export async function check(path: string, { offline = false } = {}): Promise<CheckResult> {
  const absolute = resolve(path);
  const exists = lstatSync(absolute, { throwIfNoEntry: false }) !== undefined;
  const { verdict, evidence } = await checkPath(absolute, {
    platform: platformOf(),
    home: homedir(),
    env: process.env,
    offline,
  });
  return {
    schema: CHECK_SCHEMA,
    path: absolute,
    exists,
    verdict,
    deletable: exists && (verdict === "safe" || verdict === "orphan"),
    evidence,
  };
}
