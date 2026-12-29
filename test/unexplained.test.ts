import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { openCache } from "../src/cache.ts";
import { mounts } from "../src/mounts.ts";
import { summarize } from "../src/summary.ts";
import { scanWith } from "../src/scan.ts";
import { MAP_SCHEMA, type Entry, type MapReport } from "../src/schema.ts";
import { mapExclusions, mapKey, mapStamp, ownedByDisk } from "../src/unexplained.ts";
import { exampleSource } from "./fixture.ts";

vi.mock("node:fs/promises", { spy: true });
afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("does not suggest a CLI map for custom sources", async () => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(statfs).mockResolvedValue(
    Object.assign(await actual.statfs("/"), { blocks: 10 ** 9, bfree: 0 }),
  );
  const { report } = await scanWith({
    sources: [exampleSource("/unused", { id: "local-custom", entries: () => [] })],
    only: ["local-custom"],
    cache: false,
  });
  expect(report.unexplained[0]?.bytes).toBeGreaterThan(10 * 1024 ** 3);
  expect(report.next.some(({ command }) => command.startsWith("whatfrees map"))).toBe(false);
});

it("resolves a separate home mount, including macOS Data firmlinks", async () => {
  const data = "/System/Volumes/Data";
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(stat).mockImplementation(async (path) =>
    Object.assign(await actual.stat("/"), {
      dev: String(path).startsWith(data) || String(path).startsWith("/home") ? 2 : 1,
    }),
  );
  vi.mocked(readFile).mockResolvedValue("/Users\tUsers\n/private\tprivate\n");
  const layout = await mounts("darwin");
  expect((await layout.view("/home/alice", 2)).path).toBe("/home");
  const diskPath = layout.canonical;
  expect(diskPath("/Users/alice", 2)).toBe(`${data}/Users/alice`);
  expect(diskPath("/private/var", 2)).toBe(`${data}/private/var`);
  expect(diskPath("/Users/alice/mounted", 3)).toBe("/Users/alice/mounted");
  expect((await layout.view("/Users/alice", 2)).path).toBe(data);
});

it("keeps alternate-path bind mounts out of the parent walk", async () => {
  vi.mocked(readFile).mockResolvedValue(
    "1 0 8:1 / / rw - ext4 /dev/sda1 rw\n" +
      "2 1 8:1 /var/source /bind\\040view rw - ext4 /dev/sda1 rw\n",
  );
  const layout = await mounts("linux");
  const root = await layout.view("/", 1);
  const bind = await layout.view("/bind view/child", 1);
  expect(root.whole).toBe(false);
  expect(bind).toMatchObject({ path: "/bind view", volume: root.volume, whole: false });
  expect(layout.place("/bind view/owned", 1)).toEqual(layout.place("/var/source/owned", 1));
  expect(mapExclusions(root, "/", [], layout.boundaries("/"))).toEqual(["/bind view"]);
  expect(mapExclusions(bind, "/bind view", [{ path: "/var/source/owned", bytes: 1 }], [])).toEqual([
    "/bind view/owned",
  ]);
});

it.each([
  ["cache", 4096, 1],
  ["other", 8192, 1],
  ["cache", 64 * 4096, 64],
] as const)("counts /bind/%s and its source once (%i bytes)", async (folder, expected, count) => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.stubEnv("HOME", "/bind");
  vi.mocked(readFile).mockResolvedValue(
    "1 0 8:1 / / rw - ext4 /dev/sda1 rw\n" + "2 1 8:1 /var/source /bind rw - ext4 /dev/sda1 rw\n",
  );
  vi.mocked(realpath).mockImplementation(async (path) => String(path));
  vi.mocked(stat).mockResolvedValue(await actual.stat("/"));
  vi.mocked(statfs).mockResolvedValue(await actual.statfs("/"));
  vi.mocked(lstat).mockResolvedValue(await actual.lstat("/"));
  const source = exampleSource("/", {
    entries: () =>
      Array.from({ length: count }, (_, i) => (i ? String(i) : ""))
        .flatMap((suffix) => [`/var/source/cache${suffix}`, `/bind/${folder}${suffix}`])
        .map((path) => ({
          path,
          what: "cache",
          command: ["rm", "-rf", "--", path] as const,
          verdict: "safe" as const,
          bytes: { apparent: 4096, frees: 4096, shared: 0, precision: "exact" as const },
        })),
  });
  const { report } = await scanWith(
    { sources: [source], cache: false },
    undefined,
    await mounts("linux"),
  );
  expect(readFile).toHaveBeenCalledTimes(1);
  expect(realpath).toHaveBeenCalledTimes(4);
  expect(stat).toHaveBeenCalledTimes(2);
  expect(statfs).toHaveBeenCalledTimes(2);
  expect(lstat).toHaveBeenCalledTimes(2 * count);
  expect(report.disk).toHaveLength(1);
  expect(report.unexplained[0]?.explained).toBe(expected);
  expect(summarize(structuredClone(report)).verdicts.safe).toMatchObject({
    atLeast: expected,
    atMost: expected,
    entries: expected / 4096,
  });
});

