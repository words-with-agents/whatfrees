import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { openCache } from "../src/cache.ts";
import { scan } from "../src/index.ts";
import { main } from "../src/main.ts";
import * as scanModule from "../src/scan.ts";
import type { Entry, Report } from "../src/schema.ts";
import { defineSource, type Found } from "../src/sources.ts";
import { worktrees } from "../src/sources/worktrees.ts";
import { exampleSource, makeDisk, WHOLE_TREE } from "./fixture.ts";

vi.mock("../src/cache.ts", { spy: true });

const base = mkdtempSync(join(realpathSync(tmpdir()), "whatfrees-sources-"));
const disk = makeDisk(base);
const cacheHome = join(base, "cache");
const previous = process.env.XDG_CACHE_HOME;
process.env.XDG_CACHE_HOME = cacheHome;
afterAll(() => {
  if (previous === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = previous;
  rmSync(base, { recursive: true, force: true });
});
beforeEach(() => rmSync(cacheHome, { recursive: true, force: true }));

const owned = (found: Partial<Found> = {}): Found => ({
  key: "store",
  what: "a store",
  bytes: { frees: 1000, apparent: 1000, shared: 0, precision: "owner" },
  verdict: "safe",
  command: ["pnpm", "store", "prune"],
  ...found,
});

function slow<T>(ms: number, value: T): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms));
}

async function cliReport(report: Report, ...args: string[]): Promise<string> {
  const scanMock = vi.spyOn(scanModule, "scan").mockResolvedValueOnce(report);
  let output = "";
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  });
  let status: number;
  try {
    status = await main(["--format", "agent", ...args]);
  } finally {
    stdout.mockRestore();
    scanMock.mockRestore();
  }
  expect(status).toBe(0);
  return output;
}

describe("defineSource", () => {
  it("rejects an id that isn't lowercase words joined by -", () => {
    expect(() => exampleSource(disk.leftovers, { id: "Bad Id" })).toThrow(/lowercase/);
  });
});

