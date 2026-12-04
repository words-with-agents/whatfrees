// Exact sizes from earlier runs, keyed by path and the path's mtime, so a warm run walks only what changed.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Bytes } from "./schema.ts";

const FILE = "measure.json";
/** Older entries go first when the file grows past this. */
const MAX_ENTRIES = 5000;

interface Stored {
  mtimeMs: number;
  bytes: Bytes;
}

export interface Cache {
  get(path: string, mtimeMs: number): Bytes | undefined;
  set(path: string, mtimeMs: number, bytes: Bytes): void;
  /** Writes the file if anything changed. A cache that can't be written costs only speed. */
  save(): void;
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

function load(file: string): Map<string, Stored> {
  try {
    const data = JSON.parse(readFileSync(file, "utf8")) as { entries?: Record<string, Stored> };
    return new Map(Object.entries(data.entries ?? {}));
  } catch {
    // No cache yet, or one from a version that wrote another shape: start empty.
    return new Map();
  }
}

export function openCache(dir: string): Cache {
  const file = join(dir, FILE);
  const entries = load(file);
  let changed = false;
  return {
    get(path, mtimeMs) {
      const hit = entries.get(path);
      return hit?.mtimeMs === mtimeMs ? hit.bytes : undefined;
    },
    set(path, mtimeMs, bytes) {
      entries.delete(path);
      entries.set(path, { mtimeMs, bytes });
      changed = true;
    },
    save() {
      if (!changed) return;
      const kept = [...entries].slice(-MAX_ENTRIES);
      const temp = `${file}.${process.pid}.tmp`;
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(temp, JSON.stringify({ entries: Object.fromEntries(kept) }));
        renameSync(temp, file);
      } catch {
        // A read-only or full cache directory must not fail the report; the next run walks again.
      }
    },
  };
}
