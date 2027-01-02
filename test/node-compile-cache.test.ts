import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { runSources } from "../src/sources.ts";
import { nodeCompileCache } from "../src/sources/node-compile-cache.ts";
import { tmp } from "../src/sources/tmp.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "whatfrees-node-compile-cache-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const HOUR = 60 * 60;
let temp: string;
let counter = 0;
beforeEach(() => {
  temp = join(base, `temp${counter++}`);
  mkdirSync(temp);
});

function ageHours(hours: number, ...paths: string[]): void {
  const time = Date.now() / 1000 - hours * HOUR;
  for (const path of paths) utimesSync(path, time, time);
}

function cacheChild(root: string, name: string, hours: number): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "entry.cache");
  writeFileSync(file, "x".repeat(4096));
  ageHours(hours, file, dir);
  return dir;
}

async function scan(env: Record<string, string>) {
  const report = await runSources([nodeCompileCache, tmp], {
    budgetMs: Infinity,
    platform: process.platform === "darwin" ? "darwin" : "linux",
    home: base,
    env,
    workers: 0,
  });
  return report.entries
    .filter((entry) => entry.path?.startsWith(temp))
    .sort((a, b) => (a.path ?? "").localeCompare(b.path ?? ""));
}

describe("node-compile-cache", () => {
  it("marks idle version folders safe and recent ones ask", async () => {
    const root = join(temp, "node-compile-cache");
    const idle = cacheChild(root, "v22.14.0-x64-11111111-1000", 48);
    const active = cacheChild(root, "v24.21.0-x64-22222222-1000", 1);
    cacheChild(root, "backup", 48);
    writeFileSync(join(root, "stray-file"), "x");
    symlinkSync(idle, join(root, "alias"));

    const entries = await scan({ TMPDIR: temp });
    expect(entries).toMatchObject([
      {
        what: "Node compile cache v22.14.0-x64-11111111-1000",
        path: idle,
        verdict: "safe",
        command: `rm -rf -- ${idle}`,
      },
      {
        what: "Node compile cache v24.21.0-x64-22222222-1000",
        path: active,
        verdict: "ask",
        command: `rm -rf -- ${active}`,
      },
    ]);
  });

  it("marks a cache folder live while a process works in it", async () => {
    const root = join(temp, "node-compile-cache");
    const busy = cacheChild(root, "v22.14.0-x64-abcdef01", 48);
    const child = spawn("sleep", ["30"], { cwd: busy, stdio: "ignore" });
    try {
      await once(child, "spawn");
      const entries = await scan({ TMPDIR: temp });
      expect(entries).toMatchObject([{ path: busy, verdict: "live" }]);
    } finally {
      if (child.kill()) await once(child, "exit");
    }
  });

  it("reports NODE_COMPILE_CACHE as ask and avoids duplicating the default folder", async () => {
    const root = join(temp, "node-compile-cache");
    const idle = cacheChild(root, "v22.14.0-x64-11111111-1000", 48);
    const sameEntries = await scan({ TMPDIR: temp, NODE_COMPILE_CACHE: root });
    expect(sameEntries.map((entry) => [entry.path, entry.verdict])).toEqual([[idle, "safe"]]);

    const custom = join(temp, "custom-ncc");
    cacheChild(custom, "v24.21.0-x64-33333333-1000", 96);
    ageHours(96, custom);

    const customEntries = await scan({ TMPDIR: temp, NODE_COMPILE_CACHE: custom });
    expect(customEntries.map((entry) => [entry.path, entry.verdict, entry.command])).toEqual([
      [custom, "ask", `rm -rf -- ${custom}`],
      [idle, "safe", `rm -rf -- ${idle}`],
    ]);
  });

  it("reports nothing when no compile cache exists", async () => {
    expect(await scan({ TMPDIR: temp })).toEqual([]);
  });
});
