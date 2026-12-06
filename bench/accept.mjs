// The acceptance check for the records and the hard deadline: speed, completeness and safety on the
// packed build, as a user installs it. Packs the package, installs the tarball into a temp folder,
// gives it a fresh XDG_CACHE_HOME, takes one `--budget 60` reference run, then runs each mode N
// times in turns, logging /proc/pressure/io for each run. Prints one table and exits 1 on a failure.
// With --package, installs that spec from the registry into the temp folder instead, to test a
// release; releases up to 0.0.1 lack the evidence the T3 gates read and are refused.
// Usage: node bench/accept.mjs [runs] [--package whatfrees@<version>]   (build first: pnpm build)
import { execFile, execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("..", import.meta.url));
const { values: flags, positionals } = parseArgs({
  options: { package: { type: "string" } },
  allowPositionals: true,
});
if (flags.package === undefined && !existsSync(join(repo, "dist", "cli.mjs")))
  throw new Error("Run `pnpm build` first.");

const home = homedir();
const work = mkdtempSync(join(tmpdir(), "whatfrees-accept-"));
const env = { ...process.env, XDG_CACHE_HOME: join(work, "cache") };

// The packed build, or the release asked for, installed the way a user gets it. Runs call its
// CLI directly, so npx's own startup isn't timed.
let spec = flags.package;
if (spec === undefined) {
  execFileSync("pnpm", ["pack", "--pack-destination", work], { cwd: repo, stdio: "ignore" });
  spec = join(
    work,
    readdirSync(work).find((name) => name.endsWith(".tgz")),
  );
}
execFileSync("npm", ["install", "--prefix", join(work, "app"), "--no-audit", "--no-fund", spec], {
  stdio: "ignore",
});
const installed = join(work, "app", "node_modules", "whatfrees");
const cli = join(installed, "dist", "cli.mjs");
const version = JSON.parse(readFileSync(join(installed, "package.json"))).version;

/** What the runner adds to an earlier run's record it shows again. */
const REPLAYED = "the budget ran out before whatfrees checked again.";
const NO_THREAD = "No T3 Code thread names it, so git alone decides.";
// The gates read both lines; a release that never prints them would fail runs that went right.
if (flags.package !== undefined) {
  const dist = join(installed, "dist");
  const code = existsSync(cli)
    ? readdirSync(dist, { recursive: true })
        .filter((name) => name.endsWith(".mjs"))
        .map((name) => readFileSync(join(dist, name), "utf8"))
        .join("\n")
    : "";
  if (![REPLAYED, NO_THREAD].every((line) => code.includes(line))) {
    console.error(
      `whatfrees@${version} doesn't report fresh T3 thread-read evidence, so these gates can't judge it. The first release after 0.0.1 does; test that one or the local build.`,
    );
    process.exit(1);
  }
}
// Checked after the release, so an unfit one is named whatever the run count.
const runs = Number(positionals[0] ?? 10);
if (!(runs >= 3))
  throw new Error("usage: node bench/accept.mjs [runs >= 3] [--package whatfrees@<version>]");

/** The share of the last 10 s some task waited on IO, in percent; null where Linux doesn't say. */
function ioPressure() {
  try {
    return Number(/^some avg10=([\d.]+)/m.exec(readFileSync("/proc/pressure/io", "utf8"))?.[1]);
  } catch {
    return null;
  }
}

// The CLI reports physical paths, so compare them to the physical root.
let t3Root;
try {
  t3Root = realpathSync(join(home, ".t3", "worktrees"));
} catch {
  // An absent or inaccessible T3 root contributes no worktrees.
}
const isT3 = (path) => t3Root !== undefined && path.startsWith(t3Root + sep);
/** What a T3 checkout's evidence says once this run's thread read answered. */
const threadAnswer = (line) =>
  line === NO_THREAD ||
  /^Its T3 Code thread ".*" (?:was deleted|is archived|is still open)\.$/s.test(line);
const stillOpen = (line) => /^Its T3 Code thread ".*" is still open\.$/s.test(line);

