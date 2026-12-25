// What sits in the agents' worktree roots, read from disk without running git: each place's kind,
// git metadata, last change and the stamps that tell whether an earlier run's facts still hold,
// plus the thread records of hosts that keep them. `discover` reads it all in worker threads, so a
// slow disk stalls them instead of the event loop, and the caller can cut them off at its
// deadline: one thread lists the roots and hands what it finds to the others, which read each
// place. A host's threads are read by `readHostThreads` in a process of its own, started before
// discovery.
import { spawn } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { availableParallelism, homedir } from "node:os";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import type { HostPaths } from "whohosts";
import type { Adapter, ThreadRow } from "whohosts/adapters";
import { adapters, adapterModule } from "./host-adapters.ts";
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
  /** The root it was listed under; a path `whatfrees check` is given has none. */
  root?: string;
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
  /** The name of the host whose thread it is. */
  host: string;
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
  /** False when the deadline cut discovery short. */
  complete: boolean;
  /** Whether the roots were listed to the end, so `places` holds every place, read or not. */
  listed: boolean;
  /** Roots listed without errors and not known to have unreadable Claude associations. */
  coveredRoots: Set<string>;
  /**
   * Claude Code's worktree folders in the repositories of the checkouts read, empty ones included,
   * with the roots those checkouts are under.
   */
  claude: ClaudeFolders;
  /** Claude Code folders confirmed absent or listed without errors this run. */
  claudeChecked: Set<string>;
  /** The earlier probes still valid and the new ones, to keep for the next run. */
  probes: Probes;
  /** What each folder listed held this run, to keep for the next run. */
  listing: Listing;
}

/**
 * Whether a folder with no `.git` groups checkouts, by its path, with the mtime it had when its
 * children were probed. Adding or removing a child changes that mtime; a child that gains or loses
 * a `.git` later doesn't, and `whatfrees check` probes again before a delete.
 */
export type Probes = Record<string, [mtimeMs: number, groups: boolean]>;

/** Claude Code's worktree folders by path, with the roots of the checkouts that led to them. */
export type ClaudeFolders = Record<string, string[]>;

/**
 * What a listed folder held, by name: a checkout, a folder without `.git`, a file, or something
 * else. A name listed before keeps its kind, so only new names are probed; a folder is probed
 * every time, since it can gain a `.git` or checkouts.
 */
export type Listing = Record<
  string,
  Record<string, "worktree" | "clone" | "folder" | "file" | "other">
>;

export interface DiscoveryInput {
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  /** Extra directories from `--root`. */
  roots: readonly string[];
  /** Probes from earlier runs. */
  probes?: Probes;
  /** The listing an earlier run made. */
  listing?: Listing;
}

type Message =
  | { type: "places"; places: Place[]; probes?: Probes; listing?: Listing }
  | { type: "seen"; seen: Seen[] }
  /** A checkout reached a Claude Code folder, or couldn't tell whether one exists. */
  | { type: "claude"; path: string; dir: string | undefined }
  | { type: "claude-checked"; dir: string }
  /** A reading thread finished what it was sent and wants more. */
  | { type: "idle" }
  | { type: "done"; roots?: string[] };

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

