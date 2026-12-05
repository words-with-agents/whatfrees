// What earlier runs measured, kept by path with the stamp it was measured under, and what sources
// learned that is expensive to ask again. A stamp that no longer matches means measure again.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Bytes } from "./schema.ts";
import type { Facts } from "./source.ts";

const FILE = "measure.json";
const VERSION = 2;
/** Older records go first when either map grows past this. */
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
  /** The size measured under `stamp`. */
  get(path: string, stamp: string): Sized | undefined;
  /** The last size measured, whatever its stamp. */
  last(path: string): Sized | undefined;
  set(path: string, stamp: string, bytes: Bytes): void;
  /** Writes the file if anything changed. A cache that can't be written costs only speed. */
  save(): Promise<void>;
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

interface File {
  version?: number;
  sizes?: Record<string, Stored<Sized>>;
  facts?: Record<string, Stored<unknown>>;
}

// Read and written asynchronously, so a busy disk holds up no other work in the scan.
async function load(file: string): Promise<File> {
  try {
    const data: unknown = JSON.parse(await readFile(file, "utf8"));
    if (typeof data !== "object" || data === null || !("version" in data)) return {};
    // SAFETY: `save` writes the file with this version; another version starts empty.
    return data.version === VERSION ? (data as File) : {};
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
  let changed = false;
  const put = <T>(map: Map<string, Stored<T>>, key: string, stamp: string, value: T) => {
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
    async save() {
      if (!changed) return;
      const temp = `${file}.${process.pid}.tmp`;
      try {
        await mkdir(dir, { recursive: true });
        await writeFile(
          temp,
          JSON.stringify({ version: VERSION, sizes: newest(sizes), facts: newest(facts) }),
        );
        await rename(temp, file);
      } catch {
        // A read-only or full cache directory must not fail the report; the next run walks again.
      }
    },
  };
}
