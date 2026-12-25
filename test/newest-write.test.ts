import {
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createSweeper } from "../src/sources/newest-write.ts";

const day = 24 * 60 * 60 * 1000;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sweep-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("createSweeper", () => {
  it("finds the newest change under the paths it is given, without following links", async () => {
    mkdirSync(join(dir, "a/b"), { recursive: true });
    const written = new Date(Date.now() - 3 * day);
    written.setMilliseconds(0);
    writeFileSync(join(dir, "a/b/file"), "x");
    // A link to somewhere newer counts with its own time, not its target's.
    symlinkSync(tmpdir(), join(dir, "a/link"));
    lutimesSync(join(dir, "a/link"), written, written);
    for (const path of ["a/b/file", "a/b", "a"]) utimesSync(join(dir, path), written, written);
    const sweeper = createSweeper(performance.now() + 10_000, new AbortController().signal);
    try {
      const { latest, complete } = await sweeper.sweep([join(dir, "a")], -Infinity, Infinity);
      expect(complete).toBe(true);
      expect(latest).toBe(written.getTime());
    } finally {
      sweeper.close();
    }
  });

  it("stops at the first change newer than `recent`", async () => {
    mkdirSync(join(dir, "a"));
    writeFileSync(join(dir, "a/file"), "x");
    const sweeper = createSweeper(performance.now() + 10_000, new AbortController().signal);
    try {
      const { latest } = await sweeper.sweep([dir], -Infinity, Date.now() - day);
      expect(latest).toBeGreaterThan(Date.now() - day);
    } finally {
      sweeper.close();
    }
  });

  it("reports a walk it had no time for as incomplete, and starts no thread", async () => {
    const sweeper = createSweeper(performance.now() - 1, new AbortController().signal);
    expect(await sweeper.sweep([dir], 5, Infinity)).toEqual({ latest: 5, complete: false });
  });

  it("reports an unreadable path as incomplete", async () => {
    const sweeper = createSweeper(performance.now() + 10_000, new AbortController().signal);
    try {
      const walked = await sweeper.sweep([join(dir, "missing")], -Infinity, Infinity);
      expect(walked.complete).toBe(false);
    } finally {
      sweeper.close();
    }
  });
});
