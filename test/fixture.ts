// A small disk to point whatfrees at, the one example source the tests share, and a fingerprint of
// a tree that changes if anything in it is deleted, moved, written or replaced.
import { lstatSync, linkSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineSource, type Source } from "../src/sources.ts";

/** `home/` with agent leftovers and a cache, plus `outside/`, which home's links point into. */
export function makeDisk(base: string): { home: string; leftovers: string; outside: string } {
  const home = join(base, "home");
  const leftovers = join(home, "worktrees");
  const outside = join(base, "outside");
  mkdirSync(join(leftovers, "old-repro/node_modules/pkg"), { recursive: true });
  mkdirSync(join(leftovers, "it's $(touch pwned)"), { recursive: true });
  mkdirSync(join(leftovers, "live-repo/.git"), { recursive: true });
  mkdirSync(join(home, ".cache/tool"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(leftovers, "old-repro/node_modules/pkg/index.js"), "x".repeat(64 * 1024));
  writeFileSync(join(leftovers, "it's $(touch pwned)/log.txt"), "y".repeat(16 * 1024));
  writeFileSync(join(leftovers, "live-repo/.git/HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(home, ".cache/tool/blob"), "z".repeat(128 * 1024));
  writeFileSync(join(outside, "store-file"), "s".repeat(32 * 1024));
  linkSync(join(outside, "store-file"), join(leftovers, "old-repro/node_modules/pkg/linked"));
  symlinkSync(join(outside, "store-file"), join(leftovers, "old-repro/to-outside"));
  return { home, leftovers, outside };
}

/** Each folder under `dir`, measured by whatfrees, with `rm -rf` as its command. */
export function exampleSource(dir: string, overrides: Partial<Source> = {}): Source {
  return defineSource({
    id: "example",
    description: "Each folder under a test directory.",
    platforms: ["linux", "darwin"],
    detect: () => true,
    entries: () =>
      readdirSync(dir).map((name) => ({
        what: `folder ${name}`,
        path: join(dir, name),
        verdict: "orphan" as const,
        evidence: ["Nothing in the test uses it."],
        command: ["rm", "-rf", "--", join(dir, name)] as const,
      })),
    ...overrides,
  });
}

/** Every entry under `dir`, not following symlinks: what changes when a file is touched in any way but read. */
export function fingerprint(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ["", ...readdirSync(dir, { recursive: true }).map(String)]) {
    const st = lstatSync(join(dir, name));
    out[name] = [st.ino, st.mode, st.nlink, st.size, st.mtimeMs, st.ctimeMs].join(" ");
  }
  return out;
}

/**
 * An environment where the real sources find nothing: `home` is empty, no XDG directory points
 * elsewhere, TMPDIR is an empty folder, Docker's socket is missing, and PATH holds no container
 * CLI or git. A test that runs the bin with it doesn't depend on the machine's Docker, Podman,
 * worktrees or temp files.
 */
export function emptyMachine(home: string): Record<string, string> {
  const bin = join(home, "empty-bin");
  mkdirSync(bin, { recursive: true });
  return {
    PATH: bin,
    HOME: home,
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local/share"),
    XDG_RUNTIME_DIR: join(home, "run"),
    TMPDIR: join(home, "tmp"),
    DOCKER_HOST: `unix://${join(home, "run/missing-docker.sock")}`,
  };
}

/** The precision of a whole tree read to the end: macOS volumes are APFS, whose clones may share blocks. */
export const WHOLE_TREE = process.platform === "darwin" ? "upper-bound" : "exact";
