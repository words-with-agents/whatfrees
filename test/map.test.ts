// Needs `pnpm build` first: it runs the built bin as an agent would.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { MapReport, Report } from "../src/schema.ts";
import { emptyMachine } from "./fixture.ts";

const cli = join(import.meta.dirname, "../dist/cli.mjs");
const home = mkdtempSync(join(realpathSync(tmpdir()), "whatfrees-map-"));
const mirror = join(home, "overflow/mirror");
const npmCache = join(home, ".npm/_cacache");
const MB = 1024 ** 2;

function run(...args: string[]): string {
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env: emptyMachine(home),
  });
  expect(status, stderr + stdout).toBe(0);
  return stdout;
}

beforeAll(() => {
  mkdirSync(join(mirror, "a"), { recursive: true });
  mkdirSync(join(mirror, "b"), { recursive: true });
  mkdirSync(join(mirror, "c"), { recursive: true });
  mkdirSync(npmCache, { recursive: true });
  // No folder in `mirror` holds over half of it, so the map lists them and stops there.
  writeFileSync(join(mirror, "a/one"), "a".repeat(1.5 * MB));
  writeFileSync(join(mirror, "a/two"), "a".repeat(1.5 * MB));
  writeFileSync(join(mirror, "b/blob"), "b".repeat(2 * MB));
  writeFileSync(join(mirror, "c/blob"), "c".repeat(2 * MB));
  writeFileSync(join(npmCache, "blob"), "n".repeat(8 * MB));
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("whatfrees map", () => {
  it("lists the largest folder no source owns", () => {
    const map = JSON.parse(
      run("map", home, "--only", "npm", "--min", "1MB", "--json"),
    ) as MapReport;
    expect(map.schema).toBe("whatfrees/map@1");
    expect(map.explained).toBeGreaterThanOrEqual(8 * MB);
    expect(map.rows[0]).toMatchObject({ path: join(home, "overflow"), kind: "folder", depth: 0 });
    expect(map.rows[1]).toMatchObject({ path: mirror, kind: "folder", depth: 1 });
    expect(map.rows[2]).toMatchObject({ path: join(mirror, "a"), kind: "folder", depth: 2 });
    expect(map.rows.filter((row) => row.depth === 3)).toEqual([]);
    expect(map.rows.find((row) => row.path.startsWith(npmCache))).toBeUndefined();
    expect(map.mapped).toBeGreaterThanOrEqual(7 * MB);
    expect(map.mapped).toBeLessThan(8 * MB);
    expect(map.unreadable.bytes).toBeNull();
  });

  it("replays a map under a day old", () => {
    run("map", home, "--only", "npm", "--min", "1MB");
    const report = JSON.parse(run("--only", "npm", "--json")) as Report;
    const disk = report.unexplained.find((d) => d.largest !== undefined);
    expect(disk?.largest?.[0]?.path).toBe(mirror);
    expect(Date.now() - Date.parse(disk!.mappedAt!)).toBeLessThan(60_000);
    expect(report.next.map((step) => step.command)).not.toContain(`whatfrees map ${disk!.path}`);
    const text = run("--only", "npm");
    expect(text).toContain("Largest outside every entry, mapped less than a minute ago:");
    expect(text).toContain(`  7.0 MB ${mirror}\n`);
  });
});
