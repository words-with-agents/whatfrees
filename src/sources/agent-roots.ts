// What sits in the agents' worktree roots, read from disk without running git: each place's kind,
// git metadata, last change and the stamps that tell whether an earlier run's facts still hold,
// plus T3 Code's thread records. `discover` reads it all in worker threads, so a slow disk stalls
// them instead of the event loop, and the caller can cut them off at its deadline: one thread
// lists the roots and hands what it finds to the others, which read each place.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { availableParallelism } from "node:os";
import { pathToFileURL } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

/** Children of a leftover whose mtimes count as its last use; a bigger folder's own mtime covers the rest. */
const LEFTOVER_CHILDREN = 256;
/** Places read before a batch goes to the caller, so a cut-off discovery keeps what it read. */
const BATCH = 32;

export interface Root {
  dir: string;
  agent: string;
}

export interface Place {
  path: string;
  agent: string;
  /** A linked worktree (`.git` is a file), a standalone clone (`.git` is a folder), or neither. */
  kind: "worktree" | "clone" | "leftover";
  agentFile?: boolean;
}

export interface Git {
  gitdir: string;
  /** The repository's shared `.git`. */
  common: string;
  /** Where `git -C` reaches the repository: its main checkout, or the bare repository. */
  main: string;
  /** What `HEAD` holds: a ref name or a commit. */
  head: string;
  /** The commit `head` names, when the loose refs or `packed-refs` say. */
  headId?: string;
  branch?: string;
  locked: boolean;
}

interface GitIssue {
  reason: string;
  missingGitdir?: boolean;
}

export interface Thread {
  title: string;
  deletedAt: string | null;
  archivedAt: string | null;
}

/** One place and what discovery read about it. */
export interface Seen {
  place: Place;
  git?: Git;
  gitIssue?: GitIssue;
  /** Last change, in ms since the epoch; 0 when unknown. */
  touched: number;
  isDirectory: boolean;
  /** Changes when its size may have: its folder, index, HEAD and pnpm's `.modules.yaml`. */
  sizeStamp: string;
}

export interface Discovery {
  /** Every place found, in the order found. */
  places: Place[];
  /** What was read about each place, by path; a place missing here wasn't reached in time. */
  seen: Map<string, Seen>;
  /** Threads by physical worktree path; undefined when T3 Code's database couldn't be read. */
  threads: Map<string, Thread> | undefined;
  /** T3 Code's database file, when it exists. */
  database?: string;
  /** False when the deadline cut discovery short. */
  complete: boolean;
  /** The earlier probes still valid and the new ones, to keep for the next run. */
  probes: Probes;
}

/**
 * Whether a folder with no `.git` groups checkouts, by its path, with the mtime it had when its
 * children were probed. Adding or removing a child changes that mtime; a child that gains or loses
 * a `.git` later doesn't, and `whatfrees check` probes again before a delete.
 */
export type Probes = Record<string, [mtimeMs: number, groups: boolean]>;

export interface DiscoveryInput {
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  /** Extra directories from `--root`. */
  roots: readonly string[];
  /** Whether to read T3 Code's thread records. */
  threads: boolean;
  /** Probes from earlier runs. */
  probes?: Probes;
}

type Message =
  | { type: "places"; places: Place[]; probes?: Probes }
  | { type: "seen"; seen: Seen[] }
  | { type: "threads"; threads: [string, Thread][] | null; database?: string }
  /** A reading thread finished what it was sent and wants more. */
  | { type: "idle" }
  | { type: "done" };

/** What the parent sends a reading thread: places to read, then the end of them. */
type Order = { type: "read"; places: Place[] } | { type: "end" };

export function lstat(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}

export function physicalPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    // Missing or unreadable paths cannot supply positive evidence.
    return undefined;
  }
}

export function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    // Missing or unreadable: callers treat both as absent.
    return undefined;
  }
}

export function list(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    // Missing, a file, or not ours to read: nothing in it to list.
    return [];
  }
}

