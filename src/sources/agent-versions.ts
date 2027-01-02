// Old installed versions of the tools coding agents run on. Each updater keeps the versions it
// replaced in a folder of its own. Each folder names what is active, and whatfrees keeps
// that and anything newer.
import { basename, dirname, join } from "node:path";
import { adapters } from "./host-adapters.ts";
import { defineSource, type Found, type SourceContext } from "../source.ts";
import { lstat, list, physicalPath, readText } from "./agent-roots.ts";
import { removeTree } from "./places.ts";
import { busyDirs, runningFrom } from "./process.ts";

interface Installed {
  /** Where the versions are, one child each. */
  dir: string;
  tool: string;
  /** Versions to keep, from the tool's own files. */
  keep: ReadonlySet<string>;
  /** Versions newer than this are kept: an update that hasn't switched yet. */
  active: string | undefined;
  /** What the tool does for a version that is gone. */
  again: string;
}

/** A stable release follows its nightlies. Only compare builds for the same platform. */
function compare(a: string, b: string): number | undefined {
  const pattern = /^(\d+(?:\.\d+)*)(?:-nightly\.(\d+\.\d+)|(-[a-z0-9_]+(?:-[a-z0-9_]+)+))?$/;
  const left = pattern.exec(a);
  const right = pattern.exec(b);
  if (!left || !right || left[3] !== right[3]) return undefined;
  const order = left[1]!.localeCompare(right[1]!, "en", { numeric: true });
  if (order !== 0) return order;
  if (!left[2]) return right[2] ? 1 : 0;
  if (!right[2]) return -1;
  return left[2].localeCompare(right[2], "en", { numeric: true });
}

function linked(dir: string, link: string) {
  const path = physicalPath(link);
  const active = path && dirname(path) === physicalPath(dir) ? basename(path) : undefined;
  return { dir, active, keep: new Set(active ? [active] : []) };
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
        active,
        again: `${host.name} downloads a version again when an update needs it.`,
      },
    ];
  });
  const codex = join(ctx.home, ".codex/packages/standalone");
  return [
    ...hosts,
    {
      ...linked(join(codex, "releases"), join(codex, "current")),
      tool: "Codex",
      again: "Codex downloads a release again when it updates.",
    },
    {
      ...linked(
        join(ctx.home, ".local/share/claude/versions"),
        join(ctx.home, ".local/bin/claude"),
      ),
      tool: "Claude Code",
      again: "Claude Code downloads a version again when it updates.",
    },
  ];
}

export const agentVersions = defineSource({
  id: "agent-versions",
  description:
    "Old installed versions of the apps that start agents, Codex and Claude Code, next to the one in use.",
  platforms: ["linux", "darwin"],
  detect: (ctx) => installs(ctx).some(({ dir }) => lstat(dir)?.isDirectory()),
  async entries(ctx) {
    const [busy, running] = await Promise.all([
      busyDirs(ctx.platform, ctx.signal),
      runningFrom(ctx.platform, ctx.signal),
    ]);
    return installs(ctx).flatMap(({ dir, tool, keep, active, again }) =>
      list(dir).flatMap((version): Found | [] => {
        if (keep.has(version)) return [];
        const order = active === undefined ? undefined : compare(version, active);
        if (order !== undefined && order >= 0) return [];
        const path = join(dir, version);
        const inUse = busy.has(path) || running.has(path);
        const unknown = order === undefined;
        return {
          what: `${tool} ${version}`,
          path,
          verdict: inUse ? "live" : unknown ? "ask" : "safe",
          evidence: [
            inUse
              ? "A running process works from it."
              : unknown
                ? `whatfrees can't tell whether this ${tool} version is older than the active one.`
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
