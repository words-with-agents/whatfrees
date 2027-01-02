// Needs `pnpm build` first: it runs the built bin as an agent would.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vite-plus/test";
import type { CheckResult, Report } from "../src/schema.ts";
import { emptyMachine } from "./fixture.ts";

const cli = join(import.meta.dirname, "../dist/cli.mjs");
const home = mkdtempSync(join(realpathSync(tmpdir()), "whatfrees-cli-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

function run(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env: emptyMachine(home),
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("exit codes", () => {
  it("is 0 when it prints a report", () => {
    expect(run("--format", "agent").status).toBe(0);
    expect(run("sources").status).toBe(0);
  });

  it.each([
    ["an unknown option", ["--bogus"]],
    ["a budget that isn't seconds", ["--budget", "soon"]],
    ["a negative budget", ["--budget", "-1"]],
    ["a size that isn't one", ["--min", "lots"]],
    ["an unknown source", ["--only", "nope"]],
    ["an empty source list", ["--only", ""]],
    ["a comma-only source list", ["--only", ","]],
    ["a scan flag on sources", ["sources", "--only", "npm"]],
    ["a scan flag on check", ["check", home, "--min", "10MB"]],
    ["--version on check", ["check", "--require=safe", home, "--version"]],
    ["an unknown command", ["clean"]],
    ["check without a path", ["check"]],
    ["a bad reader flag", ["--max-chars", "lots"]],
  ])("is 2 for %s", (_, args) => {
    const { status, stdout } = run(...args, "--format", "agent");
    expect(status, stdout).toBe(2);
    expect(stdout).toMatch(/failed/);
  });

  it("trims whitespace around commas in --only", () => {
    const { status, stdout } = run("--only", "npm, docker", "--budget", "0", "--json");
    expect(status, stdout).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ schema: "whatfrees/report@1" });
  });

  it("prints the version when --version is passed alongside reader flags", () => {
    const { status, stdout } = run("--version", "--format", "agent");
    expect(status, stdout).toBe(0);
    expect(stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("is 1 from check on a path that changed in the last day", () => {
    const { status, stdout } = run("check", home, "--json");
    expect(status).toBe(1);
    const result = JSON.parse(stdout) as CheckResult;
    expect(result, stdout).toMatchObject({
      schema: "whatfrees/check@1",
      path: home,
      verdict: "live",
      deletable: false,
    });
  });

  it("treats --version after -- as the path to check", () => {
    const { status, stdout } = run("--json", "check", "--", "--version");
    expect(status).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({
      schema: "whatfrees/check@1",
      path: join(process.cwd(), "--version"),
    });
  });
});

describe("output", () => {
  it("counts idle Docker build cache, and asks when the builder isn't pinned", () => {
    const { DOCKER_HOST: _, ...env } = emptyMachine(home) as Record<string, string | undefined>;
    env.DOCKER_CONFIG = join(home, "docker-config");
    env.DOCKER_CONTEXT = "box";
    writeFileSync(
      join(env.PATH!, "docker"),
      `#!/bin/sh
[ "$1 $2 $3 $4" = "--config $DOCKER_CONFIG --context box" ] || exit 1
echo '{"BuildCache":[{"Size":"100MB","InUse":"false","Shared":"false"}]}'
`,
      { mode: 0o755 },
    );
    const dockerReport = (...args: string[]) => {
      const { status, stdout, stderr } = spawnSync(
        process.execPath,
        [cli, "--only", "docker", "--no-cache", "--format", "agent", ...args],
        { encoding: "utf8", env },
      );
      expect(status, stderr).toBe(0);
      return stdout;
    };
    try {
      const report = dockerReport();
      expect(report).toMatch(/^Free now: 95 MB \(safe\)\. Ask first: 0 B\./m);
      expect(report).toContain("Totals include entries under --min and can overlap");
      expect(report).toMatch(/^Free now: 95 MB in 1 entry$/m);
      expect(report).toContain("To free 95 MB now, run:");
      expect(report).not.toContain("after the free-now commands");
      // Docker's bytes on macOS sit in a VM disk, so they are an upper bound there.
      const mac = process.platform === "darwin" ? "≤" : "";
      expect(report).toMatch(
        new RegExp(`^${mac}95 MB safe Idle, non-shared Docker build cache\\.`, "m"),
      );
      expect(report).toContain(
        `run: docker --config ${env.DOCKER_CONFIG} --context box builder prune -a -f`,
      );
      const hidden = dockerReport("--min", "1GB");
      expect(hidden).toMatch(/^Free now: 95 MB \(safe\)\. Ask first: 0 B\./m);
      expect(hidden).toContain("Totals include entries under --min and can overlap");
      expect(hidden).not.toContain("Idle, non-shared Docker build cache");
      expect(hidden).not.toContain("after the free-now commands");
      expect(hidden).not.toContain("now, run:");
      env.BUILDX_BUILDER = "other";
      expect(dockerReport()).toMatch(/^≤95 MB ask Idle, non-shared Docker build cache\./m);
      env.DOCKER_HOST = "tcp://10.0.0.2:2375";
      expect(dockerReport()).toContain(
        "skipped: docker (Docker runs on tcp://10.0.0.2:2375; its bytes aren't on this disk.)",
      );
    } finally {
      rmSync(join(env.PATH!, "docker"));
    }
  });

  it("prints what the entries don't explain", () => {
    const own = mkdtempSync(join(realpathSync(tmpdir()), "whatfrees-unexplained-"));
    try {
      mkdirSync(join(own, ".npm/_cacache"), { recursive: true });
      writeFileSync(join(own, ".npm/_cacache/blob"), "n".repeat(2 * 1024 ** 2));
      const spawn = (...args: string[]) => {
        const { status, stdout, stderr } = spawnSync(
          process.execPath,
          [cli, "--only", "npm", "--no-cache", ...args],
          {
            encoding: "utf8",
            env: emptyMachine(own),
          },
        );
        expect(status, stderr).toBe(0);
        return stdout;
      };
      const report = JSON.parse(spawn("--json")) as Report;
      expect(report.unexplained).toHaveLength(report.disk.length);
      const disk = report.unexplained.at(-1)!;
      expect(disk.explained).toBeGreaterThanOrEqual(2 * 1024 ** 2);
      expect(disk.bytes).toBe(Math.max(0, disk.used - disk.explained));
      const summaries = spawn("--format", "agent")
        .split("\n")
        .filter((line) => line.startsWith("whatfrees explains "));
      expect(summaries).toHaveLength(report.unexplained.length);
      for (const [index, space] of report.unexplained.entries()) {
        const summary = summaries[index]!;
        expect(summary).toMatch(
          /^whatfrees explains \d.* of the \d.* used on \/.*; \d.* it doesn't\./,
        );
        expect(summary).toContain(` used on ${space.path}; `);
        expect(summary).toMatch(space.partial ? /it doesn't\. Partial: .+\.$/ : /it doesn't\.$/);
      }
    } finally {
      rmSync(own, { recursive: true, force: true });
    }
  });

  it("prints the report document with --json", () => {
    const report = JSON.parse(run("--json").stdout) as Report;
    expect(report.schema).toBe("whatfrees/report@1");
    expect(report.budget.ms).toBe(5000);
  });

  it("leads an agent's view with the verdict, then the totals", () => {
    const lines = run("--format", "agent").stdout.split("\n");
    expect(lines[0]).toMatch(/^whatfrees: ok\./);
    expect(lines[1]).toMatch(/^Free now: 0 B \(safe\)\. Ask first: 0 B\. Unsaved work: 0 B\./);
  });

  it("prints a usage failure as JSON with --json", () => {
    const { status, stdout } = run("--budget", "soon", "--json");
    expect(status).toBe(2);
    expect(JSON.parse(stdout)).toMatchObject({
      schema: "whatfrees/report@1",
      status: "failed",
      error: { message: "--budget soon is not a number of seconds." },
    });
  });

  it("prints usage with --help", () => {
    const { status, stdout } = run("--help");
    expect(status).toBe(0);
    expect(stdout).toMatch(/^whatfrees: /);
    for (const name of ["report", "sources", "check", "map"]) {
      expect(stdout).toContain(`whatfrees/${name}@1`);
    }
  });
});
