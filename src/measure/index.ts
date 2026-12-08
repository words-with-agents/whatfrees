import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, statfsSync, type Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { writeAtomically } from "../cache.ts";
import { by } from "../deadline.ts";
import { mapTree, type Mapped } from "./map.ts";
import { walkDirs, walkerSource } from "./walk.ts";
import type { WalkResult, WalkTask } from "./walk.ts";

export type Precision = "exact" | "lower-bound" | "upper-bound" | "unmeasured";

export interface Measured {
  path: string;
  /** Bytes that deleting the path frees: blocks of every file whose links are all inside it. */
  frees: number;
  /** Bytes the path takes on disk, each inode once, as `du -sk` counts them. `frees + shared`. */
  apparent: number;
  /** Bytes of hard-linked files that also have links outside the path, so deleting it keeps them. */
  shared: number;
  /** `exact` when the whole tree was read, `lower-bound` when the deadline or an unreadable directory cut it short, `upper-bound` when the tree is whole but may hold APFS clones, `unmeasured` when it was never reached. */
  precision: Precision;
  /** Entries that are not directories: files, symlinks, sockets. */
  files: number;
  /** Error code when the path itself could not be read, such as `ENOENT`. */
  error?: string;
}

export interface MeasureOptions {
  /** Time budget in milliseconds. Paths still being read when it runs out come back as lower bounds. */
  deadlineMs?: number;
  /** Walker threads. 0 walks in the calling thread. */
  workers?: number;
  signal?: AbortSignal;
}

interface Root {
  path: string;
  dev: number;
  owned: number;
  files: number;
  /** Hard-linked files by inode: links seen, nlink, blocks. */
  linked: Map<number, [number, number, number]>;
  pending: number;
  started: boolean;
  short: boolean;
  cut: boolean;
  error?: string;
}

/**
 * Measures what deleting each path would free, reading the trees in parallel
 * without following symlinks or crossing into other file systems. Reads only.
 */
export async function measure(
  paths: readonly string[],
  options: MeasureOptions = {},
): Promise<Measured[]> {
  const { deadlineMs = Infinity, workers = 4, signal } = options;
  const pool = createWalkPool({
    workers,
    deadline: performance.now() + deadlineMs,
    ...(signal === undefined ? {} : { signal }),
  });
  try {
    return (await pool.measure(paths)).measured;
  } finally {
    pool.close();
  }
}

export interface WalkPoolOptions {
  /** Walker threads, started when there is something to walk. 0 walks in the calling thread. */
  workers?: number;
  /** `performance.now()` time when every walk stops; what's unread by then stays a lower bound. */
  deadline?: number;
  signal?: AbortSignal;
}

export interface WalkPool {
  /**
   * Measures `paths` with the pool's walkers, alongside whatever else they walk. `later` paths
   * wait until no other path is waiting.
   */
  measure(
    paths: readonly string[],
    options?: { later?: boolean },
  ): Promise<{ measured: Measured[]; timedOut: boolean }>;
  /** Ends every walk now, as the deadline would: what's unread stays a lower bound. */
  stop(): void;
  /** Stops the walkers; measurements still running come back as lower bounds. */
  close(): void;
}

interface Job {
  later: boolean;
  /** Tasks of these roots queued or being walked. */
  pending: number;
  settle(): void;
  fail(error: unknown): void;
}

