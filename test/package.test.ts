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
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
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
    symlinkSync(join(root, "node_modules"), join(unpacked, "package/node_modules"));
    // npm pack alone takes over 10 s on a loaded machine.
  }, 60_000);
  afterAll(() => rmSync(unpacked, { recursive: true, force: true }));

  it("holds the build", () => {
    // Not recursive from the root: that walks the linked node_modules.
    const files = readdirSync(join(unpacked, "package/dist")).map((name) => `dist/${name}`);
    expect(files).toEqual(expect.arrayContaining(["dist/index.mjs", "dist/index.d.mts"]));
  });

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
      const cacheFile = join(cache, "whatfrees/records-v3.json");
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
