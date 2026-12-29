// A report reduced to sizes and counts: how much could be freed, and how sure that is.
import { quote } from "./command.ts";
import { pathKey, within } from "./mounts.ts";
import type { Entry, Report, Verdict } from "./schema.ts";

/** What the entries of one verdict free, each folder counted once. */
export interface Reclaimable {
  /** Places counted, after nested and repeated paths are folded into the folder that holds them. */
  entries: number;
  /** Bytes known to free: `exact`, `owner` and `lower-bound` sizes. */
  atLeast: number;
  /** Ceiling for the listed actions, or null when their sizes or shared blocks leave it unknown. */
  atMost: number | null;
  /** Scaled-up samples; `atLeast` leaves them out. */
  estimated: number;
}

export interface DiskSummary {
  free: number;
  total: number;
  /** Used bytes no entry accounts for; null when the report has no figure for this disk. */
  unexplained: number | null;
  /** The mount shows part of its file system, so this disk's figures and path overlaps may be off. */
  partial?: true;
}

export interface Summary {
  /** Per verdict. Never the report's `totals`, which overlap and mix bounds. */
  verdicts: Record<Verdict, Reclaimable>;
  /**
   * The same counted places split by the source of the entry that holds each one, so a verdict's
   * figures across sources add up to `verdicts`, and its `atMost` is null when any source's is.
   * A source with no counted place, such as one whose entries all sit in another source's folder,
   * is absent.
   */
  sources: Record<string, Record<Verdict, Reclaimable>>;
  /** Entries folded into a folder that another entry holds, or into one with the same path. */
  nested: number;
  /** Placed entries moved to a stricter verdict by a descendant or hidden entries. */
  demoted: number;
  /** Entries with no path: counted as they are, since nothing says whether they overlap. */
  unplaced: number;
  disks: DiskSummary[];
  /** False when `reasons` is not empty: the figures cover only part of what the disk holds. */
  complete: boolean;
  /** `partial` scan, `skipped` sources, entries `hidden` from the report, or a `mount` that shows part of its file system. */
  reasons: ("partial" | "skipped" | "hidden" | "mount")[];
}

const emptyGroup = (): Reclaimable => ({ entries: 0, atLeast: 0, atMost: 0, estimated: 0 });

// A folder takes the strictest verdict inside it, in order from weakest to strongest.
const emptyVerdicts = (): Record<Verdict, Reclaimable> => ({
  safe: emptyGroup(),
  orphan: emptyGroup(),
  ask: emptyGroup(),
  unchecked: emptyGroup(),
  unsaved: emptyGroup(),
  live: emptyGroup(),
});

/** One path printed by `quote`, even if the quoted path contains `&&`. */
const pathWord = String.raw`(?:/[\w@%+=:,./-]*|'/(?:[^']|'\\'')*')`;
const inspection = new RegExp(
  `^(?:ls -l --|whatfrees check(?: --require=(?:safe|orphan))?) ${pathWord}$`,
);

/** Inspection prints a command that frees nothing, unlike a check followed by removal. */
function inspectionOnly({ source, command, then }: Entry): boolean {
  return then === undefined
    ? source === "ollama" || inspection.test(command)
    : inspection.test(command) && inspection.test(then);
}

/** A node of the entries sorted by path: what its command frees, and what sits inside it. */
interface Root {
  path: string;
  entry: Entry;
  verdict: Verdict;
  /** A place inside it that is its own root: it keeps its own bytes, so this one's lower bound can't include them. */
  holds: boolean;
  removes?: boolean;
}

const gitDirectory = new RegExp(`^git -C ${pathWord}$`);

/** Both guarded and bare removals cover the whole tree if they succeed; `make clean` does not. */
function removesTree({ command, path, then }: Entry): boolean {
  if (path === undefined) return false;
  const target = quote(path);
  const action = then !== undefined && inspection.test(command) ? then : command;
  const rm = `rm -rf -- ${target}`;
  const safe = `whatfrees check --require=safe ${target} && `;
  const orphan = `whatfrees check --require=orphan ${target} && `;
  if (action === rm || action === safe + rm || action === orphan + rm) return true;
  const git = action.startsWith(safe) ? action.slice(safe.length) : action;
  return [` worktree remove ${target}`, ` worktree remove --force ${target}`].some(
    (suffix) => git.endsWith(suffix) && gitDirectory.test(git.slice(0, -suffix.length)),
  );
}

