import { lstatSync, type Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { shellCommand } from "./command.ts";
import type { Sized } from "./cache.ts";
import { completePrecision, createWalkPool, type WalkPool } from "./measure/index.ts";
import type { Bytes, Entry, Skipped } from "./schema.ts";
import { SkipSource } from "./source.ts";
import type { Found, RunOptions, RunResult, Source, SourceContext } from "./sources.ts";

/**
 * The least time owners get to answer, even with `--budget 0`: asking git or a package manager
 * is fast, and only walking is cut to zero. An owner that takes longer, such as a Docker daemon
 * with many images, is skipped: `--budget 0` has to return in 300 ms, process start included.
 */
const OWNER_FLOOR_MS = 150;

class BudgetSpent extends Error {}

/**
 * How long a size kept under a stamp whatfrees made itself stays good. That stamp sees a tree's
 * own entries and its children's, not deeper: a cache that fills `a/b/c` goes unseen until then.
 */
const SHALLOW_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Children of a directory whose mtimes go into its shallow stamp. */
const SHALLOW_CHILDREN = 256;

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new BudgetSpent());
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new BudgetSpent());
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

const unmeasured: Bytes = { frees: 0, apparent: 0, shared: 0, precision: "unmeasured" };

function toEntry(source: Source, found: Found, measurement: Bytes): Entry {
  const key = found.key ?? found.path;
  if (key === undefined) throw new Error(`Source ${source.id} found "${found.what}" with no key.`);
  const complete = measurement.precision === "exact" || measurement.precision === "upper-bound";
  const bytes =
    found.bytes === undefined && complete && found.precision !== undefined
      ? { ...measurement, precision: found.precision }
      : measurement;
  return {
    id: `${source.id}:${key}`,
    source: source.id,
    what: found.what,
    ...(found.path === undefined ? {} : { path: found.path }),
    bytes,
    ...(bytes.measuredAt === undefined ? {} : { cached: true as const }),
    verdict: found.verdict,
    evidence: [
      ...(found.evidence ?? []),
      ...(found.bytes === undefined &&
      measurement.precision === "upper-bound" &&
      completePrecision() === "upper-bound"
        ? ["APFS clones share blocks, so deleting it may free less than this."]
        : []),
    ],
    command: shellCommand(found.command),
    // The schema names it `then`; a string is never awaited as a thenable.
    // oxlint-disable-next-line unicorn/no-thenable
    ...(found.then === undefined ? {} : { then: shellCommand(found.then) }),
    lastUsed: found.lastUsed ? found.lastUsed.toISOString() : null,
  };
}

/**
 * A stamp for a directory its source gave none: its own mtime and its children's. Read
 * asynchronously, so a slow disk doesn't stall the event loop.
 */
async function shallowStamp(path: string): Promise<string | undefined> {
  try {
    const own = await lstat(path);
    if (!own.isDirectory()) return undefined;
    const names = (await readdir(path)).slice(0, SHALLOW_CHILDREN);
    const children = await Promise.all(
      names.map((name) =>
        lstat(join(path, name)).then(
          (st) => `${name}:${st.mtimeMs}:${st.size}`,
          // Gone since readdir; the stamp differs either way.
          () => `${name}:-`,
        ),
      ),
    );
    return `shallow:${own.ino}:${own.mtimeMs}:${names.length}:${children.join("/")}`;
  } catch {
    // Gone or unreadable: the walk reports that.
    return undefined;
  }
}

function statLeaf(path: string): Stats | undefined {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() ? undefined : stat;
  } catch {
    // Gone since the source listed it; the walk below reports that.
    return undefined;
  }
}

/** A leaf's current blocks and link count validate bytes; a directory's stat says nothing about its descendants. */
function matchesLeaf(bytes: Bytes, stat: Stats): boolean {
  const apparent = stat.blocks * 512;
  const shared = stat.nlink > 1 ? apparent : 0;
  return (
    (bytes.precision === "exact" || bytes.precision === "upper-bound") &&
    bytes.apparent === apparent &&
    bytes.shared === shared &&
    bytes.frees === apparent - shared
  );
}

function reused({ bytes, measuredAt }: Sized, precision = bytes.precision): Bytes {
  return {
    ...bytes,
    precision,
    measuredAt: new Date(measuredAt).toISOString(),
  };
}

