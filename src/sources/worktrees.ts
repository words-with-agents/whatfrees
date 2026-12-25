// Agent worktrees and what agents leave next to them. Git and the agents' own records answer
// first: a checkout is `live` when a process works in it or it changed in the last day, `unsaved`
// when it holds work no remote has, `orphan` when its repository forgot it, and `safe` otherwise.
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import type { Argv } from "../command.ts";
import { by } from "../deadline.ts";
import type { Entry, Verdict } from "../schema.ts";
import {
  ago,
  defineSource,
  type Facts,
  type Found,
  type Platform,
  type Recorded,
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
  hostSites,
  readHostThreads,
  type ClaudeFolders,
  type Git,
  type Place,
  type Listing,
  type Probes,
  type Seen,
  type HostSite,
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
/** How long a remote gets to list its pull request heads; past it the HEAD stays unsaved. */
const PULL_TIMEOUT_MS = 1500;
/**
 * The share of the budget discovery may take once its threads are up: a warm run reads every
 * place in it, and a slow disk stops it there, leaving the rest to git.
 */
const DISCOVERY_SHARE = 0.55;
/** Share a listing still going may take, and the most that starting the threads moves the deadline. */
const LISTING_SHARE = 0.8;
/**
 * The share of the budget a host's threads may take: they're read from the start, beside
 * discovery, and are needed only once git has answered, at about this share.
 */
const THREADS_SHARE = 0.7;
/**
 * How long before the owners' deadline the source stops waiting on what it started: a git or
 * thread reader killed at its timeout ends only when its read returns, and the runner drops a
 * source that answers late, with every place it listed.
 */
const SETTLE_MS = 50;
/**
 * A `git status` the budget stopped is asked again only when the checkout's folder, index or HEAD
 * moves, when a run gives git at least twice the time it ran for, or once this long has passed.
 * Retrying it at the same budget would only time out again and hold back every checkout behind it.
 */
const SLOW_RETRY_MS = DAY;

interface Context {
  platform: Platform;
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
  reportTimeout?: () => void;
  /** Don't ask the remotes whether an unpushed HEAD is a pull request's head. */
  offline?: boolean;
}

interface State {
  seen: Seen;
  evidence: string[];
  verdict?: Verdict;
  /** Waits for fresh git checks because liveness didn't decide it. */
  asksGit?: boolean;
  /** The budget ran out before git answered for it. */
  outOfTime?: boolean;
  /** `Date.now()` of the clean `git status` an earlier run got, reused because nothing moved since. */
  cleanAt?: number;
}

export interface Assessment {
  verdict: Verdict;
  /** `unchecked` because the budget ran out before git answered. */
  outOfTime: boolean;
  evidence: string[];
  command: Argv;
  what: string;
  lastUsed: Date | null;
  /** When the clean `git status` a `safe` verdict rests on ran, in an earlier run. */
  checkedAt?: Date;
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

class GitBudgetSpent extends Error {
  /** How long git ran before the budget stopped it; 0 when it never started. */
  ranMs = 0;
}

/**
 * Runs git under the gate, killed at `until` (a `performance.now()` time) or after `timeoutMs`.
 * `first` calls go ahead of the queue: one answers for every checkout of a repository.
 */
function git(
  cwd: string,
  args: readonly string[],
  ctx: Context,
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
        env: { ...ctx.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", LC_ALL: "C" },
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

const ranOut = (error: unknown) => error instanceof GitBudgetSpent;

/** Why a checkout's unpushed commits are unknown: the budget, or what git said. */
function unlisted(error: unknown): string {
  // SAFETY: git() and the fact reads only throw Error instances.
  return error instanceof GitBudgetSpent
    ? "The budget ran out before git listed its unpushed commits."
    : `git couldn't list its unpushed commits (${(error as Error).message}).`;
}

/** A pull request whose head is a commit: the remote keeps it under that ref, merged, closed or open. */
interface Pull {
  remote: string;
  ref: string;
}

const pullKey = (url: string, id: string) => `worktrees:pull:${url}:${id}`;

/** `refs/pull/12/head` as `pull request #12`, `refs/merge-requests/3/head` as `merge request !3`. */
function pullName(ref: string): string {
  const [, kind, n] = ref.split("/");
  return kind === "pull" ? `pull request #${n}` : `merge request !${n}`;
}

/**
 * Which of `wanted` are the head of a pull request on one of the repository's remotes. A squash
 * merge leaves a worktree's HEAD on no remote branch, but GitHub keeps `refs/pull/<n>/head` and
 * GitLab `refs/merge-requests/<n>/head` after the merge, and after the branch is deleted. Only an
 * exact match counts. Every remote is asked, so a fork's upstream answers too, without prompts
 * and within `PULL_TIMEOUT_MS`. A match is kept for later runs: a remote doesn't move a pull
 * request's head back. A miss isn't: the pull request may come later.
 */
async function pullHeads(
  main: string,
  wanted: readonly string[],
  ctx: Context,
  gate: Gate,
  until: number,
  facts: Facts | undefined,
): Promise<{ found: Map<string, Pull>; asked: string[]; failed: string[] }> {
  const found = new Map<string, Pull>();
  const asked: string[] = [];
  const failed: string[] = [];
  let config = "";
  try {
    config = await git(main, ["config", "--get-regexp", "^remote\\..*\\.url$"], ctx, gate, until, {
      first: true,
    });
  } catch {
    // No remote at all: git exits 1 and there's nobody to ask.
  }
  const remotes = new Map<string, string>();
  for (const line of config.split("\n")) {
    const match = /^remote\.(.+)\.url (.+)$/.exec(line);
    if (match && !remotes.has(match[2]!)) remotes.set(match[2]!, match[1]!);
  }
  for (const [url, remote] of remotes)
    for (const id of wanted) {
      // SAFETY: this function is the only writer of facts under this key.
      const ref = facts?.fact(pullKey(url, id), id) as string | undefined;
      if (ref !== undefined && !found.has(id)) found.set(id, { remote, ref });
    }
  if (wanted.every((id) => found.has(id))) return { found, asked, failed };
  const missing = new Set(wanted.filter((id) => !found.has(id)));
  await Promise.all(
    Array.from(remotes, async ([url, remote]) => {
      try {
        // Outside the gate: the wait is the network's, and it would hold back every git status.
        const left = Math.floor(Math.min(PULL_TIMEOUT_MS, until - performance.now()));
        if (left <= 0) throw new GitBudgetSpent();
        const out = await run(
          "git",
          [
            "-C",
            main,
            "-c",
            "credential.interactive=never",
            "ls-remote",
            url,
            "refs/pull/*/head",
            "refs/merge-requests/*/head",
          ],
          {
            timeoutMs: left,
            env: {
              ...ctx.env,
              GIT_NO_LAZY_FETCH: "1",
              GIT_TERMINAL_PROMPT: "0",
              GIT_ASKPASS: "true",
              GIT_SSH_COMMAND: `${ctx.env.GIT_SSH_COMMAND ?? "ssh"} -o BatchMode=yes`,
              LC_ALL: "C",
            },
            ...(ctx.signal ? { signal: ctx.signal } : {}),
          },
        );
        asked.push(remote);
        for (const line of out.split("\n")) {
          const [id, ref] = line.split("\t");
          if (id === undefined || ref === undefined || !missing.has(id) || found.has(id)) continue;
          found.set(id, { remote, ref });
          facts?.setFact(pullKey(url, id), id, ref);
        }
      } catch {
        failed.push(remote);
      }
    }),
  );
  return { found, asked, failed };
}

/**
 * Marks every checkout of one repository whose work no remote has: a stash made on its branch, a
 * HEAD no remote branch reaches, or, for a clone, any local branch ahead of the remotes. One
 * `rev-list` answers for all the repository's HEADs: it prints a HEAD exactly when it is unpushed.
 * A HEAD that is a remote branch's tip needs no walk. With `facts`, an earlier answer for a HEAD
 * is reused while the remote tips, the shallow boundary and the grafts are exactly as they were:
 * whether a commit reaches another is fixed by the commit graph, and only those change it. Replace
 * refs could too, so the walk ignores them; a remote never sees them either.
 */
async function markUnpushed(
  group: State[],
  ctx: Context,
  gate: Gate,
  until: number,
  startStatus: (state: State) => void,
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
      first: true,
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
  let enumerated = false;
  if (worktreeIds.length > 0) {
    try {
      const out = await git(
        main,
        ["for-each-ref", "--format=%(objectname)", "refs/remotes/"],
        ctx,
        gate,
        until,
        { first: true },
      );
      for (const id of out.split("\n")) if (sha.test(id)) tips.add(id);
      enumerated = true;
    } catch {
      // If Git couldn't enumerate the tips, try the walk without the shortcut.
    }
  }
  const stamp = enumerated && facts !== undefined ? reachStamp(common, tips) : undefined;
  // SAFETY: this function is the only writer of facts under this key.
  const known = stamp && (facts!.fact(reachKey(common), stamp) as Reach | undefined);
  const pushedHeads = new Set(known ? known.pushed : []);
  const unpushedHeads = new Set(known ? known.unpushed : []);
  const answered = (id: string) => tips.has(id) || pushedHeads.has(id) || unpushedHeads.has(id);
  const asked = worktreeIds.filter((id) => !answered(id));
  const batch =
    asked.length === 0
      ? undefined
      : git(
          main,
          enumerated
            ? ["-c", "core.useReplaceRefs=false", "rev-list", "--ignore-missing", "--stdin"]
            : ["rev-list", "--ignore-missing", "--stdin", "--not", "--remotes"],
          ctx,
          gate,
          until,
          {
            input: `${[...asked, ...Array.from(tips, (id) => `^${id}`)].join("\n")}\n`,
            timeoutMs: REV_LIST_TIMEOUT_MS,
            first: true,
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
        (tips.has(id) || pushedHeads.has(id))
      )
        startStatus(state);
    }
  }
  // Why git couldn't answer for the HEADs it was asked about; the tips stand without it.
  let failed: string | undefined;
  if (batch !== undefined) {
    try {
      const listed = new Set((await batch).split("\n"));
      for (const id of asked) (listed.has(id) ? unpushedHeads : pushedHeads).add(id);
    } catch (error) {
      failed = unlisted(error);
      if (ranOut(error)) for (const s of group) s.outOfTime = true;
    }
  }
  if (stamp !== undefined && failed === undefined) {
    const heads = new Set(worktreeIds);
    facts!.setFact(reachKey(common), stamp, {
      pushed: [...pushedHeads].filter((id) => heads.has(id)).sort(),
      unpushed: [...unpushedHeads].filter((id) => heads.has(id)).sort(),
    } satisfies Reach);
  }
  const wanted = worktreeIds.filter((id) => unpushedHeads.has(id));
  const pulls =
    wanted.length === 0 || ctx.offline
      ? undefined
      : await pullHeads(main, wanted, ctx, gate, until, facts);
  for (const s of group) {
    const id = ids.get(s.seen.git!.head);
    const kind = s.seen.place.kind;
    if (id === undefined) {
      s.verdict ??= "unchecked";
      s.evidence.push("git couldn't resolve its HEAD.");
    } else if (kind === "worktree" && failed !== undefined && !answered(id)) {
      s.verdict ??= "unchecked";
      s.evidence.push(failed);
    } else if (kind === "worktree" && unpushedHeads.has(id)) {
      const pull = pulls?.found.get(id);
      const head = `Its HEAD ${id.slice(0, 7)} is on no remote branch`;
      if (pull !== undefined)
        s.evidence.push(
          `${head}, but ${pull.remote} keeps it as the head of ${pullName(pull.ref)}, merged or not.`,
        );
      else {
        s.verdict = "unsaved";
        s.evidence.push(
          pulls === undefined
            ? `${head}; --offline didn't ask the remotes for their pull requests.`
            : pulls.failed.length > 0
              ? `${head}, and ${pulls.failed.join(", ")} didn't answer for ${pulls.failed.length === 1 ? "its" : "their"} pull requests.`
              : pulls.asked.length > 0
                ? `${head} and is no pull request's head on ${pulls.asked.join(", ")}.`
                : `${head}, and the repository has no remote.`,
        );
      }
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
        if (ranOut(error)) s.outOfTime = true;
      }
      const linked = list(join(common, "worktrees")).length;
      if (linked > 0) {
        s.verdict ??= "ask";
        s.evidence.push(`${linked} worktrees elsewhere use its repository and would break.`);
      }
    }
  }
}

/** Which worktree HEADs of a repository `rev-list` found on no remote branch, and which it found on one. */
interface Reach {
  pushed: string[];
  unpushed: string[];
}

const reachKey = (common: string) => `worktrees:reach:${common}`;

/** What reachability rests on besides the commits themselves: the remote tips, the shallow boundary and the grafts. */
function reachStamp(common: string, tips: ReadonlySet<string>): string {
  const file = (name: string) => {
    const st = statSync(join(common, name), { throwIfNoEntry: false });
    return st === undefined ? "-" : `${st.dev}:${st.ino}:${st.ctimeMs}:${st.mtimeMs}:${st.size}`;
  };
  const hash = createHash("sha1");
  for (const tip of [...tips].sort()) hash.update(tip);
  return `${hash.digest("hex")}:${file("shallow")}:${file(join("info", "grafts"))}`;
}

/** What a fresh `git status` and the checkout's index say. */
interface Status {
  verdict?: Verdict;
  evidence: string[];
  outOfTime?: boolean;
  /** How long git ran before the budget stopped it. */
  ranMs?: number;
  /** `Date.now()` of the clean answer, when it came from an earlier run. */
  cleanAt?: number;
}

/** A `git status` answer kept for the next runs, valid while the checkout's stamp holds. */
interface KeptStatus {
  verdict?: Verdict;
  evidence: string[];
  /** `Date.now()` when git answered. */
  at: number;
}

const statusKey = (path: string) => `worktrees:git-status:${path}`;

/** A `git status` the budget stopped, kept under the checkout's stamp. */
interface SlowStatus {
  /** `Date.now()` when it was stopped. */
  at: number;
  /** How long it had run. */
  ranMs: number;
}

const slowKey = (path: string) => `worktrees:slow-status:${path}`;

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
      let hasGitlinks =
        seen.git === undefined ? undefined : await indexHasGitlinks(seen.git, ctx.env);
      if (hasGitlinks === undefined) {
        operation = "git ls-files";
        const index = await git(path, ["ls-files", "--stage", "-z"], ctx, gate, until);
        hasGitlinks = /(?:^|\0)160000 /.test(index);
      }
      if (hasGitlinks) {
        result.verdict = "ask";
        result.evidence.push(
          "Its submodules may contain local files that git status didn't inspect.",
        );
      }
    }
  } catch (error) {
    statusError(result, operation, error);
  }
  return result;
}

