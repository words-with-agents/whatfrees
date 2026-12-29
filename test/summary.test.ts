import { expect, it } from "vite-plus/test";
import { shellCommand } from "../src/command.ts";
import { summarize, type Reclaimable } from "../src/index.ts";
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
      entry("/w/app-cache", 50 * MB, "safe"),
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

it("keeps the strictest verdict through a mount alias and checks the original command", () => {
  const summary = summarize(
    report(
      [
        entry("/bind/cache", 4096, "safe"),
        entry("/src/cache", 4096, "orphan"),
        entry("/src/cache/work", 1024, "live"),
      ],
      { aliases: { "/bind/cache": "/src/cache" } },
    ),
  );
  expect(summary.nested).toBe(2);
  expect(summary.verdicts.live).toMatchObject({ entries: 1, atLeast: 4096, atMost: 4096 });
  expect(summary.verdicts.safe.entries).toBe(0);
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

it("treats a dated safe entry as one to recheck, and leaves out inspect-only rows", () => {
  const summary = summarize(
    report([
      entry("/a", 100 * MB, "safe", "exact", { checkedAt: "2026-12-01T00:00:00.000Z" }),
      entry("/m", 900 * MB, "ask", "exact", { source: "ollama" }),
      entry("/t3/state's old.sqlite", 25 * MB, "unchecked", "exact", {
        source: "worktrees",
        command: shellCommand(["ls", "-l", "--", "/t3/state's old.sqlite"]),
      }),
    ]),
  );
  expect(summary.verdicts.safe.entries).toBe(0);
  expect(summary.verdicts.ask.atLeast).toBe(100 * MB);
  expect(summary.verdicts.unchecked.entries).toBe(0);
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

it("does not count the current T3 database's check command as reclaiming bytes", () => {
  const path = "/t3/statev2.sqlite";
  const summary = summarize(
    report([
      entry(path, 75 * MB, "ask", "exact", {
        source: "worktrees",
        command: shellCommand(["whatfrees", "check", path]),
      }),
    ]),
  );
  expect(summary.verdicts.ask).toEqual({ entries: 0, atLeast: 0, atMost: 0, estimated: 0 });
});

const checkedRemoval = (path: string, frees: number) =>
  entry(path, frees, "ask", "exact", {
    command: shellCommand(["whatfrees", "check", path]),
    // oxlint-disable-next-line unicorn/no-thenable -- the report's `then` is a string.
    then: shellCommand(removeTree(path)),
  });

it("counts a cleanup that follows a check", () => {
  const summary = summarize(report([checkedRemoval("/w/checkout to clean", MB)]));
  expect(summary.verdicts.ask).toEqual({ entries: 1, atLeast: MB, atMost: MB, estimated: 0 });
});

it("folds a live child into a whole-tree cleanup in then", () => {
  const path = "/w/checkout to clean";
  const summary = summarize(
    report([checkedRemoval(path, 3 * MB), entry(`${path}/node_modules`, MB, "live")]),
  );
  expect(summary.verdicts.ask.entries).toBe(0);
  expect(summary.verdicts.live).toMatchObject({ entries: 1, atLeast: 3 * MB, atMost: 3 * MB });
  expect(summary.nested).toBe(1);
});

it("folds a live child into cleanup guarded by a check of the containing checkout", () => {
  const checkout = "/w/checkout's space && more";
  const path = `${checkout}/node_modules`;
  const summary = summarize(
    report([
      entry(path, 3 * MB, "safe", "exact", {
        command: shellCommand(["whatfrees", "check", "--require=safe", checkout]),
        // oxlint-disable-next-line unicorn/no-thenable -- the report's `then` is a string.
        then: shellCommand(removeTree(path)),
      }),
      entry(`${path}/pkg`, MB, "live"),
    ]),
  );
  expect(summary.verdicts.safe.entries).toBe(0);
  expect(summary.verdicts.live).toMatchObject({ entries: 1, atLeast: 3 * MB, atMost: 3 * MB });
});

it("does not count bytes from two inspections", () => {
  const path = "/w/checkout/node_modules";
  const summary = summarize(
    report([
      entry(path, MB, "ask", "exact", {
        command: shellCommand(["ls", "-l", "--", path]),
        // oxlint-disable-next-line unicorn/no-thenable -- the report's `then` is a string.
        then: shellCommand(["whatfrees", "check", "/w/checkout"]),
      }),
    ]),
  );
  expect(summary.verdicts.ask).toEqual({ entries: 0, atLeast: 0, atMost: 0, estimated: 0 });
});

it.each(["/t3/state.sqlite", "/t3"])(
  "keeps the legacy database verdict without adding its bytes to a removal of %s",
  (target) => {
    const path = "/t3/state.sqlite";
    const summary = summarize(
      report([
        entry(path, 75 * MB, "unchecked", "upper-bound", {
          source: "worktrees",
          command: shellCommand(["ls", "-l", "--", path]),
        }),
        entry(target, 50 * MB, "safe"),
      ]),
    );
    expect(summary.verdicts.safe.entries).toBe(0);
    expect(summary.verdicts.unchecked).toEqual({
      entries: 1,
      atLeast: 50 * MB,
      atMost: 50 * MB,
      estimated: 0,
    });
    expect(summary.nested).toBe(0);
    expect(summary.demoted).toBe(1);
  },
);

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

it("keeps nested clean commands separate and folds only the children of a removal", () => {
  const summary = summarize(
    report([
      entry("/src", 500 * MB, "ask", "exact", {
        command: shellCommand(["make", "-C", "/src", "clean"]),
      }),
      entry("/src/tools", 300 * MB, "orphan", "exact", {
        command: shellCommand(["make", "-C", "/src/tools", "clean"]),
      }),
      entry("/src/tools/cache", 100 * MB, "safe"),
      entry("/src/tools/cache/a", 10 * MB, "ask"),
      entry("/src/tools/cache/b", 20 * MB, "live"),
      entry("/src/tools/docs", 50 * MB, "safe"),
    ]),
  );
  expect(summary.verdicts.ask).toMatchObject({ entries: 1, atLeast: 0, atMost: 500 * MB });
  expect(summary.verdicts.orphan).toMatchObject({ entries: 1, atLeast: 0, atMost: 300 * MB });
  expect(summary.verdicts.live).toMatchObject({ entries: 1, atLeast: 100 * MB, atMost: 100 * MB });
  expect(summary.verdicts.safe).toMatchObject({ entries: 1, atLeast: 50 * MB, atMost: 50 * MB });
  expect(summary.nested).toBe(2);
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

const tree = "/w/dev's && checkout";
it.each([
  ["safe", ["git", "-C", "/w/repo's && main", "worktree", "remove", tree]],
  ["safe", ["rm", "-rf", "--", tree]],
  ["orphan", ["rm", "-rf", "--", tree]],
] as const)("folds live children into a guarded %s removal (%j)", (verdict, removal) => {
  const command = shellCommand([
    "whatfrees",
    "check",
    `--require=${verdict}`,
    tree,
    "&&",
    ...removal,
  ]);
  const summary = summarize(
    report([
      entry(tree, 300 * MB, verdict, "exact", { command }),
      entry(`${tree}/node_modules`, 200 * MB, "live"),
    ]),
  );
  expect(summary.verdicts[verdict]).toMatchObject({ entries: 0, atLeast: 0, atMost: 0 });
  expect(summary.verdicts.live).toMatchObject({ entries: 1, atLeast: 300 * MB, atMost: 300 * MB });
  expect(summary.nested).toBe(1);
  expect(summary.demoted).toBe(1);
});

it("moves placed safe entries to ask when the report hides some, and unplaced stay safe", () => {
  const hidden = [
    { command: "whatfrees --all", reason: "1 entry hidden: in use or under the minimum" },
  ];
  const summary = summarize(
    report([entry("/w/app", 300 * MB, "safe"), entry(undefined, 20 * MB, "safe")], {
      next: hidden,
    }),
  );
  // A live folder inside /w/app may be hidden, so none of its bytes is confirmed.
  expect(summary.verdicts.safe).toMatchObject({ entries: 1, atLeast: 20 * MB, atMost: 20 * MB });
  expect(summary.verdicts.ask).toMatchObject({ entries: 1, atLeast: 0, atMost: 300 * MB });
  expect(summary.demoted).toBe(1);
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

const sum = (groups: Reclaimable[]): Reclaimable => ({
  entries: groups.reduce((total, group) => total + group.entries, 0),
  atLeast: groups.reduce((total, group) => total + group.atLeast, 0),
  atMost: groups.some((group) => group.atMost === null)
    ? null
    : groups.reduce((total, group) => total + group.atMost!, 0),
  estimated: groups.reduce((total, group) => total + group.estimated, 0),
});

it("counts a folded place under the source of the entry that holds it, and leaves out a source with none", () => {
  const summary = summarize(
    report([
      entry("/w/feature", 300 * MB, "safe", "exact", { source: "worktrees" }),
      entry("/w/feature/dist", 200 * MB, "safe", "exact", { source: "build-output" }),
      entry("/w/feature/node_modules", 100 * MB, "orphan", "exact", { source: "node-modules" }),
      entry("/p/store", 50 * MB, "safe", "exact", { source: "pnpm-store" }),
    ]),
  );
  expect(Object.keys(summary.sources).sort()).toEqual(["pnpm-store", "worktrees"]);
  expect(summary.sources.worktrees?.orphan).toEqual({
    entries: 1,
    atLeast: 300 * MB,
    atMost: 300 * MB,
    estimated: 0,
  });
  expect(summary.sources.worktrees?.safe.entries).toBe(0);
  expect(summary.sources["pnpm-store"]?.safe).toMatchObject({ entries: 1, atLeast: 50 * MB });
  expect(summary.nested).toBe(2);
});

it("keeps a source whose name is also a property of every object", () => {
  const summary = summarize(
    report([
      entry("/a", 10 * MB, "safe", "exact", { source: "constructor" }),
      entry("/b", 20 * MB, "safe", "exact", { source: "__proto__" }),
    ]),
  );
  const freed = Object.entries(summary.sources).map(([source, groups]) => [
    source,
    groups.safe.atLeast,
  ]);
  expect(new Map(freed as [string, number][])).toEqual(
    new Map([
      ["constructor", 10 * MB],
      ["__proto__", 20 * MB],
    ]),
  );
});

it("splits each verdict across sources so they add up to it, bounds and no-path entries included", () => {
  const summary = summarize(
    report([
      entry("/w/a", 100 * MB, "safe", "exact", { source: "worktrees" }),
      entry("/w/a/dist", 40 * MB, "safe", "exact", { source: "build-output" }),
      entry("/w/b/dist", 30 * MB, "safe", "upper-bound", { source: "build-output" }),
      entry("/c/pip", 20 * MB, "safe", "estimate", { source: "dev-caches" }),
      entry(undefined, 60 * MB, "ask", "exact", { source: "docker" }),
      entry("/c/npm", 10 * MB, "ask", "lower-bound", { source: "dev-caches" }),
    ]),
  );
  expect(summary.sources.docker?.ask).toEqual({
    entries: 1,
    atLeast: 60 * MB,
    atMost: 60 * MB,
    estimated: 0,
  });
  expect(summary.sources["build-output"]?.safe).toEqual({
    entries: 1,
    atLeast: 0,
    atMost: 30 * MB,
    estimated: 0,
  });
  // The estimate leaves dev-caches with no ceiling, so the verdict has none either.
  expect(summary.sources["dev-caches"]?.safe.atMost).toBeNull();
  expect(summary.verdicts.safe).toEqual({
    entries: 3,
    atLeast: 100 * MB,
    atMost: null,
    estimated: 20 * MB,
  });
  for (const verdict of Object.keys(summary.verdicts) as Verdict[])
    expect(sum(Object.values(summary.sources).map((groups) => groups[verdict]))).toEqual(
      summary.verdicts[verdict],
    );
});

it("counts aliased make clean folders once but keeps their children separate", () => {
  const clean = (path: string, verdict: Verdict) =>
    entry(path, 4096, verdict, "upper-bound", {
      command: shellCommand(["make", "-C", path, "clean"]),
    });
  const summary = summarize(
    report([clean("/bind/src", "ask"), clean("/src", "live"), entry("/src/cache", 512, "safe")], {
      aliases: { "/bind/src": "/src" },
    }),
  );
  expect(summary.nested).toBe(1);
  expect(summary.verdicts.ask.entries).toBe(0);
  expect(summary.verdicts.live).toMatchObject({ entries: 1, atMost: 4096 });
  expect(summary.verdicts.safe.atLeast).toBe(512);
});

it("prefers a whole-tree removal when an alias also offers make clean", () => {
  const summary = summarize(
    report(
      [
        entry("/bind/src", 4096, "ask", "upper-bound", {
          command: shellCommand(["make", "-C", "/bind/src", "clean"]),
        }),
        entry("/src", 4096, "safe"),
        entry("/src/cache", 512, "live"),
      ],
      { aliases: { "/bind/src": "/src" } },
    ),
  );
  expect(summary.nested).toBe(2);
  expect(summary.verdicts.live).toMatchObject({ entries: 1, atLeast: 4096, atMost: 4096 });
});
