import { expect, it } from "vite-plus/test";
import { shellCommand } from "../src/command.ts";
import { summarize } from "../src/index.ts";
import {
  REPORT_SCHEMA,
  type Entry,
  type Precision,
  type Report,
  type Verdict,
} from "../src/schema.ts";
import { removeTree } from "../src/sources/places.ts";

const MB = 1024 ** 2;

function entry(
  path: string | undefined,
  frees: number,
  verdict: Verdict,
  precision: Precision = "exact",
  extra: Partial<Entry> = {},
): Entry {
  return {
    id: `src:${path ?? "SECRET-ID"}`,
    source: "src",
    what: "SECRET-WHAT",
    ...(path === undefined ? {} : { path }),
    bytes: { frees, apparent: frees, shared: 0, precision },
    verdict,
    evidence: ["SECRET-EVIDENCE"],
    command: path === undefined ? "docker image rm SECRET-COMMAND" : shellCommand(removeTree(path)),
    lastUsed: null,
    ...extra,
  };
}

function report(entries: Entry[], extra: Partial<Report> = {}): Report {
  return {
    schema: REPORT_SCHEMA,
    disk: [{ path: "/SECRET-MOUNT", free: 50 * MB, total: 500 * MB }],
    unexplained: [{ path: "/SECRET-MOUNT", used: 450 * MB, explained: 100 * MB, bytes: 350 * MB }],
    totals: { safe: 999 * MB, orphan: 999 * MB, ask: 999 * MB, unsaved: 999 * MB },
    skipped: [],
    partial: false,
    budget: { ms: 5000, spent: 100 },
    next: [],
    entries,
    ...extra,
  };
}

it("counts an empty report as nothing to free, and says it is complete", () => {
  const summary = summarize(report([]));
  expect(summary.complete).toBe(true);
  expect(summary.reasons).toEqual([]);
  for (const group of Object.values(summary.verdicts))
    expect(group).toEqual({ entries: 0, atLeast: 0, atMost: 0, estimated: 0 });
});

it("counts a folder once when entries nest, and sums siblings whose names share a prefix", () => {
  const summary = summarize(
    report([
      entry("/w/app", 300 * MB, "safe"),
      entry("/w/app/node_modules", 200 * MB, "safe"),
      entry("/w/app2", 50 * MB, "safe"),
    ]),
  );
  expect(summary.verdicts.safe).toEqual({
    entries: 2,
    atLeast: 350 * MB,
    atMost: 350 * MB,
    estimated: 0,
  });
  expect(summary.nested).toBe(1);
});

it("counts entries with the same path once", () => {
  const summary = summarize(
    report([entry("/w/app", 300 * MB, "safe"), entry("/w/app", 300 * MB, "orphan")]),
  );
  expect(summary.verdicts.safe.entries).toBe(0);
  expect(summary.verdicts.orphan.atLeast).toBe(300 * MB);
});

it("moves a safe folder to the strictest verdict inside it", () => {
  const summary = summarize(
    report([
      entry("/w/app", 300 * MB, "safe"),
      entry("/w/app/work", 10 * MB, "unsaved"),
      entry("/w/other", 40 * MB, "orphan"),
      entry("/w/other/cache", 5 * MB, "live"),
    ]),
  );
  expect(summary.verdicts.safe.entries).toBe(0);
  expect(summary.verdicts.unsaved.atLeast).toBe(300 * MB);
  expect(summary.verdicts.live.atLeast).toBe(40 * MB);
  expect(summary.verdicts.orphan.entries).toBe(0);
  expect(summary.demoted).toBe(2);
});

it("keeps what is known apart from bounds, estimates and unmeasured entries", () => {
  const summary = summarize(
    report([
      entry("/a", 100 * MB, "safe", "exact"),
      entry("/b", 100 * MB, "safe", "owner"),
      entry("/c", 80 * MB, "safe", "upper-bound"),
      entry("/d", 60 * MB, "safe", "estimate"),
    ]),
  );
  expect(summary.verdicts.safe).toEqual({
    entries: 4,
    atLeast: 200 * MB,
    atMost: null,
    estimated: 60 * MB,
  });
  const bounded = summarize(
    report([entry("/a", 100 * MB, "safe"), entry("/c", 80 * MB, "safe", "upper-bound")]),
  );
  expect(bounded.verdicts.safe).toMatchObject({ atLeast: 100 * MB, atMost: 180 * MB });
  const lower = summarize(report([entry("/a", 100 * MB, "ask", "lower-bound")]));
  expect(lower.verdicts.ask).toMatchObject({ atLeast: 100 * MB, atMost: null });
  const none = summarize(report([entry("/a", 0, "ask", "unmeasured")]));
  expect(none.verdicts.ask).toMatchObject({ atLeast: 0, atMost: null });
});

it("treats a dated safe entry as one to recheck, and leaves out inspect-only ollama rows", () => {
  const summary = summarize(
    report([
      entry("/a", 100 * MB, "safe", "exact", { checkedAt: "2026-12-01T00:00:00.000Z" }),
      entry("/m", 900 * MB, "ask", "exact", { source: "ollama" }),
    ]),
  );
  expect(summary.verdicts.safe.entries).toBe(0);
  expect(summary.verdicts.ask.atLeast).toBe(100 * MB);
});

