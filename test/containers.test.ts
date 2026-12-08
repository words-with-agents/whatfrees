import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import { scan } from "../src/index.ts";
import { parseSize } from "../src/sources/containers.ts";
import { docker } from "../src/sources/docker.ts";

const base = mkdtempSync(join(realpathSync(tmpdir()), "whatfrees-containers-"));
const bin = join(base, "bin");
const empty = join(base, "empty");
const home = join(base, "home");
mkdirSync(bin);
mkdirSync(empty);
mkdirSync(home);

const saved = { ...process.env };
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

/** Points the scan at `PATH`, `DOCKER_HOST` and no real home. */
function env(vars: Record<string, string | undefined>): void {
  const overrides = {
    HOME: home,
    XDG_CACHE_HOME: join(base, "cache"),
    XDG_RUNTIME_DIR: empty,
    DOCKER_HOST: undefined,
    DOCKER_CONTEXT: undefined,
    DOCKER_CONFIG: undefined,
    BUILDX_BUILDER: undefined,
    BUILDX_CONFIG: undefined,
    ...vars,
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/** A `PATH` whose first directory holds a `name` that runs `script`; the system tools stay after it. */
function fake(name: string, script: string): string {
  const dir = mkdtempSync(join(bin, `${name}-`));
  writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`);
  chmodSync(join(dir, name), 0o755);
  return `${dir}:/usr/bin:/bin`;
}

const answers = (name: string, args: string, json: unknown) =>
  fake(name, `[ "$*" = "${args}" ] || exit 2\ncat <<'EOF'\n${JSON.stringify(json)}\nEOF`);

const appId = `sha256:${"a".repeat(64)}`;
const localId = `sha256:${"b".repeat(64)}`;
const untaggedId = `sha256:${"c".repeat(64)}`;
const multiId = `sha256:${"d".repeat(64)}`;

// The same Docker state through the API and the verbose CLI formatter.
const dockerApi = {
  LayersSize: 900e6,
  Images: [
    {
      Id: appId,
      RepoTags: ["app:1"],
      RepoDigests: ["app@sha256:aa"],
      Size: 500e6,
      SharedSize: 100e6,
      Containers: 0,
    },
    {
      Id: localId,
      RepoTags: ["local:1"],
      RepoDigests: [],
      Size: 150e6,
      SharedSize: 50e6,
      Containers: 0,
    },
    { RepoTags: ["<none>:<none>"], Size: 300e6, SharedSize: 100e6, Containers: 0 },
    { RepoTags: ["db:1"], Size: 300e6, SharedSize: 0, Containers: 1 },
  ],
  Containers: [
    { State: "exited", SizeRw: 4000 },
    { State: "created", SizeRw: 200 },
    { State: "running", SizeRw: 9000 },
  ],
  Volumes: [
    { Name: "pg", UsageData: { RefCount: 1, Size: 2e9 } },
    { Name: "scratch", UsageData: { RefCount: 0, Size: 3e6 } },
    { Name: "a".repeat(64), UsageData: { RefCount: 0, Size: 500 } },
  ],
  BuildCache: [
    { InUse: false, Shared: false, Size: 8000 },
    { InUse: false, Shared: true, Size: 4000 },
    { InUse: false, Size: 5000 },
    { InUse: true, Shared: false, Size: 999 },
  ],
};
const dockerCli = {
  Images: [
    { Repository: "localhost/app", Tag: "1", ID: appId, Containers: "0", UniqueSize: "400MB" },
    {
      Repository: "<none>",
      Tag: "<none>",
      ID: untaggedId,
      Containers: "0",
      UniqueSize: "200MB",
    },
    { Repository: "undefined", Tag: "latest", ID: "cafe0123", Containers: "0", UniqueSize: "1MB" },
    { Repository: "db", Tag: "1", Containers: "1", UniqueSize: "300MB" },
  ],
  Containers: [
    { State: "exited", Size: "4kB" },
    { State: "created", Size: "200B" },
    { State: "running", Size: "9kB" },
  ],
  Volumes: [
    { Name: "pg", Links: "1", Size: "2GB" },
    { Name: "scratch", Links: "0", Size: "3MB" },
    { Name: "a".repeat(64), Links: "0", Size: "500B" },
  ],
  BuildCache: [
    { InUse: "false", Shared: "false", Size: "8kB" },
    { InUse: "false", Shared: "true", Size: "4kB" },
    { InUse: "false", Size: "5kB" },
    { InUse: "true", Shared: "false", Size: "999B" },
  ],
};

const dfArgs = "system df -v --format {{json .}}";
// A named context with no metadata on disk: Docker resolves it, and nothing says it is remote.
const contextConfig = mkdtempSync(join(base, "context-"));
const named = `--config ${contextConfig} --context box`;
const namedArgs = `${named} ${dfArgs}`;
const namedEnv = (PATH: string) => ({ DOCKER_CONFIG: contextConfig, DOCKER_CONTEXT: "box", PATH });

function expected(endpoint: string, api: boolean, cachePinned = true) {
  return [
    [`docker:image-${appId}`, 400e6, "ask", `${endpoint} image rm ${appId}`],
    ...(api
      ? [
          ["docker:dangling-images", 200e6, "safe", `${endpoint} image prune -f`],
          [`docker:image-${localId}`, 100e6, "ask", `${endpoint} image rm ${localId}`],
        ]
      : [[`docker:image-${untaggedId}`, 200e6, "ask", `${endpoint} image rm ${untaggedId}`]]),
    ["docker:volume-scratch", 3e6, "ask", `${endpoint} volume rm scratch`],
    [
      "docker:build-cache",
      8000,
      cachePinned ? "safe" : "ask",
      `${endpoint} builder prune -a${cachePinned ? " -f" : ""}`,
    ],
    ["docker:stopped-containers", 4200, "ask", `${endpoint} container prune`],
    [`docker:volume-${"a".repeat(64)}`, 500, "ask", `${endpoint} volume rm ${"a".repeat(64)}`],
  ];
}

function summarize(report: Awaited<ReturnType<typeof scan>>) {
  return report.entries.map((e) => [e.id, e.bytes.frees, e.verdict, e.command] as const);
}

it.each(["box", "Box"])("asks when a stored Buildx builder shadows context %s", async (context) => {
  const config = mkdtempSync(join(base, "shadow-"));
  const buildx = mkdtempSync(join(base, "buildx-"));
  mkdirSync(join(buildx, "instances"));
  writeFileSync(join(buildx, "instances/box"), "{}");
  const endpoint = `--config ${config} --context ${context}`;
  env({
    DOCKER_CONFIG: config,
    DOCKER_CONTEXT: context,
    BUILDX_CONFIG: buildx,
    PATH: answers("docker", `${endpoint} ${dfArgs}`, dockerCli),
  });
  const report = await scan({ only: ["docker"], cache: false });
  expect(summarize(report)).toEqual(expected(`docker ${endpoint}`, false, false));
  const cache = report.entries.find((e) => e.id === "docker:build-cache")!;
  expect(cache.bytes).toMatchObject({ frees: 8000, precision: "upper-bound" });
  expect(cache.evidence.join(" ")).toMatch(/builder named box shadows/);
});

describe("docker", () => {
  let server: Server;
  const socket = join(base, "docker.sock");
  const hung = join(base, "hung.sock");
  const sockets: ReturnType<typeof createNetServer>[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/system/df") res.end(JSON.stringify(dockerApi));
      else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    // Accepts the connection and never answers, like a daemon stuck on a slow disk.
    const stuck = createNetServer(() => {});
    sockets.push(stuck);
    await new Promise<void>((resolve) => stuck.listen(hung, resolve));
  });
  afterAll(() => {
    server.close();
    for (const stuck of sockets) stuck.close();
  });

  it("reads the daemon's own numbers from its socket, with no docker CLI", async () => {
    env({ DOCKER_HOST: ` unix://${socket} `, DOCKER_CONTEXT: "default", PATH: empty });
    const report = await scan({ only: ["docker"], cache: false });
    expect(summarize(report)).toEqual(expected(`docker --host unix://${socket}`, true));
    for (const entry of report.entries) {
      expect(entry.bytes.precision).toBe(
        entry.id.startsWith("docker:image-") ||
          (process.platform === "darwin" && entry.id !== "docker:dangling-images")
          ? "upper-bound"
          : "owner",
      );
    }
    expect(report.entries.every((e) => e.path === undefined)).toBe(true);
    expect(report.totals.safe).toBe(200e6 + 8000);
    expect(report.totals.ask).toBe(400e6 + 100e6 + 3e6 + 4200 + 500);
    expect(report.entries.find((e) => e.id === `docker:volume-${"a".repeat(64)}`)!.what).toMatch(
      /anonymous/,
    );
  });

  it("pins each unused image by ID and asks even when it has a repository digest", async () => {
    env({ DOCKER_HOST: `unix://${socket}`, DOCKER_CONTEXT: "default", PATH: empty });
    const ctx = { home, env: process.env, roots: [], signal: new AbortController().signal };
    const images = (await docker.entries({ ...ctx, platform: "linux" })).filter((e) =>
      e.key?.startsWith("image-"),
    );
    expect(images.map((e) => [e.key, e.verdict, e.command.slice(-3).join(" ")])).toEqual([
      [`image-${appId}`, "ask", `image rm ${appId}`],
      [`image-${localId}`, "ask", `image rm ${localId}`],
    ]);
    expect(images[0]!.bytes?.precision).toBe("upper-bound");
    const evidence = images[0]!.evidence?.join(" ");
    expect(evidence).toMatch(/check whether any container mounts it/i);
    expect(evidence).toMatch(/digest alone doesn't show/);
    expect(evidence).toMatch(/keep a parent image as a dangling image/);
  });

  it("keeps the images a container uses, and the untagged ones for image prune -f", async () => {
    const both = createServer((_, res) =>
      res.end(
        JSON.stringify({
          Images: [
            {
              Id: appId,
              RepoTags: ["db:1"],
              RepoDigests: ["db@sha256:cc"],
              Size: 300e6,
              Containers: 1,
            },
            {
              RepoTags: ["<none>:<none>"],
              RepoDigests: ["<none>@<none>"],
              Size: 9e6,
              Containers: 0,
            },
            {
              Id: multiId,
              RepoTags: ["multi:1", "multi:2"],
              RepoDigests: ["multi@sha256:dd"],
              Size: 60e6,
              Containers: 0,
            },
          ],
        }),
      ),
    );
    const path = join(base, "images.sock");
    await new Promise<void>((resolve) => both.listen(path, resolve));
    try {
      env({ DOCKER_HOST: `unix://${path}`, DOCKER_CONTEXT: "default", PATH: empty });
      const ctx = { home, env: process.env, roots: [], signal: new AbortController().signal };
      const entries = await docker.entries({ ...ctx, platform: "linux" });
      expect(entries.map((e) => [e.key, e.verdict, e.bytes?.precision])).toEqual([
        ["dangling-images", "safe", "owner"],
        [`image-${multiId}`, "ask", "upper-bound"],
      ]);
      expect(entries[1]!.evidence?.join(" ")).toMatch(/2 tags; Docker may refuse/);
      expect(entries[1]!.command.slice(-3)).toEqual(["image", "rm", multiId]);
    } finally {
      both.close();
    }
  });

  it("qualifies macOS VM sizes without capping image prune at its unique bytes", async () => {
    env({ DOCKER_HOST: `unix://${socket}`, DOCKER_CONTEXT: "default", PATH: empty });
    const ctx = { home, env: process.env, roots: [], signal: new AbortController().signal };
    const linux = await docker.entries({ ...ctx, platform: "linux" });
    const mac = await docker.entries({ ...ctx, platform: "darwin" });
    expect(mac.length).toBe(linux.length);
    expect(mac.find((e) => e.key === "dangling-images")?.bytes?.precision).toBe("owner");
    expect(mac.find((e) => e.key === `image-${appId}`)?.bytes?.precision).toBe("upper-bound");
    expect(mac.find((e) => e.key === "build-cache")?.bytes?.precision).toBe("upper-bound");
    expect(mac.map((e) => e.bytes?.frees)).toEqual(linux.map((e) => e.bytes?.frees));
    expect(mac.every((e) => e.evidence?.some((line) => /VM disk/.test(line)))).toBe(true);
  });

  it("keeps the build cache's bytes and asks when Buildx may prune another builder", async () => {
    const config = mkdtempSync(join(base, "buildx-"));
    const cases: [Record<string, string>, () => void, RegExp][] = [
      [{ BUILDX_BUILDER: "separate" }, () => {}, /BUILDX_BUILDER/],
      [
        {},
        () => writeFileSync(join(config, "config.json"), '{"aliases":{"builder":"buildx"}}'),
        /aliases/,
      ],
      [
        {},
        () => {
          rmSync(join(config, "config.json"));
          mkdirSync(join(config, "buildx"));
          writeFileSync(join(config, "buildx/current"), '{"Key":"x","Name":"remote-builder"}');
        },
        /remote-builder/,
      ],
    ];
    for (const [vars, setup, why] of cases) {
      setup();
      env({ DOCKER_HOST: `unix://${socket}`, DOCKER_CONFIG: config, PATH: empty, ...vars });
      const report = await scan({ only: ["docker"], cache: false });
      expect(summarize(report)).toEqual(expected(`docker --host unix://${socket}`, true, false));
      const cache = report.entries.find((e) => e.id === "docker:build-cache")!;
      expect(cache.bytes).toMatchObject({ frees: 8000, precision: "upper-bound" });
      expect(cache.evidence.join(" ")).toMatch(why);
    }
  });

  it("skips a daemon on another machine: its bytes aren't on this disk", async () => {
    const marker = join(base, "docker-ran");
    const cli = fake("docker", `: > '${marker}'; exit 1`);
    const config = mkdtempSync(join(base, "remote-context-"));
    const meta = join(config, "contexts/meta", createHash("sha256").update("far").digest("hex"));
    mkdirSync(meta, { recursive: true });
    writeFileSync(
      join(meta, "meta.json"),
      JSON.stringify({ Name: "far", Endpoints: { docker: { Host: "ssh://me@far" } } }),
    );
    for (const vars of [
      { DOCKER_HOST: "tcp://10.0.0.2:2376" },
      { DOCKER_HOST: "10.0.0.2:2375" },
      { DOCKER_HOST: "ssh://me@far" },
      { DOCKER_CONFIG: config, DOCKER_CONTEXT: "far" },
    ]) {
      env({ ...vars, PATH: cli });
      const report = await scan({ only: ["docker"], cache: false });
      expect(report.entries).toEqual([]);
      expect(report.skipped).toEqual([
        {
          source: "docker",
          reason: "remote",
          message: expect.stringMatching(/aren.t on this disk/),
        },
      ]);
      expect(report.totals).toEqual({ safe: 0, orphan: 0, ask: 0, unsaved: 0 });
    }
    expect(existsSync(marker)).toBe(false);
  });

  it("uses the portable CLI format and does not infer a dangling image from the first tag", async () => {
    env(namedEnv(answers("docker", namedArgs, dockerCli)));
    const report = await scan({ only: ["docker"], cache: false });
    expect(report.skipped).toEqual([]);
    expect(summarize(report)).toEqual(expected(`docker ${named}`, false));
    const ctx = { home, env: process.env, roots: [], signal: new AbortController().signal };
    const mac = await docker.entries({ ...ctx, platform: "darwin" });
    expect(mac.find((e) => e.key === `image-${appId}`)?.bytes).toMatchObject({
      frees: 400e6,
      precision: "upper-bound",
    });
  });

  it("prefers DOCKER_HOST when an explicit context is also set", async () => {
    env({
      DOCKER_HOST: `unix://${socket}`,
      DOCKER_CONTEXT: "remote",
      PATH: empty,
    });
    const report = await scan({ only: ["docker"], cache: false });
    expect(report.skipped).toEqual([]);
    expect(summarize(report)).toEqual(expected(`docker --host unix://${socket}`, true));
  });

  it("pins saved and explicit contexts instead of reading a live discovered socket", async () => {
    const config = mkdtempSync(join(base, "config-"));
    writeFileSync(join(config, "config.json"), JSON.stringify({ currentContext: "desktop-linux" }));
    const runtime = mkdtempSync(join(base, "runtime-"));
    symlinkSync(socket, join(runtime, "docker.sock"));
    for (const context of [undefined, "remote"]) {
      const selected = context ?? "desktop-linux";
      const endpoint = `--config ${config} --context ${selected}`;
      env({
        DOCKER_CONFIG: config,
        DOCKER_CONTEXT: context,
        XDG_RUNTIME_DIR: runtime,
        PATH: answers("docker", `${endpoint} ${dfArgs}`, dockerCli),
      });
      const report = await scan({ only: ["docker"], cache: false });
      expect(report.skipped).toEqual([]);
      expect(summarize(report)).toEqual(expected(`docker ${endpoint}`, false));
    }
  });

  it("uses the CLI when the socket answers something that isn't Docker's API", async () => {
    const other = createServer((_req, res) => {
      res.statusCode = 400;
      res.end("{}");
    });
    const path = join(base, "other.sock");
    await new Promise<void>((resolve) => other.listen(path, resolve));
    const endpoint = `--host unix://${path}`;
    env({
      DOCKER_HOST: `unix://${path}`,
      PATH: answers("docker", `${endpoint} ${dfArgs}`, dockerCli),
    });
    const report = await scan({ only: ["docker"], cache: false });
    other.close();
    expect(summarize(report)).toEqual(expected(`docker ${endpoint}`, false));
  });

  it("reports nothing for an unused daemon: no empty entries", async () => {
    const dir = answers("docker", namedArgs, {
      Images: [{ Repository: "db", Tag: "1", Containers: "1", UniqueSize: "300MB" }],
    });
    env(namedEnv(dir));
    const report = await scan({ only: ["docker"], cache: false });
    expect(report.entries).toEqual([]);
    expect(report.skipped).toEqual([]);
  });

  it("finds nothing, and no error, when Docker isn't there", async () => {
    // A socket path nobody listens on, a context that needs the CLI with none on PATH, a stale socket file.
    const stale = join(base, "stale.sock");
    writeFileSync(stale, "");
    for (const vars of [
      { DOCKER_HOST: `unix://${join(base, "none.sock")}` },
      { DOCKER_CONFIG: contextConfig, DOCKER_CONTEXT: "box" },
      { DOCKER_HOST: `unix://${stale}` },
    ]) {
      env({ ...vars, PATH: empty });
      const report = await scan({ only: ["docker"], cache: false });
      expect(report.entries).toEqual([]);
      expect(report.skipped).toEqual([]);
    }
  });

  it("detects from the socket files without running anything", () => {
    const ctx = (vars: Record<string, string>, home: string) => ({
      platform: "linux" as const,
      home,
      env: vars,
      roots: [],
      signal: new AbortController().signal,
    });
    expect(docker.detect(ctx({ DOCKER_HOST: `unix://${socket}` }, home))).toBe(true);
    expect(docker.detect(ctx({ DOCKER_HOST: "ssh://box" }, home))).toBe(true);
    expect(docker.detect(ctx({ DOCKER_HOST: `unix://${join(base, "none.sock")}` }, home))).toBe(
      false,
    );
    mkdirSync(join(home, ".orbstack/run"), { recursive: true });
    writeFileSync(join(home, ".orbstack/run/docker.sock"), "");
    expect(docker.detect(ctx({ XDG_RUNTIME_DIR: empty }, home))).toBe(true);
    rmSync(join(home, ".orbstack"), { recursive: true });
  });

  it("skips Docker when the daemon doesn't answer in the budget", async () => {
    env({ DOCKER_HOST: `unix://${hung}`, PATH: empty });
    const started = performance.now();
    const report = await scan({ only: ["docker"], cache: false, budget: 0.4 });
    expect(report.skipped).toEqual([{ source: "docker", reason: "budget" }]);
    expect(report.partial).toBe(true);
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it("skips Docker when the CLI hangs past the budget", async () => {
    env(namedEnv(fake("docker", "exec sleep 30")));
    const report = await scan({ only: ["docker"], cache: false, budget: 0.4 });
    expect(report.skipped).toEqual([{ source: "docker", reason: "budget" }]);
  });

  it("skips Docker with the CLI's message when it fails", async () => {
    env(namedEnv(fake("docker", "echo 'permission denied' >&2; exit 1")));
    const report = await scan({ only: ["docker"], cache: false });
    expect(report.skipped).toEqual([
      { source: "docker", reason: "error", message: "permission denied" },
    ]);
  });
});

describe("parseSize", () => {
  it("reads go-units sizes", () => {
    expect(
      ["0B", "4.1kB", "5.666MB", "2.079GB (virtual 3GB)", "1.5TB", "N/A"].map(parseSize),
    ).toEqual([0, 4100, 5666000, 2079000000, 1.5e12, 0]);
  });
});
