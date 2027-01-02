// Subprocesses with a timeout and a cap on how many run at once, and the working directories of
// every running process, read once per run.
import { execFile, spawn } from "node:child_process";
import { readdirSync, readlinkSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname } from "node:path";
import type { Platform } from "../source.ts";

export interface RunOptions {
  /** Milliseconds before the process is killed. */
  timeoutMs: number;
  signal?: AbortSignal;
  /** Written to stdin, then stdin closes. */
  input?: string;
  env?: Readonly<Record<string, string | undefined>>;
}

export class ProcessTimeout extends Error {}

/** Runs a command and resolves with its stdout; rejects when it exits non-zero, times out or is aborted. */
export function run(
  command: string,
  args: readonly string[],
  options: RunOptions,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.env === undefined ? {} : { env: options.env }),
    });
    let timedOut = false;
    const timer =
      options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = child.kill();
          }, options.timeoutMs)
        : undefined;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout!.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr!.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    // A killed command may leave a child of its own holding stdout open, and "close" waits for it.
    child.on("exit", (_, signal) => {
      clearTimeout(timer);
      if (signal === null) return;
      child.stdout!.destroy();
      child.stderr!.destroy();
      const message = `${command} ${args.join(" ")}: killed by ${signal}`;
      reject(timedOut ? new ProcessTimeout(message) : new Error(message));
    });
    child.on("close", (code, signal) => {
      if (code === 0) resolve(Buffer.concat(out).toString("utf8"));
      else {
        const why = signal ? `killed by ${signal}` : `exit ${code}`;
        const message = Buffer.concat(err).toString("utf8").trim().split("\n")[0];
        reject(new Error(`${command} ${args.join(" ")}: ${message || why}`));
      }
    });
    if (options.input !== undefined) {
      // A child that exits before reading its input closes the pipe; its exit status tells.
      child.stdin!.on("error", () => {});
      child.stdin!.end(options.input);
    }
  });
}

/** Runs at most `size` of the functions it's given at once; `first` work goes ahead of the rest. */
export function limiter(size = Math.min(16, availableParallelism())) {
  let active = 0;
  const waiting: (() => void)[] = [];
  let ahead = 0;
  return async <T>(work: () => Promise<T>, first = false): Promise<T> => {
    if (active >= size) {
      await new Promise<void>((resolve) => {
        // Behind the other `first` work, in the order it came.
        if (first) waiting.splice(ahead++, 0, () => (ahead--, resolve()));
        else waiting.push(resolve);
      });
    } else {
      active++;
    }
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next !== undefined) next();
      else active--;
    }
  };
}

/** `paths` and every folder above them. */
function withParents(paths: readonly string[]): Set<string> {
  const all = new Set<string>();
  for (let dir of paths) {
    while (!all.has(dir)) {
      all.add(dir);
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return all;
}

/** Every directory that is, or holds, a running process's working directory, except this process's. */
export async function busyDirs(platform: Platform, signal?: AbortSignal): Promise<Set<string>> {
  return withParents(platform === "linux" ? linuxCwds() : await macCwds(signal));
}

/** Every directory that is, or holds, a running process's executable, except this process's. */
export async function runningFrom(platform: Platform, signal?: AbortSignal): Promise<Set<string>> {
  return withParents(platform === "linux" ? linuxExecutables() : await macExecutables(signal));
}

function linuxExecutables(): string[] {
  const own = String(process.pid);
  const paths: string[] = [];
  for (const pid of readdirSync("/proc")) {
    if (pid === own || !/^\d+$/.test(pid)) continue;
    try {
      // A binary replaced while it runs reads back as `<path> (deleted)`.
      paths.push(readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, ""));
    } catch {
      // Another user's process, a kernel thread, or one that exited since readdir.
    }
  }
  return paths;
}

function macExecutables(signal?: AbortSignal): Promise<string[]> {
  return new Promise((resolve, reject) => {
    execFile(
      "ps",
      ["-axo", "pid=,comm="],
      { timeout: 3000, maxBuffer: 16 * 1024 * 1024, ...(signal ? { signal } : {}) },
      (error, stdout) => {
        if (error) return reject(new Error(`ps could not list executables: ${error.message}`));
        resolve(
          String(stdout)
            .split("\n")
            .map((line) => /^\s*(\d+)\s+(\/.+)$/.exec(line))
            .flatMap((match) => (match && match[1] !== String(process.pid) ? [match[2]!] : [])),
        );
      },
    );
  });
}

function linuxCwds(): string[] {
  const own = String(process.pid);
  const cwds: string[] = [];
  for (const pid of readdirSync("/proc")) {
    if (pid === own || !/^\d+$/.test(pid)) continue;
    try {
      cwds.push(readlinkSync(`/proc/${pid}/cwd`));
    } catch {
      // Another user's process, or one that exited since readdir: neither is ours to keep alive.
    }
  }
  return cwds;
}

function macCwds(signal?: AbortSignal): Promise<string[]> {
  return new Promise((resolve, reject) => {
    execFile(
      // macOS keeps lsof in /usr/sbin, which a stripped-down PATH may not list.
      "/usr/sbin/lsof",
      ["-a", "-d", "cwd", "-u", String(process.getuid?.() ?? ""), "-Fpn"],
      { timeout: 3000, maxBuffer: 16 * 1024 * 1024, ...(signal ? { signal } : {}) },
      (error, stdout) => {
        // lsof exits 1 when one process can't be read, yet prints the rest; use what it printed.
        if (error && !stdout)
          return reject(new Error(`lsof could not list working directories: ${error.message}`));
        const cwds: string[] = [];
        let pid = "";
        for (const line of String(stdout ?? "").split("\n")) {
          if (line.startsWith("p")) pid = line.slice(1);
          else if (line.startsWith("n") && pid !== String(process.pid)) cwds.push(line.slice(1));
        }
        resolve(cwds);
      },
    );
  });
}
