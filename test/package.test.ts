// Needs `pnpm build` first: it checks the package as npm would publish it.
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { emptyMachine, exampleSource, fingerprint, makeDisk, WHOLE_TREE } from "./fixture.ts";

const root = join(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, unknown>;
const specifiers = Object.keys(pkg.exports as Record<string, unknown>)
  .filter((key) => key !== "./package.json")
  .map((key) => `${pkg.name as string}${key.slice(1)}`);

describe("the packed package", () => {
  let unpacked: string;

  beforeAll(() => {
    unpacked = mkdtempSync(join(tmpdir(), "whatfrees-pack-"));
    // The tarball is found on disk: some npm versions print notices before --json output.
    execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", unpacked], {
      cwd: root,
      stdio: "ignore",
    });
    const [tarball] = readdirSync(unpacked).filter((name) => name.endsWith(".tgz"));
    execFileSync("tar", ["-xzf", join(unpacked, tarball!), "-C", unpacked]);
    const modules = join(unpacked, "package/node_modules");
    mkdirSync(modules);
    symlinkSync(join(root, "node_modules/readerly"), join(modules, "readerly"));
    // npm pack alone takes over 10 s on a loaded machine.
  }, 60_000);
  afterAll(() => rmSync(unpacked, { recursive: true, force: true }));

  it("holds the build", () => {
    // Not recursive from the root: that walks the linked node_modules.
    const files = readdirSync(join(unpacked, "package/dist")).map((name) => `dist/${name}`);
    expect(files).toEqual(expect.arrayContaining(["dist/index.mjs", "dist/index.d.mts"]));
  });

  it("reads SQLite threads with only runtime dependencies installed", () => {
    const reader = `
      import { DatabaseSync } from "node:sqlite";
      import { hostSites, readHostThreads } from "./dist/sources/agent-roots.mjs";
      const database = process.argv[1];
      const db = new DatabaseSync(database);
      db.exec("create table orchestration_v2_projection_threads (thread_id text, title text, archived_at text, deleted_at text, payload_json text)");
      db.close();
      const sites = [{ ...hostSites(process.cwd())[0], database }];
      const threads = await readHostThreads(sites, Infinity);
      if (threads?.size !== 0) throw new Error("Could not read the empty thread database");
    `;
    execFileSync(
      process.execPath,
      ["--input-type=module", "-e", reader, join(unpacked, "state.db")],
      {
        cwd: join(unpacked, "package"),
      },
    );
  });

  it.each(["fifo", "slow-open"])(
    "returns despite %s cache access and a stalled disk query",
    (mode) => {
      const home = join(unpacked, `blocked-home-${mode}`);
      const cache = join(unpacked, `blocked-cache-${mode}`);
      mkdirSync(home);
      mkdirSync(join(cache, "whatfrees"), { recursive: true });
      if (mode === "fifo") execFileSync("mkfifo", [join(cache, "whatfrees", "records-v4.json")]);
      const preload = join(unpacked, `slow-disk-${mode}.cjs`);
      writeFileSync(
        preload,
        `
      const fs = require('node:fs');
      const open = fs.promises.open;
      if (${mode === "slow-open"}) fs.promises.open = (file, ...args) => file.endsWith('records-v4.json')
        ? new Promise(() => {}) : open(file, ...args);
      fs.promises.statfs = () => new Promise(() => {});
      fs.statfsSync = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
      for (const name of ['existsSync', 'statSync', 'lstatSync', 'accessSync']) {
        const sync = fs[name];
        fs[name] = (file, ...args) => String(file).endsWith('records-v4.json')
          ? Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000) : sync(file, ...args);
      }
      require('node:module').syncBuiltinESMExports();
    `,
      );
      const bin = join(unpacked, "package/dist/cli.mjs");
      const out = execFileSync(
        process.execPath,
        ["--require", preload, bin, "--only", "docker", "--json", "--budget", "0.1"],
        {
          encoding: "utf8",
          env: { ...emptyMachine(home), XDG_CACHE_HOME: cache },
          timeout: 2400,
        },
      );
      expect(JSON.parse(out)).toMatchObject({ disk: [], partial: true });
    },
  );

  it("exits with its code while a read in the thread pool and one in a worker thread never return", () => {
    const home = join(unpacked, "stuck-home");
    const fifo = join(unpacked, "never-written");
    mkdirSync(home);
    execFileSync("mkfifo", [fifo]);
    // Opening a FIFO nobody writes to blocks inside the kernel until the process is gone.
    const preload = join(unpacked, "stuck-reads.cjs");
    writeFileSync(
      preload,
      `
      const { isMainThread, Worker } = require('node:worker_threads');
      if (isMainThread) {
        require('node:fs').promises.open(${JSON.stringify(fifo)}).catch(() => {});
        new Worker("require('node:fs').openSync(" + JSON.stringify(${JSON.stringify(fifo)}) + ")", { eval: true });
      }
    `,
    );
    const bin = join(unpacked, "package/dist/cli.mjs");
    const run = (...args: string[]) =>
      spawnSync(process.execPath, ["--require", preload, bin, ...args], {
        encoding: "utf8",
        env: { ...emptyMachine(home), XDG_CACHE_HOME: join(unpacked, "stuck-cache") },
        timeout: 2400,
      });
    const report = run("--only", "docker", "--json", "--budget", "0.1");
    expect(report.status).toBe(0);
    expect(JSON.parse(report.stdout)).toMatchObject({ entries: [] });
    expect(run("--only", "no-such-source").status).toBe(2);
  });

  it.each(["expired", "late", "accepted"])(
    "does not block on a %s cache write",
    async (mode) => {
      const cache = join(unpacked, `write-cache-${mode}`);
      const records = join(cache, "whatfrees", "records-v4.json");
      const handled = join(cache, "handled");
      const preload = join(unpacked, `write-${mode}.cjs`);
      mkdirSync(cache);
      writeFileSync(
        preload,
        `
      const fs = require('node:fs');
      const stall = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      const write = fs.writeFileSync;
      const mode = ${JSON.stringify(mode)};
      if (!process.send) fs.writeFileSync = () => stall(3400);
      if (process.send && mode === 'late') process.prependListener('message', (message) => {
        if (message.type !== 'write') return;
        stall(1600);
        process.on('exit', () => write(${JSON.stringify(handled)}, 'handled'));
      });
      if (process.send && mode === 'accepted') fs.writeFileSync = (...args) => {
        stall(3200);
        return write(...args);
      };
      require('node:module').syncBuiltinESMExports();
    `,
      );
      const entry = pathToFileURL(join(unpacked, "package/dist/index.mjs")).href;
      const out = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
      import { scan } from ${JSON.stringify(entry)};
      const report = await scan({
        budget: ${mode === "expired" ? "0.001, startedAt: performance.now() - 10" : "0.5"},
        sources: [{ id: 'fixture', platforms: [process.platform], detect: () => true, entries: () => [{
          key: 'entry', what: 'fixture', verdict: 'ask', command: ['whatfrees', 'check', '/tmp'],
          bytes: { frees: 1, apparent: 1, shared: 0, precision: 'exact' },
        }] }],
      });
      console.log(JSON.stringify(report.entries));
    `,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
            XDG_CACHE_HOME: cache,
          },
          timeout: 2400,
        },
      );
      expect(JSON.parse(out)).toMatchObject([{ id: "fixture:entry" }]);
      // The report doesn't wait for the write, and the child still finishes one it was given.
      if (mode === "expired") expect(existsSync(records)).toBe(false);
      else {
        if (mode === "late")
          await vi.waitFor(() => expect(existsSync(handled)).toBe(true), { timeout: 2400 });
        await vi.waitFor(() => expect(existsSync(records)).toBe(true), { timeout: 4300 });
        expect(readFileSync(records, "utf8")).toContain("fixture:entry");
      }
    },
    8000,
  );

  it("rejects an orphan under a safe-only cleanup guard without changing plain check", () => {
    const home = join(unpacked, "guard-home");
    const worktrees = join(home, ".codex", "worktrees");
    mkdirSync(worktrees, { recursive: true });
    const orphan = join(worktrees, "old.log");
    writeFileSync(orphan, "keep this");
    const old = Date.now() / 1000 - 40 * 24 * 60 * 60;
    utimesSync(orphan, old, old);
    const bin = join(unpacked, "package/dist/cli.mjs");
    const env = emptyMachine(home);
    const check = (...flags: string[]) =>
      spawnSync(process.execPath, [bin, "check", ...flags, orphan], { encoding: "utf8", env });
    expect(check().status).toBe(0);
    expect(check("--require=orphan").status).toBe(0);
    expect(check("--require=safe").status).toBe(1);
    expect(readFileSync(orphan, "utf8")).toBe("keep this");
  });

  it("deletes, moves and writes nothing it reports on", async () => {
    const base = mkdtempSync(join(tmpdir(), "whatfrees-untouched-"));
    try {
      const disk = makeDisk(base);
      const cache = join(base, "cache");
      const isolated = emptyMachine(disk.home);
      writeFileSync(
        join(isolated.PATH!, "podman"),
        '#!/bin/sh\n: > "$HOME/podman-ran"\necho "[]"\n',
        { mode: 0o755 },
      );
      const env = { ...isolated, XDG_CACHE_HOME: cache };
      const before = fingerprint(disk.home);
      const outside = fingerprint(disk.outside);
      const bin = join(unpacked, "package/dist/cli.mjs");
      for (const args of [
        ["--root", disk.leftovers, "--all", "--min", "0", "--exact"],
        ["--root", disk.leftovers, "--json", "--budget", "0"],
        ["check", join(disk.leftovers, "old-repro")],
        ["sources"],
      ]) {
        const { status, stderr } = spawnSync(process.execPath, [bin, ...args], {
          encoding: "utf8",
          env,
        });
        expect(status === 0 || args[0] === "check", stderr).toBe(true);
      }

      const lib = (await import(
        pathToFileURL(join(unpacked, "package/dist/index.mjs")).href
      )) as typeof import("../src/index.ts");
      const cacheFile = join(cache, "whatfrees/records-v4.json");
      const previous = process.env.XDG_CACHE_HOME;
      process.env.XDG_CACHE_HOME = cache;
      try {
        const directories = await lib.scan({
          sources: [exampleSource(disk.leftovers)],
          exact: true,
        });
        expect(directories.entries).toHaveLength(3);
        const leaves = [exampleSource(join(disk.home, ".cache/tool"))];
        const exact = await lib.scan({ sources: leaves, exact: true });
        expect(exact.entries).toHaveLength(1);
        expect(exact.entries[0]!.cached).toBeUndefined();
        expect(exact.entries[0]!.bytes.measuredAt).toBeUndefined();
        // --exact reads nothing from the cache, but keeps what it measured for the next run.
        expect(existsSync(cacheFile)).toBe(true);
        const warm = await lib.scan({ sources: leaves });
        const {
          cached,
          bytes: { measuredAt, ...bytes },
          ...entry
        } = warm.entries[0]!;
        expect({ ...entry, bytes }).toEqual(exact.entries[0]);
        expect(cached).toBe(true);
        expect(measuredAt).toBeTypeOf("string");
        await lib.check(join(disk.leftovers, "live-repo"));
      } finally {
        if (previous === undefined) delete process.env.XDG_CACHE_HOME;
        else process.env.XDG_CACHE_HOME = previous;
      }

      expect(fingerprint(disk.home)).toEqual(before);
      expect(fingerprint(disk.outside)).toEqual(outside);
      expect(existsSync("pwned")).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 60_000);

  it("starts a bundled app once, with the walker from its own entry", async () => {
    const pkgDir = join(unpacked, "package");
    expect(existsSync(join(pkgDir, "dist/measure/walk-host.mjs"))).toBe(true);
    const app = join(pkgDir, "bundled-app.mjs");
    writeFileSync(
      app,
      `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { scan } from "whatfrees";
const [log, tree] = process.argv.slice(2);
appendFileSync(log, "started\\n");
mkdirSync(tree, { recursive: true });
writeFileSync(tree + "/blob", Buffer.alloc(64 * 1024, 1));
const source = { id: "fixture", platforms: ["linux", "darwin"], detect: () => true,
  entries: () => [{ what: "tree", path: tree, verdict: "ask", command: ["rm", "-rf", "--", tree] }] };
const report = await scan({ sources: [source], cache: false, budget: 5 });
console.log(JSON.stringify(report.entries[0].bytes));
`,
    );
    const { build } = await import("vite-plus");
    // One file holding the app and the library, as an app bundler would emit it.
    await build({
      logLevel: "silent",
      configFile: false,
      root: pkgDir,
      build: {
        ssr: "bundled-app.mjs",
        outDir: "bundled",
        rollupOptions: { output: { codeSplitting: false } },
      },
      ssr: { noExternal: true },
    });
    expect(readdirSync(join(pkgDir, "bundled"))).toEqual(["bundled-app.js"]);
    const log = join(unpacked, "bundled.log");
    const out = execFileSync(
      process.execPath,
      [join(pkgDir, "bundled/bundled-app.js"), log, join(unpacked, "bundled-tree")],
      { encoding: "utf8" },
    );
    expect(readFileSync(log, "utf8")).toBe("started\n");
    expect(JSON.parse(out)).toMatchObject({ precision: WHOLE_TREE });
    expect(JSON.parse(out).frees).toBeGreaterThanOrEqual(64 * 1024);
  }, 60_000);

  it("holds the bin", () => {
    // Not recursive from the root: that walks the linked node_modules.
    const files = readdirSync(join(unpacked, "package/dist")).map((name) => `dist/${name}`);
    expect(files).toContain("dist/cli.mjs");
    expect((pkg.bin as Record<string, string>).whatfrees).toBe("./dist/cli.mjs");
  });
});

it("has readerly as its only runtime dependency", () => {
  expect(Object.keys(pkg.dependencies as object)).toEqual(["readerly"]);
  for (const field of ["peerDependencies", "optionalDependencies"])
    expect(pkg[field], field).toBeUndefined();
});

it("exports the four subpaths", () => {
  expect(Object.keys(pkg.exports as object)).toEqual([
    ".",
    "./measure",
    "./sources",
    "./schema",
    "./package.json",
  ]);
});

it("prints the version", () => {
  const out = execFileSync("node", [join(root, "dist/cli.mjs"), "--version"], { encoding: "utf8" });
  expect(out.trim()).toBe(pkg.version);
});

it("loads every export by self-reference", () => {
  // Node does the loading: Vite may not resolve a package's reference to itself.
  const code = `for (const s of ${JSON.stringify(specifiers)}) await import(s);`;
  execFileSync("node", ["--input-type=module", "-e", code], { cwd: root, stdio: "pipe" });
});

it("keeps the source runner outcome off the public subpath", async () => {
  const sources: unknown = await import("whatfrees/sources");
  expect(sources).toHaveProperty("runSources");
  expect(sources).not.toHaveProperty("runSourcesWithOutcome");
});

it("resolves the types of every export", () => {
  // The probe sits inside the package so `whatfrees/<sub>` resolves through its own exports.
  const dir = mkdtempSync(join(root, ".dist-test-"));
  try {
    const probe = specifiers.map(
      (s, i) => `import type * as M${i} from "${s}";\nexport type T${i} = typeof M${i};`,
    );
    writeFileSync(join(dir, "probe.ts"), probe.join("\n") + "\n");
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          noEmit: true,
          strict: true,
          module: "nodenext",
          moduleResolution: "nodenext",
          target: "esnext",
          types: ["node"],
          typeRoots: [join(root, "node_modules/@types")],
        },
        files: ["probe.ts"],
      }),
    );
    execFileSync(join(root, "node_modules/.bin/tsrs"), ["--noEmit", "-p", dir], { stdio: "pipe" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
