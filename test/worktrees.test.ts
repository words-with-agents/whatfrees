// Real repositories, worktrees and leftovers in a temporary home, one per verdict.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  closeSync,
  constants,
  mkdirSync,
  existsSync,
  mkdtempSync,
  openSync,
  renameSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { openCache, type Cache } from "../src/cache.ts";
import { quote } from "../src/command.ts";
import { main } from "../src/main.ts";
import { check, scan } from "../src/scan.ts";
import * as scanModule from "../src/scan.ts";
import type { Found, SourceContext } from "../src/source.ts";
import { runSources } from "../src/sources.ts";
import { pnpmStore } from "../src/sources/pnpm-store.ts";
import {
  claudeProjects,
  discover,
  hostSites,
  readHostThreads,
} from "../src/sources/agent-roots.ts";
import { buildOutputSources } from "../src/sources/build-output.ts";
import { checkPath, worktrees } from "../src/sources/worktrees.ts";
import { WHOLE_TREE } from "./fixture.ts";

const base = mkdtempSync(join(realpathSync(tmpdir()), "whatfrees-worktrees-"));
const home = join(base, "home");
const root = join(home, ".t3", "worktrees");
const repo = join(base, "repo");
const origin = join(base, "origin.git");
const database = join(home, ".t3", "userdata", "statev2.sqlite");
const env = {
  PATH: process.env.PATH,
  HOME: home,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
// Where readHostThreads keeps its snapshots: inside the test's folder, on the database's filesystem.
const cacheHome = join(base, "xdg-cache");
const snapshots = join(cacheHome, "whatfrees", "host-snapshots");
const previousCache = process.env.XDG_CACHE_HOME;
process.env.XDG_CACHE_HOME = cacheHome;
// The one adapter whohosts ships with state, pointed at a database file of the test's choosing.
const threadsOf = (file: string) =>
  readHostThreads([{ ...hostSites(home)[0]!, database: file }], Infinity);
const strace = ["/usr/bin/strace", "/bin/strace"].find((file) => existsSync(file));
/** A cache folder on another filesystem than the database, where a hard link can't reach it. */
const crossDevice =
  process.platform === "linux" &&
  existsSync("/dev/shm") &&
  statSync("/dev/shm").dev !== statSync(base).dev
    ? mkdtempSync(join("/dev/shm", "whatfrees-xdev-"))
    : undefined;
const DAY = 24 * 60 * 60;
const now = Date.now() / 1000;
const exec = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await exec("git", ["-C", cwd, ...args], { env, encoding: "utf8" })).stdout;
}

/** Sets every mtime under `path` that whatfrees reads `days` back, the checkout's gitdir included. */
function age(path: string, days: number, gitdir?: string): void {
  const time = now - days * DAY;
  for (const name of ["", ...readdirSync(path, { recursive: true }).map(String)])
    if (!name.startsWith(".git/")) utimesSync(join(path, name), time, time);
  if (gitdir !== undefined)
    for (const file of ["index", "HEAD", "logs/HEAD"]) utimesSync(join(gitdir, file), time, time);
}

const path = (name: string) => join(root, "project", name);
const gitdir = (name: string) => join(repo, ".git", "worktrees", name);

async function worktree(name: string): Promise<void> {
  await git(repo, "worktree", "add", "-q", "-b", name, path(name), "origin/main");
}

let child: ChildProcess;