/** One set of walker threads for a whole scan, so sources share them instead of each starting its own. */
function createWalkPool(options: WalkPoolOptions = {}): WalkPool {
  const { workers: size = 4, deadline = Infinity, signal } = options;
  const shared = new SharedArrayBuffer(8);
  const control = new Int32Array(shared);
  const roots: Root[] = [];
  const owner: Job[] = [];
  const jobs = new Set<Job>();
  const queue: WalkTask[] = [];
  const later: WalkTask[] = [];
  const pool: Worker[] = [];
  const idle: Worker[] = [];
  let busy = 0;
  let stopped = false;
  let endedEarly = false;
  let grace: NodeJS.Timeout | undefined;

  const shutDown = () => {
    stopped = true;
    Atomics.store(control, 0, 1);
    clearTimeout(timer);
    clearTimeout(grace);
    signal?.removeEventListener("abort", abort);
    for (const worker of pool) void worker.terminate();
    for (const job of jobs) job.settle();
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    Atomics.store(control, 0, 1);
    queue.length = 0;
    later.length = 0;
    // A walker stuck in a slow read is dropped; its tree stays a lower bound.
    grace = setTimeout(shutDown, 50);
    if (busy === 0) shutDown();
  };
  const abort = () => {
    for (const job of jobs) job.fail(signal?.reason);
    shutDown();
  };
  const finished = (job: Job) => {
    if (job.pending === 0) job.settle();
  };
  const dispatch = () => {
    // Every walker starts with the first task: idle ones take halves of the trees others walk.
    const waiting = () => queue.length + later.length;
    if (waiting() > 0 && !stopped) while (pool.length < size) idle.push(spawn());
    while (waiting() > 0 && idle.length > 0 && !stopped) {
      busy++;
      idle.pop()!.postMessage(queue.length > 0 ? queue.shift() : later.shift());
    }
    Atomics.store(control, 1, waiting() === 0 ? idle.length : 0);
    if (stopped && busy === 0) shutDown();
  };
  const spawn = () => {
    const worker = new Worker(walkerSource, { eval: true, workerData: shared });
    worker.on("error", (error) => {
      for (const job of jobs) job.fail(error);
      shutDown();
    });
    worker.on(
      "message",
      (message: { type: "split"; task: WalkTask } | { type: "done"; result: WalkResult }) => {
        const job = owner[(message.type === "split" ? message.task : message.result).root]!;
        if (message.type === "split") {
          roots[message.task.root]!.pending++;
          job.pending++;
          (job.later ? later : queue).unshift(message.task);
        } else {
          busy--;
          collect(roots, message.result);
          job.pending--;
          idle.push(worker);
          finished(job);
        }
        dispatch();
      },
    );
    pool.push(worker);
    return worker;
  };

  const timer = Number.isFinite(deadline)
    ? setTimeout(stop, Math.max(0, deadline - performance.now()))
    : undefined;
  // The pool's deadline must not hold the process open once nothing is being walked.
  timer?.unref();
  signal?.addEventListener("abort", abort, { once: true });

  return {
    async measure(paths, { later: isLater = false } = {}) {
      signal?.throwIfAborted();
      // With walkers, roots open asynchronously so a slow disk doesn't stall the event loop; the
      // calling-thread walk blocks it anyway, and opens them as it goes.
      const opened =
        size > 0
          ? await Promise.all(
              paths.map(async (path) =>
                openRoot(resolve(path), await lstat(resolve(path)).catch(asError)),
              ),
            )
          : paths.map((path) => openRoot(resolve(path), lstatOrError(resolve(path))));
      signal?.throwIfAborted();
      const first = roots.length;
      const { promise, resolve: settle, reject } = Promise.withResolvers<void>();
      const job: Job = {
        later: isLater,
        pending: 0,
        settle: () => {
          jobs.delete(job);
          settle();
        },
        fail: (error) => {
          jobs.delete(job);
          reject(error);
        },
      };
      const tasks: WalkTask[] = [];
      for (const [i, root] of opened.entries()) {
        roots.push(root);
        owner.push(job);
        if (root.pending > 0) tasks.push({ root: first + i, dev: root.dev, dirs: [root.path] });
      }
      if (tasks.length > 0 && !stopped && performance.now() < deadline) {
        if (size > 0) {
          jobs.add(job);
          job.pending = tasks.length;
          (isLater ? later : queue).push(...tasks);
          dispatch();
          await promise;
        } else walkHere(roots, tasks, deadline - performance.now(), signal);
      }
      return {
        measured: opened.map(result),
        timedOut: !endedEarly && opened.some((root) => root.cut || root.pending > 0),
      };
    },
    stop() {
      if (!stopped && performance.now() < deadline) endedEarly = true;
      stop();
    },
    close: shutDown,
  };
}

const self = fileURLToPath(import.meta.url);
/** The child's entry, beside this module: `walk-host.ts` in the sources, `walk-host.mjs` in the package. */
const hostEntry = join(dirname(self), `walk-host${extname(self)}`);

type Walks = Awaited<ReturnType<WalkPool["measure"]>>;
type HostOrder =
  | { type: "measure"; call: number; paths: readonly string[]; later: boolean }
  | { type: "write"; call: number; file: string; text: string; since: number }
  | { type: "map"; call: number; path: string; exclude: readonly string[]; keep: number }
  | { type: "stop" };
type HostReply =
  | { call: number; result: Walks }
  | { call: number; received: true }
  | { call: number; written: true }
  | { call: number; mapped: Mapped }
  | { call: number; error: string };

export interface WalkHost extends WalkPool {
  /**
   * Writes `text` to `file` atomically. It waits until the write is done or until `until`
   * (`performance.now()` time), whichever comes first. The child finishes the write either way,
   * unless a later run wrote the file since this host started, and `close` keeps the channel open
   * until the child has the text. Budgeted writes need a usable child.
   */
  write(file: string, text: string, until: number): Promise<void>;
  /** Maps `path` for `whatfrees map`, with no deadline: see `mapTree`. */
  map(path: string, exclude: readonly string[], keep: number): Promise<Mapped>;
}