interface ToWalk {
  found: Found;
  path: string;
  /** What the cache keeps a new size under; undefined for a directory with no stamp. */
  stamp: string | undefined;
  /** The last size measured, under an older stamp. */
  last: Sized | undefined;
}

/**
 * Fresh walks in order of value: what an earlier run found biggest first, then what was never
 * measured, oldest first, since that is the likeliest to go.
 */
function byValue(a: ToWalk, b: ToWalk): number {
  if (a.last && b.last) return b.last.bytes.frees - a.last.bytes.frees;
  if (a.last || b.last) return a.last ? -1 : 1;
  return (a.found.lastUsed?.getTime() ?? 0) - (b.found.lastUsed?.getTime() ?? 0);
}

/** Entries that can't go as they are: their size is context, measured only with time to spare. */
const canWait = (item: Found) => item.verdict === "live" || item.verdict === "unchecked";

/**
 * Sizes a source's entries: reused while their stamps hold, walked otherwise. `walked` is called
 * once the walks the report needs are done; walks of entries that can wait may still run after.
 */
async function sized(
  source: Source,
  found: readonly Found[],
  pool: WalkPool,
  options: RunOptions,
  walked: () => void,
): Promise<{ entries: Entry[]; timedOut: boolean }> {
  const entries: Entry[] = [];
  const cache = options.cache;
  const walk: ToWalk[] = [];
  const now = Date.now();
  const stamps = await Promise.all(
    found.map(async (item) =>
      cache === undefined || item.cache === false || item.bytes !== undefined || !item.path
        ? undefined
        : (item.stamp ?? shallowStamp(item.path)),
    ),
  );
  for (const [i, item] of found.entries()) {
    const stamp = stamps[i];
    if (item.bytes !== undefined) entries.push(toEntry(source, item, item.bytes));
    else if (item.path === undefined) entries.push(toEntry(source, item, unmeasured));
    else if (cache === undefined || item.cache === false)
      walk.push({ found: item, path: item.path, stamp: undefined, last: undefined });
    else if (stamp !== undefined && options.refresh)
      walk.push({ found: item, path: item.path, stamp, last: undefined });
    else if (stamp !== undefined) {
      const hit = cache.get(item.path, stamp);
      const fresh =
        hit !== undefined &&
        (item.stamp !== undefined || now - hit.measuredAt < SHALLOW_MAX_AGE_MS);
      const last = cache.last(item.path);
      if (fresh) entries.push(toEntry(source, item, reused(hit)));
      // An entry that can't go as it is keeps its last size until a run finds it deletable.
      else if (last && canWait(item)) entries.push(toEntry(source, item, reused(last)));
      else walk.push({ found: item, path: item.path, stamp, last });
    } else {
      const stat = statLeaf(item.path);
      const leaf = stat === undefined ? undefined : `leaf:${stat.mtimeMs}`;
      const hit = leaf === undefined || options.refresh ? undefined : cache.get(item.path, leaf);
      if (hit && stat && matchesLeaf(hit.bytes, stat))
        entries.push(toEntry(source, item, reused(hit, completePrecision())));
      else walk.push({ found: item, path: item.path, stamp: leaf, last: undefined });
    }
  }
  if (cache !== undefined) walk.sort(byValue);
  const needed = walk.filter((item) => !canWait(item.found));
  const spare = walk.filter((item) => canWait(item.found));
  const rest = pool.measure(
    spare.map((item) => item.path),
    { later: true },
  );
  const first = await pool.measure(needed.map((item) => item.path));
  walked();
  const second = await rest;
  const timedOut = first.timedOut || second.timedOut;
  const measured = [...first.measured, ...second.measured];
  for (const [i, { found: item, stamp, last }] of [...needed, ...spare].entries()) {
    const m = measured[i]!;
    // The path went away between the source listing it and the walk: nothing left to free.
    if (m.error === "ENOENT") continue;
    // A walk the deadline cut short says less than a whole earlier one; that one is kept, dated.
    if (
      m.precision !== "exact" &&
      m.precision !== "upper-bound" &&
      last !== undefined &&
      last.bytes.frees >= m.frees
    ) {
      const evidence = [
        ...(item.evidence ?? []),
        "It may have changed since that size was measured; whatfrees could not finish measuring it again.",
      ];
      entries.push(toEntry(source, { ...item, evidence }, reused(last)));
      continue;
    }
    const bytes: Bytes = {
      frees: m.frees,
      apparent: m.apparent,
      shared: m.shared,
      precision: m.precision,
    };
    // A cut walk is kept too: until the stamp moves, its lower bound beats walking the tree again
    // for one more cut, and `--exact` replaces it with the whole size.
    if (m.precision !== "unmeasured" && stamp !== undefined) cache?.set(item.path!, stamp, bytes);
    const evidence =
      m.error === undefined
        ? item.evidence
        : [...(item.evidence ?? []), `whatfrees could not read it (${m.error}).`];
    entries.push(
      toEntry(source, { ...item, ...(evidence === undefined ? {} : { evidence }) }, bytes),
    );
  }
  return { entries, timedOut };
}

