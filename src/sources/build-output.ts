// Build output inside the user's projects (AOSP `out/`, kernel builds, Gradle, Cargo and CMake
// build folders) and the compiler caches behind them. Projects come from their owners first (T3
// Code's projects, Claude Code's, the repositories behind agent worktrees), then from a shallow look
// at the folders people keep code in; the home folder is never walked.
import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Argv } from "../command.ts";
import { defineSource, type Found, type Source, type SourceContext } from "../source.ts";
import {
  agentRoots,
  claudeProjects,
  lstat as lstatSync,
  readText,
  t3Database,
} from "./agent-roots.ts";
import { envPaths, placeSource, removeCache, removeTree, userCache, type Place } from "./places.ts";
import { busyDirs } from "./process.ts";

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
/** Children of an output folder whose mtimes count as its last change. */
const CHILDREN = 256;
const CACHEDIR_TAG = "Signature: 8a477f597d28d172789f06886806bc55";

type Kind =
  | "aosp"
  | "kernel"
  | "kernel-in-tree"
  | "gradle"
  | "cargo"
  | "cmake"
  | "cachedir"
  | "venv";

interface Output {
  path: string;
  kind: Kind;
  what: string;
  /** The checkout the output is built from; undefined when it isn't one. */
  checkout: string | undefined;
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

async function text(path: string, limit = 64 * 1024): Promise<string | undefined> {
  try {
    return (await readFile(path, "utf8")).slice(0, limit);
  } catch {
    // Missing or unreadable: callers treat both as absent.
    return undefined;
  }
}

/** The projects T3 Code has open, from its database, read without writing to it or its sidecars. */
async function t3Projects(home: string): Promise<string[]> {
  const file = t3Database(home);
  if (file === undefined) return [];
  const sidecars = ["-wal", "-shm", "-journal"].filter((s) => lstatSync(file + s) !== undefined);
  const uri = pathToFileURL(file);
  // While T3 Code runs, `readonly_shm` reads its WAL without writing; with no sidecars nothing
  // else has the file open. A hot rollback journal could only be read by writing.
  if (sidecars.join() === "-wal,-shm") {
    uri.searchParams.set("mode", "ro");
    uri.searchParams.set("readonly_shm", "1");
  } else if (sidecars.length === 0) uri.searchParams.set("immutable", "1");
  else return [];
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(uri.href, { readOnly: true, timeout: 500 });
    try {
      return db
        .prepare("select workspace_root as root from projection_projects where deleted_at is null")
        .all()
        .flatMap(({ root }) => (typeof root === "string" && isAbsolute(root) ? [root] : []));
    } finally {
      db.close();
    }
  } catch {
    // An older or busy database only hides T3 Code's projects; the other owners still answer.
    return [];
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
  const repos = new Set<string>();
  const look = async (dir: string, depth: number): Promise<void> => {
    for (const child of await entriesOf(dir)) {
      if (!child.isDirectory()) continue;
      const path = join(dir, child.name);
      const dotgit = await stat(join(path, ".git"));
      if (dotgit?.isFile()) {
        const repo = await repositoryOf(path);
        if (repo !== undefined) repos.add(repo);
      } else if (dotgit?.isDirectory()) repos.add(path);
      // Codex keeps `<bucket>/<repo>`, Conductor `<repo>/<workspace>`.
      else if (depth === 0) await look(path, 1);
    }
  };
  await look(root, 0);
  const found = [...repos];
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
  const t3 = await t3Projects(ctx.home);
  const agents = agentRoots({ home: ctx.home, env }, []).filter(
    // T3 Code's projects table names its repositories; Claude Code's are in `~/.claude.json`.
    (root) => root.agent !== "Claude Code" && (root.agent !== "T3 Code" || t3.length === 0),
  );
  const lists = await Promise.all([
    codeFolderProjects(ctx, stop),
    ...agents.map((root) => agentRepositories(ctx, root.dir)),
  ]);
  const all = [...t3, ...claudeProjects({ home: ctx.home, env }), ...lists.flat()];
  return [...new Set(all.map((path) => resolve(path)))].sort();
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
    return resolve(dir, await readlink(join(dir, "source")));
  } catch {
    // Not a link: not an `O=` folder.
    return undefined;
  }
}

