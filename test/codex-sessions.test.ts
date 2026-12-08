// Codex's session folders: months before last month are offered, the last two stay.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { runSources, sources } from "../src/sources.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "whatfrees-codex-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));

let counter = 0;
let home: string;
beforeEach(() => {
  home = join(base, `home${counter++}`);
  mkdirSync(home);
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 8) });
});
afterEach(() => vi.useRealTimers());

function session(codex: string, month: string): void {
  mkdirSync(join(codex, "sessions", month, "08"), { recursive: true });
  writeFileSync(join(codex, "sessions", month, "08", "rollout.jsonl"), "x".repeat(4096));
}

async function scan(env: Record<string, string> = {}) {
  const run = await runSources(
    sources.filter((source) => source.id === "codex-sessions"),
    { budgetMs: Infinity, platform: "linux", home, env, workers: 0 },
  );
  expect(run.skipped).toEqual([]);
  return run.entries;
}

describe("codex-sessions", () => {
  it("offers one entry per month before last month, and keeps this month and last", async () => {
    const codex = join(home, ".codex");
    for (const month of ["2025/12", "2026/08", "2026/10", "2026/11", "2026/12"])
      session(codex, month);
    mkdirSync(join(codex, "sessions", "2026", "notes"));
    const entries = (await scan()).sort((a, b) => a.path!.localeCompare(b.path!));
    expect(entries.map((entry) => [entry.path, entry.verdict, entry.command])).toEqual([
      [join(codex, "sessions/2025/12"), "ask", `rm -rf -- ${join(codex, "sessions/2025/12")}`],
      [join(codex, "sessions/2026/08"), "ask", `rm -rf -- ${join(codex, "sessions/2026/08")}`],
      [join(codex, "sessions/2026/10"), "ask", `rm -rf -- ${join(codex, "sessions/2026/10")}`],
    ]);
    expect(entries[0]).toMatchObject({
      what: "Codex sessions of 2025-12",
      evidence: expect.arrayContaining([expect.stringContaining("`codex resume`")]),
    });
  });

  it("reads CODEX_HOME when it is set", async () => {
    const codex = join(base, `elsewhere${counter}`);
    session(codex, "2026/01");
    expect((await scan({ CODEX_HOME: codex })).map((entry) => entry.path)).toEqual([
      join(codex, "sessions/2026/01"),
    ]);
  });
});
