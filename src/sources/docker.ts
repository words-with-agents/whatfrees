// Docker's own accounting of what its images, containers, volumes and build cache take. One call
// to the daemon over its socket; the `docker` CLI answers the same question for a named context.
// OrbStack and Docker Desktop are Docker daemons with their own socket. A daemon on another
// machine is skipped: deleting there frees nothing on this disk.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { Argv } from "../command.ts";
import { defineSource, type Found, SkipSource, type SourceContext } from "../source.ts";
import { onPath, ownerBytes, parseSize, runJson } from "./containers.ts";
import { isRow, row, type Row } from "./places.ts";

interface Df {
  images: {
    id: string | undefined;
    name: string;
    tagCount: number | undefined;
    unique: number;
    used: boolean;
    dangling: boolean;
  }[];
  containers: { stopped: boolean; bytes: number }[];
  volumes: { name: string; bytes: number; used: boolean }[];
  cache: { bytes: number; used: boolean; shared: boolean }[];
}

const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter(isRow) : []);
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const errorCode = (error: unknown): string =>
  isRow(error) && typeof error.code === "string" ? error.code : "";

interface Endpoint {
  args: readonly string[];
  socket?: string;
  /** The daemon's address when it is another machine, such as `ssh://box`. */
  remote?: string;
  configDir: string;
  /** The context name, `default` for a host. */
  context: string;
}

/** Docker reads a host without a scheme, such as `10.0.0.2:2375`, as TCP. */
const isRemote = (host: string) => !/^(unix|npipe|fd):\/\//.test(host);

function hostEndpoint(host: string, configDir: string): Endpoint {
  if (!host.startsWith("unix://") || host === "unix://")
    return {
      args: ["--host", host],
      configDir,
      context: "default",
      ...(isRemote(host) ? { remote: host } : {}),
    };
  const path = host.slice("unix://".length);
  const socket = isAbsolute(path) ? path : `${process.cwd()}/${path}`;
  return { args: ["--host", `unix://${socket}`], socket, configDir, context: "default" };
}

/** A JSON file Docker or Buildx keeps; Docker falls back to its defaults when it can't load one. */
function readConfig(path: string): Row | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRow(value) ? value : undefined;
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      isGone(error) ||
      ["EACCES", "ENOTDIR"].includes(errorCode(error))
    )
      return undefined;
    throw error;
  }
}

const text = (value: unknown) => (typeof value === "string" ? value : undefined);

/** Where a named context points, from the metadata `docker context create` writes. */
function contextHost(configDir: string, context: string): string | undefined {
  const id = createHash("sha256").update(context).digest("hex");
  const meta = readConfig(join(configDir, "contexts/meta", id, "meta.json"));
  return text(row(row(meta?.Endpoints).docker).Host);
}

function endpoints(ctx: SourceContext): Endpoint[] {
  const configDir = resolve(ctx.env.DOCKER_CONFIG || join(ctx.home, ".docker"));
  const host = ctx.env.DOCKER_HOST?.trim();
  if (host) return [hostEndpoint(host, configDir)];
  const context =
    ctx.env.DOCKER_CONTEXT || text(readConfig(join(configDir, "config.json"))?.currentContext);
  if (context && context !== "default") {
    const target = contextHost(configDir, context);
    return [
      {
        args: ["--config", configDir, "--context", context],
        configDir,
        context,
        ...(target && isRemote(target) ? { remote: target } : {}),
      },
    ];
  }
  if (ctx.env.DOCKER_CONTEXT === "default")
    return [hostEndpoint("unix:///var/run/docker.sock", configDir)];
  return [
    "/var/run/docker.sock",
    ...(ctx.env.XDG_RUNTIME_DIR ? [join(ctx.env.XDG_RUNTIME_DIR, "docker.sock")] : []),
    join(ctx.home, ".docker/run/docker.sock"),
    join(ctx.home, ".docker/desktop/docker.sock"),
    join(ctx.home, ".orbstack/run/docker.sock"),
  ].flatMap((path) =>
    isAbsolute(path) && path === path.trimEnd() && existsSync(path)
      ? [hostEndpoint(`unix://${path}`, configDir)]
      : [],
  );
}

/**
 * Why `docker builder prune` might prune another builder than the measured daemon's, if it might.
 * With Buildx installed, Docker forwards `builder` to `buildx`, which prunes the selected builder.
 */
function builderNotPinned(ctx: SourceContext, endpoint: Endpoint): string | undefined {
  if (ctx.env.BUILDX_BUILDER) return `BUILDX_BUILDER selects the builder ${ctx.env.BUILDX_BUILDER}`;
  const aliases = row(readConfig(join(endpoint.configDir, "config.json"))?.aliases);
  if (aliases.builder !== undefined) return "the Docker config aliases builder to Buildx";
  const buildx = ctx.env.BUILDX_CONFIG || join(endpoint.configDir, "buildx");
  const selected = text(readConfig(join(buildx, "current"))?.Name);
  if (selected && selected !== "default" && selected !== endpoint.context)
    return `docker buildx use selected the builder ${selected}`;
  // Buildx resolves a stored (lowercase) builder before a context of the same name.
  const instance = endpoint.context.toLowerCase();
  if (existsSync(join(buildx, "instances", instance)))
    return `a Buildx builder named ${instance} shadows the context`;
  return undefined;
}