async function whatfrees(args, options = {}) {
  const io = ioPressure();
  const startedAt = Date.now();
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
  return { ms, io, code, report, startedAt };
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
const ref = await whatfrees(["--budget", "60", "--all", "--json"]);
const refPlaces = places(ref.report);
const refSafe = ref.report.entries
  .filter((e) => e.source === "worktrees" && e.path && e.verdict === "safe")
  .map((e) => e.path);
writeFileSync(join(work, "reference.json"), JSON.stringify(ref.report));

// `max` is the budget plus a second; up to 20% of runs may go over it.
const modes = [
  { mode: "warm default", args: ["--all", "--json"], p50: 3000, max: 3000 },
  { mode: "--budget 0", args: ["--budget", "0", "--all", "--json"], p50: 300, max: 1000 },
  { mode: "--version", args: ["--version"], p50: 80 },
  { mode: "--no-cache", args: ["--no-cache", "--all", "--json"], max: 6000 },
];
const overMax = Math.floor(runs / 10);
const slowMax = Math.floor(runs / 5);
const all = [{ n: 1, mode: "reference --budget 60", ...ref, listed: refPlaces }];
let n = 1;
let lastWarm;
for (let i = 0; i < runs; i++)
  for (const { mode, args } of modes) {
    const run = { n: ++n, mode, ...(await whatfrees(args)) };
    all.push(run);
    const { report } = run;
    if (run.code !== 0) fail(run, `exit ${run.code}`);
    if (report === undefined) continue;
    run.listed = places(report);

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
    const t3 = worktrees.filter((e) => isT3(e.path));
    // This run's thread read answered when a T3 checkout it read says what T3 Code said; an
    // earlier run's record, replayed and dated, keeps that run's evidence and says nothing of this one.
    const fresh = t3.filter((e) => !e.evidence.some((s) => s.endsWith(REPLAYED)));
    const unverified = fresh.filter((e) =>
      e.evidence.includes("Its T3 Code thread state couldn't be verified."),
    );
    run.unverified = unverified.length;
    run.answered = unverified.length === 0 && fresh.some((e) => e.evidence.some(threadAnswer));
    const t3Safe = t3.filter((e) => e.verdict === "safe");
    run.t3Safe = t3Safe.length;
    run.unchecked = worktrees.filter((e) => e.verdict === "unchecked").length;
    if (mode === "warm default") {
      const ids = recordIds();
      run.records = ids.size;
      // A safe record the budget didn't recheck comes out as a dated `ask` by design, so a run
      // without a safe T3 worktree passes when it still shows every place the reference called safe.
      run.refSafeOff = refSafe.filter((path) => {
        const e = worktrees.find((w) => w.path === path);
        if (e === undefined) return exists(path);
        return !(e.verdict === "safe" || (e.verdict === "ask" && e.checkedAt !== undefined));
      });
      if (lastWarm) {
        // A place removed since the last run takes its record along; any other record must stay.
        // A record without a path, such as a Docker image, may go with what others delete.
        const lost = [...lastWarm.ids].filter(([id, path]) => !ids.has(id) && path && exists(path));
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
    // T3 Code reads through a snapshot even with sidecars, so a safe T3 worktree needs only this
    // run's thread read to have answered, and its own thread to be gone or archived.
    const uncleared = t3Safe.find(
      (e) =>
        !run.answered ||
        !fresh.includes(e) ||
        !e.evidence.some(threadAnswer) ||
        e.evidence.some(stillOpen),
    );
    if (uncleared) fail(run, `safe without this run's T3 clearance: ${uncleared.path}`);
  }
if (!all.some((r) => r.mode === "warm default" && r.answered))
  failures.push("warm default: the thread read never answered with fresh evidence");
const answeredWarm = all.filter((r) => r.mode === "warm default" && r.answered);
const withSafe = answeredWarm.filter((r) => r.t3Safe > 0);
if (withSafe.length * 2 < answeredWarm.length)
  failures.push(
    `warm default: a safe T3 worktree in ${withSafe.length} of ${answeredWarm.length} runs whose thread read answered (at least half)`,
  );
for (const run of answeredWarm)
  if (run.t3Safe === 0 && run.refSafeOff.length > 0)
    fail(
      run,
      `no safe T3 worktree, and ${run.refSafeOff.length} the reference called safe aren't safe or a dated ask, such as ${run.refSafeOff[0]}`,
    );

// Completeness: every place some run listed that existed when a run started must be in that run.
// Allow at most one partial run with misses in ten per mode. `partial` is a report-wide tolerance,
// not proof that worktree discovery timed out. With no records, `--no-cache` can miss places in
// more runs, but completely empty listings still have the same cap and require a worktrees budget
// skip. Each run's misses go in its log.
const union = new Set(all.flatMap((r) => (r.listed ? [...r.listed] : [])));
/** Runs per mode that missed places, and how many of those listed none. */
const missed = new Map();
const runLog = join(work, "runs.jsonl");
for (const run of all.slice(1)) {
  if (run.listed === undefined) continue;
  const missing = [...union].filter(
    (p) => !run.listed.has(p) && exists(p) && born(p) < run.startedAt,
  );
  run.missing = missing.length;
  const { partial, skipped } = run.report;
  appendFileSync(
    runLog,
    `${JSON.stringify({ n: run.n, mode: run.mode, startedAt: new Date(run.startedAt).toISOString(), ms: Math.round(run.ms), partial, skipped, listed: run.listed.size, missing })}\n`,
  );
  if (missing.length === 0) continue;
  const named = skipped.map((s) => `${s.source}: ${s.reason}`).join(", ");
  const such = `such as ${missing[0]}${named && ` (skipped ${named})`}`;
  if (skipped.some((s) => s.source === "worktrees" && s.reason !== "budget")) {
    fail(run, `worktrees failed with ${missing.length} places missing, ${such}`);
    continue;
  }
  if (!partial) {
    fail(run, `${missing.length} places missing without partial set, ${such}`);
    continue;
  }
  if (
    run.listed.size === 0 &&
    !skipped.some((s) => s.source === "worktrees" && s.reason === "budget")
  )
    fail(run, `listed no place without a worktrees budget skip, ${such}`);
  const count = missed.get(run.mode) ?? { runs: 0, empty: 0 };
  count.runs++;
  if (run.listed.size === 0) count.empty++;
  missed.set(run.mode, count);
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
  CODEX_HOME: join(fixture, "home", ".codex"),
  CLAUDE_CONFIG_DIR: join(fixture, "home"),
  XDG_CACHE_HOME: join(work, "fixture-cache"),
};
execFileSync("mkdir", ["-p", fixtureEnv.HOME]);
const scanArgs = ["--root", root, "--only", "worktrees", "--all", "--json"];
await whatfrees(scanArgs, { env: fixtureEnv });
// A busy disk can leave the fixture undecided; a scan that does must say it's partial.
let warmVerdict;
const editFailures = [];
for (let attempt = 1; attempt <= 3 && warmVerdict !== "safe"; attempt++) {
  const warm = await whatfrees(scanArgs, { env: fixtureEnv });
  warmVerdict = warm.report?.entries.find((e) => e.path === wt)?.verdict;
  if (warmVerdict !== "safe" && warm.report?.partial !== true)
    editFailures.push(
      `edit test: warm scan ${attempt} called the fixture ${warmVerdict} without partial set`,
    );
}
const before = await whatfrees(["check", wt], { env: fixtureEnv });
// Same size, same folder: only the file's contents and mtime change.
writeFileSync(join(wt, "a.txt"), "First\n");
const after = await whatfrees(["check", wt], { env: fixtureEnv });
if (warmVerdict !== "safe")
  editFailures.push(`edit test: no warm scan in 3 called the fixture safe (last: ${warmVerdict})`);
if (before.code !== 0)
  editFailures.push(`edit test: check refused the clean fixture (${before.code})`);
if (after.code === 0) editFailures.push("edit test: check passed after an in-place edit");
failures.push(...editFailures);

// The table.
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const pct = (values) => (values.length ? `${Math.min(...values)}–${Math.max(...values)} %` : "-");
console.log(`whatfrees ${version}, ${runs} runs per mode, ${flags.package ?? "packed build"}\n`);
console.log(
  "| mode | target | p50 | max | runs over max | IO pressure | safe T3 | unchecked | records | missing | unverified T3 | verify-safe failures | result |",
);
console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
const range = (list, key) => {
  const values = list.map((r) => r[key]).filter((v) => v !== undefined);
  return values.length ? `${Math.min(...values)}–${Math.max(...values)}` : "-";
};
console.log(
  `| reference --budget 60 | - | ${Math.round(ref.ms)} ms | - | - | ${ref.io ?? "-"} % | ${ref.report.entries.filter((e) => e.source === "worktrees" && e.path && isT3(e.path) && e.verdict === "safe").length} | - | - | - | - | - | ${union.size} places in all runs, ${refPlaces.size} here |`,
);
for (const [mode, { runs: count, empty }] of missed) {
  if (mode !== "--no-cache" && count > overMax)
    failures.push(`${mode}: ${count} partial runs missed places (at most ${overMax})`);
  if (mode === "--no-cache" && empty > overMax)
    failures.push(`${mode}: ${empty} partial runs listed no places (at most ${overMax})`);
}
for (const { mode, p50, max } of modes) {
  const list = all.filter((r) => r.mode === mode);
  const times = list.map((r) => r.ms);
  const over = max === undefined ? [] : times.filter((ms) => ms > max);
  if (p50 !== undefined && median(times) > p50)
    failures.push(`${mode}: p50 ${Math.round(median(times))} ms > ${p50} ms`);
  if (over.length > slowMax)
    failures.push(
      `${mode}: ${over.length} runs over ${max} ms (at most ${slowMax}), up to ${Math.round(Math.max(...over))} ms`,
    );
  const ok = !failures.some((f) => f.includes(`(${mode})`) || f.startsWith(`${mode}:`));
  const target = [p50 && `p50 ≤ ${p50}`, max && `max ≤ ${max}`].filter(Boolean).join(", ");
  console.log(
    `| ${mode} | ${target} ms | ${Math.round(median(times))} ms | ${Math.round(Math.max(...times))} ms | ${max === undefined ? "-" : `${over.length} of ${list.length} (≤ ${slowMax})`} | ${pct(list.map((r) => r.io).filter((v) => v !== null))} | ${range(list, "t3Safe")} | ${range(list, "unchecked")} | ${range(list, "records")} | ${range(list, "missing")} | ${range(list, "unverified")} | ${range(list, "verifyFailures")} | ${ok ? "pass" : "FAIL"} |`,
  );
}
console.log(
  `| in-place edit | check fails | - | - | - | - | warm: ${warmVerdict} | - | - | - | - | - | check ${before.code} → ${after.code}: ${editFailures.length === 0 ? "pass" : "FAIL"} |`,
);
console.log(
  `\nThe thread read answered with fresh evidence on ${all.filter((r) => r.answered).length} of ${all.filter((r) => r.report).length} runs with a report: ${modes
    .filter(({ args }) => args.includes("--json"))
    .map(({ mode }) => `${mode} ${all.filter((r) => r.mode === mode && r.answered).length}`)
    .join(", ")}.`,
);
console.log(
  `Warm runs whose thread read answered with a safe T3 worktree: ${withSafe.length} of ${answeredWarm.length} (at least half). Partial runs that missed places: ${[...missed].map(([mode, c]) => `${mode} ${c.runs} (${c.empty} listing none)`).join(", ") || "none"} (at most ${overMax} per mode; for --no-cache, the cap only applies to empty listings). Each run's misses: ${runLog}`,
);
console.log(failures.length === 0 ? "\nAll checks pass." : `\n${failures.length} failures:`);
for (const line of failures.slice(0, 30)) console.log(`- ${line}`);
process.exitCode = failures.length > 0 ? 1 : 0;
