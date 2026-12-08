// Codex writes one transcript per session under `sessions/<year>/<month>/<day>/` and never prunes
// them. With zstd installed, a month that still holds plain transcripts is offered compressed in
// place, which keeps the history; otherwise, or once it is compressed, it is offered deleted.
import { basename, join } from "node:path";
import { defineSource, type Found, type SourceContext } from "../source.ts";
import { lstat, list } from "./agent-roots.ts";
import { ownerBytes } from "./containers.ts";
import { childDirs, envPaths, onPath, removeTree } from "./places.ts";

/** Months back from the current one that stay: the current month and the one before it. */
const KEPT_MONTHS = 2;

function transcriptsIn(month: string): string[] {
  return [month, ...childDirs(month).map((day) => join(month, day))].flatMap((dir) =>
    list(dir)
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => join(dir, name)),
  );
}

function compression(paths: string[], what: string): Found[] {
  return paths.flatMap((path): Found[] => {
    const stat = lstat(path);
    if (!stat?.isFile() || stat.nlink !== 1 || !stat.blocks || lstat(`${path}.zst`)) return [];
    return [
      {
        path,
        what: `${what}: ${basename(path)}`,
        verdict: "ask",
        command: ["zstd", "-q", "--rm", "--", path],
        bytes: ownerBytes(stat.blocks * 512, "upper-bound"),
        evidence: [
          "zstd compresses this transcript in place to a .jsonl.zst file; this counts the source file whole.",
          "Codex since June 2026 and loadsheet read the compressed transcripts; `codex resume` decompresses one before it writes to it.",
        ],
        lastUsed: stat.mtime,
      },
    ];
  });
}

function sessionsDir(ctx: SourceContext): string {
  return join(envPaths(ctx, "CODEX_HOME")[0] ?? join(ctx.home, ".codex"), "sessions");
}

function oldSessions(ctx: SourceContext): Found[] {
  const sessions = sessionsDir(ctx);
  const today = new Date();
  const kept = today.getFullYear() * 12 + today.getMonth() - (KEPT_MONTHS - 1);
  const zstd = onPath(ctx, "zstd");
  return childDirs(sessions, (year) => /^\d{4}$/.test(year)).flatMap((year) =>
    childDirs(join(sessions, year), (month) => /^(0[1-9]|1[0-2])$/.test(month))
      .filter((month) => Number(year) * 12 + Number(month) - 1 < kept)
      .flatMap((month): Found[] => {
        const path = join(sessions, year, month);
        const what = `Codex sessions of ${year}-${month}`;
        if (zstd) {
          const plain = transcriptsIn(path);
          if (plain.length > 0) return compression(plain, what);
        }
        return [
          {
            path,
            what,
            verdict: "ask",
            command: removeTree(path),
            evidence: [
              "Codex keeps the transcripts that `codex resume` reads; deleting them ends those sessions for good.",
            ],
            lastUsed: lstat(path)?.mtime ?? null,
          },
        ];
      }),
  );
}

export const codexSessions = defineSource({
  id: "codex-sessions",
  description:
    "Codex's session transcripts from before last month: compressed in place when zstd is installed and some are still plain, deleted otherwise.",
  platforms: ["linux", "darwin"],
  detect: (ctx) => lstat(sessionsDir(ctx))?.isDirectory() ?? false,
  entries: oldSessions,
});
