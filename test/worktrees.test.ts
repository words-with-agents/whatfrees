// Real repositories, worktrees and leftovers in a temporary home, one per verdict.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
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
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { check } from "../src/scan.ts";
import type { Found, SourceContext } from "../src/source.ts";
import { runSources } from "../src/sources.ts";
import { pnpmStore } from "../src/sources/pnpm-store.ts";
import { checkPath, worktrees } from "../src/sources/worktrees.ts";

const base = mkdtempSync(join(tmpdir(), "whatfrees-worktrees-"));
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

  for (const name of ["clean", "open-thread", "deleted-thread", "dirty", "untracked", "ignored"])
    await worktree(name);
  await git(repo, "config", "status.showUntrackedFiles", "no");
  writeFileSync(join(repo, ".git", "info", "exclude"), ".env\n");
  writeFileSync(join(path("ignored"), ".env"), "keep this locally\n");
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
  db.exec(
    "pragma journal_mode = wal; create table projection_threads (thread_id text primary key, title text not null, worktree_path text, deleted_at text, archived_at text)",
  );
  const insert = db.prepare("insert into projection_threads values (?, ?, ?, ?, ?)");
  insert.run("a", "Open work", path("open-thread"), null, null);
  insert.run("b", "Done work", path("deleted-thread"), "2026-11-01T00:00:00Z", null);
  insert.run("c", "Open orphan", path("gone-open"), null, null);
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
      "project/ignored": "ask",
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
    expect(evidence("project/unpushed")).toMatch(/on no remote branch/);
    expect(evidence("project/stashed")).toMatch(/1 stash entry .* stashed/);
    expect(evidence("project/gone")).toMatch(/is gone/);
    expect(evidence("project/busy")).toMatch(/running process/);
    expect(evidence("project/deleted-thread")).toMatch(/"Done work" was deleted/);
    expect(evidence("project/open-thread")).toMatch(/"Open work" is still open/);
    expect(evidence("project/gone-open")).toMatch(/"Open orphan" is still open/);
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
    expect(byPath.get(join(root, "old.log"))!.command).toEqual([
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
    expect(byPath.get(path("busy"))!.command).toEqual(["whatfrees", "check", path("busy")]);
  });

  it("leaves git status unchecked once its share of the budget is gone", async () => {
    const list = await worktrees.entries(ctx({ deadline: performance.now() }));
    const clean = list.find((item) => item.path === path("clean"))!;
    expect(clean.verdict).toBe("unchecked");
    expect(list.find((item) => item.path === path("unpushed"))!.verdict).toBe("unsaved");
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

  it("treats a database with live WAL sidecars as unknown, even for an orphan", async () => {
    const writer = new DatabaseSync(database);
    try {
      writer.exec(
        "insert into projection_threads values ('d', 'Only in WAL', 'other', null, null)",
      );
      expect(readdirSync(join(database, ".."))).toContain("statev2.sqlite-wal");
      for (const name of ["clean", "gone"]) {
        const result = await checkPath(path(name), ctx());
        expect(result.verdict).toBe("ask");
        expect(result.evidence.join(" ")).toMatch(/thread state couldn't be verified/i);
      }
    } finally {
      writer.close();
    }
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
      [paths[2], join(paths[2]!, "files"), "lower-bound"],
    ]);
    for (const [i, item] of list.entries())
      expect(item).toMatchObject({
        verdict: "ask",
        command: ["pnpm", "store", "prune", "--store-dir", paths[i]],
      });
    expect(list[1]!.evidence?.join(" ")).toMatch(/pnpm 10\b/);
    expect(list[2]!.evidence?.join(" ")).toMatch(/pnpm 11 and 12/);

    const run = await runSources([pnpmStore], {
      budgetMs: Infinity,
      platform: ctx().platform,
      home,
      env: { XDG_DATA_HOME: data, npm_config_store_dir: configured },
    });
    const bytes = run.entries.find((entry) => entry.id === `pnpm-store:${paths[0]}`)!.bytes;
    expect(bytes).toMatchObject({ precision: "upper-bound", shared: 0 });
    expect(bytes.frees).toBeGreaterThanOrEqual(64 * 1024);
  });

  it("detects nothing without a store", async () => {
    expect(
      await pnpmStore.detect(
        ctx({ home: join(base, "none"), env: { ...env, XDG_DATA_HOME: join(base, "none") } }),
      ),
    ).toBe(false);
  });
});
