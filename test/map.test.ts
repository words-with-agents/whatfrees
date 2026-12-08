// Needs `pnpm build` first: it runs the built bin as an agent would.
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { mounts } from "../src/mounts.ts";
import type { MapReport, Report } from "../src/schema.ts";
import { emptyMachine } from "./fixture.ts";

const cli = join(import.meta.dirname, "../dist/cli.mjs");
const home = mkdtempSync(join(realpathSync(tmpdir()), "whatfrees-map-"));
const mirror = join(home, "overflow/mirror");
const npmCache = join(home, ".npm/_cacache");
const MB = 1024 ** 2;
const layout = await mounts(process.platform);
const mappedHome = layout.canonical(home, statSync(home).dev);

function run(...args: string[]): string {
  const { error, status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env: emptyMachine(home),
  });
  expect(error).toBeUndefined();
  expect(status, stderr + stdout).toBe(0);
  return stdout;
}

beforeAll(() => {
  mkdirSync(join(mirror, "a"), { recursive: true });
  mkdirSync(join(mirror, "b"), { recursive: true });
  mkdirSync(join(mirror, "c"), { recursive: true });
  mkdirSync(join(npmCache, "nested"), { recursive: true });
  // No folder in `mirror` holds over half of it, so the map lists them and stops there.
  writeFileSync(join(mirror, "a/one"), "a".repeat(1.5 * MB));
  writeFileSync(join(mirror, "a/two"), "a".repeat(1.5 * MB));
  writeFileSync(join(mirror, "b/blob"), "b".repeat(2 * MB));
  writeFileSync(join(mirror, "c/blob"), "c".repeat(2 * MB));
  writeFileSync(join(npmCache, "nested/blob"), "n".repeat(8 * MB));
  symlinkSync(join(home, ".npm"), join(home, "npm-link"));
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("whatfrees map", () => {
  it("lists the largest folder no source owns", () => {
    const map = JSON.parse(
      run("map", home, "--only", "npm", "--min", "1MB", "--json"),
    ) as MapReport;
    expect(map.schema).toBe("whatfrees/map@1");
    expect(map.explained).toBeGreaterThanOrEqual(8 * MB);
    expect(map.rows[0]).toMatchObject({
      path: join(mappedHome, "overflow"),
      kind: "folder",
      depth: 0,
    });
    expect(map.rows[1]).toMatchObject({
      path: join(mappedHome, "overflow/mirror"),
      kind: "folder",
      depth: 1,
    });
    expect(map.rows[2]).toMatchObject({
      path: join(mappedHome, "overflow/mirror/a"),
      kind: "folder",
      depth: 2,
    });
    expect(map.rows.filter((row) => row.depth === 3)).toEqual([]);
    expect(
      map.rows.find((row) => row.path.startsWith(join(mappedHome, ".npm/_cacache"))),
    ).toBeUndefined();
    expect(map.mapped).toBeGreaterThanOrEqual(7 * MB);
    expect(map.mapped).toBeLessThan(8 * MB);
    expect(map.unreadable.bytes).toBeNull();
  });

  it("does not replay a subtree as a whole disk", () => {
    run("map", home, "--only", "npm", "--min", "1MB");
    const report = JSON.parse(run("--only", "npm", "--json")) as Report;
    expect(report.unexplained.every((disk) => disk.mappedAt === undefined)).toBe(true);
  });

  it.each([npmCache, join(npmCache, "nested"), join(home, "npm-link/_cacache")])(
    "excludes an owned map root: %s",
    (path) => {
      const map = JSON.parse(run("map", path, "--only", "npm", "--json")) as MapReport;
      expect(map.rows).toEqual([]);
      expect(map.mapped).toBe(0);
    },
  );

  it("leaves Ollama layers to the map instead of attributing them to manifests", () => {
    const models = join(home, ".ollama/models");
    const manifests = join(models, "manifests/registry.ollama.ai/library/model");
    const blobs = join(models, "blobs");
    mkdirSync(manifests, { recursive: true });
    mkdirSync(blobs, { recursive: true });
    const layer = { digest: "sha256:example", size: 2 * MB };
    for (const tag of ["one", "two"])
      writeFileSync(join(manifests, tag), JSON.stringify({ layers: [layer] }));
    writeFileSync(join(blobs, "sha256-example"), "m".repeat(layer.size));
    const report = JSON.parse(run("--only", "ollama", "--all", "--json")) as Report;
    expect(report.entries.filter((entry) => entry.path?.startsWith(manifests))).toHaveLength(2);
    expect(report.unexplained.every((disk) => disk.explained === 0)).toBe(true);
    const map = JSON.parse(
      run("map", models, "--only", "ollama", "--min", "1MB", "--json"),
    ) as MapReport;
    expect(map.explained).toBe(0);
    expect(map.rows).toContainEqual(
      expect.objectContaining({ path: join(mappedHome, ".ollama/models/blobs/sha256-example") }),
    );
  });
});
