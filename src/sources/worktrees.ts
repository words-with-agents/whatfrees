// Agent worktrees and what agents leave next to them. Git and the agents' own records answer
// first: a checkout is `live` when a process works in it or it changed in the last day, `unsaved`
// when it holds work no remote has, `orphan` when its repository forgot it, and `safe` otherwise.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { Argv } from "../command.ts";
import type { Verdict } from "../schema.ts";
import { defineSource, type Found, type Platform, type SourceContext } from "../source.ts";
import { busyDirs, limiter, run } from "./process.ts";

const DAY = 24 * 60 * 60 * 1000;
/** A checkout changed more recently than this is `live`: an agent may come back to it. */
const LIVE_MS = DAY;
/** Only regular files in recognized agent roots can be orphaned by age. */
const STALE_MS = 30 * DAY;
const GIT_TIMEOUT_MS = 5000;
/** Children of a leftover whose mtimes count as its last use; a bigger folder's own mtime covers the rest. */
const LEFTOVER_CHILDREN = 256;

interface Root {
  dir: string;
  agent: string;
}

interface Place {
  path: string;
  agent: string;
  /** A linked worktree (`.git` is a file), a standalone clone (`.git` is a folder), or neither. */
  kind: "worktree" | "clone" | "leftover";
  agentFile?: boolean;
}

interface Git {
  gitdir: string;
  /** The repository's shared `.git`. */
  common: string;
  /** Where `git -C` reaches the repository: its main checkout, or the bare repository. */
  main: string;
  /** What `HEAD` holds: a ref name or a commit. */
  head: string;
  branch?: string;
  locked: boolean;
}

interface Thread {
  title: string;
  deletedAt: string | null;
  archivedAt: string | null;
}

interface GitIssue {
  reason: string;
  missingGitdir?: boolean;
}

interface Context {
  platform: Platform;
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

interface State {
  place: Place;
  git?: Git;
  gitIssue?: GitIssue;
  touched: number;
  evidence: string[];
  verdict?: Verdict;
}

export interface Assessment {
  verdict: Verdict;
  evidence: string[];
  command: Argv;
  what: string;
  lastUsed: Date | null;
}

function lstat(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}

function physicalPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    // Missing or unreadable paths cannot supply positive evidence.
    return undefined;
  }
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    // Missing or unreadable: callers treat both as absent.
    return undefined;
  }
}

function list(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    // Missing, a file, or not ours to read: nothing in it to list.
    return [];
  }
}

/** The folders agents keep worktrees in that exist on this machine. */
function agentRoots(ctx: Context, extra: readonly string[]): Root[] {
  const { home, env } = ctx;
  const roots: Root[] = [
    { dir: join(home, ".t3", "worktrees"), agent: "T3 Code" },
    { dir: join(env.CODEX_HOME ?? join(home, ".codex"), "worktrees"), agent: "Codex" },
    { dir: join(home, "conductor", "workspaces"), agent: "Conductor" },
    { dir: join(home, ".cursor", "worktrees"), agent: "Cursor" },
    ...claudeProjects(ctx).map((dir) => ({
      dir: join(dir, ".claude", "worktrees"),
      agent: "Claude Code",
    })),
    ...extra.map((dir) => ({ dir: resolve(dir), agent: "--root" })),
  ];
  return roots.flatMap((root) => {
    const dir = physicalPath(root.dir);
    return dir !== undefined && lstat(dir)?.isDirectory() ? [{ ...root, dir }] : [];
  });
}

/** The projects Claude Code has opened, from `~/.claude.json`; `claude --worktree` puts worktrees in `<project>/.claude/worktrees`. */
function claudeProjects({ home, env }: Context): string[] {
  const text = readText(join(env.CLAUDE_CONFIG_DIR ?? home, ".claude.json"));
  if (text === undefined) return [];
  try {
    const projects = (JSON.parse(text) as { projects?: Record<string, unknown> }).projects ?? {};
    return Object.keys(projects).map((path) => path.split("/.claude/worktrees/")[0]!);
  } catch {
    // Claude Code rewrites this file often; a half-written one only hides its own projects.
    return [];
  }
}

function hasGit(path: string): boolean {
  return existsSync(join(path, ".git"));
}

