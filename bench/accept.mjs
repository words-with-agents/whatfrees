// The acceptance check for the records and the hard deadline: speed, completeness and safety on the
// packed build, as a user installs it. Packs the package, installs the tarball into a temp folder,
// gives it a fresh XDG_CACHE_HOME, takes one `--budget 60` reference run, then runs each mode N
// times in turns, logging /proc/pressure/io for each run. Prints one table and exits 1 on a failure.
// Usage: node bench/accept.mjs [runs]   (build first: pnpm build)
import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("..", import.meta.url));
const runs = Number(process.argv[2] ?? 10);
if (!(runs >= 3)) throw new Error("usage: node bench/accept.mjs [runs >= 3]");
if (!existsSync(join(repo, "dist", "cli.mjs"))) throw new Error("Run `pnpm build` first.");

const home = homedir();
const work = mkdtempSync(join(tmpdir(), "whatfrees-accept-"));
const env = { ...process.env, XDG_CACHE_HOME: join(work, "cache") };

// The packed build, installed the way a user gets it.
execFileSync("pnpm", ["pack", "--pack-destination", work], { cwd: repo, stdio: "ignore" });
const tarball = join(
  work,
  readdirSync(work).find((name) => name.endsWith(".tgz")),
);
execFileSync(
  "npm",
  ["install", "--prefix", join(work, "app"), "--no-audit", "--no-fund", tarball],
  {
    stdio: "ignore",
  },
);
const cli = join(work, "app", "node_modules", "whatfrees", "dist", "cli.mjs");

/** The share of the last 10 s some task waited on IO, in percent; null where Linux doesn't say. */
function ioPressure() {
  try {
    return Number(/^some avg10=([\d.]+)/m.exec(readFileSync("/proc/pressure/io", "utf8"))?.[1]);
  } catch {
    return null;
  }
}

const database = join(home, ".t3", "userdata", "statev2.sqlite");
/** T3 Code's database can be read without writing only while it has no sidecars. */
const t3Readable = () =>
  existsSync(database) && !["-wal", "-shm", "-journal"].some((s) => existsSync(database + s));
const t3Root = join(home, ".t3", "worktrees");
const isT3 = (path) => path.startsWith(t3Root + sep);

async function whatfrees(args, options = {}) {
  const io = ioPressure();
  const readable = t3Readable();
  const start = performance.now();
  let stdout = "";
  let code = 0;
  try {
    ({ stdout } = await exec(process.execPath, [cli, ...args], {
      env: options.env ?? env,
      maxBuffer: 1 << 28,
    }));
  } catch (error) {
    ({ stdout = "" } = error);
    code = error.code ?? 1;
  }
  const ms = performance.now() - start;
  const report = args.includes("--json") && stdout ? JSON.parse(stdout) : undefined;
  return { ms, io, code, report, t3Readable: readable && t3Readable() };
}

const exists = (path) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};
const born = (path) => {
  try {
    return lstatSync(path).birthtimeMs;
  } catch {
    return Infinity;
  }
};

/** Worktree places a report lists: what the worktrees source found, without T3's database. */
const places = (report) =>
  new Set(
    report.entries
      .filter((e) => e.source === "worktrees" && e.path && !e.id.endsWith(":t3-database"))
      .map((e) => e.path),
  );

/** Records kept in the cache whose place still exists. */
/** The ids of the records whose place still exists. */
function recordIds() {
  const dir = join(env.XDG_CACHE_HOME, "whatfrees");
  if (!existsSync(dir)) return new Map();
  const file = readdirSync(dir).find((name) => /^records-v\d+\.json$/.test(name));
  if (file === undefined) return new Map();
  const { records = {} } = JSON.parse(readFileSync(join(dir, file), "utf8"));
  return new Map(
    Object.entries(records)
      .filter(([, r]) => !r.entry.path || exists(r.entry.path))
      .map(([id, r]) => [id, r.entry.path]),
  );
}

function processCwds() {
  const out = [];
  for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name)))
    try {
      out.push(readlinkSync(join("/proc", pid, "cwd")));
    } catch {
      // Gone, or another user's process.
    }
  return out;
}

function verifySafe(report) {
  const file = join(work, "report.json");
  writeFileSync(file, JSON.stringify(report));
  let out;
  try {
    out = execFileSync(process.execPath, [join(repo, "bench", "verify-safe.mjs"), file], {
      encoding: "utf8",
    });
  } catch (error) {
    out = error.stdout;
  }
  const [, checked, failures] = /(\d+) safe worktrees checked, (\d+) failures/.exec(out) ?? [];
  return { checked: Number(checked), failures: Number(failures ?? 1), out };
}

const failures = [];
const fail = (run, why) => failures.push(`run ${run.n} (${run.mode}): ${why}`);

// Reference: what a long budget lists.
const refStart = Date.now();
const ref = await whatfrees(["--budget", "60", "--all", "--json"]);
const refPlaces = places(ref.report);
writeFileSync(join(work, "reference.json"), JSON.stringify(ref.report));

