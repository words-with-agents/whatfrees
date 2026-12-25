// The commits the remote branches of one repository point at, read from its ref files: a
// `git for-each-ref refs/remotes/` per repository costs a process, and the answer is plain files.
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { limiter } from "./process.ts";

const reads = limiter(32);
/** Lines of `packed-refs` read before the event loop gets a turn. */
const CHUNK = 2048;

/**
 * A ref name git lists without a warning: components start with a letter, digit or one of
 * `_+=,#%@-`, hold nothing git must quote, and have no `..` and no trailing `.`; `.lock` is left
 * to `plain`, which is quicker than a lookahead here.
 */
const NAME =
  /^refs\/remotes\/(?:[\w+=,#%@-](?:[\w+=,#%@-]|\.(?!\.|\/|$))*\/)*[\w+=,#%@-](?:[\w+=,#%@-]|\.(?!\.|\/|$))*$/;

const plain = (name: string) => !name.includes(".lock") && NAME.test(name);

/** A layout this reader doesn't know; git answers for it. */
class Unknown extends Error {}

const setting = (config: string, key: string) =>
  new RegExp(`^\\s*${key}\\s*=\\s*"?([\\w-]+)`, "im").exec(config)?.[1]?.toLowerCase();

/**
 * The tips of `refs/remotes/`, as `git for-each-ref` lists them, or undefined when the repository
 * is not the plain files layout, a ref is not one git lists plainly, or `until` (a
 * `performance.now()` time) passes first.
 */
export async function remoteTips(
  common: string,
  env: Readonly<Record<string, string | undefined>>,
  until: number,
): Promise<Set<string> | undefined> {
  if (env.GIT_DIR !== undefined || env.GIT_COMMON_DIR !== undefined || performance.now() >= until)
    return undefined;
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    // A timer past 2^31 ms fires at once; no budget is that long.
    const wait = until - performance.now();
    if (wait < 2 ** 31) timer = setTimeout(() => resolve(undefined), Math.max(0, wait));
  });
  try {
    return await Promise.race([
      read(common, controller.signal).catch(() => {
        // Unreadable, malformed or unknown: git says what it makes of it.
        return undefined;
      }),
      late,
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function read(common: string, signal: AbortSignal): Promise<Set<string>> {
  const config = await readFile(join(common, "config"), "utf8");
  if ((setting(config, "refstorage") ?? "files") !== "files") throw new Unknown();
  const format = setting(config, "objectformat") ?? "sha1";
  if (format !== "sha1" && format !== "sha256") throw new Unknown();
  const hex = `[0-9a-f]{${format === "sha1" ? 40 : 64}}`;

  // Git reads the loose refs before `packed-refs`, and so must this: a ref packed and pruned
  // meanwhile is then in one of the two, where read the other way round it could be in neither.
  // One deleted meanwhile (its packed entry goes first, then its file) may still show, as it
  // stood a moment ago.
  const loose = new Map<string, string | null>();
  const remotes = join(common, "refs", "remotes");
  // A symlink is git's to follow.
  signal.throwIfAborted();
  const top = await lstat(remotes).catch(missing);
  if (top !== undefined) {
    if (!top.isDirectory()) throw new Unknown();
    await walk(remotes, "refs/remotes", loose, new RegExp(`^${hex}$`), signal);
  }
  signal.throwIfAborted();
  const packed = await readFile(join(common, "packed-refs"), "utf8").catch(missing);

  const refs = new Map<string, string>();
  if (packed !== undefined)
    for (const [name, tip] of await parsePacked(packed, hex)) refs.set(name, tip);
  // A loose symbolic ref (`origin/HEAD`) hides a packed ref of its name. It lists the commit of
  // its target, which the target's own entry already holds, or nothing when the target is gone.
  for (const [name, tip] of loose) {
    if (tip === null) refs.delete(name);
    else refs.set(name, tip);
  }
  return new Set(refs.values());
}

function missing(error: NodeJS.ErrnoException): undefined {
  if (error.code === "ENOENT") return undefined;
  throw error;
}

async function walk(
  dir: string,
  name: string,
  out: Map<string, string | null>,
  id: RegExp,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const entries = await readdir(dir, { withFileTypes: true });
  await Promise.all(
    entries.map(async (entry) => {
      // What git skips without a word: hidden entries and the locks of refs being written.
      if (entry.name.startsWith(".") || entry.name.endsWith(".lock")) return;
      const path = join(dir, entry.name);
      const ref = `${name}/${entry.name}`;
      if (entry.isDirectory()) return walk(path, ref, out, id, signal);
      if (!entry.isFile() || !plain(ref)) throw new Unknown();
      // Gone since the listing: deleted, or packed and pruned, and `packed-refs` is read after.
      const text = await reads(async () =>
        signal.aborted ? undefined : readFile(path, "utf8"),
      ).catch(missing);
      if (text === undefined) return;
      const target = /^ref: (\S+)\n?$/.exec(text)?.[1];
      if (target !== undefined) {
        if (!plain(target)) throw new Unknown();
        out.set(ref, null);
        return;
      }
      const tip = /^(\S+)\n?$/.exec(text)?.[1];
      // An all-zero id is a broken ref to git.
      if (tip === undefined || !id.test(tip) || /^0+$/.test(tip)) throw new Unknown();
      out.set(ref, tip);
    }),
  );
}

/** The `refs/remotes/` entries of a `packed-refs` file; anything git would stop at throws. */
async function parsePacked(text: string, hex: string): Promise<[string, string][]> {
  const lines = text.split("\n");
  if (lines.pop() !== "") throw new Unknown();
  const peeled = new RegExp(`^\\^${hex}$`);
  const ref = new RegExp(`^(?!0+ )(${hex}) (refs/\\S+)$`);
  const header = /^# pack-refs with: ([a-z -]*)$/.exec(lines[0] ?? "");
  if (header) lines.shift();
  const sorted = header?.[1]?.split(" ").includes("sorted") === true;
  const found: [string, string][] = [];
  let previous = "";
  let peelable = false;
  let n = 0;
  for (const line of lines) {
    if (++n % CHUNK === 0) await new Promise((resolve) => setImmediate(resolve));
    if (peeled.test(line)) {
      // A peeled tag belongs to the entry above it.
      if (!peelable) throw new Unknown();
      peelable = false;
      continue;
    }
    const entry = ref.exec(line);
    // Declared sorted and not, git's search by prefix may skip refs.
    if (entry === null || (sorted && entry[2]! <= previous)) throw new Unknown();
    peelable = true;
    previous = entry[2]!;
    if (!previous.startsWith("refs/remotes/")) continue;
    if (!plain(previous)) throw new Unknown();
    found.push([previous, entry[1]!]);
  }
  return found;
}