function statusError(result: Status, operation: string, error: unknown): void {
  result.verdict = "unchecked";
  result.outOfTime = ranOut(error);
  if (error instanceof GitBudgetSpent && error.ranMs > 0) result.ranMs = error.ranMs;
  result.evidence.push(
    error instanceof GitBudgetSpent
      ? `The budget ran out before ${operation} answered.`
      : `${operation} failed (${error instanceof Error ? error.message : String(error)}).`,
  );
}

/**
 * Checks `<gitdir>/index` for any gitlink (`160000`) entry without spawning `git ls-files`.
 * Returns `false` only after validating every entry and optional extension up to the trailing
 * checksum; returns `undefined` for split (`link`), sparse (`sdir`), overridden, unrecognized,
 * or unreadable indexes so callers fall back to `git ls-files`.
 */
async function indexHasGitlinks(
  gitInfo: Git,
  env: Readonly<Record<string, string | undefined>>,
): Promise<boolean | undefined> {
  if (env.GIT_INDEX_FILE || env.GIT_DIR) return undefined;
  const hashLen =
    gitInfo.headId?.length === 64 ? 32 : gitInfo.headId?.length === 40 ? 20 : undefined;
  if (hashLen === undefined) return undefined;
  let buf: Buffer;
  try {
    buf = await readFile(join(gitInfo.gitdir, "index"));
  } catch {
    // Missing or unreadable index: let git ls-files decide or report the failure.
    return undefined;
  }
  const end = buf.length - hashLen;
  if (end < 12) return undefined;
  // "DIRC" signature (0x44495243).
  if (buf.readUInt32BE(0) !== 0x44495243) return undefined;
  const version = buf.readUInt32BE(4);
  if (version !== 2 && version !== 3 && version !== 4) return undefined;
  const count = buf.readUInt32BE(8);
  const fixedLen = 40 + hashLen + 2;
  let off = 12;
  let hasGitlink = false;
  for (let i = 0; i < count; i++) {
    const start = off;
    if (start + fixedLen > end) return undefined;
    const type = buf.readUInt32BE(start + 24) & 0o170000;
    if (type === 0o160000) hasGitlink = true;
    else if (type !== 0o100000 && type !== 0o120000) return undefined;
    const flags = buf.readUInt16BE(start + 40 + hashLen);
    const extended = (flags & 0x4000) !== 0;
    if (extended && version === 2) return undefined;
    off = start + fixedLen + (extended ? 2 : 0);
    if (off >= end) return undefined;
    if (version === 4) {
      // Prefix-compressed path: big-endian continuation varint followed by a NUL-terminated suffix.
      while ((buf[off++]! & 0x80) !== 0) if (off >= end) return undefined;
      const nul = buf.indexOf(0, off);
      if (nul === -1 || nul >= end) return undefined;
      off = nul + 1;
    } else {
      const nameLen = flags & 0x0fff;
      const nul = nameLen < 0x0fff ? off + nameLen : buf.indexOf(0, off);
      if (nul <= off || nul >= end || buf[nul] !== 0) return undefined;
      if (nameLen === 0x0fff && nul - off < 0x0fff) return undefined;
      // v2/v3 entries are padded with 1-8 NUL bytes to an 8-byte boundary from entry start.
      off = start + ((nul - start + 8) & ~7);
      if (off > end) return undefined;
    }
  }
  while (off < end) {
    if (off + 8 > end) return undefined;
    // Per gitformat-index(5), A-Z signatures are optional and cannot hide entries; lowercase
    // mandatory extensions (`link` split-index, `sdir` sparse-index) require git to interpret.
    const first = buf[off]!;
    if (first < 0x41 || first > 0x5a) return undefined;
    for (let j = 1; j < 4; j++) {
      const byte = buf[off + j]!;
      if (byte < 0x20 || byte > 0x7e) return undefined;
    }
    const size = buf.readUInt32BE(off + 4);
    off += 8 + size;
    if (off > end) return undefined;
  }
  return hasGitlink;
}

