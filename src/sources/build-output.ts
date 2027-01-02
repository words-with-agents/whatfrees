// Build output inside the user's projects (AOSP `out/`, kernel builds, Gradle, Cargo and CMake
// build folders) and the compiler caches behind them. Projects come from their owners first (the
// hosts' own projects, Claude Code's, the repositories behind agent worktrees), then from a shallow look
// at the folders people keep code in; the home folder is never walked.
import { lstat, readdir, readFile, readlink, realpath } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Argv } from "../command.ts";
import { defineSource, type Found, type Source, type SourceContext } from "../source.ts";
import { createSweeper, directoryProblem } from "./newest-write.ts";
import {
  agentRoots,
  claudeProjects,
  lstat as lstatSync,
  readText,
  hostProjectRoots,
  hostSites,
} from "./agent-roots.ts";
import { git } from "./git-process.ts";
import { envPaths, placeSource, removeCache, removeTree, userCache, type Place } from "./places.ts";
import { busyDirs, limiter } from "./process.ts";

/** Folders people keep code in, looked into three levels deep. */
const CODE_FOLDERS = [
  "code",
  "src",
  "projects",
  "Projects",
  "dev",
  "work",
  "workspace",
  "repos",
  "git",
  "github",
  "Developer",
  "aosp",
  "android",
  "AndroidStudioProjects",
  "kernel",
  "linux",
];
const CODE_DEPTH = 3;
/** Folders never looked into for projects: what they hold is someone's output, not a checkout. */
const SKIP = new Set(["node_modules", "build", "out", "target", "dist", "vendor"]);
/** The share of the source's time that finding projects may take; sizing them needs the rest. */
const DISCOVERY_SHARE = 0.4;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A package's folders stay while its project changed more recently than this: someone is working on it. */
const IDLE_MS = 7 * DAY_MS;
/** Package folders are looked for this deep under a checkout, and under a host's scratch folder. */
const PACKAGE_DEPTH = 2;
const SCRATCH_DEPTH = 3;
const CACHEDIR_TAG = "Signature: 8a477f597d28d172789f06886806bc55";

type Kind =
  | "aosp"
  | "kernel"
  | "kernel-in-tree"
  | "gradle"
  | "cargo"
  | "cmake"
  | "cachedir"
  | "venv"
  | "node-modules"
  | "nuxt"
  | "nitro"
  | "scratch-cache";

interface Output {
  path: string;
  kind: Kind;
  what: string;
  /** The checkout the output is built from; undefined when it isn't one. */
  checkout: string | undefined;
  /**
   * Folders whose recent changes mean someone works on the project, for output that stays until
   * the project has been idle for a week; the output's own tree is too big to read for that.
   */
  watch?: string[];
}

async function entriesOf(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    // Missing, a file, or not ours to read: nothing in it to look at.
    return [];
  }
}

async function stat(path: string) {
  try {
    return await lstat(path);
  } catch {
    // Missing or unreadable: callers treat both as absent.
    return undefined;
  }
}

