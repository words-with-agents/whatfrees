// What a source is, apart from the list of built-in ones, so the files under `sources/` can import
// it without importing that list and themselves with it.
import type { Argv } from "./command.ts";
import type { Bytes, Verdict } from "./schema.ts";

export type Platform = "linux" | "darwin";

/** What a source learned in an earlier run, valid while the stamp it was stored under holds. */
export interface Facts {
  fact(key: string, stamp: string): unknown;
  setFact(key: string, stamp: string, value: unknown): void;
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
  /** Marks the report partial when the source returns after doing only part of its discovery. */
  reportTimeout?: () => void;
  /** Undefined with the cache off: `--no-cache` and `--exact` ask everything again. */
  facts?: Facts;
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
}

/** Thrown by a source that won't report here, such as a Docker daemon on another machine. */
export class SkipSource extends Error {
  readonly reason: "remote";
  constructor(reason: "remote", message: string) {
    super(message);
    this.reason = reason;
  }
}

const idPattern = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Checks a source's shape and returns it. */
export function defineSource(source: Source): Source {
  if (!idPattern.test(source.id))
    throw new Error(`Source id "${source.id}" must be lowercase words joined by "-".`);
  return source;
}
