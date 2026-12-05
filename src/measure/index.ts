import { lstatSync, statfsSync } from "node:fs";
import { resolve } from "node:path";
import { Worker } from "node:worker_threads";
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
  return (await measureWithOutcome(paths, options)).measured;
}

export async function measureWithOutcome(
  paths: readonly string[],
  options: MeasureOptions,
): Promise<{ measured: Measured[]; timedOut: boolean }> {
  const { deadlineMs = Infinity, workers = 4, signal } = options;
  signal?.throwIfAborted();
  const roots: Root[] = [];
  const queue: WalkTask[] = [];
  for (const path of paths) {
    const root = openRoot(resolve(path));
    if (root.pending > 0) queue.push({ root: roots.length, dev: root.dev, dirs: [root.path] });
    roots.push(root);
  }

  if (queue.length > 0 && deadlineMs > 0) {
    if (workers > 0) await walkInPool(roots, queue, workers, deadlineMs, signal);
    else walkHere(roots, queue, deadlineMs, signal);
  }
  return {
    measured: roots.map(result),
    timedOut: roots.some((root) => root.cut || root.pending > 0),
  };
}

/** Free and total bytes of the file system holding `path`. `free` is what an unprivileged process may still write. */
export function diskUsage(path: string): { free: number; total: number } {
  const fs = statfsSync(path);
  return { free: fs.bavail * fs.bsize, total: fs.blocks * fs.bsize };
}

function openRoot(path: string): Root {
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
  let st;
  try {
    st = lstatSync(path);
  } catch (error) {
    root.error = (error as NodeJS.ErrnoException).code;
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

/** `statfs` type of APFS on macOS (`VT_APFS`). */
const VT_APFS = 23;

/**
 * APFS clones (`cp -c`, Finder copies) share blocks with their source, and nothing `stat` returns
 * tells a clone from a plain file, so a tree there may free less than its blocks. It is an upper bound.
 */
function mayShareBlocks(path: string): boolean {
  if (process.platform !== "darwin") return false;
  try {
    return statfsSync(path).type === VT_APFS;
  } catch {
    return true;
  }
}

function result(root: Root): Measured {
  const precision: Precision = !root.started
    ? "unmeasured"
    : root.short || root.cut || root.pending > 0
      ? "lower-bound"
      : mayShareBlocks(root.path)
        ? "upper-bound"
        : "exact";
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

function walkInPool(
  roots: Root[],
  queue: WalkTask[],
  size: number,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const shared = new SharedArrayBuffer(8);
  const control = new Int32Array(shared);
  const pool = Array.from(
    { length: size },
    () => new Worker(walkerSource, { eval: true, workerData: shared }),
  );
  const idle: Worker[] = [];
  let busy = 0;

  return new Promise<void>((done, fail) => {
    let timer: NodeJS.Timeout | undefined;
    let grace: NodeJS.Timeout | undefined;
    const finish = (error?: unknown) => {
      clearTimeout(timer);
      clearTimeout(grace);
      signal?.removeEventListener("abort", abort);
      for (const worker of pool) void worker.terminate();
      if (error === undefined) done();
      else fail(error);
    };
    const stop = () => {
      Atomics.store(control, 0, 1);
      // A walker stuck in a slow read is dropped; its tree stays a lower bound.
      grace = setTimeout(finish, 200);
      if (busy === 0) finish();
    };
    const abort = () => finish(signal?.reason);
    const dispatch = () => {
      while (idle.length > 0 && queue.length > 0 && Atomics.load(control, 0) === 0) {
        busy++;
        idle.pop()!.postMessage(queue.shift());
      }
      Atomics.store(control, 1, queue.length === 0 ? idle.length : 0);
      if (busy === 0) finish();
    };

    for (const worker of pool) {
      worker.on("error", finish);
      worker.on(
        "message",
        (message: { type: "split"; task: WalkTask } | { type: "done"; result: WalkResult }) => {
          if (message.type === "split") {
            roots[message.task.root]!.pending++;
            queue.unshift(message.task);
          } else {
            busy--;
            collect(roots, message.result);
            idle.push(worker);
          }
          dispatch();
        },
      );
      idle.push(worker);
    }
    if (Number.isFinite(deadlineMs)) timer = setTimeout(stop, Math.max(0, deadlineMs));
    signal?.addEventListener("abort", abort, { once: true });
    dispatch();
  });
}
