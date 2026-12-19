import { lstatSync, type Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { shellCommand } from "./command.ts";
import type { Sized } from "./cache.ts";
import { by } from "./deadline.ts";
import {
  completePrecision,
  createWalkHost,
  type Measured,
  type WalkPool,
} from "./measure/index.ts";
import type { Bytes, Entry, Skipped } from "./schema.ts";
import { ago, SkipSource, type Facts, type Recorded } from "./source.ts";
import { limiter } from "./sources/process.ts";
import type { Found, RunOptions, RunResult, Source, SourceContext } from "./sources.ts";

/**
 * The least time owners get to answer, even with `--budget 0`: asking git or a package manager
 * is fast, and only walking is cut to zero. An owner that takes longer, such as a Docker daemon
 * with many images, is skipped: `--budget 0` has to return in 300 ms, process start included.
 */
const OWNER_FLOOR_MS = 150;
/** How long past the deadline the report waits for the cache to be written. */
const SAVE_MS = 500;

/**
 * How long after the owners' deadline a source may still be sizing what it found. Past it, the
 * source reports what it found with the sizes it had, or its last records, so a run ends within
 * its budget and a second.
 */
const HARD_GRACE_MS = 400;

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

/**
 * An earlier run's entry shown as it stands now: dated in its evidence and `checkedAt`. One that
 * was `safe` becomes `ask`, since what made it safe may have changed since.
 */
function dated(entry: Entry, checkedAt: Date, now: number): Entry {
  const evidence = [
    ...entry.evidence,
    `Checked ${ago(checkedAt.getTime(), now)}; the budget ran out before whatfrees checked again.`,
  ];
  if (entry.verdict === "safe")
    evidence.push("It was safe then; whatfrees check tells whether it still is.");
  return {
    ...entry,
    verdict: entry.verdict === "safe" ? "ask" : entry.verdict,
    evidence,
    checkedAt: checkedAt.toISOString(),
  };
}

/** A recorded entry's size as it was measured, dated. */
function recordedBytes(bytes: Bytes, checkedAt: Date): Bytes {
  if (bytes.precision === "unmeasured") return bytes;
  return {
    ...bytes,
    measuredAt: bytes.measuredAt ?? checkedAt.toISOString(),
  };
}

/** What a source reported last time, for a run in which it didn't answer in time. */
function fromRecords(records: readonly Recorded[], now: number): Entry[] {
  return records.map(({ entry, checkedAt }) =>
    dated(
      {
        ...entry,
        bytes: recordedBytes(entry.bytes, checkedAt),
        ...(entry.bytes.precision === "unmeasured" ? {} : { cached: true as const }),
      },
      checkedAt,
      now,
    ),
  );
}

function runFacts(facts: Facts, refresh = false): Facts {
  return {
    fact: (key, stamp) => (refresh ? undefined : facts.fact(key, stamp)),
    lastFact: (key) => (refresh ? undefined : facts.lastFact(key)),
    setFact: (key, stamp, value) => facts.setFact(key, stamp, value),
    updateFact: (key, stamp, update) => facts.setFact(key, stamp, update(facts.lastFact(key))),
  };
}

/** Entries whose `checkedAt` dates a check that still holds, so they aren't dated as old records. */
const standing = new WeakSet<Entry>();

function toEntry(source: Source, found: Found, measurement: Bytes): Entry {
  const key = found.key ?? found.path;
  if (key === undefined) throw new Error(`Source ${source.id} found "${found.what}" with no key.`);
  const complete = measurement.precision === "exact" || measurement.precision === "upper-bound";
  const bytes =
    found.bytes === undefined && complete && found.precision !== undefined
      ? { ...measurement, precision: found.precision }
      : measurement;
  const checkedAt = found.checkedAt ?? found.unchangedSince;
  const entry: Entry = {
    id: `${source.id}:${key}`,
    source: source.id,
    what: found.what,
    ...(found.path === undefined ? {} : { path: found.path }),
    bytes,
    ...(bytes.measuredAt === undefined ? {} : { cached: true as const }),
    verdict: found.verdict,
    evidence: [
      ...(found.evidence ?? []),
      // A sample scaled up from complete walks on APFS inherits their caveat.
      ...(found.bytes === undefined &&
      (measurement.precision === "upper-bound" ||
        (measurement.precision === "estimate" && found.sample !== undefined)) &&
      completePrecision() === "upper-bound"
        ? ["APFS clones share blocks, so deleting it may free less than this."]
        : []),
      ...(bytes.precision === "estimate" && found.sample !== undefined
        ? [
            `Its size is estimated from ${found.sample.paths.length} of its ${Math.round(found.sample.paths.length * found.sample.scale)} folders; --exact reads them all.`,
          ]
        : []),
    ],
    command: shellCommand(found.command),
    // The schema names it `then`; a string is never awaited as a thenable.
    // oxlint-disable-next-line unicorn/no-thenable
    ...(found.then === undefined ? {} : { then: shellCommand(found.then) }),
    lastUsed: found.lastUsed ? found.lastUsed.toISOString() : null,
    ...(checkedAt === undefined ? {} : { checkedAt: checkedAt.toISOString() }),
  };
  if (found.checkedAt === undefined && found.unchangedSince !== undefined) standing.add(entry);
  return entry;
}

const LATE = Symbol("late");

/** Stamp reads in flight at once, across every source. */
const stampReads = limiter(16);

/**
 * A stamp for a directory its source gave none: its own mtime and its children's. Read
 * asynchronously, so a slow disk doesn't stall the event loop. Reads wait their turn and none
 * starts after `deadline`: a stamp that late goes unused, and Node finishes every queued read
 * before it exits, which on a slow disk held runs seconds past their budget.
 */
async function shallowStamp(
  path: string,
  deadline: number,
): Promise<string | undefined | typeof LATE> {
  const read = <T>(work: () => Promise<T>) =>
    stampReads(() => (performance.now() < deadline ? work() : Promise.reject(new BudgetSpent())));
  try {
    const own = await read(() => lstat(path));
    if (!own.isDirectory()) return undefined;
    const names = (await read(() => readdir(path))).slice(0, SHALLOW_CHILDREN);
    const children = await Promise.all(
      names.map((name) =>
        read(() => lstat(join(path, name))).then(
          (st) => `${name}:${st.mtimeMs}:${st.size}`,
          (error: unknown) => {
            if (error instanceof BudgetSpent) throw error;
            // Gone since readdir; the stamp differs either way.
            return `${name}:-`;
          },
        ),
      ),
    );
    return `shallow:${own.ino}:${own.mtimeMs}:${names.length}:${children.join("/")}`;
  } catch (error) {
    if (error instanceof BudgetSpent) return LATE;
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

/**
 * Entries that can't go as they are, and earlier runs' records: their size is context, measured
 * only with time to spare.
 */
const canWait = (item: Found) =>
  item.verdict === "live" || item.verdict === "unchecked" || item.checkedAt !== undefined;

type Walked = Omit<Measured, "precision"> & { precision: Measured["precision"] | "estimate" };

/**
 * A sample's walks summed and scaled up to the whole: an `estimate` when every folder in it was
 * read to the end, else what was read, unscaled, as a lower bound.
 */
function sampled(parts: readonly Measured[], scale: number): Walked {
  const sum = (key: "frees" | "apparent" | "shared" | "files") =>
    parts.reduce((total, part) => total + part[key], 0);
  // On APFS a whole walk is an upper bound; scaled up, either is an estimate.
  const whole = parts.every(
    (part) =>
      part.precision === "exact" || part.precision === "upper-bound" || part.error === "ENOENT",
  );
  const factor = whole ? scale : 1;
  return {
    path: parts[0]?.path ?? "",
    frees: Math.round(sum("frees") * factor),
    apparent: Math.round(sum("apparent") * factor),
    shared: Math.round(sum("shared") * factor),
    files: Math.round(sum("files") * factor),
    precision: whole
      ? "estimate"
      : parts.some((part) => part.precision !== "unmeasured")
        ? "lower-bound"
        : "unmeasured",
  };
}

/**
 * Sizes a source's entries: reused while their stamps hold, walked otherwise. `walked` is called
 * once the walks the report needs are done; walks of entries that can wait may still run after.
 * Stamps are read until `deadline`, and walks end at `walkEnd`.
 */
async function sized(
  source: Source,
  found: readonly Found[],
  pool: WalkPool,
  options: RunOptions,
  walked: () => void,
  deadline: number,
  walkEnd: number,
): Promise<{ entries: Entry[]; timedOut: boolean }> {
  const entries: Entry[] = [];
  const cache = options.cache;
  const walk: ToWalk[] = [];
  const now = Date.now();
  let late = false;
  // A folder whose stamp the disk didn't give in time keeps its last size, as one cut short would.
  const stamps = await Promise.all(
    found.map(async (item) =>
      cache === undefined || item.cache === false || item.bytes !== undefined || !item.path
        ? undefined
        : (item.stamp ??
          by<string | undefined | typeof LATE>(shallowStamp(item.path, deadline), deadline, LATE)),
    ),
  );
  for (const [i, item] of found.entries()) {
    const stamp = stamps[i];
    if (stamp === LATE) {
      late = true;
      const last = cache!.last(item.path!);
      entries.push(toEntry(source, item, last === undefined ? unmeasured : reused(last)));
    } else if (item.bytes !== undefined) entries.push(toEntry(source, item, item.bytes));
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
      // With no time left to walk, a stat would only say it's a directory: --budget 0 stats none.
      else if (canWait(item) && performance.now() >= walkEnd)
        entries.push(toEntry(source, item, unmeasured));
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
  // A sampled entry is walked as its sample, the folders it names, summed and scaled up; `--exact`
  // walks it whole.
  const sampleOf = (item: Found) => (Number.isFinite(options.budgetMs) ? item.sample : undefined);
  const paths = (list: ToWalk[]) =>
    list.flatMap((item) => sampleOf(item.found)?.paths ?? [item.path]);
  const rest = pool.measure(paths(spare), { later: true });
  const first = await pool.measure(paths(needed));
  walked();
  const second = await rest;
  const timedOut = late || first.timedOut || second.timedOut;
  const all = [...first.measured, ...second.measured];
  let next = 0;
  const measured = [...needed, ...spare].map(({ found: item }) => {
    const sample = sampleOf(item);
    if (sample === undefined) return all[next++]!;
    const parts = all.slice(next, (next += sample.paths.length));
    return sampled(parts, sample.scale);
  });
  for (const [i, { found: item, stamp, last }] of [...needed, ...spare].entries()) {
    const m = measured[i]!;
    // The path went away between the source listing it and the walk: nothing left to free.
    if (m.error === "ENOENT") continue;
    // A walk the deadline cut short says less than a whole earlier one; that one is kept, dated.
    const cut = m.precision === "lower-bound" || m.precision === "unmeasured";
    if (cut && last !== undefined && last.bytes.frees >= m.frees) {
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
    const evidence = [
      ...(item.evidence ?? []),
      ...(m.error === undefined ? [] : [`whatfrees could not read it (${m.error}).`]),
    ];
    entries.push(toEntry(source, { ...item, evidence }, bytes));
  }
  return { entries, timedOut };
}

export async function runSourcesWithOutcome(
  list: readonly Source[],
  options: RunOptions,
  inspectionSource?: Source,
): Promise<RunResult & { timedOut: boolean; inspection: Set<Entry> }> {
  const start = options.start ?? performance.now();
  const deadline = start + options.budgetMs;
  const controller = new AbortController();
  const ownerMs = Math.max(options.budgetMs, OWNER_FLOOR_MS);
  const ownerEnd = start + ownerMs;
  const timer = Number.isFinite(ownerMs)
    ? setTimeout(() => controller.abort(), Math.max(0, ownerEnd - performance.now()))
    : undefined;
  const { cache, refresh } = options;
  const ctx: SourceContext = {
    platform: options.platform,
    home: options.home,
    env: options.env,
    roots: options.roots ?? [],
    signal: controller.signal,
    deadline: ownerEnd,
    ...(options.offline ? { offline: true } : {}),
    ...(cache === undefined ? {} : { facts: runFacts(cache, refresh) }),
  };
  // One set of walker threads for every source, so they share the machine instead of competing.
  const pool = createWalkHost({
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
  const now = Date.now();
  const results = await Promise.all(
    running.map(async (source) => {
      let walked = false;
      const walk = () => {
        if (walked) return;
        walked = true;
        arrived();
      };
      // Only records of places this run covers stand in for it, such as worktrees under its roots.
      let scope: ((entry: Entry) => boolean) | undefined;
      const includes = (entry: Entry) => (scope ??= source.scope?.(ctx) ?? (() => true))(entry);
      let pruningScope = includes;
      const inScope = (recorded: Recorded | undefined) =>
        recorded !== undefined && includes(recorded.entry) ? recorded : undefined;
      const records = (): Recorded[] =>
        cache && !refresh ? cache.records(source.id).filter((r) => inScope(r)) : [];
      try {
        let sourceTimedOut = false;
        let found: readonly Found[] | undefined;
        const sourceCtx: SourceContext = {
          ...ctx,
          reportTimeout: () => {
            sourceTimedOut = true;
          },
          setPruningScope: (scope) => {
            pruningScope = scope;
          },
          ...(cache && !refresh
            ? {
                records: {
                  last: (key) => inScope(cache.record(`${source.id}:${key}`)),
                  all: records,
                },
              }
            : {}),
        };
        const work = (async () => {
          found = await untilAborted(
            (async () => {
              if (!(await source.detect(sourceCtx))) return [];
              if (sourceCtx.signal.aborted) throw new BudgetSpent();
              return await source.entries(sourceCtx);
            })(),
            controller.signal,
          );
          return sized(source, found, pool, options, walk, ownerEnd, deadline);
        })();
        // Sizing that outlives the deadline, on a disk too slow to answer, is let go: what the
        // source found goes out with the sizes it had.
        const result = await by(work, ownerEnd + HARD_GRACE_MS, undefined);
        if (result === undefined) {
          if (found === undefined || (sourceTimedOut && found.length === 0))
            throw new BudgetSpent();
          return {
            entries: found.map((item) => {
              const last = item.path === undefined ? undefined : cache?.last(item.path);
              return toEntry(source, item, item.bytes ?? (last ? reused(last) : unmeasured));
            }),
            timedOut: true,
            complete: false,
            pruningScope,
          };
        }
        // A source the deadline cut before it listed anything, such as worktrees when the cache
        // read used up `--budget 0`, didn't answer: like a late one, it shows its records or is
        // named in `skipped`. One that ran to the end and found nothing has nothing to name.
        if (sourceTimedOut && result.entries.length === 0) throw new BudgetSpent();
        return {
          entries: result.entries,
          timedOut: sourceTimedOut || result.timedOut,
          complete: !sourceTimedOut,
          pruningScope,
        };
      } catch (error) {
        const earlier = error instanceof BudgetSpent ? records() : [];
        // A source that didn't answer in time shows what it reported last, dated.
        if (earlier.length > 0)
          return { entries: fromRecords(earlier, now), timedOut: true, complete: false, old: true };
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
        return { entries: [], timedOut: error instanceof BudgetSpent, complete: false };
      } finally {
        walk();
      }
    }),
  );
  clearTimeout(timer);

  const entries: Entry[] = [];
  for (const [i, result] of results.entries()) {
    if ("old" in result) {
      entries.push(...result.entries);
      if (running[i] === inspectionSource)
        for (const entry of result.entries) inspection.add(entry);
      continue;
    }
    const kept: Recorded[] = [];
    for (const entry of result.entries) {
      const { checkedAt, ...base } = entry;
      const at = checkedAt === undefined ? undefined : new Date(checkedAt);
      const shown = at === undefined || standing.has(entry) ? entry : dated(base, at, now);
      entries.push(shown);
      if (running[i] === inspectionSource) inspection.add(shown);
      // A place whatfrees couldn't decide keeps what it last knew of it, and its date, so it keeps
      // its place in the queue; one never decided is kept as undecided, dated now.
      if (entry.verdict === "unchecked") {
        const last = cache?.record(entry.id);
        kept.push(last ?? { entry: base, checkedAt: at ?? new Date(now) });
        continue;
      }
      const before = base.bytes.precision === "unmeasured" ? cache?.record(entry.id) : undefined;
      kept.push({
        entry: before === undefined ? base : { ...base, bytes: before.entry.bytes },
        checkedAt: at ?? new Date(now),
      });
    }
    // With no time to walk nothing is saved, so the records stay as they were read.
    if ("pruningScope" in result && options.budgetMs > 0)
      cache?.setRecords(running[i]!.id, kept, result.complete, result.pruningScope);
  }
  // The walkers' process writes the cache, so a slow disk holds the report at most SAVE_MS past
  // the deadline; an accepted write can finish independently. With no time to walk there's no process,
  // and a write here could take seconds on a busy disk: the next run with a budget writes instead.
  if (options.budgetMs > 0)
    await cache?.save((file, text) => pool.write(file, text, deadline + SAVE_MS));
  pool.close();
  entries.sort((a, b) => b.bytes.frees - a.bytes.frees);
  const timedOut = results.some((result) => result.timedOut);
  const partial =
    timedOut ||
    entries.some((e) => e.bytes.precision === "lower-bound" || e.bytes.precision === "unmeasured");
  skipped.sort((a, b) => a.source.localeCompare(b.source));
  return { entries, skipped, partial, timedOut, inspection };
}