it("does not replay a whole-disk map with an in-place bind excluded", async () => {
  const cache = await openCache("/dev/null");
  vi.mocked(readFile).mockResolvedValue(
    "1 0 8:1 / / rw - ext4 /dev/sda1 rw\n" +
      "2 1 8:1 /fixture /fixture rw - ext4 /dev/sda1 rw\n" +
      "3 1 8:2 / /other rw - ext4 /dev/sda2 rw\n",
  );
  const layout = await mounts("linux");
  const root = await layout.view("/", (await stat("/")).dev);
  const exclude = mapExclusions(root, "/", [], layout.boundaries("/"));
  expect(exclude).toEqual(["/fixture", "/other"]);
  const map: MapReport = {
    schema: MAP_SCHEMA,
    path: "/",
    used: 100,
    explained: 0,
    mapped: 50,
    unreadable: { bytes: 50, folders: 0, paths: [] },
    rows: [],
    mappedAt: new Date().toISOString(),
    ms: 10,
  };
  cache.setFact(mapKey(root, JSON.stringify([[], []])), mapStamp(exclude), map);
  const { report } = await scanWith({ only: [] }, cache, layout);
  expect(report.unexplained.find(({ path }) => path === "/")?.mappedAt).toBeUndefined();
  expect(root.whole).toBe(false);
});

it("reports a disk that is not a plain mount as partial and keeps no map for it", async () => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(statfs).mockResolvedValue(
    Object.assign(await actual.statfs("/"), { blocks: 10 ** 9, bfree: 0 }),
  );
  vi.stubEnv("HOME", "/");
  const mountsOf = (table: string) => {
    vi.mocked(readFile).mockResolvedValue(table);
    return mounts("linux");
  };
  const plain = await mountsOf("1 0 8:1 / / rw - ext4 /dev/sda1 rw\n");
  expect(
    (await scanWith({ only: [], cache: false }, undefined, plain)).report.unexplained[0],
  ).not.toHaveProperty("partial");
  const { report } = await scanWith(
    { only: [], cache: false },
    undefined,
    await mountsOf("1 0 8:1 /var/source / rw - ext4 /dev/sda1 rw\n"),
  );
  expect(report.unexplained[0]).toMatchObject({ path: "/", partial: true });
  expect(report.next.some(({ command }) => command.startsWith("whatfrees map"))).toBe(false);
});

it("reports a Btrfs pool once without suggesting a whole-filesystem map", async () => {
  vi.mocked(readFile).mockResolvedValue(
    "1 0 0:40 /root / rw - btrfs /dev/sda1 rw\n" + "2 1 0:41 /home /home rw - btrfs /dev/sda1 rw\n",
  );
  const layout = await mounts("linux");
  const root = await layout.view("/", 40);
  expect(await layout.view("/home/alice", 41)).toMatchObject({ volume: root.volume, whole: false });
  expect(await layout.view("/unmounted-subvolume", 42)).toMatchObject({ path: "/", whole: false });
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(statfs).mockResolvedValue(
    Object.assign(await actual.statfs("/"), { blocks: 10 ** 9, bfree: 0 }),
  );
  vi.mocked(stat).mockImplementation(async (path) =>
    Object.assign(await actual.stat("/"), { dev: String(path).startsWith("/home") ? 41 : 40 }),
  );
  vi.stubEnv("HOME", "/home");
  const { report } = await scanWith({ only: [], cache: false }, undefined, layout);
  expect(report.disk.map(({ path }) => path)).toEqual(["/"]);
  expect(report.next.some(({ command }) => command.startsWith("whatfrees map"))).toBe(false);
});