export function list(dir: string, onError?: () => void): string[] {
  try {
    return readdirSync(dir);
  } catch {
    // Missing, a file, or not ours to read: nothing in it to list.
    onError?.();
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
    ...adapters.flatMap((adapter) => {
      const { worktrees } = adapter.paths(home);
      return worktrees === undefined ? [] : [{ dir: worktrees, agent: adapter.host.name }];
    }),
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
  const file = join(env.CLAUDE_CONFIG_DIR ?? home, ".claude.json");
  try {
    const st = statSync(file, { throwIfNoEntry: false });
    if (st === undefined) return [];
    const stamp = `${st.ino}:${st.size}:${st.mtimeMs}`;
    const last = projectsRead.get(file);
    if (last?.stamp === stamp) return last.projects;
    const projects = readClaudeProjects(file);
    if (projects === undefined) return [];
    projectsRead.set(file, { stamp, projects });
    return projects;
  } catch {
    // An inaccessible Claude config must not hide the other agents' roots.
    return [];
  }
}

/**
 * What each `~/.claude.json` named, parsed again only when the file changes: several sources ask
 * in each scan, and it can be large.
 */
const projectsRead = new Map<string, { stamp: string; projects: string[] }>();

function readClaudeProjects(file: string): string[] | undefined {
  const text = readText(file);
  if (text === undefined) return undefined;
  try {
    const data: unknown = JSON.parse(text);
    const projects =
      typeof data === "object" && data !== null && "projects" in data ? data.projects : undefined;
    if (typeof projects !== "object" || projects === null) return [];
    return Object.keys(projects).map((path) => path.split("/.claude/worktrees/")[0]!);
  } catch {
    // Claude Code rewrites this file often; a half-written one only hides its own projects.
    return undefined;
  }
}

function hasGit(path: string): boolean {
  return existsSync(join(path, ".git"));
}

export function groupsCheckouts(dir: string, onError?: () => void): boolean {
  return list(dir, onError).some((name) => hasGit(join(dir, name)));
}

/** Earlier probes and listing to reuse, and the ones that hold this run, reused or new. */
interface ProbeLog {
  earlier: Probes;
  made: Probes;
  known: Listing;
  listed: Listing;
}

function entries(dir: string, onError?: () => void) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    // Missing, a file, or not ours to read: nothing in it to list.
    onError?.();
    return [];
  }
}

/** `groupsCheckouts`, unless an earlier probe of the folder at the same mtime answered it. */
function probed(path: string, mtimeMs: number, log: ProbeLog | undefined, onError?: () => void) {
  const known = log?.earlier[path];
  let failed = false;
  const probe: [number, boolean] =
    known !== undefined && known[0] === mtimeMs
      ? known
      : [
          mtimeMs,
          groupsCheckouts(path, () => {
            failed = true;
            onError?.();
          }),
        ];
  if (log !== undefined && !failed) log.made[path] = probe;
  return probe[1];
}

/**
 * What a root holds. A folder with no `.git` whose children have one groups checkouts, as
 * `<project>/<worktree>` does in some hosts, Codex's `<bucket>/<repo>` and Conductor's `<repo>/<workspace>`
 * do, so its children are listed instead.
 */