async function physicalPath(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

async function text(path: string, limit?: number): Promise<string | undefined> {
  try {
    return (await readFile(path, "utf8")).slice(0, limit);
  } catch {
    // Missing or unreadable: callers treat both as absent.
    return undefined;
  }
}

/** The repository a linked worktree belongs to, from its `.git` file. */
async function repositoryOf(worktree: string): Promise<string | undefined> {
  const pointer = /^gitdir: (.+)$/m.exec((await text(join(worktree, ".git"), 4096)) ?? "")?.[1];
  if (pointer === undefined) return undefined;
  const gitdir = resolve(worktree, pointer.trim());
  const common = (await text(join(gitdir, "commondir"), 4096))?.trim();
  const shared = common === undefined ? gitdir : resolve(gitdir, common);
  return shared.endsWith("/.git") ? dirname(shared) : shared;
}

/**
 * The repositories behind an agent's worktrees, kept as a fact under the root's mtime: reading
 * every `.git` file takes half a second warm on a root with a thousand worktrees.
 */
async function agentRepositories(ctx: SourceContext, root: string): Promise<string[]> {
  const own = await stat(root);
  if (!own?.isDirectory()) return [];
  const key = `build-output:repositories:${root}`;
  const stamp = `${own.ino}:${own.mtimeMs}`;
  const known = ctx.facts?.fact(key, stamp);
  if (Array.isArray(known) && known.every((path) => typeof path === "string")) return known;
  const gate = limiter(32);
  const inspect = async (path: string, depth: number): Promise<string[]> => {
    const dotgit = await gate(() => stat(join(path, ".git")));
    if (dotgit?.isFile()) {
      const repo = await gate(() => repositoryOf(path));
      return repo === undefined ? [] : [repo];
    }
    if (dotgit?.isDirectory()) return [path];
    // Codex keeps `<bucket>/<repo>`, Conductor `<repo>/<workspace>`.
    return depth === 0 ? look(path, 1) : [];
  };
  const look = async (dir: string, depth: number): Promise<string[]> => {
    const children = await gate(() => entriesOf(dir));
    const nested = await Promise.all(
      children.flatMap((child) =>
        child.isDirectory() ? [inspect(join(dir, child.name), depth)] : [],
      ),
    );
    return nested.flat();
  };
  const found = [...new Set(await look(root, 0))].sort();
  ctx.facts?.setFact(key, stamp, found);
  return found;
}

const isCheckout = (names: ReadonlySet<string>) => names.has(".git") || names.has(".repo");

/** Checkouts in the folders people keep code in, `CODE_DEPTH` levels down, stopping at each one. */
async function codeFolderProjects(ctx: SourceContext, stop: () => boolean): Promise<string[]> {
  const found: string[] = [];
  const look = async (dir: string, depth: number): Promise<void> => {
    if (stop()) return;
    const children = await entriesOf(dir);
    const names = new Set(children.map((child) => child.name));
    if (isCheckout(names) || (names.has(".config") && names.has("source"))) {
      found.push(dir);
      return;
    }
    if (depth === CODE_DEPTH) return;
    await Promise.all(
      children
        .filter((c) => c.isDirectory() && !c.name.startsWith(".") && !SKIP.has(c.name))
        .map((c) => look(join(dir, c.name), depth + 1)),
    );
  };
  const roots = [...CODE_FOLDERS.map((name) => join(ctx.home, name)), ...ctx.roots];
  await Promise.all(roots.map((root) => look(root, 0)));
  // A checkout right in the home folder, such as `~/lineage`: one level, no deeper.
  const home = await entriesOf(ctx.home);
  await Promise.all(
    home
      .filter((c) => c.isDirectory() && !c.name.startsWith(".") && !CODE_FOLDERS.includes(c.name))
      .map(async (c) => {
        const path = join(ctx.home, c.name);
        if ((await stat(join(path, ".git"))) || (await stat(join(path, ".repo")))) found.push(path);
      }),
  );
  return found;
}

/** Every project root the owners and the code folders name, each once. */
async function projectRoots(ctx: SourceContext, stop: () => boolean): Promise<string[]> {
  const env = { CODEX_HOME: ctx.env.CODEX_HOME, CLAUDE_CONFIG_DIR: ctx.env.CLAUDE_CONFIG_DIR };
  const sites = await Promise.all(
    hostSites(ctx.home).map(async (site) => ({
      name: site.adapter.host.name,
      roots: await hostProjectRoots(site),
    })),
  );
  const named = new Set(sites.flatMap(({ name, roots }) => (roots.length > 0 ? [name] : [])));
  const agents = agentRoots({ home: ctx.home, env }, []).filter(
    // A host's projects table names its repositories; Claude Code's are in `~/.claude.json`.
    (root) => root.agent !== "Claude Code" && !named.has(root.agent),
  );
  const lists = await Promise.all([
    codeFolderProjects(ctx, stop),
    ...agents.map((root) => agentRepositories(ctx, root.dir)),
  ]);
  const all = [
    ...sites.flatMap(({ roots }) => roots),
    ...claudeProjects({ home: ctx.home, env }),
    ...lists.flat(),
  ];
  const physical = await Promise.all([...new Set(all)].map(physicalPath));
  return [...new Set(physical.filter((path) => path !== undefined))].sort();
}

/** A kernel build's own image: `vmlinux`, or a boot image under `arch/<arch>/boot`. */
async function builtKernel(dir: string, names: ReadonlySet<string>): Promise<boolean> {
  if (names.has("vmlinux")) return true;
  for (const arch of await entriesOf(join(dir, "arch"))) {
    const boot = join(dir, "arch", arch.name, "boot");
    for (const image of ["Image", "Image.gz", "bzImage", "zImage"])
      if (await stat(join(boot, image))) return true;
  }
  return false;
}

/** The kernel source an `O=` folder was built from, by the `source` link make leaves in it. */
async function kernelSource(dir: string): Promise<string | undefined> {
  try {
    return physicalPath(resolve(dir, await readlink(join(dir, "source"))));
  } catch {
    // Not a link: not an `O=` folder.
    return undefined;
  }
}

async function separateCMakeBuild(path: string, cache: string): Promise<boolean> {
  const source = /^CMAKE_HOME_DIRECTORY:INTERNAL=(.+)$/m.exec(cache)?.[1]?.trim();
  if (source === undefined || !isAbsolute(source)) return false;
  const physical = await physicalPath(source);
  if (physical === undefined) return false;
  const fromBuild = relative(path, physical);
  if (fromBuild !== ".." && !fromBuild.startsWith(`..${sep}`) && !isAbsolute(fromBuild))
    return false;
  return (
    (await stat(join(physical, "CMakeLists.txt"))) !== undefined &&
    (await stat(join(path, "CMakeLists.txt"))) === undefined
  );
}

/** Gradle modules: the root and folders up to two levels down that hold a build script. */
async function gradleModules(root: string, children: Dirent[], checkout: string | undefined) {
  const scripts = ["build.gradle", "build.gradle.kts"];
  const modules = [{ dir: root, checkout }];
  const look = async (dir: string, depth: number, parent: string | undefined) => {
    const inside = await entriesOf(dir);
    const owner = inside.some((c) => c.name === ".git") ? dir : parent;
    if (inside.some((c) => scripts.includes(c.name))) modules.push({ dir, checkout: owner });
    else if (depth === 1)
      await Promise.all(
        inside
          .filter((c) => c.isDirectory() && !c.name.startsWith(".") && !SKIP.has(c.name))
          .map((c) => look(join(dir, c.name), 2, owner)),
      );
  };
  await Promise.all(
    children.flatMap((c) =>
      c.isDirectory() && !c.name.startsWith(".") && !SKIP.has(c.name)
        ? [look(join(root, c.name), 1, checkout)]
        : [],
    ),
  );
  return modules;
}

const NODE_OUTPUTS = [
  { name: "node_modules", kind: "node-modules", what: "node_modules" },
  { name: ".nuxt", kind: "nuxt", what: "Nuxt build folder" },
  { name: ".output", kind: "nitro", what: "Nitro build output" },
] as const;

/** What a host's thread folder holds besides packages: a Cargo build and the caches tools keep next to their work. */
const SCRATCH_OUTPUTS = [
  { name: "target", kind: "cargo", what: "Cargo build output", beside: "Cargo.toml" },
  { name: ".cache", kind: "scratch-cache", what: "tool cache" },
  { name: "unitcache", kind: "scratch-cache", what: "test unit cache" },
] as const;

async function classifyScratchOutput(output: Output): Promise<Output> {
  if (output.kind === "scratch-cache") {
    const marker = join(output.path, "CACHEDIR.TAG");
    if (
      (await stat(marker))?.isFile() &&
      (await text(marker, 256))?.split(/\r?\n/, 1)[0] === CACHEDIR_TAG
    )
      return { ...output, kind: "cachedir" };
  }
  return output;
}

async function nestedOutputs(
  root: string,
  depth: number,
  rootCheckout: string | undefined,
  scratch: boolean,
): Promise<Output[]> {
  // Package output gets the first share of the measurement budget.
  const packages: (Output | Promise<Output | undefined>)[] = [];
  const extras: Promise<Output>[] = [];
  const look = async (dir: string, level: number, parent: string | undefined): Promise<void> => {
    const children = await entriesOf(dir);
    const names = new Set(children.map((child) => child.name));
    const dirs = new Set(children.filter((c) => c.isDirectory()).map((c) => c.name));
    const checkout = names.has(".git") ? dir : parent;
    const watch = [...new Set([root, dir])];
    if (names.has("package.json"))
      for (const { name, kind, what } of NODE_OUTPUTS) {
        const output = { path: join(dir, name), kind, what, checkout, watch };
        if (dirs.has(name)) packages.push(output);
        else if (children.some((child) => child.isDirectory() && child.name.toLowerCase() === name))
          packages.push(stat(output.path).then((st) => (st?.isDirectory() ? output : undefined)));
      }
    if (scratch)
      for (const spec of SCRATCH_OUTPUTS) {
        if (!dirs.has(spec.name) || ("beside" in spec && !names.has(spec.beside))) continue;
        extras.push(
          classifyScratchOutput({
            path: join(dir, spec.name),
            kind: spec.kind,
            what: spec.what,
            checkout,
            watch,
          }),
        );
      }
    if (level === depth) return;
    await Promise.all(
      children
        .filter((c) => c.isDirectory() && !c.name.startsWith(".") && !SKIP.has(c.name))
        .map((c) => look(join(dir, c.name), level + 1, checkout)),
    );
  };
  await look(root, 0, rootCheckout);
  return (await Promise.all([...packages, ...extras])).filter((output) => output !== undefined);
}

/** What one project holds that a build made and a build makes again. */
async function outputsOf(root: string): Promise<Output[]> {
  const children = await entriesOf(root);
  const names = new Set(children.map((child) => child.name));
  const dirs = new Set(children.filter((c) => c.isDirectory()).map((c) => c.name));
  const checkout = isCheckout(names) ? root : undefined;
  const out: Output[] = [];
  const add = (path: string, kind: Kind, what: string, from = checkout) =>
    out.push({ path, kind, what, checkout: from });

  // An `O=` folder found on its own, such as `~/kernel/out-arm64`.
  if (names.has(".config") && names.has("source") && !names.has("Kconfig")) {
    const source = await kernelSource(root);
    const from = source !== undefined && (await stat(join(source, ".git"))) ? source : undefined;
    add(root, "kernel", "kernel build output", from);
    return out;
  }
  if (dirs.has("out")) {
    const inside = new Set((await entriesOf(join(root, "out"))).map((c) => c.name));
    if (inside.has("soong") || inside.has("target"))
      add(join(root, "out"), "aosp", "AOSP build output");
  }
  if (names.has("Kconfig") && names.has(".config") && (await builtKernel(root, names)))
    add(root, "kernel-in-tree", "kernel tree built in place");
  if (names.has("Cargo.toml") && dirs.has("target"))
    add(join(root, "target"), "cargo", "Cargo build output");
  const gradle = ["settings.gradle", "settings.gradle.kts", "build.gradle", "build.gradle.kts"];
  if (gradle.some((name) => names.has(name))) {
    if (dirs.has(".gradle")) add(join(root, ".gradle"), "gradle", "Gradle project cache");
    const modules = (await gradleModules(root, children, checkout)).sort((a, b) =>
      a.dir.localeCompare(b.dir),
    );
    const checks = modules.flatMap(({ dir, checkout }) =>
      ["build", ".cxx", ".externalNativeBuild"].map((name) => ({
        name,
        path: join(dir, name),
        checkout,
      })),
    );
    const stats = await Promise.all(checks.map(({ path }) => stat(path)));
    for (const [index, st] of stats.entries()) {
      if (!st?.isDirectory()) continue;
      const { name, path, checkout } = checks[index]!;
      add(path, "gradle", `Gradle ${name} output`, checkout);
    }
  }
  const claimed = new Set(out.map((o) => o.path));
  await Promise.all(
    children
      .filter((c) => c.isDirectory() && !claimed.has(join(root, c.name)) && c.name !== ".git")
      .map(async (c) => {
        const path = join(root, c.name);
        const cmake = await text(join(path, "CMakeCache.txt"));
        if (cmake !== undefined) {
          if (await separateCMakeBuild(path, cmake))
            add(
              path,
              "cmake",
              /Emscripten/.test(cmake) ? "Emscripten CMake build" : "CMake build folder",
            );
        } else if ((await text(join(path, "CACHEDIR.TAG"), 256))?.startsWith(CACHEDIR_TAG)) {
          // uv tags the virtual environments it makes.
          if (await stat(join(path, "pyvenv.cfg"))) add(path, "venv", "Python virtual environment");
          else add(path, "cachedir", "build cache");
        }
        // A kernel built with `O=<folder>` inside its own tree.
        else if (names.has("Kconfig") && (await stat(join(path, ".config"))))
          if ((await kernelSource(path)) === root) add(path, "kernel", "kernel build output");
      }),
  );
  out.push(...(await nestedOutputs(root, PACKAGE_DEPTH, checkout, false)));
  return out;
}

type Sweeper = ReturnType<typeof createSweeper>;

const ACTIVITY_CONCURRENCY = 16;
/**
 * A folder goes to the worker once the calling thread has read this many entries and this many more
 * are known to wait: the worker costs 35-40 ms to start, and a folder that is nearly done or turns
 * up a recent write early must not pay for it.
 */
const HANDOFF = 1000;

/** The newest change to a folder and to what sits directly in it. */
async function folderChange(dir: string, stop: () => boolean) {
  let latest = -Infinity;
  let complete = true;
  if (stop()) return { latest, complete: false };
  const own = await stat(dir);
  if (own === undefined) return { latest, complete };
  latest = own.mtimeMs;
  if (stop()) return { latest, complete: false };
  const children = await entriesOf(dir);
  let index = 0;
  const workers = Math.min(ACTIVITY_CONCURRENCY, children.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (index < children.length) {
        if (stop()) {
          complete = false;
          return;
        }
        const child = children[index++]!;
        const st = await stat(join(dir, child.name));
        if (st !== undefined && st.mtimeMs > latest) latest = st.mtimeMs;
      }
    }),
  );
  return { latest, complete };
}