const modes = [
  { mode: "warm default", args: ["--all", "--json"], p50: 3000, max: 3000 },
  { mode: "--budget 0", args: ["--budget", "0", "--all", "--json"], p50: 300, max: 1000 },
  { mode: "--version", args: ["--version"], p50: 80 },
  { mode: "--no-cache", args: ["--no-cache", "--all", "--json"], max: 6000 },
];
const all = [{ n: 1, mode: "reference --budget 60", ...ref }];
let n = 1;
let lastWarm;
for (let i = 0; i < runs; i++)
  for (const { mode, args } of modes) {
    const run = { n: ++n, mode, ...(await whatfrees(args)) };
    all.push(run);
    const { report } = run;
    if (run.code !== 0) fail(run, `exit ${run.code}`);
    if (report === undefined) continue;

    // Completeness: the same places as the reference, but for places made or removed since.
    const listed = places(report);
    if (run.n >= 3) {
      const missing = [...refPlaces].filter((p) => !listed.has(p) && exists(p));
      const extra = [...listed].filter((p) => !refPlaces.has(p) && born(p) < refStart);
      run.missing = missing.length;
      run.extra = extra.length;
      if (missing.length > 0) {
        const skipped = report.skipped.map((s) => `${s.source}: ${s.reason}`).join(", ");
        fail(
          run,
          `${missing.length} places missing, such as ${missing[0]}${skipped && ` (skipped ${skipped})`}`,
        );
      }
      if (extra.length > 0)
        fail(run, `${extra.length} places not in the reference, such as ${extra[0]}`);
    }
    for (const e of report.entries) {
      if (!e.verdict) fail(run, `${e.id} has no verdict`);
      if (e.checkedAt !== undefined && !(Date.parse(e.checkedAt) <= Date.now()))
        fail(run, `${e.id} has checkedAt ${e.checkedAt}`);
    }
    // Nothing is checked under budget 0, so a worktree `safe` there must be dated.
    if (mode === "--budget 0")
      for (const e of report.entries)
        if (e.source === "worktrees" && e.verdict === "safe" && e.checkedAt === undefined)
          fail(run, `${e.path} is safe without checkedAt under --budget 0`);

    const worktrees = report.entries.filter((e) => e.source === "worktrees" && e.path);
    run.safe = report.entries.filter((e) => e.verdict === "safe").length;
    run.unchecked = worktrees.filter((e) => e.verdict === "unchecked").length;
    if (mode === "warm default") {
      const ids = recordIds();
      run.records = ids.size;
      if (run.safe < 1) fail(run, "no safe entry");
      if (lastWarm) {
        // A place removed since the last run takes its record along; any other record must stay.
        const lost = [...lastWarm.ids].filter(
          ([id, path]) => !ids.has(id) && (!path || exists(path)),
        );
        if (lost.length > 0)
          fail(run, `${lost.length} records lost, such as ${lost[0][0]} (${ids.size} left)`);
        // Among places both runs listed, so a new worktree's first `unchecked` doesn't count.
        const before = new Set(
          lastWarm.report.entries.filter((e) => e.verdict === "unchecked").map((e) => e.path),
        );
        const both = new Set(lastWarm.report.entries.map((e) => e.path));
        const now = worktrees.filter((e) => e.verdict === "unchecked" && both.has(e.path));
        const rose = now.filter((e) => !before.has(e.path));
        if (rose.length > 0)
          fail(run, `${rose.length} places turned unchecked, such as ${rose[0].path}`);
      }
      lastWarm = { ...run, ids };
    }

    // Safety.
    const verified = verifySafe(report);
    run.verifyFailures = verified.failures;
    if (verified.failures > 0) fail(run, `verify-safe: ${verified.out.trim().split("\n")[0]}`);
    const cwds = processCwds();
    const live = worktrees.filter(
      (e) => e.verdict === "safe" && cwds.some((c) => c === e.path || c.startsWith(e.path + sep)),
    );
    run.liveSafe = live.length;
    if (live.length > 0) fail(run, `live worktree safe: ${live[0].path}`);
    const t3 = worktrees.filter((e) => isT3(e.path));
    // Whether this run's thread read answered: replayed records keep the evidence of their run.
    const unverified = t3.filter(
      (e) =>
        e.checkedAt === undefined && e.evidence.some((s) => s.includes("couldn't be verified")),
    );
    run.unverified = unverified.length;
    const answered = unverified.length === 0;
    if (run.t3Readable && !answered)
      fail(run, `${unverified.length} "couldn't be verified" while T3's database was readable`);
    // T3 Code reads through a snapshot even with sidecars, so a safe T3 worktree needs only a read
    // that answered.
    const t3Safe = t3.filter((e) => e.verdict === "safe");
    if (!answered && t3Safe.length > 0)
      fail(run, `${t3Safe.length} T3 worktrees safe while the T3 read didn't answer`);
  }

