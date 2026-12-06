// What sits in the agents' worktree roots, read from disk without running git: each place's kind,
// git metadata, last change and the stamps that tell whether an earlier run's facts still hold,
// plus T3 Code's thread records. `discover` reads it all in worker threads, so a slow disk stalls
// them instead of the event loop, and the caller can cut them off at its deadline.
import { spawn } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { availableParallelism, homedir } from "node:os";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { cacheDir } from "../cache.ts";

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
}

export interface DiscoveryInput {
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  /** Extra directories from `--root`. */
  roots: readonly string[];
  /** Whether to read T3 Code's thread records. */
  threads: boolean;
}

type Message =
  | { type: "places"; places: Place[] }
  | { type: "seen"; seen: Seen[] }
  | { type: "threads"; threads: [string, Thread][] | null; database?: string }
  | { type: "done" };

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
export function claudeProjects({ home, env }: Pick<DiscoveryInput, "home" | "env">): string[] {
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

/**
 * What a root holds. A folder with no `.git` whose children have one groups checkouts, as T3
 * Code's `<project>/<worktree>`, Codex's `<bucket>/<repo>` and Conductor's `<repo>/<workspace>`
 * do, so its children are listed instead.
 */
function* listRoot(root: Root, dir = root.dir, depth = 0): Generator<Place> {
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
      if (depth === 0 && groupsCheckouts(path)) {
        yield* listRoot(root, path, depth + 1);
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

/** Every place in the agents' roots, each path once, handed to `found` root by root. */
function findPlaces(input: DiscoveryInput, found: (places: Place[]) => void): Place[] {
  const seen = new Set<string>();
  const all: Place[] = [];
  const add = (root: Root) => {
    const dir = physicalPath(root.dir) ?? root.dir;
    if (seen.has(dir)) return;
    seen.add(dir);
    let batch: Place[] = [];
    for (const place of listRoot({ ...root, dir })) {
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

// SQLite opens the `-wal` read-write even for a read-only connection, so only its own logic keeps
// it from writing T3 Code's files. While T3 runs, the reader works on a snapshot instead: a hard
// link to the main file, opened read-only, and a private copy of the WAL. SQLite rebuilds its own
// index from that copy and never opens T3's SHM. Without sidecars the reader can use an
// immutable connection. A rollback journal can only be recovered by writing.
const T3_READER = String.raw`
  const { DatabaseSync } = require('node:sqlite');
  const { closeSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, writeSync } = require('node:fs');
  const { join } = require('node:path');
  const { pathToFileURL } = require('node:url');
  const [file, root, kind] = process.argv.slice(1);
  const wal = file + '-wal';
  let dir;
  const stat = (path) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
  const stamp = (path, includeCtime = true) => {
    const st = stat(path);
    if (st && !st.isFile()) throw new Error('Not a regular file');
    if (!st) return;
    const fields = [st.dev, st.ino, st.size, st.mtimeNs];
    if (includeCtime) fields.push(st.ctimeNs);
    return fields.join(':');
  };
  const sidecars = () => ['-wal', '-shm', '-journal'].filter((suffix) => stat(file + suffix));
  function query(uri) {
    const db = new DatabaseSync(uri.href, { readOnly: true });
    try {
      db.exec('pragma temp_store = memory; begin');
      if (kind === 'projects') {
        return db.prepare('select workspace_root as root from projection_projects where deleted_at is null').all();
      }
      const tables = new Set(db.prepare("select name from sqlite_schema where type = 'table'").all().map(row => row.name));
      const v2 = tables.has('orchestration_v2_projection_threads');
      const legacy = tables.has('projection_threads');
      if (!v2 && !legacy) throw new Error('Unknown T3 schema');
      const fields = 'title, deleted_at as deletedAt, archived_at as archivedAt';
      const rows = v2 ? db.prepare("select json_extract(payload_json, '$.worktreePath') as path, " + fields +
        ' from orchestration_v2_projection_threads where path is not null').all() : [];
      const legacyRows = legacy ? db.prepare('select worktree_path as path, ' + fields +
        ' from projection_threads where worktree_path is not null' + (v2 ?
          ' and not exists (select 1 from orchestration_v2_projection_threads as current where current.thread_id = projection_threads.thread_id)' : '')).all() : [];
      return rows.concat(legacyRows);
    } finally {
      db.close();
    }
  }
  // The WAL's header and the frames that carry its salts: SQLite stops reading at the first frame
  // that doesn't, so the frames past it, from before T3's last checkpoint, need no copy.
  function copyWal(from, to) {
    const source = openSync(from, 'r');
    let copy;
    try {
      const header = Buffer.alloc(32);
      if (readSync(source, header, 0, 32, 0) < 32) return;
      const size = header.readUInt32BE(8);
      if (size < 512 || size > 65536 || (size & (size - 1)) !== 0) throw new Error('Invalid WAL page size');
      copy = openSync(to, 'wx', 0o600);
      if (writeSync(copy, header) !== header.length) throw new Error('Short WAL write');
      const frame = Buffer.alloc(24 + size);
      for (let at = 32; readSync(source, frame, 0, frame.length, at) === frame.length; at += frame.length) {
        if (frame.readUInt32BE(8) !== header.readUInt32BE(16) || frame.readUInt32BE(12) !== header.readUInt32BE(20)) return;
        if (writeSync(copy, frame) !== frame.length) throw new Error('Short WAL write');
      }
    } finally {
      closeSync(source);
      if (copy !== undefined) closeSync(copy);
    }
  }
  function dead(pid) {
    if (pid > 0x7fffffff) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      // EPERM means the process exists but belongs to someone else.
      return error.code === 'ESRCH';
    }
  }
  async function snapshotDir() {
    if (dir !== undefined) return dir;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!stat(root)?.isDirectory()) throw new Error('Not a snapshot directory');
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const owner = /^([1-9]\d{0,9})-[A-Za-z0-9]{6}$/.exec(entry.name);
      if (entry.isDirectory() && owner && dead(Number(owner[1]))) {
        rmSync(join(root, entry.name), { recursive: true, force: true });
      }
    }
    dir = mkdtempSync(join(root, process.pid + '-'));
    // Let the parent know where to clean up on timeout before adding the hard link.
    await new Promise((resolve, reject) => process.send(dir, (error) => error ? reject(error) : resolve()));
    return dir;
  }
  async function attempt(number) {
    const found = sidecars();
    if (found.includes('-journal')) return;
    const idle = found.length === 0;
    const target = idle ? file : join(await snapshotDir(), number + '.sqlite');
    if (!idle) linkSync(file, target);
    const before = stamp(target, idle);
    if (before === undefined) return;
    const walBefore = stamp(wal);
    if (found.includes('-wal') !== (walBefore !== undefined)) return;
    const uri = pathToFileURL(target);
    if (idle) uri.search = 'immutable=1';
    else {
      uri.search = 'mode=ro';
      if (walBefore !== undefined) copyWal(wal, target + '-wal');
    }
    const rows = query(uri);
    // A TRUNCATE checkpoint can reset a backfilled WAL without touching the main file.
    if (stamp(file, idle) !== before || stamp(wal) !== walBefore || stat(file + '-journal')) return;
    if (idle && sidecars().length > 0) return;
    return rows;
  }
  async function read() {
    try {
      for (let attemptNumber = 0; attemptNumber < 2; attemptNumber++) {
        try {
          const rows = await attempt(attemptNumber);
          if (rows !== undefined) return rows;
        } catch {
          // A sidecar can disappear between stat and open. Retry, then leave state unknown.
        }
      }
    } finally {
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  }
  // Disconnecting before a large message has gone out drops it.
  read().then((rows) => {
    if (rows === undefined) process.disconnect();
    else process.send(rows, () => process.disconnect());
  });
`;

type ThreadRow = { path: string } & Thread;

function readT3(file: string, kind: "threads" | "projects"): Promise<unknown[] | undefined> {
  const root = join(cacheDir(process.env, process.platform, homedir()), "t3-snapshots");
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", T3_READER, "--", file, root, kind], {
      signal: AbortSignal.timeout(2000),
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: {},
    });
    let rows: unknown[] | undefined;
    let dir: string | undefined;
    let failed = false;
    child.on("message", (message) => {
      if (Array.isArray(message)) rows = message;
      else if (typeof message === "string") dir = message;
    });
    child.once("error", () => {
      failed = true;
    });
    child.once("close", async (code) => {
      if (code === 0 && !failed) return resolve(rows);
      if (dir !== undefined) {
        try {
          await rm(dir, { recursive: true, force: true });
        } catch {
          // The next live read can retry cleanup once the child is gone.
        }
      }
      resolve(undefined);
    });
  });
}

function isOpen(thread: Thread): boolean {
  return thread.deletedAt === null && thread.archivedAt === null;
}

export function t3Database(home: string): string | undefined {
  return physicalPath(join(home, ".t3", "userdata", "statev2.sqlite"));
}

/** Threads by physical worktree path; undefined when the database can't be read. */
export async function t3Threads(file: string): Promise<Map<string, Thread> | undefined> {
  try {
    // SAFETY: the child selects these columns for the threads query.
    const rows = (await readT3(file, "threads")) as ThreadRow[] | undefined;
    if (rows === undefined) return undefined;
    const threads = new Map<string, Thread>();
    const keys = new Map<string, string>();
    for (const { path, ...thread } of rows) {
      let key = keys.get(path);
      if (key === undefined) keys.set(path, (key = physicalPath(path) ?? resolve(path)));
      const previous = threads.get(key);
      if (previous === undefined || !isOpen(previous)) threads.set(key, thread);
    }
    return threads;
  } catch {
    // Missing, unreadable or unfamiliar T3 databases cannot clear the thread veto.
    return undefined;
  }
}

/** Projects are optional; the worktree roots can still answer if the database cannot. */
export async function t3ProjectRoots(file: string): Promise<string[]> {
  try {
    // SAFETY: the child selects the root column for the projects query.
    const rows = (await readT3(file, "projects")) as { root: unknown }[] | undefined;
    return (rows ?? []).flatMap(({ root }) =>
      typeof root === "string" && isAbsolute(root) ? [root] : [],
    );
  } catch {
    // Missing, unreadable or unfamiliar T3 databases leave discovery to the worktrees.
    return [];
  }
}

/** Threads that read places at once: a cold disk answers many small reads in parallel far sooner. */
const THREADS = Math.min(8, availableParallelism());

interface Job {
  input: DiscoveryInput;
  /** This thread reads the places whose position modulo `shares` is `share`. */
  share: number;
  shares: number;
}

/** The discovery itself, as each worker runs it; `send` gets places as soon as they are read. */
async function run({ input, share, shares }: Job, send: (message: Message) => void): Promise<void> {
  // Every thread lists the roots, which is cheap next to reading the places; the first reports them.
  const places = findPlaces(input, (found) => {
    if (share === 0) send({ type: "places", places: found });
  });
  if (input.threads && share === 0) {
    const database = t3Database(input.home);
    const threads = database === undefined ? undefined : await t3Threads(database);
    send({
      type: "threads",
      threads: threads === undefined ? null : [...threads],
      ...(database === undefined ? {} : { database }),
    });
  }
  const repos = new Set<string>();
  const read = (batch: readonly Place[]) => {
    for (let i = 0; i < batch.length; i += BATCH) {
      const seen = batch.slice(i, i + BATCH).map(see);
      for (const s of seen) if (s.git !== undefined) repos.add(s.git.main);
      send({ type: "seen", seen });
    }
  };
  const mine = places.filter((_, i) => i % shares === share);
  // Checkouts first: git needs them early, and a deadline that cuts discovery cuts leftovers.
  read(mine.filter((p) => p.kind !== "leftover"));
  read(mine.filter((p) => p.kind === "leftover"));
  // Claude Code keeps worktrees inside the repository, so look in each repository this thread
  // found; two threads that found the same one both report it, and the caller keeps one.
  const known = new Set(places.map((place) => place.path));
  for (const repo of repos) {
    const dir = physicalPath(join(repo, ".claude", "worktrees"));
    if (dir === undefined || !lstat(dir)?.isDirectory()) continue;
    const more = [...listRoot({ dir, agent: "Claude Code" })].filter(
      (place) => !known.has(place.path),
    );
    for (const place of more) known.add(place.path);
    if (more.length === 0) continue;
    send({ type: "places", places: more });
    read(more);
  }
  send({ type: "done" });
}

/**
 * Reads the agents' roots in worker threads until `deadline` (a `performance.now()` time). What
 * they haven't read by then is left out of `seen`, and `complete` is false.
 */
export function discover(input: DiscoveryInput, deadline: number): Promise<Discovery> {
  const result: Discovery = { places: [], seen: new Map(), threads: undefined, complete: false };
  if (performance.now() >= deadline) return Promise.resolve(result);
  return new Promise((done, fail) => {
    const listed = new Set<string>();
    const workers = Array.from(
      { length: THREADS },
      (_, share) =>
        new Worker(new URL(import.meta.url), {
          workerData: { whatfreesDiscovery: { input, share, shares: THREADS } satisfies Job },
        }),
    );
    let running = workers.length;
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
          for (const place of message.places)
            if (!listed.has(place.path)) {
              listed.add(place.path);
              result.places.push(place);
            }
        } else if (message.type === "seen")
          for (const s of message.seen) result.seen.set(s.place.path, s);
        else if (message.type === "threads") {
          result.threads = message.threads === null ? undefined : new Map(message.threads);
          if (message.database !== undefined) result.database = message.database;
        } else {
          finished = true;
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
if (job !== undefined) await run(job, (message) => parentPort!.postMessage(message));
