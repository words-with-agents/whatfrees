// Developer-tool caches and installs: browsers for tests, IDE caches, Xcode and Android SDK
// pieces. The first group downloads again on demand (`safe`); what a person installed on purpose
// and may still use, such as an emulator image, is `ask`.
import { execFile } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isAllowed, type Argv } from "../command.ts";
import { defineSource, type Found, type Source, type SourceContext } from "../source.ts";
import {
  cacheTree,
  childDirs,
  envPaths,
  isRow,
  onPath,
  placeSource,
  removeCache,
  removeTree,
  row,
  userCache,
  type Place,
} from "./places.ts";

const SIMCTL_TIMEOUT_MS = 2000;

function playwright(ctx: SourceContext): Place[] {
  // PLAYWRIGHT_BROWSERS_PATH=0 puts the browsers in node_modules, which isn't a cache to clean.
  return [
    ...envPaths(ctx, "PLAYWRIGHT_BROWSERS_PATH"),
    userCache(ctx, "ms-playwright", "ms-playwright"),
  ].map((path) => ({
    path,
    what: "Playwright browsers",
    ...removeCache(
      ctx,
      path,
      "PLAYWRIGHT_BROWSERS_PATH",
      "`npx playwright install` downloads them again.",
    ),
  }));
}

function puppeteer(ctx: SourceContext): Place[] {
  return [...envPaths(ctx, "PUPPETEER_CACHE_DIR"), join(ctx.home, ".cache", "puppeteer")].map(
    (path) => ({
      path,
      what: "Puppeteer browsers",
      ...removeCache(
        ctx,
        path,
        "PUPPETEER_CACHE_DIR",
        "Puppeteer downloads the browser again the next time it needs one.",
      ),
    }),
  );
}

function githubCli(ctx: SourceContext): Place[] {
  // gh reads XDG_CACHE_HOME on macOS too, so ~/Library/Caches is never its default.
  const [xdg] = envPaths(ctx, "XDG_CACHE_HOME");
  const path = join(xdg ?? join(ctx.home, ".cache"), "gh");
  return [
    cacheTree(
      path,
      "GitHub CLI cache",
      "safe",
      "gh downloads run logs and cached API answers again when a command needs them.",
    ),
  ];
}

function wrangler(ctx: SourceContext): Place[] {
  // Wrangler's xdg-app-paths reads XDG_CONFIG_HOME and XDG_CACHE_HOME on macOS too, and falls
  // back to ~/Library/Preferences and ~/Library/Caches there.
  const [xdgConfig] = envPaths(ctx, "XDG_CONFIG_HOME");
  const configBase =
    xdgConfig ??
    (ctx.platform === "darwin"
      ? join(ctx.home, "Library", "Preferences")
      : join(ctx.home, ".config"));
  const [xdgCache] = envPaths(ctx, "XDG_CACHE_HOME");
  const cacheBase =
    xdgCache ??
    (ctx.platform === "darwin" ? join(ctx.home, "Library", "Caches") : join(ctx.home, ".cache"));
  const configRoots = [join(ctx.home, ".wrangler"), join(configBase, ".wrangler")];
  const logs = [
    ...envPaths(ctx, "WRANGLER_LOG_PATH"),
    ...configRoots.map((root) => join(root, "logs")),
  ].map<Place>((path) => ({
    path,
    what: "Wrangler logs",
    ...removeCache(
      ctx,
      path,
      "WRANGLER_LOG_PATH",
      "Wrangler writes debug logs for past runs here and creates a new log file on the next run.",
    ),
  }));
  // XDG bases can share a directory even through different symlinks.
  const cache = join(cacheBase, ".wrangler");
  try {
    const target = statSync(cache, { throwIfNoEntry: false });
    if (!target) return logs;
    for (const root of configRoots) {
      const config = statSync(root, { throwIfNoEntry: false });
      if (config?.dev === target.dev && config.ino === target.ino) return logs;
    }
  } catch {
    // Without directory identities we cannot rule out removing configuration.
    return logs;
  }
  return [
    ...logs,
    cacheTree(
      cache,
      "Wrangler cache",
      "safe",
      "Wrangler downloads cached assets again when a command needs them.",
    ),
  ];
}