/** Gradle modules: the root and folders up to two levels down that hold a build script. */
async function gradleModules(root: string, children: Dirent[]): Promise<string[]> {
  const scripts = ["build.gradle", "build.gradle.kts"];
  const modules = [root];
  const look = async (dir: string, depth: number) => {
    const inside = await entriesOf(dir);
    if (inside.some((c) => scripts.includes(c.name))) modules.push(dir);
    else if (depth === 1)
      await Promise.all(
        inside
          .filter((c) => c.isDirectory() && !c.name.startsWith(".") && !SKIP.has(c.name))
          .map((c) => look(join(dir, c.name), 2)),
      );
  };
  await Promise.all(
    children
      .filter((c) => c.isDirectory() && !c.name.startsWith(".") && !SKIP.has(c.name))
      .map((c) => look(join(root, c.name), 1)),
  );
  return modules;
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
    for (const module of await gradleModules(root, children)) {
      for (const name of ["build", ".cxx", ".externalNativeBuild"]) {
        const path = join(module, name);
        if ((await stat(path))?.isDirectory()) add(path, "gradle", `Gradle ${name} output`);
      }
    }
  }
  const claimed = new Set(out.map((o) => o.path));
  await Promise.all(
    children
      .filter((c) => c.isDirectory() && !claimed.has(join(root, c.name)) && c.name !== ".git")
      .map(async (c) => {
        const path = join(root, c.name);
        const cmake = await text(join(path, "CMakeCache.txt"));
        if (cmake !== undefined)
          add(
            path,
            "cmake",
            /Emscripten/.test(cmake) ? "Emscripten CMake build" : "CMake build folder",
          );
        else if ((await text(join(path, "CACHEDIR.TAG"), 256))?.startsWith(CACHEDIR_TAG)) {
          // uv tags the virtual environments it makes.
          if (await stat(join(path, "pyvenv.cfg"))) add(path, "venv", "Python virtual environment");
          else add(path, "cachedir", "build cache");
        }
        // A kernel built with `O=<folder>` inside its own tree.
        else if (names.has("Kconfig") && (await stat(join(path, ".config"))))
          if ((await kernelSource(path)) === root) add(path, "kernel", "kernel build output");
      }),
  );
  return out;
}

/** The latest mtime of a folder and its children: a build writes there each time it runs. */
async function lastChange(path: string): Promise<Date | undefined> {
  const own = await stat(path);
  if (!own?.isDirectory()) return undefined;
  let latest = own.mtimeMs;
  const children = (await entriesOf(path)).slice(0, CHILDREN);
  for (const st of await Promise.all(children.map((c) => stat(join(path, c.name)))))
    if (st !== undefined) latest = Math.max(latest, st.mtimeMs);
  return new Date(latest);
}

/** Whether each kind can go without asking, and why: some take hours to build again. */
const rebuild: Record<Kind, { verdict: "safe" | "ask"; why: string }> = {
  aosp: { verdict: "ask", why: "An AOSP build takes hours to make it again." },
  kernel: { verdict: "ask", why: "A kernel build takes from minutes to hours to make it again." },
  "kernel-in-tree": {
    verdict: "ask",
    why: "A kernel build takes from minutes to hours to make it again.",
  },
  gradle: { verdict: "safe", why: "Gradle makes it again on the next build." },
  cargo: { verdict: "safe", why: "cargo makes it again on the next build." },
  cmake: { verdict: "safe", why: "CMake and the build make it again; it holds no sources." },
  cachedir: {
    verdict: "safe",
    why: "It carries a CACHEDIR.TAG: the tool that made it can make it again.",
  },
  venv: {
    verdict: "ask",
    why: "`uv sync` makes it again, but packages installed into it by hand are lost.",
  },
};

function judge(output: Output, lastUsed: Date | undefined, busy: ReadonlySet<string>): Found {
  const evidence: string[] = [];
  let verdict: Found["verdict"];
  if (busy.has(output.path)) {
    verdict = "live";
    evidence.push("A running process works inside it.");
  } else if (lastUsed !== undefined && Date.now() - lastUsed.getTime() < DAY_MS) {
    verdict = "live";
    evidence.push("A build wrote to it in the last 24 hours.");
  } else if (output.checkout === undefined) {
    verdict = "ask";
    evidence.push(
      "Its project isn't a git checkout, so whatfrees can't tell its sources are still there.",
    );
  } else verdict = rebuild[output.kind].verdict;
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
    lastUsed: lastUsed ?? null,
  };
}

const projectBuilds = defineSource({
  id: "build-output",
  description:
    "Build output in your projects: AOSP out/, kernel builds, Gradle, Cargo and CMake build folders.",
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
    await Promise.all(
      roots.map(async (root) => {
        if (!stop()) outputs.push(...(await outputsOf(root)));
      }),
    );
    if (cut) ctx.reportTimeout?.();
    const seen = new Set<string>();
    const unique = outputs.filter((o) => !seen.has(o.path) && seen.add(o.path));
    const changed = await Promise.all(unique.map((o) => lastChange(o.path)));
    return unique.map((output, i) => judge(output, changed[i], busy));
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
    return [{ path, what: "ccache", ...removeCache(ctx, path, "CCACHE_DIR", why) }];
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
  const configured = /^\s*CACHE\s*=\s*['"]([^'"]+)['"]/m.exec(settings)?.[1];
  const frozen =
    ["1", "true"].includes((ctx.env.EM_FROZEN_CACHE ?? "").toLowerCase()) ||
    /^\s*FROZEN_CACHE\s*=\s*True/m.test(settings);
  const emsdk = [...envPaths(ctx, "EMSDK"), join(ctx.home, "emsdk")];
  const paths = [
    ...envPaths(ctx, "EM_CACHE"),
    ...(configured !== undefined && isAbsolute(configured) ? [resolve(configured)] : []),
    ...emsdk.map((dir) => join(dir, "upstream", "emscripten", "cache")),
    join(ctx.home, ".emscripten_cache"),
  ];
  const why =
    "emcc builds the system libraries in it again when a build needs them, which takes minutes.";
  return paths.map((path) =>
    frozen
      ? {
          path,
          what: "Emscripten cache",
          verdict: "ask",
          command: removeTree(path),
          evidence: ["FROZEN_CACHE is on, so emcc can't build this cache again."],
        }
      : { path, what: "Emscripten cache", ...removeCache(ctx, path, "EM_CACHE", why) },
  );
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
