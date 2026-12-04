import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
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

/** Candidate roots, not an attempt to reproduce pnpm's configuration resolution. */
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

function stores(ctx: SourceContext): Map<string, string> {
  const stores = new Map<string, string>();
  for (const root of storeRoots(ctx)) {
    const own = /\/(v[1-9]\d*)$/.exec(root)?.[1];
    if (own && isDir(join(root, "files"))) stores.set(root, own);
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      // Missing or unreadable roots tell us nothing about the active store.
      continue;
    }
    for (const name of names.sort()) {
      const path = join(root, name);
      if (/^v[1-9]\d*$/.test(name) && isDir(join(path, "files"))) stores.set(path, name);
    }
  }
  return stores;
}

export const pnpmStore = defineSource({
  id: "pnpm-store",
  description: "Versioned pnpm content-addressable stores.",
  platforms: ["linux", "darwin"],
  detect: (ctx) => storeRoots(ctx).some(isDir),
  entries(ctx): Found[] {
    return Array.from(stores(ctx), ([path, version]) => ({
      what: `pnpm ${version} store`,
      path,
      bytes: { frees: 0, apparent: 0, shared: 0, precision: "unmeasured" },
      verdict: "ask",
      evidence: [
        "Run pnpm store path in your project to identify the store that pnpm would use there.",
        "Link counts don't tell us what pnpm would keep, so prune savings are unmeasured.",
      ],
      command: ["pnpm", "store", "path"],
    }));
  },
});
