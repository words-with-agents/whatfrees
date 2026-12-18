// Old installed versions of the tools coding agents run on. Each updater keeps the versions it
// replaced: the apps that start agents, Codex and Claude Code in folders of their own, Corepack in its cache. Each
// folder names what is active, and whatfrees keeps that and anything newer.
import { basename, join, resolve } from "node:path";
import { adapters } from "whohosts/adapters";
import { defineSource, type Found, type SourceContext } from "../source.ts";
import { lstat, list, physicalPath, readText } from "./agent-roots.ts";
import { removeTree, row } from "./places.ts";
import { busyDirs, runningFrom } from "./process.ts";

interface Installed {
  /** Where the versions are, one child each. */
  dir: string;
  tool: string;
  /** Versions to keep, from the tool's own files; empty when nothing says which is active. */
  keep: ReadonlySet<string>;
  /** Versions newer than this are kept: an update that hasn't switched yet. */
  newerThan?: string;
  /** What the tool does for a version that is gone. */
  again: string;
}

const text = (value: unknown) => (typeof value === "string" ? value : undefined);

function json(path: string) {
  try {
    return row(JSON.parse(readText(path) ?? ""));
  } catch {
    // Not JSON: it names nothing to keep.
    return {};
  }
}

/** Compares `0.1.15-nightly.20261206.5825` and `2.1.337` field by field, numbers as numbers. */
function compare(a: string, b: string): number {
  const [left, right] = [a, b].map((version) => version.split(/[.-]/));
  for (let i = 0; i < Math.max(left!.length, right!.length); i++) {
    const [x, y] = [left![i] ?? "", right![i] ?? ""];
    const order = /^\d+$/.test(x) && /^\d+$/.test(y) ? Number(x) - Number(y) : x.localeCompare(y);
    if (order !== 0) return order;
  }
  return 0;
}

/** The name of what a link points at, such as the version `current` names. */
function target(link: string): string[] {
  const path = physicalPath(link);
  return path === undefined ? [] : [basename(path)];
}

function corepackVersion(reference: unknown): string[] {
  const version = /^v?(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?:\+[\w.-]+)?$/.exec(text(reference) ?? "")?.[1];
  return version === undefined ? [] : [version];
}

function installs(ctx: SourceContext): Installed[] {
  const hosts = adapters.flatMap((adapter): Installed[] => {
    const { host, state } = adapter;
    const { home, runtimeVersions } = adapter.paths(ctx.home);
    if (state === undefined || runtimeVersions === undefined) return [];
    const { active, keep } = state.versions((file) => readText(join(home, file)));
    return [
      {
        dir: runtimeVersions,
        tool: host.name,
        keep: new Set(keep),
        ...(active === undefined ? {} : { newerThan: active }),
        again: `${host.name} downloads a version again when an update needs it.`,
      },
    ];
  });
  const codex = join(ctx.home, ".codex/packages/standalone");
  const corepackHome = resolve(
    ctx.env.COREPACK_HOME ??
      join(
        ctx.env.XDG_CACHE_HOME ?? ctx.env.LOCALAPPDATA ?? join(ctx.home, ".cache"),
        "node/corepack",
      ),
  );
  const corepack = join(corepackHome, "v1");
  const known = json(join(corepackHome, "lastKnownGood.json"));
  return [
    ...hosts,
    {
      dir: join(codex, "releases"),
      tool: "Codex",
      keep: new Set(target(join(codex, "current"))),
      again: "Codex downloads a release again when it updates.",
    },
    {
      dir: join(ctx.home, ".local/share/claude/versions"),
      tool: "Claude Code",
      keep: new Set(target(join(ctx.home, ".local/bin/claude"))),
      again: "Claude Code downloads a version again when it updates.",
    },
    ...list(corepack).map((manager) => ({
      dir: join(corepack, manager),
      tool: `Corepack ${manager}`,
      keep: new Set(corepackVersion(known[manager])),
      again: "Corepack downloads a version again when a project pins it.",
    })),
  ];
}

export const agentVersions = defineSource({
  id: "agent-versions",
  description:
    "Old installed versions of the apps that start agents, Codex, Claude Code and Corepack's package managers, next to the one in use.",
  platforms: ["linux", "darwin"],
  detect: (ctx) => installs(ctx).some(({ dir }) => lstat(dir)?.isDirectory()),
  async entries(ctx) {
    const [busy, running] = await Promise.all([
      busyDirs(ctx.platform, ctx.signal),
      runningFrom(ctx.platform, ctx.signal),
    ]);
    return installs(ctx).flatMap(({ dir, tool, keep, newerThan, again }) =>
      list(dir)
        .filter((version) => !keep.has(version) && !(newerThan && compare(version, newerThan) > 0))
        .map((version): Found => {
          const path = join(dir, version);
          const inUse = busy.has(path) || running.has(path);
          const unknown = keep.size === 0;
          return {
            what: `${tool} ${version}`,
            path,
            verdict: inUse ? "live" : unknown ? "ask" : "safe",
            evidence: [
              inUse
                ? "A running process works from it."
                : unknown
                  ? `${tool} names no version in use, so whatfrees can't tell this one is old.`
                  : `No process runs from it; ${[...keep].join(", ")} stays.`,
              again,
            ],
            command: removeTree(path),
            lastUsed: lstat(path)?.mtime ?? null,
          };
        }),
    );
  },
});