/**
 * `git worktree remove` refuses a gitdir with `modules` unless forced (`validate_no_submodules` in
 * git's `builtin/worktree.c`), and `git status` doesn't list every file in a gitlink's folder.
 */
async function submoduleData(
  seen: Seen,
  gitInfo: Git,
  ctx: Context,
  gate: Gate,
  until: number,
  facts: Facts | undefined,
): Promise<string | undefined> {
  if (statSync(join(gitInfo.gitdir, "modules"), { throwIfNoEntry: false })?.isDirectory())
    return "Its gitdir keeps submodule repositories, so git worktree remove refuses it without --force.";
  const {
    place: { path },
    sizeStamp,
  } = seen;
  const key = `worktrees:gitlinks:${path}`;
  // SAFETY: this function is the only writer of facts under this key.
  let gitlinks = facts?.fact(key, sizeStamp) as string[] | undefined;
  if (gitlinks === undefined) {
    if ((await indexHasGitlinks(gitInfo, ctx.env)) === false) {
      gitlinks = [];
    } else {
      const index = await git(path, ["ls-files", "--stage", "-t", "-z"], ctx, gate, until);
      gitlinks = index.split("\0").filter((record) => record.startsWith("160000 ", 2));
    }
    facts?.setFact(key, sizeStamp, gitlinks);
  }
  for (const record of gitlinks) {
    const name = record.slice(record.indexOf("\t") + 1);
    // git's output is decoded as UTF-8, so a name with other bytes points somewhere else.
    if (name.includes("�"))
      return `Its submodule path ${name} isn't valid UTF-8, so what it holds is unknown.`;
    const folder = join(path, name);
    const st = lstat(folder);
    // `S`: a sparse checkout left it out.
    if (st === undefined && record.startsWith("S ")) continue;
    if (st === undefined || !st.isDirectory())
      return `Its submodule path ${name} isn't a folder, so what it holds is unknown.`;
    let unlisted = false;
    const names = list(folder, () => {
      unlisted = true;
    });
    if (unlisted)
      return `Its submodule folder ${name} can't be listed, so what it holds is unknown.`;
    if (names.length > 0)
      return `Its submodule folder ${name} isn't empty, and git status doesn't list every file in it.`;
  }
  return undefined;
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
    // No --force; Git can still refuse a worktree that gained tracked changes or untracked files.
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
  /** Undefined when a host's threads weren't read; awaited only once git has answered. */
  threads:
    | ReadonlyMap<string, Thread>
    | undefined
    | Promise<ReadonlyMap<string, Thread> | undefined>;
  /** `performance.now()` by which every git call must be done; checkouts left are `unchecked`. */
  gitDeadline?: number;
  /** What git said in earlier runs; left out, git answers for every checkout. */
  facts?: Facts;
  /**
   * Bytes a place freed when last checked, so git checks the biggest first; undefined for a place
   * no run has checked, which goes before them all, since it has no record to show instead.
   */
  sizeOf?: (path: string) => number | undefined;
}