/**
 * What a root holds. A folder with no `.git` whose children have one groups checkouts, as T3
 * Code's `<project>/<worktree>`, Codex's `<bucket>/<repo>` and Conductor's `<repo>/<workspace>`
 * do, so its children are listed instead.
 */
function listRoot(root: Root, dir = root.dir, depth = 0): Place[] {
  const places: Place[] = [];
  for (const name of list(dir)) {
    const path = join(dir, name);
    const st = lstat(path);
    if (st === undefined) continue;
    if (st.isDirectory()) {
      const dotgit = lstat(join(path, ".git"));
      if (dotgit !== undefined) {
        places.push({ path, agent: root.agent, kind: dotgit.isDirectory() ? "clone" : "worktree" });
        continue;
      }
      if (depth === 0 && groupsCheckouts(path)) {
        places.push(...listRoot(root, path, depth + 1));
        continue;
      }
    }
    places.push({
      path,
      agent: root.agent,
      kind: "leftover",
      agentFile: st.isFile() && root.agent !== "--root",
    });
  }
  return places;
}

function groupsCheckouts(dir: string): boolean {
  return list(dir).some((name) => hasGit(join(dir, name)));
}

/** Reads a checkout's git metadata from disk, no subprocess. */
function readGit(path: string, kind: "worktree" | "clone"): Git | GitIssue {
  const dotgit = join(path, ".git");
  let gitdir = dotgit;
  if (kind === "worktree") {
    const text = lstat(dotgit)?.isFile() ? readText(dotgit) : undefined;
    const pointer = /^gitdir: ([^\r\n]+)$/.exec(text?.trimEnd() ?? "")?.[1]?.trim();
    if (!pointer) return { reason: "Its .git file doesn't point at a readable repository." };
    gitdir = resolve(path, pointer);
    try {
      if (lstat(gitdir) === undefined)
        return {
          missingGitdir: true,
          reason: `Its repository no longer knows it: ${gitdir} is gone, so git can't tell what it holds.`,
        };
    } catch {
      return { reason: "Its gitdir couldn't be checked." };
    }
  }
  const commondir = readText(join(gitdir, "commondir"))?.trim();
  const common = commondir === undefined ? gitdir : resolve(gitdir, commondir);
  const head = readText(join(gitdir, "HEAD"))?.trim() ?? "";
  const ref = /^ref: (.+)$/.exec(head)?.[1];
  return {
    gitdir,
    common,
    main: basename(common) === ".git" ? dirname(common) : common,
    head: ref ?? head,
    ...(ref?.startsWith("refs/heads/") ? { branch: ref.slice("refs/heads/".length) } : {}),
    locked: existsSync(join(gitdir, "locked")),
  };
}

const sha = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** The commit each HEAD names, read from loose refs and `packed-refs`; unresolved heads are left out. */
function resolveHeads(common: string, heads: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  let packed: Map<string, string> | undefined;
  for (const head of heads) {
    if (sha.test(head)) {
      out.set(head, head);
      continue;
    }
    const loose = readText(join(common, head))?.trim();
    if (loose !== undefined && sha.test(loose)) {
      out.set(head, loose);
      continue;
    }
    packed ??= new Map(
      (readText(join(common, "packed-refs")) ?? "")
        .split("\n")
        .map((line) => line.split(" "))
        .filter(([id, name]) => id !== undefined && sha.test(id) && name !== undefined)
        .map(([id, name]) => [name!, id!]),
    );
    const id = packed.get(head);
    if (id !== undefined) out.set(head, id);
  }
  return out;
}

function mtime(path: string): number {
  return lstat(path)?.mtimeMs ?? 0;
}

/** The last time anyone touched a checkout: its folder, its index or its HEAD. */
function checkoutTouched(path: string, git: Git | undefined): number {
  const times = [mtime(path)];
  if (git !== undefined)
    for (const file of ["index", "HEAD", "logs/HEAD"]) times.push(mtime(join(git.gitdir, file)));
  return Math.max(...times);
}