function derivedData(ctx: SourceContext): Place[] {
  return [
    cacheTree(
      join(ctx.home, "Library", "Developer", "Xcode", "DerivedData"),
      "Xcode DerivedData",
      "safe",
      "Xcode rebuilds it, so the next build of each project is a full one.",
    ),
  ];
}

function jetbrains(ctx: SourceContext): Place[] {
  const root = userCache(ctx, "JetBrains", "JetBrains");
  return childDirs(root).map((name) => {
    const path = join(root, name);
    return {
      path,
      key: path,
      what: `JetBrains cache ${name}`,
      verdict: "ask",
      command: removeTree(path),
      evidence: [
        "The IDE rebuilds its indexes, but removing this directory can erase Local History and unrecovered edits.",
      ],
    };
  });
}

interface SimDevice {
  udid: string;
  name?: string;
  dataPath?: string;
  isAvailable?: boolean;
}

const isSimDevice = (value: unknown): value is SimDevice =>
  isRow(value) &&
  typeof value.udid === "string" &&
  ["string", "undefined"].includes(typeof value.name) &&
  ["string", "undefined"].includes(typeof value.dataPath) &&
  ["boolean", "undefined"].includes(typeof value.isAvailable);

function simctlUnavailable(ctx: SourceContext): Promise<SimDevice[]> {
  return new Promise((resolve) => {
    execFile(
      "xcrun",
      ["simctl", "list", "devices", "unavailable", "-j"],
      {
        env: ctx.env,
        timeout: SIMCTL_TIMEOUT_MS,
        signal: ctx.signal,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout) => {
        // No Xcode command-line tools, or simctl didn't answer in time: no simulators to report.
        if (error) return resolve([]);
        try {
          const devices = Object.values(row(row(JSON.parse(stdout)).devices));
          resolve(devices.flatMap((list) => (Array.isArray(list) ? list.filter(isSimDevice) : [])));
        } catch {
          resolve([]);
        }
      },
    );
  });
}

function simulators(): Source {
  return defineSource({
    id: "xcode-simulators",
    description: "iOS simulators whose runtime is gone.",
    platforms: ["darwin"],
    detect: (ctx) =>
      existsSync(join(ctx.home, "Library", "Developer", "CoreSimulator", "Devices")) &&
      onPath(ctx, "xcrun"),
    async entries(ctx): Promise<Found[]> {
      const out: Found[] = [];
      for (const device of await simctlUnavailable(ctx)) {
        if (
          typeof device.dataPath !== "string" ||
          !isAbsolute(device.dataPath) ||
          device.isAvailable === true
        )
          continue;
        const command: Argv = ["xcrun", "simctl", "delete", device.udid];
        if (typeof device.udid !== "string" || !isAllowed(command)) continue;
        const data = resolve(device.dataPath);
        const path = basename(data) === "data" ? dirname(data) : data;
        if (basename(path).toLowerCase() !== device.udid.toLowerCase()) continue;
        let mtime: Date;
        try {
          const stat = lstatSync(path);
          if (!stat.isDirectory()) continue;
          mtime = stat.mtime;
        } catch {
          // A device simctl lists but whose data was never created has nothing on disk.
          continue;
        }
        out.push({
          key: device.udid,
          what: `unavailable simulator ${device.name ?? device.udid}`,
          path,
          verdict: "ask",
          evidence: [
            "Its runtime is unavailable; deleting this simulator permanently removes its local apps and data.",
          ],
          command,
          cache: false,
          lastUsed: mtime,
        });
      }
      return out;
    },
  });
}

/** `system-images/android-34/google_apis/x86_64` becomes `system-images;android-34;google_apis;x86_64`. */
const sdkPackages: readonly { dir: string; depth: number }[] = [
  { dir: "system-images", depth: 3 },
  { dir: "platforms", depth: 1 },
  { dir: "build-tools", depth: 1 },
  { dir: "ndk", depth: 1 },
  { dir: "cmake", depth: 1 },
  { dir: "sources", depth: 1 },
];

