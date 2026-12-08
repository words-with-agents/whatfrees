// Codex writes one transcript per session under `sessions/<year>/<month>/` and never prunes them.
import { join } from "node:path";
import type { SourceContext } from "../source.ts";
import { childDirs, envPaths, placeSource, removeTree, type Place } from "./places.ts";

/** Months back from the current one that stay: the current month and the one before it. */
const KEPT_MONTHS = 2;

function oldSessions(ctx: SourceContext): Place[] {
  const [codex = join(ctx.home, ".codex")] = envPaths(ctx, "CODEX_HOME");
  const sessions = join(codex, "sessions");
  const today = new Date();
  const kept = today.getFullYear() * 12 + today.getMonth() - (KEPT_MONTHS - 1);
  return childDirs(sessions, (year) => /^\d{4}$/.test(year)).flatMap((year) =>
    childDirs(join(sessions, year), (month) => /^(0[1-9]|1[0-2])$/.test(month))
      .filter((month) => Number(year) * 12 + Number(month) - 1 < kept)
      .map((month) => {
        const path = join(sessions, year, month);
        return {
          path,
          what: `Codex sessions of ${year}-${month}`,
          verdict: "ask",
          command: removeTree(path),
          evidence: [
            "Codex keeps the transcripts that `codex resume` reads; deleting them ends those sessions for good.",
          ],
        } satisfies Place;
      }),
  );
}

export const codexSessions = placeSource({
  id: "codex-sessions",
  description: "Codex's session transcripts from before last month.",
  places: oldSessions,
});