it("counts entries without a path on their own", () => {
  const summary = summarize(
    report([
      entry(undefined, 70 * MB, "ask"),
      entry(undefined, 30 * MB, "ask"),
      entry("/a", MB, "ask"),
    ]),
  );
  expect(summary.verdicts.ask).toMatchObject({ entries: 3, atLeast: 101 * MB });
  expect(summary.unplaced).toBe(2);
});

it("says why it is incomplete: partial scan, skipped sources, hidden entries", () => {
  const summary = summarize(
    report([entry("/a", MB, "safe")], {
      partial: true,
      skipped: [{ source: "SECRET-SOURCE", reason: "budget", message: "SECRET-MESSAGE" }],
      next: [
        { command: "whatfrees --all", reason: "2 entries hidden: in use or under the minimum" },
      ],
    }),
  );
  expect(summary.complete).toBe(false);
  expect(summary.reasons).toEqual(["partial", "skipped", "hidden"]);
});

it("reports disks as sizes only and flags a partial mount", () => {
  const summary = summarize(
    report([], {
      unexplained: [
        { path: "/SECRET-MOUNT", used: 450 * MB, explained: 0, bytes: 450 * MB, partial: true },
      ],
    }),
  );
  expect(summary.disks).toEqual([
    { free: 50 * MB, total: 500 * MB, unexplained: 450 * MB, partial: true },
  ]);
  expect(summary.reasons).toEqual(["mount"]);
});

it("prints no path, id, command, label, evidence or raw total", () => {
  const text = JSON.stringify(
    summarize(
      report([entry("/SECRET-PATH/x", MB, "safe"), entry(undefined, MB, "ask")], {
        skipped: [{ source: "SECRET-SOURCE", reason: "error", message: "SECRET-MESSAGE" }],
      }),
    ),
  );
  expect(text).not.toMatch(/SECRET/);
  expect(text).not.toContain(String(999 * MB));
});

it("keeps a child's verdict and lower bound under an in-tree `make clean`, and counts no lower bound for the tree", () => {
  const summary = summarize(
    report([
      entry("/k/linux", 500 * MB, "ask", "upper-bound", {
        command: shellCommand(["make", "-C", "/k/linux", "clean"]),
      }),
      entry("/k/linux/tools/node_modules", 100 * MB, "safe"),
      entry("/k/linux/tools/node_modules/.cache", 5 * MB, "live"),
    ]),
  );
  // `rm -rf` of node_modules holds the cache folder inside it; `make clean` holds nothing.
  expect(summary.verdicts.safe).toMatchObject({ entries: 0, atLeast: 0 });
  expect(summary.verdicts.live).toMatchObject({ entries: 1, atLeast: 100 * MB });
  expect(summary.verdicts.ask).toEqual({ entries: 1, atLeast: 0, atMost: 500 * MB, estimated: 0 });
  expect(summary.nested).toBe(1);
  expect(summary.demoted).toBe(1);
});

it("counts a child under a tree that `make clean` leaves alone as its own bytes", () => {
  const summary = summarize(
    report([
      entry("/k/linux", 500 * MB, "ask", "upper-bound", {
        command: shellCommand(["make", "-C", "/k/linux", "clean"]),
      }),
      entry("/k/linux/tools/node_modules", 100 * MB, "safe"),
    ]),
  );
  expect(summary.verdicts.safe).toMatchObject({ entries: 1, atLeast: 100 * MB, atMost: 100 * MB });
  expect(summary.verdicts.ask.atLeast).toBe(0);
  expect(summary.nested).toBe(0);
  expect(summary.demoted).toBe(0);
});

it("does not take a folder removed by another command as holding what is inside", () => {
  const summary = summarize(
    report([
      entry("/w/tree", 300 * MB, "safe", "exact", {
        command: shellCommand(["git", "-C", "/w/main", "worktree", "remove", "/w/tree"]),
      }),
      entry("/w/tree/node_modules", 200 * MB, "safe"),
    ]),
  );
  expect(summary.verdicts.safe).toEqual({
    entries: 2,
    atLeast: 200 * MB,
    atMost: 500 * MB,
    estimated: 0,
  });
});

it("gives no lower bound for placed entries when the report hides some, and unplaced keep theirs", () => {
  const hidden = [
    { command: "whatfrees --all", reason: "1 entry hidden: in use or under the minimum" },
  ];
  const summary = summarize(
    report([entry("/w/app", 300 * MB, "safe"), entry(undefined, 20 * MB, "safe")], {
      next: hidden,
    }),
  );
  // A live folder inside /w/app may be hidden, so none of its bytes is confirmed.
  expect(summary.verdicts.safe).toMatchObject({ entries: 2, atLeast: 20 * MB, atMost: 320 * MB });
  expect(summary.complete).toBe(false);
});

it("has no ceiling when entries share hard-linked blocks", () => {
  const shared = (path: string) =>
    entry(path, 10 * MB, "safe", "exact", {
      bytes: { frees: 10 * MB, apparent: 60 * MB, shared: 50 * MB, precision: "exact" },
    });
  const summary = summarize(report([shared("/w/a"), shared("/w/b")]));
  expect(summary.verdicts.safe).toEqual({
    entries: 2,
    atLeast: 20 * MB,
    atMost: null,
    estimated: 0,
  });
  const alone = summarize(report([shared("/w/a")]));
  expect(alone.verdicts.safe.atMost).toBe(10 * MB);
  const missing = summarize(report([shared("/w/a")], { partial: true }));
  expect(missing.verdicts.safe.atMost).toBeNull();
});