/** Look for a recent write without following symlinks or assuming an incomplete walk means idle. */
async function activity(path: string, stop: () => boolean, recent: number, sweeper: Sweeper) {
  let latest = -Infinity;
  let complete = true;
  let hasCheckout = false;
  let directoryIssue: string | undefined;
  const uid = process.geteuid?.();
  let done = false;
  let visited = 0;
  const pending = [path];
  let active = 0;
  await new Promise<void>((resolve) => {
    const stopped = () => {
      if (!done && stop()) {
        complete = false;
        done = true;
      }
      return done;
    };
    const pump = () => {
      while (
        active < ACTIVITY_CONCURRENCY &&
        pending.length > 0 &&
        (visited < HANDOFF || pending.length < HANDOFF) &&
        !stopped()
      ) {
        const next = pending.pop()!;
        active++;
        visited++;
        void visit(next);
      }
      if (active === 0) resolve();
    };
    const visit = async (next: string) => {
      try {
        const st = await lstat(next);
        if (st.mtimeMs > latest) latest = st.mtimeMs;
        if (latest > recent) {
          done = true;
        } else if (st.isDirectory() && !stopped()) {
          directoryIssue ??= directoryProblem(st, uid);
          const names = await readdir(next);
          if (!done) {
            if (names.includes(".git")) hasCheckout = true;
            for (let i = 0; i < names.length; i++) pending.push(join(next, names[i]!));
          }
        }
      } catch {
        // An unreadable path rules out proving idleness, but another can still show activity.
        complete = false;
      } finally {
        active--;
        pump();
      }
    };
    pump();
  });
  if (!done && pending.length > 0) {
    const rest = await sweeper.sweep(pending, latest, recent);
    latest = rest.latest;
    hasCheckout ||= rest.hasCheckout;
    directoryIssue ??= rest.directoryIssue;
    if (!rest.complete) {
      complete = false;
      // The worker ran out of time on its own clock: this one records the cut for the report.
      stop();
    }
  }
  return {
    lastUsed: Number.isFinite(latest) ? new Date(latest) : null,
    complete,
    hasCheckout,
    directoryIssue,
  };
}

