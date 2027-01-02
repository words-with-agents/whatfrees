// The places that hold reclaimable space. Each source asks its owner first (git, Docker, a package
// manager) and hands back what it found; whatfrees walks only the paths no owner sized.
import { runSourcesWithOutcome } from "./source-runner.ts";
import type { Cache } from "./cache.ts";
import type { Entry, Skipped } from "./schema.ts";
import type { Platform, Source } from "./source.ts";
import { agentVersions } from "./sources/agent-versions.ts";
import { buildOutputSources } from "./sources/build-output.ts";
import { codexSessions } from "./sources/codex-sessions.ts";
import { devToolSources } from "./sources/dev-tools.ts";
import { docker } from "./sources/docker.ts";
import { fleetjobsMirrors } from "./sources/fleetjobs-mirrors.ts";
import { modelSources } from "./sources/models.ts";
import { nodeCompileCache } from "./sources/node-compile-cache.ts";
import { packageManagerSources } from "./sources/package-managers.ts";
import { pnpmStore } from "./sources/pnpm-store.ts";
import { swap } from "./sources/swap.ts";
import { tmp } from "./sources/tmp.ts";
import { worktrees } from "./sources/worktrees.ts";

export { ALLOWED_COMMANDS, isAllowed, quote, type Argv } from "./command.ts";

export {
  defineSource,
  SkipSource,
  type Found,
  type Platform,
  type Recorded,
  type Records,
  type Source,
  type SourceContext,
} from "./source.ts";

/** The sources `whatfrees` runs by default. */
export const sources: readonly Source[] = [
  worktrees,
  pnpmStore,
  docker,
  ...packageManagerSources(),
  ...devToolSources(),
  ...modelSources(),
  ...buildOutputSources(),
  nodeCompileCache,
  tmp,
  swap,
  codexSessions,
  fleetjobsMirrors,
  agentVersions,
];

export interface RunOptions {
  /** Milliseconds for the whole run; Infinity walks every tree to the end. */
  budgetMs: number;
  platform: Platform;
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  roots?: readonly string[];
  cache?: Cache;
  /** Reuse nothing from `cache`, but keep what this run measures in it, as `--exact` does. */
  refresh?: boolean;
  /** Don't ask remotes over the network. */
  offline?: boolean;
  /** Walker threads, shared by every source in the run. */
  workers?: number;
  /** `performance.now()` when the budget started; now by default. */
  start?: number;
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
