import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vite-plus/test";
import { openCache } from "../src/cache.ts";
import { scan } from "../src/scan.ts";
import type { Entry } from "../src/schema.ts";
import { runSources, sources, type Platform } from "../src/sources.ts";
import { WHOLE_TREE } from "./fixture.ts";

const base = mkdtempSync(join(tmpdir(), "whatfrees-caches-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

let counter = 0;
const deviceId = "AAAAAAAA-1234-4321-1234-123456789ABC";
/** A fresh home with a `bin` directory for fake tools. */
function machine(): { home: string; bin: string } {
  const root = join(base, `m${counter++}`);
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  return { home, bin };
}

function put(path: string, size = 8192): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "x".repeat(size));
}

function tool(bin: string, name: string, body = "exit 0"): void {
  const file = join(bin, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
}

async function run(
  id: string,
  platform: Platform,
  m: { home: string; bin: string },
  env: Record<string, string> = {},
) {
  const source = sources.filter((s) => s.id === id);
  expect(source, `no source ${id}`).toHaveLength(1);
  return runSources(source, {
    budgetMs: Infinity,
    platform,
    home: m.home,
    env: { PATH: m.bin, ...env },
    workers: 0,
  });
}

const summary = (entries: Entry[]) =>
  entries.map((e) => [e.path, e.verdict, e.command]).sort((a, b) => a[0]!.localeCompare(b[0]!));

describe("one source per cache, on a fixture home", () => {
  const cases: {
    id: string;
    platform: Platform;
    files: string[];
    env?: (m: { home: string; bin: string }) => Record<string, string>;
    expected: (home: string, m: { home: string; bin: string }) => [string, string, string][];
  }[] = [
    {
      id: "npm",
      platform: "linux",
      files: [".npm/_cacache/index-v5/a"],
      expected: (h) => [
        [`${h}/.npm/_cacache`, "safe", `npm cache clean --force --cache ${h}/.npm`],
      ],
    },
    {
      id: "npm",
      platform: "darwin",
      files: [],
      env: (m) => ({ npm_config_cache: `${m.home}/elsewhere/npm` }),
      expected: () => [],
    },
    {
      id: "corepack",
      platform: "linux",
      files: [
        ".cache/node/corepack/v1/pnpm/10.15.1/bin/pnpm.cjs",
        ".cache/node/corepack/lastKnownGood.json",
      ],
      expected: (h) => [
        [`${h}/.cache/node/corepack/v1`, "safe", `rm -rf -- ${h}/.cache/node/corepack/v1`],
      ],
    },
    {
      id: "corepack",
      platform: "darwin",
      files: ["corepack/v1/yarn/4.9.1/yarn.js"],
      env: (m) => ({ COREPACK_HOME: `${m.home}/corepack`, XDG_CACHE_HOME: `${m.home}/unused` }),
      expected: (h) => [[`${h}/corepack/v1`, "safe", `rm -rf -- ${h}/corepack/v1`]],
    },
    {
      id: "corepack",
      platform: "linux",
      files: [".cache/node/corepack/v1/pnpm/10.15.1/bin/pnpm.cjs"],
      env: () => ({ COREPACK_ENABLE_NETWORK: "0" }),
      expected: (h) => [
        [`${h}/.cache/node/corepack/v1`, "ask", `rm -rf -- ${h}/.cache/node/corepack/v1`],
      ],
    },
    {
      id: "yarn",
      platform: "linux",
      files: [".cache/yarn/v6/a", ".yarn/berry/cache/b.zip"],
      expected: (h) => [
        [`${h}/.cache/yarn`, "safe", `rm -rf -- ${h}/.cache/yarn`],
        [`${h}/.yarn/berry/cache`, "safe", `rm -rf -- ${h}/.yarn/berry/cache`],
      ],
    },
    {
      id: "yarn",
      platform: "darwin",
      files: ["Library/Caches/Yarn/v6/a", ".cache/yarn/v6/b"],
      expected: (h) => [[`${h}/Library/Caches/Yarn`, "safe", `rm -rf -- ${h}/Library/Caches/Yarn`]],
    },
    {
      id: "yarn",
      platform: "linux",
      files: ["custom/yarn/v6/a"],
      env: (m) => ({ YARN_CACHE_FOLDER: `${m.home}/custom/yarn` }),
      expected: (h) => [[`${h}/custom/yarn`, "ask", `rm -rf -- ${h}/custom/yarn`]],
    },
    {
      id: "bun",
      platform: "linux",
      files: [".bun/install/cache/a"],
      expected: (h) => [[`${h}/.bun/install/cache`, "safe", `rm -rf -- ${h}/.bun/install/cache`]],
    },
    {
      id: "bun",
      platform: "darwin",
      files: ["bunc/a"],
      env: (m) => ({ BUN_INSTALL_CACHE_DIR: `${m.home}/bunc` }),
      expected: (h) => [[`${h}/bunc`, "ask", `rm -rf -- ${h}/bunc`]],
    },
    {
      id: "deno",
      platform: "linux",
      files: [".cache/deno/deps/https/a"],
      expected: (h) => [[`${h}/.cache/deno/deps`, "safe", `rm -rf -- ${h}/.cache/deno/deps`]],
    },
    {
      id: "deno",
      platform: "darwin",
      files: ["Library/Caches/deno/gen/https/a"],
      expected: (h) => [
        [`${h}/Library/Caches/deno/gen`, "safe", `rm -rf -- ${h}/Library/Caches/deno/gen`],
      ],
    },
    {
      id: "deno",
      platform: "linux",
      files: ["custom/deno/npm/a"],
      env: (m) => ({ DENO_DIR: `${m.home}/custom/deno` }),
      expected: (h) => [[`${h}/custom/deno/npm`, "ask", `rm -rf -- ${h}/custom/deno/npm`]],
    },
    {
      id: "pip",
      platform: "linux",
      files: [".cache/pip/http/a"],
      expected: (h) => [[`${h}/.cache/pip`, "safe", `rm -rf -- ${h}/.cache/pip`]],
    },
    {
      id: "pip",
      platform: "darwin",
      files: ["Library/Caches/pip/http/a", "xdg/pip/b"],
      env: (m) => ({ XDG_CACHE_HOME: `${m.home}/xdg` }),
      expected: (h) => [[`${h}/Library/Caches/pip`, "safe", `rm -rf -- ${h}/Library/Caches/pip`]],
    },
    {
      id: "pip",
      platform: "linux",
      files: ["shared/http/a", "shared/wheelhouse/mine.whl"],
      env: (m) => ({ PIP_CACHE_DIR: `${m.home}/shared` }),
      expected: (h) => [[`${h}/shared/http`, "ask", `rm -rf -- ${h}/shared/http`]],
    },
    {
      id: "pip",
      platform: "linux",
      files: ["xdg/pip/b"],
      env: (m) => ({ XDG_CACHE_HOME: `${m.home}/xdg` }),
      expected: (h) => [[`${h}/xdg/pip`, "safe", `rm -rf -- ${h}/xdg/pip`]],
    },
    {
      id: "uv",
      platform: "linux",
      files: [".cache/uv/archive-v0/a"],
      expected: (h) => [[`${h}/.cache/uv`, "safe", `uv cache clean --cache-dir ${h}/.cache/uv`]],
    },
    {
      id: "uv",
      platform: "darwin",
      files: ["Library/Caches/uv/a", "uvc/b"],
      env: (m) => ({ UV_CACHE_DIR: `${m.home}/uvc` }),
      expected: (h) => [
        [`${h}/Library/Caches/uv`, "safe", `uv cache clean --cache-dir ${h}/Library/Caches/uv`],
        [`${h}/uvc`, "safe", `uv cache clean --cache-dir ${h}/uvc`],
      ],
    },
    {
      id: "cargo",
      platform: "linux",
      files: [".cargo/registry/cache/a.crate", ".cargo/git/db/b", ".cargo/bin/cargo"],
      expected: (h) => [
        [`${h}/.cargo/git`, "ask", `rm -rf -- ${h}/.cargo/git`],
        [`${h}/.cargo/registry`, "ask", `rm -rf -- ${h}/.cargo/registry`],
      ],
    },
    {
      id: "cargo",
      platform: "darwin",
      files: ["cg/registry/src/idx/a.rs", "cg/git/checkouts/b/c", "cg/registry/cache/a.crate"],
      env: (m) => {
        tool(m.bin, "cargo-cache");
        return { CARGO_HOME: `${m.home}/cg` };
      },
      expected: (h) => [
        [`${h}/cg/git/checkouts`, "safe", `rm -rf -- ${h}/cg/git/checkouts`],
        [`${h}/cg/registry/src`, "safe", `rm -rf -- ${h}/cg/registry/src`],
      ],
    },
    {
      id: "go",
      platform: "linux",
      files: ["go/pkg/mod/a", ".cache/go-build/00/b"],
      expected: (h) => [
        [`${h}/.cache/go-build`, "safe", `env GOCACHE=${h}/.cache/go-build go clean -cache`],
        [`${h}/go/pkg/mod`, "safe", `env GOMODCACHE=${h}/go/pkg/mod go clean -modcache`],
      ],
    },
    {
      id: "go",
      platform: "darwin",
      files: ["Library/Caches/go-build/a", "gp/pkg/mod/b"],
      env: (m) => ({ GOPATH: `${m.home}/gp` }),
      expected: (h) => [
        [
          `${h}/Library/Caches/go-build`,
          "safe",
          `env GOCACHE=${h}/Library/Caches/go-build go clean -cache`,
        ],
        [`${h}/gp/pkg/mod`, "safe", `env GOMODCACHE=${h}/gp/pkg/mod go clean -modcache`],
      ],
    },
    {
      id: "go",
      platform: "linux",
      files: ["mods/a", "build/b"],
      env: (m) => ({ GOMODCACHE: `${m.home}/mods`, GOCACHE: `${m.home}/build` }),
      expected: (h) => [
        [`${h}/build`, "safe", `env GOCACHE=${h}/build go clean -cache`],
        [`${h}/mods`, "safe", `env GOMODCACHE=${h}/mods go clean -modcache`],
      ],
    },
    {
      id: "gradle",
      platform: "linux",
      files: [".gradle/caches/modules-2/a", ".gradle/wrapper/dists/b"],
      expected: (h) => [[`${h}/.gradle/caches`, "safe", `rm -rf -- ${h}/.gradle/caches`]],
    },
    {
      id: "gradle",
      platform: "darwin",
      files: ["gh/caches/a"],
      env: (m) => ({ GRADLE_USER_HOME: `${m.home}/gh` }),
      expected: (h) => [[`${h}/gh/caches`, "safe", `rm -rf -- ${h}/gh/caches`]],
    },
    {
      id: "maven",
      platform: "linux",
      files: [".m2/repository/org/a.jar", ".m2/settings.xml"],
      expected: (h) => [[`${h}/.m2/repository`, "ask", `rm -rf -- ${h}/.m2/repository`]],
    },
    {
      id: "homebrew",
      platform: "darwin",
      files: ["Library/Caches/Homebrew/downloads/a"],
      expected: (h) => [
        [
          `${h}/Library/Caches/Homebrew/downloads`,
          "safe",
          `rm -rf -- ${h}/Library/Caches/Homebrew/downloads`,
        ],
      ],
    },
    {
      id: "homebrew",
      platform: "linux",
      files: [".cache/Homebrew/downloads/a"],
      expected: (h) => [
        [`${h}/.cache/Homebrew/downloads`, "safe", `rm -rf -- ${h}/.cache/Homebrew/downloads`],
      ],
    },
    {
      id: "playwright",
      platform: "linux",
      files: [".cache/ms-playwright/chromium-1/a"],
      expected: (h) => [
        [`${h}/.cache/ms-playwright`, "safe", `rm -rf -- ${h}/.cache/ms-playwright`],
      ],
    },
    {
      id: "playwright",
      platform: "darwin",
      files: ["Library/Caches/ms-playwright/a"],
      expected: (h) => [
        [
          `${h}/Library/Caches/ms-playwright`,
          "safe",
          `rm -rf -- ${h}/Library/Caches/ms-playwright`,
        ],
      ],
    },
    {
      id: "puppeteer",
      platform: "darwin",
      files: [".cache/puppeteer/chrome/a"],
      expected: (h) => [[`${h}/.cache/puppeteer`, "safe", `rm -rf -- ${h}/.cache/puppeteer`]],
    },
    {
      id: "github-cli",
      platform: "linux",
      files: [".cache/gh/run-log-1-2.zip"],
      expected: (h) => [[`${h}/.cache/gh`, "safe", `rm -rf -- ${h}/.cache/gh`]],
    },
    {
      id: "github-cli",
      platform: "darwin",
      files: [".cache/gh/0a/b"],
      expected: (h) => [[`${h}/.cache/gh`, "safe", `rm -rf -- ${h}/.cache/gh`]],
    },
    {
      id: "wrangler",
      platform: "linux",
      files: [".wrangler/config/default.toml", ".wrangler/logs/run.log"],
      env: (m) => ({ XDG_CACHE_HOME: m.home }),
      expected: (h) => [[`${h}/.wrangler/logs`, "safe", `rm -rf -- ${h}/.wrangler/logs`]],
    },
    {
      id: "wrangler",
      platform: "darwin",
      files: ["shared/.wrangler/config/default.toml", "shared/.wrangler/logs/run.log"],
      env: (m) => ({ XDG_CACHE_HOME: `${m.home}/shared`, XDG_CONFIG_HOME: `${m.home}/shared` }),
      expected: (h) => [
        [`${h}/shared/.wrangler/logs`, "safe", `rm -rf -- ${h}/shared/.wrangler/logs`],
      ],
    },
    {
      id: "wrangler",
      platform: "linux",
      files: [
        ".wrangler/logs/wrangler-2026-12-26.log",
        ".config/.wrangler/logs/wrangler-2026-10-13.log",
        ".cache/.wrangler/chrome/linux/chrome",
      ],
      expected: (h) => [
        [`${h}/.wrangler/logs`, "safe", `rm -rf -- ${h}/.wrangler/logs`],
        [`${h}/.config/.wrangler/logs`, "safe", `rm -rf -- ${h}/.config/.wrangler/logs`],
        [`${h}/.cache/.wrangler`, "safe", `rm -rf -- ${h}/.cache/.wrangler`],
      ],
    },
    {
      id: "wrangler",
      platform: "darwin",
      files: [
        "Library/Preferences/.wrangler/logs/wrangler-2026-12-26.log",
        "Library/Caches/.wrangler/chrome/mac/chrome",
      ],
      expected: (h) => [
        [
          `${h}/Library/Preferences/.wrangler/logs`,
          "safe",
          `rm -rf -- ${h}/Library/Preferences/.wrangler/logs`,
        ],
        [`${h}/Library/Caches/.wrangler`, "safe", `rm -rf -- ${h}/Library/Caches/.wrangler`],
      ],
    },
    {
      id: "wrangler",
      platform: "linux",
      files: ["custom-logs/wrangler.log", "xdg-cache/.wrangler/chrome/a"],
      env: (m) => ({
        WRANGLER_LOG_PATH: `${m.home}/custom-logs`,
        XDG_CACHE_HOME: `${m.home}/xdg-cache`,
      }),
      expected: (h) => [
        [`${h}/custom-logs`, "ask", `rm -rf -- ${h}/custom-logs`],
        [`${h}/xdg-cache/.wrangler`, "safe", `rm -rf -- ${h}/xdg-cache/.wrangler`],
      ],
    },
    {
      id: "wrangler",
      platform: "linux",
      files: ["wrangler-debug.log"],
      env: (m) => ({ WRANGLER_LOG_PATH: `${m.home}/wrangler-debug.log` }),
      expected: () => [],
    },
    {
      id: "xcode-derived-data",
      platform: "darwin",
      files: ["Library/Developer/Xcode/DerivedData/App-abc/a"],
      expected: (h) => [
        [
          `${h}/Library/Developer/Xcode/DerivedData`,
          "safe",
          `rm -rf -- ${h}/Library/Developer/Xcode/DerivedData`,
        ],
      ],
    },
    {
      id: "xcode-derived-data",
      platform: "linux",
      files: ["Library/Developer/Xcode/DerivedData/App-abc/a"],
      expected: () => [],
    },
    {
      id: "xcode-simulators",
      platform: "darwin",
      files: [`Library/Developer/CoreSimulator/Devices/${deviceId}/data/a`],
      env: (m) => {
        const list = JSON.stringify({
          devices: {
            "com.apple.CoreSimulator.SimRuntime.iOS-16-0": [
              {
                udid: deviceId,
                name: "iPhone 14",
                dataPath: `${m.home}/Library/Developer/CoreSimulator/Devices/${deviceId}/data`,
                isAvailable: false,
              },
              {
                udid: `B${deviceId.slice(1)}`,
                dataPath: `${m.home}/nowhere/B${deviceId.slice(1)}/data`,
                isAvailable: false,
              },
            ],
          },
        });
        // PATH holds only `bin`, so the script uses builtins.
        tool(m.bin, "xcrun", `echo '${list}'`);
        return {};
      },
      expected: (h) => [
        [
          `${h}/Library/Developer/CoreSimulator/Devices/${deviceId}`,
          "ask",
          `xcrun simctl delete ${deviceId}`,
        ],
      ],
    },
    {
      id: "jetbrains",
      platform: "linux",
      files: [".cache/JetBrains/IntelliJIdea2025.2/index/a", ".cache/JetBrains/WebStorm2025.1/b"],
      expected: (h) => [
        [
          `${h}/.cache/JetBrains/IntelliJIdea2025.2`,
          "ask",
          `rm -rf -- ${h}/.cache/JetBrains/IntelliJIdea2025.2`,
        ],
        [
          `${h}/.cache/JetBrains/WebStorm2025.1`,
          "ask",
          `rm -rf -- ${h}/.cache/JetBrains/WebStorm2025.1`,
        ],
      ],
    },
    {
      id: "jetbrains",
      platform: "darwin",
      files: ["Library/Caches/JetBrains/PyCharm2025.2/a"],
      expected: (h) => [
        [
          `${h}/Library/Caches/JetBrains/PyCharm2025.2`,
          "ask",
          `rm -rf -- ${h}/Library/Caches/JetBrains/PyCharm2025.2`,
        ],
      ],
    },
    {
      id: "android-sdk",
      platform: "linux",
      files: [
        "Android/Sdk/system-images/android-34/google_apis/x86_64/a.img",
        "Android/Sdk/platforms/android-34/android.jar",
        "Android/Sdk/build-tools/34.0.0/aapt",
        "Android/Sdk/platform-tools/adb",
      ],
      expected: (h) => [
        [
          `${h}/Android/Sdk/build-tools/34.0.0`,
          "ask",
          `sdkmanager --uninstall 'build-tools;34.0.0' --sdk_root=${h}/Android/Sdk`,
        ],
        [
          `${h}/Android/Sdk/platforms/android-34`,
          "ask",
          `sdkmanager --uninstall 'platforms;android-34' --sdk_root=${h}/Android/Sdk`,
        ],
        [
          `${h}/Android/Sdk/system-images/android-34/google_apis/x86_64`,
          "ask",
          `sdkmanager --uninstall 'system-images;android-34;google_apis;x86_64' --sdk_root=${h}/Android/Sdk`,
        ],
      ],
    },
    {
      id: "android-sdk",
      platform: "darwin",
      files: ["Library/Android/sdk/ndk/26.1.10909125/a"],
      expected: (h) => [
        [
          `${h}/Library/Android/sdk/ndk/26.1.10909125`,
          "ask",
          `sdkmanager --uninstall 'ndk;26.1.10909125' --sdk_root=${h}/Library/Android/sdk`,
        ],
      ],
    },
    {
      id: "android-avd",
      platform: "linux",
      files: [
        ".android/avd/Pixel_7.avd/userdata.img",
        "custom/phone/userdata.img",
        "custom/linked/data/userdata.img",
        "data/unrelated.img",
        "avds/Ambiguous.avd/userdata.img",
      ],
      env: (m) => {
        mkdirSync(join(m.home, "avds"));
        writeFileSync(join(m.home, "avds/Pixel_7.ini"), `path=${m.home}/custom/phone\n`);
        mkdirSync(join(m.home, "custom/linked/child"), { recursive: true });
        symlinkSync(join(m.home, "custom/linked/child"), join(m.home, "jump"));
        writeFileSync(join(m.home, "avds/Linked.ini"), `path=${m.home}/jump/../data//\n`);
        symlinkSync(join(m.home, "data"), join(m.home, "avds/Alias.avd"));
        writeFileSync(join(m.home, "avds/Alias.ini"), `path=${m.home}/avds/Alias.avd/\n`);
        writeFileSync(
          join(m.home, "avds/Ambiguous.ini"),
          `path=${m.home}/avds/Ambiguous.avd\npath=${m.home}/custom/phone\n`,
        );
        return { ANDROID_AVD_HOME: `${m.home}/avds` };
      },
      expected: (h) => [
        [`${h}/.android/avd/Pixel_7.avd`, "ask", `rm -rf -- ${h}/.android/avd/Pixel_7.avd`],
        [`${h}/avds/Ambiguous.avd`, "ask", `rm -rf -- ${h}/avds/Ambiguous.avd`],
        [
          `${h}/custom/phone`,
          "ask",
          `env ANDROID_AVD_HOME=${h}/avds avdmanager delete avd -n Pixel_7`,
        ],
        [
          realpathSync.native(`${h}/custom/linked/data`),
          "ask",
          `env ANDROID_AVD_HOME=${h}/avds avdmanager delete avd -n Linked`,
        ],
      ],
    },
    {
      id: "lm-studio",
      platform: "darwin",
      files: [
        ".lmstudio/models/lmstudio-community/Qwen3-8B/q4.gguf",
        ".cache/lm-studio/models/me/old/a.gguf",
      ],
      expected: (h) => [
        [
          `${h}/.cache/lm-studio/models/me/old`,
          "ask",
          `rm -rf -- ${h}/.cache/lm-studio/models/me/old`,
        ],
        [
          `${h}/.lmstudio/models/lmstudio-community/Qwen3-8B`,
          "ask",
          `rm -rf -- ${h}/.lmstudio/models/lmstudio-community/Qwen3-8B`,
        ],
      ],
    },
    {
      id: "huggingface",
      platform: "linux",
      files: [
        ".cache/huggingface/hub/models--Systran--faster-whisper-small/blobs/a",
        ".cache/huggingface/hub/datasets--glue/blobs/b",
        ".cache/huggingface/hub/CACHEDIR.TAG",
      ],
      expected: (h) => [
        [
          `${h}/.cache/huggingface/hub/datasets--glue`,
          "ask",
          `rm -rf -- ${h}/.cache/huggingface/hub/datasets--glue`,
        ],
        [
          `${h}/.cache/huggingface/hub/models--Systran--faster-whisper-small`,
          "ask",
          `rm -rf -- ${h}/.cache/huggingface/hub/models--Systran--faster-whisper-small`,
        ],
      ],
    },
    {
      id: "huggingface",
      platform: "darwin",
      files: ["hf/hub/models--gpt2/blobs/a"],
      env: (m) => {
        tool(m.bin, "hf");
        return { HF_HOME: `${m.home}/hf` };
      },
      expected: (h) => [
        [`${h}/hf/hub/models--gpt2`, "ask", `hf cache rm -y model/gpt2 --cache-dir ${h}/hf/hub`],
      ],
    },
  ];

  for (const c of cases) {
    const title = `${c.id} on ${c.platform}: ${c.files[0] ?? "nothing"}${c.env ? " (env)" : ""}`;
    it(title, async () => {
      const m = machine();
      const env = c.env?.(m) ?? {};
      for (const file of c.files) put(join(m.home, file));
      const report = await run(c.id, c.platform, m, env);
      expect(report.skipped).toEqual([]);
      expect(summary(report.entries)).toEqual(
        c.expected(m.home, m).sort((a, b) => a[0].localeCompare(b[0])),
      );
      for (const entry of report.entries) {
        expect(entry.bytes.frees).toBeGreaterThan(0);
        expect(entry.lastUsed).not.toBeNull();
      }
    });
  }
});

it("excludes Deno local storage from cleanup commands and reclaimable bytes", async () => {
  const m = machine();
  const root = join(m.home, ".cache/deno");
  const deps = join(root, "deps");
  put(join(deps, "https/a"));
  const before = await run("deno", "linux", m);
  put(join(root, "location_data/origin/local_storage"), 1024 * 1024);
  const after = await run("deno", "linux", m);
  expect(summary(after.entries)).toEqual([[deps, "safe", `rm -rf -- ${deps}`]]);
  expect(after.entries[0]!.bytes.frees).toBe(before.entries[0]!.bytes.frees);
});

describe("a machine without the tool", () => {
  const mine = [
    "npm",
    "yarn",
    "corepack",
    "bun",
    "deno",
    "pip",
    "uv",
    "cargo",
    "go",
    "gradle",
    "maven",
    "homebrew",
    "playwright",
    "puppeteer",
    "github-cli",
    "wrangler",
    "xcode-derived-data",
    "xcode-simulators",
    "android-sdk",
    "android-avd",
    "jetbrains",
    "ollama",
    "lm-studio",
    "huggingface",
  ];

  for (const platform of ["linux", "darwin"] as const)
    it(`finds nothing and fails nowhere on ${platform}`, async () => {
      const m = machine();
      const report = await runSources(
        sources.filter((s) => mine.includes(s.id)),
        { budgetMs: Infinity, platform, home: m.home, env: { PATH: m.bin }, workers: 0 },
      );
      expect(report.entries).toEqual([]);
      expect(report.skipped).toEqual([]);
    });

  it("registers every source of this group", () => {
    expect(mine.filter((id) => !sources.some((s) => s.id === id))).toEqual([]);
  });

  it("ignores a relative path in an env override", async () => {
    const m = machine();
    put(join(m.home, "rel/_cacache/a"));
    const report = await run("npm", "linux", m, { npm_config_cache: "rel" });
    expect(report.entries).toEqual([]);
  });
});

describe("a cache the environment moves", () => {
  it("cleans the npm cache that NPM_CONFIG_CACHE names, beside the default one", async () => {
    const m = machine();
    put(join(m.home, "shared/npm/_cacache/a"));
    put(join(m.home, ".npm/_cacache/b"));
    const report = await run("npm", "linux", m, { NPM_CONFIG_CACHE: `${m.home}/shared/npm` });
    expect(summary(report.entries)).toEqual([
      [`${m.home}/.npm/_cacache`, "safe", `npm cache clean --force --cache ${m.home}/.npm`],
      [
        `${m.home}/shared/npm/_cacache`,
        "safe",
        `npm cache clean --force --cache ${m.home}/shared/npm`,
      ],
    ]);
  });

  it("finds the berry cache under YARN_GLOBAL_FOLDER", async () => {
    const m = machine();
    put(join(m.home, "yg/cache/a.zip"));
    const report = await run("yarn", "linux", m, { YARN_GLOBAL_FOLDER: `${m.home}/yg` });
    expect(summary(report.entries)).toEqual([
      [`${m.home}/yg/cache`, "safe", `rm -rf -- ${m.home}/yg/cache`],
    ]);
  });

  it("finds bun's cache under BUN_INSTALL and under XDG_CACHE_HOME", async () => {
    const m = machine();
    put(join(m.home, "bun/install/cache/a"));
    put(join(m.home, "xdg/.bun/install/cache/b"));
    const report = await run("bun", "linux", m, {
      BUN_INSTALL: `${m.home}/bun`,
      XDG_CACHE_HOME: `${m.home}/xdg`,
    });
    expect(summary(report.entries)).toEqual([
      [`${m.home}/bun/install/cache`, "safe", `rm -rf -- ${m.home}/bun/install/cache`],
      [`${m.home}/xdg/.bun/install/cache`, "safe", `rm -rf -- ${m.home}/xdg/.bun/install/cache`],
    ]);
  });

  it("finds Homebrew downloads under HOMEBREW_CACHE", async () => {
    const m = machine();
    put(join(m.home, "brew/downloads/a.tar.gz"));
    const report = await run("homebrew", "darwin", m, { HOMEBREW_CACHE: `${m.home}/brew` });
    expect(summary(report.entries)).toEqual([
      [`${m.home}/brew/downloads`, "safe", `rm -rf -- ${m.home}/brew/downloads`],
    ]);
  });

  it("finds cargo's registry and git folders under CARGO_HOME", async () => {
    const m = machine();
    put(join(m.home, "ch/registry/cache/a.crate"));
    put(join(m.home, "ch/git/db/b"));
    put(join(m.home, ".cargo/registry/cache/c.crate"));
    const report = await run("cargo", "linux", m, { CARGO_HOME: `${m.home}/ch` });
    expect(summary(report.entries)).toEqual([
      [`${m.home}/ch/git`, "ask", `rm -rf -- ${m.home}/ch/git`],
      [`${m.home}/ch/registry`, "ask", `rm -rf -- ${m.home}/ch/registry`],
    ]);
  });

  it("warns that a directory named by a variable may hold other files", async () => {
    const m = machine();
    put(join(m.home, "shared/a"));
    put(join(m.home, ".bun/install/cache/b"));
    const report = await run("bun", "linux", m, { BUN_INSTALL_CACHE_DIR: `${m.home}/shared` });
    const evidence = Object.fromEntries(report.entries.map((e) => [e.path, e.evidence]));
    expect(evidence[`${m.home}/shared`]).toContain(
      "BUN_INSTALL_CACHE_DIR names this directory; rm -rf removes everything in it.",
    );
    expect(evidence[`${m.home}/.bun/install/cache`]!.join(" ")).not.toContain("names this");
    const verdict = Object.fromEntries(report.entries.map((e) => [e.path, e.verdict]));
    expect(verdict).toEqual({
      [`${m.home}/shared`]: "ask",
      [`${m.home}/.bun/install/cache`]: "safe",
    });
  });

  it("looks for uv's cache in ~/.cache on macOS as well as in Library/Caches", async () => {
    const m = machine();
    put(join(m.home, ".cache/uv/a"));
    put(join(m.home, "Library/Caches/uv/b"));
    const report = await run("uv", "darwin", m);
    expect(summary(report.entries)).toEqual([
      [`${m.home}/.cache/uv`, "safe", `uv cache clean --cache-dir ${m.home}/.cache/uv`],
      [
        `${m.home}/Library/Caches/uv`,
        "safe",
        `uv cache clean --cache-dir ${m.home}/Library/Caches/uv`,
      ],
    ]);
  });
});

describe("lastUsed", () => {
  it("is the cache directory's mtime", async () => {
    const m = machine();
    put(join(m.home, ".cache/pip/a"));
    const when = new Date("2025-03-04T05:06:07.000Z");
    utimesSync(join(m.home, ".cache/pip"), when, when);
    const report = await run("pip", "linux", m);
    expect(report.entries[0]!.lastUsed).toBe(when.toISOString());
  });
});

it("reads Go settings and overrides without launching Go", async () => {
  const m = machine();
  const config = join(m.home, "config/go/env");
  const launched = join(m.home, "go-launched");
  put(config);
  put(join(m.home, "workspace/pkg/mod/a"));
  put(join(m.home, "persisted-build/a"));
  put(join(m.home, "env-build/a"));
  writeFileSync(
    config,
    `GOPATH=${m.home}/workspace:${m.home}/other\nGOCACHE=${m.home}/persisted-build\n`,
  );
  tool(m.bin, "go", `echo launched > '${launched}'`);
  const env = { XDG_CONFIG_HOME: join(m.home, "config") };
  const paths = async (overrides: Record<string, string>) =>
    (await run("go", "linux", m, { ...env, ...overrides })).entries
      .map(({ path }) => path!)
      .sort((left, right) => left.localeCompare(right));
  expect(await paths({})).toEqual([`${m.home}/persisted-build`, `${m.home}/workspace/pkg/mod`]);
  expect(await paths({ GOENV: config, GOCACHE: join(m.home, "env-build") })).toEqual([
    `${m.home}/env-build`,
    `${m.home}/workspace/pkg/mod`,
  ]);
  expect(await paths({ GOENV: "off", GOCACHE: "off" })).toEqual([]);
  expect(existsSync(launched)).toBe(false);
});

it("remeasures nested changes even when a cache tree's root mtime is unchanged", async () => {
  const m = machine();
  const root = join(m.home, ".npm/_cacache");
  put(join(root, "nested/a"));
  const originalMtime = statSync(root).mtimeMs;
  const npm = sources.filter(({ id }) => id === "npm");
  const cacheDir = join(m.home, "whatfrees-cache");
  const scan = async () => {
    const cache = await openCache(cacheDir);
    const report = await runSources(npm, {
      budgetMs: Infinity,
      platform: "linux",
      home: m.home,
      env: {},
      workers: 0,
      cache,
    });
    await cache.save();
    return report.entries[0]!;
  };
  const before = await scan();
  put(join(root, "nested/b"), 1024 * 1024);
  expect(statSync(root).mtimeMs).toBe(originalMtime);
  const after = await scan();
  expect(after.bytes.measuredAt).toBeUndefined();
  expect(after.bytes.precision).toBe(WHOLE_TREE);
  expect(after.bytes.frees - before.bytes.frees).toBeGreaterThanOrEqual(1024 * 1024);
});

describe("ollama", () => {
  function manifest(m: { home: string }, path: string, digests: [string, number][]): void {
    const file = join(m.home, ".ollama/models/manifests", path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        config: { digest: "sha256:cfg-" + path, size: 100 },
        layers: digests.map(([digest, size]) => ({ digest, size })),
      }),
    );
  }

  it("keeps built-in inspection rows out of reclaimable totals", async () => {
    const m = machine();
    manifest(m, "registry.ollama.ai/library/phi/latest", [["sha256:weights", 5000]]);
    vi.stubEnv("HOME", m.home);
    vi.stubEnv("OLLAMA_MODELS", undefined);
    try {
      const result = await scan({ only: ["ollama"], cache: false });
      expect(
        result.entries.find((entry) => entry.what === "Ollama model phi:latest")?.bytes.frees,
      ).toBe(5100);
      expect(result.totals).toEqual({ safe: 0, orphan: 0, ask: 0, unsaved: 0 });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("sizes each model from its manifest and keeps layers other models use", async () => {
    const m = machine();
    manifest(m, "registry.ollama.ai/library/llama3/8b", [
      ["sha256:weights", 5000],
      ["sha256:shared", 1000],
    ]);
    manifest(m, "registry.ollama.ai/library/llama3/8b-instruct", [
      ["sha256:weights-2", 7000],
      ["sha256:shared", 1000],
    ]);
    manifest(m, "hf.co/someone/tiny/Q4", [["sha256:tiny", 300]]);
    const report = await run("ollama", "darwin", m);
    const byName = Object.fromEntries(report.entries.map((e) => [e.what, e]));
    expect(Object.keys(byName).sort()).toEqual([
      "Ollama model hf.co/someone/tiny:Q4",
      "Ollama model llama3:8b",
      "Ollama model llama3:8b-instruct",
    ]);
    expect(byName["Ollama model llama3:8b"]!.bytes).toEqual({
      frees: 5100,
      apparent: 6100,
      shared: 1000,
      precision: "upper-bound",
    });
    expect(byName["Ollama model llama3:8b"]!.verdict).toBe("ask");
    expect(byName["Ollama model hf.co/someone/tiny:Q4"]!.bytes.frees).toBe(400);
    expect(byName["Ollama model llama3:8b"]!.command).toBe(
      `ls -l -- ${m.home}/.ollama/models/manifests/registry.ollama.ai/library/llama3/8b`,
    );
  });

  it("reads OLLAMA_MODELS", async () => {
    const m = machine();
    const file = join(m.home, "m/manifests/registry.ollama.ai/library/phi/latest");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ layers: [{ digest: "sha256:p", size: 42 }] }));
    manifest(m, "registry.ollama.ai/library/phi/latest", []);
    const report = await run("ollama", "darwin", m, {
      OLLAMA_MODELS: `${m.home}/m`,
      OLLAMA_HOST: "http://remote.example:11434",
    });
    expect(new Set(report.entries.map(({ id }) => id)).size).toBe(2);
    expect(new Set(report.entries.map(({ command }) => command)).size).toBe(2);
    expect(report.entries.find(({ path }) => path === file)).toMatchObject({
      what: "Ollama model phi:latest",
      bytes: { frees: 42 },
      command: `ls -l -- ${file}`,
    });
  });

  it("reads manifests asynchronously in deterministic order and skips malformed ones", async () => {
    const m = machine();
    manifest(m, "registry.ollama.ai/library/zebra/latest", [["sha256:z", 200]]);
    manifest(m, "registry.ollama.ai/library/alpha/latest", [["sha256:a", 100]]);
    const broken = join(m.home, ".ollama/models/manifests/registry.ollama.ai/library/bad/latest");
    mkdirSync(dirname(broken), { recursive: true });
    writeFileSync(broken, "{not json");
    const stray = join(m.home, ".ollama/models/manifests/stray-file");
    writeFileSync(stray, "{}");

    const source = sources.find(({ id }) => id === "ollama")!;
    const ctx = {
      platform: "darwin" as const,
      home: m.home,
      env: {},
      roots: [],
      signal: new AbortController().signal,
    };
    expect(await source.detect(ctx)).toBe(true);

    let yielded = false;
    setImmediate(() => {
      yielded = true;
    });
    const pending = source.entries(ctx);
    expect(pending).toBeInstanceOf(Promise);
    const entries = await pending;
    expect(yielded).toBe(true);
    expect(entries.map((entry) => entry.what)).toEqual([
      "Ollama model alpha:latest",
      "Ollama model zebra:latest",
    ]);
  });
});