/** Whether each kind can go without asking, and why: some take hours to build again. */
const rebuild: Record<Kind, { verdict: "safe" | "ask"; why: string }> = {
  aosp: { verdict: "ask", why: "An AOSP build takes hours to make it again." },
  kernel: { verdict: "ask", why: "A kernel build takes from minutes to hours to make it again." },
  "kernel-in-tree": {
    verdict: "ask",
    why: "A kernel build takes from minutes to hours to make it again.",
  },
  "node-modules": {
    verdict: "ask",
    why: "Check that dependencies can be installed again and that no local edits are needed.",
  },
  nuxt: {
    verdict: "ask",
    why: "Check that Nuxt can regenerate this folder and that it contains no local-only files.",
  },
  nitro: {
    verdict: "ask",
    why: "Check that the build can regenerate this folder and that it contains no local-only files.",
  },
  gradle: { verdict: "safe", why: "Gradle makes it again on the next build." },
  cargo: { verdict: "safe", why: "cargo makes it again on the next build." },
  "scratch-cache": {
    verdict: "ask",
    why: "Its name alone doesn't say whether a tool makes it again.",
  },
  cmake: { verdict: "safe", why: "CMake regenerates the build files." },
  cachedir: {
    verdict: "safe",
    why: "It carries a CACHEDIR.TAG: the tool that made it can make it again.",
  },
  venv: {
    verdict: "ask",
    why: "`uv sync` makes it again, but packages installed into it by hand are lost.",
  },
};

