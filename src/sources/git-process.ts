import type { SourceContext } from "../source.ts";
import { type limiter, ProcessTimeout, run } from "./process.ts";

export const GIT_TIMEOUT_MS = 5000;

type GitContext = Pick<SourceContext, "env" | "reportTimeout"> & { signal?: AbortSignal };

export type Gate = ReturnType<typeof limiter>;

export class GitBudgetSpent extends Error {
  /** How long git ran before the budget stopped it; 0 when it never started. */
  ranMs = 0;
}

/**
 * Runs git under the gate, killed at `until` (a `performance.now()` time) or after `timeoutMs`.
 * `first` calls go ahead of the queue: one answers for every checkout of a repository.
 */
export function git(
  cwd: string,
  args: readonly string[],
  ctx: GitContext,
  gate: Gate,
  until: number,
  {
    input,
    timeoutMs = GIT_TIMEOUT_MS,
    first = false,
  }: { input?: string; timeoutMs?: number; first?: boolean } = {},
): Promise<string> {
  return gate(async () => {
    const remaining = until - performance.now();
    const budgetLimited = remaining <= timeoutMs;
    const left = Math.floor(Math.min(timeoutMs, remaining));
    const began = performance.now();
    try {
      if (left <= 0) throw new GitBudgetSpent();
      return await run("git", ["-C", cwd, "-c", "core.fsmonitor=false", ...args], {
        timeoutMs: left,
        // No optional locks: `git status` would otherwise refresh and rewrite the checkout's index.
        // No lazy fetch: in a partial clone, a walk that meets a missing object would download it.
        env: {
          ...ctx.env,
          // A hook can export its own checkout and index, overriding git -C.
          GIT_DIR: undefined,
          GIT_COMMON_DIR: undefined,
          GIT_WORK_TREE: undefined,
          GIT_INDEX_FILE: undefined,
          GIT_OPTIONAL_LOCKS: "0",
          GIT_NO_LAZY_FETCH: "1",
          LC_ALL: "C",
        },
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        ...(input === undefined ? {} : { input }),
      });
    } catch (error) {
      if (error instanceof GitBudgetSpent || (budgetLimited && error instanceof ProcessTimeout)) {
        ctx.reportTimeout?.();
        const spent = new GitBudgetSpent("the budget ran out");
        if (error instanceof ProcessTimeout) spent.ranMs = performance.now() - began;
        throw spent;
      }
      throw error;
    }
  }, first);
}
