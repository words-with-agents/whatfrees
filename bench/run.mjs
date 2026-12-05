// Times the built CLI (`node dist/cli.mjs`) in the scenarios the plan sets targets for and prints two
// markdown tables: p50 and max of N runs against each target, then every run with the IO pressure
// the machine was under (`/proc/pressure/io`, `some avg10`), since a slow disk explains a slow run.
// Usage: node bench/run.mjs [runs]   (build first: pnpm build; `pnpm bench` does both)
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.mjs", import.meta.url));
const runs = Number(process.argv[2] ?? 5);
if (!existsSync(cli)) throw new Error("dist/cli.mjs is missing: run `pnpm build` first.");
if (!(runs >= 1)) throw new Error("usage: node bench/run.mjs [runs]");

/** The share of the last 10 s some task waited on IO, in percent; null where Linux doesn't say. */
function ioPressure() {
  try {
    return Number(/^some avg10=([\d.]+)/m.exec(readFileSync("/proc/pressure/io", "utf8"))?.[1]);
  } catch {
    // macOS, or a kernel without PSI.
    return null;
  }
}

/** Wall time in milliseconds of one run, what it printed, and the IO pressure as it started. */
async function time(args) {
  const io = ioPressure();
  const start = performance.now();
  const { stdout } = await run(process.execPath, [cli, ...args], { maxBuffer: 1 << 28 });
  return { ms: performance.now() - start, stdout, io };
}

const { stdout: listed } = await time(["sources", "--json"]);
const ids = JSON.parse(listed).sources.map((source) => source.id);
const withoutDocker = ids.filter((id) => id !== "docker").join(",");

/** The default budgets, cold and with records, from which a run must end within a second. */
const BUDGET_MS = 5000;
const WARM_BUDGET_MS = 2000;

/**
 * `warm` runs once first so the cache is filled; `max` caps the slowest run; `check` says whether
 * the report meets what the target asks beyond time.
 */
const scenarios = [
  { name: "--version", args: ["--version"], target: 80 },
  { name: "--budget 0", args: ["--budget", "0", "--json"], target: 300 },
  {
    name: "default, warm",
    args: ["--json"],
    target: 3000,
    max: WARM_BUDGET_MS + 1000,
    warm: true,
  },
  {
    name: "default, --no-cache",
    args: ["--no-cache", "--json"],
    target: 5500,
    max: BUDGET_MS + 1000,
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

/** What a report says in a few words: entries, records shown, verdicts that matter, skipped sources. */
function describe(report) {
  if (report === undefined) return "";
  const count = (verdict) => report.entries.filter((e) => e.verdict === verdict).length;
  const dated = report.entries.filter((e) => e.checkedAt !== undefined).length;
  return [
    `${report.entries.length} entries`,
    dated > 0 && `${dated} from records`,
    `${count("unchecked")} unchecked`,
    `${count("safe")} safe`,
    report.skipped.length > 0 && `skipped ${report.skipped.map((s) => s.source).join(",")}`,
  ]
    .filter(Boolean)
    .join(", ");
}

const rows = [];
const each = [];
for (const scenario of scenarios) {
  if (scenario.skip) {
    rows.push(`| ${scenario.name} | ${scenario.target} ms | - | - | - | ${scenario.skip} |`);
    continue;
  }
  if (scenario.warm) await time(scenario.args);
  const times = [];
  let last;
  for (let i = 0; i < runs; i++) {
    const result = await time(scenario.args);
    times.push(result.ms);
    last = scenario.args.includes("--json") ? JSON.parse(result.stdout) : undefined;
    each.push(
      `| ${scenario.name} | ${i + 1} | ${Math.round(result.ms)} ms | ${result.io ?? "-"} % | ${describe(last)} |`,
    );
  }
  const p50 = median(times);
  const max = Math.max(...times);
  const passed = p50 <= scenario.target && (scenario.max === undefined || max <= scenario.max);
  const notes = [describe(last), last && scenario.note?.(last)].filter(Boolean);
  rows.push(
    `| ${scenario.name} | ${scenario.target} ms${scenario.max ? `, max ${scenario.max} ms` : ""} | ${Math.round(p50)} ms | ${Math.round(max)} ms | ${passed ? "pass" : "FAIL"} | ${notes.join("; ")} |`,
  );
}

console.log(`p50 and max of ${runs} runs, \`node dist/cli.mjs\`\n`);
console.log("| scenario | target | p50 | max | result | notes |");
console.log("| --- | --- | --- | --- | --- | --- |");
console.log(rows.join("\n"));
console.log("\nEvery run, with IO pressure (`some avg10`) as it started\n");
console.log("| scenario | run | wall | IO pressure | report |");
console.log("| --- | --- | --- | --- | --- |");
console.log(each.join("\n"));
