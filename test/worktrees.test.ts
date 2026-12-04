// Real repositories, worktrees and leftovers in a temporary home, one per verdict.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { Found, SourceContext } from "../src/source.ts";
import { pnpmStore } from "../src/sources/pnpm-store.ts";
import { checkPath, worktrees } from "../src/sources/worktrees.ts";

const base = mkdtempSync(join(tmpdir(), "whatfrees-worktrees-"));
const home = join(base, "home");
const root = join(home, ".t3", "worktrees");
const repo = join(base, "repo");
const origin = join(base, "origin.git");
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

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { env, encoding: "utf8" });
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

function worktree(name: string): string {
  git(repo, "worktree", "add", "-q", "-b", name, path(name), "origin/main");
  return path(name);
}

let child: ChildProcess;

beforeAll(() => {
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env });
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env });
  writeFileSync(join(repo, "file.txt"), "one\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "one");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  mkdirSync(join(root, "project"), { recursive: true });

  for (const name of ["clean", "open-thread", "deleted-thread", "dirty", "untracked"])
    worktree(name);
  writeFileSync(join(path("dirty"), "file.txt"), "changed\n");
  writeFileSync(join(path("untracked"), "notes.md"), "new\n");

  worktree("unpushed");
  writeFileSync(join(path("unpushed"), "file.txt"), "two\n");
  git(path("unpushed"), "commit", "-q", "-am", "two");

  // `git stash create` and `store` leave the worktree as it was, so reset it after.
  worktree("stashed");
  writeFileSync(join(path("stashed"), "file.txt"), "stashed\n");
  const stash = git(path("stashed"), "stash", "create").trim();
  git(path("stashed"), "stash", "store", "-m", "On stashed: keep this", stash);
  git(path("stashed"), "checkout", "--", ".");

  worktree("gone");
  rmSync(gitdir("gone"), { recursive: true });

  worktree("busy");
  for (const name of readdirSync(join(root, "project")))
    age(path(name), 3, name === "gone" ? undefined : gitdir(name));

  worktree("recent");

  mkdirSync(join(root, "old-logs"));
  writeFileSync(join(root, "old-logs", "build.log"), "x".repeat(4096));
  age(join(root, "old-logs"), 40);
  mkdirSync(join(root, "new-repro"));
  writeFileSync(join(root, "new-repro", "repro.ts"), "x");
  age(join(root, "new-repro"), 3);

  mkdirSync(join(home, ".t3", "userdata"));
  const db = new DatabaseSync(join(home, ".t3", "userdata", "statev2.sqlite"));
  db.exec(
    "create table projection_threads (thread_id text primary key, title text not null, worktree_path text, deleted_at text, archived_at text)",
  );
  const insert = db.prepare("insert into projection_threads values (?, ?, ?, ?, ?)");
  insert.run("a", "Open work", path("open-thread"), null, null);
  insert.run("b", "Done work", path("deleted-thread"), "2026-11-01T00:00:00Z", null);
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
  return new Map(list.map((item) => [item.path!, item]));
}

describe("worktrees", () => {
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
      "project/unpushed": "unsaved",
      "project/stashed": "unsaved",
      "project/gone": "orphan",
      "project/busy": "live",
      "project/recent": "live",
      "old-logs": "orphan",
      "new-repro": "ask",
    });
    const evidence = (name: string) => byPath.get(join(root, name))!.evidence?.join(" ");
    expect(evidence("project/dirty")).toMatch(/git status lists 1 .*file\.txt/);
    expect(evidence("project/untracked")).toMatch(/notes\.md/);
    expect(evidence("project/unpushed")).toMatch(/on no remote branch/);
    expect(evidence("project/stashed")).toMatch(/1 stash entry .* stashed/);
    expect(evidence("project/gone")).toMatch(/is gone/);
    expect(evidence("project/busy")).toMatch(/running process/);
    expect(evidence("project/deleted-thread")).toMatch(/"Done work" was deleted/);
    expect(evidence("project/open-thread")).toMatch(/"Open work" is still open/);
    expect(evidence("old-logs")).toMatch(/isn't a git checkout.*40 days/);
  });

  it("hands git's own remove for a safe worktree, rm for orphans and leftovers, and check for the rest", async () => {
    const byPath = await found();
    expect(byPath.get(path("clean"))!.command).toEqual([
      "git",
      "-C",
      repo,
      "worktree",
      "remove",
      path("clean"),
    ]);
    expect(byPath.get(path("gone"))!.command).toEqual(["rm", "-rf", "--", path("gone")]);
    expect(byPath.get(join(root, "old-logs"))!.command).toEqual([
      "rm",
      "-rf",
      "--",
      join(root, "old-logs"),
    ]);
    expect(byPath.get(path("dirty"))!.command).toEqual(["whatfrees", "check", path("dirty")]);
    expect(byPath.get(path("busy"))!.command).toEqual(["whatfrees", "check", path("busy")]);
  });

  it("leaves git status unchecked once its share of the budget is gone", async () => {
    const list = await worktrees.entries(ctx({ deadline: performance.now() }));
    const clean = list.find((item) => item.path === path("clean"))!;
    expect(clean.verdict).toBe("unchecked");
    expect(list.find((item) => item.path === path("unpushed"))!.verdict).toBe("unsaved");
  });

  it("finds nothing on a machine with no agent folders", async () => {
    const bare = { ...ctx(), home: join(base, "nobody") };
    expect(await worktrees.detect(bare)).toBe(false);
  });
});

describe("check", () => {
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

describe("pnpm store", () => {
  it("counts the files no project links to as what prune frees", async () => {
    const data = join(base, "data");
    const store = join(data, "pnpm", "store", "v10");
    mkdirSync(join(store, "files", "00"), { recursive: true });
    mkdirSync(join(data, "pnpm", "store", "v3", "files"), { recursive: true });
    mkdirSync(join(base, "project", "node_modules"), { recursive: true });
    writeFileSync(join(store, "files", "00", "unused"), "u".repeat(64 * 1024));
    writeFileSync(join(store, "files", "00", "used"), "s".repeat(256 * 1024));
    linkSync(join(store, "files", "00", "used"), join(base, "project", "node_modules", "used"));

    const list = await pnpmStore.entries(ctx({ env: { ...env, XDG_DATA_HOME: data } }));
    expect(list.map((item) => [item.path, item.verdict, item.command.join(" ")])).toEqual([
      [store, "safe", "pnpm store prune"],
      [join(data, "pnpm", "store", "v3"), "ask", `rm -rf -- ${join(data, "pnpm", "store", "v3")}`],
    ]);
    const bytes = list[0]!.bytes!;
    expect(bytes.precision).toBe("exact");
    expect(bytes.frees).toBeGreaterThanOrEqual(64 * 1024);
    expect(bytes.frees).toBeLessThan(256 * 1024);
    expect(bytes.shared).toBeGreaterThanOrEqual(256 * 1024);
  });

  it("detects nothing without a store", async () => {
    expect(
      await pnpmStore.detect(ctx({ env: { ...env, XDG_DATA_HOME: join(base, "none") } })),
    ).toBe(false);
  });
});
