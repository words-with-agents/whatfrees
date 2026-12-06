import {
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statfsSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { WHOLE_TREE } from "../fixture.ts";
import { makeScratch } from "../scratch.ts";
import { diskUsage, measure } from "../../src/measure.ts";
import { createWalkHost } from "../../src/measure/index.ts";

// The free-space delta is exact on a file system no one else writes to: tmpfs, or an APFS volume
// of its own on macOS. The test still retries.
const volume = makeScratch();
const scratch = volume.dir;
afterAll(() => volume.dispose(), 120_000);

const KB = 1024;
let fixtures = 0;

function bytes(size: number): Buffer {
  return Buffer.alloc(size, 7);
}

/** A tree with every case: plain, sparse, nested, links inside and outside, a symlink out. */
function mixedTree(): { base: string; tree: string } {
  const base = join(scratch, `mixed-${fixtures++}`);
  const tree = join(base, "tree");
  const outside = join(base, "outside");
  mkdirSync(join(tree, "nested/deep"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(tree, "plain.bin"), bytes(300 * KB));
  writeFileSync(join(tree, "nested/deep/deep.bin"), bytes(500 * KB));
  // One byte at 10 MB: a 10 MB file that takes one block.
  const fd = openSync(join(tree, "sparse.bin"), "w");
  writeSync(fd, "x", 10 * 1024 * KB);
  closeSync(fd);
  writeFileSync(join(tree, "twice-a.bin"), bytes(400 * KB));
  linkSync(join(tree, "twice-a.bin"), join(tree, "nested/twice-b.bin"));
  writeFileSync(join(tree, "kept.bin"), bytes(700 * KB));
  linkSync(join(tree, "kept.bin"), join(outside, "kept.bin"));
  writeFileSync(join(outside, "target.bin"), bytes(2048 * KB));
  symlinkSync(join(outside, "target.bin"), join(tree, "to-outside"));
  for (let i = 0; i < 100; i++) writeFileSync(join(tree, "nested", `small-${i}`), "y");
  return { base, tree };
}

/** A node_modules whose files are all hard links into a store next to it, like pnpm's. */
function pnpmTree(): { base: string; tree: string } {
  const base = join(scratch, `pnpm-${fixtures++}`);
  const store = join(base, "store");
  const tree = join(base, "node_modules");
  mkdirSync(store, { recursive: true });
  for (let p = 0; p < 20; p++) {
    const pkg = join(tree, ".pnpm", `pkg-${p}@1.0.0`, "node_modules", `pkg-${p}`);
    mkdirSync(pkg, { recursive: true });
    for (let f = 0; f < 10; f++) {
      const stored = join(store, `${p}-${f}`);
      writeFileSync(stored, bytes(8 * KB * (f + 1)));
      linkSync(stored, join(pkg, `file-${f}.js`));
    }
    symlinkSync(pkg, join(tree, `pkg-${p}`));
  }
  writeFileSync(join(tree, ".modules.yaml"), bytes(3 * KB));
  return { base, tree };
}

/** Free bytes gained by deleting `tree`, from statfs. */
function freedByDeleting(tree: string): number {
  const before = diskUsage(tree).free;
  rmSync(tree, { recursive: true });
  return diskUsage(join(tree, "..")).free - before;
}

async function assertFreesWhatDeletingFrees(
  make: () => { base: string; tree: string },
  workers: number,
): Promise<void> {
  const misses: string[] = [];
  for (let attempt = 0; attempt < 5; attempt++) {
    const { base, tree } = make();
    const [measured] = await measure([tree], { workers });
    const freed = freedByDeleting(tree);
    rmSync(base, { recursive: true });
    expect(measured!.precision).toBe(WHOLE_TREE);
    expect(measured!.apparent).toBe(measured!.frees + measured!.shared);
    if (Math.abs(measured!.frees - freed) <= Math.max(0.01 * freed, 64 * KB)) return;
    misses.push(`measured ${measured!.frees}, freed ${freed}`);
  }
  expect.fail(`frees never matched the statfs delta: ${misses.join("; ")}`);
}

describe("measure", () => {
  for (const workers of [0, 4]) {
    it(`frees what deleting a mixed tree frees (workers: ${workers})`, () =>
      assertFreesWhatDeletingFrees(mixedTree, workers));

    it(`frees what deleting a pnpm-style node_modules frees (workers: ${workers})`, () =>
      assertFreesWhatDeletingFrees(pnpmTree, workers));
  }

  // `cp -c` makes an APFS clone, which shares blocks with its source. Only macOS has it.
  it.skipIf(process.platform !== "darwin")(
    "says upper-bound for an APFS clone, which frees almost nothing",
    async () => {
      const base = join(scratch, `clone-${fixtures++}`);
      const tree = join(base, "tree");
      mkdirSync(tree, { recursive: true });
      writeFileSync(join(base, "source.bin"), Buffer.alloc(32 * 1024 * KB, 9));
      execFileSync("cp", ["-c", join(base, "source.bin"), join(tree, "clone.bin")]);
      const [measured] = await measure([tree]);
      const freed = freedByDeleting(tree);
      rmSync(base, { recursive: true });
      console.log(
        `clone: whatfrees frees ${measured!.frees} (${measured!.precision}), statfs delta ${freed}, fs type ${statfsSync(scratch).type}`,
      );
      expect(freed).toBeLessThan(1024 * KB);
      // The blocks are all there for stat, so the claim is an upper bound, never exact.
      expect(measured!.precision).toBe("upper-bound");
      expect(measured!.frees).toBeGreaterThanOrEqual(freed);
    },
  );

  it("counts links inside the tree toward frees and links outside toward shared", async () => {
    const { base, tree } = mixedTree();
    const [measured] = await measure([tree]);
    const sparse = lstatSync(join(tree, "sparse.bin")).blocks * 512;
    rmSync(base, { recursive: true });
    // kept.bin has its second link outside; the symlink target is never counted.
    expect(measured!.shared).toBeGreaterThanOrEqual(700 * KB);
    expect(measured!.shared).toBeLessThan(720 * KB);
    // plain + deep + one copy of twice + sparse block + 100 small files, plus directories.
    // Where the file system doesn't keep holes (APFS), the sparse file takes its whole length.
    const owned = (300 + 500 + 400) * KB + sparse;
    expect(measured!.frees).toBeGreaterThanOrEqual(owned);
    expect(measured!.frees).toBeLessThan(owned + 1024 * KB);
    expect(measured!.files).toBe(2 + 1 + 2 + 1 + 1 + 100);
  });

  it("reports a pnpm node_modules as almost all shared", async () => {
    const { base, tree } = pnpmTree();
    const [measured] = await measure([tree]);
    rmSync(base, { recursive: true });
    expect(measured!.shared).toBeGreaterThanOrEqual(20 * 8 * KB * 55);
    expect(measured!.frees).toBeLessThan(0.1 * measured!.shared);
    expect(measured!.files).toBe(20 * 10 + 20 + 1);
  });

  it("gives the same numbers in the calling thread and in the pool", async () => {
    const { base, tree } = mixedTree();
    const here = await measure([tree, base], { workers: 0 });
    const pooled = await measure([tree, base], { workers: 3 });
    rmSync(base, { recursive: true });
    expect(pooled).toEqual(here);
    // From the base, kept.bin has both links inside.
    expect(here[1]!.frees).toBeGreaterThan(here[0]!.frees + 2700 * KB);
    expect(here[1]!.shared).toBe(0);
  });

  it("gives the same numbers from walkers in a child process, and lets them go on close", async () => {
    const { base, tree } = mixedTree();
    const here = await measure([tree, base], { workers: 0 });
    const host = createWalkHost({ workers: 2 });
    const hosted = await host.measure([tree, base]);
    const left = host.measure([tree]);
    host.close();
    rmSync(base, { recursive: true });
    expect(hosted).toEqual({ measured: here, timedOut: false });
    expect(await left).toEqual({
      measured: [expect.objectContaining({ path: tree, precision: "unmeasured" })],
      timedOut: true,
    });
  });

  it("writes a file whole from the child, even past the wait and after close", async () => {
    const dir = join(scratch, `written-${fixtures++}`);
    const file = join(dir, "records.json");
    const text = "x".repeat(8 * 1024 * KB);
    const host = createWalkHost({ workers: 1 });
    // Waits only until the child has the text.
    await host.write(file, text, performance.now());
    host.close();
    await expect.poll(() => existsSync(file) && readFileSync(file, "utf8")).toBe(text);
    expect(readdirSync(dir)).toEqual(["records.json"]);
  });

  it("measures a file, and a symlink without following it", async () => {
    const { base, tree } = mixedTree();
    const [plain, symlink, kept] = await measure([
      join(tree, "plain.bin"),
      join(tree, "to-outside"),
      join(tree, "kept.bin"),
    ]);
    rmSync(base, { recursive: true });
    expect(plain!.precision).toBe(WHOLE_TREE);
    expect(plain!.frees).toBeGreaterThanOrEqual(300 * KB);
    expect(plain!.frees).toBeLessThan(310 * KB);
    expect(symlink!.frees).toBeLessThan(8 * KB);
    expect(kept!.frees).toBe(0);
    expect(kept!.shared).toBeGreaterThanOrEqual(700 * KB);
  });

  it("marks a missing path unmeasured with its error code", async () => {
    const [missing] = await measure([join(scratch, "missing")]);
    expect(missing).toEqual({
      path: join(scratch, "missing"),
      error: "ENOENT",
      frees: 0,
      apparent: 0,
      shared: 0,
      precision: "unmeasured",
      files: 0,
    });
  });

  it("returns unmeasured paths when the deadline has already passed", async () => {
    const { base, tree } = mixedTree();
    for (const workers of [0, 2]) {
      const results = await measure([tree, base], { deadlineMs: 0, workers });
      expect(results.map((r) => r.precision)).toEqual(["unmeasured", "unmeasured"]);
    }
    rmSync(base, { recursive: true });
  });

  it("returns a lower bound when the deadline cuts a walk short", async () => {
    const base = join(scratch, `wide-${fixtures++}`);
    for (let d = 0; d < 200; d++) {
      mkdirSync(join(base, `d${d}`), { recursive: true });
      for (let f = 0; f < 50; f++) writeFileSync(join(base, `d${d}`, `f${f}`), "z");
    }
    const [exact] = await measure([base], { workers: 0 });
    const [cut] = await measure([base], { workers: 0, deadlineMs: 2 });
    rmSync(base, { recursive: true });
    expect(exact!.precision).toBe(WHOLE_TREE);
    expect(cut!.precision).toBe("lower-bound");
    expect(cut!.files).toBeLessThan(exact!.files);
    expect(cut!.frees).toBeLessThanOrEqual(exact!.frees);
  });

  it("rejects when the signal aborts", async () => {
    await expect(measure([scratch], { signal: AbortSignal.abort() })).rejects.toThrow(
      expect.objectContaining({ name: "AbortError" }),
    );
  });

  it("rejects when aborted while opening a walk root", async () => {
    const controller = new AbortController();
    const pending = measure([scratch], { signal: controller.signal, workers: 1 });
    controller.abort();
    await expect(pending).rejects.toThrow(expect.objectContaining({ name: "AbortError" }));
  });
});

describe("diskUsage", () => {
  it("reads free and total bytes of the file system", () => {
    const { free, total } = diskUsage(scratch);
    expect(free).toBeGreaterThan(0);
    expect(free).toBeLessThanOrEqual(total);
  });
});