/**
 * A walk pool whose threads run in a child process. Before it exits, Node waits for every worker
 * thread to stop, and a thread inside a read on a slow disk stops only when the read returns, which
 * held runs 1–4 s past their deadline. A child process is left behind instead: `close` kills it and
 * this process exits at once. The child also writes files given to `write`, so a slow disk doesn't
 * hold the report either. With no time left when it's created, the pool walks nothing, so it
 * starts no child and only reads the roots' own entries. Bundled into one file with an app, this
 * module has no `walk-host` beside it, and the walkers run in this process.
 */
export function createWalkHost(options: Omit<WalkPoolOptions, "signal"> = {}): WalkHost {
  const { workers = 4, deadline = Infinity } = options;
  if (workers === 0 || performance.now() >= deadline || !existsSync(hostEntry))
    return {
      ...createWalkPool(options),
      async write(file, text, until) {
        if (!Number.isFinite(until)) writeAtomically(file, text);
      },
      map: (path, exclude, keep) => mapTree(path, exclude, keep, workers),
    };
  // The child's clock starts at its own launch, so the deadline travels as wall-clock time.
  // It holds none of this process's output, so whoever reads that sees its end at once.
  const child: ChildProcess = spawn(
    process.execPath,
    [hostEntry, String(workers), String(performance.timeOrigin + deadline)],
    { stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "advanced" },
  );
  const calls = new Map<number, PromiseWithResolvers<Walks> & { paths: readonly string[] }>();
  const writes = new Map<number, PromiseWithResolvers<void>>();
  const maps = new Map<number, PromiseWithResolvers<Mapped>>();
  // Writes whose text is still on its way to the child: closing the channel would cut it.
  const sending = new Set<number>();
  let next = 0;
  let closed = false;
  const since = Date.now();
  const unread = (paths: readonly string[]): Walks => ({
    measured: paths.map((path) => ({
      path: resolve(path),
      frees: 0,
      apparent: 0,
      shared: 0,
      precision: "unmeasured",
      files: 0,
    })),
    timedOut: true,
  });
  const fail = (error: Error) => {
    for (const call of calls.values()) call.reject(error);
    for (const write of writes.values()) write.reject(error);
    for (const map of maps.values()) map.reject(error);
    calls.clear();
    writes.clear();
    maps.clear();
  };
  child.on("message", (reply: HostReply) => {
    if ("received" in reply) {
      sending.delete(reply.call);
      if (closed && sending.size === 0 && child.connected) child.disconnect();
      return;
    }
    const map = maps.get(reply.call);
    if (map !== undefined) {
      maps.delete(reply.call);
      if ("mapped" in reply) map.resolve(reply.mapped);
      else if ("error" in reply) map.reject(new Error(reply.error));
      return;
    }
    const write = writes.get(reply.call);
    if (write !== undefined) {
      writes.delete(reply.call);
      if ("error" in reply) write.reject(new Error(reply.error));
      else write.resolve();
      return;
    }
    const call = calls.get(reply.call);
    calls.delete(reply.call);
    if ("error" in reply) call?.reject(new Error(reply.error));
    else if ("result" in reply) call?.resolve(reply.result);
  });
  child.on("error", fail);
  child.on("exit", (code, signal) => {
    if (!closed || writes.size > 0)
      fail(new Error(`whatfrees' walker process ended (${signal ?? `exit ${code}`}).`));
  });
  const order = (message: HostOrder) => {
    if (!closed && child.connected) child.send(message);
  };
  return {
    measure(paths, { later = false } = {}) {
      if (closed) return Promise.resolve(unread(paths));
      const call = { ...Promise.withResolvers<Walks>(), paths };
      calls.set(next, call);
      order({ type: "measure", call: next++, paths, later });
      return call.promise;
    },
    stop: () => order({ type: "stop" }),
    async write(file, text, until) {
      if (closed || !child.connected) return;
      const write = Promise.withResolvers<void>();
      writes.set(next, write);
      sending.add(next);
      order({ type: "write", call: next++, file, text, since });
      await by(write.promise, until, undefined);
    },
    map(path, exclude, keep) {
      const map = Promise.withResolvers<Mapped>();
      maps.set(next, map);
      order({ type: "map", call: next++, path, exclude, keep });
      return map.promise;
    },
    close() {
      if (closed) return;
      closed = true;
      for (const call of calls.values()) call.resolve(unread(call.paths));
      calls.clear();
      // Its walkers may be inside a read that won't return soon; nothing waits for them. A child
      // still writing ends its walks and exits once the file is in place.
      if (writes.size === 0) child.kill("SIGKILL");
      // A write still on its way holds this process only until the text is in the pipe.
      if (sending.size > 0) child.channel?.unref();
      else if (child.connected) child.disconnect();
      child.unref();
    },
  };
}

