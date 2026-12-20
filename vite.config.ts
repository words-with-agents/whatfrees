import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { defineConfig, type UserConfig } from "vite-plus";

// The records cache is keyed by it, so another build's records start empty.
const pkg: unknown = JSON.parse(readFileSync(new URL("package.json", import.meta.url), "utf8"));
const version =
  typeof pkg === "object" && pkg !== null && "version" in pkg ? String(pkg.version) : undefined;
if (version === undefined) throw new Error("package.json has no version.");
const define = { __WHATFREES_VERSION__: JSON.stringify(version) };

const truth = [
  "test/build-output.test.ts",
  "test/caches-truth.test.ts",
  "test/measure/measure.test.ts",
];

const config: UserConfig = defineConfig({
  define,
  // ESM with types, one entry per subpath export and the bin, and publint on the result. One file per
  // source module, so a bundler that takes one function from an entry loads only the modules it needs.
  // `measure/walk-host` is the walker process's own entry, spawned by path, not imported.
  pack: {
    entry: {
      index: "src/index.ts",
      cli: "src/cli.ts",
      measure: "src/measure.ts",
      sources: "src/sources.ts",
      schema: "src/schema.ts",
      "measure/walk-host": "src/measure/walk-host.ts",
      "sources/host-adapters": "src/sources/host-adapters.ts",
    },
    unbundle: true,
    // Keep bundled adapters outside node_modules so packagers retain them.
    outputOptions: {
      sanitizeFileName: (name) =>
        name.replace(/^.*node_modules\/whohosts\/dist\//, "vendor/whohosts/"),
    },
    platform: "node",
    format: ["esm"],
    fixedExtension: true,
    dts: true,
    clean: true,
    publint: true,
    define,
  },
  test: {
    // On shared CI runners a test that races a timeout or a killed process can lose to a slow
    // machine now and then. A retry runs it again in a fresh temporary folder.
    retry: process.env.CI ? 2 : 0,
    projects: [
      { extends: true, test: { name: "unit", include: ["test/**/*.test.ts"], exclude: truth } },
      // VITEST_MAX_WORKERS can override fileParallelism. Give each statfs test file its own
      // turn after the unit tests so other writes to /dev/shm don't change its free space delta.
      ...truth.map((file, index) => ({
        extends: true as const,
        test: {
          name: `truth:${basename(file, ".test.ts")}`,
          include: [file],
          sequence: { groupOrder: index + 1 },
        },
      })),
    ],
  },
  staged: {
    "*": "vp check --fix",
  },
  // docs/ is a Nuxt app with its own style, checked by its build and Vite Doctor.
  fmt: { ignorePatterns: ["**/dist/**", "docs/**"] },
  lint: {
    ignorePatterns: ["**/dist/**", "docs/**"],
    options: { typeAware: true, typeCheck: false },
    overrides: [{ files: ["src/**"], rules: { "typescript/no-explicit-any": "error" } }],
  },
});

export default config;
