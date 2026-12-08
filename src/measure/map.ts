// The walk behind `whatfrees map`: sizes of the folders and files under one folder, outside a set
// of paths, on one file system. `mapDir` runs in worker threads as source text, as `walkDirs`
// does, so it takes Node's modules from `process.getBuiltinModule` and uses nothing from imports.
import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import { Worker } from "node:worker_threads";
import type { MapRow } from "../schema.ts";

interface MapNode {
  path: string;
  bytes: number;
  file: boolean;
}

interface MapPart {
  path: string;
  /** Bytes under `path` this part counted: the folders handed to other parts count in theirs. */
  bytes: number;
  /** Folders and files of at least `keep` bytes, and folders with a handed-off folder inside. */
  nodes: MapNode[];
  /** Folders whose listing was refused. */
  unreadable: string[];
}

export interface Mapped {
  /** Bytes under the mapped folder outside the excluded paths. */
  bytes: number;
  rows: MapRow[];
  /** Folders whose listing was refused, shallowest first. */
  unreadable: string[];
}

/** Folders and files listed at each level. */
const TOP = 5;

/**
 * Sizes the tree under `path` depth first, without following symlinks, entering another file
 * system or reading an excluded path. `split` takes a folder to size elsewhere whenever
 * `maySplit` says a walker is idle.
 */
function mapDir(
  path: string,
  dev: number,
  exclude: Set<string>,
  keep: number,
  maySplit: () => boolean,
  split: (path: string) => void,
): MapPart {
  const { readdirSync, lstatSync } = process.getBuiltinModule("node:fs");
  const nodes: MapNode[] = [];
  const unreadable: string[] = [];
  // The bytes under `dir` this part counts, and whether a folder inside went to another part.
  const visit = (dir: string): [number, boolean] => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (error) {
      // SAFETY: readdirSync throws only ErrnoExceptions.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM") unreadable.push(dir);
      return [0, false];
    }
    let total = 0;
    let handed = false;
    for (const name of names) {
      const child = dir === "/" ? `/${name}` : `${dir}/${name}`;
      if (exclude.has(child)) continue;
      let st;
      try {
        st = lstatSync(child, { throwIfNoEntry: false });
      } catch {
        // Unreadable by this user: what it holds counts toward what only root can read.
        continue;
      }
      if (st === undefined || st.dev !== dev) continue;
      if (!st.isDirectory()) {
        // Each link holds its share, so a file linked from outside the tree counts in part.
        const bytes = (st.blocks * 512) / st.nlink;
        if (bytes >= keep) nodes.push({ path: child, bytes, file: true });
        total += bytes;
        continue;
      }
      if (maySplit()) {
        split(child);
        handed = true;
        continue;
      }
      const [inner, innerHanded] = visit(child);
      const bytes = st.blocks * 512 + inner;
      if (bytes >= keep || innerHanded) nodes.push({ path: child, bytes, file: false });
      handed ||= innerHanded;
      total += bytes;
    }
    return [total, handed];
  };
  const own = lstatSync(path, { throwIfNoEntry: false })?.blocks ?? 0;
  return { path, bytes: own * 512 + visit(path)[0], nodes, unreadable };
}

/** Entry point of a map worker. `map` is `mapDir`, passed in as source. */
function mapWorker(map: typeof mapDir): void {
  const { parentPort, workerData } = process.getBuiltinModule("node:worker_threads");
  const os = process.getBuiltinModule("node:os");
  // On Linux nice is per thread, so this lowers only the walkers.
  if (process.platform === "linux" && os.getPriority() < 10) os.setPriority(10);
  // SAFETY: `mapInWorkers` starts every worker with this data.
  const {
    control: shared,
    dev,
    exclude,
    keep,
  } = workerData as {
    control: SharedArrayBuffer;
    dev: number;
    exclude: string[];
    keep: number;
  };
  // [0]: workers waiting for a folder.
  const control = new Int32Array(shared);
  const excluded = new Set(exclude);
  const maySplit = () => {
    if (Atomics.load(control, 0) <= 0) return false;
    if (Atomics.sub(control, 0, 1) > 0) return true;
    Atomics.add(control, 0, 1);
    return false;
  };
  parentPort!.on("message", (path: string) => {
    const part = map(path, dev, excluded, keep, maySplit, (dir) =>
      parentPort!.postMessage({ type: "split", path: dir }),
    );
    parentPort!.postMessage({ type: "done", part });
  });
}

