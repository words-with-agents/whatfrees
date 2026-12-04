// This file runs in two places: in the calling thread when `workers` is 0, and
// in each worker as source text (`walkerSource`). So the functions below take
// Node's modules from `process.getBuiltinModule` and use nothing from imports.

export interface WalkTask {
  root: number;
  dev: number;
  dirs: string[];
}

export interface WalkResult {
  root: number;
  /** 512-byte blocks of directories and of files with a single link. */
  owned: number;
  /** Directories read. */
  read: number;
  files: number;
  errors: number;
  /** Files with more than one link: ino, links seen, nlink, blocks, four numbers each. */
  links: Float64Array<ArrayBuffer>;
  /** Directories left unread because the walk was stopped. */
  rest: string[];
  /** A directory was left half read because the walk was stopped. */
  cut: boolean;
}

/**
 * Walks the directories of a task depth first, never following symlinks and
 * never entering a directory on another device. `split` gets the oldest half
 * of the pending directories whenever `maySplit` says another walker is idle.
 */
export function walkDirs(
  task: WalkTask,
  shouldStop: () => boolean,
  maySplit: () => boolean,
  split: (dirs: string[]) => void,
): WalkResult {
  const { readdirSync, lstatSync } = process.getBuiltinModule("node:fs");
  const dev = task.dev;
  const stack = task.dirs.slice();
  const linked = new Map<number, [number, number, number]>();
  let owned = 0;
  let read = 0;
  let files = 0;
  let errors = 0;
  let cut = false;

  walk: while (stack.length > 0) {
    if (shouldStop()) break;
    if (stack.length > 1 && maySplit()) split(stack.splice(0, stack.length >> 1));
    const dir = stack.pop()!;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      errors++;
      continue;
    }
    read++;
    for (let i = 0; i < names.length; i++) {
      if ((i & 1023) === 1023 && shouldStop()) {
        cut = true;
        break walk;
      }
      const path = `${dir}/${names[i]}`;
      let st;
      try {
        st = lstatSync(path, { throwIfNoEntry: false });
      } catch {
        errors++;
        continue;
      }
      // Gone between readdir and lstat, or a mount point.
      if (st === undefined || st.dev !== dev) continue;
      if (st.isDirectory()) {
        owned += st.blocks;
        stack.push(path);
        continue;
      }
      files++;
      if (st.nlink === 1) {
        owned += st.blocks;
        continue;
      }
      const seen = linked.get(st.ino);
      if (seen === undefined) linked.set(st.ino, [1, st.nlink, st.blocks]);
      else seen[0]++;
    }
  }

  const links = new Float64Array(linked.size * 4);
  let at = 0;
  for (const [ino, [seen, nlink, blocks]] of linked) {
    links[at++] = ino;
    links[at++] = seen;
    links[at++] = nlink;
    links[at++] = blocks;
  }
  return { root: task.root, owned, read, files, errors, links, rest: stack, cut };
}

/** Entry point of a pool worker. `walk` is `walkDirs`, passed in as source. */
function workerMain(walk: typeof walkDirs): void {
  const { parentPort, workerData } = process.getBuiltinModule("node:worker_threads");
  const os = process.getBuiltinModule("node:os");
  // On Linux nice is per thread, so this lowers only the walkers. On macOS it
  // would lower the whole process for good, the caller's thread included.
  if (process.platform === "linux" && os.getPriority() < 10) os.setPriority(10);
  // [0]: 1 once the walk must stop. [1]: workers waiting for a directory.
  const control = new Int32Array(workerData as SharedArrayBuffer);
  const shouldStop = () => Atomics.load(control, 0) !== 0;
  const maySplit = () => {
    if (Atomics.load(control, 1) <= 0) return false;
    if (Atomics.sub(control, 1, 1) > 0) return true;
    Atomics.add(control, 1, 1);
    return false;
  };
  parentPort!.on("message", (task: WalkTask) => {
    const result = walk(task, shouldStop, maySplit, (dirs) =>
      parentPort!.postMessage({ type: "split", task: { root: task.root, dev: task.dev, dirs } }),
    );
    parentPort!.postMessage({ type: "done", result }, [result.links.buffer]);
  });
}

/** Source of a worker, for `new Worker(walkerSource, { eval: true })`. */
export const walkerSource = `${walkDirs.toString()}\n(${workerMain.toString()})(${walkDirs.name});`;
