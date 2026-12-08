// A change to this snapshot is a change to whatfrees/report@1: readers parse these fields by name.
import { expect, it } from "vite-plus/test";
import { scan } from "../src/index.ts";
import { REPORT_SCHEMA, type Report } from "../src/schema.ts";
import { defineSource } from "../src/sources.ts";

const MB = 1024 ** 2;

const owners = defineSource({
  id: "owners",
  platforms: ["linux", "darwin"],
  detect: () => true,
  entries: () => [
    {
      key: "pnpm-store",
      what: "pnpm store",
      path: "/home/me/.local/share/pnpm/store",
      bytes: { frees: 900 * MB, apparent: 1200 * MB, shared: 300 * MB, precision: "owner" },
      verdict: "safe",
      evidence: ["pnpm prunes only packages no project links to."],
      command: ["pnpm", "store", "prune"],
      lastUsed: new Date("2026-12-01T10:00:00Z"),
    },
    {
      key: "old-repro",
      what: "leftover folder",
      path: "/home/me/.t3/worktrees/old repro",
      bytes: { frees: 400 * MB, apparent: 400 * MB, shared: 0, precision: "lower-bound" },
      verdict: "orphan",
      evidence: ["No worktree or thread points to it."],
      command: ["rm", "-rf", "--", "/home/me/.t3/worktrees/old repro"],
      // oxlint-disable-next-line unicorn/no-thenable -- the source API names it `then`; an array is no thenable.
      then: ["pnpm", "store", "prune"],
    },
    {
      key: "done-worktree",
      what: "T3 Code worktree of whatfrees on feat/x",
      path: "/home/me/.t3/worktrees/whatfrees/feat-x",
      bytes: {
        frees: 300 * MB,
        apparent: 1000 * MB,
        shared: 700 * MB,
        precision: "exact",
        measuredAt: "2026-12-04T09:00:00.000Z",
      },
      verdict: "safe",
      evidence: ["Clean, pushed and untouched for 3 days."],
      command: [
        "whatfrees",
        "check",
        "--require=safe",
        "/home/me/.t3/worktrees/whatfrees/feat-x",
        "&&",
        "git",
        "-C",
        "/home/me/whatfrees",
        "worktree",
        "remove",
        "/home/me/.t3/worktrees/whatfrees/feat-x",
      ],
    },
    {
      key: "pg-data",
      what: "Docker volume pg-data",
      bytes: { frees: 200 * MB, apparent: 200 * MB, shared: 0, precision: "owner" },
      verdict: "ask",
      evidence: ["No container uses it."],
      command: ["docker", "volume", "rm", "pg-data"],
    },
    {
      key: "tiny",
      what: "small cache",
      bytes: { frees: MB, apparent: MB, shared: 0, precision: "owner" },
      verdict: "safe",
      command: ["uv", "cache", "prune"],
    },
  ],
});

it("keeps the shape of whatfrees/report@1", async () => {
  const report: Report = await scan({ sources: [owners], cache: false, min: 50 * MB, exact: true });
  expect(report.schema).toBe(REPORT_SCHEMA);
  expect(report.disk.length).toBeGreaterThan(0);
  const stable = {
    ...report,
    disk: report.disk.map(() => ({ path: "<path>", free: 0, total: 0 })),
    unexplained: report.unexplained.map(() => ({
      path: "<path>",
      used: 0,
      explained: 0,
      bytes: 0,
    })),
    // Whether the machine's disk holds 10 GB no entry explains is no part of the shape.
    next: report.next.filter((step) => !step.command.startsWith("whatfrees map")),
    budget: { ...report.budget, spent: 0 },
  };
  expect(stable).toMatchSnapshot();
});
