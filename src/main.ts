// The command line behind `src/cli.ts`, loaded only when the run needs more than `--version`.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createOut, failure, FailureError, readerFlags, type Renderer } from "readerly";
import { quote } from "./command.ts";
import { check, DEFAULT_BUDGET, scan, WARM_BUDGET } from "./scan.ts";
import { CHECK_SCHEMA, REPORT_SCHEMA } from "./schema.ts";
import type { Bytes, Entry, Report, Verdict } from "./schema.ts";
import { sources } from "./sources.ts";

const usage = `whatfrees: what deleting each thing on this disk frees, whether it's safe, and the command to run. It deletes nothing.

Usage:
  whatfrees [options]       report what can go, biggest first
  whatfrees sources         list the sources
  whatfrees check <path>    re-check one path right before deleting it

Options:
  --only <ids>     run only these sources, comma-separated
  --root <dir>     also look in this directory; repeatable
  --budget <s>     seconds for the whole scan (default ${DEFAULT_BUDGET}, or ${WARM_BUDGET} once a run left
                   records); 0 asks owners and walks nothing
  --min <size>     hide entries that free less, such as 200MB (default 50MB)
  --exact          walk every tree to the end, whatever the budget
  --all            also show entries in use or under --min
  --no-cache       don't read or write the cache
  --require=<verdict>  with check, succeed only for the given verdict (safe or orphan)
  --json           print the whatfrees/report@1 document
  --version        print the version
`;

const SOURCES_SCHEMA = "whatfrees/sources@1";

const options = {
  only: { type: "string", multiple: true },
  root: { type: "string", multiple: true },
  budget: { type: "string" },
  min: { type: "string" },
  exact: { type: "boolean" },
  all: { type: "boolean" },
  "no-cache": { type: "boolean" },
  require: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

const units: Record<string, number> = {
  "": 1,
  B: 1,
  K: 1024,
  M: 1024 ** 2,
  G: 1024 ** 3,
  T: 1024 ** 4,
};

/** `50MB`, `1.5G`, `200 MiB` or plain bytes, in powers of 1024 as `du -h` prints them. */
function parseSize(text: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)\s*([KMGT]?)(?:I?B)?$/i.exec(text.trim());
  if (!match) return undefined;
  return Math.round(Number(match[1]) * units[match[2]!.toUpperCase()]!);
}

function formatBytes(bytes: number): string {
  const steps = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let step = 0;
  while (value >= 1024 && step < steps.length - 1) {
    value /= 1024;
    step++;
  }
  const digits = step === 0 || value >= 10 ? 0 : 1;
  return `${value.toFixed(digits)} ${steps[step]}`;
}

function sizeText(bytes: Bytes): string {
  if (bytes.precision === "unmeasured") return "unmeasured";
  const prefix =
    bytes.precision === "lower-bound"
      ? "≥"
      : bytes.precision === "upper-bound"
        ? "≤"
        : bytes.precision === "estimate"
          ? "~"
          : "";
  return `${prefix}${formatBytes(bytes.frees)}`;
}

