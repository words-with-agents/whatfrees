// A report reduced to sizes and counts: how much could be freed, and how sure that is.
import { within } from "./mounts.ts";
import type { Entry, Report, Verdict } from "./schema.ts";

/** Weakest first: a folder takes the strictest verdict among the entries inside it. */
const STRICTNESS: readonly Verdict[] = ["safe", "orphan", "ask", "unchecked", "unsaved", "live"];

/** What the entries of one verdict free, each folder counted once. */
export interface Reclaimable {
  /** Places counted, after nested and repeated paths are folded into the folder that holds them. */
  entries: number;
  /** Bytes known to free: `exact`, `owner` and `lower-bound` sizes. */
  atLeast: number;
  /** Most it can free, or null when an `estimate`, `lower-bound` or `unmeasured` entry has no ceiling. */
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
  /** Entries folded into a folder that another entry holds, or into one with the same path. */
  nested: number;
  /** Folders moved to a stricter verdict by what is inside them. */
  demoted: number;
  /** Entries with no path: counted as they are, since nothing says whether they overlap. */
  unplaced: number;
  disks: DiskSummary[];
  /** False when `reasons` is not empty: the figures cover only part of what the disk holds. */
  complete: boolean;
  /** `partial` scan, `skipped` sources, entries `hidden` from the report, or a `mount` that shows part of its file system. */
  reasons: ("partial" | "skipped" | "hidden" | "mount")[];
}

const stricter = (a: Verdict, b: Verdict) =>
  STRICTNESS.indexOf(b) > STRICTNESS.indexOf(a) ? b : a;

/** `/` sorts below every other character, so a folder comes right before what it holds. */
const key = (path: string) => path.replaceAll("/", "\0");

/** Ollama rows print a command that only inspects a manifest, so they free nothing. A dated `safe` needs a recheck. */
function counted(entry: Entry): Entry | undefined {
  if (entry.source === "ollama") return undefined;
  return entry.verdict === "safe" && entry.checkedAt !== undefined
    ? { ...entry, verdict: "ask" }
    : entry;
}

/**
 * What a report says can be freed, with no path, id, command or text from it. Entries that hold
 * each other count once and take the strictest verdict inside, and each size keeps its precision.
 * The summary covers the entries the report lists: when it hides some, `complete` is false.
 */
export function summarize(report: Report): Summary {
  const verdicts = Object.fromEntries(
    STRICTNESS.map((verdict) => [verdict, { entries: 0, atLeast: 0, atMost: 0, estimated: 0 }]),
  ) as Record<Verdict, Reclaimable>;
  const add = (entry: Entry, verdict: Verdict) => {
    const group = verdicts[verdict];
    const { frees, precision } = entry.bytes;
    group.entries++;
    if (precision === "estimate") group.estimated += frees;
    else if (precision !== "upper-bound" && precision !== "unmeasured") group.atLeast += frees;
    if (group.atMost !== null)
      group.atMost =
        precision === "estimate" || precision === "lower-bound" || precision === "unmeasured"
          ? null
          : group.atMost + frees;
  };

  const found = report.entries.flatMap((entry) => counted(entry) ?? []);
  const placed = found
    .filter((entry) => entry.path !== undefined)
    .sort((a, b) =>
      key(a.path!) < key(b.path!)
        ? -1
        : key(a.path!) > key(b.path!)
          ? 1
          : b.bytes.frees - a.bytes.frees,
    );
  const unplaced = found.length - placed.length;
  for (const entry of found) if (entry.path === undefined) add(entry, entry.verdict);

  let nested = 0;
  let demoted = 0;
  let root: { entry: Entry; verdict: Verdict } | undefined;
  const close = () => {
    if (root === undefined) return;
    if (root.verdict !== root.entry.verdict) demoted++;
    add(root.entry, root.verdict);
  };
  for (const entry of placed) {
    if (root !== undefined && within(entry.path!, root.entry.path!)) {
      nested++;
      root.verdict = stricter(root.verdict, entry.verdict);
      continue;
    }
    close();
    root = { entry, verdict: entry.verdict };
  }
  close();

  const reasons: Summary["reasons"] = [];
  if (report.partial) reasons.push("partial");
  if (report.skipped.length > 0) reasons.push("skipped");
  if (report.next.some(({ command }) => command === "whatfrees --all")) reasons.push("hidden");
  if (report.unexplained.some(({ partial }) => partial)) reasons.push("mount");

  return {
    verdicts,
    nested,
    demoted,
    unplaced,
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
