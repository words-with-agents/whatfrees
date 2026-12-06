// What earlier runs measured, kept by path with the stamp it was measured under, what sources
// learned that is expensive to ask again, and the last entry each source reported for each place.
// A stamp that no longer matches means measure or ask again; a record is what to show until then.
import { constants, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Bytes, Entry } from "./schema.ts";
import type { Facts, Recorded } from "./source.ts";

/** Set at build to the package's version: `vite.config.ts` defines it. */
declare const __WHATFREES_VERSION__: string;

/** The file's layout; a new one gets a new name. */
const VERSION = 4;
const FILE = `records-v${VERSION}.json`;
/**
 * The build that writes the records. Another build's records start empty: their verdicts may rest
 * on rules since changed. The walker process, run from source in tests, loads this module without
 * the build's define.
 */
const BUILD = `${typeof __WHATFREES_VERSION__ === "string" ? __WHATFREES_VERSION__ : "source"}+${VERSION}`;
/** Older records go first when a map grows past this. */
const MAX_RECORDS = 5000;

export interface Sized {
  bytes: Bytes;
  /** `Date.now()` when the walk that produced `bytes` ended. */
  measuredAt: number;
}

interface Stored<T> {
  stamp: string;
  value: T;
}

export interface Cache extends Facts {
  /** The entry an earlier run reported under `id`. */
  record(id: string): Recorded | undefined;
  /** Whether an earlier run left any record. */
  hasRecords(): boolean;
  /** Every entry an earlier run reported for `source`. */
  records(source: string): Recorded[];
  /**
   * Keeps what `source` reported this run. A source that ran to the end replaces its records, so
   * a place gone since drops out; one cut short adds to them.
   */
  setRecords(
    source: string,
    recorded: readonly Recorded[],
    complete: boolean,
    inScope?: (entry: Entry) => boolean,
  ): void;
  /** The size measured under `stamp`. */
  get(path: string, stamp: string): Sized | undefined;
  /** The last size measured, whatever its stamp. */
  last(path: string): Sized | undefined;
  set(path: string, stamp: string, bytes: Bytes): void;
  /**
   * Writes the file if anything changed, through `write` when given one. A cache that can't be
   * written costs only speed.
   */
  save(write?: (file: string, text: string) => Promise<void>): Promise<void>;
}

/** Writes `text` to a temporary file and renames it over `file`, so no reader sees half of it. */
export function writeAtomically(file: string, text: string): void {
  const temp = `${file}.${process.pid}.tmp`;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(temp, text);
  renameSync(temp, file);
}

/** `$XDG_CACHE_HOME/whatfrees` when set, otherwise `~/Library/Caches/whatfrees` on macOS and `~/.cache/whatfrees` elsewhere. */
export function cacheDir(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  home: string,
): string {
  if (env.XDG_CACHE_HOME) return join(env.XDG_CACHE_HOME, "whatfrees");
  return platform === "darwin"
    ? join(home, "Library", "Caches", "whatfrees")
    : join(home, ".cache", "whatfrees");
}

interface StoredRecord {
  entry: Entry;
  /** `Date.now()` of the check. */
  checkedAt: number;
}

interface File {
  /** The version and layout that wrote it, as `BUILD` reads. */
  build?: string;
  sizes?: Record<string, Stored<Sized>>;
  facts?: Record<string, Stored<unknown>>;
  records?: Record<string, StoredRecord>;
}

// Read and written asynchronously, so a busy disk holds up no other work in the scan.
async function load(file: string): Promise<File> {
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    let data: unknown;
    try {
      if (!(await handle.stat()).isFile()) return {};
      data = JSON.parse(await handle.readFile("utf8"));
    } finally {
      await handle.close();
    }
    if (typeof data !== "object" || data === null || !("build" in data)) return {};
    // SAFETY: `save` writes the file with this build; another build starts empty.
    return data.build === BUILD ? (data as File) : {};
  } catch {
    // No cache yet, or a half-written one: start empty.
    return {};
  }
}

function newest<T>(map: Map<string, T>): Record<string, T> {
  return Object.fromEntries([...map].slice(-MAX_RECORDS));
}

export async function openCache(dir: string): Promise<Cache> {
  const file = join(dir, FILE);
  const data = await load(file);
  const sizes = new Map(Object.entries(data.sizes ?? {}));
  const facts = new Map(Object.entries(data.facts ?? {}));
  const records = new Map(Object.entries(data.records ?? {}));
  let changed = false;
  /** The records grouped by source, built on the first ask and dropped when they change. */
  let bySource: Map<string, StoredRecord[]> | undefined;
  const recorded = ({ entry, checkedAt }: StoredRecord): Recorded => ({
    entry,
    checkedAt: new Date(checkedAt),
  });
  const put = <T>(map: Map<string, Stored<T>>, key: string, stamp: string, value: T) => {
    const before = map.get(key);
    if (before?.stamp === stamp && JSON.stringify(before.value) === JSON.stringify(value)) return;
    // Re-inserting moves the key to the end, so the oldest records are the ones dropped.
    map.delete(key);
    map.set(key, { stamp, value });
    changed = true;
  };
  return {
    get(path, stamp) {
      const hit = sizes.get(path);
      return hit?.stamp === stamp ? hit.value : undefined;
    },
    last: (path) => sizes.get(path)?.value,
    set(path, stamp, bytes) {
      put(sizes, path, stamp, { bytes, measuredAt: Date.now() });
    },
    fact(key, stamp) {
      const hit = facts.get(key);
      return hit?.stamp === stamp ? hit.value : undefined;
    },
    setFact(key, stamp, value) {
      put(facts, key, stamp, value);
    },
    lastFact: (key) => facts.get(key)?.value,
    record(id) {
      const hit = records.get(id);
      return hit === undefined ? undefined : recorded(hit);
    },
    hasRecords: () => records.size > 0,
    records(source) {
      bySource ??= Map.groupBy(records.values(), (r) => r.entry.source);
      return (bySource.get(source) ?? []).map(recorded);
    },
    setRecords(source, list, complete, inScope) {
      bySource = undefined;
      const ids = new Set(list.map(({ entry }) => entry.id));
      if (complete)
        for (const [id, r] of records)
          if (r.entry.source === source && !ids.has(id) && (inScope?.(r.entry) ?? true)) {
            records.delete(id);
            changed = true;
          }
      for (const { entry, checkedAt } of list) {
        // A record shown again unchecked is the same check; leaving it spares rewriting the file.
        if (records.get(entry.id)?.checkedAt === checkedAt.getTime()) continue;
        records.delete(entry.id);
        records.set(entry.id, { entry, checkedAt: checkedAt.getTime() });
        changed = true;
      }
    },
    async save(write = async (file, text) => writeAtomically(file, text)) {
      if (!changed) return;
      const text = JSON.stringify({
        build: BUILD,
        sizes: newest(sizes),
        facts: newest(facts),
        records: newest(records),
      });
      try {
        await write(file, text);
        changed = false;
      } catch {
        // A read-only or full cache directory must not fail the report; the next run walks again.
      }
    },
  };
}
