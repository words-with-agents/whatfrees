// Reading a big build folder's mtimes one by one costs the calling thread 35-70 µs a file through
// the async API, against about 7 µs for a blocking read. So past a size the walk moves to a worker
// thread that blocks on the disk instead of the event loop. A stuck disk then holds only that thread:
// the caller gives up at its deadline and the CLI ends through `execve`, which takes the thread with it.
import { Worker } from "node:worker_threads";

interface Order {
  id: number;
  /** Paths left to look at, files and folders alike. */
  paths: string[];
  latest: number;
  /** Stop at the first change newer than this. */
  recent: number;
  /** Epoch ms after which the walk stops and is incomplete. */
  until: number;
}

export interface Newest {
  latest: number;
  /** False when the walk was stopped or a path could not be read: nothing is proven idle. */
  complete: boolean;
}

/**
 * Walks `order.paths` and what's under them without following symlinks. This runs in a worker as
 * source text, so it uses nothing from imports.
 */
function sweep({ paths, latest, recent, until }: Order): Newest {
  const { lstatSync, readdirSync } = process.getBuiltinModule("node:fs");
  let complete = true;
  for (let seen = 1; paths.length > 0; seen++) {
    if ((seen & 255) === 0 && performance.timeOrigin + performance.now() >= until) {
      complete = false;
      break;
    }
    const path = paths.pop()!;
    try {
      const st = lstatSync(path);
      if (st.mtimeMs > latest) latest = st.mtimeMs;
      if (latest > recent) break;
      if (st.isDirectory()) for (const name of readdirSync(path)) paths.push(`${path}/${name}`);
    } catch {
      // An unreadable path rules out proving idleness, but another can still show activity.
      complete = false;
    }
  }
  return { latest, complete };
}

const workerSource = `const { parentPort } = process.getBuiltinModule("node:worker_threads");
const sweep = ${sweep.toString()};
parentPort.on("message", (order) => parentPort.postMessage({ id: order.id, ...sweep(order) }));`;

/**
 * A worker for sweeps, started with the first one and ended by `close`. A sweep that isn't
 * answered by `until` (`performance.now()` time) or once `signal` aborts comes back incomplete,
 * and the worker is dropped, since it may be stuck in a read.
 */
export function createSweeper(until: number, signal: AbortSignal) {
  const waiting = new Map<number, { settle: (result: Newest) => void; incomplete: Newest }>();
  let worker: Worker | undefined;
  let next = 0;
  const close = () => {
    const ended = worker;
    worker = undefined;
    // Nothing waits for it: a thread in a slow read ends when the read returns.
    void ended?.terminate();
    ended?.unref();
  };
  return {
    sweep(paths: string[], latest: number, recent: number): Promise<Newest> {
      const id = next++;
      const incomplete = { latest, complete: false };
      if (performance.now() >= until || signal.aborted) return Promise.resolve(incomplete);
      return new Promise((resolve) => {
        const settle = (result: Newest) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", give);
          waiting.delete(id);
          resolve(result);
        };
        const give = () => {
          settle(incomplete);
          close();
        };
        // The worker watches the clock too; this covers a thread that can't answer.
        const wait = until - performance.now() + 50;
        const timer = wait < 2 ** 31 ? setTimeout(give, Math.max(0, wait)) : undefined;
        signal.addEventListener("abort", give, { once: true });
        waiting.set(id, { settle, incomplete });
        if (worker === undefined) {
          worker = new Worker(workerSource, { eval: true });
          worker.on("message", ({ id: answered, ...result }: Newest & { id: number }) =>
            waiting.get(answered)?.settle(result),
          );
          const lost = () => {
            for (const { settle: end, incomplete: left } of waiting.values()) end(left);
            close();
          };
          worker.on("error", lost);
          worker.on("exit", lost);
        }
        const order: Order = { id, paths, latest, recent, until: performance.timeOrigin + until };
        worker.postMessage(order);
      });
    },
    close,
  };
}
