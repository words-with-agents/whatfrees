// ESM with types, one entry per subpath export and the bin, and publint on the result. One file per
// source module, so a bundler that takes one function from an entry loads only the modules it needs.
import { defineConfig, type UserConfig } from "tsdown";

const config: UserConfig = defineConfig({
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
});

export default config;
