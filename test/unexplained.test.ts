import { lstat, readFile, stat } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { openCache } from "../src/cache.ts";
import { diskPaths, mountRoot } from "../src/mounts.ts";
import { scanWith } from "../src/scan.ts";
import { MAP_SCHEMA, type Entry, type MapReport } from "../src/schema.ts";
import { mapKey, ownedByDisk } from "../src/unexplained.ts";

vi.mock("node:fs/promises", { spy: true });
afterEach(() => vi.restoreAllMocks());

it("resolves a separate home mount, including macOS Data firmlinks", async () => {
  const data = "/System/Volumes/Data";
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(stat).mockImplementation(async (path) =>
    Object.assign(await actual.stat("/"), {
      dev: String(path).startsWith(data) || String(path).startsWith("/home") ? 2 : 1,
    }),
  );
  vi.mocked(readFile).mockResolvedValue("/Users\tUsers\n/private\tprivate\n");
  expect(await mountRoot("/home/alice", 2)).toBe("/home");
  const diskPath = await diskPaths("darwin");
  expect(diskPath("/Users/alice", 2)).toBe(`${data}/Users/alice`);
  expect(diskPath("/private/var", 2)).toBe(`${data}/private/var`);
  expect(diskPath("/Users/alice/mounted", 3)).toBe("/Users/alice/mounted");
  expect(await mountRoot(diskPath("/Users/alice", 2), 2)).toBe(data);
});

it("keeps nested entries on another device but not on the same device", async () => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(lstat).mockImplementation(async (path) =>
    Object.assign(await actual.lstat("/"), {
      dev: String(path).endsWith("/nested-mount") ? 2 : 1,
    }),
  );
  const tmp = await actual.realpath("/tmp");
  const entry = (path: string): Entry => ({
    path,
    id: `test:${path}`,
    source: "test",
    what: "test folder",
    bytes: { frees: 1, apparent: 1, shared: 0, precision: "exact" },
    verdict: "ask",
    evidence: [],
    command: "rm",
    lastUsed: null,
  });
  const owned = await ownedByDisk(
    [entry(tmp), entry(`${tmp}/nested-mount`), entry(`${tmp}/same-device`)],
    Infinity,
    (path) => path,
  );
  expect(owned.get(1)).toEqual([{ path: tmp, bytes: 1 }]);
  expect(owned.get(2)).toEqual([{ path: `${tmp}/nested-mount`, bytes: 1 }]);
});

it("replays a recent mount map only for the matching scope, never with --exact", async () => {
  const cache = await openCache("/dev/null");
  const { dev } = await stat("/");
  const map: MapReport = {
    schema: MAP_SCHEMA,
    path: "/",
    used: 100,
    explained: 0,
    mapped: 50,
    unreadable: { bytes: 50, folders: 0, paths: [] },
    rows: [{ path: "/fixture", bytes: 50, kind: "folder", depth: 0 }],
    mappedAt: new Date().toISOString(),
    ms: 10,
  };
  cache.setFact(mapKey(dev, "/", JSON.stringify([[], []])), MAP_SCHEMA, map);
  const report = async (options: Parameters<typeof scanWith>[0]) =>
    (await scanWith({ only: [], ...options }, cache)).report.unexplained.find(
      ({ path }) => path === "/",
    );
  expect(await report({})).toMatchObject({ largest: map.rows, mappedAt: map.mappedAt });
  expect((await report({ exact: true }))?.mappedAt).toBeUndefined();
  expect((await report({ only: ["npm"], budget: 0 }))?.mappedAt).toBeUndefined();
  expect((await report({ roots: ["/tmp"] }))?.mappedAt).toBeUndefined();
});