const PROBES = "worktrees:probes";
const LISTING = "worktrees:listing";
/**
 * Claude Code's worktree folders discovery met, with the roots that led there. Kept from every
 * run: a run that doesn't reach a repository still owes the records of its Claude Code worktrees.
 */
const CLAUDE = "worktrees:claude";

/** The folders of `known` that checkouts under one of `roots` led to. */
function claudeFolders(known: ClaudeFolders | undefined, roots: ReadonlySet<string>): string[] {
  return Object.entries(known ?? {}).flatMap(([dir, via]) =>
    via.some((root) => roots.has(root)) ? [dir] : [],
  );
}

function underWorktreeRoots(
  roots: Iterable<string>,
  databases: { has(path: string): boolean },
): (entry: Entry) => boolean {
  const dirs = [...roots].map((dir) => dir + sep);
  return ({ path }) =>
    path !== undefined && (databases.has(path) || dirs.some((dir) => path.startsWith(dir)));
}

/** The sites whose threads answer for the worktrees under them. */
const threadSites = (sites: readonly HostSite[]) =>
  sites.filter((site) => site.adapter.state !== undefined && site.worktrees !== undefined);

/**
 * Verdicts for many places at once. Liveness and reachability are always fresh. With `facts`,
 * `git status` is reused while the checkout's folder, index and HEAD hold. That stamp misses a
 * tracked file edited in place, so `whatfrees check`, which passes no facts, runs git status again
 * right before a delete.
 */
