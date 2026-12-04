// Needs `pnpm build` first: it checks the package as npm would publish it.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

const root = join(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, unknown>;
const specifiers = Object.keys(pkg.exports as Record<string, unknown>)
  .filter((key) => key !== "./package.json")
  .map((key) => `${pkg.name as string}${key.slice(1)}`);

describe("the packed package", () => {
  let unpacked: string;

  beforeAll(() => {
    unpacked = mkdtempSync(join(tmpdir(), "whatfrees-pack-"));
    // The tarball is found on disk: some npm versions print notices before --json output.
    execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", unpacked], {
      cwd: root,
      stdio: "ignore",
    });
    const [tarball] = readdirSync(unpacked).filter((name) => name.endsWith(".tgz"));
    execFileSync("tar", ["-xzf", join(unpacked, tarball!), "-C", unpacked]);
  });
  afterAll(() => rmSync(unpacked, { recursive: true, force: true }));

  it("holds the build", () => {
    const files = readdirSync(join(unpacked, "package"), { recursive: true }).map(String);
    expect(files).toEqual(expect.arrayContaining(["dist/index.mjs", "dist/index.d.mts"]));
  });

  it("holds the bin", () => {
    const files = readdirSync(join(unpacked, "package"), { recursive: true }).map(String);
    expect(files).toContain("dist/cli.mjs");
    expect((pkg.bin as Record<string, string>).whatfrees).toBe("./dist/cli.mjs");
  });
});

it("has readerly as its only runtime dependency", () => {
  expect(Object.keys(pkg.dependencies as object)).toEqual(["readerly"]);
  for (const field of ["peerDependencies", "optionalDependencies"])
    expect(pkg[field], field).toBeUndefined();
});

it("exports the four subpaths", () => {
  expect(Object.keys(pkg.exports as object)).toEqual([
    ".",
    "./measure",
    "./sources",
    "./schema",
    "./package.json",
  ]);
});

it("prints the version", () => {
  const out = execFileSync("node", [join(root, "dist/cli.mjs"), "--version"], { encoding: "utf8" });
  expect(out.trim()).toBe(pkg.version);
});

it("loads every export by self-reference", () => {
  // Node does the loading: Vite may not resolve a package's reference to itself.
  const code = `for (const s of ${JSON.stringify(specifiers)}) await import(s);`;
  execFileSync("node", ["--input-type=module", "-e", code], { cwd: root, stdio: "pipe" });
});

it("resolves the types of every export", () => {
  // The probe sits inside the package so `whatfrees/<sub>` resolves through its own exports.
  const dir = mkdtempSync(join(root, ".dist-test-"));
  try {
    const probe = specifiers.map(
      (s, i) => `import type * as M${i} from "${s}";\nexport type T${i} = typeof M${i};`,
    );
    writeFileSync(join(dir, "probe.ts"), probe.join("\n") + "\n");
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          noEmit: true,
          strict: true,
          module: "nodenext",
          moduleResolution: "nodenext",
          target: "esnext",
          types: ["node"],
          typeRoots: [join(root, "node_modules/@types")],
        },
        files: ["probe.ts"],
      }),
    );
    execFileSync(join(root, "node_modules/.bin/tsrs"), ["--noEmit", "-p", dir], { stdio: "pipe" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
