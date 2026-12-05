// Real repositories, worktrees and leftovers in a temporary home, one per verdict.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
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
import { main } from "../src/main.ts";
import { check, scan } from "../src/scan.ts";
import type { Found, SourceContext } from "../src/source.ts";
import { runSources } from "../src/sources.ts";
import { pnpmStore } from "../src/sources/pnpm-store.ts";
import { t3Threads } from "../src/sources/agent-roots.ts";
import { checkPath, worktrees } from "../src/sources/worktrees.ts";
import { fingerprint, WHOLE_TREE } from "./fixture.ts";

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
  // T3 Code's current table, and the legacy one it no longer fills, holding a stale record.
  db.exec(`pragma journal_mode = wal;
    create table orchestration_v2_projection_threads (thread_id text primary key, title text not null, archived_at text, deleted_at text, payload_json text not null);
    create table projection_threads (thread_id text primary key, title text not null, worktree_path text, deleted_at text, archived_at text);
    insert into projection_threads values ('old', 'Legacy record', '${path("clean")}', null, null);`);
  const insert = db.prepare(
    "insert into orchestration_v2_projection_threads values (?, ?, ?, ?, json_object('worktreePath', ?))",
  );
  insert.run("a", "Open work", null, null, path("open-thread"));
  insert.run("b", "Done work", null, "2026-11-01T00:00:00Z", path("deleted-thread"));
  insert.run("c", "Open orphan", null, null, path("gone-open"));
  insert.run("n", "No worktree", null, null, null);
  db.close();

  child = spawn("sleep", ["60"], { cwd: join(path("busy")), stdio: "ignore" });
});

afterAll(() => {
  child?.kill();
  rmSync(base, { recursive: true, force: true });
});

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
  it("reports a discovery timeout even before any entries are found", async () => {
    const report = await scan({
      sources: [{ ...worktrees, entries: (ctx) => worktrees.entries({ ...ctx, deadline: 0 }) }],
      roots: [root],
      exact: true,
      cache: false,
    });
    expect(report.entries).toEqual([]);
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
  });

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
      budgetMs: 1000,
      platform: ctx().platform,
      home,
      env: { ...env, PATH: `${bin}:${env.PATH}` },
    });
    expect(performance.now() - started).toBeLessThan(1100);
    const verdict = (p: string) => run.entries.find((e) => e.path === p)?.verdict;
    expect(verdict(path("clean"))).toBe("unchecked");
    expect(verdict(path("busy"))).toBe("live");
    expect(verdict(path("gone"))).toBe("orphan");
    const clean = run.entries.find((e) => e.path === path("clean"))!;
    expect(clean.evidence.join(" ")).toMatch(/budget ran out/);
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

  it("reads committed threads from a database T3 Code holds open, and writes nothing", async () => {
    // T3 Code in another process: one committed thread only in the WAL, and one write still pending.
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
      const dir = join(database, "..");
      const files = () => readdirSync(dir).sort();
      const contents = () => files().map((name) => readFileSync(join(dir, name)));
      expect(files()).toEqual(["statev2.sqlite", "statev2.sqlite-shm", "statev2.sqlite-wal"]);
      const before = { metadata: fingerprint(dir), contents: contents() };

      const gone = await checkPath(path("gone"), ctx());
      expect(gone.verdict).toBe("ask");
      expect(gone.evidence.join(" ")).toMatch(/"Only in WAL" is still open/);
      const clean = await checkPath(path("clean"), ctx());
      expect(clean.verdict).toBe("safe");
      expect(clean.evidence.join(" ")).not.toMatch(/Not committed|couldn't be verified/);
      const listed = await worktrees.entries(ctx());
      expect(listed.find((e) => e.path === path("gone"))!.verdict).toBe("ask");
      expect(listed.find((e) => e.path === path("clean"))!.verdict).toBe("safe");

      expect({ metadata: fingerprint(dir), contents: contents() }).toEqual(before);
    } finally {
      if (writer.connected) writer.disconnect();
      expect(await exited).toEqual([0, null]);
    }
  });

  it("falls back to the legacy thread table", async () => {
    const legacy = join(base, "legacy.sqlite");
    const db = new DatabaseSync(legacy);
    db.exec(`create table projection_threads (thread_id text primary key, title text not null, worktree_path text, deleted_at text, archived_at text);
      insert into projection_threads values ('a', 'Legacy work', '${path("clean")}', null, '2026-11-01T00:00:00Z')`);
    db.close();
    expect(await t3Threads(legacy)).toEqual(
      new Map([
        [
          path("clean"),
          { title: "Legacy work", deletedAt: null, archivedAt: "2026-11-01T00:00:00Z" },
        ],
      ]),
    );
  });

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

  it("leaves an empty database with WAL sidecars unread and untouched", async () => {
    const empty = join(base, "empty.sqlite");
    for (const suffix of ["", "-wal", "-shm"]) writeFileSync(empty + suffix, "");
    expect(await t3Threads(empty)).toBeUndefined();
    expect(existsSync(`${empty}-wal`)).toBe(true);
  });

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
    expect(run.entries.find((e) => e.id === "worktrees:t3-database")).toMatchObject({
      path: database,
      verdict: "ask",
      command: `whatfrees check ${database}`,
      bytes: { precision: WHOLE_TREE },
    });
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