/** The folders agents keep worktrees in that exist on this machine. */
export function agentRoots(
  input: Pick<DiscoveryInput, "home" | "env">,
  extra: readonly string[],
): Root[] {
  const { home, env } = input;
  const roots: Root[] = [
    { dir: join(home, ".t3", "worktrees"), agent: "T3 Code" },
    { dir: join(env.CODEX_HOME ?? join(home, ".codex"), "worktrees"), agent: "Codex" },
    { dir: join(home, "conductor", "workspaces"), agent: "Conductor" },
    { dir: join(home, ".cursor", "worktrees"), agent: "Cursor" },
    ...claudeProjects(input).map((dir) => ({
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
function claudeProjects({ home, env }: Pick<DiscoveryInput, "home" | "env">): string[] {
  const text = readText(join(env.CLAUDE_CONFIG_DIR ?? home, ".claude.json"));
  if (text === undefined) return [];
  try {
    const data: unknown = JSON.parse(text);
    const projects =
      typeof data === "object" && data !== null && "projects" in data ? data.projects : undefined;
    if (typeof projects !== "object" || projects === null) return [];
    return Object.keys(projects).map((path) => path.split("/.claude/worktrees/")[0]!);
  } catch {
    // Claude Code rewrites this file often; a half-written one only hides its own projects.
    return [];
  }
}

function hasGit(path: string): boolean {
  return existsSync(join(path, ".git"));
}

export function groupsCheckouts(dir: string): boolean {
  return list(dir).some((name) => hasGit(join(dir, name)));
}

/** Earlier probes to reuse, and the ones that hold this run, reused or new. */
interface ProbeLog {
  earlier: Probes;
  made: Probes;
}

/** `groupsCheckouts`, unless an earlier probe of the folder at the same mtime answered it. */
function probed(path: string, mtimeMs: number, log: ProbeLog | undefined): boolean {
  const known = log?.earlier[path];
  const probe: [number, boolean] =
    known !== undefined && known[0] === mtimeMs ? known : [mtimeMs, groupsCheckouts(path)];
  if (log !== undefined) log.made[path] = probe;
  return probe[1];
}

/**
 * What a root holds. A folder with no `.git` whose children have one groups checkouts, as T3
 * Code's `<project>/<worktree>`, Codex's `<bucket>/<repo>` and Conductor's `<repo>/<workspace>`
 * do, so its children are listed instead.
 */
function* listRoot(root: Root, dir = root.dir, depth = 0, probes?: ProbeLog): Generator<Place> {
  for (const name of list(dir)) {
    const path = join(dir, name);
    const st = lstat(path);
    if (st === undefined) continue;
    if (st.isDirectory()) {
      const dotgit = lstat(join(path, ".git"));
      if (dotgit !== undefined) {
        yield { path, agent: root.agent, kind: dotgit.isDirectory() ? "clone" : "worktree" };
        continue;
      }
      if (depth === 0 && probed(path, st.mtimeMs, probes)) {
        yield* listRoot(root, path, depth + 1, probes);
        continue;
      }
    }
    yield {
      path,
      agent: root.agent,
      kind: "leftover",
      agentFile: st.isFile() && root.agent !== "--root",
    };
  }
}

export const sha = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

const packedRefs = new Map<string, Map<string, string>>();

/** The commit `head` names, from the loose ref or `packed-refs`; undefined when neither knows it. */
function resolveHead(common: string, head: string): string | undefined {
  if (sha.test(head)) return head;
  const loose = readText(join(common, head))?.trim();
  if (loose !== undefined && sha.test(loose)) return loose;
  let packed = packedRefs.get(common);
  if (packed === undefined) {
    packed = new Map(
      (readText(join(common, "packed-refs")) ?? "")
        .split("\n")
        .map((line) => line.split(" "))
        .filter(([id, name]) => id !== undefined && sha.test(id) && name !== undefined)
        .map(([id, name]) => [name!, id!]),
    );
    packedRefs.set(common, packed);
  }
  return packed.get(head);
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
  const content = readText(join(gitdir, "HEAD"))?.trim() ?? "";
  const ref = /^ref: (.+)$/.exec(content)?.[1];
  const head = ref ?? content;
  const headId = head === "" ? undefined : resolveHead(common, head);
  return {
    gitdir,
    common,
    main: basename(common) === ".git" ? dirname(common) : common,
    head,
    ...(headId === undefined ? {} : { headId }),
    ...(ref?.startsWith("refs/heads/") ? { branch: ref.slice("refs/heads/".length) } : {}),
    locked: existsSync(join(gitdir, "locked")),
  };
}

/** mtime and size, or `-` when the path is missing. */
function stampOf(path: string): string {
  const st = lstat(path);
  return st === undefined ? "-" : `${st.mtimeMs}:${st.size}`;
}

function mtime(path: string): number {
  return lstat(path)?.mtimeMs ?? 0;
}

/** Reads what a place holds and when it changed; the stamps are built from the same reads. */
export function see(place: Place): Seen {
  const st = lstat(place.path);
  const isDirectory = st?.isDirectory() === true;
  const own = st === undefined ? "-" : `${st.ino}:${st.mtimeMs}:${st.size}`;
  if (place.kind === "leftover") {
    let latest = st?.mtimeMs ?? 0;
    let children = 0;
    if (isDirectory)
      for (const name of list(place.path).slice(0, LEFTOVER_CHILDREN)) {
        latest = Math.max(latest, mtime(join(place.path, name)));
        children++;
      }
    return {
      place,
      touched: latest,
      isDirectory,
      sizeStamp: `leftover:${own}:${latest}:${children}`,
    };
  }
  const read = readGit(place.path, place.kind);
  if ("reason" in read)
    return {
      place,
      gitIssue: read,
      touched: st?.mtimeMs ?? 0,
      isDirectory,
      sizeStamp: `checkout:${own}:${stampOf(join(place.path, ".git"))}`,
    };
  const index = stampOf(join(read.gitdir, "index"));
  const touched = Math.max(
    st?.mtimeMs ?? 0,
    ...["index", "HEAD", "logs/HEAD"].map((file) => mtime(join(read.gitdir, file))),
  );
  const modules = stampOf(join(place.path, "node_modules", ".modules.yaml"));
  const head = `${read.head}:${read.headId ?? "-"}:${read.locked}`;
  return {
    place,
    git: read,
    touched,
    isDirectory,
    sizeStamp: `checkout:${own}:${index}:${head}:${modules}`,
  };
}

/** Every place in the agents' roots, each path once, handed to `found` in batches. */
function findPlaces(
  input: DiscoveryInput,
  probes: ProbeLog,
  found: (places: Place[]) => void,
): Place[] {
  const seen = new Set<string>();
  const all: Place[] = [];
  const add = (root: Root) => {
    const dir = physicalPath(root.dir) ?? root.dir;
    if (seen.has(dir)) return;
    seen.add(dir);
    let batch: Place[] = [];
    for (const place of listRoot({ ...root, dir }, dir, 0, probes)) {
      if (seen.has(place.path)) continue;
      seen.add(place.path);
      all.push(place);
      batch.push(place);
      if (batch.length === BATCH) {
        found(batch);
        batch = [];
      }
    }
    if (batch.length > 0) found(batch);
  };
  for (const root of agentRoots(input, input.roots)) add(root);
  return all;
}

/**
 * How the database can be read without writing to it or its sidecars, and what must still hold
 * after the read for it to count. With no sidecars, nothing else has it open: an immutable read sees
 * all of it, as long as the file itself doesn't change meanwhile. While T3 Code runs, a WAL and its
 * `-shm` exist; `readonly_shm` maps that `-shm` read-only, so SQLite's own locks keep the read on
 * every committed transaction and nothing is written. Any other set, such as a hot rollback
 * journal, could only be read by writing.
 */
function readState(file: string): string | undefined {
  const found = ["-wal", "-shm", "-journal"].filter((suffix) => lstat(file + suffix) !== undefined);
  if (found.join() === "-wal,-shm") {
    // SQLite deletes the WAL when it opens an empty main file, so that read would write.
    return lstat(file)?.size ? "wal" : undefined;
  }
  if (found.length > 0) return undefined;
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile()) return undefined;
  return ["immutable", stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function databaseUri(file: string, state: string): URL {
  const uri = pathToFileURL(file);
  if (state === "wal") {
    uri.searchParams.set("mode", "ro");
    uri.searchParams.set("readonly_shm", "1");
  } else uri.searchParams.set("immutable", "1");
  return uri;
}

/** How long a read waits for T3 Code to finish a checkpoint. */
const BUSY_MS = 2000;

/** T3 Code's thread table, then the one it used before; their worktree path, from what each stores. */
const THREAD_QUERIES = [
  [
    "orchestration_v2_projection_threads",
    "select json_extract(payload_json, '$.worktreePath') as path, title, deleted_at as deletedAt, archived_at as archivedAt from orchestration_v2_projection_threads where path is not null",
  ],
  [
    "projection_threads",
    "select worktree_path as path, title, deleted_at as deletedAt, archived_at as archivedAt from projection_threads where worktree_path is not null",
  ],
] as const;

function isOpen(thread: Thread): boolean {
  return thread.deletedAt === null && thread.archivedAt === null;
}

export function t3Database(home: string): string | undefined {
  return physicalPath(join(home, ".t3", "userdata", "statev2.sqlite"));
}

/** Threads by physical worktree path; undefined when the database can't be read. */
export async function t3Threads(file: string): Promise<Map<string, Thread> | undefined> {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const state = readState(file);
    if (state === undefined) return undefined;
    const db = new DatabaseSync(databaseUri(file, state).href, {
      readOnly: true,
      timeout: BUSY_MS,
    });
    const threads = new Map<string, Thread>();
    try {
      const tables = new Set(
        db
          .prepare("select name from sqlite_schema where type = 'table'")
          .all()
          .map((row) => row.name),
      );
      const query = THREAD_QUERIES.find(([table]) => tables.has(table))?.[1];
      if (query === undefined) return undefined;
      // SAFETY: the select names these columns, and T3 Code declares title as not null.
      const rows = db.prepare(query).all() as unknown as ({ path: string } & Thread)[];
      // Threads share worktrees, so each path is resolved once.
      const keys = new Map<string, string>();
      for (const { path, ...thread } of rows) {
        let key = keys.get(path);
        if (key === undefined) keys.set(path, (key = physicalPath(path) ?? resolve(path)));
        const previous = threads.get(key);
        if (previous === undefined || !isOpen(previous)) threads.set(key, thread);
      }
    } finally {
      db.close();
    }
    // T3 Code started, stopped or wrote during an immutable read, which may have missed it.
    return readState(file) === state ? threads : undefined;
  } catch {
    // Missing, unreadable or unfamiliar T3 databases cannot clear the thread veto.
    return undefined;
  }
}

/** Threads that read places at once: a cold disk answers many small reads in parallel far sooner. */
const THREADS = Math.max(1, Math.min(8, availableParallelism()) - 1);

type Job = { role: "list"; input: DiscoveryInput } | { role: "read" };

/**
 * Lists the roots once, sending places in batches as it finds them with the probes made since the
 * last batch, so a listing the deadline cuts still leaves its probes for the next run.
 */
async function listing(input: DiscoveryInput, send: (message: Message) => void): Promise<void> {
  const log: ProbeLog = { earlier: input.probes ?? {}, made: {} };
  findPlaces(input, log, (places) => {
    send({ type: "places", places, probes: log.made });
    log.made = {};
  });
  if (input.threads) {
    const database = t3Database(input.home);
    const threads = database === undefined ? undefined : await t3Threads(database);
    send({
      type: "threads",
      threads: threads === undefined ? null : [...threads],
      ...(database === undefined ? {} : { database }),
    });
  }
  send({ type: "done" });
}

/** Reads the places it's sent, checkouts first in each batch, then Claude Code's worktrees in the repositories it met. */
function reading(send: (message: Message) => void): (order: Order) => void {
  const repos = new Set<string>();
  const read = (batch: readonly Place[]) => {
    for (let i = 0; i < batch.length; i += BATCH) {
      const seen = batch.slice(i, i + BATCH).map(see);
      for (const s of seen) if (s.git !== undefined) repos.add(s.git.main);
      send({ type: "seen", seen });
    }
  };
  return (order) => {
    if (order.type === "read") {
      // Checkouts first: git needs them early, and a deadline that cuts discovery cuts leftovers.
      read(order.places.filter((p) => p.kind !== "leftover"));
      read(order.places.filter((p) => p.kind === "leftover"));
      send({ type: "idle" });
      return;
    }
    // Claude Code keeps worktrees inside the repository. Two threads that met the same one both
    // list it, and the parent keeps each place once.
    for (const repo of repos) {
      const dir = physicalPath(join(repo, ".claude", "worktrees"));
      if (dir === undefined || !lstat(dir)?.isDirectory()) continue;
      const more = [...listRoot({ dir, agent: "Claude Code" })];
      if (more.length === 0) continue;
      send({ type: "places", places: more });
      read(more);
    }
    send({ type: "done" });
  };
}

/** Places a reading thread is handed at a time: small, so the most wanted are read first. */
const CHUNK = 8;

/**
 * Reads the agents' roots in worker threads until `deadline` (a `performance.now()` time). What
 * they haven't read by then is left out of `seen`, and `complete` is false. Places are read in
 * the order of `rank`, lowest first, among those listed so far.
 */
export function discover(
  input: DiscoveryInput,
  deadline: number,
  rank: (path: string) => number = () => 0,
): Promise<Discovery> {
  const result: Discovery = {
    places: [],
    seen: new Map(),
    threads: undefined,
    complete: false,
    probes: {},
  };
  if (performance.now() >= deadline) return Promise.resolve(result);
  return new Promise((done, fail) => {
    const listed = new Set<string>();
    const spawn = (job: Job) =>
      new Worker(new URL(import.meta.url), { workerData: { whatfreesDiscovery: job } });
    const lister = spawn({ role: "list", input });
    const readers = Array.from({ length: THREADS }, () => spawn({ role: "read" }));
    const workers = [lister, ...readers];
    let running = workers.length;
    let listing = true;
    // Places listed but not yet handed out, the most wanted last so `pop` takes it.
    const queue: { place: Place; rank: number }[] = [];
    const idle = new Set(readers);
    const feed = () => {
      for (const reader of idle) {
        if (queue.length === 0) {
          if (listing) return;
          reader.postMessage({ type: "end" } satisfies Order);
        } else {
          const places = queue
            .splice(-CHUNK)
            .reverse()
            .map((item) => item.place);
          reader.postMessage({ type: "read", places } satisfies Order);
        }
        idle.delete(reader);
      }
    };
    const finish = (error?: unknown) => {
      clearTimeout(timer);
      for (const worker of workers) {
        worker.removeAllListeners();
        // A worker stuck in a slow read is left to end on its own; its result is no longer wanted.
        void worker.terminate();
      }
      if (error === undefined) done(result);
      else fail(error);
    };
    const timer = Number.isFinite(deadline)
      ? setTimeout(finish, Math.max(0, deadline - performance.now()))
      : undefined;
    for (const worker of workers) {
      let finished = false;
      worker.on("error", finish);
      worker.on("exit", () => {
        if (!finished) finish(new Error("whatfrees' discovery thread exited early."));
      });
      worker.on("message", (message: Message) => {
        if (message.type === "places") {
          Object.assign(result.probes, message.probes);
          const fresh = message.places.filter((place) => !listed.has(place.path));
          for (const place of fresh) {
            listed.add(place.path);
            result.places.push(place);
          }
          // The lister's places wait for an idle reader; a reader reads the ones it found itself.
          if (worker === lister) {
            for (const place of fresh) queue.push({ place, rank: rank(place.path) });
            queue.sort((a, b) => b.rank - a.rank);
            feed();
          }
        } else if (message.type === "idle") {
          idle.add(worker);
          feed();
        } else if (message.type === "seen")
          for (const s of message.seen) result.seen.set(s.place.path, s);
        else if (message.type === "threads") {
          result.threads = message.threads === null ? undefined : new Map(message.threads);
          if (message.database !== undefined) result.database = message.database;
        } else {
          finished = true;
          if (worker === lister) {
            listing = false;
            feed();
          }
          if (--running > 0) return;
          result.complete = true;
          finish();
        }
      });
    }
  });
}

// SAFETY: `discover` spawns this module with a `Job` under `whatfreesDiscovery`; other workers
// that load it, such as a test runner's, carry no such key.
const job = isMainThread
  ? undefined
  : (workerData as { whatfreesDiscovery?: Job } | null)?.whatfreesDiscovery;
const send = (message: Message) => parentPort!.postMessage(message);
if (job?.role === "list") await listing(job.input, send);
else if (job?.role === "read") parentPort!.on("message", reading(send));