function judge(
  output: Output,
  { lastUsed, complete, hasCheckout, directoryIssue }: Awaited<ReturnType<typeof activity>>,
  busy: boolean,
  recent: number,
): Found & { evidence: string[] } {
  const evidence: string[] = [];
  let verdict: Found["verdict"];
  if (busy) {
    verdict = "live";
    evidence.push("A running process works inside it.");
  } else if (lastUsed !== null && lastUsed.getTime() > recent) {
    verdict = "live";
    evidence.push(
      output.watch === undefined
        ? "A build wrote to it in the last 24 hours."
        : "Its project changed in the last 7 days.",
    );
  } else if (hasCheckout && output.kind !== "kernel-in-tree") {
    verdict = "ask";
    evidence.push("It contains a Git checkout.");
  } else if (output.checkout === undefined && output.watch === undefined) {
    verdict = "ask";
    evidence.push(
      "Its project isn't a git checkout, so whatfrees can't tell its sources are still there.",
    );
  } else verdict = rebuild[output.kind].verdict;
  if (directoryIssue !== undefined && verdict === "safe") {
    verdict = "ask";
    evidence.push(directoryIssue);
  }
  if (!complete && verdict !== "live") {
    verdict = "ask";
    evidence.push("whatfrees couldn't check the whole folder.");
  }
  evidence.push(rebuild[output.kind].why);
  const inTree = output.kind === "kernel-in-tree";
  if (inTree)
    evidence.push(
      "The size counts the whole tree, sources included; `make clean` removes the build output and keeps .config.",
    );
  const command: Argv = inTree ? ["make", "-C", output.path, "clean"] : removeTree(output.path);
  return {
    what: output.what,
    path: output.path,
    verdict,
    evidence,
    command,
    ...(inTree ? { precision: "upper-bound" as const } : {}),
    lastUsed,
  };
}

