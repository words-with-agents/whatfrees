// Compares measure() with `du -sk` and with other ways to walk a tree in Node.
// Usage: node bench/walker.mjs <dir> [runs]
// Each variant runs once to warm the page cache, then `runs` times; prints p50.
import { spawnSync } from "node:child_process";
import { lstatSync, opendirSync, readdirSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { measure } from "../src/measure.ts";

const [dir, runs = "5"] = process.argv.slice(2);
if (!dir) throw new Error("usage: node bench/walker.mjs <dir> [runs]");

/** Total blocks of a tree, one thread, `list(dir)` returning names. */
function walkSync(root, list) {
  const dev = lstatSync(root).dev;
  const stack = [root];
  let blocks = 0;
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const name of list(dir)) {
      const path = `${dir}/${name}`;
      const st = lstatSync(path);
      if (st.dev !== dev) continue;
      blocks += st.blocks;
      if (st.isDirectory()) stack.push(path);
    }
  }
  return blocks * 512;
}

function names(dir) {
  return readdirSync(dir);
}

function direntNames(dir) {
  return readdirSync(dir, { withFileTypes: true }).map((entry) => entry.name);
}

function* opendirNames(dir) {
  const handle = opendirSync(dir, { bufferSize: 256 });
  for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) yield entry.name;
  handle.closeSync();
}

/** fs.promises with at most `limit` lstat or readdir calls in flight. */
async function walkPromises(root, limit) {
  const dev = (await lstat(root)).dev;
  const pending = [root];
  let blocks = 0;
  let active = 0;
  return new Promise((done) => {
    const pump = () => {
      while (active < limit && pending.length > 0) {
        const path = pending.pop();
        active++;
        void visit(path).then(() => {
          active--;
          if (active === 0 && pending.length === 0) done(blocks * 512);
          else pump();
        });
      }
    };
    const visit = async (path) => {
      const st = await lstat(path);
      if (st.dev !== dev) return;
      blocks += st.blocks;
      if (!st.isDirectory()) return;
      for (const name of await readdir(path)) pending.push(`${path}/${name}`);
    };
    pump();
  });
}

const variants = {
  "du -sk": () =>
    Number(spawnSync("du", ["-sk", dir], { encoding: "utf8" }).stdout.split("\t")[0]) * 1024,
  "measure, 4 workers": async () => (await measure([dir], { workers: 4 }))[0].apparent,
  "measure, 8 workers": async () => (await measure([dir], { workers: 8 }))[0].apparent,
  "measure, 2 workers": async () => (await measure([dir], { workers: 2 }))[0].apparent,
  "measure, calling thread": async () => (await measure([dir], { workers: 0 }))[0].apparent,
  "readdirSync + lstatSync": () => walkSync(dir, names),
  "readdirSync withFileTypes + lstatSync": () => walkSync(dir, direntNames),
  "opendirSync + lstatSync": () => walkSync(dir, opendirNames),
  "fs.promises, 64 in flight": () => walkPromises(dir, 64),
};

const [result] = await measure([dir]);
console.log(
  `${dir}\n${result.files} files, apparent ${mb(result.apparent)}, frees ${mb(result.frees)}, shared ${mb(result.shared)}\n`,
);

for (const [name, run] of Object.entries(variants)) {
  await run();
  const times = [];
  let bytes = 0;
  for (let i = 0; i < Number(runs); i++) {
    const start = performance.now();
    bytes = await run();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  const p50 = times[Math.floor(times.length / 2)];
  console.log(`${name.padEnd(40)} p50 ${(p50 / 1000).toFixed(3)} s  (${mb(bytes)} counted)`);
}

function mb(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