async function assess(
  seen: readonly Seen[],
  ctx: Context,
  options: AssessOptions,
): Promise<Assessment[]> {
  const now = Date.now();
  const gate = limiter();
  const { busy, facts } = options;
  const owners = threadSites(hostSites(ctx.home));
  const ownerOf = (place: Place) =>
    owners.find((site) => place.path.startsWith(site.worktrees + sep))?.adapter.host.name;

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
  const window = deadline - performance.now();
  // Places never checked first, then the biggest: git's gate is first come, first served, so when
  // the budget runs out what's left has a record to show and frees least.
  const sizeOf = options.sizeOf ?? (() => 0);
  const size = new Map(states.map((s) => [s, sizeOf(s.seen.place.path) ?? Number.MAX_VALUE]));
  const pending = states.filter((s) => s.asksGit).sort((a, b) => size.get(b)! - size.get(a)!);
  const statuses = new Map<State, Promise<Status>>();
  const startStatus = (state: State) => {
    if (statuses.has(state)) return;
    const { seen: s } = state;
    const inspectSubmodules = async (answer: Status): Promise<Status> => {
      if (answer.verdict !== undefined || s.place.kind !== "worktree" || s.git === undefined)
        return answer;
      try {
        const blocker = await submoduleData(s, s.git, ctx, gate, deadline, facts);
        if (blocker !== undefined) {
          return { verdict: "ask", evidence: [...answer.evidence, blocker] };
        }
      } catch (error) {
        statusError(answer, "The submodule check", error);
      }
      return answer;
    };
    // SAFETY: this function is the only writer of facts under this key.
    const hit = facts?.fact(statusKey(s.place.path), s.sizeStamp) as KeptStatus | undefined;
    if (hit !== undefined) {
      statuses.set(
        state,
        inspectSubmodules({
          ...(hit.verdict === undefined ? { cleanAt: hit.at } : { verdict: hit.verdict }),
          evidence: [
            ...hit.evidence,
            `git status ${hit.verdict === undefined ? "was clean" : "said so"} ${ago(hit.at, now)}; its folder, index and HEAD haven't changed since.`,
          ],
        }),
      );
      return;
    }
    // SAFETY: this function is the only writer of facts under this key.
    const slow = facts?.fact(slowKey(s.place.path), s.sizeStamp) as SlowStatus | undefined;
    if (slow !== undefined && now - slow.at < SLOW_RETRY_MS && window < slow.ranMs * 2) {
      statuses.set(
        state,
        Promise.resolve({
          verdict: "unchecked",
          evidence: [
            `git status ran ${(slow.ranMs / 1000).toFixed(1)} s without an answer on ${new Date(slow.at).toISOString()}, and its folder, index and HEAD haven't changed since; scans retry it with twice that time or after a day.`,
            `whatfrees check ${s.place.path} runs it again without a budget.`,
          ],
        }),
      );
      return;
    }
    const asked = status(s, ctx, gate, deadline).then((answer) => {
      if (answer.verdict !== "unchecked")
        facts?.setFact(statusKey(s.place.path), s.sizeStamp, {
          ...(answer.verdict === undefined ? {} : { verdict: answer.verdict }),
          evidence: answer.evidence,
          at: Date.now(),
        } satisfies KeptStatus);
      else if (answer.ranMs !== undefined)
        facts?.setFact(slowKey(s.place.path), s.sizeStamp, {
          at: Date.now(),
          ranMs: Math.round(answer.ranMs),
        } satisfies SlowStatus);
      return answer;
    });
    statuses.set(state, asked.then(inspectSubmodules));
  };
  await Promise.all(
    [...Map.groupBy(pending, (s) => s.seen.git!.common).values()].map(async (group) => {
      try {
        await markUnpushed(group, ctx, gate, deadline, startStatus, facts);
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
    if (answer.outOfTime) s.outOfTime = true;
    if (answer.cleanAt !== undefined) s.cleanAt = answer.cleanAt;
    s.evidence.push(...answer.evidence);
  }
  const threads = await options.threads;
  return states.map(({ seen: s, evidence, verdict, outOfTime, cleanAt }) => {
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
    const owner = ownerOf(place);
    if (thread?.deletedAt)
      evidence.push(`Its ${thread.host} thread "${thread.title}" was deleted.`);
    else if (thread?.archivedAt)
      evidence.push(`Its ${thread.host} thread "${thread.title}" is archived.`);
    else if (thread !== undefined) {
      evidence.push(`Its ${thread.host} thread "${thread.title}" is still open.`);
      if (verdict === undefined || verdict === "orphan") verdict = "ask";
    } else if (owner !== undefined && threads === undefined) {
      evidence.push(`Its ${owner} thread state couldn't be verified.`);
      if (verdict === undefined || verdict === "orphan") verdict = "ask";
    } else if (owner !== undefined && place.kind !== "leftover" && verdict !== "live")
      evidence.push(`No ${owner} thread names it, so git alone decides.`);
    if (verdict === undefined && git?.locked) {
      verdict = "ask";
      evidence.push("git has it locked, so someone asked to keep it.");
    }
    const checkedAt =
      verdict === undefined && cleanAt !== undefined ? new Date(cleanAt) : undefined;
    if (verdict === undefined) {
      verdict = "safe";
      evidence.push(
        checkedAt === undefined
          ? `Clean, pushed and untouched for ${age(touched, now)}.`
          : `Pushed and untouched for ${age(touched, now)}, and clean when git status last ran; whatfrees check runs it again right before a delete.`,
      );
    }
    return {
      verdict,
      outOfTime: verdict === "unchecked" && outOfTime === true,
      evidence,
      command: commandFor(place, git, verdict),
      what: describe(s),
      lastUsed: touched > 0 ? new Date(touched) : null,
      ...(checkedAt === undefined ? {} : { checkedAt }),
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

/** Inspect the older database and sidecars without offering to remove any of them. */
function legacyDatabase(site: HostSite, current: string, old: string): Found[] {
  const { id, name } = site.adapter.host;
  const live = lstat(current);
  const legacy = lstat(old);
  if (!live?.isFile() || !legacy?.isFile() || legacy.mtimeMs >= live.mtimeMs) return [];
  return ["", "-wal", "-shm"].flatMap((suffix): Found[] => {
    const path = `${old}${suffix}`;
    const st = suffix === "" ? legacy : lstat(path);
    if (!st?.isFile()) return [];
    return [
      {
        key: `${id}-database-superseded${suffix}`,
        what: `${name}'s legacy database${suffix === "" ? "" : ` (${suffix.slice(1)} file)`}`,
        path,
        verdict: "unchecked",
        evidence: [
          `A newer ${basename(current)} does not prove migration completed.`,
          `Keep the database and its sidecars together; use ${name} to verify whether it can remove them.`,
        ],
        command: ["ls", "-l", "--", path],
        lastUsed: st.mtime,
      },
    ];
  });
}

export const worktrees = defineSource({
  id: "worktrees",
  description:
    "Worktrees of Claude Code, Codex, Conductor, Cursor, the apps that start agents and --root, what agents leave next to them, and those apps' thread databases.",
  platforms: ["linux", "darwin"],
  detect: (ctx) => ctx.roots.length > 0 || agentRoots(ctx, []).length > 0,
  // A run with other `--root`s shows no records of places under the earlier ones. Claude Code's
  // worktrees sit in the repositories of checkouts under the roots, so the run covers the folders
  // that discovery, in this run or an earlier one, reached through its own roots. The folders are
  // read again on each call to pick up any folders found after replay scope was first needed.
  scope(ctx) {
    const roots = agentRoots(ctx, ctx.roots).map(({ dir }) => dir);
    const databases = new Set(hostSites(ctx.home).flatMap(({ database }) => database ?? []));
    const own = new Set(roots);
    let read: { fact: unknown; includes: (entry: Entry) => boolean } | undefined;
    return (entry) => {
      const fact = ctx.facts?.lastFact(CLAUDE);
      if (read === undefined || read.fact !== fact) {
        // SAFETY: this source is the only writer of facts under this key.
        const folders = claudeFolders(fact as ClaudeFolders | undefined, own);
        read = { fact, includes: underWorktreeRoots([...roots, ...folders], databases) };
      }
      return read.includes(entry);
    };
  },
  async entries(ctx: SourceContext): Promise<Found[]> {
    const start = performance.now();
    const end = ctx.deadline ?? Infinity;
    const owners = threadSites(hostSites(ctx.home));
    const databases = new Map(
      owners.flatMap((site) => (site.database ? [[site.database, site]] : [])),
    );
    // A host answers for its own worktrees, so its threads are asked first, under a deadline of
    // their own. A read that misses leaves that host's checkouts `ask`; no earlier read stands in.
    const threadsEnd = start + (end - start) * THREADS_SHARE;
    const threads =
      owners.length > 0
        ? by(readHostThreads(owners, threadsEnd), end - SETTLE_MS, undefined)
        : Promise.resolve(undefined);
    const env = { CODEX_HOME: ctx.env.CODEX_HOME, CLAUDE_CONFIG_DIR: ctx.env.CLAUDE_CONFIG_DIR };
    // SAFETY: this source is the only writer of facts under this key.
    const probes = ctx.facts?.lastFact(PROBES) as Probes | undefined;
    // SAFETY: as for PROBES.
    const listing = ctx.facts?.lastFact(LISTING) as Listing | undefined;
    // Places no run has read go first, then the ones read longest ago, so each run reads others.
    const rank = (path: string) => ctx.records?.last(path)?.checkedAt.getTime() ?? 0;
    const [found, busy] = await Promise.all([
      discover(
        {
          home: ctx.home,
          env,
          roots: ctx.roots,
          ...(probes ? { probes } : {}),
          ...(listing ? { listing } : {}),
        },
        start + (end - start) * DISCOVERY_SHARE,
        rank,
        start + (end - start) * LISTING_SHARE,
      ),
      busyDirs(ctx.platform, ctx.signal),
    ]);
    // A listing cut short keeps the earlier probes of the folders it didn't reach.
    ctx.facts?.setFact(PROBES, "1", found.complete ? found.probes : { ...probes, ...found.probes });
    ctx.facts?.setFact(
      LISTING,
      "1",
      found.complete ? found.listing : { ...listing, ...found.listing },
    );
    ctx.setPruningScope?.(
      underWorktreeRoots([...found.coveredRoots, ...found.claudeChecked], databases),
    );
    const scanned = found.complete ? found.coveredRoots : undefined;
    const updateFolders = (previous: unknown): ClaudeFolders => {
      const folders: ClaudeFolders = {};
      // SAFETY: this source is the only writer of facts under this key.
      for (const [dir, via] of Object.entries((previous as ClaudeFolders | undefined) ?? {})) {
        const remaining = via.filter((root) => !scanned?.has(root));
        if (remaining.length > 0) folders[dir] = remaining;
      }
      for (const [dir, via] of Object.entries(found.claude))
        folders[dir] = [
          ...new Set([...(Object.hasOwn(folders, dir) ? folders[dir]! : []), ...via]),
        ].sort();
      return folders;
    };
    if (ctx.facts?.updateFact) ctx.facts.updateFact(CLAUDE, "1", updateFolders);
    else ctx.facts?.setFact(CLAUDE, "1", updateFolders(ctx.facts.lastFact(CLAUDE)));
    const now = performance.now();
    // What an earlier run said about a place, for one the budget doesn't reach this time; a place
    // no run could decide is recorded `unchecked`, dated.
    const recorded = (path: string): Recorded | undefined => ctx.records?.last(path);
    // The runner dates a record's entry and makes `safe` `ask`; its command follows suit.
    const fromRecord = (
      place: Place,
      git: Git | undefined,
      { entry, checkedAt }: Recorded,
    ): Found => ({
      what: entry.what,
      path: place.path,
      verdict: entry.verdict,
      evidence: entry.evidence,
      command: commandFor(place, git, entry.verdict === "safe" ? "ask" : entry.verdict),
      lastUsed: entry.lastUsed === null ? null : new Date(entry.lastUsed),
      checkedAt,
    });
    // git gets half of what's left; the walker sizes entries in the rest. Places git hadn't
    // answered for by the owners' deadline go out as unread.
    const assessed = await by(
      assess([...found.seen.values()], ctx, {
        busy,
        threads,
        gitDeadline: now + (end - now) / 2,
        ...(ctx.facts === undefined ? {} : { facts: ctx.facts }),
        sizeOf: (path) => {
          const record = recorded(path);
          return record?.entry.verdict === "unchecked" ? undefined : record?.entry.bytes.frees;
        },
      }),
      end - SETTLE_MS,
      undefined,
    );
    if (!found.complete || assessed === undefined) ctx.reportTimeout?.();
    const read =
      assessed === undefined
        ? []
        : [...found.seen.values()].map((s, i) => ({ s, a: assessed[i]! }));
    const unread = found.places.filter(
      (place) => assessed === undefined || !found.seen.has(place.path),
    );
    const entries = read
      .sort((x, y) => walkOrder[x.a.verdict] - walkOrder[y.a.verdict])
      .map(({ s, a }): Found => {
        const record = a.outOfTime ? recorded(s.place.path) : undefined;
        if (record !== undefined)
          return { ...fromRecord(s.place, s.git, record), stamp: s.sizeStamp };
        return {
          what: a.what,
          path: s.place.path,
          verdict: a.verdict,
          evidence: a.evidence,
          command: a.command,
          lastUsed: a.lastUsed,
          stamp: s.sizeStamp,
          ...(a.checkedAt === undefined ? {} : { unchangedSince: a.checkedAt }),
        };
      });
    for (const place of unread) {
      const live = busy.has(place.path);
      const record = live ? undefined : recorded(place.path);
      // Matches no earlier run, so the walker measures it again or reports its last size as old.
      const stamp = `unread:${performance.timeOrigin}`;
      if (record !== undefined) {
        entries.push({ ...fromRecord(place, undefined, record), stamp });
        continue;
      }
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
        stamp,
      });
    }
    // A listing cut short leaves out places it never reached; their records stand in for them.
    if (!found.complete) {
      const listed = new Set(found.places.map((place) => place.path));
      for (const record of ctx.records?.all() ?? []) {
        const path = record.entry.path;
        if (path === undefined || listed.has(path) || databases.has(path)) continue;
        entries.push(
          busy.has(path)
            ? {
                what: record.entry.what,
                path,
                verdict: "live",
                evidence: ["A running process works inside it."],
                command: ["whatfrees", "check", path],
                lastUsed: null,
                stamp: `unread:${performance.timeOrigin}`,
              }
            : {
                what: record.entry.what,
                path,
                verdict: record.entry.verdict,
                evidence: record.entry.evidence,
                command: ["whatfrees", "check", path],
                lastUsed: record.entry.lastUsed === null ? null : new Date(record.entry.lastUsed),
                checkedAt: record.checkedAt,
                stamp: `unread:${performance.timeOrigin}`,
              },
        );
      }
    }
    // Cut before it listed a place, with no records to stand in, the source has no answer: a
    // host's database alone would keep it out of `skipped`.
    if (!found.listed && entries.length === 0) return [];
    for (const [database, site] of databases) {
      const { adapter } = site;
      const name = adapter.host.name;
      entries.push({
        key: `${adapter.host.id}-database`,
        what: `${name}'s database`,
        path: database,
        verdict: "ask",
        evidence: [
          `${name} keeps every thread in it and has it open while it runs; deleting it loses them all.`,
          `${name} gives space back only when it compacts the database itself.`,
        ],
        command: ["whatfrees", "check", database],
        lastUsed: null,
      });
      const old = site.paths.legacyStateDb;
      if (old !== undefined) entries.push(...legacyDatabase(site, database, old));
    }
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
  const owners = threadSites(hostSites(ctx.home));
  const threads = owners.some((site) => path.startsWith(site.worktrees + sep))
    ? await readHostThreads(owners, Infinity)
    : undefined;
  const [a] = await assess([see({ path, agent: "whatfrees check", kind, agentFile })], ctx, {
    busy,
    threads,
  });
  return { verdict: a!.verdict, evidence: a!.evidence };
}