function stop(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

const lineBreak = /[\r\n]/;

type ReportGroup = Verdict | "recheck";

function reportGroup(entry: Entry): ReportGroup {
  return entry.verdict === "safe" && entry.checkedAt !== undefined ? "recheck" : entry.verdict;
}

/** One line per entry: what it frees and is, why, and the command, so a budget cut keeps whole entries. */
function entryLine(entry: Entry): string {
  const where =
    entry.path !== undefined && !entry.command.includes(quote(entry.path)) ? ` ${entry.path}` : "";
  const facts = [...entry.evidence];
  const { measuredAt, precision } = entry.bytes;
  if (measuredAt !== undefined && precision === "lower-bound")
    facts.push(`At least this much, read at ${measuredAt}; --exact reads all of it`);
  else if (measuredAt !== undefined) facts.push(`Size measured at ${measuredAt}`);
  if (entry.bytes.shared > 0 && entry.bytes.precision !== "owner")
    facts.push(
      `du counts ${formatBytes(entry.bytes.apparent)}; ${formatBytes(entry.bytes.shared)} stays, hard-linked from outside`,
    );
  const description = `${entry.what}${where}.${facts.length ? ` ${facts.map(stop).join(" ")}` : ""}`;
  const then = entry.then === undefined ? "" : `  then: ${entry.then}`;
  const action = lineBreak.test(entry.command + then)
    ? "See --json for the multiline command."
    : `run: ${entry.command}${then}`;
  const recheck = entry.path === undefined ? undefined : `whatfrees check ${quote(entry.path)}`;
  const instruction =
    reportGroup(entry) !== "recheck"
      ? action
      : recheck === undefined || lineBreak.test(recheck)
        ? "Recheck before deleting; see --json for entry details."
        : `run: ${recheck}`;
  return `${sizeText(entry.bytes)} ${entry.verdict} ${description.replace(/[\r\n]/g, " ")} ${instruction}`;
}

const sections: { title: string; groups: readonly ReportGroup[]; withAll?: true }[] = [
  { title: "Free now", groups: ["safe"] },
  { title: "Ask first", groups: ["ask", "orphan"] },
  { title: "Unsaved work", groups: ["unsaved"] },
  { title: "Recheck first", groups: ["recheck"] },
  { title: "In use or unchecked", groups: ["live", "unchecked"], withAll: true },
];

/** Inspection commands do not free their reported bytes. */
const inspectsOnly = (entry: Entry) => entry.command.startsWith("ls ");

const entryCount = (n: number) => `${n} ${n === 1 ? "entry" : "entries"}`;

function reportText(report: Report, all: boolean): string {
  const { safe, orphan, ask, unsaved } = report.totals;
  const lines = [
    `Free now: ${formatBytes(safe)} (safe). Ask first: ${formatBytes(ask + orphan)}. Unsaved work: ${formatBytes(unsaved)}.`,
  ];
  for (const disk of report.disk)
    lines.push(`${disk.path} has ${formatBytes(disk.free)} free of ${formatBytes(disk.total)}.`);
  if (safe + orphan + ask + unsaved > 0)
    lines.push(
      "Totals include entries under --min and can overlap (a project's node_modules is also part of its folder), so deleting everything can free less.",
    );
  if (report.partial) lines.push("Partial: some sizes are lower bounds or missing.");
  for (const s of report.skipped)
    lines.push(
      `skipped: ${s.source} (${s.reason === "budget" ? "no answer within the budget" : (s.message ?? "failed")})`,
    );
  if (report.entries.length === 0) lines.push("Nothing to free.");
  let freeNow: Entry[] = [];
  for (const { title, groups, withAll } of sections) {
    const entries = report.entries.filter((entry) => groups.includes(reportGroup(entry)));
    if (entries.length === 0) continue;
    if (withAll && !all) {
      lines.push(`${entryCount(entries.length)} in use or unchecked; --all lists them.`);
      continue;
    }
    const total = entries
      .filter((entry) => !inspectsOnly(entry))
      .reduce((sum, entry) => sum + entry.bytes.frees, 0);
    const count = entryCount(entries.length);
    const summary = groups.includes("recheck") ? count : `${formatBytes(total)} in ${count}`;
    lines.push("", `${title}: ${summary}`);
    for (const entry of entries) lines.push(entryLine(entry));
    if (groups.includes("safe")) freeNow = entries.filter((entry) => !inspectsOnly(entry));
  }
  const runnable = freeNow.filter((entry) => !lineBreak.test(entry.command + (entry.then ?? "")));
  if (runnable.length > 0) {
    const total = runnable.reduce((sum, entry) => sum + entry.bytes.frees, 0);
    lines.push("", `To free ${formatBytes(total)} now, run:`);
    for (const entry of runnable)
      lines.push(`  ${entry.command}${entry.then === undefined ? "" : ` && ${entry.then}`}`);
    if (runnable.length < freeNow.length)
      lines.push(
        `  (${entryCount(freeNow.length - runnable.length)} with multiline commands: see --json)`,
      );
  }
  return `${lines.join("\n")}\n`;
}

/** `--json` prints whatfrees' own document, or readerly's failure document. */
const json: Renderer = {
  render: ({ failure: failed, result, schema }) => ({
    stdout: `${JSON.stringify(failed ? { schema, status: failed.status, error: failed.error } : result, null, 2)}\n`,
  }),
};

function usageError(message: string, fix = "Run whatfrees --help for the options."): FailureError {
  return new FailureError(failure("usage", message, { fix }));
}

function version(): string {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  };
  return pkg.version;
}

type Values = ReturnType<
  typeof parseArgs<{ options: typeof options; allowPositionals: true }>
>["values"];

