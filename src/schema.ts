// The shape of whatfrees' output. Types only, plus the ids a reader checks before it trusts a field.

/** The `schema` of a report; the number changes only when a field changes meaning or goes away. */
export const REPORT_SCHEMA = "whatfrees/report@1";

/** The `schema` of `whatfrees check`'s answer. */
export const CHECK_SCHEMA = "whatfrees/check@1";

/** The `schema` of `whatfrees map`'s answer. */
export const MAP_SCHEMA = "whatfrees/map@1";

/**
 * How far to trust `bytes`: `exact` when the whole tree was read, `lower-bound` when the budget or
 * an unreadable directory cut the walk short, `upper-bound` when part of it may be shared but
 * wasn't checked, `owner` when the tool that owns it reported the size, `estimate` when a sample
 * of the tree was read and scaled up, and `unmeasured` when nothing was read in time.
 */
export type Precision =
  | "exact"
  | "lower-bound"
  | "upper-bound"
  | "owner"
  | "estimate"
  | "unmeasured";

/**
 * Whether deleting is safe: `safe` to delete now, `orphan` when whatever made it is gone, `ask` the
 * person first, `unsaved` when it holds work that exists nowhere else, `live` when something uses
 * it now, `unchecked` when whatfrees couldn't tell.
 */
export type Verdict = "safe" | "orphan" | "ask" | "unsaved" | "live" | "unchecked";

export interface Bytes {
  /** What deleting it frees: blocks no hard link outside it keeps. */
  frees: number;
  /** What it takes on disk, as `du` counts it. */
  apparent: number;
  /** Hard-linked bytes that stay on disk because a link outside it keeps them. */
  shared: number;
  precision: Precision;
  /**
   * ISO 8601 time of the earlier walk that supplied a cached size, reused bound or estimate.
   * whatfrees walks a place again when the stamps it keeps for it change (its folder and the
   * folders in it, git index and HEAD, pnpm's `.modules.yaml`), and a folder with no git stamp
   * after a day; a change deeper inside can go unseen until then. `--exact` walks everything again.
   */
  measuredAt?: string;
}

export interface Entry {
  /** Stable across runs: `<source>:<path or name>`. */
  id: string;
  /** The id of the source that found it. */
  source: string;
  /** What it is, in a few words, such as `pnpm store` or `worktree of words-with-agents/whatfrees`. */
  what: string;
  /** Absolute path, when it is a path. Docker images, for one, have none. */
  path?: string;
  bytes: Bytes;
  /** The size came from the size cache. */
  cached?: boolean;
  verdict: Verdict;
  /** The facts behind the verdict, one short sentence each. */
  evidence: string[];
  /** The POSIX shell command that frees it, its arguments quoted. whatfrees never runs it. */
  command: string;
  /** A command to run after `command` for the bytes to come back, such as `pnpm store prune`. */
  then?: string;
  /** ISO 8601 time it was last used, or null when unknown. */
  lastUsed: string | null;
  /**
   * ISO 8601 time of the check the verdict rests on, when an earlier run made it: because the
   * budget ran out before whatfrees checked again (a `safe` record then comes out `ask`), or
   * because a worktree's clean `git status` still holds, so `safe` means clean when it last ran.
   * The evidence dates it. `whatfrees check` never reuses a check.
   */
  checkedAt?: string;
}

/** One file system the report looked at. */
export interface Disk {
  /** The root where it is mounted. */
  path: string;
  /** Bytes an unprivileged process may still write. */
  free: number;
  total: number;
}

/** How much of a disk's used space the entries account for. Overlapping entries count once. */
export interface Unexplained {
  /** The disk's `path`, as in `disk`. */
  path: string;
  /** Bytes in use on the file system, as `df` counts them. */
  used: number;
  /** On-disk sizes of entries whose bytes live under their paths, without overlap on this file system. */
  explained: number;
  /** `used` minus `explained`: what no entry accounts for. */
  bytes: number;
  /** Present when the disk is mounted as a bind mount, subvolume or subtree, or has its file system mounted again under it: `used` counts the whole file system and no map covers it, so `bytes` may include space outside this mount. */
  partial?: true;
  /** The largest folders and files outside every entry, from a `whatfrees map` of this disk under a day old. */
  largest?: MapRow[];
  /** ISO 8601 time of that map. */
  mappedAt?: string;
}

/** A folder or file `whatfrees map` found outside every entry's path. Not an entry: it has no verdict or command. */
export interface MapRow {
  path: string;
  /** Bytes it takes on disk; a file with several hard links counts its share. */
  bytes: number;
  kind: "folder" | "file";
  /** 0 for the mapped folder's children, 1 for theirs, and so on. */
  depth: number;
}

/** What `whatfrees map` answers: where the used space no entry explains sits. */
export interface MapReport {
  schema: typeof MAP_SCHEMA;
  /** The folder mapped. The walk stays on its file system. */
  path: string;
  /** Bytes in use on its file system. */
  used: number;
  /** Bytes the entries on that file system take, as in `unexplained`. */
  explained: number;
  /** Bytes the walk counted outside every entry. */
  mapped: number;
  /**
   * Folders the walk couldn't read: only root can. `bytes` is what's left of `used` once
   * `explained` and `mapped` are taken out, which also holds what the file system keeps for
   * itself; null when the walk covers only part of the file system's usage.
   */
  unreadable: { bytes: number | null; folders: number; paths: string[] };
  /** Biggest first at each level, each folder holding over half of its parent followed by its own. */
  rows: MapRow[];
  mappedAt: string;
  /** Milliseconds the walk took. */
  ms: number;
}

/** A source that has nothing in the report, and why. */
export interface Skipped {
  source: string;
  /**
   * `budget` when the time ran out before it answered, `error` when it failed, `remote` when what
   * it measures lives on another machine, so deleting it frees nothing on this disk.
   */
  reason: "budget" | "error" | "remote";
  message?: string;
}

/** A command worth running next, such as a longer budget when the report is partial. */
export interface Next {
  command: string;
  reason: string;
}

export interface Report {
  schema: typeof REPORT_SCHEMA;
  disk: Disk[];
  /** One item per disk: how much of its used space the entries account for. */
  unexplained: Unexplained[];
  /** Sums of `bytes.frees` by verdict before `--min`; can mix estimates and bounds. */
  totals: { safe: number; orphan: number; ask: number; unsaved: number };
  skipped: Skipped[];
  /** True when a source timed out or some measurements are incomplete or missing. */
  partial: boolean;
  /** Budget and time spent, in milliseconds. */
  budget: { ms: number | null; spent: number };
  next: Next[];
  /** Alternate paths mapped to the spelling of a visible folder that contains them. */
  aliases?: Record<string, string>;
  /** Biggest `frees` first. */
  entries: Entry[];
}

/** What `whatfrees check <path>` answers right before an agent deletes the path. */
export interface CheckResult {
  schema: typeof CHECK_SCHEMA;
  path: string;
  exists: boolean;
  verdict: Verdict;
  /** True only for `safe` and `orphan`. */
  deletable: boolean;
  evidence: string[];
}
