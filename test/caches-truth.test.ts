// The promise of an entry is bytes: what whatfrees says deleting frees must be what the file system gets back.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, it } from "vite-plus/test";
import { diskUsage } from "../src/measure.ts";
import { makeScratch } from "./scratch.ts";
import { runSources, sources } from "../src/sources.ts";

// A file system of its own gives exact block counts; a disk with other writers moves the delta.
const volume = makeScratch();
const scratch = volume.dir;
let base: string;
beforeEach(() => {
  base = mkdtempSync(join(scratch, "truth-"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));
afterAll(() => volume.dispose(), 120_000);

it("npm: reported frees matches the disk usage of the cache that npm removes", async () => {
  const home = join(base, "home");
  const cache = join(home, ".npm");
  const override = join(base, "other npm cache");
  const pkg = join(base, "pkg");
  mkdirSync(home);
  mkdirSync(pkg);
  // A package with a payload that doesn't compress to nothing, so the cache holds real blocks.
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "tiny", version: "1.0.0" }));
  writeFileSync(join(pkg, "blob.bin"), randomBytes(200_000));
  const env = {
    ...process.env,
    HOME: home,
    npm_config_cache: override,
    npm_config_update_notifier: "false",
  };
  const tarball = execFileSync("npm", ["pack", "--silent", "--pack-destination", base], {
    cwd: pkg,
    env,
    encoding: "utf8",
  }).trim();
  for (const root of [cache, override]) {
    execFileSync("npm", ["cache", "add", join(base, tarball), "--cache", root], {
      env,
      stdio: "ignore",
    });
    mkdirSync(join(root, "_npx"));
    writeFileSync(join(root, "_npx/payload"), randomBytes(300_000));
  }

  const npm = sources.filter((s) => s.id === "npm");
  const report = await runSources(npm, {
    budgetMs: Infinity,
    platform: process.platform === "darwin" ? "darwin" : "linux",
    home,
    env: { PATH: process.env.PATH, npm_config_cache: override },
    workers: 0,
  });
  expect(new Set(report.entries.map((entry) => entry.path))).toEqual(
    new Set([join(cache, "_cacache"), join(override, "_cacache")]),
  );
  const selected = report.entries.find(({ path }) => path === join(cache, "_cacache"))!;
  const reported = selected.bytes.frees;
  expect(reported).toBeGreaterThan(100_000);

  // Measure only the subtree npm removes: volume free space also moves with other writers.
  const usage = execFileSync("du", ["-sk", selected.path!], { encoding: "utf8" });
  const allocated = Number(usage.split(/\s+/, 1)[0]) * 1024;
  expect(Math.abs(allocated - reported)).toBeLessThan(1024);
  execFileSync("sh", ["-c", selected.command], { env, stdio: "ignore" });
  expect(existsSync(join(cache, "_cacache"))).toBe(false);
  expect(existsSync(join(override, "_cacache"))).toBe(true);
  expect(existsSync(join(cache, "_npx/payload"))).toBe(true);
  expect(existsSync(join(override, "_npx/payload"))).toBe(true);
});

it("pnpm: the frees whatfrees reports is what `pnpm store prune` gives back", async () => {
  const root = join(base, "pnpm");
  const store = join(root, "store");
  const project = join(root, "project");
  const pkg = join(root, "pkg");
  mkdirSync(pkg, { recursive: true });
  mkdirSync(join(root, "home"));
  mkdirSync(join(root, "tmp"));
  mkdirSync(project);
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "tiny", version: "1.0.0" }));
  writeFileSync(join(pkg, "blob.bin"), randomBytes(200_000));
  const tarball = execFileSync("npm", ["pack", "--silent", "--pack-destination", root], {
    cwd: pkg,
    env: { ...process.env, npm_config_cache: join(root, "npm-cache") },
    encoding: "utf8",
  }).trim();
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ name: "project", dependencies: { tiny: `file:../${tarball}` } }),
  );
  const env = {
    ...process.env,
    HOME: join(root, "home"),
    TMPDIR: join(root, "tmp"),
    // pnpm's caches stay in the fixture; Corepack keeps reading the pnpm it already has.
    COREPACK_HOME:
      process.env.COREPACK_HOME ??
      join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "node/corepack"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_STATE_HOME: join(root, "state"),
    XDG_CONFIG_HOME: join(root, "config"),
  };
  // From the repository, so Corepack runs the pnpm in its packageManager field.
  const repo = join(import.meta.dirname, "..");
  execFileSync("pnpm", ["--dir", project, "install", "--store-dir", store], {
    cwd: repo,
    env,
    stdio: "ignore",
  });
  // Once the project is gone, its files in the store have one link left: prune removes them.
  rmSync(project, { recursive: true });

  const report = await runSources(
    sources.filter((s) => s.id === "pnpm-store"),
    {
      budgetMs: Infinity,
      platform: process.platform === "darwin" ? "darwin" : "linux",
      home: join(root, "home"),
      env: { npm_config_store_dir: store, XDG_DATA_HOME: join(root, "data") },
      workers: 0,
    },
  );
  expect(report.entries).toHaveLength(1);
  const [entry] = report.entries;
  const reported = entry!.bytes.frees;
  expect(reported).toBeGreaterThan(190_000);

  const before = diskUsage(root).free;
  execFileSync("sh", ["-c", entry!.command], { cwd: repo, env, stdio: "ignore" });
  const gained = diskUsage(root).free - before;
  expect(Math.abs(gained - reported)).toBeLessThanOrEqual(Math.max(reported * 0.01, 64 * 1024));
}, 120_000);