/** The child side of `createWalkHost`: one pool, walking what the parent sends and writing files. */
export function serveWalks(workers: number, deadline: number): void {
  const pool = createWalkPool({ workers, deadline: deadline - performance.timeOrigin });
  const reply = (message: HostReply) => {
    if (process.connected) process.send!(message, undefined, {}, () => {});
  };
  process.on("message", (order: HostOrder) => {
    if (order.type === "stop") return pool.stop();
    if (order.type === "map") {
      mapTree(order.path, order.exclude, order.keep, workers).then(
        (mapped) => reply({ call: order.call, mapped }),
        (error: unknown) => reply({ call: order.call, error: String(error) }),
      );
      return;
    }
    if (order.type === "write") {
      reply({ call: order.call, received: true });
      try {
        // A write the disk held up must not undo the records of a run that started after it.
        const st = lstatSync(order.file, { throwIfNoEntry: false });
        if (st === undefined || st.mtimeMs < order.since) writeAtomically(order.file, order.text);
        reply({ call: order.call, written: true });
      } catch (error) {
        reply({ call: order.call, error: String(error) });
      }
      return;
    }
    pool.measure(order.paths, { later: order.later }).then(
      (walks) => reply({ call: order.call, result: walks }),
      (error: unknown) => reply({ call: order.call, error: String(error) }),
    );
  });
  // The scan that started it has its answer; a file it was given still gets written.
  process.on("disconnect", () => process.exit());
}

/** Free and total bytes of the file system holding `path`. `free` is what an unprivileged process may still write. */
export function diskUsage(path: string): { free: number; total: number } {
  const fs = statfsSync(path);
  return { free: fs.bavail * fs.bsize, total: fs.blocks * fs.bsize };
}

// SAFETY: only Node's fs calls throw here, and they throw ErrnoExceptions.
const asError = (error: unknown) => error as NodeJS.ErrnoException;

function lstatOrError(path: string): Stats | NodeJS.ErrnoException {
  try {
    return lstatSync(path);
  } catch (error) {
    return asError(error);
  }
}

/** Starts a root from its lstat, or from the error lstat threw. */
function openRoot(path: string, st: Stats | NodeJS.ErrnoException): Root {
  const root: Root = {
    path,
    dev: 0,
    owned: 0,
    files: 0,
    linked: new Map(),
    pending: 0,
    started: false,
    short: false,
    cut: false,
  };
  if (st instanceof Error) {
    root.error = st.code;
    return root;
  }
  root.dev = st.dev;
  if (st.isDirectory()) {
    root.owned = st.blocks;
    root.pending = 1;
  } else {
    root.started = true;
    root.files = 1;
    if (st.nlink === 1) root.owned = st.blocks;
    else root.linked.set(st.ino, [1, st.nlink, st.blocks]);
  }
  return root;
}

function collect(roots: Root[], walked: WalkResult): void {
  const root = roots[walked.root]!;
  if (walked.read > 0) root.started = true;
  root.pending--;
  root.owned += walked.owned;
  root.files += walked.files;
  if (walked.cut || walked.rest.length > 0) root.cut = true;
  if (walked.errors > 0) root.short = true;
  const links = walked.links;
  for (let i = 0; i < links.length; i += 4) {
    const known = root.linked.get(links[i]!);
    if (known === undefined)
      root.linked.set(links[i]!, [links[i + 1]!, links[i + 2]!, links[i + 3]!]);
    else known[0] += links[i + 1]!;
  }
}

export function completePrecision(): "exact" | "upper-bound" {
  return process.platform === "darwin" ? "upper-bound" : "exact";
}

function result(root: Root): Measured {
  const precision: Precision = !root.started
    ? "unmeasured"
    : root.short || root.cut || root.pending > 0
      ? "lower-bound"
      : completePrecision();
  const base = { path: root.path, ...(root.error === undefined ? {} : { error: root.error }) };
  if (precision === "unmeasured")
    return { ...base, frees: 0, apparent: 0, shared: 0, precision, files: 0 };
  let frees = root.owned;
  let shared = 0;
  for (const [seen, nlink, blocks] of root.linked.values()) {
    if (seen >= nlink) frees += blocks;
    else shared += blocks;
  }
  return {
    ...base,
    frees: frees * 512,
    apparent: (frees + shared) * 512,
    shared: shared * 512,
    precision,
    files: root.files,
  };
}

function walkHere(
  roots: Root[],
  queue: WalkTask[],
  deadlineMs: number,
  signal?: AbortSignal,
): void {
  const stopAt = performance.now() + deadlineMs;
  const shouldStop = () => performance.now() >= stopAt || signal?.aborted === true;
  for (const task of queue) {
    if (shouldStop()) break;
    collect(
      roots,
      walkDirs(
        task,
        shouldStop,
        () => false,
        () => {},
      ),
    );
  }
  signal?.throwIfAborted();
}
