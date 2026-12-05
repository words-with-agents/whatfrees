#!/usr/bin/env node
// `--version` answers before anything else loads, so it stays fast; every other run imports the rest.
import { readFileSync } from "node:fs";

const argv = process.argv.slice(2);

if (argv.length === 1 && argv[0] === "--version") {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  };
  console.log(pkg.version);
} else {
  const { main } = await import("./main.ts");
  process.exitCode = await main(argv);
  // A walker thread or git the deadline let go may still wait on a slow disk. The answer is out, so
  // the process ends once stdout has taken it instead of waiting for them.
  process.stdout.write("", () => process.exit());
}