function* listRoot(
  root: Root,
  dir = root.dir,
  depth = 0,
  probes?: ProbeLog,
  onError?: () => void,
): Generator<Place> {
  const known = probes && Object.hasOwn(probes.known, dir) ? probes.known[dir] : undefined;
  for (const dirent of entries(dir, onError)) {
    const path = join(dir, dirent.name);
    // A kind listed before stands only while the entry is still that type of file, so a file
    // replaced by a checkout is probed again. Folders are probed every time.
    const was =
      known !== undefined && Object.hasOwn(known, dirent.name) ? known[dirent.name] : undefined;
    let kind: Listing[string][string] | undefined =
      was === "file"
        ? dirent.isFile()
          ? was
          : undefined
        : was === "worktree" || was === "clone"
          ? dirent.isDirectory()
            ? was
            : undefined
          : was === "other" && !dirent.isDirectory() && !dirent.isFile()
            ? was
            : undefined;
    if (kind === undefined) {
      const dotgit = dirent.isDirectory() ? lstat(join(path, ".git")) : undefined;
      kind = dirent.isDirectory()
        ? dotgit === undefined
          ? "folder"
          : dotgit.isDirectory()
            ? "clone"
            : "worktree"
        : dirent.isFile()
          ? "file"
          : "other";
    }
    if (probes !== undefined) {
      const names = Object.hasOwn(probes.listed, dir) ? probes.listed[dir]! : {};
      names[dirent.name] = kind;
      probes.listed[dir] = names;
    }
    if (kind === "worktree" || kind === "clone") {
      yield { path, agent: root.agent, root: root.dir, kind };
      continue;
    }
    if (kind === "folder" && depth === 0) {
      const st = lstat(path);
      if (st?.isDirectory() && probed(path, st.mtimeMs, probes, onError)) {
        yield* listRoot(root, path, depth + 1, probes, onError);
        continue;
      }
    }
    yield {
      path,
      agent: root.agent,
      root: root.dir,
      kind: "leftover",
      agentFile: kind === "file" && root.agent !== "--root",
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
    // git strips only trailing CR and LF (`read_gitfile_gently` in git's setup.c), so any other
    // whitespace, a no-break space included, is part of the path.
    const pointer = /^gitdir: ([^\r\n]+)[\r\n]*$/.exec(text ?? "")?.[1];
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

// SQLite opens the `-wal` read-write even for a read-only connection, so only its own logic keeps
// it from writing the host's files. While the host runs, the reader works on a snapshot instead: a
// hard link to the main file, opened read-only, and a private copy of the WAL. SQLite rebuilds its
// own index from that copy and never opens the host's SHM. The adapter's own `state` reads run in
// that process, on that snapshot. Without sidecars the reader can use an
// immutable connection. A rollback journal can only be recovered by writing.
const STATE_READER = String.raw`
  const { DatabaseSync } = require('node:sqlite');
  const { closeSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, writeSync } = require('node:fs');
  const { join } = require('node:path');
  const { pathToFileURL } = require('node:url');
  const [file, root, method, hostId, moduleUrl] = process.argv.slice(1);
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
  function query(uri, state) {
    const db = new DatabaseSync(uri.href, { readOnly: true });
    try {
      db.exec('pragma temp_store = memory; begin');
      return state[method]((sql) => db.prepare(sql).all());
    } finally {
      db.close();
    }
  }
  // The WAL's header and the frames that carry its salts: SQLite stops reading at the first frame
  // that doesn't, so the frames past it, from before the host's last checkpoint, need no copy.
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
  async function attempt(number, state) {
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
    const rows = query(uri, state);
    // A TRUNCATE checkpoint can reset a backfilled WAL without touching the main file.
    if (stamp(file, idle) !== before || stamp(wal) !== walBefore || stat(file + '-journal')) return;
    if (idle && sidecars().length > 0) return;
    return rows;
  }
  async function read() {
    const { adapters } = await import(moduleUrl);
    const state = adapters.find((adapter) => adapter.host.id === hostId).state;
    try {
      for (let attemptNumber = 0; attemptNumber < 2; attemptNumber++) {
        try {
          const rows = await attempt(attemptNumber, state);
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

/** A host with a worktrees folder, as it lives on this machine. */
export interface HostSite {
  adapter: Adapter;
  paths: HostPaths;
  /** The physical worktrees folder, when it exists. */
  worktrees?: string;
  /** The physical thread database, when the adapter has state and the file exists. */
  database?: string;
}

/** Every adapter's places on this machine; folders that don't exist are left out. */
export function hostSites(home: string): HostSite[] {
  return adapters.map((adapter) => {
    const paths = adapter.paths(home);
    const worktrees = paths.worktrees === undefined ? undefined : physicalPath(paths.worktrees);
    const database =
      adapter.state === undefined || paths.stateDb === undefined
        ? undefined
        : physicalPath(paths.stateDb);
    return {
      adapter,
      paths,
      ...(worktrees === undefined ? {} : { worktrees }),
      ...(database === undefined ? {} : { database }),
    };
  });
}

/** How long a thread read may take when the caller gives it no deadline. */
const THREAD_READ_MS = 2000;

function readState(
  site: HostSite,
  database: string,
  method: "threads" | "projectRoots",
  timeoutMs = THREAD_READ_MS,
): Promise<unknown[] | undefined> {
  const root = join(cacheDir(process.env, process.platform, homedir()), "host-snapshots");
  const args = ["--", database, root, method, site.adapter.host.id, adapterModule];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", STATE_READER, ...args], {
      signal: AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs))),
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

function addThread(threads: Map<string, Thread>, key: string, thread: Thread) {
  const previous = threads.get(key);
  if (previous === undefined || !isOpen(previous)) threads.set(key, thread);
}

/**
 * Threads by physical worktree path; undefined when the database can't be read within
 * `timeoutMs`. Most recorded paths are gone, so each is resolved through its folder, and only an
 * open thread's own path is followed when it's a symlink.
 */
async function hostThreads(
  site: HostSite,
  timeoutMs = THREAD_READ_MS,
): Promise<Map<string, Thread> | undefined> {
  const { database } = site;
  if (database === undefined) return undefined;
  // SAFETY: the adapter's `threads` returns these rows.
  const rows = (await readState(site, database, "threads", timeoutMs)) as ThreadRow[] | undefined;
  if (rows === undefined) return undefined;
  const threads = new Map<string, Thread>();
  const folders = new Map<string, string>();
  for (const { path, ...row } of rows) {
    const thread = { ...row, host: site.adapter.host.name };
    const dir = dirname(resolve(path));
    let folder = folders.get(dir);
    if (folder === undefined) folders.set(dir, (folder = physicalPath(dir) ?? dir));
    addThread(threads, join(folder, basename(path)), thread);
    // An open thread vetoes whatever its path leads to.
    if (isOpen(thread) && lstat(path)?.isSymbolicLink()) {
      const target = physicalPath(path);
      if (target !== undefined) addThread(threads, target, thread);
    }
  }
  return threads;
}

/** Projects are optional; the worktree roots can still answer if the database cannot. */
export async function hostProjectRoots(site: HostSite): Promise<string[]> {
  const { database } = site;
  if (database === undefined) return [];
  // SAFETY: the adapter's `projectRoots` returns these strings.
  const rows = (await readState(site, database, "projectRoots")) as string[] | undefined;
  return rows ?? [];
}

/**
 * Reads the threads of every host in `sites` that has a database, giving up at `deadline` (a
 * `performance.now()` time). Undefined when any read failed: the answer would have gaps.
 */
export async function readHostThreads(
  sites: readonly HostSite[],
  deadline: number,
): Promise<Map<string, Thread> | undefined> {
  const timeoutMs = Number.isFinite(deadline) ? deadline - performance.now() : THREAD_READ_MS;
  if (timeoutMs <= 0) return undefined;
  const reads = await Promise.all(sites.map((site) => hostThreads(site, timeoutMs)));
  const threads = new Map<string, Thread>();
  for (const read of reads) {
    if (read === undefined) return undefined;
    for (const [key, thread] of read) addThread(threads, key, thread);
  }
  return threads;
}

/** Threads that read places at once: a cold disk answers many small reads in parallel far sooner. */
const THREADS = Math.max(1, Math.min(8, availableParallelism()) - 1);
/**
 * Discovery shorter than this lists places but starts no reading threads: starting them takes
 * about as long, and the places go out as their records. Such a discovery is never complete:
 * Claude Code's worktrees are found by reading the checkouts.
 */
const READ_MIN_MS = 250;

type Job = { role: "list"; input: DiscoveryInput } | { role: "read" };

/**
 * Lists the roots once, sending places in batches as it finds them with the probes made since the
 * last batch, so a listing the deadline cuts still leaves its probes for the next run.
 */
function listing(input: DiscoveryInput, send: (message: Message) => void): void {
  const log: ProbeLog = {
    earlier: input.probes ?? {},
    made: {},
    known: input.listing ?? {},
    listed: {},
  };
  const flush = (places: Place[]) => {
    send({ type: "places", places, probes: log.made, listing: log.listed });
    log.made = {};
    log.listed = {};
  };
  const listed = new Set<string>();
  const covered: string[] = [];
  for (const root of agentRoots(input, input.roots)) {
    if (listed.has(root.dir)) continue;
    listed.add(root.dir);
    let failed = false;
    let batch: Place[] = [];
    for (const place of listRoot(root, root.dir, 0, log, () => {
      failed = true;
    })) {
      batch.push(place);
      if (batch.length === BATCH) {
        flush(batch);
        batch = [];
      }
    }
    if (batch.length > 0) flush(batch);
    if (!failed) covered.push(root.dir);
  }
  send({ type: "done", roots: covered });
}

function leadsToClaude(place: Place): place is Place & { root: string } {
  return place.root !== undefined && place.agent !== "Claude Code" && place.kind !== "leftover";
}

/**
 * Reads the places it's sent, checkouts first in each batch, and lists Claude Code's worktrees in
 * each repository the first time it meets one, so a deadline that cuts discovery still finds them.
 */
function reading(send: (message: Message) => void): (order: Order) => void {
  const repos = new Map<string, { dir: string | undefined; uncertain: boolean }>();
  const meet = ({ place, git, gitIssue }: Seen) => {
    if (!leadsToClaude(place)) return;
    if (git === undefined) {
      if (!gitIssue?.missingGitdir) send({ type: "claude", path: place.path, dir: undefined });
      return;
    }
    let repo = repos.get(git.main);
    if (repo === undefined) {
      const path = join(git.main, ".claude", "worktrees");
      let dir: string | undefined;
      let uncertain = false;
      try {
        dir = realpathSync(path);
      } catch (error) {
        // SAFETY: realpathSync throws only Node system errors, which carry `code`.
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") send({ type: "claude-checked", dir: path });
        else uncertain = true;
      }
      repo = { dir: dir && lstat(dir)?.isDirectory() ? dir : undefined, uncertain };
      repos.set(git.main, repo);
      // Two threads that met the same repository both list it; the parent keeps each place once
      // and hands it to the next idle thread.
      if (repo.dir !== undefined) {
        let failed = false;
        const places = [
          ...listRoot({ dir: repo.dir, agent: "Claude Code" }, repo.dir, 0, undefined, () => {
            failed = true;
          }),
        ];
        if (places.length > 0) send({ type: "places", places });
        if (!failed) send({ type: "claude-checked", dir: repo.dir });
      }
    }
    if (repo.dir !== undefined || repo.uncertain)
      send({ type: "claude", path: place.path, dir: repo.dir });
  };
  const read = (batch: readonly Place[]) => {
    for (let i = 0; i < batch.length; i += BATCH) {
      const seen = batch.slice(i, i + BATCH).map(see);
      send({ type: "seen", seen });
      for (const s of seen) meet(s);
    }
  };
  return (order) => {
    if (order.type === "end") return send({ type: "done" });
    // Checkouts first: git needs them early, and a deadline that cuts discovery cuts leftovers.
    read(order.places.filter((p) => p.kind !== "leftover"));
    read(order.places.filter((p) => p.kind === "leftover"));
    send({ type: "idle" });
  };
}

/** Places a reading thread is handed at a time: small, so the most wanted are read first. */
const CHUNK = 8;

/**
 * Reads the agents' roots in worker threads until `deadline` (a `performance.now()` time). What
 * they haven't read by then is left out of `seen`, and `complete` is false. Starting the threads
 * takes the same time whatever the budget, 0.2 to 0.7 s on a busy machine, so the time until the
 * listing thread is up moves `deadline` back, never past `listDeadline`. A listing still going at
 * `deadline` may go on until `listDeadline`, so every place is at least listed. Places are read
 * in the order of `rank`, lowest first, among those listed so far.
 */
export function discover(
  input: DiscoveryInput,
  firstDeadline: number,
  rank: (path: string) => number = () => 0,
  listDeadline = firstDeadline,
): Promise<Discovery> {
  const result: Discovery = {
    places: [],
    seen: new Map(),
    complete: false,
    listed: false,
    coveredRoots: new Set(),
    claude: {},
    claudeChecked: new Set(),
    probes: {},
    listing: {},
  };
  if (performance.now() >= firstDeadline) return Promise.resolve(result);
  let deadline = firstDeadline;
  return new Promise((done, fail) => {
    const listed = new Map<string, Place>();
    const checkoutRoots = new Map<string, Set<string>>();
    const checkoutClaude = new Map<string, string | undefined>();
    const uncovered = new Set<string>();
    const associate = (dir: string | undefined, root: string) => {
      if (dir === undefined) {
        uncovered.add(root);
        result.coveredRoots.delete(root);
        return;
      }
      const roots = Object.hasOwn(result.claude, dir) ? result.claude[dir]! : [];
      if (!roots.includes(root)) result.claude[dir] = [...roots, root];
    };
    const spawn = (job: Job) =>
      new Worker(new URL(import.meta.url), { workerData: { whatfreesDiscovery: job } });
    const lister = spawn({ role: "list", input });
    const readers = Array.from(
      { length: deadline - performance.now() < READ_MIN_MS ? 0 : THREADS },
      () => spawn({ role: "read" }),
    );
    const workers = [lister, ...readers];
    const spawnedAt = performance.now();
    let running = workers.length;
    let listing = true;
    let overtime = false;
    // Places listed but not yet handed out, the most wanted last so `pop` takes it.
    const queue: { place: Place; rank: number }[] = [];
    const idle = new Set(readers);
    const ended = new Set<Worker>();
    const feed = () => {
      if (overtime || performance.now() >= deadline) return;
      for (const reader of idle) {
        if (queue.length === 0) {
          // A reader still reading may yet find Claude Code's worktrees for the others to read.
          if (listing || idle.size + ended.size < readers.length) return;
          reader.postMessage({ type: "end" } satisfies Order);
          ended.add(reader);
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
    const finishBy = (at: number) =>
      Number.isFinite(at) ? setTimeout(finish, Math.max(0, at - performance.now())) : undefined;
    // The deadline moves once the listing thread is up, so until then only its last possible time ends it.
    let timer = finishBy(listDeadline);
    lister.once("online", () => {
      deadline = Math.min(deadline + (performance.now() - spawnedAt), listDeadline);
      clearTimeout(timer);
      timer = Number.isFinite(deadline)
        ? setTimeout(
            () => {
              if (!listing || listDeadline <= deadline) return finish();
              overtime = true;
              timer = finishBy(listDeadline);
            },
            Math.max(0, deadline - performance.now()),
          )
        : undefined;
    });
    for (const worker of workers) {
      let finished = false;
      worker.on("error", finish);
      worker.on("exit", () => {
        if (!finished) finish(new Error("whatfrees' discovery thread exited early."));
      });
      worker.on("message", (message: Message) => {
        if (message.type === "places") {
          Object.assign(result.probes, message.probes);
          for (const [dir, names] of Object.entries(message.listing ?? {}))
            result.listing[dir] = {
              ...(Object.hasOwn(result.listing, dir) ? result.listing[dir] : {}),
              ...names,
            };
          const fresh: Place[] = [];
          for (const place of message.places) {
            if (!listed.has(place.path)) {
              listed.set(place.path, place);
              result.places.push(place);
              fresh.push(place);
            } else if (leadsToClaude(place) && !checkoutRoots.has(place.path)) {
              fresh.push(place);
            }
            if (!leadsToClaude(place)) continue;
            const roots = checkoutRoots.get(place.path) ?? new Set<string>();
            checkoutRoots.set(place.path, roots);
            roots.add(place.root);
            if (checkoutClaude.has(place.path))
              associate(checkoutClaude.get(place.path), place.root);
          }
          // Places wait for an idle reader, the Claude Code worktrees a reader found among them.
          if (readers.length > 0 && !overtime) {
            for (const place of fresh) queue.push({ place, rank: rank(place.path) });
            queue.sort((a, b) => b.rank - a.rank);
            feed();
          }
        } else if (message.type === "idle") {
          idle.add(worker);
          feed();
        } else if (message.type === "seen") {
          for (const s of message.seen) {
            const first = listed.get(s.place.path);
            if (first && s.place.root === first.root && s.place.agent === first.agent)
              result.seen.set(s.place.path, s);
          }
        } else if (message.type === "claude") {
          checkoutClaude.set(message.path, message.dir);
          for (const root of checkoutRoots.get(message.path) ?? []) associate(message.dir, root);
        } else if (message.type === "claude-checked") result.claudeChecked.add(message.dir);
        else {
          finished = true;
          if (worker === lister) {
            listing = false;
            result.listed = true;
            for (const root of message.roots ?? [])
              if (!uncovered.has(root)) result.coveredRoots.add(root);
            if (result.places.length === 0) {
              result.complete = true;
              return finish();
            }
            if (overtime) return finish();
            feed();
          }
          if (--running > 0) return;
          result.complete = readers.length > 0;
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
if (job?.role === "list") listing(job.input, send);
else if (job?.role === "read") parentPort!.on("message", reading(send));
