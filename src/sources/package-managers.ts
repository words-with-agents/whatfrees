// Package-manager caches. Each is a place the tool downloads into and fetches from again when
// something needs it, so deleting it costs time and bandwidth, never work. The paths come from the
// tool's own env variables, local settings, and defaults: no package manager is spawned.
import { readFileSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import type { Source, SourceContext } from "../source.ts";
import {
  envPaths,
  onPath,
  placeSource,
  removeCache,
  removeTree,
  userCache,
  type Place,
} from "./places.ts";

function npm(ctx: SourceContext): Place[] {
  return [...envPaths(ctx, "npm_config_cache", "NPM_CONFIG_CACHE"), join(ctx.home, ".npm")].map(
    (root) => ({
      path: join(root, "_cacache"),
      what: "npm cache",
      verdict: "safe",
      command: ["npm", "cache", "clean", "--force", "--cache", root],
      evidence: ["npm downloads a package again when an install needs it."],
    }),
  );
}

function yarn(ctx: SourceContext): Place[] {
  const classic = [
    ...envPaths(ctx, "YARN_CACHE_FOLDER"),
    userCache(ctx, "yarn", "Yarn"),
  ].map<Place>((path) => ({
    path,
    what: "yarn cache",
    ...removeCache(
      ctx,
      path,
      "YARN_CACHE_FOLDER",
      "yarn downloads a package again when an install needs it.",
    ),
  }));
  // `yarn cache clean` in Yarn 2+ clears a project's cache, not this shared one.
  const berry = [
    ...envPaths(ctx, "YARN_GLOBAL_FOLDER").map((dir) => join(dir, "cache")),
    join(ctx.home, ".yarn", "berry", "cache"),
  ].map<Place>((path) => ({
    path,
    what: "yarn berry cache",
    verdict: "safe",
    command: removeTree(path),
    evidence: ["Yarn downloads a package again when an install needs it."],
  }));
  return [...classic, ...berry];
}

function corepack(ctx: SourceContext): Place[] {
  const [home] = envPaths(ctx, "COREPACK_HOME");
  const [cache] = envPaths(ctx, "XDG_CACHE_HOME", "LOCALAPPDATA");
  const path = join(home ?? join(cache ?? join(ctx.home, ".cache"), "node", "corepack"), "v1");
  const offline = ctx.env.COREPACK_ENABLE_NETWORK === "0";
  return [
    {
      path,
      what: "Corepack cache",
      verdict: offline ? "ask" : "safe",
      command: removeTree(path),
      evidence: [
        offline
          ? "COREPACK_ENABLE_NETWORK=0 keeps Corepack from downloading a package manager again."
          : "Corepack downloads the package manager a project pins again the next time it runs.",
      ],
    },
  ];
}

function bun(ctx: SourceContext): Place[] {
  const [install] = envPaths(ctx, "BUN_INSTALL");
  const [xdg] = envPaths(ctx, "XDG_CACHE_HOME");
  return [
    ...envPaths(ctx, "BUN_INSTALL_CACHE_DIR"),
    ...(install === undefined ? [] : [join(install, "install", "cache")]),
    ...(xdg === undefined ? [] : [join(xdg, ".bun", "install", "cache")]),
    join(ctx.home, ".bun", "install", "cache"),
  ].map((path) => ({
    path,
    what: "bun install cache",
    ...removeCache(
      ctx,
      path,
      "BUN_INSTALL_CACHE_DIR",
      "bun hard-links these files into node_modules; the bytes a project still links stay on disk.",
    ),
  }));
}

function pip(ctx: SourceContext): Place[] {
  const overrides = envPaths(ctx, "PIP_CACHE_DIR");
  const fallback = userCache(ctx, "pip", "pip");
  return [...new Set([...overrides, fallback])].flatMap((root) =>
    (overrides.includes(root) ? ["http", "http-v2", "wheels"] : [""]).map((child) => {
      const path = join(root, child);
      return {
        path,
        what: "pip cache",
        command: removeTree(path),
        verdict: child ? "ask" : "safe",
        evidence: ["pip downloads or builds a wheel again when an install needs it."],
      };
    }),
  );
}

function uv(ctx: SourceContext): Place[] {
  // uv keeps `~/.cache/uv` on macOS too unless XDG or UV_CACHE_DIR says otherwise.
  return [
    ...envPaths(ctx, "UV_CACHE_DIR"),
    userCache(ctx, "uv", "uv"),
    join(ctx.home, ".cache", "uv"),
  ].map((path) => ({
    path,
    what: "uv cache",
    verdict: "safe",
    // `uv cache prune` drops only the entries nothing uses, so it would free less than this entry reports.
    command: ["uv", "cache", "clean", "--cache-dir", path],
    evidence: ["uv downloads or builds a package again when an install needs it."],
  }));
}

function cargo(ctx: SourceContext): Place[] {
  const [cargoHome] = envPaths(ctx, "CARGO_HOME");
  const home = cargoHome ?? join(ctx.home, ".cargo");
  if (onPath(ctx, "cargo-cache")) {
    return [
      {
        path: join(home, "registry", "src"),
        what: "cargo extracted crate sources",
        verdict: "safe",
        command: removeTree(join(home, "registry", "src")),
        evidence: ["cargo extracts them again from the downloaded crates."],
      },
      {
        path: join(home, "git", "checkouts"),
        what: "cargo git checkouts",
        verdict: "safe",
        command: removeTree(join(home, "git", "checkouts")),
        evidence: ["cargo checks them out again from its git database."],
      },
    ];
  }
  return [
    {
      path: join(home, "registry"),
      what: "cargo registry",
      verdict: "ask",
      command: removeTree(join(home, "registry")),
      evidence: [
        "cargo downloads crates again, so an offline build fails until it can reach the registry.",
      ],
    },
    {
      path: join(home, "git"),
      what: "cargo git dependencies",
      verdict: "ask",
      command: removeTree(join(home, "git")),
      evidence: [
        "cargo clones them again, which fails for a repository that has moved or gone private.",
      ],
    },
  ];
}

function gradle(ctx: SourceContext): Place[] {
  const [userHome] = envPaths(ctx, "GRADLE_USER_HOME");
  const path = join(userHome ?? join(ctx.home, ".gradle"), "caches");
  return [
    {
      path,
      what: "gradle caches",
      verdict: "safe",
      command: removeTree(path),
      evidence: ["Gradle downloads dependencies and rebuilds its caches on the next build."],
    },
  ];
}

function maven(ctx: SourceContext): Place[] {
  const path = join(ctx.home, ".m2", "repository");
  return [
    {
      path,
      what: "maven local repository",
      verdict: "ask",
      command: removeTree(path),
      evidence: [
        "It also holds what `mvn install` put there from your own projects, which no remote has.",
      ],
    },
  ];
}

function homebrew(ctx: SourceContext): Place[] {
  return [...envPaths(ctx, "HOMEBREW_CACHE"), userCache(ctx, "Homebrew", "Homebrew")].map(
    (root) => ({
      path: join(root, "downloads"),
      what: "Homebrew downloads",
      verdict: "safe",
      command: removeTree(join(root, "downloads")),
      evidence: ["brew downloads a bottle again when it installs or upgrades one."],
    }),
  );
}

function goSettings(ctx: SourceContext): Map<string, string> {
  if (ctx.env.GOENV === "off") return new Map();
  const [xdg] = envPaths(ctx, "XDG_CONFIG_HOME");
  const config =
    ctx.platform === "darwin"
      ? join(ctx.home, "Library", "Application Support")
      : (xdg ?? join(ctx.home, ".config"));
  try {
    const text = readFileSync(ctx.env.GOENV || join(config, "go", "env"), "utf8");
    const settings = new Map<string, string>();
    for (const match of text.matchAll(/^(GOPATH|GOMODCACHE|GOCACHE)=([^\r\n]*)/gm))
      settings.set(match[1]!, match[2]!);
    return settings;
  } catch {
    return new Map();
  }
}

function go(ctx: SourceContext): Place[] {
  const settings = goSettings(ctx);
  const value = (name: string) => ctx.env[name] || settings.get(name);
  const gopath = value("GOPATH")?.split(delimiter)[0] || join(ctx.home, "go");
  const modcache = value("GOMODCACHE") || join(gopath, "pkg", "mod");
  const gocache = value("GOCACHE") || userCache(ctx, "go-build", "go-build");
  const places: Place[] = [
    {
      path: modcache,
      what: "go module cache",
      verdict: "safe",
      // The module cache is read-only, so `rm` fails on it and only `go clean` can empty it.
      command: ["env", `GOMODCACHE=${resolve(modcache)}`, "go", "clean", "-modcache"],
      evidence: ["go downloads a module again when a build needs it."],
    },
    {
      path: gocache,
      what: "go build cache",
      verdict: "safe",
      command: ["env", `GOCACHE=${resolve(gocache)}`, "go", "clean", "-cache"],
      evidence: ["go compiles a package again when a build needs it."],
    },
  ];
  return places.flatMap((place) =>
    isAbsolute(place.path) ? [{ ...place, path: resolve(place.path) }] : [],
  );
}

export function packageManagerSources(): Source[] {
  return [
    placeSource({
      id: "npm",
      description: "npm's cache of downloaded packages.",
      places: npm,
    }),
    placeSource({
      id: "yarn",
      description: "Yarn's cache of downloaded packages, classic and berry.",
      places: yarn,
    }),
    placeSource({
      id: "corepack",
      description: "The package managers Corepack downloaded.",
      places: corepack,
    }),
    placeSource({ id: "bun", description: "bun's install cache.", places: bun }),
    placeSource({ id: "pip", description: "pip's cache of downloads and wheels.", places: pip }),
    placeSource({ id: "uv", description: "uv's cache of downloads and builds.", places: uv }),
    placeSource({
      id: "cargo",
      description: "cargo's downloaded crates and git dependencies.",
      places: cargo,
    }),
    placeSource({ id: "go", description: "Go's module cache and build cache.", places: go }),
    placeSource({ id: "gradle", description: "Gradle's dependency caches.", places: gradle }),
    placeSource({ id: "maven", description: "Maven's local repository.", places: maven }),
    placeSource({
      id: "homebrew",
      description: "Homebrew's downloaded bottles and casks.",
      places: homebrew,
    }),
  ];
}