const projectBuilds = defineSource({
  id: "build-output",
  description:
    "Build output in your projects: AOSP out/, kernel builds, Gradle, Cargo and CMake build folders, and the node_modules and Nuxt output of idle projects.",
  platforms: ["linux", "darwin"],
  detect: () => true,
  async entries(ctx) {
    const start = performance.now();
    const end = ctx.deadline ?? Infinity;
    const cutoff = start + (end - start) * DISCOVERY_SHARE;
    let cut = false;
    const stop = () => (cut ||= performance.now() >= cutoff || ctx.signal.aborted);
    const [roots, busy] = await Promise.all([
      projectRoots(ctx, stop),
      busyDirs(ctx.platform, ctx.signal),
    ]);
    const outputs: Output[] = [];
    // Some hosts give each thread a folder of its own, with no checkout behind it.
    const threads = (
      await Promise.all(
        hostSites(ctx.home).flatMap(({ paths }) =>
          paths.scratch === undefined
            ? []
            : [
                entriesOf(paths.scratch).then((children) =>
                  children
                    .filter((child) => child.isDirectory())
                    .map((child) => join(paths.scratch!, child.name)),
                ),
              ],
        ),
      )
    ).flat();
    await Promise.all([
      ...roots.map(async (root) => {
        if (!stop()) outputs.push(...(await outputsOf(root)));
      }),
      ...threads.map(async (thread) => {
        if (stop()) return;
        outputs.push(...(await nestedOutputs(thread, SCRATCH_DEPTH, undefined, true)));
      }),
    ]);
    if (cut) ctx.reportTimeout?.();
    const seen = new Set<string>();
    const unique = outputs.filter((o) => !seen.has(o.path) && seen.add(o.path));
    const activityCutoff = start + (end - start) * ((1 + DISCOVERY_SHARE) / 2);
    const stopActivity = () => {
      const stopped = performance.now() >= activityCutoff || ctx.signal.aborted;
      if (stopped && !cut) {
        cut = true;
        ctx.reportTimeout?.();
      }
      return stopped;
    };
    // Outputs of one project watch the same folders: read each once per scan.
    const changes = new Map<string, ReturnType<typeof folderChange>>();
    const lastChange = async (dirs: readonly string[]) => {
      let latest = -Infinity;
      let complete = true;
      for (const dir of dirs) {
        let pending = changes.get(dir);
        if (!pending) {
          pending = folderChange(dir, stopActivity);
          changes.set(dir, pending);
        }
        const change = await pending;
        latest = Math.max(latest, change.latest);
        if (!change.complete) complete = false;
      }
      return { lastUsed: Number.isFinite(latest) ? new Date(latest) : null, complete };
    };
    const now = Date.now();
    const sweeper = createSweeper(activityCutoff, ctx.signal);
    const entries = await Promise.all(
      unique.map(async (output) => {
        const recent = now - (output.watch === undefined ? DAY_MS : IDLE_MS);
        const inUse = (output.watch ?? [output.path]).some((dir) => busy.has(dir));
        const changed = inUse
          ? { lastUsed: null, complete: false, hasCheckout: false, directoryIssue: undefined }
          : output.watch === undefined
            ? await activity(output.path, stopActivity, recent, sweeper)
            : {
                ...(await lastChange(output.watch)),
                hasCheckout: false,
                directoryIssue: undefined,
              };
        if (
          output.watch !== undefined &&
          rebuild[output.kind].verdict === "safe" &&
          changed.complete &&
          (changed.lastUsed?.getTime() ?? -Infinity) <= recent
        ) {
          // A scratch project's timestamp doesn't tell us what its output contains.
          const checked = await activity(output.path, stopActivity, Infinity, sweeper);
          changed.complete = checked.complete;
          changed.hasCheckout = checked.hasCheckout;
          changed.directoryIssue = checked.directoryIssue;
        }
        return judge(output, changed, inUse, recent);
      }),
    ).finally(sweeper.close);

    const byCheckout = new Map<string, { path: string; entry: (typeof entries)[number] }[]>();
    for (const [i, { checkout, path }] of unique.entries()) {
      const entry = entries[i]!;
      if (checkout === undefined || entry.verdict !== "safe") continue;
      const outputs = byCheckout.get(checkout) ?? [];
      outputs.push({ path: relative(checkout, path), entry });
      byCheckout.set(checkout, outputs);
    }
    const gate = limiter();
    await Promise.all(
      [...byCheckout].map(async ([checkout, candidates]) => {
        // A case-only rename on a default macOS volume can leave the old spelling in the index.
        const mac = ctx.platform === "darwin";
        const key = (path: string) => (mac ? path.normalize().toLowerCase() : path);
        const paths = candidates.map(({ path }) =>
          mac ? `:(icase,literal)${path}` : `:(literal)${path}`,
        );
        const listed = await git(
          checkout,
          ["--no-literal-pathspecs", "ls-files", "-z", "--", ...paths],
          ctx,
          gate,
          end,
        ).catch(() => undefined);
        const tracked = listed?.split("\0").map(key);
        for (const { path: candidate, entry } of candidates) {
          const path = key(candidate);
          if (
            tracked !== undefined &&
            !tracked.some((file) => file === path || file.startsWith(path + sep))
          )
            continue;
          entry.verdict = "ask";
          entry.evidence.unshift(
            tracked === undefined
              ? "Git couldn't check which files it tracks inside it."
              : "Git tracks files inside it.",
          );
        }
      }),
    );
    return entries;
  },
});

