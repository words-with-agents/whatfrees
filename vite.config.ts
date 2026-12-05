import { defineConfig, type UserConfig } from "vite-plus";

const config: UserConfig = defineConfig({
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
    },
    unbundle: true,
    platform: "node",
    format: ["esm"],
    fixedExtension: true,
    dts: true,
    clean: true,
    publint: true,
  },
  test: {
    include: ["test/**/*.test.ts"],

    // On shared CI runners a test that races a timeout or a killed process can lose to a slow
    // machine now and then. A retry runs it again in a fresh temporary folder.
    retry: process.env.CI ? 2 : 0,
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
