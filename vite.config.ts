import { defineConfig, type UserConfig } from "vite-plus";

const truth = [
  "test/build-output.test.ts",
  "test/caches-truth.test.ts",
  "test/measure/measure.test.ts",
];

const config: UserConfig = defineConfig({
  // ESM with types, one entry per subpath export and the bin, and publint on the result. One file per
  // source module, so a bundler that takes one function from an entry loads only the modules it needs.
  pack: {
    entry: {
      index: "src/index.ts",
      cli: "src/cli.ts",
      measure: "src/measure.ts",
      sources: "src/sources.ts",
      schema: "src/schema.ts",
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
    // On shared CI runners a test that races a timeout or a killed process can lose to a slow
    // machine now and then. A retry runs it again in a fresh temporary folder.
    retry: process.env.CI ? 2 : 0,
    projects: [
      { extends: true, test: { name: "unit", include: ["test/**/*.test.ts"], exclude: truth } },
      // Truth tests compare frees with the statfs delta. On Linux they share /dev/shm, so they run
      // one file at a time, after the rest, with no other writer moving the delta.
      {
        extends: true,
        test: {
          name: "truth",
          include: truth,
          fileParallelism: false,
          sequence: { groupOrder: 1 },
        },
      },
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