/** A leftover's last change: itself or anything directly in it. */
function leftoverTouched(path: string): number {
  const stat = lstat(path);
  let latest = stat?.mtimeMs ?? 0;
  if (!stat?.isDirectory()) return latest;
  for (const name of list(path).slice(0, LEFTOVER_CHILDREN))
    latest = Math.max(latest, mtime(join(path, name)));
  return latest;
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

/** Runs git under the gate, killed at `until` (a `performance.now()` time) or after 5 s. */
function git(
  cwd: string,
  args: readonly string[],
  ctx: Context,
  gate: Gate,
  until = Infinity,
  input?: string,
): Promise<string> {
  return gate(() => {
    const left = Math.floor(Math.min(GIT_TIMEOUT_MS, until - performance.now()));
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
 */
async function markUnpushed(group: State[], ctx: Context, gate: Gate): Promise<void> {
  const { common, main } = group[0]!.git!;
  const stashed = stashes(common);
  for (const s of group) {
    const count = s.git!.branch === undefined ? 0 : (stashed.get(s.git!.branch) ?? 0);
    if (count > 0 || (s.place.kind === "clone" && stashed.size > 0)) {
      s.verdict = "unsaved";
      s.evidence.push(
        count > 0
          ? `${count} stash ${count === 1 ? "entry was" : "entries were"} made on its branch ${s.git!.branch}.`
          : "Its repository has stash entries.",
      );
    }
  }
  const heads = [...new Set(group.map((s) => s.git!.head).filter(Boolean))];
  const ids = resolveHeads(common, heads);
  const unresolved = heads.filter((head) => !ids.has(head));
  if (unresolved.length > 0) {
    // A ref this reader doesn't know, such as a reftable repository's: git resolves it.
    const out = await git(
      main,
      ["cat-file", "--batch-check=%(objectname)"],
      ctx,
      gate,
      undefined,
      `${unresolved.join("\n")}\n`,
    );
    out.split("\n").forEach((line, i) => {
      if (i < unresolved.length && sha.test(line)) ids.set(unresolved[i]!, line);
    });
  }
  const worktreeIds = [
    ...new Set(group.filter((s) => s.place.kind === "worktree").map((s) => ids.get(s.git!.head))),
  ].filter((id) => id !== undefined);
  const listed =
    worktreeIds.length === 0
      ? ""
      : await git(
          main,
          ["rev-list", "--ignore-missing", ...worktreeIds, "--not", "--remotes"],
          ctx,
          gate,
        );
  const ahead = new Set(listed.split("\n"));
  for (const s of group) {
    const id = ids.get(s.git!.head);
    if (id === undefined) {
      s.verdict ??= "unchecked";
      s.evidence.push("git couldn't resolve its HEAD.");
    } else if (s.place.kind === "worktree" && ahead.has(id)) {
      s.verdict = "unsaved";
      s.evidence.push(
        `Its HEAD ${id.slice(0, 7)} is on no remote branch; if it was squash-merged, its pull request says so.`,
      );
    } else if (s.place.kind === "clone" && s.verdict === undefined) {
      // A clone takes its local branches with it, not only HEAD.
      const out = await git(
        main,
        ["rev-list", "--count", "--ignore-missing", id, "--branches", "--not", "--remotes"],
        ctx,
        gate,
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

async function markChanged(s: State, ctx: Context, gate: Gate, until: number): Promise<void> {
  let operation = "git status";
  try {
    const out = await git(
      s.place.path,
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
    if (changed.length > 0) s.verdict = "unsaved";
    else if (ignored.length > 0) s.verdict = "ask";
    for (const [label, items] of [
      ["changed or untracked", changed],
      ["ignored", ignored],
    ] as const) {
      if (items.length === 0) continue;
      const shown = items
        .slice(0, 3)
        .map((line) => line.slice(3))
        .join(", ");
      s.evidence.push(
        `git status lists ${items.length} ${label}: ${shown}${items.length > 3 ? ", …" : ""}.`,
      );
    }
    if (s.verdict === undefined && s.place.kind === "clone") {
      operation = "git ls-files";
      const index = await git(s.place.path, ["ls-files", "--stage", "-z"], ctx, gate, until);
      if (/(?:^|\0)160000 /.test(index)) {
        s.verdict = "ask";
        s.evidence.push("Its submodules may contain local files that git status didn't inspect.");
      }
    }
  } catch (error) {
    s.verdict = "unchecked";
    s.evidence.push(
      performance.now() >= until
        ? `The budget ran out before ${operation} answered.`
        : `${operation} failed (${(error as Error).message}).`,
    );
  }
}

function journalFreeStamp(file: string): string | undefined {
  if (["-wal", "-shm", "-journal"].some((suffix) => lstat(file + suffix) !== undefined))
    return undefined;
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile()) return undefined;
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function isOpen(thread: Thread): boolean {
  return thread.deletedAt === null && thread.archivedAt === null;
}

/** Undefined means the live database could not supply a stable, journal-free snapshot. */
async function t3Threads(home: string): Promise<Map<string, Thread> | undefined> {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const file = realpathSync(join(home, ".t3", "userdata", "statev2.sqlite"));
    const stamp = journalFreeStamp(file);
    if (stamp === undefined) return undefined;
    // SQLite's ordinary read-only mode can still create WAL sidecars. Immutable mode
    // cannot; only trust the result if there were no journals and the file stayed put.
    const uri = pathToFileURL(file);
    uri.searchParams.set("immutable", "1");
    const db = new DatabaseSync(uri.href, { readOnly: true });
    const threads = new Map<string, Thread>();
    try {
      const rows = db
        .prepare(
          "select worktree_path as path, title, deleted_at as deletedAt, archived_at as archivedAt from projection_threads where worktree_path is not null",
        )
        .all() as unknown as ({ path: string } & Thread)[];
      for (const { path, ...thread } of rows) {
        const key = physicalPath(path) ?? resolve(path);
        const previous = threads.get(key);
        if (previous === undefined || !isOpen(previous)) threads.set(key, thread);
      }
    } finally {
      db.close();
    }
    return journalFreeStamp(file) === stamp ? threads : undefined;
  } catch {
    // Missing, unreadable or unfamiliar T3 databases cannot clear the thread veto.
    return undefined;
  }
}

function describe(place: Place, git: Git | undefined): string {
  if (place.kind === "leftover") {
    const what = lstat(place.path)?.isDirectory() ? "folder" : "file";
    return place.agent === "--root"
      ? `${what} under --root`
      : `${what} in ${place.agent}'s worktrees`;
  }
  const repo = git === undefined ? "a repository that is gone" : basename(git.main);
  return `${place.agent} ${place.kind} of ${repo}${git?.branch ? ` on ${git.branch}` : ""}`;
}

function commandFor(place: Place, git: Git | undefined, verdict: Verdict): Argv {
  if (verdict === "safe" && place.kind === "worktree" && git !== undefined)
    // No --force; re-check first since Git can still remove newly ignored files.
    return ["git", "-C", git.main, "worktree", "remove", place.path];
  if (verdict === "safe" || verdict === "orphan") return ["rm", "-rf", "--", place.path];
  return ["whatfrees", "check", place.path];
}

interface AssessOptions {
  /** `performance.now()` by which every `git status` must be done; those left are `unchecked`. */
  statusDeadline?: number;
}

/**
 * Verdicts for many places at once: one read of every process's working directory, one `rev-list`
 * per repository, and `git status`, the slow part, only where nothing cheaper already decided.
 */
async function assess(
  places: readonly Place[],
  ctx: Context,
  options: AssessOptions = {},
): Promise<Assessment[]> {
  const now = Date.now();
  const gate = limiter();
  const t3Root = physicalPath(join(ctx.home, ".t3", "worktrees"));
  const isT3 = (place: Place) => t3Root !== undefined && place.path.startsWith(t3Root + sep);
  const [busy, threads] = await Promise.all([
    busyDirs(ctx.platform, ctx.signal),
    places.some(isT3) ? t3Threads(ctx.home) : undefined,
  ]);

  const states: State[] = places.map((place) => {
    const read = place.kind === "leftover" ? undefined : readGit(place.path, place.kind);
    const info = read !== undefined && "head" in read ? read : undefined;
    const state: State = {
      place,
      ...(info === undefined ? {} : { git: info }),
      ...(read !== undefined && "reason" in read ? { gitIssue: read } : {}),
      touched:
        place.kind === "leftover" ? leftoverTouched(place.path) : checkoutTouched(place.path, info),
      evidence: [],
    };
    if (busy.has(place.path)) {
      state.verdict = "live";
      state.evidence.push("A running process works inside it.");
    } else if (now - state.touched < LIVE_MS) {
      state.verdict = "live";
      state.evidence.push(`It changed ${age(state.touched, now)} ago.`);
    }
    return state;
  });

  // Each repository's checkouts go to git status as soon as its rev-list has answered, so the
  // slow statuses start while other repositories are still being asked.
  const deadline = options.statusDeadline ?? Infinity;
  const pending = states.filter((s) => s.verdict === undefined && s.git !== undefined);
  await Promise.all(
    [...Map.groupBy(pending, (s) => s.git!.common).values()].map(async (group) => {
      try {
        await markUnpushed(group, ctx, gate);
      } catch (error) {
        for (const s of group) {
          s.verdict ??= "unchecked";
          s.evidence.push(`git couldn't list its unpushed commits (${(error as Error).message}).`);
        }
      }
      await Promise.all(
        group
          .filter((s) => s.verdict === undefined)
          .map((s) => markChanged(s, ctx, gate, deadline)),
      );
    }),
  );

  return states.map(({ place, git, gitIssue, touched, evidence, verdict }) => {
    const thread = threads?.get(place.path);
    if (place.kind === "leftover") {
      evidence.unshift("It isn't a git checkout.");
      if (verdict === undefined) {
        verdict =
          place.agentFile && lstat(place.path)?.isFile() && now - touched > STALE_MS
            ? "orphan"
            : "ask";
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
      what: describe(place, git),
      lastUsed: touched > 0 ? new Date(touched) : null,
    };
  });
}

/** Every place in the agents' roots, each path once. */
function findPlaces(ctx: Context, extra: readonly string[]): Place[] {
  const seen = new Set<string>();
  const places: Place[] = [];
  const add = (root: Root) => {
    const dir = physicalPath(root.dir) ?? root.dir;
    if (seen.has(dir)) return;
    seen.add(dir);
    for (const place of listRoot({ ...root, dir }))
      if (!seen.has(place.path)) {
        seen.add(place.path);
        places.push(place);
      }
  };
  for (const root of agentRoots(ctx, extra)) add(root);
  // Claude Code keeps worktrees inside the repository, so look in each repository found so far.
  const repos = new Set<string>();
  for (const place of places)
    if (place.kind !== "leftover") {
      const read = readGit(place.path, place.kind);
      if ("main" in read) repos.add(read.main);
    }
  for (const repo of repos) {
    const dir = join(repo, ".claude", "worktrees");
    if (lstat(dir)?.isDirectory()) add({ dir, agent: "Claude Code" });
  }
  return places;
}

/** The order entries go to the walker: the likeliest deletions get sized first. */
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
    "Worktrees of T3 Code, Claude Code, Codex, Conductor, Cursor and --root, and what agents leave next to them.",
  platforms: ["linux", "darwin"],
  detect: (ctx) => ctx.roots.length > 0 || agentRoots(ctx, []).length > 0,
  async entries(ctx: SourceContext): Promise<Found[]> {
    const places = findPlaces(ctx, ctx.roots);
    const now = performance.now();
    // git status gets half of what's left; the walker sizes entries in the rest.
    const statusDeadline = now + ((ctx.deadline ?? Infinity) - now) / 2;
    const assessed = await assess(places, ctx, { statusDeadline });
    return places
      .map((place, i) => ({ place, a: assessed[i]! }))
      .sort((x, y) => walkOrder[x.a.verdict] - walkOrder[y.a.verdict])
      .map(({ place, a }) => ({
        what: a.what,
        path: place.path,
        verdict: a.verdict,
        evidence: a.evidence,
        command: a.command,
        lastUsed: a.lastUsed,
      }));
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
  if (kind === "leftover" && st.isDirectory() && groupsCheckouts(path)) {
    const busy = await busyDirs(ctx.platform, ctx.signal);
    return busy.has(path)
      ? { verdict: "live", evidence: ["A running process works inside it."] }
      : { verdict: "ask", evidence: ["It holds git checkouts; check each one instead."] };
  }
  const parent = dirname(path);
  const agentFile =
    st.isFile() &&
    lstat(join(parent, ".git")) === undefined &&
    agentRoots(ctx, []).some(
      ({ dir }) => dir === parent || (dir === dirname(parent) && groupsCheckouts(parent)),
    );
  const [a] = await assess([{ path, agent: "whatfrees check", kind, agentFile }], ctx);
  return { verdict: a!.verdict, evidence: a!.evidence };
}