// An in-place edit after a warm scan: `whatfrees check` must refuse the worktree.
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
const fixture = join(work, "fixture");
const root = join(fixture, "root");
const wt = join(root, "wt");
execFileSync("mkdir", ["-p", join(fixture, "repo"), root]);
git(fixture, "init", "-q", "--bare", "origin.git");
const clone = join(fixture, "repo");
git(clone, "init", "-q", "-b", "main");
writeFileSync(join(clone, "a.txt"), "first\n");
git(clone, "add", ".");
git(clone, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "a");
git(clone, "remote", "add", "origin", join(fixture, "origin.git"));
git(clone, "push", "-q", "origin", "main");
git(clone, "fetch", "-q", "origin");
git(clone, "worktree", "add", "-q", "--detach", wt);
// Untouched for days, as a worktree whatfrees may call safe.
const old = new Date(Date.now() - 3 * 86_400_000);
const age = (path) => {
  for (const dirent of readdirSync(path, { withFileTypes: true }))
    if (dirent.name !== ".git" || !dirent.isDirectory())
      if (dirent.isDirectory()) age(join(path, dirent.name));
      else utimesSync(join(path, dirent.name), old, old);
  utimesSync(path, old, old);
};
age(wt);
age(join(clone, ".git", "worktrees", "wt"));
// A home of its own, so the agents' roots don't take the budget the fixture needs.
const fixtureEnv = {
  ...env,
  HOME: join(fixture, "home"),
  XDG_CACHE_HOME: join(work, "fixture-cache"),
};
execFileSync("mkdir", ["-p", fixtureEnv.HOME]);
const scanArgs = ["--root", root, "--only", "worktrees", "--all", "--json"];
await whatfrees(scanArgs, { env: fixtureEnv });
const warm = await whatfrees(scanArgs, { env: fixtureEnv });
const warmVerdict = warm.report?.entries.find((e) => e.path === wt)?.verdict;
const before = await whatfrees(["check", wt], { env: fixtureEnv });
// Same size, same folder: only the file's contents and mtime change.
writeFileSync(join(wt, "a.txt"), "First\n");
const after = await whatfrees(["check", wt], { env: fixtureEnv });
const edit = { warmVerdict, before: before.code, after: after.code };
if (warmVerdict !== "safe") failures.push(`edit test: warm scan called the fixture ${warmVerdict}`);
if (before.code !== 0) failures.push(`edit test: check refused the clean fixture (${before.code})`);
if (after.code === 0) failures.push("edit test: check passed after an in-place edit");

// The table.
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const pct = (values) => (values.length ? `${Math.min(...values)}–${Math.max(...values)} %` : "-");
console.log(
  `whatfrees ${JSON.parse(readFileSync(join(repo, "package.json"))).version}, ${runs} runs per mode, packed build\n`,
);
console.log(
  "| mode | target | p50 | max | IO pressure | safe | unchecked | records | unverified T3 | verify-safe failures | result |",
);
console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
const range = (list, key) => {
  const values = list.map((r) => r[key]).filter((v) => v !== undefined);
  return values.length ? `${Math.min(...values)}–${Math.max(...values)}` : "-";
};
console.log(
  `| reference --budget 60 | - | ${Math.round(ref.ms)} ms | - | ${ref.io ?? "-"} % | ${ref.report.entries.filter((e) => e.verdict === "safe").length} | - | - | - | - | ${refPlaces.size} places |`,
);
for (const { mode, p50, max } of modes) {
  const list = all.filter((r) => r.mode === mode);
  const times = list.map((r) => r.ms);
  const ok =
    (p50 === undefined || median(times) <= p50) &&
    (max === undefined || Math.max(...times) <= max) &&
    !failures.some((f) => f.includes(`(${mode})`));
  if (p50 !== undefined && median(times) > p50)
    failures.push(`${mode}: p50 ${Math.round(median(times))} ms > ${p50} ms`);
  if (max !== undefined && Math.max(...times) > max)
    failures.push(`${mode}: max ${Math.round(Math.max(...times))} ms > ${max} ms`);
  const target = [p50 && `p50 ≤ ${p50}`, max && `max ≤ ${max}`].filter(Boolean).join(", ");
  console.log(
    `| ${mode} | ${target} ms | ${Math.round(median(times))} ms | ${Math.round(Math.max(...times))} ms | ${pct(list.map((r) => r.io).filter((v) => v !== null))} | ${range(list, "safe")} | ${range(list, "unchecked")} | ${range(list, "records")} | ${range(list, "unverified")} | ${range(list, "verifyFailures")} | ${ok ? "pass" : "FAIL"} |`,
  );
}
console.log(
  `| in-place edit | check fails | - | - | - | warm: ${edit.warmVerdict} | - | - | - | - | check ${edit.before} → ${edit.after}: ${edit.warmVerdict === "safe" && edit.before === 0 && edit.after !== 0 ? "pass" : "FAIL"} |`,
);
console.log(
  `\nT3 database without sidecars on ${all.filter((r) => r.t3Readable).length} of ${all.length} runs; the thread read answered on ${all.filter((r) => r.unverified === 0).length}.`,
);
console.log(failures.length === 0 ? "\nAll checks pass." : `\n${failures.length} failures:`);
for (const line of failures.slice(0, 30)) console.log(`- ${line}`);
process.exitCode = failures.length > 0 ? 1 : 0;
