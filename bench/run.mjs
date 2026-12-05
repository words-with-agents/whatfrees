// Times the built CLI (`node dist/cli.mjs`) in the scenarios the plan sets targets for and prints a
// markdown table: p50 of N runs against each target.
// Usage: node bench/run.mjs [runs]   (build first: pnpm build; `pnpm bench` does both)
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.mjs", import.meta.url));
const runs = Number(process.argv[2] ?? 5);
if (!existsSync(cli)) throw new Error("dist/cli.mjs is missing: run `pnpm build` first.");
if (!(runs >= 1)) throw new Error("usage: node bench/run.mjs [runs]");

/** Wall time in milliseconds of one run, and what it printed. */
async function time(args) {
  const start = performance.now();
  const { stdout } = await run(process.execPath, [cli, ...args], { maxBuffer: 1 << 28 });
  return { ms: performance.now() - start, stdout };
}

const { stdout: listed } = await time(["sources", "--json"]);
const ids = JSON.parse(listed).sources.map((source) => source.id);
const withoutDocker = ids.filter((id) => id !== "docker").join(",");

/**
 * `warm` runs once first so the size cache is filled; `check` says whether the report meets what
 * the target asks beyond time.
 */
const scenarios = [
  { name: "--version", args: ["--version"], target: 80 },
  { name: "--budget 0", args: ["--budget", "0", "--json"], target: 300 },
  { name: "default, warm", args: ["--json"], target: 3000, warm: true },
  {
    name: "default, --no-cache",
    args: ["--no-cache", "--json"],
    target: 5500,
    note: (report) => (report.partial ? "partial: true" : "partial: false"),
  },
  {
    name: "default, without docker",
    args: ["--only", withoutDocker, "--json"],
    target: 600,
    warm: true,
    skip: withoutDocker === "" && "no other source yet",
  },
];

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

const rows = [];
for (const scenario of scenarios) {
  if (scenario.skip) {
    rows.push(`| ${scenario.name} | ${scenario.target} ms | - | - | ${scenario.skip} |`);
    continue;
  }
  if (scenario.warm) await time(scenario.args);
  const times = [];
  let last;
  for (let i = 0; i < runs; i++) {
    const result = await time(scenario.args);
    times.push(result.ms);
    last = result.stdout;
  }
  const p50 = median(times);
  const report = scenario.args.includes("--json") ? JSON.parse(last) : undefined;
  const notes = [
    report && `${report.entries.length} entries`,
    report?.skipped.length > 0 && `skipped ${report.skipped.map((s) => s.source).join(",")}`,
    report && scenario.note?.(report),
  ].filter(Boolean);
  rows.push(
    `| ${scenario.name} | ${scenario.target} ms | ${Math.round(p50)} ms | ${p50 <= scenario.target ? "pass" : "FAIL"} | ${notes.join("; ")} |`,
  );
}

console.log(`p50 of ${runs} runs, \`node dist/cli.mjs\`\n`);
console.log("| scenario | target | p50 | result | notes |");
console.log("| --- | --- | --- | --- | --- |");
console.log(rows.join("\n"));
