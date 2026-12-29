import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  renameSync,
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
  for (const v of ["0.172.0", "0.173.0"]) write(join(codex, "releases", v, "codex"));
  symlinkSync(join(codex, "releases/0.173.0"), join(codex, "current"));
  const claude = join(home, ".local/share/claude/versions");
  for (const v of ["2.1.335", "2.1.336"]) write(join(claude, v));
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  symlinkSync(join(claude, "2.1.336"), join(home, ".local/bin/claude"));
  const cursorAgent = join(home, ".local/share/cursor-agent/versions");
  for (const v of ["2026.10.01-1111111", "2026.11.22-e9042b2"])
    write(join(cursorAgent, v, "cursor-agent"));
  symlinkSync(
    join(cursorAgent, "2026.11.22-e9042b2/cursor-agent"),
    join(home, ".local/bin/cursor-agent"),
  );
}

describe("agent-versions", () => {
  it("finds the versions an agent's updater left behind, one by one", async () => {
    installAll();
    expect(await scan()).toEqual([
      [".codex/packages/standalone/releases/0.172.0", "safe"],
      [".local/share/claude/versions/2.1.335", "safe"],
      [".local/share/cursor-agent/versions/2026.10.01-1111111", "safe"],
      [".t3/runtime/versions/0.1.12-nightly.1.1", "safe"],
    ]);
  });

  it("keeps Cursor Agent via the agent alias and asks when neither symlink points inside", async () => {
    const cursorAgent = join(home, ".local/share/cursor-agent/versions");
    for (const v of ["2026.10.01-1111111", "2026.11.22-e9042b2"])
      write(join(cursorAgent, v, "cursor-agent"));
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    write(join(home, "other-agent"));
    symlinkSync(join(home, "other-agent"), join(home, ".local/bin/agent"));
    expect(await scan()).toEqual([
      [".local/share/cursor-agent/versions/2026.10.01-1111111", "ask"],
      [".local/share/cursor-agent/versions/2026.11.22-e9042b2", "ask"],
    ]);
    rmSync(join(home, ".local/bin/agent"));
    symlinkSync(
      join(cursorAgent, "2026.11.22-e9042b2/cursor-agent"),
      join(home, ".local/bin/agent"),
    );
    expect(await scan()).toEqual([
      [".local/share/cursor-agent/versions/2026.10.01-1111111", "safe"],
    ]);
  });

  it.skipIf(process.platform !== "linux")(
    "keeps the active version, the update's, any newer one, and a version a process runs from",
    async () => {
      installAll();
      const cursor = join(home, ".local/share/cursor-agent");
      const disk = join(home, "other-disk");
      renameSync(cursor, disk);
      symlinkSync(disk, cursor);
      const old = join(home, ".t3/runtime/versions/0.1.12-nightly.1.1/t3");
      copyFileSync(process.execPath, old);
      const child = spawn(old, ["-e", "setInterval(() => {}, 1000)"], {
        cwd: join(cursor, "versions/2026.10.01-1111111"),
        stdio: "ignore",
      });
      try {
        await once(child, "spawn");
        expect(readlinkSync(`/proc/${child.pid}/exe`)).toBe(old);
        expect(await scan()).toEqual([
          [".codex/packages/standalone/releases/0.172.0", "safe"],
          [".local/share/claude/versions/2.1.335", "safe"],
          [".local/share/cursor-agent/versions/2026.10.01-1111111", "live"],
          [".t3/runtime/versions/0.1.12-nightly.1.1", "live"],
        ]);
      } finally {
        if (child.kill()) await once(child, "exit");
      }
    },
  );
});