function getJson(socketPath: string, path: string, signal: AbortSignal): Promise<unknown> {
  // Loaded on use: importing node:http by name loads its fetch and WebSocket too, 15 ms at start.
  const { get } = process.getBuiltinModule("node:http");
  return new Promise((resolve, reject) => {
    get({ socketPath, path, signal }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`${socketPath} answered ${res.statusCode} to GET ${path}`));
        return;
      }
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString()));
        } catch (error) {
          reject(error);
        }
      });
    }).on("error", reject);
  });
}

const num = (value: unknown): number => (typeof value === "number" ? value : 0);
const isDangling = (tags: readonly string[]) => tags.every((tag) => tag.startsWith("<none>"));
const named = (refs: readonly string[]) => refs.filter((ref) => !ref.startsWith("<none>"));
const imageId = (value: unknown) => {
  const hash = typeof value === "string" && /^(?:sha256:)?([a-f0-9]{64})$/.exec(value)?.[1];
  return hash ? `sha256:${hash}` : undefined;
};

/** `GET /system/df`: exact bytes, the same shape since API 1.24. */
function fromApi(body: unknown): Df {
  const df = row(body);
  return {
    images: rows(df.Images).map((image) => {
      const tags = named(strings(image.RepoTags));
      const digests = named(strings(image.RepoDigests));
      const id = imageId(image.Id);
      return {
        id,
        name: tags[0] ?? digests[0] ?? id ?? "<none>",
        tagCount: tags.length,
        unique: Math.max(0, num(image.Size) - Math.max(0, num(image.SharedSize))),
        used: image.Containers !== 0,
        dangling: isDangling(strings(image.RepoTags)) && isDangling(strings(image.RepoDigests)),
      };
    }),
    containers: rows(df.Containers).map((container) => ({
      stopped: ["exited", "created", "dead"].includes(String(container.State)),
      bytes: Math.max(0, num(container.SizeRw)),
    })),
    volumes: rows(df.Volumes).map((volume) => {
      const usage = row(volume.UsageData);
      return {
        name: String(volume.Name),
        bytes: Math.max(0, num(usage.Size)),
        used: usage.RefCount !== 0,
      };
    }),
    cache: rows(df.BuildCache).map((record) => ({
      bytes: num(record.Size),
      used: record.InUse !== false,
      shared: record.Shared !== false,
    })),
  };
}

/** Verbose CLI output rounds sizes and only shows the first image reference. */
function fromCli(body: unknown): Df {
  const df = row(body);
  return {
    images: rows(df.Images).map((image) => {
      const id = imageId(image.ID);
      return {
        id,
        name:
          typeof image.Repository === "string" &&
          typeof image.Tag === "string" &&
          image.Repository !== "<none>" &&
          image.Tag !== "<none>"
            ? `${image.Repository}:${image.Tag}`
            : (id ?? "<none>"),
        tagCount: undefined,
        unique: parseSize(String(image.UniqueSize)),
        used: image.Containers !== "0",
        dangling: false,
      };
    }),
    containers: rows(df.Containers).map((container) => ({
      stopped: ["exited", "created", "dead"].includes(String(container.State)),
      bytes: parseSize(String(container.Size)),
    })),
    volumes: rows(df.Volumes).map((volume) => ({
      name: String(volume.Name),
      bytes: parseSize(String(volume.Size)),
      used: volume.Links !== "0",
    })),
    cache: rows(df.BuildCache).map((record) => ({
      bytes: parseSize(String(record.Size)),
      used: record.InUse !== "false",
      shared: record.Shared !== "false",
    })),
  };
}

/** A socket nobody listens on: Docker isn't running, which isn't an error. */
const isGone = (error: unknown) =>
  ["ECONNREFUSED", "ENOENT", "ENOTSOCK"].includes(errorCode(error));

async function read(ctx: SourceContext): Promise<Found[]> {
  const hasCli = onPath(ctx, "docker");
  for (const endpoint of endpoints(ctx)) {
    const { args, socket, remote } = endpoint;
    if (remote !== undefined)
      throw new SkipSource("remote", `Docker runs on ${remote}; its bytes aren't on this disk.`);
    const unpinned = builderNotPinned(ctx, endpoint);
    if (socket !== undefined) {
      try {
        return onMac(
          ctx,
          found(fromApi(await getJson(socket, "/system/df", ctx.signal)), args, unpinned),
        );
      } catch (error) {
        if (isGone(error)) continue;
        if (!hasCli || ctx.signal.aborted) throw error;
      }
    }
    if (!hasCli) continue;
    const df = await runJson(
      "docker",
      [...args, "system", "df", "-v", "--format", "{{json .}}"],
      ctx,
    );
    return onMac(ctx, found(fromCli(df), args, unpinned));
  }
  return [];
}

