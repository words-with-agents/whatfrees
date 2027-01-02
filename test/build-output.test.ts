// Build output in projects: found from owners and code folders, judged by how long a rebuild
// takes and whether anything uses it, and freed by its command to the byte.
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { diskUsage } from "../src/measure.ts";
import type { Entry } from "../src/schema.ts";
import { runSources, sources } from "../src/sources.ts";
import { makeScratch } from "./scratch.ts";

vi.mock("node:fs/promises", { spy: true });

// A file system of its own gives exact block counts; a disk with other writers moves the delta.
// On Linux that's /dev/shm, so vite.config.ts runs this file alone.
const volume = makeScratch();
const platform = process.platform === "darwin" ? "darwin" : "linux";
const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
// Fractional seconds can round down in utimes and lose a millisecond when converted back to Date.
old.setMilliseconds(0);
const tenDays = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
let base: string;
let home: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(volume.dir, "builds-")));
  home = join(base, "home");
  mkdirSync(home);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));
afterAll(() => volume.dispose(), 120_000);

/** Writes `size` random bytes, so the file takes real blocks whatever the file system compresses. */
function put(path: string, size = 100_000): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, randomBytes(size));
}

function write(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

/** Where a tool keeps caches and settings by default on this platform. */
const caches = platform === "darwin" ? "Library/Caches" : ".cache";
const settings = platform === "darwin" ? "Library/Preferences" : ".config";

/** Sets the mtime of `path` and everything under it to three days ago, or to `at`. */
function age(path: string, at = old): void {
  // `readdirSync` with `recursive` follows symlinks, and a kernel `O=` folder links to its tree.
  for (const entry of readdirSync(path, { withFileTypes: true }))
    if (entry.isDirectory()) age(join(path, entry.name), at);
    else lutimesSync(join(path, entry.name), at, at);
  utimesSync(path, at, at);
}

const tag = "Signature: 8a477f597d28d172789f06886806bc55\n";

/** An AOSP tree, an out-of-tree and an in-tree kernel build, a Gradle app, a Cargo crate and an Emscripten build. */
function projects() {
  const aosp = join(home, "aosp");
  mkdirSync(join(aosp, ".repo"), { recursive: true });
  put(join(aosp, "out/soong/build.ninja"));
  put(join(aosp, "out/target/product/generic/system.img"), 300_000);

  const linux = join(home, "src/linux");
  mkdirSync(join(linux, ".git"), { recursive: true });
  write(join(linux, "Kconfig"), "mainmenu\n");
  mkdirSync(join(linux, "out-arm64"));
  symlinkSync(linux, join(linux, "out-arm64/source"));
  write(join(linux, "out-arm64/.config"), "CONFIG_ARM64=y\n");
  put(join(linux, "out-arm64/vmlinux"), 250_000);

  const inTree = join(home, "kernel");
  mkdirSync(join(inTree, ".git"), { recursive: true });
  write(join(inTree, "Kconfig"), "mainmenu\n");
  write(join(inTree, ".config"), "CONFIG_X86=y\n");
  write(join(inTree, "init.c"), "int main;\n");
  put(join(inTree, "init.o"), 120_000);
  put(join(inTree, "vmlinux"), 200_000);
  write(join(inTree, "Makefile"), "clean:\n\trm -f vmlinux init.o\n");

  const app = join(home, "AndroidStudioProjects/Emulator");
  execFileSync("git", ["init", "-q", app]);
  write(join(app, "settings.gradle.kts"), 'include(":app", ":core:data")\n');
  write(join(app, "app/build.gradle.kts"), "plugins {}\n");
  write(join(app, "core/data/build.gradle.kts"), "plugins {}\n");
  put(join(app, ".gradle/8.10/fileHashes/fileHashes.bin"));
  put(join(app, "app/build/outputs/apk/debug/app-debug.apk"), 200_000);
  put(join(app, "app/.cxx/Debug/arm64-v8a/libemu.so"), 150_000);
  put(join(app, "core/data/build/intermediates/classes.jar"));
  // A bundle hard-linked out of the build folder: deleting the folder leaves its blocks in use.
  put(join(app, "app/build/outputs/bundle/release/app-release.aab"), 300_000);
  mkdirSync(join(app, "release"));
  linkSync(
    join(app, "app/build/outputs/bundle/release/app-release.aab"),
    join(app, "release/app-release.aab"),
  );

  const crate = join(home, "code/tool");
  execFileSync("git", ["init", "-q", crate]);
  write(join(crate, "Cargo.toml"), "[package]\n");
  write(join(crate, "target/CACHEDIR.TAG"), tag);
  put(join(crate, "target/debug/tool"));

  const wasm = join(home, "code/wasm-emu");
  execFileSync("git", ["init", "-q", wasm]);
  write(join(wasm, "CMakeLists.txt"), "project(emu)\n");
  write(
    join(wasm, "build-wasm/CMakeCache.txt"),
    `CMAKE_TOOLCHAIN_FILE:FILEPATH=/emsdk/upstream/emscripten/cmake/Modules/Platform/Emscripten.cmake\nCMAKE_HOME_DIRECTORY:INTERNAL=${wasm}\n`,
  );
  put(join(wasm, "build-wasm/emu.wasm"));
  return { aosp, linux, inTree, app, crate, wasm };
}

async function scan(
  ids: string[],
  env: Record<string, string> = {},
  roots: string[] = [],
): Promise<Entry[]> {
  const report = await runSources(
    sources.filter((s) => ids.includes(s.id)),
    {
      budgetMs: Infinity,
      platform,
      home,
      env: { PATH: process.env.PATH, ...env },
      roots,
      workers: 0,
    },
  );
  expect(report.skipped).toEqual([]);
  return report.entries;
}

const summary = (entries: Entry[]) =>
  entries
    .map((e) => [e.path!.slice(home.length + 1), e.verdict, e.command.replaceAll(home, "~")])
    .sort((a, b) => a[0]!.localeCompare(b[0]!));

describe("build-output", () => {
  it("reads project additions and deletions committed to T3's WAL and falls back without a snapshot", async () => {
    const added = join(base, "added");
    const deleted = join(base, "deleted");
    const fallback = join(home, ".t3/worktrees/bucket/project");
    for (const crate of [added, deleted, fallback]) {
      mkdirSync(join(crate, ".git"), { recursive: true });
      write(join(crate, "Cargo.toml"), "[package]\n");
      put(join(crate, "target/debug/bin"));
      age(crate);
    }
    const file = join(home, ".t3/userdata/statev2.sqlite");
    mkdirSync(dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    try {
      db.exec(`pragma journal_mode = wal;
        pragma wal_autocheckpoint = 0;
        create table projection_projects (workspace_root text not null, deleted_at text);`);
      const insert = db.prepare("insert into projection_projects values (?, null)");
      insert.run(deleted);
      db.exec("pragma wal_checkpoint(truncate); begin");
      db.prepare("update projection_projects set deleted_at = '2026-01-01'").run();
      insert.run(added);
      db.exec("commit");

      vi.stubEnv("XDG_CACHE_HOME", join(base, "cache"));
      expect((await scan(["build-output"])).map((entry) => entry.path)).toEqual([
        join(added, "target"),
      ]);
      vi.stubEnv("XDG_CACHE_HOME", file);
      expect((await scan(["build-output"])).map((entry) => entry.path)).toEqual([
        join(fallback, "target"),
      ]);
    } finally {
      vi.unstubAllEnvs();
      db.close();
    }
  });

  it("finds each project's output and asks before the ones that take hours to rebuild", async () => {
    const p = projects();
    for (const dir of [p.aosp, p.linux, p.inTree, p.app, p.crate, p.wasm]) age(dir);
    expect(summary(await scan(["build-output"]))).toEqual([
      [
        "AndroidStudioProjects/Emulator/.gradle",
        "safe",
        "rm -rf -- ~/AndroidStudioProjects/Emulator/.gradle",
      ],
      [
        "AndroidStudioProjects/Emulator/app/.cxx",
        "safe",
        "rm -rf -- ~/AndroidStudioProjects/Emulator/app/.cxx",
      ],
      [
        "AndroidStudioProjects/Emulator/app/build",
        "safe",
        "rm -rf -- ~/AndroidStudioProjects/Emulator/app/build",
      ],
      [
        "AndroidStudioProjects/Emulator/core/data/build",
        "safe",
        "rm -rf -- ~/AndroidStudioProjects/Emulator/core/data/build",
      ],
      ["aosp/out", "ask", "rm -rf -- ~/aosp/out"],
      ["code/tool/target", "safe", "rm -rf -- ~/code/tool/target"],
      ["code/wasm-emu/build-wasm", "safe", "rm -rf -- ~/code/wasm-emu/build-wasm"],
      ["kernel", "ask", "make -C ~/kernel clean"],
      ["src/linux/out-arm64", "ask", "rm -rf -- ~/src/linux/out-arm64"],
    ]);
  });

  it("asks before removing project output containing a Git checkout", async () => {
    const { app, crate, wasm } = projects();
    const outputs = [join(app, "app/build"), join(crate, "target"), join(wasm, "build-wasm")];
    for (const output of outputs.slice(0, 2)) {
      execFileSync("git", ["init", "-q", join(output, "samples/checkout")]);
    }
    execFileSync("git", ["init", "-q", "--separate-git-dir", join(base, "cmake-git"), outputs[2]!]);
    for (const root of [app, crate, wasm]) age(root);

    const entries = new Map((await scan(["build-output"])).map((entry) => [entry.path, entry]));
    expect(outputs.map((path) => entries.get(path)?.verdict)).toEqual(["ask", "ask", "ask"]);
    expect(entries.get(outputs[0]!)?.evidence).toContain("It contains a Git checkout.");
  });

  it("asks before removing tracked build files and distinguishes neighboring outputs", async () => {
    const { app } = projects();
    const tracked = "app/build/kept\nfile.txt";
    write(join(app, tracked), "project data");
    const neighbor = "core/data/build-source/keep.txt";
    write(join(app, neighbor), "neighboring project data");
    execFileSync("git", ["-C", app, "add", "-f", "--", tracked, neighbor]);
    age(app);

    const entries = new Map((await scan(["build-output"])).map((entry) => [entry.path, entry]));
    expect(entries.get(join(app, "app/build"))).toMatchObject({
      verdict: "ask",
      evidence: expect.arrayContaining(["Git tracks files inside it."]),
    });
    expect(entries.get(join(app, "app/.cxx"))?.verdict).toBe("safe");
    expect(entries.get(join(app, "core/data/build"))?.verdict).toBe("safe");
  });

  it("checks tracked files in nested scratch and Gradle checkouts", async () => {
    const { app } = projects();
    const thread = join(home, ".t3/scratch/thread");
    const crate = join(thread, "crate");
    write(join(crate, "Cargo.toml"), "[package]\n");
    const module = join(app, "core");
    for (const [root, file] of [
      [crate, "target/keep"],
      [module, "data/build/keep"],
    ] as const) {
      put(join(root, file));
      execFileSync("git", ["init", "-q", root]);
      execFileSync("git", ["-C", root, "add", "-f", "--", file]);
    }
    age(thread, tenDays);
    age(app);
    const entries = new Map((await scan(["build-output"])).map((entry) => [entry.path, entry]));
    for (const path of [join(crate, "target"), join(module, "data/build")])
      expect(entries.get(path)?.verdict).toBe("ask");
  });

  it.runIf(platform === "darwin")(
    "asks when the index spells the output with different casing",
    async () => {
      const { crate } = projects();
      put(join(crate, "target/keep"));
      const blob = execFileSync("git", ["-C", crate, "hash-object", "-w", "target/keep"], {
        encoding: "utf8",
      }).trim();
      execFileSync("git", [
        "-C",
        crate,
        "update-index",
        "--add",
        "--cacheinfo",
        `100644,${blob},Target/keep`,
      ]);
      age(crate);

      const entries = await scan(["build-output"]);
      expect(entries.find((entry) => entry.path === join(crate, "target"))?.verdict).toBe("ask");
    },
  );

  it("checks the checkout index even with an inherited index override", async () => {
    const { crate } = projects();
    put(join(crate, "target/keep"));
    execFileSync("git", ["-C", crate, "add", "-f", "--", "target/keep"]);
    age(crate);
    const entries = await scan(["build-output"], { GIT_INDEX_FILE: join(base, "other-index") });
    expect(entries.find((entry) => entry.path === join(crate, "target"))?.verdict).toBe("ask");
  });

  it("asks when Git cannot read a project's index", async () => {
    const { crate } = projects();
    write(join(crate, ".git/index"), "corrupt index");
    age(crate);

    const entry = (await scan(["build-output"])).find(
      (entry) => entry.path === join(crate, "target"),
    );
    expect(entry).toMatchObject({
      verdict: "ask",
      evidence: expect.arrayContaining(["Git couldn't check which files it tracks inside it."]),
    });
  });

  it("asks before removing output with a read-only subdirectory", async () => {
    const { crate } = projects();
    const debug = join(crate, "target/debug");
    age(crate);
    chmodSync(debug, 0o555);
    try {
      const entry = (await scan(["build-output"])).find(
        (entry) => entry.path === join(crate, "target"),
      );
      expect(entry).toMatchObject({
        verdict: "ask",
        evidence: expect.arrayContaining([
          "It contains a directory without owner write or search permission.",
        ]),
      });
    } finally {
      chmodSync(debug, 0o755);
    }
  });

  it("calls output live when a build wrote to it today or a process works inside it", async () => {
    const p = projects();
    const artifact = join(p.crate, "target/debug/deps/a.rlib");
    put(artifact);
    for (const dir of [p.aosp, p.linux, p.inTree, p.app, p.crate, p.wasm]) age(dir);
    put(artifact);
    const cwd = join(p.app, "app/build");
    const child = spawn("sleep", ["30"], { cwd, stdio: "ignore" });
    try {
      // The process shows up in /proc once it has started.
      await new Promise((resolve) => child.once("spawn", resolve));
      const byPath = new Map((await scan(["build-output"])).map((e) => [e.path, e]));
      expect(byPath.get(join(p.crate, "target"))?.verdict).toBe("live");
      expect(byPath.get(join(p.crate, "target"))?.evidence).toContain(
        "A build wrote to it in the last 24 hours.",
      );
      expect(byPath.get(cwd)?.verdict).toBe("live");
      expect(byPath.get(join(p.app, "app/.cxx"))?.verdict).toBe("safe");
    } finally {
      child.kill();
    }
  });

  it("reports a timeout when the budget cuts an activity walk short", async () => {
    const repo = join(home, "code/crate");
    const target = join(repo, "target");
    mkdirSync(join(repo, ".git"), { recursive: true });
    write(join(repo, "Cargo.toml"), "[package]\n");
    const debug = join(target, "debug");
    mkdirSync(debug, { recursive: true });
    age(repo);

    const source = sources.find((source) => source.id === "build-output")!;
    const reportTimeout = vi.fn();
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    vi.mocked(lstat).mockImplementation((...args) => {
      if (args[0] === debug) clock.mockReturnValue(80);
      return actual.lstat(...args);
    });
    try {
      const entries = await source.entries({
        platform,
        home,
        env: { HOME: home },
        roots: [],
        deadline: 100,
        signal: new AbortController().signal,
        reportTimeout,
      });
      expect(readdir).not.toHaveBeenCalledWith(debug);
      expect(entries).toMatchObject([{ path: target, verdict: "ask" }]);
      expect(reportTimeout).toHaveBeenCalledOnce();
    } finally {
      vi.mocked(lstat).mockReset();
      clock.mockRestore();
    }
  });

  describe("a big build folder", () => {
    const FILES = 4000;
    /** A crate whose Cargo target holds `FILES` files in 40 folders, idle for three days. */
    function bigTarget() {
      const repo = join(home, "code/big");
      execFileSync("git", ["init", "-q", repo]);
      write(join(repo, "Cargo.toml"), "[package]\n");
      for (let dir = 0; dir < 40; dir++)
        for (let file = 0; file < FILES / 40; file++)
          write(join(repo, `target/debug/deps/d${dir}/f${file}`), "x");
      age(repo);
      return { repo, target: join(repo, "target") };
    }

    it("proves idle with most of its entries read outside the event loop", async () => {
      const { target } = bigTarget();
      vi.mocked(lstat).mockClear();
      const entries = await scan(["build-output"]);
      const read = vi.mocked(lstat).mock.calls.filter(([path]) => String(path).startsWith(target));
      expect(read.length).toBeLessThan(FILES / 2);
      expect(entries.find((e) => e.path === target)).toMatchObject({
        verdict: "safe",
        lastUsed: old.toISOString(),
      });
    });

    it("calls it live when one file deep inside was written today", async () => {
      const { target } = bigTarget();
      const recent = join(target, "debug/deps/d39/f99");
      utimesSync(recent, new Date(), new Date());
      const entries = await scan(["build-output"]);
      expect(entries.find((e) => e.path === target)?.verdict).toBe("live");
    });

    it.skipIf(process.getuid?.() === 0)("asks when a folder in it can't be read", async () => {
      const { target } = bigTarget();
      const sealed = join(target, "debug/deps/sealed");
      mkdirSync(sealed);
      utimesSync(sealed, old, old);
      utimesSync(dirname(sealed), old, old);
      chmodSync(sealed, 0o000);
      try {
        const entries = await scan(["build-output"]);
        expect(entries.find((e) => e.path === target)).toMatchObject({
          verdict: "ask",
          evidence: expect.arrayContaining(["whatfrees couldn't check the whole folder."]),
        });
      } finally {
        chmodSync(sealed, 0o755);
      }
    });
  });

  it("only offers CMake directories with a confirmed source tree outside them", async () => {
    const repo = join(home, "code/cmake");
    execFileSync("git", ["init", "-q", repo]);
    const native = join(repo, "native");
    const nested = join(repo, "contains-source/src");
    const alias = join(base, "native-alias");
    write(join(native, "CMakeLists.txt"), "project(native)\n");
    write(join(nested, "CMakeLists.txt"), "project(nested)\n");
    symlinkSync(native, alias);
    write(join(native, "CMakeCache.txt"), `CMAKE_HOME_DIRECTORY:INTERNAL=${alias}\n`);
    write(
      join(repo, "contains-source/CMakeCache.txt"),
      `CMAKE_HOME_DIRECTORY:INTERNAL=${nested}\n`,
    );
    write(join(repo, "build/CMakeCache.txt"), `CMAKE_HOME_DIRECTORY:INTERNAL=${native}\n`);
    write(join(repo, "unverified/CMakeCache.txt"), "CMAKE_BUILD_TYPE:STRING=Debug\n");
    const fetched = join(repo, "build-fetch");
    write(join(fetched, "CMakeCache.txt"), `CMAKE_HOME_DIRECTORY:INTERNAL=${native}\n`);
    execFileSync("git", ["clone", "-q", "--local", repo, join(fetched, "_deps/library-src")], {
      stdio: "ignore",
    });
    age(repo);

    const entries = await scan(["build-output"]);
    expect(summary(entries)).toEqual([
      ["code/cmake/build", "safe", "rm -rf -- ~/code/cmake/build"],
      ["code/cmake/build-fetch", "ask", "rm -rf -- ~/code/cmake/build-fetch"],
    ]);
    expect(entries.find((entry) => entry.path === fetched)?.evidence).toContain(
      "It contains a Git checkout.",
    );
  });

  it("matches a running process and deduplicates output reached through a symlinked root", async () => {
    const projects = join(base, "projects");
    const repo = join(projects, "crate");
    mkdirSync(join(repo, ".git"), { recursive: true });
    write(join(repo, "Cargo.toml"), "[package]\n");
    const cwd = join(repo, "target/debug");
    put(join(cwd, "tool"));
    age(repo);
    const alias = join(base, "alias");
    symlinkSync(projects, alias);
    const child = spawn("sleep", ["30"], { cwd, stdio: "ignore" });
    try {
      await new Promise((resolve) => child.once("spawn", resolve));
      const aliased = await scan(["build-output"], {}, [alias]);
      expect(aliased).toMatchObject([{ path: join(repo, "target"), verdict: "live" }]);
      expect(await scan(["build-output"], {}, [alias, projects])).toEqual(aliased);
    } finally {
      child.kill();
    }
  });

  it("finds projects T3 Code, Claude Code and agent worktrees name, and asks when one isn't a checkout", async () => {
    const t3 = join(base, "elsewhere/t3-project");
    const claude = join(base, "elsewhere/claude-project");
    const repo = join(base, "elsewhere/codex-repo");
    const deleted = join(base, "elsewhere/deleted");
    for (const crate of [t3, claude, repo, deleted]) {
      write(join(crate, "Cargo.toml"), "[package]\n");
      put(join(crate, "target/debug/bin"));
      age(crate);
    }
    execFileSync("git", ["init", "-q", t3]);
    age(t3);
    mkdirSync(join(deleted, ".git"));
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "commit", "-q", "--allow-empty", "-m", "init"], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    });
    execFileSync("git", [
      "-C",
      repo,
      "worktree",
      "add",
      "-q",
      join(home, ".codex/worktrees/a1/codex-repo"),
    ]);
    age(repo);

    mkdirSync(join(home, ".t3/userdata"), { recursive: true });
    const db = new DatabaseSync(join(home, ".t3/userdata/statev2.sqlite"));
    db.exec("create table projection_projects (workspace_root text not null, deleted_at text)");
    db.prepare("insert into projection_projects values (?, null), (?, '2026-01-01')").run(
      t3,
      deleted,
    );
    db.close();
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [claude]: {} } }));

    const entries = await scan(["build-output"]);
    expect(new Map(entries.map((e) => [e.path, e.verdict]))).toEqual(
      new Map([
        [join(claude, "target"), "ask"],
        [join(repo, "target"), "safe"],
        [join(t3, "target"), "safe"],
      ]),
    );
    expect(entries.find((e) => e.path === join(claude, "target"))?.evidence[0]).toMatch(
      /isn't a git checkout/,
    );
  });

  async function expectConcurrentLstat(
    paths: readonly string[],
    run: () => Promise<Entry[]>,
  ): Promise<Entry[]> {
    const targets = new Set(paths);
    const barrier = Promise.withResolvers<void>();
    let inFlight = 0;
    let concurrent = false;
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(lstat).mockImplementation(async (...args) => {
      if (typeof args[0] === "string" && targets.has(args[0])) {
        inFlight++;
        if (inFlight === targets.size) {
          concurrent = true;
          barrier.resolve();
        }
        try {
          await Promise.race([
            barrier.promise,
            new Promise<void>((resolve) => setTimeout(resolve, 2000)),
          ]);
        } finally {
          inFlight--;
        }
      }
      return actual.lstat(...args);
    });
    try {
      const entries = await run();
      expect(concurrent).toBe(true);
      return entries;
    } finally {
      barrier.resolve();
      vi.mocked(lstat).mockReset();
    }
  }

  it("discovers agent worktree repositories in parallel", async () => {
    const repoA = join(base, "elsewhere/repo-a");
    const repoB = join(base, "elsewhere/repo-b");
    const wtA = join(home, ".codex/worktrees/b1/repo-a");
    const wtB = join(home, ".codex/worktrees/b2/repo-b");
    for (const [repo, wt] of [
      [repoA, wtA],
      [repoB, wtB],
    ] as const) {
      const meta = join(repo, ".git/worktrees/wt");
      write(join(meta, "commondir"), "../..\n");
      write(join(wt, ".git"), `gitdir: ${meta}\n`);
      write(join(repo, "Cargo.toml"), "[package]\n");
      put(join(repo, "target/debug/bin"));
      age(repo);
    }

    const entries = await expectConcurrentLstat([join(wtA, ".git"), join(wtB, ".git")], () =>
      scan(["build-output"]),
    );
    expect(entries.map((e) => e.path ?? "").sort((a, b) => a.localeCompare(b))).toEqual([
      join(repoA, "target"),
      join(repoB, "target"),
    ]);
  });

  it("checks Gradle module output directories in parallel", async () => {
    const app = join(home, "AndroidStudioProjects/ParallelGradle");
    execFileSync("git", ["init", "-q", app]);
    write(join(app, "settings.gradle.kts"), 'include(":app", ":lib")\n');
    write(join(app, "app/build.gradle.kts"), "plugins {}\n");
    write(join(app, "lib/build.gradle.kts"), "plugins {}\n");
    put(join(app, "app/build/a.bin"));
    put(join(app, "app/.cxx/b.bin"));
    put(join(app, "lib/build/c.bin"));
    age(app);

    // Absent output folders are only stated by Gradle discovery, never by activity walks.
    const entries = await expectConcurrentLstat(
      [join(app, "app/.externalNativeBuild"), join(app, "lib/.externalNativeBuild")],
      () => scan(["build-output"]),
    );
    expect(summary(entries)).toEqual([
      [
        "AndroidStudioProjects/ParallelGradle/app/.cxx",
        "safe",
        "rm -rf -- ~/AndroidStudioProjects/ParallelGradle/app/.cxx",
      ],
      [
        "AndroidStudioProjects/ParallelGradle/app/build",
        "safe",
        "rm -rf -- ~/AndroidStudioProjects/ParallelGradle/app/build",
      ],
      [
        "AndroidStudioProjects/ParallelGradle/lib/build",
        "safe",
        "rm -rf -- ~/AndroidStudioProjects/ParallelGradle/lib/build",
      ],
    ]);
  });
});