/** ccache's settings file, where the user's own settings live. */
function ccacheConfig(ctx: SourceContext): string[] {
  const [configPath] = envPaths(ctx, "CCACHE_CONFIGPATH");
  if (configPath !== undefined) return [configPath];
  const [xdg] = envPaths(ctx, "XDG_CONFIG_HOME");
  return [
    join(ctx.home, ".ccache", "ccache.conf"),
    ctx.platform === "darwin"
      ? join(ctx.home, "Library", "Preferences", "ccache", "ccache.conf")
      : join(xdg ?? join(ctx.home, ".config"), "ccache", "ccache.conf"),
  ];
}

function readConfigDir(file: string): string | undefined {
  const config = lstatSync(file)?.isFile() ? readText(file) : undefined;
  const dir = /^\s*cache_dir\s*=\s*(.+?)\s*$/m.exec(config ?? "")?.[1];
  return dir !== undefined && isAbsolute(dir) ? resolve(dir) : undefined;
}

function ccache(ctx: SourceContext): Place[] {
  const [named] = envPaths(ctx, "CCACHE_DIR");
  const configured = ccacheConfig(ctx)
    .map(readConfigDir)
    .find((dir) => dir !== undefined);
  const legacy = join(ctx.home, ".ccache");
  const path =
    named ??
    configured ??
    (lstatSync(legacy)?.isDirectory() ? legacy : userCache(ctx, "ccache", "ccache"));
  const why = "ccache compiles a file again on a miss.";
  // `ccache -C` keeps the cache's folders, statistics and settings, so it frees a little less than
  // the folder holds; rm -rf frees all of it, and is the command unless the settings live there.
  if (lstatSync(join(path, "ccache.conf")) === undefined)
    return [
      {
        path,
        what: "ccache",
        ...removeCache(ctx, path, "CCACHE_DIR", why, configured === path ? "cache_dir" : undefined),
      },
    ];
  if (path.includes("$")) return [];
  return [
    {
      path,
      what: "ccache",
      verdict: "ask",
      precision: "upper-bound",
      command: ["env", `CCACHE_DIR=${path}`, "ccache", "-C"],
      evidence: [
        why,
        "Its settings are in this folder, so `ccache -C` empties it and keeps them, with its statistics and folders: it frees a little less than this.",
      ],
    },
  ];
}