/**
 * What a report says can be freed, with no path, entry id, command or text from it, and only bounds it
 * can prove. Paths compare as written unless the scan resolved an alias to another reported folder.
 *
 * - An entry whose command removes its whole folder holds the entries inside it: they count once,
 *   and the folder takes the strictest verdict among them. Any other entry leaves what is inside it
 *   to its own entry, which keeps its verdict and its own lower bound, and the outer one counts
 *   no lower bound, since its bytes may include the inner ones.
 * - Entries that share hard-linked blocks free more together than the sum of what each frees, so
 *   `atMost` is null then. With entries missing from the report, a size that has shared blocks has
 *   no ceiling either. If entries are hidden, placed `safe` entries become `ask` and only placed
 *   `live` entries can keep a lower bound: a hidden entry inside another place may be in use.
 */
export function summarize(report: Report): Summary {
  const verdicts = emptyVerdicts();
  // No prototype: a source named "constructor" is a key like any other.
  const sources: Summary["sources"] = Object.create(null);
  const order = Object.keys(verdicts);

  const reasons: Summary["reasons"] = [];
  if (report.partial) reasons.push("partial");
  if (report.skipped.length > 0) reasons.push("skipped");
  const hidden = report.next.some(({ command }) => command === "whatfrees --all");
  if (hidden) reasons.push("hidden");
  if (report.unexplained.some(({ partial }) => partial)) reasons.push("mount");

  const placed: { entry: Entry; inspection: boolean; path: string; key: string }[] = [];
  const unplaced: Entry[] = [];
  for (const entry of report.entries) {
    const inspection = inspectionOnly(entry);
    if (entry.path !== undefined) {
      const path = report.aliases?.[entry.path] ?? entry.path;
      placed.push({ entry, inspection, path, key: pathKey(path) });
    } else if (!inspection) unplaced.push(entry);
  }
  placed.sort((left, right) => {
    if (left.key !== right.key) return left.key < right.key ? -1 : 1;
    return (
      Number(left.inspection) - Number(right.inspection) ||
      Number(removesTree(right.entry)) - Number(removesTree(left.entry)) ||
      right.entry.bytes.frees - left.entry.bytes.frees
    );
  });
  const currentVerdict = ({ verdict, checkedAt }: Entry): Verdict =>
    verdict === "safe" && checkedAt !== undefined ? "ask" : verdict;

  let nested = 0;
  let demoted = 0;
  const roots: Root[] = [];
  const open: Root[] = [];
  for (const { entry, inspection, path } of placed) {
    while (open.length > 0 && !within(path, open.at(-1)!.path)) open.pop();
    // A removal absorbs every descendant, so it can only be the last open root.
    const parent = open.at(-1);
    const verdict = currentVerdict(entry);
    if (parent && parent.removes === undefined) parent.removes = removesTree(parent.entry);
    if (parent && (parent.path === path || parent.removes)) {
      if (!inspection) nested++;
      if (order.indexOf(verdict) > order.indexOf(parent.verdict)) parent.verdict = verdict;
      continue;
    }
    if (inspection) continue;
    if (parent) parent.holds = true;
    const root = { entry, path, verdict, holds: false };
    roots.push(root);
    open.push(root);
  }

  const sharing = roots.length + unplaced.length > 1 || reasons.length > 0;
  const add = ({ source, bytes }: Entry, verdict: Verdict, lowerBound: boolean) => {
    const { frees, precision } = bytes;
    const noCeiling =
      precision === "estimate" ||
      precision === "lower-bound" ||
      precision === "unmeasured" ||
      (bytes.shared > 0 && sharing);
    for (const group of [verdicts[verdict], (sources[source] ??= emptyVerdicts())[verdict]]) {
      group.entries++;
      if (precision === "estimate") group.estimated += frees;
      else if (lowerBound && precision !== "upper-bound" && precision !== "unmeasured")
        group.atLeast += frees;
      if (group.atMost !== null) group.atMost = noCeiling ? null : group.atMost + frees;
    }
  };
  for (const entry of unplaced) add(entry, currentVerdict(entry), true);
  for (const root of roots) {
    const verdict = hidden && root.verdict === "safe" ? "ask" : root.verdict;
    if (verdict !== currentVerdict(root.entry)) demoted++;
    add(root.entry, verdict, !root.holds && (!hidden || verdict === "live"));
  }

  return {
    verdicts,
    sources,
    nested,
    demoted,
    unplaced: unplaced.length,
    disks: report.disk.map(({ path, free, total }) => {
      const space = report.unexplained.find((item) => item.path === path);
      return {
        free,
        total,
        unexplained: space?.bytes ?? null,
        ...(space?.partial ? { partial: true as const } : {}),
      };
    }),
    complete: reasons.length === 0,
    reasons,
  };
}
