// pnpm's content-addressable store. Projects hard-link its files into their node_modules, so a
// file there with one link left is one no project uses: what `pnpm store prune` frees.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { measure } from "../measure.ts";
import type { Bytes } from "../schema.ts";
import { defineSource, type Found, type SourceContext } from "../source.ts";

function isDir(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/** `store-dir` from pnpm's global rc file or `~/.npmrc`, read instead of starting pnpm. */
function configuredStore({ platform, home, env }: SourceContext): string | undefined {
  const config =
    env.XDG_CONFIG_HOME ??
    (platform === "darwin" ? join(home, "Library", "Preferences") : join(home, ".config"));
  for (const file of [join(config, "pnpm", "rc"), join(home, ".npmrc")]) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      // No such file: pnpm reads the next one.
      continue;
    }
    const value = /^\s*store-dir\s*=\s*(.+?)\s*$/m.exec(text)?.[1];
    if (value !== undefined) return resolve(home, value.replace(/^~(?=\/)/, home));
  }
  return undefined;
}

/** Folders that hold `v<n>` stores, in the order pnpm picks them. */
function storeRoots(ctx: SourceContext): string[] {
  const { platform, home, env } = ctx;
  const roots = [
    env.npm_config_store_dir,
    configuredStore(ctx),
    env.PNPM_HOME && join(env.PNPM_HOME, "store"),
    platform === "darwin"
      ? join(home, "Library", "pnpm", "store")
      : join(env.XDG_DATA_HOME ?? join(home, ".local", "share"), "pnpm", "store"),
  ];
  return [...new Set(roots.filter((root): root is string => Boolean(root)).map((r) => resolve(r)))];
}

/** Every `v<n>` store under the first root that has one, newest first: pnpm uses the newest. */
function stores(ctx: SourceContext): { path: string; version: number }[] {
  for (const root of storeRoots(ctx)) {
    const own = /\/v(\d+)$/.exec(root);
    if (own && isDir(join(root, "files"))) return [{ path: root, version: Number(own[1]) }];
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      // No store here; pnpm looks in the next place.
      continue;
    }
    const found = names
      .map((name) => ({ path: join(root, name), version: Number(/^v(\d+)$/.exec(name)?.[1]) }))
      .filter((store) => store.version > 0 && isDir(join(store.path, "files")))
      .sort((a, b) => b.version - a.version);
    if (found.length > 0) return found;
  }
  return [];
}

export const pnpmStore = defineSource({
  id: "pnpm-store",
  description: "pnpm's content-addressable store: the files no project links to any more.",
  platforms: ["linux", "darwin"],
  detect: (ctx) => storeRoots(ctx).some(isDir),
  async entries(ctx): Promise<Found[]> {
    const [current, ...older] = stores(ctx);
    if (current === undefined) return [];

    // Only `files/` is walked: a file there with one link is one no node_modules uses.
    const left = (ctx.deadline ?? Infinity) - performance.now();
    const [files] = await measure([join(current.path, "files")], {
      // Walkers get 200 ms to stop after the deadline; the rest is margin before the runner aborts.
      deadlineMs: Math.max(0, left - 400),
      signal: ctx.signal,
    });
    const bytes: Bytes = {
      frees: files!.frees,
      apparent: files!.apparent,
      shared: files!.shared,
      precision: files!.precision,
    };
    const evidence = ["Counts the store's files that no project hard-links to any more."];
    if (isDir(join(current.path, "links")) && bytes.precision === "exact") {
      // Unused packages in the global virtual store (`links/`) go too, and the files only they
      // link to, which a count of single links can't see.
      bytes.precision = "lower-bound";
      evidence.push("Prune also drops unused packages from links/, which this count leaves out.");
    }
    return [
      {
        what: "pnpm store",
        path: current.path,
        bytes,
        verdict: "safe",
        evidence,
        command: ["pnpm", "store", "prune"],
      },
      ...older.map((store): Found => ({
        what: `pnpm v${store.version} store, older than the v${current.version} one pnpm uses`,
        path: store.path,
        verdict: "ask",
        evidence: [
          "Projects last installed by an older pnpm may still link into it; deleting it keeps their hard-linked files.",
        ],
        command: ["rm", "-rf", "--", store.path],
      })),
    ];
  },
});
