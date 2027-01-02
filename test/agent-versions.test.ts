import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { runSources } from "../src/sources.ts";
import { agentVersions } from "../src/sources/agent-versions.ts";

let home: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "whatfrees-versions-")));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function write(path: string, data = "x") {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, data);
}

async function scan(env: Record<string, string> = {}) {
  const report = await runSources([agentVersions], {
    budgetMs: Infinity,
    platform: process.platform === "darwin" ? "darwin" : "linux",
    home,
    env,
    workers: 0,
  });
  return report.entries
    .map((e) => [e.path!.slice(home.length + 1), e.verdict] as const)
    .sort(([a], [b]) => a.localeCompare(b));
}

function installAll() {
  const t3 = ".t3/runtime/versions";
  for (const v of [
    "0.1.12-nightly.1.1",
    "0.1.14-nightly.2.5",
    "0.1.14-nightly.3.9",
    "0.1.15-nightly.4.1",
    "0.1.14",
  ])
    write(join(home, t3, v, "t3"));
  write(
    join(home, ".t3/runtime/service-state.json"),
    JSON.stringify({
      activeVersion: "0.1.14-nightly.3.9",
      update: { fromVersion: "0.1.14-nightly.2.5", targetVersion: "0.1.14-nightly.3.9" },
    }),
  );
  const codex = join(home, ".codex/packages/standalone");
  for (const v of ["0.172.0", "0.173.0", "0.174.0"]) write(join(codex, "releases", v, "codex"));
  symlinkSync(join(codex, "releases/0.173.0"), join(codex, "current"));
  const claude = join(home, ".local/share/claude/versions");
  for (const v of ["2.1.335", "2.1.336", "2.1.337"]) write(join(claude, v));
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  symlinkSync(join(claude, "2.1.336"), join(home, ".local/bin/claude"));
}

describe("agent-versions", () => {
  it("finds the versions an agent's updater left behind, one by one", async () => {
    installAll();
    expect(await scan()).toEqual([
      [".codex/packages/standalone/releases/0.172.0", "safe"],
      [".local/share/claude/versions/2.1.335", "safe"],
      [".t3/runtime/versions/0.1.12-nightly.1.1", "safe"],
    ]);
  });

  it("compares Codex releases for the same platform numerically", async () => {
    const codex = join(home, ".codex/packages/standalone");
    const release = (minor: number) => `0.${minor}.0-x86_64-unknown-linux-musl`;
    for (const minor of [9, 10, 11]) write(join(codex, "releases", release(minor), "codex"));
    symlinkSync(join(codex, "releases", release(10)), join(codex, "current"));
    expect(await scan()).toEqual([[`.codex/packages/standalone/releases/${release(9)}`, "safe"]]);
  });

  it("asks when Claude Code points at a wrapper outside its versions", async () => {
    write(join(home, ".local/share/claude/versions/2.1.335"));
    write(join(home, ".local/bin/wrapper"));
    symlinkSync("wrapper", join(home, ".local/bin/claude"));
    expect(await scan()).toEqual([[".local/share/claude/versions/2.1.335", "ask"]]);
  });

  it.skipIf(process.platform !== "linux")(
    "keeps the active version, the update's, any newer one, and a version a process runs from",
    async () => {
      installAll();
      const old = join(home, ".t3/runtime/versions/0.1.12-nightly.1.1/t3");
      copyFileSync(process.execPath, old);
      const child = spawn(old, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      });
      try {
        await once(child, "spawn");
        expect(readlinkSync(`/proc/${child.pid}/exe`)).toBe(old);
        expect(await scan()).toEqual([
          [".codex/packages/standalone/releases/0.172.0", "safe"],
          [".local/share/claude/versions/2.1.335", "safe"],
          [".t3/runtime/versions/0.1.12-nightly.1.1", "live"],
        ]);
      } finally {
        if (child.kill()) await once(child, "exit");
      }
    },
  );
});
