import { spawn } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { runSources } from "../src/sources.ts";
import { fleetjobsMirrors } from "../src/sources/fleetjobs-mirrors.ts";

const DAY = 24 * 60 * 60 * 1000;
let home: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "whatfrees-mirrors-")));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** A mirror of the checkout at `root`, last used `days` ago. */
function mirror(root: string, days: number, marker = true): string {
  const path = join(home, "overflow/mirror", root);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "package.json"), "{}\n");
  const when = new Date(Date.now() - days * DAY);
  if (marker) {
    writeFileSync(join(path, ".fleetjobs-mirror-used"), "");
    utimesSync(join(path, ".fleetjobs-mirror-used"), when, when);
  } else utimesSync(path, when, when);
  return path;
}

async function scan() {
  const report = await runSources([fleetjobsMirrors], {
    budgetMs: Infinity,
    platform: process.platform === "darwin" ? "darwin" : "linux",
    home,
    env: {},
    workers: 0,
  });
  return report.entries
    .map((e) => [e.path!.slice(home.length + 1), e.verdict, e.command])
    .sort(([a], [b]) => a!.localeCompare(b!));
}

describe("fleetjobs-mirrors", () => {
  it("finds marked mirrors even below prefixes that contain incidental files", async () => {
    mirror("home/maxi/onmax/fleetjobs", 5);
    mirror("tmp/judge-1", 5, false);
    mirror("tmp/recent", 1);
    const incidental = join(home, "overflow/mirror/tmp/.DS_Store");
    writeFileSync(incidental, "");
    const old = new Date(Date.now() - 5 * DAY);
    utimesSync(join(incidental, ".."), old, old);
    mkdirSync(join(home, "overflow/mirror/tmp/empty"), { recursive: true });
    expect(await scan()).toEqual([
      [
        "overflow/mirror/home/maxi/onmax/fleetjobs",
        "safe",
        `rm -rf -- ${home}/overflow/mirror/home/maxi/onmax/fleetjobs`,
      ],
      ["overflow/mirror/tmp/recent", "live", `rm -rf -- ${home}/overflow/mirror/tmp/recent`],
    ]);
  });

  it.skipIf(process.getuid?.() === 0)(
    "keeps readable mirrors beside an inaccessible branch",
    async () => {
      const inaccessible = mirror("tmp/inaccessible", 5);
      mirror("tmp/readable", 5);
      chmodSync(inaccessible, 0o000);
      try {
        expect(await scan()).toEqual([
          [
            "overflow/mirror/tmp/readable",
            "safe",
            `rm -rf -- ${home}/overflow/mirror/tmp/readable`,
          ],
        ]);
      } finally {
        chmodSync(inaccessible, 0o700);
      }
    },
  );

  it("keeps a mirror a process works inside, however long ago a job used it", async () => {
    const busy = mirror("tmp/busy", 9);
    mirror("tmp/idle", 9);
    const child = spawn("sleep", ["30"], { cwd: busy });
    try {
      expect((await scan()).map(([path, verdict]) => [path, verdict])).toEqual([
        ["overflow/mirror/tmp/busy", "live"],
        ["overflow/mirror/tmp/idle", "safe"],
      ]);
    } finally {
      child.kill();
    }
  });
});
