// Codex's session folders: months before last month are offered, compressed when zstd can, and the
// last two stay.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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

  it("only offers compression for regular plain transcripts", async () => {
    const codex = join(home, ".codex");
    const bin = join(home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "zstd"), "");
    session(codex, "2026/08");
    session(codex, "2026/09");
    renameSync(
      join(codex, "sessions/2026/09/08/rollout.jsonl"),
      join(codex, "sessions/2026/09/08/rollout.jsonl.zst"),
    );
    const august = join(codex, "sessions/2026/08");
    const transcript = join(august, "08/rollout.jsonl");
    const neighbor = join(august, "08/notes.txt");
    writeFileSync(neighbor, "notes");
    symlinkSync(neighbor, join(august, "08/linked.jsonl"));
    mkdirSync(join(august, "08/deep"));
    writeFileSync(join(august, "08/deep/rollout.jsonl"), "unrelated");
    const september = join(codex, "sessions/2026/09");
    const [compression, deletion] = (await scan({ PATH: bin })).sort((a, b) =>
      a.path!.localeCompare(b.path!),
    );
    expect([compression, deletion].map((entry) => [entry?.path, entry?.command])).toEqual([
      [transcript, `zstd -q --rm -- ${transcript}`],
      [september, `rm -rf -- ${september}`],
    ]);
    expect(compression).toMatchObject({
      verdict: "ask",
      bytes: { frees: 4096, precision: "upper-bound" },
      evidence: expect.arrayContaining([expect.stringContaining("loadsheet")]),
    });
    expect((await scan()).map((entry) => entry.command)).toEqual(
      expect.arrayContaining([`rm -rf -- ${august}`]),
    );
    if (spawnSync("zstd", ["--version"]).status === 0) {
      expect(spawnSync(compression!.command, { shell: true }).status).toBe(0);
      expect(existsSync(transcript)).toBe(false);
      expect(existsSync(`${transcript}.zst`)).toBe(true);
      expect(existsSync(neighbor)).toBe(true);
      expect(existsSync(join(august, "08/deep/rollout.jsonl"))).toBe(true);
    }
  });

  it("reads CODEX_HOME when it is set", async () => {
    const codex = join(base, `elsewhere${counter}`);
    session(codex, "2026/01");
    expect((await scan({ CODEX_HOME: codex })).map((entry) => entry.path)).toEqual([
      join(codex, "sessions/2026/01"),
    ]);
  });
});
