// Agent worktrees and what agents leave next to them. Git and the agents' own records answer
// first: a checkout is `live` when a process works in it or it changed in the last day, `unsaved`
// when it holds work no remote has, `orphan` when its repository forgot it, and `safe` otherwise.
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
  stampOf,
  t3Database,
  t3Threads,
  type Git,
  type Place,
  type Seen,
  type Thread,
} from "./agent-roots.ts";
import { busyDirs, limiter, run } from "./process.ts";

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
}

interface State {
  seen: Seen;
  evidence: string[];
  verdict?: Verdict;
  /** Waits for git: not live, and no earlier run's answer still holds. */
  asksGit?: boolean;
  /** `Date.now()` when git status answered, in this run or an earlier one. */
  statusAt?: number;
}

/** What git said about a place, kept while its `gitStamp` holds. */
interface GitFacts {
  verdict?: Verdict;
  evidence: string[];
  /** `Date.now()` when git answered. */
  at: number;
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

/** Runs git under the gate, killed at `until` (a `performance.now()` time) or after `timeoutMs`. */
function git(
  cwd: string,
  args: readonly string[],
  ctx: Context,
  gate: Gate,
  until: number,
  { input, timeoutMs = GIT_TIMEOUT_MS }: { input?: string; timeoutMs?: number } = {},
): Promise<string> {
  return gate(() => {
    const left = Math.floor(Math.min(timeoutMs, until - performance.now()));
    if (left <= 0) return Promise.reject(new Error("the budget ran out"));
    return run("git", ["-C", cwd, "-c", "core.fsmonitor=false", ...args], {
      timeoutMs: left,
      // No optional locks: `git status` would otherwise refresh and rewrite the checkout's index.
      env: { ...ctx.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      ...(input === undefined ? {} : { input }),
    });
  });
}

/**
 * Marks every checkout of one repository whose work no remote has: a stash made on its branch, a
 * HEAD no remote branch reaches, or, for a clone, any local branch ahead of the remotes. One
 * `rev-list` answers for all the repository's HEADs: it prints a HEAD exactly when it is unpushed.
 * Its answer per HEAD is kept while the remote refs hold, so it asks only about HEADs that moved.
 */
async function markUnpushed(
  group: State[],
  ctx: Context,
  gate: Gate,
  until: number,
  facts: Facts | undefined,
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
  const remotes = join(common, "refs", "remotes");
  const stamp = ["FETCH_HEAD", "packed-refs", "refs/remotes"]
    .map((file) => stampOf(join(common, file)))
    .concat(list(remotes).map((remote) => stampOf(join(remotes, remote))))
    .join("|");
  const key = unpushedKey(common);
  // HEAD id → whether no remote branch reaches it.
  // SAFETY: this function is the only writer of facts under this key.
  const stored = facts?.fact(key, stamp) as Record<string, boolean> | undefined;
  const known = new Map(Object.entries(stored ?? {}));
  const asked = worktreeIds.filter((id) => !known.has(id));
  if (asked.length > 0) {
    const listed = await git(
      main,
      ["rev-list", "--ignore-missing", ...asked, "--not", "--remotes"],
      ctx,
      gate,
      until,
      { timeoutMs: REV_LIST_TIMEOUT_MS },
    );
    const printed = new Set(listed.split("\n"));
    for (const id of asked) known.set(id, printed.has(id));
    facts?.setFact(key, stamp, Object.fromEntries(known));
  }
  for (const s of group) {
    const id = ids.get(s.seen.git!.head);
    const kind = s.seen.place.kind;
    if (id === undefined) {
      s.verdict ??= "unchecked";
      s.evidence.push("git couldn't resolve its HEAD.");
    } else if (kind === "worktree" && known.get(id) === true) {
      s.verdict = "unsaved";
      s.evidence.push(
        `Its HEAD ${id.slice(0, 7)} is on no remote branch; if it was squash-merged, its pull request says so.`,
      );
    } else if (kind === "clone" && s.verdict === undefined) {
      // A clone takes its local branches with it, not only HEAD.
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
        s.evidence.push(`${count} commits on its HEAD or local branches are on no remote branch.`);
      }
      const linked = list(join(common, "worktrees")).length;
      if (linked > 0) {
        s.verdict ??= "ask";
        s.evidence.push(`${linked} worktrees elsewhere use its repository and would break.`);
      }
    }
  }
}

/** What `git status` said about a checkout, kept while its `statusStamp` holds. */
interface Status {
  verdict?: Verdict;
  evidence: string[];
  /** `Date.now()` when git answered. */
  at: number;
}

async function status(seen: Seen, ctx: Context, gate: Gate, until: number): Promise<Status> {
  const path = seen.place.path;
  const result: Status = { evidence: [], at: Date.now() };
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
      performance.now() >= until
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
 * The command for a verdict. A deletable verdict may rest on what git said in an earlier run, so
 * its command re-checks the path first and stops unless it is still deletable.
 */
function commandFor(place: Place, git: Git | undefined, verdict: Verdict): Argv {
  const check = ["whatfrees", "check", place.path] as const;
  if (verdict === "safe" && place.kind === "worktree" && git !== undefined)
    // No --force; Git can still refuse a worktree that gained ignored files since.
    return [...check, "&&", "git", "-C", git.main, "worktree", "remove", place.path];
  if (verdict === "safe" || verdict === "orphan")
    return [...check, "&&", "rm", "-rf", "--", place.path];
  return check;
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

const factKey = (path: string) => `worktrees:git:${path}`;
const statusKey = (path: string) => `worktrees:status:${path}`;
const unpushedKey = (common: string) => `worktrees:unpushed:${common}`;

/**
 * Verdicts for many places at once. Liveness comes from this run's process list and mtimes; git's
 * answers come from an earlier run while the place's git stamp holds, otherwise from one
 * `rev-list` per repository and `git status`, the slow part, where nothing cheaper decided. A
 * fetch in the repository moves the git stamp but not the status stamp, so it costs one
 * `rev-list` and no `git status`.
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
    } else if (s.git !== undefined) {
      // SAFETY: only `assess` stores facts under `factKey`, and always as GitFacts.
      const known =
        s.gitStamp === undefined
          ? undefined
          : (facts?.fact(factKey(s.place.path), s.gitStamp) as GitFacts | undefined);
      if (known === undefined) state.asksGit = true;
      else {
        if (known.verdict !== undefined) state.verdict = known.verdict;
        state.evidence.push(
          ...known.evidence,
          `git answered ${age(known.at, now)} ago, and its HEAD, index and remotes haven't changed since.`,
        );
      }
    }
    return state;
  });

  // Each repository's checkouts go to git status as soon as its rev-list has answered, so the
  // slow statuses start while other repositories are still being asked.
  const deadline = options.gitDeadline ?? Infinity;
  const pending = states.filter((s) => s.asksGit);
  await Promise.all(
    [...Map.groupBy(pending, (s) => s.seen.git!.common).values()].map(async (group) => {
      try {
        await markUnpushed(group, ctx, gate, deadline, facts);
      } catch (error) {
        for (const s of group) {
          s.verdict ??= "unchecked";
          s.evidence.push(
            performance.now() >= deadline
              ? "The budget ran out before git listed its unpushed commits."
              : `git couldn't list its unpushed commits (${(error as Error).message}).`,
          );
        }
      }
      await Promise.all(
        group
          .filter((s) => s.verdict === undefined)
          .map(async (s) => {
            const { path } = s.seen.place;
            const stamp = s.seen.statusStamp!;
            // SAFETY: only `assess` stores facts under `statusKey`, and always as a Status.
            const known = facts?.fact(statusKey(path), stamp) as Status | undefined;
            const answer = known ?? (await status(s.seen, ctx, gate, deadline));
            if (known === undefined && answer.verdict !== "unchecked")
              facts?.setFact(statusKey(path), stamp, answer);
            if (answer.verdict !== undefined) s.verdict = answer.verdict;
            s.evidence.push(...answer.evidence);
            s.statusAt = answer.at;
          }),
      );
    }),
  );
  for (const s of pending) {
    // The oldest answer dates the whole: a status kept from an earlier run is as old as it is.
    const at = Math.min(now, s.statusAt ?? now);
    if (s.verdict !== "unchecked" && s.seen.gitStamp !== undefined)
      facts?.setFact(factKey(s.seen.place.path), s.seen.gitStamp, {
        ...(s.verdict === undefined ? {} : { verdict: s.verdict }),
        evidence: [...s.evidence],
        at,
      } satisfies GitFacts);
    if (at < now)
      s.evidence.push(
        `git status answered ${age(at, now)} ago, and its HEAD and index haven't changed since.`,
      );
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
