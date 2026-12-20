// What a source is, apart from the list of built-in ones, so the files under `sources/` can import
// it without importing that list and themselves with it.
import type { Argv } from "./command.ts";
import type { Bytes, Entry, Verdict } from "./schema.ts";

export type Platform = "linux" | "darwin";

/** What a source learned in an earlier run, valid while the stamp it was stored under holds. */
export interface Facts {
  fact(key: string, stamp: string): unknown;
  setFact(key: string, stamp: string, value: unknown): void;
  /** Update a stored value without using its earlier value in the report, including on `--exact`. */
  updateFact?(key: string, stamp: string, update: (previous: unknown) => unknown): void;
  /** The last value stored under `key`, whatever its stamp: what to show when there's no time to ask again. */
  lastFact(key: string): unknown;
}

/** What an earlier run reported for one entry, and when it checked it. */
export interface Recorded {
  /** The entry as reported then, without the line that dates it. */
  entry: Entry;
  /** When the check its verdict rests on ran. */
  checkedAt: Date;
}

/** The source's own entries from earlier runs, by the key they were found under. */
export interface Records {
  last(key: string): Recorded | undefined;
  /** Every entry the source reported in earlier runs and hasn't dropped since. */
  all(): Recorded[];
}

export interface SourceContext {
  platform: Platform;
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  /** Extra directories to look in, from `--root`. */
  roots: readonly string[];
  /** Aborts when the budget runs out; whatever the source hasn't returned by then is skipped. */
  signal: AbortSignal;
  /** `performance.now()` when `signal` aborts; Infinity when it never does. */
  deadline?: number;
  /** Marks the report partial when the source returns after running out of budget. */
  reportTimeout?: () => void;
  /** Overrides the replay scope when pruning absent records after a complete run. */
  setPruningScope?: (scope: (entry: Entry) => boolean) => void;
  /** Don't ask remotes over the network, from `--offline`. */
  offline?: boolean;
  /** Undefined with the cache off: `--no-cache` and `--exact` ask everything again. */
  facts?: Facts;
  /** Undefined with the cache off, as `facts` is. */
  records?: Records;
}

/** One thing a source found. */
export interface Found {
  /** Unique within the source; the entry's id is `<source>:<key>`. Defaults to `path`. */
  key?: string;
  what: string;
  /** Absolute path. */
  path?: string;
  /** Leave out to have whatfrees measure `path`. */
  bytes?: Bytes;
  /**
   * The precision of a complete walk of `path` when the command frees less (`upper-bound`) or
   * more (`lower-bound`) than the walk counts.
   */
  precision?: "upper-bound" | "lower-bound";
  verdict: Verdict;
  evidence?: string[];
  /** The command that frees it, as words; whatfrees quotes them and checks the verb is allowed. */
  command: Argv;
  /**
   * Changes whenever the size under `path` may have, such as a folder's mtime with its git index.
   * With one, whatfrees reuses the size an earlier run measured under the same stamp.
   */
  stamp?: string;
  /** Never reuse a cached size for it. */
  cache?: false;
  /**
   * Folders under `path` to walk instead of all of it, as an even sample of folders alike in
   * size, such as 16 of a store's 256 content buckets. The size is scaled up by `scale` and
   * reported with precision `estimate`.
   */
  sample?: { paths: readonly string[]; scale: number };
  /**
   * When the check its verdict rests on ran, in an earlier run whose answer is shown again because
   * the budget ran out first. whatfrees dates it in the evidence and turns `safe` into `ask`.
   */
  checkedAt?: Date;
  /**
   * When the check its verdict rests on ran, in an earlier run whose answer still holds because
   * nothing the source watches has changed since, such as a worktree's clean `git status`. The
   * entry's `checkedAt` dates it, and the verdict stays.
   */
  unchangedSince?: Date;
  then?: Argv;
  lastUsed?: Date | null;
}

export interface Source {
  /** Lowercase words joined by `-`, such as `pnpm-store`. */
  id: string;
  /** What it covers, for `whatfrees sources`. */
  description?: string;
  platforms: readonly Platform[];
  /** Whether there is anything to look at, such as the tool being installed. Keep it cheap. */
  detect(ctx: SourceContext): boolean | Promise<boolean>;
  entries(ctx: SourceContext): readonly Found[] | Promise<readonly Found[]>;
  /**
   * Which earlier runs' entries belong to a run with this context, such as worktrees under the
   * roots it was given. Only those are shown again when the budget runs out. Leave out to keep all.
   */
  scope?(ctx: SourceContext): (entry: Entry) => boolean;
}

/** Thrown by a source that won't report here, such as a Docker daemon on another machine. */
export class SkipSource extends Error {
  readonly reason: "remote";
  constructor(reason: "remote", message: string) {
    super(message);
    this.reason = reason;
  }
}

/** How long ago `ms` (since the epoch) was, as `3 h ago`. */
export function ago(ms: number, now: number): string {
  const minutes = Math.max(0, now - ms) / 60_000;
  if (minutes < 1) return "less than a minute ago";
  if (minutes < 60) return `${Math.round(minutes)} min ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / (24 * 60))} days ago`;
}

const idPattern = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Checks a source's shape and returns it. */
export function defineSource(source: Source): Source {
  if (!idPattern.test(source.id))
    throw new Error(`Source id "${source.id}" must be lowercase words joined by "-".`);
  return source;
}
