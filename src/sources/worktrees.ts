// Agent worktrees and what agents leave next to them. Git and the agents' own records answer
// first: a checkout is `live` when a process works in it or it changed in the last day, `unsaved`
// when it holds work no remote has, `orphan` when its repository forgot it, and `safe` otherwise.
import { createHash } from "node:crypto";
import { basename, dirname, join, sep } from "node:path";
import type { Argv } from "../command.ts";
import type { Verdict } from "../schema.ts";
import {
  defineSource,
  type Facts,
  type Found,
  type Platform,
  type SourceContext,
} from "../source.ts";
import {
  agentRoots,
  discover,
  groupsCheckouts,
  list,
  readText,
  lstat,
  physicalPath,
  see,
  sha,
  t3Database,
  t3Threads,
  type Git,
  type Place,
  type Seen,
  type Thread,
} from "./agent-roots.ts";
import { busyDirs, limiter, ProcessTimeout, run } from "./process.ts";

const DAY = 24 * 60 * 60 * 1000;
/** A checkout changed more recently than this is `live`: an agent may come back to it. */
const LIVE_MS = DAY;
/** Only regular files in recognized agent roots can be orphaned by age. */
const STALE_MS = 30 * DAY;
const GIT_TIMEOUT_MS = 5000;
/** The one `rev-list` that answers for every checkout of a repository may take longer. */
const REV_LIST_TIMEOUT_MS = 30_000;
/** The share of the budget discovery may take; on a warm disk it needs a small part of it. */
const DISCOVERY_SHARE = 0.4;

interface Context {
  platform: Platform;
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
  reportTimeout?: () => void;
}

interface State {
  seen: Seen;
  evidence: string[];
  verdict?: Verdict;
  /** Waits for fresh git checks because liveness didn't decide it. */
  asksGit?: boolean;
}

export interface Assessment {
  verdict: Verdict;
  evidence: string[];
  command: Argv;
  what: string;
  lastUsed: Date | null;
}

/** How long ago `ms` was, such as `3 days`. */
function age(ms: number, now: number): string {
  const hours = (now - ms) / (60 * 60 * 1000);
  if (hours < 1) return "less than an hour";
  if (hours < 48) return `${Math.round(hours)} hours`;
  return `${Math.round(hours / 24)} days`;
}

/** Stash entries by the branch they were made on, from the stash log; `git stash list` would cost a process. */
function stashes(common: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of (readText(join(common, "logs", "refs", "stash")) ?? "").split("\n")) {
    const branch = /\t(?:WIP on|On) (.+?): /.exec(line)?.[1];
    if (branch !== undefined) counts.set(branch, (counts.get(branch) ?? 0) + 1);
  }
  return counts;
}

type Gate = ReturnType<typeof limiter>;

class GitBudgetSpent extends Error {}

