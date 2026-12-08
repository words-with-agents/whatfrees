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
import { tmp } from "../src/sources/tmp.ts";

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
    for (const name of ["tmux-1000", "ssh-abc", "systemd-private-1-x", "claude-1000", ".X11-unix"])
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
