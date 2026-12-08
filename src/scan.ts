import { lstatSync } from "node:fs";
import { stat, statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { cacheDir, openCache } from "./cache.ts";
import { quote } from "./command.ts";
import { by } from "./deadline.ts";
import { CHECK_SCHEMA, REPORT_SCHEMA } from "./schema.ts";
import type { CheckResult, Disk, Next, Report } from "./schema.ts";
import { runSourcesWithOutcome } from "./source-runner.ts";
import { sources as registry, type Platform, type Source } from "./sources.ts";
import { ollama } from "./sources/models.ts";
import { checkPath } from "./sources/worktrees.ts";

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
  /** Sources to choose from instead of the built-in ones. */
  sources?: readonly Source[];
}

function platformOf(): Platform {
  if (process.platform === "linux" || process.platform === "darwin") return process.platform;
  throw new Error(`whatfrees runs on Linux and macOS, not ${process.platform}.`);
}

/** One `Disk` per file system among `paths`. */
async function disks(paths: readonly string[], deadline: number) {
  const results = await Promise.all(
    paths.map((path) =>
      by(
        (async () => {
          try {
            const { dev } = await stat(path);
            const fs = await statfs(path);
            return { dev, disk: { path, free: fs.bavail * fs.bsize, total: fs.blocks * fs.bsize } };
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
  const seen = new Set<number>();
  const out: Disk[] = [];
  for (const result of results) {
    if (!result) continue;
    const { dev, disk } = result;
    if (seen.has(dev)) continue;
    seen.add(dev);
    out.push(disk);
  }
  return { disks: out, timedOut: results.includes(null) };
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
  const start = options.startedAt ?? performance.now();
  const platform = platformOf();
  const home = homedir();
  const env = process.env;
  const roots = (options.roots ?? []).map((root) => resolve(root));
  const picked = pick(options.sources ?? registry, options.only);
  // `--exact` reads nothing from the cache but keeps the whole sizes it measures there.
  const cache =
    options.cache === false
      ? undefined
      : await by(
          openCache(cacheDir(env, platform, home)),
          options.exact ? Infinity : start + CACHE_READ_MS,
          null,
        );
  // A missing file answers at once, so a read too slow to wait for is a records file: a warm run,
  // held to the warm budget. Asking the stalled disk again could hold the report.
  const warm = cache === null || cache?.hasRecords() === true;
  const budget = options.budget ?? (warm && !options.exact ? WARM_BUDGET : DEFAULT_BUDGET);
  const budgetMs = options.exact ? Infinity : budget * 1000;

  const [disk, run] = await Promise.all([
    disks(["/", home, ...roots], start + budgetMs + DISK_GRACE_MS),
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
  const first = shown.find((entry) => entry.path !== undefined);
  if (first?.path !== undefined)
    next.push({
      command: `whatfrees check ${quote(first.path)}`,
      reason: "re-checks a path right before you delete it",
    });

  return {
    schema: REPORT_SCHEMA,
    disk: disk.disks,
    totals,
    skipped: run.skipped,
    partial: run.partial || disk.timedOut || cache === null,
    budget: {
      ms: Number.isFinite(budgetMs) ? budgetMs : null,
      spent: Math.round(performance.now() - start),
    },
    next,
    entries: shown,
  };
}

/** Whether `path` is safe to delete now: it re-runs the liveness and unsaved checks, so run it right before deleting. */
export async function check(path: string): Promise<CheckResult> {
  const absolute = resolve(path);
  const exists = lstatSync(absolute, { throwIfNoEntry: false }) !== undefined;
  const { verdict, evidence } = await checkPath(absolute, {
    platform: platformOf(),
    home: homedir(),
    env: process.env,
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