const mapSource = `${mapDir.toString()}\n(${mapWorker.toString()})(${mapDir.name});`;

/**
 * Maps the folders and files under `root` outside `exclude`, on `root`'s file system, with
 * `workers` threads; 0 walks in the calling thread. Folders and files under `keep` bytes are not
 * listed. No deadline: it reads the whole tree.
 */
export async function mapTree(
  root: string,
  exclude: readonly string[],
  keep: number,
  workers: number,
): Promise<Mapped> {
  const { dev } = lstatSync(root);
  const parts =
    workers === 0
      ? [
          mapDir(
            root,
            dev,
            new Set(exclude),
            keep,
            () => false,
            () => {},
          ),
        ]
      : await mapInWorkers(root, { dev, exclude, keep }, workers);
  return assemble(root, parts, keep);
}

function mapInWorkers(
  root: string,
  data: { dev: number; exclude: readonly string[]; keep: number },
  size: number,
): Promise<MapPart[]> {
  const control = new SharedArrayBuffer(4);
  const waiting = new Int32Array(control);
  const queue = [root];
  const parts: MapPart[] = [];
  const idle: Worker[] = [];
  const pool: Worker[] = [];
  let pending = 1;
  const { promise, resolve, reject } = Promise.withResolvers<MapPart[]>();
  const end = () => {
    for (const worker of pool) void worker.terminate();
  };
  const dispatch = () => {
    while (queue.length > 0 && idle.length > 0) idle.pop()!.postMessage(queue.shift());
    Atomics.store(waiting, 0, queue.length === 0 ? idle.length : 0);
    if (pending === 0) {
      end();
      resolve(parts);
    }
  };
  for (let i = 0; i < size; i++) {
    const worker = new Worker(mapSource, { eval: true, workerData: { control, ...data } });
    worker.on("error", (error) => {
      end();
      reject(error);
    });
    worker.on(
      "message",
      (message: { type: "split"; path: string } | { type: "done"; part: MapPart }) => {
        if (message.type === "split") {
          pending++;
          queue.push(message.path);
        } else {
          pending--;
          parts.push(message.part);
          idle.push(worker);
        }
        dispatch();
      },
    );
    pool.push(worker);
    idle.push(worker);
  }
  dispatch();
  return promise;
}

/** Joins the parts into one tree and picks the rows: the biggest at each level, descending into a folder that holds over half of its parent. */
function assemble(root: string, parts: readonly MapPart[], keep: number): Mapped {
  const nodes = new Map<string, MapNode>();
  for (const part of parts) {
    for (const node of part.nodes) nodes.set(node.path, node);
    if (part.path !== root)
      nodes.set(part.path, { path: part.path, bytes: part.bytes, file: false });
  }
  // A part's bytes are missing from every folder above it: the part that handed it off kept those
  // folders for this.
  for (const part of parts)
    for (let dir = dirname(part.path); dir !== root && dir.startsWith(root); dir = dirname(dir)) {
      const node = nodes.get(dir);
      if (node !== undefined) node.bytes += part.bytes;
    }
  const children = Map.groupBy(
    [...nodes.values()].filter((node) => node.bytes >= keep),
    (node) => dirname(node.path),
  );
  const rows: MapRow[] = [];
  const level = (dir: string, bytes: number, depth: number) => {
    const top = (children.get(dir) ?? []).sort((a, b) => b.bytes - a.bytes).slice(0, TOP);
    for (const node of top) {
      rows.push({
        path: node.path,
        bytes: Math.round(node.bytes),
        kind: node.file ? "file" : "folder",
        depth,
      });
      if (!node.file && node.bytes > bytes / 2) level(node.path, node.bytes, depth + 1);
    }
  };
  const bytes = parts.reduce((sum, part) => sum + part.bytes, 0);
  level(root, bytes, 0);
  const depth = (path: string) => path.split("/").length;
  const unreadable = parts
    .flatMap((part) => part.unreadable)
    .sort((a, b) => depth(a) - depth(b) || a.localeCompare(b));
  return { bytes: Math.round(bytes), rows, unreadable };
}