beforeAll(async () => {
  await git(base, "init", "-q", "--bare", "-b", "main", origin);
  await git(base, "init", "-q", "-b", "main", repo);
  writeFileSync(join(repo, "file.txt"), "one\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "one");
  await git(repo, "remote", "add", "origin", origin);
  await git(repo, "push", "-q", "origin", "main");
  mkdirSync(join(root, "project"), { recursive: true });

  for (const name of [
    "clean",
    "open-thread",
    "deleted-thread",
    "dirty",
    "untracked",
    "ignored",
    "built",
  ])
    await worktree(name);
  await git(repo, "config", "status.showUntrackedFiles", "no");
  writeFileSync(join(repo, ".git", "info", "exclude"), ".env\nnode_modules\ndist\n");
  writeFileSync(join(path("ignored"), ".env"), "keep this locally\n");
  writeFileSync(join(path("ignored"), "dist"), "a file, not build output\n");
  for (const dir of ["node_modules/pkg", "dist"])
    mkdirSync(join(path("built"), dir), { recursive: true });
  writeFileSync(join(path("built"), "node_modules", "pkg", "index.js"), "x\n");
  writeFileSync(join(path("built"), "dist", "manual-notes.txt"), "keep this locally\n");
  writeFileSync(join(path("dirty"), "file.txt"), "changed\n");
  writeFileSync(join(path("untracked"), "notes.md"), "new\n");

  await worktree("unpushed");
  writeFileSync(join(path("unpushed"), "file.txt"), "two\n");
  await git(path("unpushed"), "commit", "-q", "-am", "two");

  // `git stash create` and `store` leave the worktree as it was, so reset it after.
  await worktree("stashed");
  writeFileSync(join(path("stashed"), "file.txt"), "stashed\n");
  const stash = (await git(path("stashed"), "stash", "create")).trim();
  await git(path("stashed"), "stash", "store", "-m", "On stashed: keep this", stash);
  await git(path("stashed"), "checkout", "--", ".");

  for (const name of ["gone", "gone-open"]) {
    await worktree(name);
    rmSync(gitdir(name), { recursive: true });
  }

  await worktree("busy");
  for (const name of readdirSync(join(root, "project")))
    age(path(name), 3, name.startsWith("gone") ? undefined : gitdir(name));

  await worktree("recent");

  mkdirSync(join(root, "old-logs"));
  writeFileSync(join(root, "old-logs", "build.log"), "x".repeat(4096));
  age(join(root, "old-logs"), 40);
  writeFileSync(join(root, "old.log"), "log\n");
  utimesSync(join(root, "old.log"), now - 40 * DAY, now - 40 * DAY);
  mkdirSync(join(root, "new-repro"));
  writeFileSync(join(root, "new-repro", "repro.ts"), "x");
  age(join(root, "new-repro"), 3);

  mkdirSync(join(home, ".t3", "userdata"));
  const db = new DatabaseSync(database);
  db.exec(`pragma journal_mode = wal;
    create table orchestration_v2_projection_threads (thread_id text primary key, title text not null, archived_at text, deleted_at text, payload_json text not null);`);
  const insert = db.prepare(
    "insert into orchestration_v2_projection_threads values (?, ?, ?, ?, json_object('worktreePath', ?))",
  );
  insert.run("a", "Open work", null, null, path("open-thread"));
  insert.run("b", "Done work", null, "2026-11-01T00:00:00Z", path("deleted-thread"));
  insert.run("c", "Open orphan", null, null, path("gone-open"));
  insert.run("n", "No worktree", null, null, null);
  db.close();

  // Keep the checkout busy until teardown, even when the suite runs slowly.
  child = spawn("cat", [], { cwd: path("busy"), stdio: ["pipe", "ignore", "ignore"] });
});

afterAll(() => {
  child?.kill();
  rmSync(base, { recursive: true, force: true });
  if (crossDevice !== undefined) rmSync(crossDevice, { recursive: true, force: true });
  if (previousCache === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = previousCache;
});

/**
 * Runs `use` while T3 Code, in another process, holds the database open: one committed thread only
 * in the WAL, and one write still pending.
 */
async function holdOpen(use: () => Promise<unknown>): Promise<void> {
  const writer = spawn(
    process.execPath,
    [
      "-e",
      `const { DatabaseSync } = require("node:sqlite");
      const [file, gone, clean] = process.argv.slice(1);
      const db = new DatabaseSync(file);
      db.exec("pragma wal_autocheckpoint = 0");
      const add = db.prepare("insert into orchestration_v2_projection_threads values (?, ?, null, null, json_object('worktreePath', ?))");
      add.run("d", "Only in WAL", gone);
      db.exec("begin immediate");
      add.run("e", "Not committed", clean);
      process.on("disconnect", () => {
        db.exec("rollback");
        db.exec("delete from orchestration_v2_projection_threads where thread_id = 'd'");
        db.close();
      });
      process.send("ready");`,
      database,
      path("gone"),
      path("clean"),
    ],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  const exited = once(writer, "exit");
  try {
    await Promise.race([
      once(writer, "message"),
      exited.then(([code, signal]) => {
        throw new Error(`T3 fixture exited before it was ready (${signal ?? code}).`);
      }),
    ]);
    await use();
  } finally {
    if (writer.connected) writer.disconnect();
    expect(await exited).toEqual([0, null]);
  }
}

function ctx(extra: Partial<SourceContext> = {}): SourceContext {
  return {
    platform: process.platform === "darwin" ? "darwin" : "linux",
    home,
    env,
    roots: [],
    signal: new AbortController().signal,
    ...extra,
  };
}

async function found(): Promise<Map<string, Found>> {
  const list = await worktrees.entries(ctx());
  return new Map(list.filter((item) => item.key === undefined).map((item) => [item.path!, item]));
}

describe("worktrees", () => {
  it("does not skip worktrees when a short budget lists an empty root", async () => {
    const empty = mkdtempSync(join(base, "empty-worktrees-"));
    // The short budget disables readers; starting the listing worker need not fit real time.
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    try {
      const report = await scan({
        sources: [{ ...worktrees, entries: (ctx) => worktrees.entries({ ...ctx, home: empty }) }],
        roots: [empty],
        budget: 0.55,
        cache: false,
      });
      expect(report.entries).toEqual([]);
      expect(report.skipped).toEqual([]);
      expect(report.partial).toBe(false);
    } finally {
      vi.useRealTimers();
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("reports a discovery timeout even before any entries are found", async () => {
    const report = await scan({
      sources: [
        { ...worktrees, entries: (ctx) => worktrees.entries({ ...ctx, home, deadline: 0 }) },
      ],
      roots: [root],
      exact: true,
      cache: false,
    });
    // T3 Code's database is found without discovery, but alone it doesn't answer for the source.
    expect(report.entries).toEqual([]);
    expect(report.skipped).toEqual([{ source: "worktrees", reason: "budget" }]);
    expect(report.partial).toBe(true);
    expect(report.next).toContainEqual(
      expect.objectContaining({ command: "whatfrees --budget 10" }),
    );
  });

  it("shows the last record, dated, for a checkout git didn't answer for in time, and unchecked without one", async () => {
    const scanRoot = join(base, "status-root");
    const checkout = join(scanRoot, "slow-status");
    mkdirSync(scanRoot);
    await git(repo, "worktree", "add", "-q", "--detach", checkout, "origin/main");
    age(checkout, 3, gitdir("slow-status"));

    const bin = join(base, "status-bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh
if [ "$5" = status ]; then
  case "$WHATFREES_TEST_STATUS" in
    timeout) exec sleep 30 ;;
    error) echo 'fixture status error' >&2; exit 1 ;;
  esac
fi
PATH="$WHATFREES_TEST_REAL_PATH" exec git "$@"
`,
      { mode: 0o755 },
    );
    const options = (status: string) => ({
      roots: [scanRoot],
      sources: [
        {
          ...worktrees,
          entries: (context: SourceContext) =>
            worktrees.entries({
              ...context,
              home: join(base, "status-home"),
              env: {
                ...env,
                PATH: `${bin}:${env.PATH}`,
                WHATFREES_TEST_REAL_PATH: env.PATH,
                WHATFREES_TEST_STATUS: status,
              },
            }),
        },
      ],
    });
    const retry = expect.objectContaining({ command: "whatfrees --budget 10" });
    vi.stubEnv("XDG_CACHE_HOME", join(base, "status-cache"));
    try {
      const unrecorded = await scan({ ...options("timeout"), budget: 2, cache: false });
      expect(unrecorded.entries).toMatchObject([
        {
          path: checkout,
          verdict: "unchecked",
          evidence: expect.arrayContaining(["The budget ran out before git status answered."]),
        },
      ]);

      const cold = await scan({ ...options("ok"), exact: true });
      expect(cold.entries).toMatchObject([{ path: checkout, verdict: "safe" }]);
      // Its folder moves, so git status has to run again; it stays out of `live`.
      age(checkout, 4, gitdir("slow-status"));

      const started = performance.now();
      const timedOut = await scan({ ...options("timeout"), budget: 2 });
      expect(performance.now() - started).toBeLessThan(3000);
      expect(timedOut.entries).toMatchObject([
        {
          path: checkout,
          verdict: "ask",
          checkedAt: expect.any(String),
          command: `whatfrees check ${checkout}`,
          cached: true,
          bytes: { frees: cold.entries[0]!.bytes.frees, precision: WHOLE_TREE },
        },
      ]);
      expect(timedOut.entries[0]!.evidence.join(" ")).toMatch(
        /Clean, pushed .* Checked less than a minute ago; the budget ran out before whatfrees checked again\. It was safe then/,
      );
      expect(timedOut.partial).toBe(true);
      expect(timedOut.next).toContainEqual(retry);

      // The stopped git status is kept with its date: the same budget doesn't wait on it again.
      const again = performance.now();
      const plateau = await scan({ ...options("timeout"), budget: 2 });
      expect(performance.now() - again).toBeLessThan(1500);
      expect(plateau.entries).toMatchObject([
        { path: checkout, verdict: "unchecked", command: `whatfrees check ${checkout}` },
      ]);
      expect(plateau.entries[0]!.evidence.join(" ")).toMatch(
        new RegExp(
          `git status ran \\d\\.\\d s without an answer on \\d{4}-.*whatfrees check ${checkout} runs it again`,
        ),
      );
      // A moved stamp asks git again.
      age(checkout, 5, gitdir("slow-status"));

      const failed = await scan({ ...options("error"), budget: 2 });
      expect(failed.entries).toMatchObject([
        {
          path: checkout,
          verdict: "unchecked",
          evidence: expect.arrayContaining([expect.stringContaining("fixture status error")]),
          cached: true,
          bytes: { precision: WHOLE_TREE },
        },
      ]);
      expect(failed.partial).toBe(false);
      expect(failed.next).not.toContainEqual(retry);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 10_000);

  it("gives each checkout and leftover its verdict, with the evidence behind it", async () => {
    const byPath = await found();
    const verdicts = Object.fromEntries(
      [...byPath].map(([p, item]) => [p.slice(root.length + 1), item.verdict]),
    );
    expect(verdicts).toEqual({
      "project/clean": "safe",
      "project/deleted-thread": "safe",
      "project/open-thread": "ask",
      "project/dirty": "unsaved",
      "project/untracked": "unsaved",
      "project/ignored": "ask",
      "project/built": "ask",
      "project/unpushed": "unsaved",
      "project/stashed": "unsaved",
      "project/gone": "orphan",
      "project/gone-open": "ask",
      "project/busy": "live",
      "project/recent": "live",
      "old-logs": "ask",
      "old.log": "orphan",
      "new-repro": "ask",
    });
    const evidence = (name: string) => byPath.get(join(root, name))!.evidence?.join(" ");
    expect(evidence("project/dirty")).toMatch(/git status lists 1 .*file\.txt/);
    expect(evidence("project/untracked")).toMatch(/notes\.md/);
    expect(evidence("project/ignored")).toMatch(/ignored.*\.env/);
    expect(evidence("project/built")).toMatch(/2 ignored.*: dist\/, node_modules\//);
    expect(evidence("project/clean")).toMatch(/No T3 Code thread names it/);
    expect(evidence("project/unpushed")).toMatch(/on no remote branch/);
    expect(evidence("project/stashed")).toMatch(/1 stash entry .* stashed/);
    expect(evidence("project/gone")).toMatch(/is gone/);
    expect(evidence("project/busy")).toMatch(/running process/);
    expect(evidence("project/deleted-thread")).toMatch(/"Done work" was deleted/);
    expect(evidence("project/open-thread")).toMatch(/"Open work" is still open/);
    expect(evidence("project/gone-open")).toMatch(/"Open orphan" is still open/);
  });

  it("hands git's own remove for a safe worktree, rm for orphans and leftovers, each after a re-check, and check for the rest", async () => {
    const byPath = await found();
    const recheck = (p: string, verdict: string) => [
      "whatfrees",
      "check",
      `--require=${verdict}`,
      p,
      "&&",
    ];
    expect(byPath.get(path("clean"))!.command).toEqual([
      ...recheck(path("clean"), "safe"),
      "git",
      "-C",
      repo,
      "worktree",
      "remove",
      path("clean"),
    ]);
    expect(byPath.get(path("gone"))!.command).toEqual([
      ...recheck(path("gone"), "orphan"),
      "rm",
      "-rf",
      "--",
      path("gone"),
    ]);
    expect(byPath.get(join(root, "old.log"))!.command).toEqual([
      ...recheck(join(root, "old.log"), "orphan"),
      "rm",
      "-rf",
      "--",
      join(root, "old.log"),
    ]);
    expect(byPath.get(join(root, "old-logs"))!.command).toEqual([
      "whatfrees",
      "check",
      join(root, "old-logs"),
    ]);
    expect(byPath.get(path("dirty"))!.command).toEqual(["whatfrees", "check", path("dirty")]);
    expect(byPath.get(path("built"))!.command).toEqual(["whatfrees", "check", path("built")]);
    expect(byPath.get(path("busy"))!.command).toEqual(["whatfrees", "check", path("busy")]);
  });

  it("keeps local-only files in ignored output directories out of safe cleanup", async () => {
    const result = await checkPath(path("built"), ctx());
    expect(result.verdict).toBe("ask");
    expect(result.evidence.join(" ")).toMatch(/ignored.*dist\//);
  });

  it("ends within the budget when git hangs, leaving what git didn't answer unchecked", async () => {
    const bin = join(base, "slow-bin");
    mkdirSync(bin, { recursive: true });
    // A child of the fake git holds its stdout, as a hook or credential helper might.
    writeFileSync(join(bin, "git"), "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
    const started = performance.now();
    const run = await runSources([worktrees], {
      budgetMs: 2000,
      platform: ctx().platform,
      home: join(base, "slow-git-home"),
      roots: [join(root, "project")],
      env: { ...env, PATH: `${bin}:${env.PATH}` },
    });
    expect(performance.now() - started).toBeLessThan(2100);
    const verdict = (p: string) => run.entries.find((e) => e.path === p)?.verdict;
    expect(verdict(path("clean"))).toBe("unchecked");
    expect(verdict(path("busy"))).toBe("live");
    const clean = run.entries.find((e) => e.path === path("clean"))!;
    expect(clean.evidence.join(" ")).toMatch(/budget ran out before git/);
  });

  it("trusts a HEAD at a remote branch's tip without asking git rev-list", async () => {
    // git's own binary: a git found on PATH may be a wrapper that looks up PATH again.
    const real = join((await git(base, "--exec-path")).trim(), "git");
    const bin = join(base, "no-rev-list-bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nfor a; do [ "$a" = rev-list ] && exit 1; done\nexec ${real} "$@"\n`,
      { mode: 0o755 },
    );
    const run = await runSources([worktrees], {
      budgetMs: Infinity,
      platform: ctx().platform,
      home,
      env: { ...env, PATH: `${bin}:${env.PATH}` },
    });
    const verdict = (p: string) => run.entries.find((e) => e.path === p)?.verdict;
    expect(verdict(path("clean"))).toBe("safe");
    expect(verdict(path("unpushed"))).toBe("unchecked");
  }, 20_000);

  it("rejects a detached HEAD at a shadowed packed remote tip", async () => {
    const checkout = path("shadowed-tip");
    const tip = (await git(path("unpushed"), "rev-parse", "HEAD")).trim();
    const ancestor = (await git(repo, "rev-parse", "origin/main")).trim();
    const ref = "refs/remotes/origin/shadowed-tip";
    await git(repo, "worktree", "add", "-q", "--detach", checkout, tip);
    age(checkout, 3, gitdir("shadowed-tip"));
    try {
      await git(repo, "update-ref", ref, tip);
      await git(repo, "pack-refs", "--all");
      expect((await checkPath(checkout, ctx())).verdict).toBe("safe");
      await git(repo, "update-ref", ref, ancestor);
      expect(await git(repo, "rev-list", tip, "--not", "--remotes")).toBe(`${tip}\n`);
      expect((await checkPath(checkout, ctx())).verdict).toBe("unsaved");
      const lock = join(repo, ".git", "refs", "remotes", "origin", "pending.lock");
      writeFileSync(lock, `${tip}\n`);
      try {
        expect((await checkPath(checkout, ctx())).verdict).toBe("unsaved");
      } finally {
        rmSync(lock);
      }
    } finally {
      await git(repo, "update-ref", "-d", ref);
      await git(repo, "worktree", "remove", checkout);
    }
  });

  it("reads a worktree's own gitdir when its name ends in a no-break space", async () => {
    const pushed = path("trailing");
    const local = path("trailing ");
    await git(repo, "worktree", "add", "-q", "--detach", pushed, "origin/main");
    await git(repo, "worktree", "add", "-q", "--detach", local, "origin/main");
    writeFileSync(join(local, "file.txt"), "local\n");
    await git(local, "commit", "-q", "-am", "local");
    age(pushed, 3, gitdir("trailing"));
    age(local, 3, gitdir("trailing "));
    try {
      expect((await checkPath(local, ctx())).verdict).toBe("unsaved");
    } finally {
      for (const checkout of [pushed, local]) await git(repo, "worktree", "remove", checkout);
    }
  });

  it("skips git status when reachability already found unpushed work", async () => {
    const real = join((await git(base, "--exec-path")).trim(), "git");
    const bin = join(base, "record-status-bin");
    const calls = join(bin, "status-calls");
    mkdirSync(bin);
    writeFileSync(calls, "");
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nif [ "$5" = status ]; then printf '%s\\n' "$2" >> "$WHATFREES_STATUS_CALLS"; fi\nexec "${real}" "$@"\n`,
      { mode: 0o755 },
    );
    const run = await runSources([worktrees], {
      budgetMs: Infinity,
      platform: ctx().platform,
      home,
      env: { ...env, PATH: `${bin}:${env.PATH}`, WHATFREES_STATUS_CALLS: calls },
    });
    const verdict = (p: string) => run.entries.find((e) => e.path === p)?.verdict;
    const checked = readFileSync(calls, "utf8").split("\n");
    expect(verdict(path("unpushed"))).toBe("unsaved");
    expect(checked).not.toContain(path("unpushed"));
    expect(checked).toContain(path("clean"));
  });

  it("trusts a HEAD a remote keeps as a pull request's head, and keeps that answer", async () => {
    const name = "squashed";
    await worktree(name);
    writeFileSync(join(path(name), "file.txt"), "squashed\n");
    await git(path(name), "commit", "-q", "-am", "squashed");
    age(path(name), 3, gitdir(name));
    const head = (await git(path(name), "rev-parse", "HEAD")).trim();
    const facts = new Map<string, { stamp: string; value: unknown }>();
    const kept = {
      fact: (key: string, stamp: string) =>
        facts.get(key)?.stamp === stamp ? facts.get(key)!.value : undefined,
      setFact: (key: string, stamp: string, value: unknown) => facts.set(key, { stamp, value }),
      lastFact: (key: string) => facts.get(key)?.value,
    };
    const scanned = async (extra: Partial<SourceContext> = {}) =>
      (await worktrees.entries(ctx(extra))).find((e) => e.path === path(name))!;
    try {
      const unknown = await checkPath(path(name), ctx());
      expect(unknown.verdict).toBe("unsaved");
      expect(unknown.evidence.join(" ")).toMatch(/is no pull request's head on origin/);
      await git(repo, "push", "-q", "origin", `${head}:refs/pull/7/head`);
      const pulled = await checkPath(path(name), ctx());
      expect(pulled.verdict).toBe("safe");
      expect(pulled.evidence.join(" ")).toMatch(/origin keeps it as the head of pull request #7/);
      const offline = await checkPath(path(name), ctx({ offline: true }));
      expect(offline.verdict).toBe("unsaved");
      expect(offline.evidence.join(" ")).toMatch(/--offline/);
      expect((await scanned({ facts: kept })).verdict).toBe("safe");
      // The remote forgets the ref; the kept answer still holds without asking.
      await git(origin, "update-ref", "-d", "refs/pull/7/head");
      expect((await scanned({ facts: kept })).verdict).toBe("safe");
      expect((await scanned()).verdict).toBe("unsaved");
    } finally {
      await git(repo, "worktree", "remove", "--force", path(name));
      await git(repo, "branch", "-D", name);
    }
  });

  it("does not offer recursive removal of a clone with unchecked submodules", async () => {
    const extra = join(base, "submodule-root");
    const clone = join(extra, "clone");
    const module = join(clone, "module");
    mkdirSync(clone, { recursive: true });
    await git(clone, "init", "-q", "-b", "submodule-fixture");
    writeFileSync(join(clone, "file.txt"), "tracked\n");
    await git(clone, "-c", "protocol.file.allow=always", "submodule", "add", "-q", repo, "module");
    await git(clone, "add", ".");
    await git(clone, "commit", "-q", "-m", "Add submodule");
    await git(clone, "remote", "add", "origin", origin);
    await git(clone, "push", "-q", "origin", "submodule-fixture");
    const exclude = join(extra, "exclude");
    writeFileSync(exclude, ".env\n");
    await git(module, "config", "core.excludesFile", exclude);
    writeFileSync(join(module, ".env"), "local settings\n");
    age(clone, 3, join(clone, ".git"));

    const report = await worktrees.entries(ctx({ roots: [extra] }));
    const result = await check(clone);
    expect({ entry: report.find((item) => item.path === clone), result }).toMatchObject({
      entry: { verdict: "ask", command: ["whatfrees", "check", clone] },
      result: { verdict: "ask", deletable: false },
    });
    expect(result.evidence.join(" ")).toMatch(/submodules/);
  });

  it("asks for a worktree with submodule data that git worktree remove refuses or git status skips", async () => {
    const extra = join(base, "submodule-worktrees");
    const populated = join(extra, "populated");
    const uninitialized = join(extra, "uninitialized");
    await git(repo, "worktree", "add", "-q", "-b", "with-submodule", populated, "origin/main");
    await git(
      populated,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      origin,
      "module",
    );
    await git(populated, "commit", "-q", "-m", "Add submodule");
    await git(populated, "push", "-q", "origin", "with-submodule");
    await git(repo, "worktree", "add", "-q", "--detach", uninitialized, "origin/with-submodule");
    age(populated, 3, gitdir("populated"));
    age(uninitialized, 3, gitdir("uninitialized"));

    const report = await worktrees.entries(ctx({ roots: [extra] }));
    const entry = (p: string) => report.find((item) => item.path === p);
    const result = await check(populated);
    expect({ entry: entry(populated), result }).toMatchObject({
      entry: { verdict: "ask", command: ["whatfrees", "check", populated] },
      result: { verdict: "ask", deletable: false },
    });
    expect(result.evidence.join(" ")).toMatch(/submodule repositories/);
    expect(entry(uninitialized)).toMatchObject({ verdict: "safe" });

    // git status doesn't list a file in an uninitialized submodule's folder, and git worktree remove deletes it.
    const notes = join(uninitialized, "module", "notes.txt");
    writeFileSync(notes, "local\n");
    const stray = await check(uninitialized);
    expect(stray).toMatchObject({ verdict: "ask", deletable: false });
    expect(stray.evidence.join(" ")).toMatch(/submodule folder module isn't empty/);

    const facts = await openCache(join(base, "submodule-cache"));
    const scanWorktree = async () =>
      (await worktrees.entries(ctx({ roots: [extra], facts }))).find(
        (item) => item.path === uninitialized,
      );
    expect(await scanWorktree()).toMatchObject({ verdict: "ask" });
    const saved = join(base, "saved-submodule-notes.txt");
    renameSync(notes, saved);
    expect(await check(uninitialized)).toMatchObject({ verdict: "safe", deletable: true });
    expect(await scanWorktree()).toMatchObject({
      verdict: "safe",
      evidence: expect.arrayContaining([expect.stringContaining("git status was clean")]),
    });
    renameSync(saved, notes);
    expect(await scanWorktree()).toMatchObject({ verdict: "ask" });
  });

  it("skips git ls-files for clean checkouts whose index has no gitlinks", async () => {
    const extra = join(base, "index-fast-path");
    const v2 = join(extra, "v2");
    const v4 = join(extra, "v4");
    const cleanClone = join(extra, "clean-clone");
    const sha256Origin = join(base, "sha256-origin.git");
    const sha256Repo = join(base, "sha256-repo");
    const sha256Worktree = join(extra, "sha256-wt");
    const withSub = join(extra, "with-sub");
    mkdirSync(extra, { recursive: true });

    const tip = (await git(repo, "rev-parse", "origin/main")).trim();
    await git(repo, "worktree", "add", "-q", "--detach", v2, "origin/main");
    await git(repo, "worktree", "add", "-q", "--detach", v4, "origin/main");
    await git(v4, "update-index", "--index-version", "4");
    await git(repo, "worktree", "add", "-q", "-b", "fast-path-sub", withSub, "origin/main");
    await git(withSub, "update-index", "--add", "--cacheinfo", `160000,${tip},mod`);
    await git(withSub, "commit", "-q", "-m", "Add gitlink");
    await git(withSub, "push", "-q", "origin", "fast-path-sub");
    mkdirSync(join(withSub, "mod"), { recursive: true });
    await git(base, "clone", "-q", origin, cleanClone);
    await git(base, "init", "-q", "--bare", "--object-format=sha256", "-b", "main", sha256Origin);
    await git(base, "init", "-q", "--object-format=sha256", "-b", "main", sha256Repo);
    writeFileSync(join(sha256Repo, "file.txt"), "sha256\n");
    await git(sha256Repo, "add", ".");
    await git(sha256Repo, "commit", "-q", "-m", "one");
    await git(sha256Repo, "remote", "add", "origin", sha256Origin);
    await git(sha256Repo, "push", "-q", "origin", "main");
    await git(sha256Repo, "worktree", "add", "-q", "--detach", sha256Worktree, "origin/main");

    age(v2, 3, gitdir("v2"));
    age(v4, 3, gitdir("v4"));
    age(withSub, 3, gitdir("with-sub"));
    age(cleanClone, 3, join(cleanClone, ".git"));
    age(sha256Worktree, 3, join(sha256Repo, ".git", "worktrees", "sha256-wt"));

    const real = join((await git(base, "--exec-path")).trim(), "git");
    const bin = join(base, "record-ls-files-bin");
    const calls = join(bin, "ls-files-calls");
    mkdirSync(bin);
    writeFileSync(calls, "");
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh
if [ "$5" = ls-files ]; then printf '%s\\n' "$2" >> "$WHATFREES_LS_FILES_CALLS"; fi
exec "${real}" "$@"
`,
      { mode: 0o755 },
    );

    const report = await worktrees.entries(
      ctx({
        home: join(base, "index-fast-path-home"),
        roots: [extra],
        env: { ...env, PATH: `${bin}:${env.PATH}`, WHATFREES_LS_FILES_CALLS: calls },
      }),
    );
    const verdict = (p: string) => report.find((item) => item.path === p)?.verdict;
    const called = readFileSync(calls, "utf8").split("\n").filter(Boolean);
    expect(verdict(v2)).toBe("safe");
    expect(verdict(v4)).toBe("safe");
    expect(verdict(cleanClone)).toBe("safe");
    expect(verdict(sha256Worktree)).toBe("safe");
    expect(verdict(withSub)).toBe("safe");
    expect(called).toEqual([withSub]);
  }, 20_000);

  it("still checks gitlinks without .gitmodules and in split or sparse indexes", async () => {
    const extra = join(base, "edge-gitlinks");
    const bare = join(extra, "bare-gitlink");
    const split = join(extra, "split-index");
    const sparse = join(extra, "sparse-index");
    mkdirSync(extra, { recursive: true });

    // Bare gitlink (mode 160000 with no .gitmodules).
    const tip = (await git(repo, "rev-parse", "origin/main")).trim();
    await git(repo, "worktree", "add", "-q", "-b", "bare-gitlink", bare, "origin/main");
    await git(bare, "update-index", "--add", "--cacheinfo", `160000,${tip},bare-mod`);
    await git(bare, "commit", "-q", "-m", "Add bare gitlink");
    await git(bare, "push", "-q", "origin", "bare-gitlink");
    mkdirSync(join(bare, "bare-mod"), { recursive: true });
    writeFileSync(join(bare, "bare-mod", "notes.txt"), "local\n");
    age(bare, 3, gitdir("bare-gitlink"));

    // Split index: the gitlink lives in sharedindex.* while the main index carries a `link` extension.
    await git(repo, "worktree", "add", "-q", "--detach", split, "origin/bare-gitlink");
    await git(split, "update-index", "--split-index");
    writeFileSync(join(split, "bare-mod", "notes.txt"), "local\n");
    age(split, 3, gitdir("split-index"));

    // Sparse index: the gitlink sits under a collapsed `040000` directory (`sdir` extension).
    const sparseSetup = join(base, "sparse-setup");
    await git(repo, "worktree", "add", "-q", "-b", "nested-gitlink", sparseSetup, "origin/main");
    mkdirSync(join(sparseSetup, "keep"), { recursive: true });
    writeFileSync(join(sparseSetup, "keep", "ok.txt"), "ok\n");
    await git(sparseSetup, "add", "keep/ok.txt");
    await git(sparseSetup, "update-index", "--add", "--cacheinfo", `160000,${tip},nested/mod`);
    await git(sparseSetup, "commit", "-q", "-m", "Add nested gitlink");
    await git(sparseSetup, "push", "-q", "origin", "nested-gitlink");
    await git(repo, "worktree", "remove", "--force", sparseSetup);

    await git(repo, "worktree", "add", "-q", "--detach", sparse, "origin/nested-gitlink");
    await git(sparse, "sparse-checkout", "init", "--cone", "--sparse-index");
    await git(sparse, "sparse-checkout", "set", "keep");
    age(sparse, 3, gitdir("sparse-index"));

    const real = join((await git(base, "--exec-path")).trim(), "git");
    const bin = join(base, "edge-ls-files-bin");
    const calls = join(bin, "ls-files-calls");
    mkdirSync(bin);
    writeFileSync(calls, "");
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh
if [ "$5" = ls-files ]; then printf '%s\\n' "$2" >> "$WHATFREES_LS_FILES_CALLS"; fi
exec "${real}" "$@"
`,
      { mode: 0o755 },
    );
    const wrappedCtx = ctx({
      env: { ...env, PATH: `${bin}:${env.PATH}`, WHATFREES_LS_FILES_CALLS: calls },
    });

    const bareResult = await checkPath(bare, wrappedCtx);
    expect(bareResult.verdict).toBe("ask");
    expect(bareResult.evidence.join(" ")).toMatch(/submodule folder bare-mod isn't empty/);

    const splitResult = await checkPath(split, wrappedCtx);
    expect(splitResult.verdict).toBe("ask");
    expect(splitResult.evidence.join(" ")).toMatch(/submodule folder bare-mod isn't empty/);

    const sparseClean = await checkPath(sparse, wrappedCtx);
    expect(sparseClean.verdict).toBe("safe");
    expect(readFileSync(calls, "utf8").split("\n").filter(Boolean)).toEqual([bare, split, sparse]);

    mkdirSync(join(sparse, "nested", "mod"), { recursive: true });
    writeFileSync(join(sparse, "nested", "mod", "notes.txt"), "local\n");
    age(sparse, 3, gitdir("sparse-index"));
    const sparseStray = await checkPath(sparse, wrappedCtx);
    expect(sparseStray.verdict).toBe("ask");
    expect(sparseStray.evidence.join(" ")).toMatch(/submodule folder nested\/mod isn't empty/);
  }, 20_000);

  it("finds nothing on a machine with no agent folders", async () => {
    const bare = { ...ctx(), home: join(base, "nobody") };
    expect(await worktrees.detect(bare)).toBe(false);
  });
});

describe("check", () => {
  it("does not treat a checkout's own files as stale agent leftovers", async () => {
    const codexHome = join(base, "codex");
    const checkout = join(codexHome, "worktrees", "linked");
    mkdirSync(join(codexHome, "worktrees"), { recursive: true });
    await git(repo, "worktree", "add", "-q", "--detach", checkout, "origin/main");
    await git(checkout, "init", "-q", "nested");
    age(checkout, 40);
    const context = ctx({ env: { ...env, CODEX_HOME: codexHome } });
    for (const name of [".git", "file.txt"])
      expect((await checkPath(join(checkout, name), context)).verdict).toBe("ask");
    expect((await checkPath(join(root, "old.log"), context)).verdict).toBe("orphan");
  });

  it("does not mark unrelated paths or deep checkout containers deletable based on age", async () => {
    const extra = join(base, "extra");
    const documents = join(extra, "documents");
    const nested = join(documents, "projects", "client", "repo");
    mkdirSync(nested, { recursive: true });
    await git(nested, "init", "-q");
    writeFileSync(join(nested, "notes.txt"), "untracked work\n");
    age(documents, 40);
    expect(await check(documents)).toMatchObject({ verdict: "ask", deletable: false });
    const report = await worktrees.entries(ctx({ roots: [extra] }));
    expect(report.find((item) => item.path === documents)).toMatchObject({
      verdict: "ask",
      command: ["whatfrees", "check", documents],
    });
  });

  it("uses the physical location through a symlinked ancestor, but not a final symlink", async () => {
    const alias = join(base, "alias");
    symlinkSync(join(root, "project"), alias);
    expect((await checkPath(join(alias, "busy"), ctx())).verdict).toBe("live");
    expect((await checkPath(join(alias, "open-thread"), ctx())).verdict).toBe("ask");
    expect((await checkPath(alias, ctx())).evidence.join(" ")).not.toMatch(/running process/);
  });

  it("reads a checkpointed WAL database without creating sidecars", async () => {
    expect(readdirSync(join(database, ".."))).toEqual(["statev2.sqlite"]);
    expect((await checkPath(path("open-thread"), ctx())).verdict).toBe("ask");
    expect(readdirSync(join(database, ".."))).toEqual(["statev2.sqlite"]);
  });

  it("reads committed threads from a database T3 Code holds open, and changes none of its files", async () => {
    await holdOpen(async () => {
      const dir = join(database, "..");
      const files = () => readdirSync(dir).sort();
      // Bytes, size and mtime. The snapshot's hard link changes the main file's link count and
      // ctime, which describe the inode, not its contents.
      const state = () =>
        files().map((name) => {
          const st = statSync(join(dir, name));
          return [name, st.size, st.mtimeMs, readFileSync(join(dir, name))];
        });
      expect(files()).toEqual(["statev2.sqlite", "statev2.sqlite-shm", "statev2.sqlite-wal"]);
      for (const name of files()) chmodSync(join(dir, name), 0o444);
      chmodSync(dir, 0o555);
      try {
        const before = state();
        const gone = await checkPath(path("gone"), ctx());
        expect(gone.verdict).toBe("ask");
        expect(gone.evidence.join(" ")).toMatch(/"Only in WAL" is still open/);
        const clean = await checkPath(path("clean"), ctx());
        expect(clean.verdict).toBe("safe");
        expect(clean.evidence.join(" ")).not.toMatch(/Not committed|couldn't be verified/);
        const listed = await worktrees.entries(ctx());
        expect(listed.find((e) => e.path === path("gone"))!.verdict).toBe("ask");
        expect(listed.find((e) => e.path === path("clean"))!.verdict).toBe("safe");
        expect(state()).toEqual(before);
        expect(readdirSync(snapshots)).toEqual([]);
      } finally {
        chmodSync(dir, 0o755);
        for (const name of files()) chmodSync(join(dir, name), 0o644);
      }
    });
    expect((await checkPath(path("gone"), ctx())).verdict).toBe("orphan");
  });

  it.runIf(process.platform === "linux" && strace !== undefined)(
    "opens T3 Code's live database files read-only, and never its -shm or -journal",
    async () => {
      const trace = join(base, "openat.txt");
      const module = join(import.meta.dirname, "../src/sources/agent-roots.ts");
      const reader = `import { hostSites, readHostThreads } from ${JSON.stringify(module)};
        const threads = await readHostThreads([{ ...hostSites(${JSON.stringify(home)})[0], database: ${JSON.stringify(database)} }], Infinity);
        if (threads?.get(${JSON.stringify(path("gone"))})?.title !== "Only in WAL") process.exit(1);`;
      const args = ["-f", "-e", "trace=openat", "-o", trace, process.execPath];
      await holdOpen(() =>
        exec(strace!, [...args, "--input-type=module", "-e", reader], {
          env: { ...process.env, XDG_CACHE_HOME: cacheHome },
        }),
      );
      const opens = readFileSync(trace, "utf8")
        .split("\n")
        .filter((line) => line.includes(`"${database}`));
      // The main file is opened through the snapshot's hard link, the WAL only to copy it.
      expect(opens.some((line) => line.includes(`"${database}-wal"`))).toBe(true);
      for (const line of opens) {
        expect(line.includes(`"${database}-wal", O_RDONLY`)).toBe(true);
        expect(line).not.toMatch(/O_RDWR|O_WRONLY|O_CREAT|O_TRUNC/);
      }
    },
  );

  it("reads T3 threads and projects from a live WAL in the same scan", async () => {
    const project = join(base, "t3-project");
    const output = join(project, "target");
    mkdirSync(output, { recursive: true });
    writeFileSync(join(project, "Cargo.toml"), "[package]\n");
    writeFileSync(join(output, "tool"), "output");
    age(project, 3);

    const db = new DatabaseSync(database);
    try {
      db.exec(`pragma wal_autocheckpoint = 0;
        create table projection_projects (workspace_root text, deleted_at text);`);
      db.prepare("insert into projection_projects values (?, null)").run(project);
      await holdOpen(async () => {
        const buildOutput = buildOutputSources().find(({ id }) => id === "build-output")!;
        const report = await runSources([worktrees, buildOutput], {
          ...ctx(),
          budgetMs: Infinity,
          workers: 0,
        });
        expect(report.skipped).toEqual([]);
        expect(report.entries.find((entry) => entry.path === path("clean"))?.verdict).toBe("safe");
        expect(
          report.entries.find((entry) => entry.path === path("gone"))?.evidence.join(" "),
        ).toMatch(/"Only in WAL" is still open/);
        expect(report.entries.some((entry) => entry.path === output)).toBe(true);
      });
    } finally {
      db.exec("drop table if exists projection_projects");
      db.close();
    }
  }, 20_000);

  it("removes a snapshot that a killed run left behind", async () => {
    // No process has this pid: Linux caps pids at 2^22, macOS far lower.
    const deadPid = 2 ** 22 + 1;
    const stale = join(snapshots, `${deadPid}-aBc123`);
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, "0.sqlite"), "");
    const keep = ["keep-me", `${deadPid}-fIl123`, `${process.pid}-lIv123`] as const;
    writeFileSync(join(snapshots, keep[0]), "keep");
    writeFileSync(join(snapshots, keep[1]), "keep");
    mkdirSync(join(snapshots, keep[2]));
    try {
      await holdOpen(async () => {
        expect((await threadsOf(database))?.get(path("gone"))?.title).toBe("Only in WAL");
      });
      expect(readdirSync(snapshots).sort()).toEqual([...keep].sort());
    } finally {
      for (const name of keep) rmSync(join(snapshots, name), { recursive: true, force: true });
    }
  });

  it("reads an idle database without a usable cache", async () => {
    expect(existsSync(`${database}-wal`)).toBe(false);
    vi.stubEnv("XDG_CACHE_HOME", database);
    try {
      expect(await threadsOf(database)).toBeInstanceOf(Map);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.runIf(crossDevice !== undefined)(
    "leaves the thread state unknown when no hard link can reach the database",
    async () => {
      vi.stubEnv("XDG_CACHE_HOME", crossDevice!);
      try {
        await holdOpen(async () => {
          expect(await threadsOf(database)).toBeUndefined();
        });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("treats a database with a stray sidecar as unknown, even for an orphan", async () => {
    const journal = `${database}-journal`;
    writeFileSync(journal, "");
    try {
      const result = await checkPath(path("gone"), ctx());
      expect(result.verdict).toBe("ask");
      expect(result.evidence.join(" ")).toMatch(/thread state couldn't be verified/i);
    } finally {
      rmSync(journal);
    }
  });

  it("keys threads by their folder's physical path, and an open thread's symlink by its target", async () => {
    const file = join(base, "linked.sqlite");
    const linked = join(base, "linked-project");
    symlinkSync(join(root, "project"), linked);
    const alias = join(base, "alias-to-clean");
    symlinkSync(path("clean"), alias);
    const db = new DatabaseSync(file);
    db.exec(`create table orchestration_v2_projection_threads (thread_id text primary key, title text not null, archived_at text, deleted_at text, payload_json text not null);
      insert into orchestration_v2_projection_threads values ('a', 'Through a link', null, null, json_object('worktreePath', '${join(linked, "dirty")}'));
      insert into orchestration_v2_projection_threads values ('b', 'Gone', null, '2026-11-01T00:00:00Z', json_object('worktreePath', '${join(linked, "never-existed")}'));
      insert into orchestration_v2_projection_threads values ('c', 'Aliased', null, null, json_object('worktreePath', '${alias}'));`);
    db.close();
    const threads = (await threadsOf(file))!;
    expect(threads.get(path("dirty"))?.title).toBe("Through a link");
    expect(threads.get(path("never-existed"))?.title).toBe("Gone");
    expect(threads.get(path("clean"))?.title).toBe("Aliased");
  });

  it("keeps an open thread when another host archived the same checkout", async () => {
    const file = join(base, "archived.sqlite");
    const db = new DatabaseSync(file);
    db.exec(
      "create table orchestration_v2_projection_threads (thread_id text primary key, title text, archived_at text, deleted_at text, payload_json text)",
    );
    db.prepare(
      "insert into orchestration_v2_projection_threads values (?, ?, ?, null, json_object('worktreePath', ?))",
    ).run("archived", "Archived", "2026-11-01T00:00:00Z", path("open-thread"));
    db.close();
    const open = hostSites(home)[0]!;
    const archived = { ...open, database: file };
    for (const sites of [
      [open, archived],
      [archived, open],
    ]) {
      const threads = await readHostThreads(sites, Infinity);
      expect(threads?.get(path("open-thread"))?.title).toBe("Open work");
    }
  });

  it("gives up on a host's threads at their own deadline", async () => {
    expect(await readHostThreads(hostSites(home), performance.now())).toBeUndefined();
    expect(
      (await readHostThreads(hostSites(home), Infinity))?.get(path("open-thread"))?.title,
    ).toBe("Open work");
  });

  it("keeps a clean checkout at ask until its open T3 thread is imported", async () => {
    const db = new DatabaseSync(database);
    const verdicts = async () => [
      (await checkPath(path("clean"), ctx())).verdict,
      (await found()).get(path("clean"))?.verdict,
    ];
    try {
      db.exec(
        `create table projection_threads (thread_id text primary key, title text not null, worktree_path text, deleted_at text, archived_at text)`,
      );
      db.prepare("insert into projection_threads values (?, ?, ?, null, null)").run(
        "pending",
        "Pending import",
        path("clean"),
      );
      expect(await verdicts()).toEqual(["ask", "ask"]);

      db.prepare(
        "insert into orchestration_v2_projection_threads values (?, ?, ?, null, json_object('worktreePath', ?))",
      ).run("pending", "Imported and archived", "2026-11-01T00:00:00Z", path("clean"));
      expect(await verdicts()).toEqual(["safe", "safe"]);
    } finally {
      db.exec(`drop table if exists projection_threads;
        delete from orchestration_v2_projection_threads where thread_id = 'pending'`);
      db.close();
    }
  }, 20_000);

  it("leaves thread state unknown when the v2 table is missing", async () => {
    const legacy = join(base, "legacy.sqlite");
    const db = new DatabaseSync(legacy);
    db.exec(
      `create table projection_threads (thread_id text primary key, title text not null, worktree_path text, deleted_at text, archived_at text)`,
    );
    db.close();
    expect(await threadsOf(legacy)).toBeUndefined();
  });

  it("reads a WAL a library caller holds open, and writes nothing to it", async () => {
    const db = new DatabaseSync(database);
    try {
      db.exec("pragma wal_autocheckpoint = 0");
      db.prepare(
        "insert into orchestration_v2_projection_threads values (?, ?, null, null, json_object('worktreePath', ?))",
      ).run("same-process", "Committed in WAL", path("clean"));
      const sidecars = [database, `${database}-wal`, `${database}-shm`];
      const contents = () => sidecars.map((file) => readFileSync(file));
      const before = contents();
      expect((await threadsOf(database))?.get(path("clean"))?.title).toBe("Committed in WAL");
      expect(contents()).toEqual(before);
    } finally {
      db.exec("delete from orchestration_v2_projection_threads where thread_id = 'same-process'");
      db.close();
    }
  });

  it("leaves an empty database with WAL sidecars unread and untouched", async () => {
    const empty = join(base, "empty.sqlite");
    for (const suffix of ["", "-wal", "-shm"]) writeFileSync(empty + suffix, "");
    expect(await threadsOf(empty)).toBeUndefined();
    expect(existsSync(`${empty}-wal`)).toBe(true);
  });

  it("reads a truncated WAL and keeps its permissions while T3 holds it open", async () => {
    const file = join(base, "truncated.sqlite");
    const wal = `${file}-wal`;
    const db = new DatabaseSync(file);
    try {
      db.exec(`pragma journal_mode = wal;
        create table orchestration_v2_projection_threads (thread_id text primary key, title text not null, archived_at text, deleted_at text, payload_json text not null);
        pragma wal_checkpoint(truncate);`);
      chmodSync(file, 0o644);
      chmodSync(wal, 0o600);
      expect(statSync(wal).size).toBe(0);
      const threads = await threadsOf(file);
      expect(statSync(wal).mode & 0o777).toBe(0o600);
      expect(threads).toEqual(new Map());
    } finally {
      db.close();
    }
  });

  it("retries a WAL truncated after the first backfilled commit despite other snapshot links", async () => {
    const file = join(base, "checkpoint.sqlite");
    const wal = `${file}-wal`;
    const db = new DatabaseSync(file);
    try {
      db.exec(`pragma journal_mode = wal;
        create table orchestration_v2_projection_threads (thread_id text, title text, archived_at text, deleted_at text, payload_json text);
        pragma wal_checkpoint(truncate);
        insert into orchestration_v2_projection_threads values ('first', 'First', null, null, json_object('worktreePath', '/first'));
        insert into orchestration_v2_projection_threads values ('second', 'Second', null, null, json_object('worktreePath', '/second'));
        pragma wal_checkpoint(full);`);
      const mtime = statSync(file).mtimeMs;
      const checkpoint = `const { DatabaseSync } = require('node:sqlite');
        const writer = new DatabaseSync(${JSON.stringify(file)});
        writer.exec('select count(*) from orchestration_v2_projection_threads');
        const result = writer.prepare('pragma wal_checkpoint(truncate)').get();
        if (result.busy !== 0 || result.log !== 0) throw new Error('WAL was not truncated');
        writer.close();`;
      const duringCopy = `const fs = require('node:fs');
        const readOriginal = fs.readSync;
        const competingLink = ${JSON.stringify(`${file}.other-snapshot`)};
        let truncated = false;
        fs.readSync = (...args) => {
          const count = readOriginal(...args);
          if (args[4] === 0 && args[3] === 32) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
            fs.linkSync(${JSON.stringify(file)}, competingLink);
            fs.unlinkSync(competingLink);
          }
          if (!truncated && args[4] === 32 && count === args[3]) {
            truncated = true;
            (() => { ${checkpoint} })();
          }
          return count;
        };`;
      const module = new URL("../src/sources/agent-roots.ts", import.meta.url).href;
      const result = join(base, "checkpoint-result.json");
      const reader = `import childProcess from 'node:child_process';
        import { writeFileSync } from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        const spawn = childProcess.spawn;
        childProcess.spawn = (command, args, options) => {
          args[1] = ${JSON.stringify(duringCopy)} + args[1];
          options.stdio[2] = 'inherit';
          return spawn(command, args, options);
        };
        syncBuiltinESMExports();
        const { hostSites, readHostThreads } = await import(${JSON.stringify(module)});
        const threads = await readHostThreads([{ ...hostSites(${JSON.stringify(home)})[0], database: ${JSON.stringify(file)} }], Infinity);
        writeFileSync(${JSON.stringify(result)}, JSON.stringify(threads ? [...threads.keys()] : null));`;
      await exec(process.execPath, ["--input-type=module", "-e", reader], {
        env: { ...process.env, XDG_CACHE_HOME: cacheHome },
      });
      expect(statSync(wal).size).toBe(0);
      expect(statSync(file).mtimeMs).toBe(mtime);
      expect(JSON.parse(readFileSync(result, "utf8"))).toEqual(["/first", "/second"]);
    } finally {
      db.close();
    }
  }, 45_000);

  it("re-runs the checks on one path", async () => {
    const c = { platform: ctx().platform, home, env };
    expect((await checkPath(path("clean"), c)).verdict).toBe("safe");
    expect((await checkPath(path("busy"), c)).verdict).toBe("live");
    expect((await checkPath(path("dirty"), c)).verdict).toBe("unsaved");
    expect((await checkPath(path("gone"), c)).verdict).toBe("orphan");
    // A process works inside one of its worktrees.
    expect((await checkPath(join(root, "project"), c)).verdict).toBe("live");
    expect(await checkPath(join(root, "missing"), c)).toEqual({
      verdict: "unchecked",
      evidence: ["The path doesn't exist."],
    });
  });
});

describe("earlier runs", () => {
  const sized = path("sized");
  let cacheHome: string;
  let xdgCache: string;
  let cache: Cache;
  const entry = async (target = sized) => {
    const run = await runSources([worktrees], {
      budgetMs: Infinity,
      platform: ctx().platform,
      home,
      env,
      cache: (cache = await openCache(cacheHome)),
    });
    await cache.save();
    return run.entries.find((e) => e.path === target)!;
  };

  beforeEach(() => {
    xdgCache = mkdtempSync(join(base, "cache-"));
    cacheHome = join(xdgCache, "whatfrees");
  });

  beforeAll(async () => {
    await worktree("sized");
    writeFileSync(join(sized, "big.bin"), Buffer.alloc(256 * 1024, 1));
    await git(sized, "add", "big.bin");
    await git(sized, "commit", "-q", "-m", "big");
    await git(sized, "push", "-q", "origin", "HEAD");
    age(sized, 3, gitdir("sized"));
  });

  it("reuses git status while the folder, index and HEAD hold, and check still catches an in-place edit", async () => {
    const cold = await entry();
    expect(cold).toMatchObject({ verdict: "safe" });
    expect(cold.checkedAt).toBeUndefined();
    const checkSafe = async () => {
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      try {
        return await main(["check", "--require=safe", sized]);
      } finally {
        stdout.mockRestore();
      }
    };
    expect(await checkSafe()).toBe(0);
    const tracked = join(sized, "big.bin");
    const original = readFileSync(tracked);
    try {
      // Rewriting a tracked file in place moves none of the checkout's stamps.
      writeFileSync(tracked, Buffer.alloc(original.length + 1, 2));
      const warm = await entry();
      expect(warm.verdict).toBe("safe");
      expect(warm.evidence.join(" ")).toMatch(
        /git status was clean less than a minute ago; its folder, index and HEAD haven't changed since.*clean when git status last ran; whatfrees check runs it again/,
      );
      // `safe` stays `safe`, dated by the git status it rests on.
      expect(Date.now() - Date.parse(warm.checkedAt!)).toBeLessThan(60_000);
      expect(await checkSafe()).toBe(1);
      expect((await check(sized)).verdict).toBe("unsaved");
      vi.stubEnv("XDG_CACHE_HOME", xdgCache);
      try {
        const report = await scan({
          budget: 2,
          roots: [root],
          sources: [
            {
              ...worktrees,
              entries: async (context) =>
                (await worktrees.entries({ ...context, home, env })).filter(
                  (item) => item.path === sized,
                ),
            },
          ],
        });
        expect(report.entries).toMatchObject([{ verdict: "safe", checkedAt: warm.checkedAt }]);
        expect(report.totals.safe).toBe(0);

        const scanMock = vi.spyOn(scanModule, "scan").mockResolvedValueOnce(report);
        const chunks: string[] = [];
        const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
          chunks.push(String(chunk));
          return true;
        });
        try {
          expect(await main(["--format", "agent"])).toBe(0);
        } finally {
          stdout.mockRestore();
          scanMock.mockRestore();
        }
        const text = chunks.join("");
        expect(text).toContain("Free now: 0 B (safe).");
        expect(text).not.toMatch(/^Free now: .* in \d+ entr/m);
        expect(text).not.toContain("now, run:");
        expect(text).toMatch(/^Recheck first: 1 entry\n.*git status was clean/m);
        expect(text).toContain(`run: whatfrees check ${quote(sized)}`);
        expect(text).not.toContain("worktree remove");
      } finally {
        vi.unstubAllEnvs();
      }
    } finally {
      writeFileSync(tracked, original);
    }
    expect(await checkSafe()).toBe(0);
  });

  it("replays records only of places under the roots of the current run", async () => {
    const rootA = mkdtempSync(join(base, "root-a-"));
    const rootB = mkdtempSync(join(base, "root-b-"));
    writeFileSync(join(rootA, "leftover"), "a");
    writeFileSync(join(rootB, "leftover"), "b");
    cache = await openCache(cacheHome);
    const options = (roots: string[]) => ({
      budgetMs: 2000,
      platform: ctx().platform,
      home,
      env,
      roots,
      cache,
    });
    await runSources([worktrees], options([rootA]));
    await runSources([worktrees], options([rootB]));
    const paths = (run: { entries: readonly { path?: string }[] }) =>
      run.entries.map((e) => e.path);
    // A listing cut short, and a source that never answers: both fall back on records.
    const cut = {
      ...worktrees,
      entries: (c: SourceContext) => worktrees.entries({ ...c, deadline: 0 }),
    };
    const silent = { ...worktrees, entries: () => new Promise<never>(() => {}) };
    for (const source of [cut, silent]) {
      const run = await runSources([source], { ...options([rootB]), budgetMs: 200 });
      expect(paths(run)).not.toContain(join(rootA, "leftover"));
      // Records under the agents' own roots still stand in.
      expect(paths(run)).toContain(sized);
      const replay = await runSources([source], { ...options([rootA]), budgetMs: 200 });
      expect(paths(replay)).toContain(join(rootA, "leftover"));
      expect(paths(replay)).not.toContain(join(rootB, "leftover"));
    }
    rmSync(join(rootA, "leftover"));
    await runSources([worktrees], options([rootA]));
    const replay = await runSources([silent], { ...options([rootA]), budgetMs: 200 });
    expect(paths(replay)).not.toContain(join(rootA, "leftover"));
  });

  it("keeps no earlier thread read: a run whose read misses leaves T3 Code checkouts at ask", async () => {
    cache = await openCache(cacheHome);
    const verdictOf = (list: readonly Found[], name: string) =>
      list.find((e) => e.path === path(name))!;
    const read = await worktrees.entries(ctx({ facts: cache }));
    expect(verdictOf(read, "clean").verdict).toBe("safe");
    const journal = `${database}-journal`;
    writeFileSync(journal, "");
    try {
      const missed = await worktrees.entries(ctx({ facts: cache }));
      for (const name of ["clean", "open-thread"]) {
        expect(verdictOf(missed, name).verdict).toBe("ask");
        expect(verdictOf(missed, name).evidence?.join(" ")).toMatch(/couldn't be verified/);
      }
    } finally {
      rmSync(journal);
    }
  });

  it("calls a discovery too short to read incomplete, so records stand in for what it didn't read", async () => {
    // A listing that ends in time still hasn't looked inside the checkouts for Claude Code's worktrees.
    const extra = mkdtempSync(join(base, "short-"));
    writeFileSync(join(extra, "leftover"), "");
    const found = await discover(
      { home, env, roots: [extra] },
      performance.now() + 100,
      undefined,
      Infinity,
    );
    expect(found.places.length).toBeGreaterThan(0);
    expect(found.complete).toBe(false);
  });

  it("reads Claude Code's projects again once ~/.claude.json changes", () => {
    const config = mkdtempSync(join(base, "claude-config-"));
    const input = { home, env: { CLAUDE_CONFIG_DIR: config } };
    expect(claudeProjects(input)).toEqual([]);
    writeFileSync(join(config, ".claude.json"), JSON.stringify({ projects: { "/a": {} } }));
    expect(claudeProjects(input)).toEqual(["/a"]);
    writeFileSync(
      join(config, ".claude.json"),
      JSON.stringify({ projects: { "/a": {}, "/b": {} } }),
    );
    expect(claudeProjects(input)).toEqual(["/a", "/b"]);
  });

  it.skipIf(process.getuid?.() === 0)(
    "keeps scanning explicit roots when Claude's config directory is inaccessible",
    async () => {
      const config = mkdtempSync(join(base, "claude-inaccessible-"));
      const extra = mkdtempSync(join(base, "explicit-root-"));
      const leftover = join(extra, "leftover");
      writeFileSync(leftover, "");
      chmodSync(config, 0o600);
      try {
        const entries = await worktrees.entries(
          ctx({ roots: [extra], env: { ...env, CLAUDE_CONFIG_DIR: config } }),
        );
        expect(entries.some(({ path }) => path === leftover)).toBe(true);
      } finally {
        chmodSync(config, 0o700);
      }
    },
  );

  it.skipIf(process.getuid?.() === 0)(
    "retries Claude's config after read permission is restored",
    () => {
      const config = mkdtempSync(join(base, "claude-unreadable-"));
      const file = join(config, ".claude.json");
      const input = { home, env: { CLAUDE_CONFIG_DIR: config } };
      writeFileSync(file, JSON.stringify({ projects: { "/a": {} } }), { mode: 0 });
      expect(claudeProjects(input)).toEqual([]);
      chmodSync(file, 0o600);
      expect(claudeProjects(input)).toEqual(["/a"]);
    },
  );

  it("replays a Claude Code worktree a run found through its roots, and drops it once it's gone", async () => {
    // A repository with a Claude Code worktree, reached through a checkout under root A only.
    const claudeRepo = join(base, "claude-repo");
    await git(base, "clone", "-q", origin, claudeRepo);
    const agent = join(claudeRepo, ".claude", "worktrees", "agent-1");
    await git(claudeRepo, "worktree", "add", "-q", "--detach", agent, "origin/main");
    const rootA = mkdtempSync(join(base, "claude-a-"));
    const rootB = mkdtempSync(join(base, "claude-b-"));
    await git(claudeRepo, "worktree", "add", "-q", "--detach", join(rootA, "co"), "origin/main");
    writeFileSync(join(rootB, "leftover"), "b");
    cache = await openCache(cacheHome);
    const options = (roots: string[], budgetMs = 5000) => ({
      budgetMs,
      platform: ctx().platform,
      home,
      env,
      roots,
      cache,
    });
    const cut = {
      ...worktrees,
      entries: (c: SourceContext) => worktrees.entries({ ...c, deadline: 0 }),
    };
    const paths = (run: { entries: readonly { path?: string }[] }) =>
      run.entries.map((e) => e.path);
    expect(paths(await runSources([worktrees], options([rootA])))).toContain(agent);
    // A whole run of root B never meets the repository, so it leaves the record alone.
    expect(paths(await runSources([worktrees], options([rootB])))).not.toContain(agent);
    const replay = await runSources([cut], options([rootA], 200));
    expect(replay.entries.find((e) => e.path === agent)).toMatchObject({
      checkedAt: expect.any(String),
    });
    expect(paths(await runSources([cut], options([rootB], 200)))).not.toContain(agent);
    // A whole run of root A that finds the worktree gone drops its record.
    await git(claudeRepo, "worktree", "remove", "--force", agent);
    await runSources([worktrees], options([rootA]));
    expect(paths(await runSources([cut], options([rootA], 200)))).not.toContain(agent);
    await git(claudeRepo, "worktree", "remove", "--force", join(rootA, "co"));
  });

  it.each(["removed checkout", "unrelated exact scan"])(
    "keeps a shared Claude Code worktree replayable after %s",
    async (scenario) => {
      const claudeRepo = mkdtempSync(join(base, "claude-shared-"));
      await git(base, "clone", "-q", origin, claudeRepo);
      const agent = join(claudeRepo, ".claude", "worktrees", "agent-1");
      await git(claudeRepo, "worktree", "add", "-q", "--detach", agent, "origin/main");
      const rootA = mkdtempSync(join(base, "shared-a-"));
      const rootB = mkdtempSync(join(base, "shared-b-"));
      const checkout = join(rootA, "co");
      await git(claudeRepo, "worktree", "add", "-q", "--detach", checkout, "origin/main");
      await git(claudeRepo, "worktree", "add", "-q", "--detach", join(rootB, "co"), "origin/main");
      cache = await openCache(cacheHome);
      const run = (roots: string[], budgetMs = Infinity, refresh = false) =>
        runSources([worktrees], {
          platform: ctx().platform,
          home,
          env,
          roots,
          cache,
          budgetMs,
          refresh,
        });
      const agentEntry = (result: Awaited<ReturnType<typeof run>>) =>
        result.entries.find((entry) => entry.path === agent);

      expect(agentEntry(await run([rootA, rootB]))).toBeDefined();
      if (scenario === "removed checkout") {
        await git(claudeRepo, "worktree", "remove", "--force", checkout);
        expect(agentEntry(await run([rootA]))).toBeUndefined();
        expect(agentEntry(await run([rootA], 0))).toBeUndefined();
      } else {
        const rootC = mkdtempSync(join(base, "shared-c-"));
        expect(agentEntry(await run([rootC], Infinity, true))).toBeUndefined();
      }
      cache = await openCache(cacheHome);
      expect(agentEntry(await run([rootB], 0))).toMatchObject({ checkedAt: expect.any(String) });
      await git(claudeRepo, "worktree", "remove", "--force", agent);
      expect(agentEntry(await run([rootB], Infinity, true))).toBeUndefined();
      expect(agentEntry(await run([rootB], 0))).toBeUndefined();
    },
  );

  it.each(["overlapping roots", "unreadable root", "unreadable group"])(
    "preserves Claude Code replay coverage with %s",
    async (scenario) => {
      if (scenario !== "overlapping roots" && process.getuid?.() === 0) return;
      const claudeRepo = mkdtempSync(join(base, "claude-coverage-"));
      await git(base, "clone", "-q", origin, claudeRepo);
      const agent = join(claudeRepo, ".claude", "worktrees", "agent-1");
      await git(claudeRepo, "worktree", "add", "-q", "--detach", agent, "origin/main");
      const outer = mkdtempSync(join(base, "coverage-root-"));
      const inner = join(outer, "inner");
      mkdirSync(inner);
      const root = scenario === "unreadable group" ? outer : inner;
      const checkout = join(inner, "co");
      await git(claudeRepo, "worktree", "add", "-q", "--detach", checkout, "origin/main");
      cache = await openCache(cacheHome);
      const run = async (roots: string[], budgetMs = Infinity, refresh = false) => {
        const result = await runSources([worktrees], {
          platform: ctx().platform,
          home,
          env,
          roots,
          cache,
          budgetMs,
          refresh,
        });
        return result.entries.find((entry) => entry.path === agent);
      };

      expect(await run([root])).toBeDefined();
      if (scenario === "overlapping roots") {
        expect(await run([outer, inner])).toBeDefined();
      } else {
        chmodSync(inner, 0o000);
        try {
          expect(await run([root], Infinity, true)).toBeUndefined();
        } finally {
          chmodSync(inner, 0o700);
        }
      }
      cache = await openCache(cacheHome);
      expect(await run([root], 0)).toMatchObject({ checkedAt: expect.any(String) });

      await git(claudeRepo, "worktree", "remove", "--force", checkout);
      expect(await run([root])).toBeUndefined();
      expect(await run([root], 0)).toBeUndefined();
    },
  );

  it.skipIf(process.platform === "win32")(
    "lists a repository's Claude Code worktrees as soon as a reader meets it, before discovery ends",
    async () => {
      const claudeRepo = join(base, "claude-early");
      await git(base, "clone", "-q", origin, claudeRepo);
      const agent = join(claudeRepo, ".claude", "worktrees", "agent-1");
      await git(claudeRepo, "worktree", "add", "-q", "--detach", agent, "origin/main");
      const rootA = mkdtempSync(join(base, "early-a-"));
      await git(claudeRepo, "worktree", "add", "-q", "--detach", join(rootA, "co"), "origin/main");
      // Checkouts whose gitdir holds a FIFO: a reader that reads one waits until someone writes.
      // There are enough for every reader, so discovery never ends.
      const rootB = mkdtempSync(join(base, "early-b-"));
      const stuck = join(base, "early-gitdir");
      mkdirSync(stuck);
      await exec("mkfifo", [join(stuck, "commondir")]);
      for (let i = 0; i < 64; i++) {
        mkdirSync(join(rootB, `stuck-${i}`));
        writeFileSync(join(rootB, `stuck-${i}`, ".git"), `gitdir: ${stuck}\n`);
      }
      const emptyHome = mkdtempSync(join(base, "early-home-"));
      try {
        const found = await discover(
          { home: emptyHome, env: { CLAUDE_CONFIG_DIR: emptyHome }, roots: [rootA, rootB] },
          performance.now() + 2000,
        );
        expect(found.complete).toBe(false);
        expect(found.places.map((p) => p.path)).toContain(agent);
        expect(found.claude).toEqual({ [join(claudeRepo, ".claude", "worktrees")]: [rootA] });
      } finally {
        // Each blocked read ends at the writer's close; the terminated readers then stop.
        for (let i = 0; i < 200; i++) {
          let fd: number;
          try {
            fd = openSync(join(stuck, "commondir"), constants.O_WRONLY | constants.O_NONBLOCK);
          } catch {
            // ENXIO: no reader left waiting.
            break;
          }
          closeSync(fd);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
    },
  );

  it("lists known places from the last listing and still finds checkouts a folder gains", async () => {
    const extra = mkdtempSync(join(base, "listed-"));
    const group = join(extra, "group");
    mkdirSync(group);
    // A name an object inherits, and a file a checkout replaces.
    mkdirSync(join(extra, "constructor"));
    writeFileSync(join(extra, "swapped"), "");
    const options = () => ({ facts: cache, roots: [extra] });
    cache = await openCache(cacheHome);
    const first = await worktrees.entries(ctx(options()));
    expect(first.find((e) => e.path === group)?.what).toBe("folder under --root");
    const listing = cache.lastFact("worktrees:listing") as Record<string, Record<string, string>>;
    expect(listing[join(root, "project")]?.clean).toBe("worktree");
    expect(listing[extra]?.group).toBe("folder");
    // The folder that held nothing becomes a group of checkouts.
    await git(repo, "worktree", "add", "-q", "--detach", join(group, "inside"), "origin/main");
    rmSync(join(extra, "swapped"));
    await git(repo, "worktree", "add", "-q", "--detach", join(extra, "swapped"), "origin/main");
    const second = await worktrees.entries(ctx(options()));
    expect(second.map((e) => e.path)).toContain(join(group, "inside"));
    expect(second.map((e) => e.path)).toContain(path("clean"));
    expect(second.map((e) => e.path)).toContain(join(extra, "constructor"));
    expect(second.find((e) => e.path === join(extra, "swapped"))?.what).toMatch(/worktree/);
    await git(repo, "worktree", "remove", "--force", join(group, "inside"));
    await git(repo, "worktree", "remove", "--force", join(extra, "swapped"));
  });

  it("records a place it couldn't decide, dated, and shows it when the next run can't read it", async () => {
    cache = await openCache(cacheHome);
    const id = `worktrees:${sized}`;
    const run = (budgetMs: number) =>
      runSources([worktrees], { budgetMs, platform: ctx().platform, home, env, cache });
    const bin = join(base, "hung-bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "git"), "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
    const hung = await runSources([worktrees], {
      budgetMs: 1000,
      platform: ctx().platform,
      home,
      env: { ...env, PATH: `${bin}:${env.PATH}` },
      cache,
    });
    expect(hung.entries.find((e) => e.id === id)?.verdict).toBe("unchecked");
    const kept = cache.record(id);
    expect(kept?.entry.verdict).toBe("unchecked");
    // A run with no time to read it shows the record, dated.
    const late = await run(0);
    const shown = late.entries.find((e) => e.id === id);
    expect(shown?.verdict).toBe("unchecked");
    expect(shown?.checkedAt).toBe(kept!.checkedAt.toISOString());
  });

  it("asks git status again once the checkout's folder moves", async () => {
    expect((await entry()).verdict).toBe("safe");
    writeFileSync(join(sized, "notes.md"), "new\n");
    // A day off the others, so the folder's stamp moves.
    age(sized, 4, gitdir("sized"));
    try {
      expect((await entry()).verdict).toBe("unsaved");
    } finally {
      rmSync(join(sized, "notes.md"));
      age(sized, 3, gitdir("sized"));
    }
  });

  it("reuses a size while its stamp holds and measures again when it moves", async () => {
    const first = await entry();
    expect(first.verdict).toBe("safe");
    expect(first.bytes.precision).toBe(WHOLE_TREE);
    const second = await entry();
    expect(second.cached).toBe(true);
    expect(second.bytes).toEqual({
      ...first.bytes,
      precision: WHOLE_TREE,
      measuredAt: expect.any(String),
    });

    // A new file changes the folder's mtime; set it back to days ago so it stays out of `live`.
    writeFileSync(join(sized, "more.bin"), Buffer.alloc(512 * 1024, 1));
    age(sized, 2, gitdir("sized"));
    const third = await entry();
    expect(third.bytes.precision).toBe(WHOLE_TREE);
    expect(third.bytes.frees - first.bytes.frees).toBeGreaterThanOrEqual(512 * 1024);
    expect(third.verdict).toBe("unsaved");
    rmSync(join(sized, "more.bin"));
    age(sized, 3, gitdir("sized"));
  });

  it("asks the remotes again when a nested ref moves without a fetch", async () => {
    const remote = (await git(repo, "rev-parse", "refs/remotes/origin/sized")).trim();
    await git(repo, "update-ref", "-d", "refs/remotes/origin/sized");
    const nested = "refs/remotes/origin/feature/topic";
    await git(repo, "update-ref", nested, remote);
    try {
      expect((await entry()).verdict).toBe("safe");
      await git(repo, "update-ref", nested, `${remote}^`);
      const pruned = await entry();
      expect(pruned.verdict).toBe("unsaved");
      expect(pruned.evidence.join(" ")).toMatch(/is on no remote branch/);
      await git(repo, "update-ref", nested, remote);
      const fetched = await entry();
      expect(fetched.verdict).toBe("safe");
    } finally {
      await git(repo, "update-ref", "-d", nested);
      await git(repo, "update-ref", "refs/remotes/origin/sized", remote);
    }
  });

  it.each([false, true])(
    "rechecks changed shallow boundaries with the same tip (symlink: %s)",
    async (symlink) => {
      const clone = join(base, "shallow-fetch-repo");
      const checkout = path("shallow-fetch");
      await git(base, "clone", "-q", "--single-branch", "--branch", "sized", origin, clone);
      const refs = () => git(clone, "for-each-ref", "--format=%(objectname)", "refs/remotes/");
      const tips = await refs();
      await git(clone, "worktree", "add", "-q", "--detach", checkout, "HEAD^");
      age(checkout, 3, join(clone, ".git", "worktrees", "shallow-fetch"));
      try {
        const boundary = join(clone, ".git", "shallow");
        const target = join(clone, "shallow-target");
        if (symlink) {
          writeFileSync(target, await git(clone, "rev-parse", "HEAD^"));
          symlinkSync(target, boundary);
        }
        expect((await entry(checkout)).verdict).toBe("safe");
        if (symlink) writeFileSync(target, await git(clone, "rev-parse", "HEAD"));
        else await git(clone, "fetch", "-q", "--depth=1", "origin");
        expect(await refs()).toBe(tips);
        expect((await entry(checkout)).verdict).toBe("unsaved");
        expect((await checkPath(checkout, ctx())).verdict).toBe("unsaved");
      } finally {
        await git(clone, "worktree", "remove", checkout);
        rmSync(clone, { recursive: true });
      }
    },
  );

  it("reuses an earlier rev-list answer while the remote tips hold", async () => {
    const checkout = path("pushed-behind");
    // A pushed commit that no remote branch points at.
    const commit = async (...parents: string[]) =>
      (
        await git(
          repo,
          "commit-tree",
          ...parents.flatMap((p) => ["-p", p]),
          "-m",
          "x",
          "HEAD^{tree}",
        )
      ).trim();
    const behind = await commit("HEAD");
    await git(repo, "update-ref", "refs/remotes/origin/ahead", await commit(behind));
    await git(repo, "worktree", "add", "-q", "--detach", checkout, behind);
    age(checkout, 3, join(repo, ".git", "worktrees", "pushed-behind"));
    const real = join((await git(base, "--exec-path")).trim(), "git");
    const bin = mkdtempSync(join(base, "no-rev-list-"));
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nfor a; do [ "$a" = rev-list ] && exit 1; done\nexec ${real} "$@"\n`,
      { mode: 0o755 },
    );
    const withoutRevList = async () => {
      const run = await runSources([worktrees], {
        budgetMs: Infinity,
        platform: ctx().platform,
        home,
        env: { ...env, PATH: `${bin}:${env.PATH}` },
        cache: (cache = await openCache(cacheHome)),
      });
      await cache.save();
      return run.entries.find((e) => e.path === checkout)!;
    };
    try {
      expect((await withoutRevList()).verdict).toBe("unchecked");
      expect((await entry(checkout)).verdict).toBe("safe");
      expect((await withoutRevList()).verdict).toBe("safe");
      // A new remote tip, even one that can't reach the HEAD, means asking again.
      const stray = (await git(repo, "commit-tree", "-m", "stray", "HEAD^{tree}")).trim();
      await git(repo, "update-ref", "refs/remotes/origin/elsewhere", stray);
      try {
        expect((await withoutRevList()).verdict).toBe("unchecked");
      } finally {
        await git(repo, "update-ref", "-d", "refs/remotes/origin/elsewhere");
      }
    } finally {
      await git(repo, "update-ref", "-d", "refs/remotes/origin/ahead");
      await git(repo, "worktree", "remove", "--force", checkout);
      rmSync(bin, { recursive: true });
    }
  });

  it("reads the remote tips from the ref files, and asks git only for a layout it doesn't know", async () => {
    const real = join((await git(base, "--exec-path")).trim(), "git");
    const bin = mkdtempSync(join(base, "count-for-each-ref-"));
    const calls = join(bin, "calls");
    writeFileSync(calls, "");
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nfor a; do [ "$a" = for-each-ref ] && echo "$2" >> "${calls}"; done\nexec ${real} "$@"\n`,
      { mode: 0o755 },
    );
    const callEnv = { ...env, PATH: `${bin}:${env.PATH}` };
    const asked = () => readFileSync(calls, "utf8").split("\n").filter(Boolean);
    const scanned = async () => {
      const run = await runSources([worktrees], {
        budgetMs: Infinity,
        platform: ctx().platform,
        home,
        env: callEnv,
        cache: (cache = await openCache(cacheHome)),
      });
      await cache.save();
      return run.entries.find((e) => e.path === sized)!;
    };
    expect((await scanned()).verdict).toBe("safe");
    expect(asked()).toEqual([]);
    // `check` rests a deletion on git's own list.
    await checkPath(sized, ctx({ env: callEnv }));
    expect(asked()).toEqual([repo]);
    const odd = join(repo, ".git", "refs", "remotes", "origin", "odd");
    writeFileSync(odd, "not a ref\n");
    try {
      expect((await scanned()).verdict).toBe("safe");
      expect(asked()).toEqual([repo, repo]);
    } finally {
      rmSync(odd);
      rmSync(bin, { recursive: true });
    }
  });

  it("never reuses liveness: a process or a recent change makes a cached place live", async () => {
    await entry();
    expect((await entry()).verdict).toBe("safe");
    const sleeper = spawn("sleep", ["30"], { cwd: sized, stdio: "ignore" });
    try {
      await new Promise((resolve) => sleeper.once("spawn", resolve));
      const busy = await entry();
      expect(busy.cached).toBe(true);
      expect(busy.verdict).toBe("live");
      expect(busy.evidence).toContain("A running process works inside it.");
    } finally {
      sleeper.kill();
      await new Promise((resolve) => sleeper.once("exit", resolve));
    }
    expect((await entry()).verdict).toBe("safe");
    const recent = Date.now() / 1000;
    utimesSync(join(gitdir("sized"), "logs", "HEAD"), recent, recent);
    const changed = await entry();
    expect(changed.verdict).toBe("live");
    expect(changed.evidence).toEqual(
      expect.arrayContaining([expect.stringMatching(/^It changed /)]),
    );
    age(sized, 3, gitdir("sized"));
  });

  it("reports T3 Code's database as something to ask about, with its size", async () => {
    const run = await runSources([worktrees], {
      budgetMs: Infinity,
      platform: ctx().platform,
      home,
      env,
    });
    expect(run.entries.find((e) => e.id === "worktrees:t3-code-database")).toMatchObject({
      path: database,
      verdict: "ask",
      command: `whatfrees check ${database}`,
      bytes: { precision: WHOLE_TREE },
    });
  });

  it("only offers inspection of the legacy database and its sidecars", async () => {
    const old = join(database, "..", "state.sqlite");
    const lastWrite = now - 40 * DAY;
    const entries = async () =>
      (await worktrees.entries(ctx({ home, env }))).filter((item) =>
        item.key?.startsWith("t3-code-database-superseded"),
      );
    try {
      expect(await entries()).toEqual([]);
      for (const file of [old, `${old}-wal`]) {
        writeFileSync(file, "x".repeat(4096));
        utimesSync(file, lastWrite, lastWrite);
      }
      expect(await entries()).toMatchObject([
        {
          key: "t3-code-database-superseded",
          what: "T3 Code's legacy database",
          path: old,
          verdict: "unchecked",
          command: ["ls", "-l", "--", old],
          evidence: [
            expect.stringContaining("does not prove migration completed"),
            expect.stringContaining("Keep the database and its sidecars together"),
          ],
        },
        {
          key: "t3-code-database-superseded-wal",
          what: "T3 Code's legacy database (wal file)",
          path: `${old}-wal`,
          verdict: "unchecked",
          command: ["ls", "-l", "--", `${old}-wal`],
        },
      ]);
      const recent = statSync(database).mtimeMs / 1000 + 60;
      utimesSync(old, recent, recent);
      expect(await entries()).toEqual([]);
      rmSync(old);
      expect(await entries()).toEqual([]);
    } finally {
      rmSync(old, { force: true });
      rmSync(`${old}-wal`, { force: true });
    }
  });
});

describe("pnpm store", () => {
  it("counts the files prune removes and pins the command to each store", async () => {
    const data = join(base, "data");
    const configured = join(base, "configured-store");
    const defaultRoot =
      ctx().platform === "darwin"
        ? join(home, "Library", "pnpm", "store")
        : join(data, "pnpm", "store");
    const paths = [join(configured, "v11"), join(defaultRoot, "v10"), join(defaultRoot, "v11")];
    for (const store of paths) {
      mkdirSync(join(store, "files"), { recursive: true });
      writeFileSync(join(store, "files", "single-link-blob"), "u".repeat(64 * 1024));
    }
    mkdirSync(join(defaultRoot, "v11", "links"));
    const list = await pnpmStore.entries(
      ctx({ env: { ...env, XDG_DATA_HOME: data, npm_config_store_dir: configured } }),
    );
    expect(list.map((item) => [item.key, item.path, item.precision])).toEqual([
      [paths[0], join(paths[0]!, "files"), "upper-bound"],
      [paths[1], join(paths[1]!, "files"), "upper-bound"],
      [paths[2], paths[2], "upper-bound"],
    ]);
    for (const [i, item] of list.entries())
      expect(item).toMatchObject({
        verdict: "ask",
        command: ["pnpm", "store", "prune", "--store-dir", paths[i]],
      });
    expect(list[1]!.evidence?.join(" ")).toMatch(/pnpm 10\b/);
    expect(list[2]!.evidence?.join(" ")).toMatch(/pnpm 11 and 12/);

    const storeCache = await openCache(join(base, "store-sizes"));
    const scanStores = () =>
      runSources([pnpmStore], {
        budgetMs: Infinity,
        platform: ctx().platform,
        home,
        env: { XDG_DATA_HOME: data, npm_config_store_dir: configured },
        cache: storeCache,
      });
    const measured = (run: Awaited<ReturnType<typeof scanStores>>) =>
      run.entries.find((entry) => entry.id === `pnpm-store:${paths[0]}`)!.bytes;
    const bytes = measured(await scanStores());
    expect(bytes).toMatchObject({ precision: "upper-bound", shared: 0 });
    expect(bytes.frees).toBeGreaterThanOrEqual(64 * 1024);
    expect(measured(await scanStores())).toEqual({ ...bytes, measuredAt: expect.any(String) });
  });

  it("detects nothing without a store", async () => {
    expect(
      await pnpmStore.detect(
        ctx({ home: join(base, "none"), env: { ...env, XDG_DATA_HOME: join(base, "none") } }),
      ),
    ).toBe(false);
  });
});