const sum = <T>(items: readonly T[], pick: (item: T) => number) =>
  items.reduce((total, item) => total + pick(item), 0);

/**
 * On macOS Docker keeps its data in a VM disk file (Docker.raw) that only shrinks when Docker Desktop
 * trims it, so pruning frees the engine's bytes inside the VM, not at once on the host disk.
 */
function onMac(ctx: SourceContext, items: Found[]): Found[] {
  if (ctx.platform !== "darwin") return items;
  return items.map((item) => ({
    ...item,
    ...(item.bytes !== undefined &&
    item.key !== "dangling-images" &&
    !item.key?.startsWith("image-")
      ? { bytes: { ...item.bytes, precision: "upper-bound" } }
      : {}),
    evidence: [
      ...(item.evidence ?? []),
      "On macOS Docker frees space inside its VM disk. The host may reclaim less than the VM frees, or nothing until the VM disk is trimmed.",
    ],
  }));
}

function found(df: Df, endpoint: readonly string[], unpinned: string | undefined): Found[] {
  const command = (...args: string[]): Argv => ["docker", ...endpoint, ...args];
  const out: Found[] = [];

  const idleCache = df.cache.filter((record) => !record.used && !record.shared && record.bytes > 0);
  if (idleCache.length > 0)
    out.push({
      key: "build-cache",
      what: "Idle, non-shared Docker build cache",
      bytes: ownerBytes(
        sum(idleCache, (record) => record.bytes),
        unpinned === undefined ? "owner" : "upper-bound",
      ),
      verdict: unpinned === undefined ? "safe" : "ask",
      evidence: [
        `${idleCache.length} idle cache records no image shares; a build fetches or rebuilds them.`,
        ...(unpinned === undefined
          ? []
          : [`The command may prune another builder than the one measured: ${unpinned}.`]),
      ],
      command: command("builder", "prune", "-a", ...(unpinned ? [] : ["-f"])),
    });

  const unusedImages = df.images.filter((image) => !image.used);
  const dangling = unusedImages.filter((image) => image.dangling);
  if (dangling.length > 0)
    out.push({
      key: "dangling-images",
      what: "Docker images with no tag",
      bytes: ownerBytes(sum(dangling, (image) => image.unique)),
      verdict: "safe",
      evidence: [
        `Unique-byte estimate for ${dangling.length} untagged images that no container uses; shared layers are omitted.`,
      ],
      command: command("image", "prune", "-f"),
    });
  const seen = new Set<string>();
  for (const { id, name, tagCount, unique, dangling } of unusedImages) {
    if (dangling || id === undefined || seen.has(id)) continue;
    seen.add(id);
    const mayRefuse = tagCount === undefined || tagCount > 1;
    out.push({
      key: `image-${id}`,
      what: `Docker image ${name}`,
      bytes: ownerBytes(unique, "upper-bound"),
      verdict: "ask",
      evidence: [
        "Docker reports no container based on this image. Check whether any container mounts it before removing it.",
        "Check that you can pull or rebuild it before removing it. A digest alone doesn't show that a registry has a copy.",
        ...(mayRefuse
          ? [
              tagCount === undefined
                ? "The CLI doesn't show every tag; Docker may refuse to remove an image with several tags."
                : `It has ${tagCount} tags; Docker may refuse to remove it without force.`,
            ]
          : []),
        "Docker can keep a parent image as a dangling image, freeing nothing. This estimate counts only unique bytes, not shared layers.",
      ],
      command: command("image", "rm", id),
    });
  }

  const stopped = df.containers.filter((container) => container.stopped);
  if (stopped.length > 0)
    out.push({
      key: "stopped-containers",
      what: "Stopped Docker containers",
      bytes: ownerBytes(sum(stopped, (container) => container.bytes)),
      verdict: "ask",
      evidence: [
        `${stopped.length} containers that exited or never started.`,
        "Their writable layers go with them, and may hold the only copy of files written inside.",
      ],
      command: command("container", "prune"),
    });

  for (const volume of df.volumes.filter((v) => !v.used))
    out.push({
      key: `volume-${volume.name}`,
      what: `Docker volume ${/^[0-9a-f]{64}$/.test(volume.name) ? `${volume.name.slice(0, 12)} (anonymous)` : volume.name}`,
      bytes: ownerBytes(volume.bytes),
      verdict: "ask",
      evidence: [
        "No container, running or stopped, uses it.",
        "A volume holds data that exists nowhere else, such as a database.",
      ],
      command: command("volume", "rm", volume.name),
    });

  return out;
}

export const docker = defineSource({
  id: "docker",
  description:
    "Docker (also OrbStack and Docker Desktop): build cache, unused images, stopped containers, unused volumes.",
  platforms: ["linux", "darwin"],
  detect: (ctx) => endpoints(ctx).some(({ socket }) => socket === undefined || existsSync(socket)),
  entries: read,
});