function androidSdk(ctx: SourceContext): Place[] {
  const roots = [
    ...envPaths(ctx, "ANDROID_HOME", "ANDROID_SDK_ROOT"),
    ctx.platform === "darwin"
      ? join(ctx.home, "Library", "Android", "sdk")
      : join(ctx.home, "Android", "Sdk"),
  ];
  const places: Place[] = [];
  for (const root of new Set(roots)) {
    for (const { dir, depth } of sdkPackages) {
      let paths = [join(root, dir)];
      for (let level = 0; level < depth; level++)
        paths = paths.flatMap((path) => childDirs(path).map((name) => join(path, name)));
      for (const path of paths) {
        const id = [dir, ...path.slice(join(root, dir).length + 1).split("/")].join(";");
        places.push({
          path,
          key: path,
          what: `Android SDK ${id}`,
          verdict: "ask",
          command: ["sdkmanager", "--uninstall", id, `--sdk_root=${root}`],
          evidence: ["Android Studio or a Gradle build may need it; sdkmanager installs it again."],
        });
      }
    }
  }
  return places;
}

function avdPath(root: string, name: string): string | undefined {
  try {
    const config = readFileSync(join(root, `${name}.ini`), "utf8");
    const paths = [...config.matchAll(/^\s*path\s*=([^\r\n]*)/gm)];
    const registered = paths[0]?.[1]?.trim().replace(/\/+$/, "");
    if (paths.length !== 1 || !registered || !isAbsolute(registered)) return undefined;
    if (!lstatSync(registered).isDirectory()) return undefined;
    const physical = realpathSync.native(registered);
    if (physical === "/") return undefined;
    const lexical = resolve(registered);
    if (lexical === registered) return lexical;
    return physical;
  } catch {
    // No readable AVD registration.
  }
  return undefined;
}

function avdRegistrations(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ini"))
      .map((entry) => basename(entry.name, ".ini"));
  } catch {
    // Missing or unreadable AVD home.
    return [];
  }
}

function androidAvds(ctx: SourceContext): Place[] {
  const [avdHome] = envPaths(ctx, "ANDROID_AVD_HOME");
  const [userHome] = envPaths(ctx, "ANDROID_USER_HOME");
  const roots = [
    ...(avdHome === undefined ? [] : [avdHome]),
    ...(userHome === undefined ? [] : [join(userHome, "avd")]),
    join(ctx.home, ".android", "avd"),
  ];
  return [...new Set(roots)].flatMap((root) => {
    const devices = new Map<string, Place>();
    const add = (name: string, path: string, command?: Argv) =>
      devices.set(path, {
        path,
        key: path,
        what: `Android virtual device ${name}`,
        verdict: "ask",
        command: command ?? removeTree(path),
        evidence: [
          "It holds the emulator's disk image, apps and data, which exist nowhere else.",
          ...(command === undefined
            ? ["No AVD registration points here, so avdmanager can't delete it."]
            : []),
        ],
      });
    for (const dir of childDirs(root, (name) => name.endsWith(".avd")))
      add(basename(dir, ".avd"), join(root, dir));
    for (const name of avdRegistrations(root)) {
      const path = avdPath(root, name);
      if (path !== undefined)
        add(name, path, [
          "env",
          `ANDROID_AVD_HOME=${root}`,
          "avdmanager",
          "delete",
          "avd",
          "-n",
          name,
        ]);
    }
    return [...devices.values()];
  });
}

export function devToolSources(): Source[] {
  return [
    placeSource({
      id: "playwright",
      description: "Browsers Playwright downloaded.",
      places: playwright,
    }),
    placeSource({
      id: "puppeteer",
      description: "Browsers Puppeteer downloaded.",
      places: puppeteer,
    }),
    placeSource({
      id: "github-cli",
      description: "Run logs and API answers the GitHub CLI cached.",
      places: githubCli,
    }),
    placeSource({
      id: "wrangler",
      description: "Debug logs and cached downloads Wrangler keeps.",
      places: wrangler,
    }),
    placeSource({
      id: "xcode-derived-data",
      description: "Xcode's build products and indexes.",
      platforms: ["darwin"],
      places: derivedData,
    }),
    simulators(),
    placeSource({
      id: "android-sdk",
      description: "Android SDK packages: platforms, build tools, NDKs and emulator images.",
      places: androidSdk,
    }),
    placeSource({
      id: "android-avd",
      description: "Android virtual devices.",
      places: androidAvds,
    }),
    placeSource({
      id: "jetbrains",
      description: "JetBrains IDE caches, one per IDE version.",
      places: jetbrains,
    }),
  ];
}