describe("node_modules and Nuxt output", () => {
  const discover = () =>
    sources
      .find((source) => source.id === "build-output")!
      .entries({
        platform,
        home,
        env: { HOME: home },
        roots: [],
        signal: new AbortController().signal,
      });

  /** A Nuxt app with its dependencies installed and built, all `days` old. */
  function nuxtApp(root: string, days = 10): void {
    mkdirSync(join(root, ".git"), { recursive: true });
    write(join(root, "package.json"), "{}\n");
    put(join(root, "node_modules/nuxt/index.js"));
    put(join(root, ".nuxt/app.mjs"));
    put(join(root, ".output/server/index.mjs"));
    age(root, new Date(Date.now() - days * 24 * 60 * 60 * 1000));
  }

  it("offers node_modules, .nuxt and .output of a project nobody touched for a week", async () => {
    nuxtApp(join(home, "code/app"));
    expect(summary(await scan(["build-output"]))).toEqual([
      ["code/app/.nuxt", "ask", "rm -rf -- ~/code/app/.nuxt"],
      ["code/app/.output", "ask", "rm -rf -- ~/code/app/.output"],
      ["code/app/node_modules", "ask", "rm -rf -- ~/code/app/node_modules"],
    ]);
  });

  it("finds a differently cased output only when the filesystem resolves its name", async () => {
    const app = join(home, ".t3/scratch/thread/site");
    const canonical = join(app, ".nuxt");
    const mixedCase = join(app, ".Nuxt");
    write(join(app, "package.json"), "{}\n");
    put(join(mixedCase, "app.mjs"));
    expect((await discover()).map((entry) => entry.path)).toEqual(
      existsSync(canonical) ? [canonical] : [],
    );

    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(lstat).mockImplementation((path, options) =>
      actual.lstat(path === canonical ? mixedCase : path, options),
    );
    try {
      expect((await discover()).map((entry) => entry.path)).toEqual([canonical]);
    } finally {
      vi.mocked(lstat).mockReset();
    }
  });

  it("does not mark a tracked and locally edited dependency safe", async () => {
    const app = join(home, "code/edited");
    mkdirSync(app, { recursive: true });
    const exec = promisify(execFile);
    const git = (...args: string[]) =>
      exec("git", ["--no-optional-locks", "-C", app, ...args], { encoding: "utf8" });
    await git("init", "-q");
    write(join(app, "package.json"), "{}\n");
    const local = "node_modules/local-plugin/index.js";
    write(join(app, local), "export default 1;\n");
    await git("add", "-f", "--", local);
    write(join(app, local), "export default 2;\n");
    age(app, tenDays);
    expect((await git("status", "--porcelain", "--", local)).stdout).toBe(`AM ${local}\n`);
    expect(summary(await scan(["build-output"]))).toEqual([
      ["code/edited/node_modules", "ask", "rm -rf -- ~/code/edited/node_modules"],
    ]);
  });

  it("counts only the bytes deleting node_modules gives back, not what the pnpm store keeps", async () => {
    const app = join(home, "code/app");
    nuxtApp(app);
    put(join(home, ".store/blob"), 300_000);
    linkSync(join(home, ".store/blob"), join(app, "node_modules/nuxt/linked"));
    age(app, tenDays);
    const entry = (await scan(["build-output"])).find((e) => e.path === join(app, "node_modules"));
    expect(entry!.bytes.shared).toBeGreaterThanOrEqual(300_000);
    expect(entry!.bytes.frees).toBeLessThan(300_000);
  });

  it("calls them live when the project changed in the last week or a process works in it", async () => {
    nuxtApp(join(home, "code/recent"), 2);
    nuxtApp(join(home, "code/running"));
    const child = spawn("sleep", ["30"], { cwd: join(home, "code/running"), stdio: "ignore" });
    try {
      await new Promise((resolve) => child.once("spawn", resolve));
      const entries = await scan(["build-output"]);
      expect(entries).toHaveLength(6);
      expect(entries.every((entry) => entry.verdict === "live")).toBe(true);
      expect(
        entries.find((e) => e.path === join(home, "code/recent/node_modules"))?.evidence[0],
      ).toBe("Its project changed in the last 7 days.");
    } finally {
      child.kill();
    }
  });

  it("finds a package in a monorepo, and not a node_modules with no package.json beside it", async () => {
    const repo = join(home, "code/mono");
    mkdirSync(join(repo, ".git"), { recursive: true });
    write(join(repo, "package.json"), "{}\n");
    write(join(repo, "apps/web/package.json"), "{}\n");
    put(join(repo, "apps/web/.nuxt/app.mjs"));
    put(join(repo, "docs/node_modules/x/index.js"));
    age(repo, tenDays);
    expect(summary(await scan(["build-output"]))).toEqual([
      ["code/mono/apps/web/.nuxt", "ask", "rm -rf -- ~/code/mono/apps/web/.nuxt"],
    ]);
  });

  it("looks in T3 Code's scratch folders, where no checkout stands behind a thread", async () => {
    const thread = join(home, ".t3/scratch/thread-1");
    write(join(thread, "plan.md"), "plan\n");
    write(join(thread, "site/package.json"), "{}\n");
    put(join(thread, "site/node_modules/vue/index.js"));
    put(join(thread, "site/.nuxt/app.mjs"));
    age(thread, tenDays);
    const busy = join(home, ".t3/scratch/thread-2");
    write(join(busy, "plan.md"), "plan\n");
    write(join(busy, "site/package.json"), "{}\n");
    put(join(busy, "site/node_modules/vue/index.js"));
    age(join(busy, "site"), tenDays);
    expect(
      (await scan(["build-output"]))
        .map((e) => [e.path!.slice(home.length + 1), e.verdict] as const)
        .sort(([a], [b]) => a.localeCompare(b)),
    ).toEqual([
      [".t3/scratch/thread-1/site/.nuxt", "ask"],
      [".t3/scratch/thread-1/site/node_modules", "ask"],
      // The thread's own file changed, so its dependencies are in use.
      [".t3/scratch/thread-2/site/node_modules", "live"],
    ]);
  });

  it("starts discovering descendant packages while a scratch cache marker is pending", async () => {
    const thread = join(home, ".t3/scratch/thread");
    const site = join(thread, "site");
    const marker = join(thread, ".cache/CACHEDIR.TAG");
    write(marker, tag);
    write(join(site, "package.json"), "{}\n");
    put(join(site, ".nuxt/app.mjs"));

    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.mocked(readdir).mockClear();
    vi.mocked(lstat).mockImplementation(async (...args) => {
      if (args[0] === marker) {
        started.resolve();
        await release.promise;
      }
      return actual.lstat(...args);
    });
    const pending = discover();
    try {
      await started.promise;
      expect(readdir).toHaveBeenCalledWith(site, { withFileTypes: true });
    } finally {
      release.resolve();
      await pending;
      vi.mocked(lstat).mockReset();
    }
    expect((await pending).map((entry) => entry.path)).toEqual([
      join(site, ".nuxt"),
      join(thread, ".cache"),
    ]);
  });

  it("finds a thread's Cargo target and tool caches, and keeps them while the thread is recent", async () => {
    const idle = join(home, ".t3/scratch/thread-1");
    write(join(idle, "crate/Cargo.toml"), "[package]\n");
    put(join(idle, "crate/target/debug/bin"));
    put(join(idle, ".cache/tool/blob"));
    write(join(idle, ".cache/CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n");
    put(join(idle, "unitcache/entry"));
    write(join(idle, "unitcache/CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55bad\n");
    // A `target` with no Cargo.toml beside it isn't Cargo's.
    put(join(idle, "other/target/file"));
    age(idle, tenDays);
    const recent = join(home, ".t3/scratch/thread-2");
    write(join(recent, "Cargo.toml"), "[package]\n");
    put(join(recent, "target/debug/bin"));
    put(join(recent, "unitcache/entry"));
    age(join(recent, "target"), tenDays);
    expect(summary(await scan(["build-output"]))).toEqual([
      [".t3/scratch/thread-1/.cache", "safe", "rm -rf -- ~/.t3/scratch/thread-1/.cache"],
      [
        ".t3/scratch/thread-1/crate/target",
        "safe",
        "rm -rf -- ~/.t3/scratch/thread-1/crate/target",
      ],
      [".t3/scratch/thread-1/unitcache", "ask", "rm -rf -- ~/.t3/scratch/thread-1/unitcache"],
      // The thread's own Cargo.toml changed just now.
      [".t3/scratch/thread-2/target", "live", "rm -rf -- ~/.t3/scratch/thread-2/target"],
      [".t3/scratch/thread-2/unitcache", "live", "rm -rf -- ~/.t3/scratch/thread-2/unitcache"],
    ]);
  });

  it("asks before removing scratch output containing a Git checkout", async () => {
    const thread = join(home, ".t3/scratch/thread");
    const outputs = [join(thread, "target"), join(thread, ".cache")];
    write(join(thread, "Cargo.toml"), "[package]\n");
    write(join(thread, ".cache/CACHEDIR.TAG"), tag);
    for (const output of outputs) {
      execFileSync("git", ["init", "-q", join(output, "samples/checkout")]);
    }
    age(thread, tenDays);

    const entries = new Map((await scan(["build-output"])).map((entry) => [entry.path, entry]));
    expect(outputs.map((path) => entries.get(path)?.verdict)).toEqual(["ask", "ask"]);
  });
});

describe("compiler caches", () => {
  it("finds ccache, sccache and Emscripten's cache where their settings put them", async () => {
    put(join(home, "ccache-elsewhere/a/b/entry"));
    write(join(home, settings, "ccache/ccache.conf"), `cache_dir = ${home}/ccache-elsewhere\n`);
    const sccache = join(caches, platform === "darwin" ? "Mozilla.sccache" : "sccache");
    put(join(home, sccache, "a/entry"));
    put(join(home, "emsdk/upstream/emscripten/cache/sysroot/lib/libc.a"));
    put(join(home, "em-cache/sysroot/lib/libc.a"));
    put(join(home, "em-configured/sysroot/lib/libc.a"));
    write(join(home, ".emscripten"), `CACHE = '${home}/em-configured'\n`);
    const entries = await scan(["ccache", "sccache", "emscripten-cache"], {
      EM_CACHE: join(home, "em-cache"),
    });
    expect(summary(entries)).toEqual(
      [
        ["ccache-elsewhere", "ask", "rm -rf -- ~/ccache-elsewhere"],
        ["em-cache", "ask", "rm -rf -- ~/em-cache"],
        ["em-configured", "ask", "rm -rf -- ~/em-configured"],
        ["emsdk/upstream/emscripten/cache", "safe", "rm -rf -- ~/emsdk/upstream/emscripten/cache"],
        [sccache, "safe", `rm -rf -- ~/${sccache}`],
      ].sort((a, b) => a[0]!.localeCompare(b[0]!)),
    );
    for (const dir of ["ccache-elsewhere", "em-cache", "em-configured"])
      expect(entries.find((entry) => entry.path === join(home, dir))?.evidence.join(" ")).toContain(
        "rm -rf removes everything in it",
      );
  });

  it("keeps settings that live in the ccache folder by asking for ccache -C", async () => {
    put(join(home, ".ccache/a/b/entry"));
    writeFileSync(join(home, ".ccache/ccache.conf"), "max_size = 50G\n");
    const [entry] = await scan(["ccache"]);
    expect(entry).toMatchObject({
      path: join(home, ".ccache"),
      verdict: "ask",
      command: `env CCACHE_DIR=${home}/.ccache ccache -C`,
      bytes: { precision: "upper-bound" },
    });
  });

  it("does not offer ccache -C when ccache could expand a literal dollar sign in its path", async () => {
    const cache = join(home, "$CACHE/a");
    put(join(cache, "a/b/entry"));
    write(join(cache, "ccache.conf"), "max_size = 50G\n");
    expect(await scan(["ccache"], { CCACHE_DIR: cache })).toEqual([]);
  });
});

const hasCcache = (process.env.PATH ?? "")
  .split(delimiter)
  .some((dir) => dir && existsSync(join(dir, "ccache")));

describe("what each command frees", () => {
  /** Runs `entry`'s command and returns the bytes the file system got back. */
  function free(entry: Entry, env: Record<string, string> = {}): number {
    const before = diskUsage(base).free;
    execFileSync("sh", ["-c", entry.command], { env: { ...process.env, ...env }, stdio: "ignore" });
    return diskUsage(base).free - before;
  }
  const near = (gained: number, reported: number) =>
    expect(Math.abs(gained - reported)).toBeLessThanOrEqual(64 * 1024);

  it("frees what it reports for AOSP, kernel, Gradle, Cargo and CMake output", async () => {
    const p = projects();
    for (const dir of [p.aosp, p.linux, p.inTree, p.app, p.crate, p.wasm]) age(dir);
    const entries = await scan(["build-output"]);
    expect(entries).toHaveLength(9);
    const build = entries.find((e) => e.path === join(p.app, "app/build"))!;
    expect(build.bytes.shared).toBeGreaterThanOrEqual(300_000);
    expect(build.bytes.frees).toBeLessThan(300_000);
    for (const entry of entries) {
      const reported = entry.bytes.frees;
      expect(reported, entry.path).toBeGreaterThan(90_000);
      const gained = free(entry);
      if (entry.command.startsWith("make ")) {
        // `make clean` keeps the sources the size counts.
        expect(gained).toBeGreaterThan(300_000);
        expect(gained).toBeLessThanOrEqual(reported);
      } else {
        expect(entry.bytes.precision).toBe(platform === "darwin" ? "upper-bound" : "exact");
        near(gained, reported);
        expect(existsSync(entry.path!)).toBe(false);
      }
    }
  });

  it("frees what it reports for ccache", async () => {
    put(join(home, caches, "ccache/a/b/entry"), 400_000);
    write(join(home, caches, "ccache/a/stats"), "0\n");
    const [entry] = await scan(["ccache"]);
    expect(entry!.verdict).toBe("safe");
    near(free(entry!), entry!.bytes.frees);
  });

  it.skipIf(!hasCcache)(
    "frees all but ccache's folders, statistics and settings with ccache -C",
    async () => {
      const cache = join(home, ".ccache");
      mkdirSync(cache);
      writeFileSync(join(cache, "ccache.conf"), "compression = false\n");
      const sources = join(base, "c");
      for (let i = 0; i < 3; i++) {
        const bytes = [...randomBytes(100_000)].join(",");
        write(join(sources, `f${i}.c`), `const unsigned char d[] = {${bytes}};\n`);
        execFileSync("ccache", ["cc", "-c", `f${i}.c`, "-o", `f${i}.o`], {
          cwd: sources,
          env: { ...process.env, CCACHE_DIR: cache },
        });
      }
      const [entry] = await scan(["ccache"]);
      expect(entry).toMatchObject({ verdict: "ask", bytes: { precision: "upper-bound" } });
      const gained = free(entry!, { HOME: home });
      expect(gained).toBeGreaterThan(250_000);
      expect(gained).toBeLessThanOrEqual(entry!.bytes.frees);
    },
  );
});
