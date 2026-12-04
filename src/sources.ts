// The places that hold reclaimable space. Each source asks its owner first (git, Docker, a package
// manager) and hands back what it found; whatfrees walks only the paths no owner sized.
import { runSourcesWithOutcome } from "./source-runner.ts";
import type { Argv } from "./command.ts";
import type { Cache } from "./cache.ts";
import type { Bytes, Entry, Skipped, Verdict } from "./schema.ts";

export { ALLOWED_COMMANDS, isAllowed, quote, type Argv } from "./command.ts";

export type Platform = "linux" | "darwin";

export interface SourceContext {
  platform: Platform;
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  /** Extra directories to look in, from `--root`. */
  roots: readonly string[];
  /** Aborts when the budget runs out; whatever the source hasn't returned by then is skipped. */
  signal: AbortSignal;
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
  verdict: Verdict;
  evidence?: string[];
  /** The command that frees it, as words; whatfrees quotes them and checks the verb is allowed. */
  command: Argv;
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

const idPattern = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Checks a source's shape and returns it. */
export function defineSource(source: Source): Source {
  if (!idPattern.test(source.id))
    throw new Error(`Source id "${source.id}" must be lowercase words joined by "-".`);
  return source;
}

/** The sources `whatfrees` runs by default. */
export const sources: readonly Source[] = [];

export interface RunOptions {
  /** Milliseconds for the whole run; Infinity walks every tree to the end. */
  budgetMs: number;
  platform: Platform;
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  roots?: readonly string[];
  cache?: Cache;
  /** Walker threads per source. */
  workers?: number;
}

export interface RunResult {
  entries: Entry[];
  skipped: Skipped[];
  /** A source or a walk didn't finish. */
  partial: boolean;
}

/**
 * Runs `list` in parallel under one budget. A source that hasn't answered when the budget runs
 * out is skipped; a walk still going comes back as a lower bound.
 */
export async function runSources(list: readonly Source[], options: RunOptions): Promise<RunResult> {
  const { entries, skipped, partial } = await runSourcesWithOutcome(list, options);
  return { entries, skipped, partial };
}
