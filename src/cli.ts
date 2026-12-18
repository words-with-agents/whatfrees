#!/usr/bin/env node
// `--version` answers before anything else loads, so it stays fast; every other run imports the rest.
import { existsSync, readFileSync } from "node:fs";

const argv = process.argv.slice(2);

if (argv.length === 1 && argv[0] === "--version") {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  };
  console.log(pkg.version);
} else {
  const { main } = await import("./main.ts");
  const code = await main(argv);
  // A read the deadline let go may still wait on a slow disk, and `process.exit` joins the thread
  // it runs on: a stalled mount held exits for as long as it stalled. The answer is out once stdout
  // has taken it, so a shell that only exits takes this process's place, which waits for no thread.
  // An image without `/bin/sh` keeps the wait: a failed `execve` aborts the process, code lost.
  process.stdout.write("", () => {
    if (existsSync("/bin/sh")) process.execve?.("/bin/sh", ["sh", "-c", `exit ${code}`]);
    process.exit(code);
  });
}