function scanOptions(values: Values): Parameters<typeof scan>[0] {
  const only = values.only?.flatMap((ids) => ids.split(",")).filter(Boolean);
  const unknown = only?.filter((id) => !sources.some((source) => source.id === id)) ?? [];
  if (unknown.length > 0)
    throw usageError(
      `No source named ${unknown.join(", ")}.`,
      "Run whatfrees sources for the ids.",
    );
  const budget = values.budget === undefined ? undefined : Number(values.budget);
  if (
    budget !== undefined &&
    !(values.budget!.trim() !== "" && budget >= 0 && Number.isFinite(budget))
  )
    throw usageError(`--budget ${values.budget} is not a number of seconds.`, "Pass --budget 5.");
  const min = parseSize(values.min ?? "50MB");
  if (min === undefined)
    throw usageError(`--min ${values.min} is not a size.`, "Pass a size such as --min 50MB.");
  return {
    ...(only === undefined ? {} : { only }),
    ...(values.root === undefined ? {} : { roots: values.root }),
    ...(budget === undefined ? {} : { budget }),
    exact: values.exact === true,
    cache: values["no-cache"] !== true,
    min,
    all: values.all === true,
  };
}

/** Runs one invocation and returns its exit code: 0 done, 1 failed, 2 usage; `check` 0 only when deletable. */
export async function main(argv: readonly string[]): Promise<number> {
  const { rest } = readerFlags(argv);
  let parsed: { values: Values; positionals: string[] } | undefined;
  let parseError: unknown;
  try {
    parsed = parseArgs({ args: rest, options, allowPositionals: true, strict: true });
  } catch (error) {
    parseError = error;
  }
  const [command, ...args] = parsed?.positionals ?? [];
  if (parsed?.values.help) {
    process.stdout.write(usage);
    return 0;
  }

  const out = createOut<object>({
    tool: "whatfrees",
    ...(command === undefined ? {} : { command }),
    version: version(),
    schema:
      command === "check" ? CHECK_SCHEMA : command === "sources" ? SOURCES_SCHEMA : REPORT_SCHEMA,
    argv,
    renderers: { json },
  });
  try {
    if (parseError !== undefined || parsed === undefined)
      throw usageError(parseError instanceof Error ? parseError.message : String(parseError));
    const required = parsed.values.require;
    if (
      required !== undefined &&
      (command !== "check" || (required !== "safe" && required !== "orphan"))
    )
      throw usageError("--require is only for whatfrees check and accepts safe or orphan.");
    if (command === undefined) {
      // The budget counts from the process's start, so the run ends within it however slow loading was.
      const report = await scan({ ...scanOptions(parsed.values), startedAt: 0 });
      out.set(report);
      out.write(reportText(report, parsed.values.all === true));
      for (const step of report.next)
        if (!lineBreak.test(step.command)) out.next(step.command, step.reason);
      const n = report.entries.length;
      return out.end({
        summary: `in ${n} ${n === 1 ? "entry" : "entries"} (${(report.budget.spent / 1000).toFixed(1)} s)`,
      });
    }
    if (command === "sources") {
      if (args.length > 0) throw usageError(`whatfrees sources takes no arguments.`);
      out.set({
        schema: SOURCES_SCHEMA,
        sources: sources.map(({ id, platforms, description }) => ({ id, platforms, description })),
      });
      out.write(
        sources.length === 0
          ? "No sources are built in yet.\n"
          : sources
              .map(
                (s) =>
                  `${s.id}  ${s.platforms.join(", ")}${s.description ? `  ${s.description}` : ""}\n`,
              )
              .join(""),
      );
      return out.end();
    }
    if (command === "check") {
      if (args.length !== 1)
        throw usageError(
          "whatfrees check takes one path.",
          "Pass the path: whatfrees check <path>.",
        );
      const result = await check(args[0]!);
      const passed = result.deletable && (required === undefined || result.verdict === required);
      out.set(result);
      out.write(`${result.evidence.map(stop).join(" ")}\n`);
      return out.end({
        status: passed ? "ok" : "failed",
        summary: `${quote(result.path)} is ${result.verdict}: ${passed ? "deletable" : "don't delete it"}`,
      });
    }
    throw usageError(
      `Unknown command ${command}.`,
      "Run whatfrees, whatfrees sources or whatfrees check <path>.",
    );
  } catch (error) {
    return out.fail(error);
  }
}
