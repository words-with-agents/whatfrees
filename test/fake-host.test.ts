// The generic paths of the host code, run against an adapter that is not T3 Code: a fake one, with
// a few folders and a state that names versions, so nothing here depends on a real host.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { runSources } from "../src/sources.ts";
import { agentRoots } from "../src/sources/agent-roots.ts";
import { agentVersions } from "../src/sources/agent-versions.ts";
import { buildOutputSources } from "../src/sources/build-output.ts";
import { worktrees } from "../src/sources/worktrees.ts";

vi.mock("whohosts/adapters", () => ({
  adapters: [
    {
      host: { id: "fake-host", name: "Fake Host" },
      paths: (home: string) => ({
        home: `${home}/.fake`,
        worktrees: `${home}/.fake/trees`,
        stateDb: `${home}/.fake/state-2.db`,
        legacyStateDb: `${home}/.fake/state-1.db`,
        scratch: `${home}/.fake/scratch`,
        runtimeVersions: `${home}/.fake/versions`,
      }),
      state: {
        threads: () => [],
        projectRoots: () => [],
        versions: () => ({ active: "2", keep: ["2"] }),
      },
    },
  ],
}));

// The fake host has one running version, independent of the machine running the test.
vi.mock("../src/sources/process.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/sources/process.ts")>()),
  busyDirs: async () => new Set(),
  runningFrom: async () => new Set([join(home, ".fake/versions/1")]),
}));

let home: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "whatfrees-fake-host-")));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function write(path: string, data = "x") {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, data);
}

const options = () => ({
  budgetMs: Infinity,
  platform: process.platform === "darwin" ? ("darwin" as const) : ("linux" as const),
  home,
  env: { PATH: process.env.PATH },
  workers: 0,
});

describe("a host that is not T3 Code", () => {
  it("lists its worktrees folder under its own name", () => {
    mkdirSync(join(home, ".fake/trees"), { recursive: true });
    expect(agentRoots({ home, env: {} }, []).map(({ agent }) => agent)).toEqual(["Fake Host"]);
  });

  it("keeps the running version, the one its state names and every newer one", async () => {
    for (const version of ["0", "1", "2", "3"]) write(join(home, ".fake/versions", version, "bin"));
    const report = await runSources([agentVersions], options());
    const versions = report.entries.map((e) => [e.what, e.verdict] as const);
    expect(versions.sort(([a], [b]) => a.localeCompare(b))).toEqual([
      ["Fake Host 0", "safe"],
      ["Fake Host 1", "live"],
    ]);
  });

  it("reports its database and the older one beside it", async () => {
    mkdirSync(join(home, ".fake/trees"), { recursive: true });
    write(join(home, ".fake/state-2.db"));
    write(join(home, ".fake/state-1.db"));
    const old = Date.now() / 1000 - 3600;
    utimesSync(join(home, ".fake/state-1.db"), old, old);
    const report = await runSources([worktrees], options());
    expect(report.entries.map((e) => [e.id, e.what, e.verdict])).toEqual([
      ["worktrees:fake-host-database", "Fake Host's database", "ask"],
      ["worktrees:fake-host-database-superseded", "Fake Host's legacy database", "unchecked"],
    ]);
  });

  it("looks for build output in its scratch folders", async () => {
    write(join(home, ".fake/scratch/thread/site/package.json"), "{}\n");
    write(join(home, ".fake/scratch/thread/site/node_modules/vue/index.js"));
    const old = Date.now() / 1000 - 10 * 86_400;
    utimesSync(join(home, ".fake/scratch/thread"), old, old);
    utimesSync(join(home, ".fake/scratch/thread/site"), old, old);
    const report = await runSources(buildOutputSources(), options());
    expect(report.entries.map((e) => e.path!.slice(home.length + 1))).toEqual([
      ".fake/scratch/thread/site/node_modules",
    ]);
  });
});