it("resolves inspection aliases without claiming their disk space", async () => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(lstat).mockResolvedValue(await actual.lstat("/"));
  const entry = (path: string): Entry => ({
    path,
    id: path,
    source: "ollama",
    what: "model",
    bytes: { frees: 1, apparent: 1, shared: 0, precision: "exact" },
    verdict: "ask",
    evidence: [],
    command: "ollama rm model",
    lastUsed: null,
  });
  const entries = [entry("/model"), entry("/alias")];
  const { owned, aliases } = await ownedByDisk(
    entries,
    Infinity,
    () => ({ path: "/model", volume: "disk" }),
    entries,
    new Set(entries),
  );
  expect(aliases.get("/alias")).toBe("/model");
  expect(owned.size).toBe(0);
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
  const { owned } = await ownedByDisk(
    [entry(tmp), entry(`${tmp}/nested-mount`), entry(`${tmp}/same-device`)],
    Infinity,
    (path, dev) => ({ path, volume: String(dev) }),
  );
  expect(owned.get("1")).toEqual([{ path: tmp, bytes: 1 }]);
  expect(owned.get("2")).toEqual([{ path: `${tmp}/nested-mount`, bytes: 1 }]);
});

it("replays a recent mount map only for the matching scope, never with --exact", async () => {
  const cache = await openCache("/dev/null");
  vi.mocked(readFile).mockResolvedValue(
    "1 0 8:1 / / rw - ext4 /dev/sda1 rw\n" + "2 1 8:2 / /other rw - ext4 /dev/sda2 rw\n",
  );
  const layout = await mounts("linux");
  const view = await layout.view("/", (await stat("/")).dev);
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
  cache.setFact(
    mapKey(view, JSON.stringify([[], []])),
    mapStamp(layout.boundaries("/").sort()),
    map,
  );
  const report = async (options: Parameters<typeof scanWith>[0]) =>
    (await scanWith({ only: [], ...options }, cache, layout)).report.unexplained.find(
      ({ path }) => path === "/",
    );
  expect(await report({})).toMatchObject({ largest: map.rows, mappedAt: map.mappedAt });
  expect((await report({ exact: true }))?.mappedAt).toBeUndefined();
  expect((await report({ only: ["npm"], budget: 0 }))?.mappedAt).toBeUndefined();
  expect((await report({ roots: ["/tmp"] }))?.mappedAt).toBeUndefined();
});

it("rejects replay when discovery changes the owned paths with the same flags", async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), "whatfrees-map-scope-"));
  try {
    vi.stubEnv("HOME", home);
    vi.stubEnv("NPM_CONFIG_CACHE", join(home, "missing"));
    const alternate = join(home, "alternate");
    await mkdir(join(alternate, "_cacache"), { recursive: true });
    await writeFile(join(alternate, "_cacache/blob"), Buffer.alloc(1024 * 1024));
    const cache = await openCache("/dev/null");
    vi.mocked(readFile).mockResolvedValue("1 0 8:1 / / rw - ext4 /dev/sda1 rw\n");
    const layout = await mounts("linux");
    const view = await layout.view(home, (await stat(home)).dev);
    const scan = async () => {
      const { report } = await scanWith({ only: ["npm"] }, cache, layout);
      return report.unexplained.find(({ path }) => path === view.path);
    };
    const map: MapReport = {
      schema: MAP_SCHEMA,
      path: view.path,
      used: 2 * 1024 * 1024,
      explained: 0,
      mapped: 1024 * 1024,
      unreadable: { bytes: 0, folders: 0, paths: [] },
      rows: [
        {
          path: layout.canonical(alternate, (await stat(home)).dev),
          bytes: 1024 * 1024,
          kind: "folder",
          depth: 0,
        },
      ],
      mappedAt: new Date().toISOString(),
      ms: 10,
    };
    cache.setFact(
      mapKey(view, JSON.stringify([["npm"], []])),
      mapStamp(layout.boundaries(view.path).sort()),
      map,
    );
    expect(await scan()).toMatchObject({ largest: map.rows, mappedAt: map.mappedAt });
    vi.stubEnv("NPM_CONFIG_CACHE", alternate);
    const changed = await scan();
    expect(changed?.explained).toBeGreaterThanOrEqual(1024 * 1024);
    expect(changed?.mappedAt).toBeUndefined();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