function sccache(ctx: SourceContext): Place[] {
  return [...envPaths(ctx, "SCCACHE_DIR"), userCache(ctx, "sccache", "Mozilla.sccache")].map(
    (path) => ({
      path,
      what: "sccache",
      ...removeCache(ctx, path, "SCCACHE_DIR", "sccache compiles a file again on a miss."),
    }),
  );
}

/** Emscripten's cache: `EM_CACHE`, the `CACHE` its settings file names, then where emsdk and old releases keep it. */
function emscripten(ctx: SourceContext): Place[] {
  const settings = readText(join(ctx.home, ".emscripten")) ?? "";
  const cacheSetting = /^\s*CACHE\s*=\s*['"]([^'"]+)['"]/m.exec(settings)?.[1];
  const configured =
    cacheSetting !== undefined && isAbsolute(cacheSetting) ? resolve(cacheSetting) : undefined;
  const frozen =
    ["1", "true"].includes((ctx.env.EM_FROZEN_CACHE ?? "").toLowerCase()) ||
    /^\s*FROZEN_CACHE\s*=\s*True/m.test(settings);
  const emsdk = [...envPaths(ctx, "EMSDK"), join(ctx.home, "emsdk")];
  const paths = [
    ...envPaths(ctx, "EM_CACHE"),
    ...(configured === undefined ? [] : [configured]),
    ...emsdk.map((dir) => join(dir, "upstream", "emscripten", "cache")),
    join(ctx.home, ".emscripten_cache"),
  ];
  const why =
    "emcc builds the system libraries in it again when a build needs them, which takes minutes.";
  return paths.map((path) => ({
    path,
    what: "Emscripten cache",
    ...removeCache(
      ctx,
      path,
      "EM_CACHE",
      frozen ? "FROZEN_CACHE is on, so emcc can't build this cache again." : why,
      configured === path ? "CACHE" : undefined,
    ),
    ...(frozen ? { verdict: "ask" as const } : {}),
  }));
}

export function buildOutputSources(): Source[] {
  return [
    projectBuilds,
    placeSource({
      id: "ccache",
      description: "ccache's compiler cache.",
      places: ccache,
    }),
    placeSource({ id: "sccache", description: "sccache's local compiler cache.", places: sccache }),
    placeSource({
      id: "emscripten-cache",
      description: "Emscripten's cache of system libraries built for WebAssembly.",
      places: emscripten,
    }),
  ];
}