export async function runSourcesWithOutcome(
  list: readonly Source[],
  options: RunOptions,
  inspectionSource?: Source,
): Promise<RunResult & { timedOut: boolean; inspection: Set<Entry> }> {
  const start = performance.now();
  const deadline = start + options.budgetMs;
  const controller = new AbortController();
  const ownerMs = Math.max(options.budgetMs, OWNER_FLOOR_MS);
  const timer = Number.isFinite(ownerMs)
    ? setTimeout(() => controller.abort(), ownerMs)
    : undefined;
  const ctx: SourceContext = {
    platform: options.platform,
    home: options.home,
    env: options.env,
    roots: options.roots ?? [],
    signal: controller.signal,
    deadline: start + ownerMs,
    ...(options.cache === undefined || options.refresh ? {} : { facts: options.cache }),
  };
  // One set of walker threads for every source, so they share the machine instead of competing.
  const pool = createWalkPool({
    deadline,
    ...(options.workers === undefined ? {} : { workers: options.workers }),
  });

  const skipped: Skipped[] = [];
  const inspection = new Set<Entry>();
  const running = list.filter((source) => source.platforms.includes(options.platform));
  // Under a budget, walks of entries that can wait end once every source has the walks it needs,
  // so the run ends when its work is done; `--exact` walks them to the end.
  let waiting = running.length;
  const arrived = () => {
    if (--waiting === 0 && Number.isFinite(options.budgetMs)) pool.stop();
  };
  const results = await Promise.all(
    running.map(async (source) => {
      let walked = false;
      const walk = () => {
        if (walked) return;
        walked = true;
        arrived();
      };
      try {
        let sourceTimedOut = false;
        const sourceCtx: SourceContext = {
          ...ctx,
          reportTimeout: () => {
            sourceTimedOut = true;
          },
        };
        const found = await untilAborted(
          (async () => {
            if (!(await source.detect(sourceCtx))) return [];
            if (sourceCtx.signal.aborted) throw new BudgetSpent();
            return await source.entries(sourceCtx);
          })(),
          controller.signal,
        );
        const result = await sized(source, found, pool, options, walk);
        if (source === inspectionSource) for (const entry of result.entries) inspection.add(entry);
        return { entries: result.entries, timedOut: sourceTimedOut || result.timedOut };
      } catch (error) {
        skipped.push(
          error instanceof BudgetSpent
            ? { source: source.id, reason: "budget" }
            : error instanceof SkipSource
              ? { source: source.id, reason: error.reason, message: error.message }
              : {
                  source: source.id,
                  reason: "error",
                  message: error instanceof Error ? error.message : String(error),
                },
        );
        return { entries: [], timedOut: error instanceof BudgetSpent };
      } finally {
        walk();
      }
    }),
  );
  clearTimeout(timer);
  pool.close();

  const entries = results
    .flatMap((result) => result.entries)
    .sort((a, b) => b.bytes.frees - a.bytes.frees);
  const timedOut = results.some((result) => result.timedOut);
  const partial =
    timedOut ||
    entries.some((e) => e.bytes.precision === "lower-bound" || e.bytes.precision === "unmeasured");
  skipped.sort((a, b) => a.source.localeCompare(b.source));
  return { entries, skipped, partial, timedOut, inspection };
}