describe("running sources", () => {
  it("measures what no owner sized, biggest first, and quotes each command", async () => {
    const report = await scan({ sources: [exampleSource(disk.leftovers)] });
    expect(report.partial).toBe(false);
    expect(report.entries.map((e) => e.what)).toEqual([
      "folder old-repro",
      "folder it's $(touch pwned)",
      "folder live-repo",
    ]);
    const [repro, odd] = report.entries;
    expect(repro!.bytes.precision).toBe(WHOLE_TREE);
    // The hard link into `outside` stays on disk, so it is shared, not freed.
    expect(repro!.bytes.shared).toBeGreaterThanOrEqual(32 * 1024);
    expect(repro!.bytes.apparent).toBe(repro!.bytes.frees + repro!.bytes.shared);
    expect(odd!.command).toBe(`rm -rf -- '${disk.leftovers}/it'\\''s $(touch pwned)'`);
    expect(odd!.id).toBe(`example:${disk.leftovers}/it's $(touch pwned)`);
    expect(report.totals.orphan).toBe(report.entries.reduce((sum, e) => sum + e.bytes.frees, 0));
  });

  it("keeps an owner's bytes and walks nothing for them", async () => {
    const source = defineSource({
      id: "owned",
      platforms: ["linux", "darwin"],
      detect: () => true,
      entries: () => [owned()],
    });
    const report = await scan({ sources: [source], cache: false });
    expect(report.entries[0]!.bytes).toEqual(owned().bytes);
    expect(report.entries[0]!.command).toBe("pnpm store prune");
  });

  it("runs nothing for a source that detects nothing or runs on another platform", async () => {
    const other = process.platform === "darwin" ? "linux" : "darwin";
    const report = await scan({
      sources: [
        exampleSource(disk.leftovers, { detect: () => false }),
        defineSource({
          id: "elsewhere",
          platforms: [other],
          detect: () => true,
          entries: () => [owned()],
        }),
      ],
    });
    expect(report.entries).toEqual([]);
    expect(report.skipped).toEqual([]);
  });

  it("skips a source that throws or prints a command outside the allow-list", async () => {
    const report = await scan({
      sources: [
        defineSource({
          id: "broken",
          platforms: ["linux", "darwin"],
          detect: () => true,
          entries: () => {
            throw new Error("no answer");
          },
        }),
        defineSource({
          id: "curl",
          platforms: ["linux", "darwin"],
          detect: () => true,
          entries: () => [owned({ command: ["curl", "https://example.com"] })],
        }),
      ],
    });
    expect(report.entries).toEqual([]);
    expect(report.skipped).toEqual([
      { source: "broken", reason: "error", message: "no answer" },
      { source: "curl", reason: "error", message: expect.stringMatching(/doesn't print/) },
    ]);
  });

  it("skips a source still running when the budget ends and marks the report partial", async () => {
    const started = performance.now();
    const report = await scan({
      budget: 0.4,
      sources: [
        defineSource({
          id: "slow",
          platforms: ["linux", "darwin"],
          detect: () => true,
          entries: () => slow(3000, [owned()]),
        }),
        defineSource({
          id: "fast",
          platforms: ["linux", "darwin"],
          detect: () => true,
          entries: () => [owned()],
        }),
      ],
    });
    expect(performance.now() - started).toBeLessThan(1500);
    expect(report.skipped).toEqual([{ source: "slow", reason: "budget" }]);
    expect(report.entries.map((e) => e.source)).toEqual(["fast"]);
    expect(report.partial).toBe(true);
    expect(report.next[0]!.command).toBe("whatfrees --budget 10");
  });

  it("shows a late source's last records, dated, and ends within the budget and a second", async () => {
    let hang = false;
    const flaky = defineSource({
      id: "flaky",
      platforms: ["linux", "darwin"],
      detect: () => true,
      entries: () =>
        hang ? new Promise<Found[]>(() => {}) : [owned(), owned({ key: "kept", verdict: "ask" })],
    });
    const fast = defineSource({
      id: "fast",
      platforms: ["linux", "darwin"],
      detect: () => true,
      entries: () => [owned()],
    });
    const first = await scan({ sources: [flaky, fast] });
    expect(first.budget.ms).toBe(scanModule.DEFAULT_BUDGET * 1000);
    expect(first.entries.every((e) => e.checkedAt === undefined)).toBe(true);
    // With records to fall back on, a scan with no budget set takes the shorter one.
    expect((await scan({ sources: [fast] })).budget.ms).toBe(scanModule.WARM_BUDGET * 1000);

    hang = true;
    const started = performance.now();
    const report = await scan({ budget: 0.5, sources: [flaky, fast] });
    expect(performance.now() - started).toBeLessThan(1500);
    expect(report.skipped).toEqual([]);
    expect(report.partial).toBe(true);
    const late = report.entries.filter((e) => e.source === "flaky");
    expect(late.map((e) => [e.id, e.verdict])).toEqual([
      ["flaky:store", "ask"],
      ["flaky:kept", "ask"],
    ]);
    for (const entry of late) {
      expect(entry.checkedAt).toBe(new Date(entry.checkedAt!).toISOString());
      expect(entry.evidence.join(" ")).toMatch(
        /Checked less than a minute ago; the budget ran out/,
      );
      expect(entry.bytes).toEqual({ ...owned().bytes, measuredAt: expect.any(String) });
    }
    expect(late[0]!.evidence.join(" ")).toMatch(/It was safe then/);
    expect(report.entries.find((e) => e.source === "fast")!.checkedAt).toBeUndefined();

    // The records stay as the source last reported them, so a second late run dates them once.
    const again = await scan({ budget: 0.5, sources: [flaky, fast] });
    const kept = again.entries.find((e) => e.id === "flaky:kept")!;
    expect(kept.evidence.filter((line) => line.startsWith("Checked"))).toHaveLength(1);
  });

  it("estimates a sampled entry by scaling up the folders it walks, and walks it whole with exact", async () => {
    const tree = mkdtempSync(join(base, "buckets-"));
    for (let i = 0; i < 64; i++) {
      const bucket = join(tree, i.toString(16).padStart(2, "0"));
      mkdirSync(bucket);
      writeFileSync(join(bucket, "blob"), Buffer.alloc(64 * 1024, 1));
    }
    const paths = Array.from({ length: 16 }, (_, i) =>
      join(tree, (i * 4).toString(16).padStart(2, "0")),
    );
    const source = defineSource({
      id: "sampled",
      platforms: ["linux", "darwin"],
      detect: () => true,
      entries: () => [
        {
          what: "buckets",
          path: tree,
          verdict: "ask",
          command: ["rm", "-rf", "--", tree],
          sample: { paths, scale: 4 },
        },
      ],
    });
    const estimate = (await scan({ sources: [source], cache: false })).entries[0]!;
    const exact = (await scan({ sources: [source], exact: true })).entries[0]!;
    expect(estimate.bytes.precision).toBe("estimate");
    expect(estimate.evidence.join(" ")).toMatch(/estimated from 16 of its 64 folders/);
    expect(exact.bytes.precision).toBe(WHOLE_TREE);
    // The tree's own folder isn't in the sample; the 64 blobs are.
    expect(estimate.bytes.frees).toBeGreaterThanOrEqual(64 * 64 * 1024);
    expect(Math.abs(estimate.bytes.frees - exact.bytes.frees)).toBeLessThan(
      exact.bytes.frees * 0.1,
    );
  });

  it("asks owners but walks nothing with a budget of 0", async () => {
    const report = await scan({
      budget: 0,
      cache: false,
      sources: [exampleSource(disk.leftovers)],
    });
    expect(report.entries.map((e) => e.bytes.precision)).toEqual([
      "unmeasured",
      "unmeasured",
      "unmeasured",
    ]);
    expect(report.partial).toBe(true);
    expect(report.next[0]!.command).toBe("whatfrees --budget 10");
  });

  it("names in skipped a source that listed nothing because the cache read used up the budget", async () => {
    const home = join(base, "stalled-home");
    mkdirSync(join(home, ".t3/worktrees/repo/.git"), { recursive: true });
    // T3 Code's database is found without listing anything; alone, it isn't an answer.
    mkdirSync(join(home, ".t3/userdata"), { recursive: true });
    writeFileSync(join(home, ".t3/userdata/statev2.sqlite"), "");
    vi.stubEnv("HOME", home);
    vi.mocked(openCache).mockReturnValueOnce(new Promise(() => {}));
    const empty = defineSource({
      id: "empty",
      platforms: ["linux", "darwin"],
      detect: () => true,
      entries: () => [],
    });
    try {
      const started = performance.now();
      const report = await scan({ budget: 0, sources: [worktrees, empty] });
      expect(performance.now() - started).toBeLessThan(1500);
      expect(report.entries).toEqual([]);
      expect(report.partial).toBe(true);
      expect(report.skipped).toEqual([{ source: "worktrees", reason: "budget" }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not start entries after detection times out", async () => {
    const detection = Promise.withResolvers<boolean>();
    let startedEntries = false;
    const source = exampleSource(disk.leftovers, {
      detect: () => detection.promise,
      entries: () => {
        startedEntries = true;
        return [];
      },
    });
    const report = await scan({ sources: [source], budget: 0 });
    expect(report.skipped).toEqual([{ source: source.id, reason: "budget" }]);
    detection.resolve(true);
    await detection.promise;
    expect(startedEntries).toBe(false);
  });

  it("ends once what could go is measured, walking a live entry only until then unless exact", async () => {
    const path = join(disk.leftovers, "old-repro");
    const live = exampleSource(disk.leftovers, {
      entries: () => [
        {
          what: "folder old-repro",
          path,
          verdict: "live",
          command: ["whatfrees", "check", path],
        },
      ],
    });
    const budgeted = await scan({ sources: [live], all: true, cache: false });
    expect(budgeted.entries[0]!.bytes.precision).toBe("unmeasured");
    expect(budgeted.partial).toBe(true);
    expect(budgeted.next).not.toContainEqual(
      expect.objectContaining({ command: "whatfrees --budget 10" }),
    );
    const exact = await scan({ sources: [live], all: true, exact: true });
    expect(exact.entries[0]!.bytes.precision).toBe(WHOLE_TREE);
  });

  it("keeps incomplete measurements partial without blaming the budget", async () => {
    const { bytes: _bytes, ...unknownSize } = owned();
    const source = exampleSource(disk.leftovers, { entries: () => [unknownSize] });
    const report = await scan({ sources: [source] });
    expect(report.partial).toBe(true);
    expect(report.entries[0]!.bytes.precision).toBe("unmeasured");
    // The machine's own disk can hold space no entry explains, which suggests `whatfrees map`.
    expect(report.next.filter((step) => !step.command.startsWith("whatfrees map"))).toEqual([]);
    expect(await cliReport(report)).toContain("Partial: some sizes are lower bounds or missing.");
  });

  it("uses JSON for multiline commands instead of rendering a shell fragment", async () => {
    const path = join(base, "multiline\nfilename");
    const source = exampleSource(disk.leftovers, {
      entries: () => [owned({ path, what: "awkward\nname", command: ["rm", "-rf", "--", path] })],
    });
    const report = await scan({ sources: [source] });
    expect(report.entries[0]!.command).toContain(path);
    const output = await cliReport(report);
    expect(output).toMatch(/awkward name[^\r\n]*See --json for the multiline command\./);
    expect(output).not.toContain("rm -rf");
  });

  it("reuses only valid leaf sizes and bypasses the cache with exact or cache off", async () => {
    const parent = mkdtempSync(join(base, "leaf-"));
    const leaf = join(parent, "file");
    writeFileSync(leaf, Buffer.alloc(4096, 1));
    const sources = [exampleSource(parent)];
    const reused = (report: Report) => report.entries.map((e) => e.bytes.measuredAt !== undefined);
    const first = await scan({ sources });
    expect(reused(first)).toEqual([false]);
    const second = await scan({ sources });
    expect(reused(second)).toEqual([true]);
    expect(second.entries.map(({ bytes: { measuredAt: _measuredAt, ...bytes } }) => bytes)).toEqual(
      first.entries.map((e) => e.bytes),
    );
    expect(reused(await scan({ sources, cache: false }))).toEqual([false]);
    expect(reused(await scan({ sources, exact: true }))).toEqual([false]);

    const mtime = lstatSync(leaf).mtimeMs;
    linkSync(leaf, join(base, "outside-leaf-link"));
    expect(lstatSync(leaf).mtimeMs).toBe(mtime);
    const linked = await scan({ sources });
    expect(linked.entries[0]!.bytes.measuredAt).toBeUndefined();
    expect(linked.entries[0]!.cached).toBeUndefined();
    expect(linked.entries[0]!.bytes).toMatchObject({ precision: WHOLE_TREE, frees: 0 });
  });

  it("uses current filesystem precision for a cached leaf", async () => {
    const parent = mkdtempSync(join(base, "cached-leaf-"));
    const leaf = join(parent, "file");
    writeFileSync(leaf, Buffer.alloc(4096, 1));
    const stat = lstatSync(leaf);
    const allocated = stat.blocks * 512;
    const cache = await openCache(join(cacheHome, "whatfrees"));
    cache.set(leaf, `leaf:${stat.mtimeMs}`, {
      frees: allocated,
      apparent: allocated,
      shared: 0,
      precision: "exact",
    });
    await cache.save();
    const sources = [exampleSource(parent)];
    const cold = await scan({ sources, cache: false });
    const warm = await scan({ sources });
    expect(warm.entries).toEqual(
      cold.entries.map((entry) => ({
        ...entry,
        cached: true,
        bytes: { ...entry.bytes, measuredAt: expect.any(String) },
      })),
    );
  });

  it("keys records by the build that wrote them, so another build's start empty", async () => {
    const dir = join(cacheHome, "whatfrees");
    const cache = await openCache(dir);
    cache.set("/somewhere", "stamp", { frees: 1, apparent: 1, shared: 0, precision: "exact" });
    await cache.save();
    const file = join(dir, "records-v4.json");
    const written = JSON.parse(readFileSync(file, "utf8"));
    const { version } = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    expect(written.build).toBe(`${version}+4`);
    expect((await openCache(dir)).last("/somewhere")).toBeDefined();
    writeFileSync(file, JSON.stringify({ ...written, build: "0.0.0-other+4" }));
    expect((await openCache(dir)).last("/somewhere")).toBeUndefined();
  });

  it("applies current source precision to an already measured leaf", async () => {
    const parent = mkdtempSync(join(base, "leaf-precision-"));
    const path = join(parent, "file");
    writeFileSync(path, Buffer.alloc(4096, 1));
    let precision: Found["precision"];
    const sources = [
      exampleSource(parent, {
        entries: () => [
          {
            what: "file",
            path,
            verdict: "ask",
            command: ["ls", "-l", "--", path],
            ...(precision === undefined ? {} : { precision }),
          },
        ],
      }),
    ];
    const cold = await scan({ sources });
    expect(cold.entries[0]!.bytes.precision).toBe(WHOLE_TREE);
    precision = "upper-bound";
    const warm = await scan({ sources });
    expect(warm.entries[0]).toMatchObject({
      cached: true,
      bytes: { precision, frees: cold.entries[0]!.bytes.frees },
    });
  });

  it("does not assign APFS evidence to a source's own bound on a path", async () => {
    const source = exampleSource(base, {
      entries: () => [
        owned({
          path: base,
          bytes: { frees: 1000, apparent: 1000, shared: 0, precision: "upper-bound" },
          evidence: ["The owner reported a bound."],
        }),
      ],
    });
    const report = await scan({ sources: [source], cache: false });
    expect(report.entries[0]!.evidence).toEqual(["The owner reported a bound."]);
  });

  it("qualifies totals even when the contributing bound is hidden", async () => {
    const source = exampleSource(base, {
      entries: () => [
        owned({ bytes: { frees: 1000, apparent: 1000, shared: 0, precision: "upper-bound" } }),
      ],
    });
    const report = await scan({ sources: [source], cache: false, min: 2000 });
    expect(report.entries).toEqual([]);
    const output = await cliReport(report);
    expect(output).toContain("Free now: 1000 B (safe). Ask first: 0 B. Unsaved work: 0 B.");
    expect(output).toContain("Totals include entries under --min and can overlap");
  });

  describe("text report", () => {
    const entry = (
      id: string,
      verdict: Entry["verdict"],
      frees: number,
      command: string,
    ): Entry => ({
      id,
      source: "example",
      what: `thing ${id}`,
      path: `/data/${id}`,
      bytes: { frees, apparent: frees, shared: 0, precision: "exact" },
      verdict,
      evidence: [],
      command,
      lastUsed: null,
    });
    const gb = 1024 ** 3;
    const report = (): Report => ({
      schema: "whatfrees/report@1",
      disk: [{ path: "/", free: 7 * gb, total: 100 * gb }],
      unexplained: [{ path: "/", used: 93 * gb, explained: 42 * gb, bytes: 51 * gb }],
      totals: { safe: 5 * gb, orphan: 2 * gb, ask: 30 * gb, unsaved: gb },
      skipped: [],
      partial: false,
      budget: { ms: 5000, spent: 10 },
      next: [],
      entries: [
        entry("big", "safe", 5 * gb, "rm -rf -- /data/big"),
        entry("gone", "orphan", 2 * gb, "rm -rf -- /data/gone"),
        entry("maybe", "ask", 30 * gb, "rm -rf -- /data/maybe"),
        entry("work", "unsaved", gb, "whatfrees check /data/work"),
        entry("busy", "live", 4 * gb, "whatfrees check /data/busy"),
      ],
    });

    it("leads with what frees now, groups entries by verdict and lists the commands to run", async () => {
      const output = await cliReport(report());
      expect(output).toContain("Free now: 5.0 GB (safe). Ask first: 32 GB. Unsaved work: 1.0 GB.");
      expect(output).toContain("/ has 7.0 GB free of 100 GB.\n");
      expect(output).toContain("Free now: 5.0 GB in 1 entry\n");
      expect(output).toContain("Ask first: 32 GB in 2 entries\n");
      expect(output).toContain("Unsaved work: 1.0 GB in 1 entry\n");
      const order = ["Free now: 5.0 GB in", "Ask first: 32 GB in", "Unsaved work: 1.0 GB in"].map(
        (title) => output.indexOf(title),
      );
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(output).toContain("2.0 GB orphan thing gone");
      expect(output).toContain("To free 5.0 GB now, run:\n  rm -rf -- /data/big\n");
      expect(output).not.toContain("\n  rm -rf -- /data/gone");
      expect(output).toContain("1 entry in use or unchecked; --all lists them.");
      expect(output).not.toContain("thing busy");
    });

    it("lists entries in use or unchecked with --all", async () => {
      const output = await cliReport(report(), "--all");
      expect(output).toContain("In use or unchecked: 4.0 GB in 1 entry\n");
      expect(output).toContain("thing busy");
    });

    it("does not project savings for unlisted commands", async () => {
      const hidden = { ...report(), entries: [] };
      const output = await cliReport(hidden);
      expect(output).toContain("/ has 7.0 GB free of 100 GB.\n");
      expect(output).toContain("Nothing to free.");
      expect(output).not.toContain("now, run:");
    });

    it("reports current free space for each disk", async () => {
      const two = report();
      two.disk.push({ path: "/mnt", free: gb, total: 10 * gb });
      two.unexplained.push({ path: "/mnt", used: 9 * gb, explained: 0, bytes: 9 * gb });
      const output = await cliReport(two);
      expect(output).toContain("/ has 7.0 GB free of 100 GB.\n");
      expect(output).toContain("/mnt has 1.0 GB free of 10 GB.\n");
      expect(output).not.toContain("after the free-now commands");
    });
  });

  it.each([false, true])("remeasures nested changes with exact: %s", async (exact) => {
    const parent = mkdtempSync(join(base, "nested-"));
    const root = join(parent, "tree");
    mkdirSync(join(root, "sub"), { recursive: true });
    const sources = [exampleSource(parent)];
    const before = await scan({ sources });
    const mtime = lstatSync(root).mtimeMs;
    writeFileSync(join(root, "sub", "new"), Buffer.alloc(1024 * 1024, 1));
    expect(lstatSync(root).mtimeMs).toBe(mtime);

    const after = await scan({ sources, exact });
    expect(after.entries[0]!.bytes.measuredAt).toBeUndefined();
    expect(after.entries[0]!.cached).toBeUndefined();
    expect(after.entries[0]!.bytes.precision).toBe(WHOLE_TREE);
    expect(after.entries[0]!.bytes.frees - before.entries[0]!.bytes.frees).toBeGreaterThanOrEqual(
      1024 * 1024,
    );
  });

  it("counts cleanup from a custom source named ollama", async () => {
    const ollama = defineSource({
      id: "ollama",
      platforms: ["linux", "darwin"],
      detect: () => true,
      entries: () => [owned({ key: "model", verdict: "ask" })],
    });
    const report = await scan({ sources: [ollama], cache: false });
    expect(report.entries).toHaveLength(1);
    expect(report.totals).toEqual({
      safe: 0,
      orphan: 0,
      ask: report.entries[0]!.bytes.frees,
      unsaved: 0,
    });
  });

  it("hides live entries and those under --min unless asked for all, and counts them in the totals", async () => {
    const source = defineSource({
      id: "owned",
      platforms: ["linux", "darwin"],
      detect: () => true,
      entries: () => [
        owned(),
        owned({ key: "tiny", bytes: { frees: 10, apparent: 10, shared: 0, precision: "owner" } }),
        owned({ key: "in-use", verdict: "live" }),
      ],
    });
    const some = await scan({ sources: [source], min: 100 });
    expect(some.entries.map((e) => e.id)).toEqual(["owned:store"]);
    expect(some.totals.safe).toBe(1010);
    expect(some.next.map((n) => n.command)).toContain("whatfrees --all");
    const all = await scan({ sources: [source], min: 100, all: true });
    expect(all.entries).toHaveLength(3);
  });

  it("throws on an --only id no source has", async () => {
    await expect(
      scan({ sources: [exampleSource(disk.leftovers)], only: ["nope"] }),
    ).rejects.toThrow(/No source named nope/);
  });

  it("shows dated liveness even without --all", async () => {
    const source = defineSource({
      id: "owned",
      platforms: ["linux", "darwin"],
      detect: () => true,
      entries: () => [owned({ verdict: "live", command: ["whatfrees", "check", disk.leftovers] })],
    });
    const fresh = await scan({ sources: [source] });
    expect(fresh.entries).toEqual([]);
    const silent = { ...source, entries: () => new Promise<never>(() => {}) };
    for (const all of [false, true]) {
      const report = await scan({ sources: [silent], budget: 0, all });
      expect(report.entries).toMatchObject([
        {
          verdict: "live",
          checkedAt: expect.any(String),
          command: expect.stringMatching(/^whatfrees check /),
        },
      ]);
    }
  });
});
