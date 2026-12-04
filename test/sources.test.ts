import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { scan } from "../src/index.ts";
import { defineSource, type Found } from "../src/sources.ts";
import { exampleSource, makeDisk } from "./fixture.ts";

const base = mkdtempSync(join(tmpdir(), "whatfrees-sources-"));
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
    expect(repro!.bytes.precision).toBe("exact");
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
  });

  it("reads exact sizes from the cache while the path's mtime holds, and not with cache off", async () => {
    const sources = [exampleSource(disk.leftovers)];
    const first = await scan({ sources });
    expect(first.entries.some((e) => e.cached)).toBe(false);
    const second = await scan({ sources });
    expect(second.entries.every((e) => e.cached)).toBe(true);
    expect(second.entries.map((e) => e.bytes)).toEqual(first.entries.map((e) => e.bytes));
    const uncached = await scan({ sources, cache: false });
    expect(uncached.entries.some((e) => e.cached)).toBe(false);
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
});