/** Runs git under the gate, killed at `until` (a `performance.now()` time) or after `timeoutMs`. */
function git(
  cwd: string,
  args: readonly string[],
  ctx: Context,
  gate: Gate,
  until: number,
  { input, timeoutMs = GIT_TIMEOUT_MS }: { input?: string; timeoutMs?: number } = {},
): Promise<string> {
  return gate(async () => {
    const remaining = until - performance.now();
    const budgetLimited = remaining <= timeoutMs;
    const left = Math.floor(Math.min(timeoutMs, remaining));
    try {
      if (left <= 0) throw new GitBudgetSpent();
      return await run("git", ["-C", cwd, "-c", "core.fsmonitor=false", ...args], {
        timeoutMs: left,
        // No optional locks: `git status` would otherwise refresh and rewrite the checkout's index.
        // No lazy fetch: in a partial clone, a walk that meets a missing object would download it.
        env: { ...ctx.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", LC_ALL: "C" },
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        ...(input === undefined ? {} : { input }),
      });
    } catch (error) {
      if (error instanceof GitBudgetSpent || (budgetLimited && error instanceof ProcessTimeout)) {
        ctx.reportTimeout?.();
        throw new GitBudgetSpent("the budget ran out");
      }
      throw error;
    }
  });
}

/** Why a checkout's unpushed commits are unknown: the budget, or what git said. */
function unlisted(error: unknown): string {
  // SAFETY: git() and the fact reads only throw Error instances.
  return error instanceof GitBudgetSpent
    ? "The budget ran out before git listed its unpushed commits."
    : `git couldn't list its unpushed commits (${(error as Error).message}).`;
}

/**
 * Marks every checkout of one repository whose work no remote has: a stash made on its branch, a
 * HEAD no remote branch reaches, or, for a clone, any local branch ahead of the remotes. One
 * `rev-list` answers for all the repository's HEADs: it prints a HEAD exactly when it is unpushed.
 * A HEAD that is a remote branch's tip needs no walk, and the answer per HEAD is kept while the
 * remote tips hold, so git hears only about HEADs that moved.
 */
async function markUnpushed(
  group: State[],
  ctx: Context,
  gate: Gate,
  until: number,
  facts: Facts | undefined,
  startStatus: (state: State) => void,
): Promise<void> {
  const { common, main } = group[0]!.seen.git!;
  const stashed = stashes(common);
  for (const s of group) {
    const branch = s.seen.git!.branch;
    const count = branch === undefined ? 0 : (stashed.get(branch) ?? 0);
    if (count > 0 || (s.seen.place.kind === "clone" && stashed.size > 0)) {
      s.verdict = "unsaved";
      s.evidence.push(
        count > 0
          ? `${count} stash ${count === 1 ? "entry was" : "entries were"} made on its branch ${branch}.`
          : "Its repository has stash entries.",
      );
    }
  }
  const ids = new Map<string, string>();
  for (const s of group) if (s.seen.git!.headId) ids.set(s.seen.git!.head, s.seen.git!.headId);
  const unresolved = [
    ...new Set(
      group.flatMap(({ seen }) =>
        seen.git!.head && !ids.has(seen.git!.head) ? [seen.git!.head] : [],
      ),
    ),
  ];
  if (unresolved.length > 0) {
    // A ref this reader doesn't know, such as a reftable repository's: git resolves it.
    const out = await git(main, ["cat-file", "--batch-check=%(objectname)"], ctx, gate, until, {
      input: `${unresolved.join("\n")}\n`,
    });
    out.split("\n").forEach((line, i) => {
      if (i < unresolved.length && sha.test(line)) ids.set(unresolved[i]!, line);
    });
  }
  const worktreeIds = [
    ...new Set(
      group.filter((s) => s.seen.place.kind === "worktree").map((s) => ids.get(s.seen.git!.head)),
    ),
  ].filter((id) => id !== undefined);
  const tips = new Set<string>();
  let stamp: string | undefined;
  if (worktreeIds.length > 0) {
    try {
      const out = await git(
        main,
        ["for-each-ref", "--format=%(objectname)", "refs/remotes/"],
        ctx,
        gate,
        until,
      );
      for (const id of out.split("\n")) if (sha.test(id)) tips.add(id);
      stamp = createHash("sha256").update(out).digest("hex");
    } catch {
      // If Git couldn't enumerate the tips, try the walk without the shortcut or cache.
    }
  }
  const key = unpushedKey(common);
  // HEAD id → whether no remote branch reaches it.
  // SAFETY: this function is the only writer of facts under this key.
  const stored = (stamp === undefined ? undefined : facts?.fact(key, stamp)) as
    | Record<string, boolean>
    | undefined;
  const known = new Map(Object.entries(stored ?? {}));
  const asked = worktreeIds.filter((id) => !known.has(id) && !tips.has(id));
  const batch =
    asked.length === 0
      ? undefined
      : git(
          main,
          stamp === undefined
            ? ["rev-list", "--ignore-missing", "--stdin", "--not", "--remotes"]
            : ["rev-list", "--ignore-missing", "--stdin"],
          ctx,
          gate,
          until,
          {
            input: `${[...asked, ...Array.from(tips, (id) => `^${id}`)].join("\n")}\n`,
            timeoutMs: REV_LIST_TIMEOUT_MS,
          },
        );
  if (batch !== undefined) {
    for (const state of group) {
      const { seen, verdict } = state;
      const id = ids.get(seen.git!.head);
      if (
        verdict === undefined &&
        seen.place.kind === "worktree" &&
        id !== undefined &&
        (tips.has(id) || known.get(id) === false)
      )
        startStatus(state);
    }
  }
  // Why git couldn't answer for the HEADs it was asked about; the tips stand without it.
  let failed: string | undefined;
  if (batch !== undefined) {
    try {
      const listed = await batch;
      const printed = new Set(listed.split("\n"));
      for (const id of asked) known.set(id, printed.has(id));
      if (stamp !== undefined) facts?.setFact(key, stamp, Object.fromEntries(known));
    } catch (error) {
      failed = unlisted(error);
    }
  }
  for (const s of group) {
    const id = ids.get(s.seen.git!.head);
    const kind = s.seen.place.kind;
    if (id === undefined) {
      s.verdict ??= "unchecked";
      s.evidence.push("git couldn't resolve its HEAD.");
    } else if (kind === "worktree" && !tips.has(id) && !known.has(id)) {
      s.verdict ??= "unchecked";
      s.evidence.push(failed!);
    } else if (kind === "worktree" && !tips.has(id) && known.get(id) === true) {
      s.verdict = "unsaved";
      s.evidence.push(
        `Its HEAD ${id.slice(0, 7)} is on no remote branch; if it was squash-merged, its pull request says so.`,
      );
    } else if (kind === "clone" && s.verdict === undefined) {
      // A clone takes its local branches with it, not only HEAD.
      try {
        const out = await git(
          main,
          ["rev-list", "--count", "--ignore-missing", id, "--branches", "--not", "--remotes"],
          ctx,
          gate,
          until,
        );
        const count = Number(out.trim());
        if (count > 0) {
          s.verdict = "unsaved";
          s.evidence.push(
            `${count} commits on its HEAD or local branches are on no remote branch.`,
          );
        }
      } catch (error) {
        s.verdict = "unchecked";
        s.evidence.push(unlisted(error));
      }
      const linked = list(join(common, "worktrees")).length;
      if (linked > 0) {
        s.verdict ??= "ask";
        s.evidence.push(`${linked} worktrees elsewhere use its repository and would break.`);
      }
    }
  }
}

/** What a fresh `git status` and the checkout's index say. */
interface Status {
  verdict?: Verdict;
  evidence: string[];
}

async function status(seen: Seen, ctx: Context, gate: Gate, until: number): Promise<Status> {
  const path = seen.place.path;
  const result: Status = { evidence: [] };
  let operation = "git status";
  try {
    const out = await git(
      path,
      [
        "status",
        "--porcelain",
        "-z",
        "--no-renames",
        "--untracked-files=normal",
        "--ignored=matching",
        "--ignore-submodules=none",
      ],
      ctx,
      gate,
      until,
    );
    const records = out.split("\0").filter((line) => /^.. /.test(line));
    const ignored = records.filter((line) => line.startsWith("!! "));
    const changed = records.filter((line) => !line.startsWith("!! "));
    if (changed.length > 0) result.verdict = "unsaved";
    else if (ignored.length > 0) result.verdict = "ask";
    for (const [label, items] of [
      ["changed or untracked", changed],
      ["ignored", ignored],
    ] as const) {
      if (items.length === 0) continue;
      const shown = items
        .slice(0, 3)
        .map((line) => line.slice(3))
        .join(", ");
      result.evidence.push(
        `git status lists ${items.length} ${label}: ${shown}${items.length > 3 ? ", …" : ""}.`,
      );
    }
    if (result.verdict === undefined && seen.place.kind === "clone") {
      operation = "git ls-files";
      const index = await git(path, ["ls-files", "--stage", "-z"], ctx, gate, until);
      if (/(?:^|\0)160000 /.test(index)) {
        result.verdict = "ask";
        result.evidence.push(
          "Its submodules may contain local files that git status didn't inspect.",
        );
      }
    }
  } catch (error) {
    result.verdict = "unchecked";
    result.evidence.push(
      error instanceof GitBudgetSpent
        ? `The budget ran out before ${operation} answered.`
        : `${operation} failed (${(error as Error).message}).`,
    );
  }
  return result;
}

function describe(seen: Seen): string {
  const { place, git } = seen;
  if (place.kind === "leftover") {
    const what = seen.isDirectory ? "folder" : "file";
    return place.agent === "--root"
      ? `${what} under --root`
      : `${what} in ${place.agent}'s worktrees`;
  }
  const repo = git === undefined ? "a repository that is gone" : basename(git.main);
  return `${place.agent} ${place.kind} of ${repo}${git?.branch ? ` on ${git.branch}` : ""}`;
}

/**
 * A removal command stops unless the path still has the verdict it was issued for.
 */
function commandFor(place: Place, git: Git | undefined, verdict: Verdict): Argv {
  const check = ["whatfrees", "check"] as const;
  if (verdict === "safe" && place.kind === "worktree" && git !== undefined)
    // No --force; Git can still refuse a worktree that gained ignored files since.
    return [
      ...check,
      "--require=safe",
      place.path,
      "&&",
      "git",
      "-C",
      git.main,
      "worktree",
      "remove",
      place.path,
    ];
  if (verdict === "safe" || verdict === "orphan")
    return [...check, `--require=${verdict}`, place.path, "&&", "rm", "-rf", "--", place.path];
  return [...check, place.path];
}

interface AssessOptions {
  /** Working directories of every running process and their parents, read this run. */
  busy: ReadonlySet<string>;
  threads: ReadonlyMap<string, Thread> | undefined;
  /** `performance.now()` by which every git call must be done; checkouts left are `unchecked`. */
  gitDeadline?: number;
  /** What git said in earlier runs; left out, git answers for every checkout. */
  facts?: Facts;
}

const unpushedKey = (common: string) => `worktrees:unpushed:${common}`;

/**
 * Verdicts for many places at once. Liveness and status are fresh. Only per-HEAD reachability is
 * reused: the index and directory stamps don't observe edits to tracked files in place.
 */
async function assess(
  seen: readonly Seen[],
  ctx: Context,
  options: AssessOptions,
): Promise<Assessment[]> {
  const now = Date.now();
  const gate = limiter();
  const { busy, threads, facts } = options;
  const t3Root = physicalPath(join(ctx.home, ".t3", "worktrees"));
  const isT3 = (place: Place) => t3Root !== undefined && place.path.startsWith(t3Root + sep);

  const states: State[] = seen.map((s) => {
    const state: State = { seen: s, evidence: [] };
    if (busy.has(s.place.path)) {
      state.verdict = "live";
      state.evidence.push("A running process works inside it.");
    } else if (now - s.touched < LIVE_MS) {
      state.verdict = "live";
      state.evidence.push(`It changed ${age(s.touched, now)} ago.`);
    } else if (s.git !== undefined) state.asksGit = true;
    return state;
  });

  const deadline = options.gitDeadline ?? Infinity;
  const pending = states.filter((s) => s.asksGit);
  const statuses = new Map<State, Promise<Status>>();
  const startStatus = (state: State) => {
    if (!statuses.has(state)) statuses.set(state, status(state.seen, ctx, gate, deadline));
  };
  await Promise.all(
    [...Map.groupBy(pending, (s) => s.seen.git!.common).values()].map(async (group) => {
      try {
        await markUnpushed(group, ctx, gate, deadline, facts, startStatus);
        for (const state of group) if (state.verdict === undefined) startStatus(state);
      } catch (error) {
        for (const state of group) {
          state.verdict ??= "unchecked";
          state.evidence.push(unlisted(error));
        }
      }
    }),
  );
  for (const [s, answer] of await Promise.all(
    Array.from(statuses, async ([state, result]) => [state, await result] as const),
  )) {
    if (s.verdict !== undefined) continue;
    if (answer.verdict !== undefined) s.verdict = answer.verdict;
    s.evidence.push(...answer.evidence);
  }
  return states.map(({ seen: s, evidence, verdict }) => {
    const { place, git, gitIssue, touched } = s;
    const thread = threads?.get(place.path);
    if (place.kind === "leftover") {
      evidence.unshift("It isn't a git checkout.");
      if (verdict === undefined) {
        verdict = place.agentFile && now - touched > STALE_MS ? "orphan" : "ask";
        evidence.push(
          verdict === "orphan"
            ? `This file in an agent root hasn't changed for ${age(touched, now)}.`
            : "There isn't enough evidence to remove this path.",
        );
      }
    } else if (gitIssue !== undefined) {
      verdict ??= gitIssue.missingGitdir ? "orphan" : "ask";
      evidence.push(gitIssue.reason);
    }
    if (thread?.deletedAt) evidence.push(`Its T3 Code thread "${thread.title}" was deleted.`);
    else if (thread?.archivedAt) evidence.push(`Its T3 Code thread "${thread.title}" is archived.`);
    else if (thread !== undefined) {
      evidence.push(`Its T3 Code thread "${thread.title}" is still open.`);
      if (verdict === undefined || verdict === "orphan") verdict = "ask";
    } else if (isT3(place) && threads === undefined) {
      evidence.push("Its T3 Code thread state couldn't be verified.");
      if (verdict === undefined || verdict === "orphan") verdict = "ask";
    }
    if (verdict === undefined && git?.locked) {
      verdict = "ask";
      evidence.push("git has it locked, so someone asked to keep it.");
    }
    if (verdict === undefined) {
      verdict = "safe";
      evidence.push(`Clean, pushed and untouched for ${age(touched, now)}.`);
    }
    return {
      verdict,
      evidence,
      command: commandFor(place, git, verdict),
      what: describe(s),
      lastUsed: touched > 0 ? new Date(touched) : null,
    };
  });
}

/** The order entries go to the walker when no earlier size ranks them: likeliest deletions first. */
const walkOrder: Record<Verdict, number> = {
  orphan: 0,
  safe: 1,
  ask: 2,
  unchecked: 3,
  unsaved: 4,
  live: 5,
};

export const worktrees = defineSource({
  id: "worktrees",
  description:
    "Worktrees of T3 Code, Claude Code, Codex, Conductor, Cursor and --root, what agents leave next to them, and T3 Code's database.",
  platforms: ["linux", "darwin"],
  detect: (ctx) => ctx.roots.length > 0 || agentRoots(ctx, []).length > 0,
  async entries(ctx: SourceContext): Promise<Found[]> {
    const start = performance.now();
    const end = ctx.deadline ?? Infinity;
    const t3 = physicalPath(join(ctx.home, ".t3", "worktrees")) !== undefined;
    const env = { CODEX_HOME: ctx.env.CODEX_HOME, CLAUDE_CONFIG_DIR: ctx.env.CLAUDE_CONFIG_DIR };
    const [found, busy] = await Promise.all([
      discover(
        { home: ctx.home, env, roots: ctx.roots, threads: t3 },
        start + (end - start) * DISCOVERY_SHARE,
      ),
      busyDirs(ctx.platform, ctx.signal),
    ]);
    if (!found.complete) ctx.reportTimeout?.();
    const unread = found.places.filter((place) => !found.seen.has(place.path));
    const now = performance.now();
    // git gets half of what's left; the walker sizes entries in the rest.
    const assessed = await assess([...found.seen.values()], ctx, {
      busy,
      threads: found.threads,
      gitDeadline: now + (end - now) / 2,
      ...(ctx.facts === undefined ? {} : { facts: ctx.facts }),
    });
    const entries = [...found.seen.values()]
      .map((s, i) => ({ s, a: assessed[i]! }))
      .sort((x, y) => walkOrder[x.a.verdict] - walkOrder[y.a.verdict])
      .map(({ s, a }): Found => ({
        what: a.what,
        path: s.place.path,
        verdict: a.verdict,
        evidence: a.evidence,
        command: a.command,
        lastUsed: a.lastUsed,
        stamp: s.sizeStamp,
      }));
    for (const place of unread) {
      const live = busy.has(place.path);
      entries.push({
        what: `${place.kind === "leftover" ? "path" : place.kind} in ${place.agent}'s worktrees`,
        path: place.path,
        verdict: live ? "live" : "unchecked",
        evidence: [
          live
            ? "A running process works inside it."
            : "The budget ran out before whatfrees read it.",
        ],
        command: ["whatfrees", "check", place.path],
        lastUsed: null,
        // Matches no earlier run, so the walker measures it again or reports its last size as old.
        stamp: `unread:${performance.timeOrigin}`,
      });
    }
    if (found.database !== undefined)
      entries.push({
        key: "t3-database",
        what: "T3 Code's database",
        path: found.database,
        verdict: "ask",
        evidence: [
          "T3 Code keeps every thread in it and has it open while it runs; deleting it loses them all.",
          "T3 Code gives space back only when it compacts the database itself.",
        ],
        command: ["whatfrees", "check", found.database],
        lastUsed: null,
      });
    return entries;
  },
});

/** Re-runs the liveness and unsaved checks on one path, right before an agent deletes it. */
export async function checkPath(
  path: string,
  ctx: Context,
): Promise<{ verdict: Verdict; evidence: string[] }> {
  const st = lstat(path);
  if (st === undefined) return { verdict: "unchecked", evidence: ["The path doesn't exist."] };
  const physical = st.isSymbolicLink() ? physicalPath(dirname(path)) : physicalPath(path);
  if (physical === undefined)
    return { verdict: "unchecked", evidence: ["The physical path couldn't be verified."] };
  path = st.isSymbolicLink() ? join(physical, basename(path)) : physical;
  const dotgit = st.isDirectory() ? lstat(join(path, ".git")) : undefined;
  const kind = dotgit === undefined ? "leftover" : dotgit.isDirectory() ? "clone" : "worktree";
  const busy = await busyDirs(ctx.platform, ctx.signal);
  if (kind === "leftover" && st.isDirectory() && groupsCheckouts(path))
    return busy.has(path)
      ? { verdict: "live", evidence: ["A running process works inside it."] }
      : { verdict: "ask", evidence: ["It holds git checkouts; check each one instead."] };
  const parent = dirname(path);
  const agentFile =
    st.isFile() &&
    lstat(join(parent, ".git")) === undefined &&
    agentRoots(ctx, []).some(
      ({ dir }) => dir === parent || (dir === dirname(parent) && groupsCheckouts(parent)),
    );
  const t3Root = physicalPath(join(ctx.home, ".t3", "worktrees"));
  const database = t3Database(ctx.home);
  const threads =
    t3Root !== undefined && path.startsWith(t3Root + sep) && database !== undefined
      ? await t3Threads(database)
      : undefined;
  const [a] = await assess([see({ path, agent: "whatfrees check", kind, agentFile })], ctx, {
    busy,
    threads,
  });
  return { verdict: a!.verdict, evidence: a!.evidence };
}
