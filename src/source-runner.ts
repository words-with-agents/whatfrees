import { lstatSync, type Stats } from "node:fs";
import { shellCommand } from "./command.ts";
import { completePrecision, measureWithOutcome } from "./measure/index.ts";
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

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new BudgetSpent());
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new BudgetSpent());
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

const unmeasured: Bytes = { frees: 0, apparent: 0, shared: 0, precision: "unmeasured" };

function toEntry(source: Source, found: Found, bytes: Bytes, cached: boolean): Entry {
  const key = found.key ?? found.path;
  if (key === undefined) throw new Error(`Source ${source.id} found "${found.what}" with no key.`);
  return {
    id: `${source.id}:${key}`,
    source: source.id,
    what: found.what,
    ...(found.path === undefined ? {} : { path: found.path }),
    bytes,
    verdict: found.verdict,
    evidence: [
      ...(found.evidence ?? []),
      ...(found.bytes === undefined && bytes.precision === "upper-bound"
        ? ["APFS clones share blocks, so deleting it may free less than this."]
        : []),
    ],
    command: shellCommand(found.command),
    // The schema names it `then`; a string is never awaited as a thenable.
    // oxlint-disable-next-line unicorn/no-thenable
    ...(found.then === undefined ? {} : { then: shellCommand(found.then) }),
    lastUsed: found.lastUsed ? found.lastUsed.toISOString() : null,
    ...(cached ? { cached: true } : {}),
  };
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

async function sized(
  source: Source,
  found: readonly Found[],
  deadline: number,
  options: RunOptions,
): Promise<{ entries: Entry[]; timedOut: boolean }> {
  const entries: Entry[] = [];
  const walk: { found: Found; path: string; mtimeMs: number | undefined }[] = [];
  for (const item of found) {
    if (item.bytes !== undefined) entries.push(toEntry(source, item, item.bytes, false));
    else if (item.path === undefined) entries.push(toEntry(source, item, unmeasured, false));
    else {
      const stat = options.cache === undefined ? undefined : statLeaf(item.path);
      const hit = stat === undefined ? undefined : options.cache?.get(item.path, stat.mtimeMs);
      if (hit && stat && matchesLeaf(hit, stat))
        entries.push(toEntry(source, item, { ...hit, precision: completePrecision() }, true));
      else walk.push({ found: item, path: item.path, mtimeMs: stat?.mtimeMs });
    }
  }
  if (walk.length === 0) return { entries, timedOut: false };
  const { measured, timedOut } = await measureWithOutcome(
    walk.map((item) => item.path),
    {
      deadlineMs: Math.max(0, deadline - performance.now()),
      ...(options.workers === undefined ? {} : { workers: options.workers }),
    },
  );
  for (const [i, { found: item, mtimeMs }] of walk.entries()) {
    const m = measured[i]!;
    // The path went away between the source listing it and the walk: nothing left to free.
    if (m.error === "ENOENT") continue;
    const bytes: Bytes = {
      frees: m.frees,
      apparent: m.apparent,
      shared: m.shared,
      precision: m.precision,
    };
    if ((m.precision === "exact" || m.precision === "upper-bound") && mtimeMs !== undefined)
      options.cache?.set(item.path!, mtimeMs, bytes);
    const evidence =
      m.error === undefined
        ? item.evidence
        : [...(item.evidence ?? []), `whatfrees could not read it (${m.error}).`];
    entries.push(
      toEntry(source, { ...item, ...(evidence === undefined ? {} : { evidence }) }, bytes, false),
    );
  }
  return { entries, timedOut };
}

export async function runSourcesWithOutcome(
  list: readonly Source[],
  options: RunOptions,
): Promise<RunResult & { timedOut: boolean }> {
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
  };

  const skipped: Skipped[] = [];
  const results = await Promise.all(
    list
      .filter((source) => source.platforms.includes(options.platform))
      .map(async (source) => {
        try {
          const found = await untilAborted(
            (async () => {
              if (!(await source.detect(ctx)) || ctx.signal.aborted) return [];
              return await source.entries(ctx);
            })(),
            controller.signal,
          );
          return await sized(source, found, deadline, options);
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
        }
      }),
  );
  clearTimeout(timer);

  const entries = results
    .flatMap((result) => result.entries)
    .sort((a, b) => b.bytes.frees - a.bytes.frees);
  const timedOut = results.some((result) => result.timedOut);
  const partial =
    timedOut ||
    entries.some((e) => e.bytes.precision === "lower-bound" || e.bytes.precision === "unmeasured");
  skipped.sort((a, b) => a.source.localeCompare(b.source));
  return { entries, skipped, partial, timedOut };
}
