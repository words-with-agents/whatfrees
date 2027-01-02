// The temp folders: what sat untouched for days is offered, what a program may still use is not.
import { spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { defineSource, runSources } from "../src/sources.ts";
import { ageRule, tmp } from "../src/sources/tmp.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "whatfrees-tmp-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const DAY = 24 * 60 * 60;
let temp: string;
let counter = 0;
beforeEach(() => {
  temp = join(base, `temp${counter++}`);
  mkdirSync(temp);
});

/** Sets the mtime of each path to `days` back. */
function age(days: number, ...paths: string[]): void {
  const time = Date.now() / 1000 - days * DAY;
  for (const path of paths) utimesSync(path, time, time);
}

/** A folder holding one file, both `days` old. */
function folder(name: string, days: number): string {
  const dir = join(temp, name);
  mkdirSync(dir);
  writeFileSync(join(dir, "file"), "x".repeat(1024));
  age(days, join(dir, "file"), dir);
  return dir;
}

/** What the source offers under this test's temp folder; the machine's own /tmp is left out. */
async function offered(env: Record<string, string> = { TMPDIR: temp }) {
  const entries = await tmp.entries({
    platform: process.platform === "darwin" ? "darwin" : "linux",
    home: base,
    env,
    roots: [],
    signal: new AbortController().signal,
  });
  return entries
    .filter((entry) => entry.path?.startsWith(`${temp}/`))
    .sort((a, b) => a.path!.localeCompare(b.path!));
}

describe("tmp", () => {
  it("offers folders and files untouched for three days, with the command to delete them", async () => {
    const old = folder("pr-base", 5);
    const file = join(temp, "archive.tgz");
    writeFileSync(file, "x".repeat(2048));
    age(9, file);
    folder("fresh", 1);
    expect(await offered()).toMatchObject([
      {
        what: "Old temp file",
        path: file,
        verdict: "ask",
        command: ["rm", "-rf", "--", file],
      },
      {
        what: "Old temp folder",
        path: old,
        verdict: "ask",
        command: ["rm", "-rf", "--", old],
        evidence: [
          "Untouched for 5 days; no process works in it.",
          "Some tools keep state in the temp folder, so look at it before you delete it.",
        ],
      },
    ]);
  });

  it("leaves a folder alone when a child changed more recently than it", async () => {
    const dir = folder("rebuilt", 10);
    const child = join(dir, "new");
    writeFileSync(child, "x");
    age(10, dir);
    expect(await offered()).toEqual([]);
    age(4, child);
    age(10, dir);
    expect(await offered()).toHaveLength(1);
  });

  it("skips scanning children of folders whose own mtime is already recent", async () => {
    const dir = folder("fresh-dir", 1);
    writeFileSync(join(dir, "old-child"), "x");
    age(10, join(dir, "old-child"));
    age(1, dir);
    expect(await offered()).toEqual([]);
  });

  it("leaves a folder alone when a process works in it", async () => {
    const busy = folder("busy", 8);
    folder("idle", 8);
    const child = spawn("sleep", ["30"], { cwd: busy, stdio: "ignore" });
    try {
      await new Promise((resolve) => child.once("spawn", resolve));
      expect((await offered()).map((entry) => entry.path)).toEqual([join(temp, "idle")]);
    } finally {
      child.kill();
    }
  });

  it("skips what programs keep running there, sockets and links", async () => {
    for (const name of [
      "tmux-1000",
      "ssh-abc",
      "systemd-private-1-x",
      "claude-1000",
      "node-compile-cache",
      ".X11-unix",
    ])
      folder(name, 30);
    const socket = join(temp, "agent.sock");
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    try {
      age(30, socket);
      const target = folder("target", 30);
      symlinkSync(target, join(temp, "link"));
      expect((await offered()).map((entry) => entry.path)).toEqual([target]);
    } finally {
      server.close();
    }
  });

  it("names entries by the real path of a TMPDIR that is a link", async () => {
    folder("once", 6);
    const alias = join(base, "alias");
    symlinkSync(temp, alias);
    expect((await offered({ TMPDIR: alias })).map((entry) => entry.path)).toEqual([
      join(temp, "once"),
    ]);
  });
});

describe("the /tmp age rule", () => {
  /** Rules folders holding `rules`, by folder and file name. */
  function rules(files: Record<string, string>): string[] {
    const dirs = ["etc", "usr"].map((dir) => join(temp, "rules", dir));
    for (const dir of dirs) mkdirSync(dir, { recursive: true });
    for (const [path, text] of Object.entries(files))
      writeFileSync(join(temp, "rules", path), text);
    return dirs;
  }

  /** The rule's entry, with every file in the temp folder counted as another user's. */
  async function rule(dirs: string[], folder: string, now = Date.now() + 4 * DAY * 1000) {
    const found = () =>
      ageRule({
        dirs,
        folder,
        uid: process.getuid!() + 1,
        now,
        stop: () => false,
      });
    const run = await runSources(
      [
        defineSource({
          id: "tmp",
          platforms: ["linux"],
          detect: () => true,
          entries: async () => [await found()].filter((entry) => entry !== undefined),
        }),
      ],
      { budgetMs: Infinity, platform: "linux", home: base, env: {}, workers: 0 },
    );
    return { found: await found(), entries: run.entries };
  }

  it.skipIf(process.platform !== "linux")(
    "offers the age rule when no rule ages /tmp",
    async () => {
      const folder = join(temp, "shared");
      mkdirSync(folder);
      const runner = join(folder, "pr-runner");
      mkdirSync(runner);
      writeFileSync(join(runner, "big"), "x".repeat(64 * 1024));
      age(20, join(runner, "big"), runner);
      const old = join(folder, "old");
      const excluded = join(folder, "excluded-file");
      writeFileSync(old, "x".repeat(64 * 1024));
      writeFileSync(excluded, "x".repeat(32 * 1024));
      age(20, old, excluded);
      const dirs = rules({
        "usr/tmp.conf": "D /tmp 1777 root root 30d\n",
        "etc/tmp-age.conf": "D! /tmp 1777 root root 1d\n",
        "etc/exclusions.conf": "x /tmp/excluded-*\n",
      });
      expect((await rule(dirs, folder, Date.now())).found).toBeUndefined();
      const { found, entries } = await rule(dirs, folder);
      expect(found).toMatchObject({
        key: "age-rule",
        verdict: "ask",
        bytes: { frees: 64 * 1024, precision: "estimate" },
        evidence: expect.arrayContaining([
          "The systemd-tmpfiles rule for /tmp deletes entries after 30 days.",
        ]),
      });
      const [entry] = entries;
      expect(entry?.command).toMatch(
        /^sudo install -m 644 -- \/\S+\/tmpfiles\/whatfrees-tmp\.conf \/etc\/tmpfiles\.d\/00-whatfrees-tmp\.conf && sudo systemd-tmpfiles --clean --prefix=\/tmp$/,
      );
      expect(entry?.bytes).toMatchObject({ frees: 64 * 1024, precision: "estimate" });
    },
  );

  it("keeps quiet when a rule ages /tmp at 3 days", async () => {
    const folder = join(temp, "shared");
    mkdirSync(folder);
    age(20, folder);
    const old = join(folder, "old");
    writeFileSync(old, "x");
    age(20, old);
    // tmp-age.conf sorts before tmp.conf, so its line wins; one of the same name in etc/ overrides usr/.
    const dirs = rules({
      "usr/tmp.conf": "D /tmp 1777 root root 30d\n",
      "usr/tmp-age.conf": "q /tmp 1777 root root 30d\n",
      "etc/tmp-age.conf": "# aged\nq /tmp 1777 root root 3d\n",
    });
    expect((await rule(dirs, folder)).found).toBeUndefined();
    writeFileSync(join(temp, "rules/etc/tmp-age.conf"), "q /tmp 1777 root root 1w\n");
    expect((await rule(dirs, folder)).found).toMatchObject({ key: "age-rule" });
    // 00-local.conf sorts before the rule whatfrees installs, so systemd keeps its 30 days.
    writeFileSync(join(temp, "rules/etc/00-local.conf"), 'q "/tmp" 1777 root root 30d\n');
    expect((await rule(dirs, folder)).found).toBeUndefined();
  });
});
