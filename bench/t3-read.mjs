// Times T3 Code's thread read on this machine's database while T3 runs, and on Linux, when strace
// exists, checks that no open of the database or its sidecars could write.
// Usage: node bench/t3-read.mjs [runs] [database]   (default: 10 runs of ~/.t3/userdata/statev2.sqlite)
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { t3Threads } from "../src/sources/agent-roots.ts";

const runs = Number(process.argv[2] ?? 10);
const database = process.argv[3] ?? join(homedir(), ".t3", "userdata", "statev2.sqlite");
if (!(runs >= 1)) throw new Error("usage: node bench/t3-read.mjs [runs] [database]");

/** The `some avg10` share of time tasks waited on IO, on Linux. */
const ioPressure = () =>
  existsSync("/proc/pressure/io")
    ? /some avg10=([\d.]+)/.exec(readFileSync("/proc/pressure/io", "utf8"))?.[1] + " %"
    : "n/a";

const sidecars = ["-wal", "-shm", "-journal"].filter((s) => existsSync(database + s));
console.log(`database: ${database}, sidecars: ${sidecars.join(", ") || "none"}`);
const times = [];
for (let i = 0; i < runs; i++) {
  const pressure = ioPressure();
  const start = performance.now();
  const threads = await t3Threads(database);
  const ms = performance.now() - start;
  times.push(ms);
  console.log(
    `read ${i + 1}: ${Math.round(ms)} ms, ${threads?.size ?? "unknown"} paths, IO pressure ${pressure}`,
  );
}
const sorted = [...times].sort((a, b) => a - b);
console.log(
  `p50 ${Math.round(sorted[Math.floor(runs / 2)])} ms, max ${Math.round(sorted.at(-1))} ms`,
);

const strace = ["/usr/bin/strace", "/bin/strace"].find((file) => existsSync(file));
if (process.platform === "linux" && strace !== undefined) {
  const dir = mkdtempSync(join(tmpdir(), "whatfrees-strace-"));
  execFileSync(
    strace,
    [
      "-f",
      "-e",
      "trace=openat",
      "-o",
      join(dir, "trace"),
      process.execPath,
      "--input-type=module",
      "-e",
      `import { t3Threads } from ${JSON.stringify(new URL("../src/sources/agent-roots.ts", import.meta.url).pathname)};
      if ((await t3Threads(${JSON.stringify(database)})) === undefined) process.exit(1);`,
    ],
    { stdio: "inherit" },
  );
  const trace = readFileSync(join(dir, "trace"), "utf8");
  rmSync(dir, { recursive: true });
  const opens = trace.split("\n").filter((line) => line.includes(`"${database}`));
  const writable = opens.filter((line) => /O_RDWR|O_WRONLY|O_CREAT|O_TRUNC/.test(line));
  const sidecar = opens.filter((line) => /-(shm|journal)"/.test(line));
  for (const line of opens) console.log(`  ${line.replace(/^\d+\s+/, "")}`);
  console.log(
    `strace: ${opens.length} opens of the database path, ${writable.length} writable, ${sidecar.length} of -shm or -journal`,
  );
  if (writable.length > 0 || sidecar.length > 0) process.exitCode = 1;
}
