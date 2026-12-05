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

/** Content folders walked out of a store's 256: files land in them by hash, so each holds a like share. */
const SAMPLE = 16;

/**
 * Every 16th of the store's content folders (`00`, `10`, … `f0`), when it has the 256 that file
 * hashes spread over evenly; a store with fewer is walked whole.
 */
function sample(files: string): Found["sample"] {
  let buckets: string[];
  try {
    buckets = readdirSync(files).filter((name) => /^[0-9a-f]{2}$/.test(name));
  } catch {
    // Unreadable: the walk reports that.
    return undefined;
  }
  if (buckets.length < SAMPLE * 2) return undefined;
  buckets.sort();
  const step = buckets.length / SAMPLE;
  const paths = Array.from({ length: SAMPLE }, (_, i) =>
    join(files, buckets[Math.floor(i * step)]!),
  );
  return { paths, scale: buckets.length / SAMPLE };
}

/** The store each pnpm major uses under `--store-dir`; it appends the version unless the path ends in it. */
const pnpmFor = new Map([
  ["v3", "pnpm 7 to 9"],
  ["v10", "pnpm 10"],
  ["v11", "pnpm 11 and 12"],
]);

export const pnpmStore = defineSource({
  id: "pnpm-store",
  description:
    "pnpm content-addressable stores: the files no project links to, which prune removes.",
  platforms: ["linux", "darwin"],
  detect: (ctx) => storeRoots(ctx).some(isDir),
  entries(ctx): Found[] {
    return Array.from(stores(ctx), ([path, version]) => {
      const virtualStore = isDir(join(path, "links"));
      // A sample of `files` says nothing about the virtual store's slots beside it.
      const some = virtualStore ? undefined : sample(join(path, "files"));
      return {
        key: path,
        what: `pnpm ${version} store`,
        // `pnpm store prune` deletes the files here with one link left; the walk counts the same.
        path: virtualStore ? path : join(path, "files"),
        precision: "upper-bound" as const,
        verdict: "ask" as const,
        evidence: [
          ...(virtualStore
            ? [
                "Measures the whole store, including global virtual store slots; prune keeps slots still in use.",
              ]
            : ["Counts the content files no project hard-links to."]),
          "pnpm 12 keeps those a project uses through a copy or clone.",
          `Run it with ${pnpmFor.get(version) ?? `the pnpm whose store is ${version}`}; another pnpm prunes an empty store nested inside this one.`,
        ],
        command: ["pnpm", "store", "prune", "--store-dir", path],
        ...(some === undefined ? {} : { sample: some }),
      };
    });
  },
});
