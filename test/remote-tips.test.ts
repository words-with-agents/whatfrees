// remoteTips must list exactly the commits `git for-each-ref refs/remotes/` lists, or give up.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vite-plus/test";
import { remoteTips } from "../src/sources/remote-tips.ts";

const read = vi.hoisted(() => [] as string[]);
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = ((path: string, ...rest: unknown[]) => {
    read.push(String(path));
    return (original.readFile as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof original.readFile;
  return { ...original, readFile };
});

const base = mkdtempSync(join(realpathSync(tmpdir()), "whatfrees-tips-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const env = {
  PATH: process.env.PATH,
  HOME: base,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], {
    env,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });

let count = 0;
/** A repository with five commits; `commits` are their ids. */
function repository(format = "sha1") {
  const dir = join(base, `r${count++}`);
  execFileSync("git", ["init", "-q", "-b", "main", `--object-format=${format}`, dir], { env });
  const commits: string[] = [];
  for (let i = 0; i < 5; i++) {
    git(dir, "commit", "-q", "--allow-empty", "-m", String(i));
    commits.push(git(dir, "rev-parse", "HEAD").trim());
  }
  return { dir, common: join(dir, ".git"), commits };
}

const listed = (dir: string) =>
  new Set(
    git(dir, "for-each-ref", "--format=%(objectname)", "refs/remotes/").split("\n").filter(Boolean),
  );
const tips = (common: string, until = Infinity) => remoteTips(common, env, until);
const same = async (r: { dir: string; common: string }) => {
  const got = await tips(r.common);
  expect(got && [...got].sort()).toEqual([...listed(r.dir)].sort());
};
const loose = (r: { common: string }, name: string, text: string) => {
  const file = join(r.common, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};

describe("remoteTips", () => {
  it("lists loose and packed refs, a loose one overriding a packed one", async () => {
    const r = repository();
    git(r.dir, "update-ref", "refs/remotes/origin/a", r.commits[0]!);
    git(r.dir, "update-ref", "refs/remotes/origin/b", r.commits[1]!);
    git(r.dir, "update-ref", "refs/remotes/up/c", r.commits[2]!);
    git(r.dir, "pack-refs", "--all");
    git(r.dir, "update-ref", "refs/remotes/origin/a", r.commits[3]!);
    git(r.dir, "update-ref", "refs/remotes/origin/new", r.commits[4]!);
    await same(r);
    const got = (await tips(r.common))!;
    expect(got.has(r.commits[0]!)).toBe(false);
    expect(got.has(r.commits[3]!)).toBe(true);
  });

  it("reads the loose refs before packed-refs, as git does", async () => {
    // A ref packed and pruned between the two reads is in one of them only in this order.
    const r = repository();
    git(r.dir, "update-ref", "refs/remotes/origin/a", r.commits[0]!);
    git(r.dir, "pack-refs", "--all");
    git(r.dir, "update-ref", "refs/remotes/origin/b", r.commits[1]!);
    read.length = 0;
    await tips(r.common);
    const order = read.map((path) => path.slice(r.common.length + 1));
    expect(order.indexOf("refs/remotes/origin/b")).toBeGreaterThan(-1);
    expect(order.indexOf("refs/remotes/origin/b")).toBeLessThan(order.indexOf("packed-refs"));
  });

  it("lists nothing for a repository without remotes", async () => {
    const r = repository();
    expect(await tips(r.common)).toEqual(new Set());
  });

  it("skips what git skips without a word", async () => {
    const r = repository();
    git(r.dir, "update-ref", "refs/remotes/origin/a", r.commits[0]!);
    loose(r, "refs/remotes/origin/b.lock", `${r.commits[1]}\n`);
    loose(r, "refs/remotes/origin/.hidden", `${r.commits[2]}\n`);
    loose(r, "refs/remotes/.dir/x", `${r.commits[3]}\n`);
    loose(r, "refs/remotes/dir.lock/x", `${r.commits[4]}\n`);
    mkdirSync(join(r.common, "refs", "remotes", "empty"));
    await same(r);
    expect((await tips(r.common))!.size).toBe(1);
  });

  it("follows a symbolic ref only as far as its own entry, as git lists it", async () => {
    const r = repository();
    git(r.dir, "update-ref", "refs/remotes/origin/main", r.commits[0]!);
    git(r.dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git(r.dir, "symbolic-ref", "refs/remotes/origin/gone", "refs/remotes/origin/nope");
    await same(r);
    // The loose symbolic ref hides a packed ref of its name.
    git(r.dir, "update-ref", "refs/remotes/origin/hidden", r.commits[1]!);
    git(r.dir, "pack-refs", "--all");
    git(r.dir, "symbolic-ref", "refs/remotes/origin/hidden", "refs/remotes/origin/main");
    await same(r);
  });

  it("gives up on a symbolic ref that points out of refs/remotes", async () => {
    const r = repository();
    git(r.dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/heads/main");
    expect([...listed(r.dir)]).toEqual([r.commits[4]]);
    expect(await tips(r.common)).toBeUndefined();
  });

  it.each([
    ["garbage", () => "not a ref\n"],
    ["an empty file", () => ""],
    ["a null id", () => `${"0".repeat(40)}\n`],
    ["an id with a tail", (id: string) => `${id} extra\n`],
    ["an uppercase id", (id: string) => `${id.toUpperCase()}\n`],
  ])("gives up on a loose ref with %s, which git warns about or reads oddly", async (_, text) => {
    const r = repository();
    git(r.dir, "update-ref", "refs/remotes/origin/a", r.commits[0]!);
    loose(r, "refs/remotes/origin/odd", text(r.commits[1]!));
    expect(await tips(r.common)).toBeUndefined();
  });

  it.each(["a~b", "a b", "a..b", "a.", "é", "a:b"])(
    "gives up on the ref name %j, which git may drop with a warning",
    async (name) => {
      const r = repository();
      loose(r, `refs/remotes/origin/${name}`, `${r.commits[0]}\n`);
      expect(await tips(r.common)).toBeUndefined();
    },
  );

  it("lists a ref whose object is missing, as git does", async () => {
    const r = repository();
    loose(r, "refs/remotes/origin/lost", `${"1".repeat(40)}\n`);
    await same(r);
    expect((await tips(r.common))!.has("1".repeat(40))).toBe(true);
  });

  it("lists a ref to a tag object, not its commit", async () => {
    const r = repository();
    git(r.dir, "tag", "-a", "-m", "t", "tag", r.commits[0]!);
    git(r.dir, "update-ref", "refs/remotes/origin/tag", git(r.dir, "rev-parse", "tag").trim());
    await same(r);
  });

  it("reads SHA-256 repositories and refuses SHA-1 ids in them", async () => {
    const r = repository("sha256");
    git(r.dir, "update-ref", "refs/remotes/origin/a", r.commits[0]!);
    git(r.dir, "update-ref", "refs/remotes/origin/b", r.commits[1]!);
    git(r.dir, "pack-refs", "--all");
    git(r.dir, "update-ref", "refs/remotes/origin/c", r.commits[2]!);
    await same(r);
    expect(r.commits[0]).toHaveLength(64);
    loose(r, "refs/remotes/origin/d", `${"1".repeat(40)}\n`);
    expect(await tips(r.common)).toBeUndefined();
  });

  it("gives up on a reftable repository", async () => {
    const r = repository();
    git(r.dir, "update-ref", "refs/remotes/origin/a", r.commits[0]!);
    writeFileSync(
      join(r.common, "config"),
      `${readFileSync(join(r.common, "config"), "utf8")}[extensions]\n\trefStorage = reftable\n`,
    );
    expect(await tips(r.common)).toBeUndefined();
  });

  it("gives up on a malformed or misdeclared packed-refs", async () => {
    const r = repository();
    git(r.dir, "update-ref", "refs/remotes/origin/a", r.commits[0]!);
    git(r.dir, "update-ref", "refs/remotes/origin/b", r.commits[1]!);
    git(r.dir, "pack-refs", "--all");
    const file = join(r.common, "packed-refs");
    const good = readFileSync(file, "utf8");
    await same(r);
    for (const bad of [
      `${good}bogus line\n`,
      good.trimEnd(),
      `${good}${"0".repeat(40)} refs/remotes/origin/z\n`,
      // Declared sorted, and not: git's prefix search may skip refs.
      good
        .split("\n")
        .reverse()
        .filter(Boolean)
        .join("\n")
        .replace(/^(.*)\n(# .*)$/s, "$2\n$1") + "\n",
      `^${r.commits[0]}\n${good}`,
    ]) {
      writeFileSync(file, bad);
      expect(await tips(r.common)).toBeUndefined();
    }
  });

  it("rejects a repeated packed-refs header", async () => {
    const common = mkdtempSync(join(base, "header-"));
    writeFileSync(join(common, "config"), "");
    const header = "# pack-refs with: sorted \n";
    writeFileSync(
      join(common, "packed-refs"),
      `${header}${header}${"a".repeat(40)} refs/remotes/a\n`,
    );
    expect(await tips(common)).toBeUndefined();
  });

  it("stops starting reads after fallback", async () => {
    const r = { common: mkdtempSync(join(base, "queue-")) };
    const next = { common: mkdtempSync(join(base, "next-")) };
    const id = "a".repeat(40);
    for (const repo of [r, next]) writeFileSync(join(repo.common, "config"), "");
    for (let i = 0; i < 128; i++) loose(r, `refs/remotes/origin/r${i}`, id);
    loose(r, "refs/remotes/origin/odd name", id);
    loose(next, "refs/remotes/origin/main", id);
    const started = () => read.filter((path) => path.startsWith(r.common + "/")).length;
    expect(await tips(r.common)).toBeUndefined();
    const before = started();
    // A second repository's loose ref goes through the same queue.
    expect(await tips(next.common)).toEqual(new Set([id]));
    expect(started()).toBe(before);
  });

  it("ignores namespaced refs, which are not under refs/remotes/", async () => {
    const r = repository();
    git(r.dir, "update-ref", "refs/remotes/origin/a", r.commits[0]!);
    git(r.dir, "update-ref", "refs/namespaces/ns/refs/remotes/origin/b", r.commits[1]!);
    git(r.dir, "update-ref", "refs/heads/x", r.commits[2]!);
    git(r.dir, "pack-refs", "--all");
    git(r.dir, "update-ref", "refs/namespaces/ns/refs/remotes/origin/c", r.commits[3]!);
    await same(r);
    expect((await tips(r.common))!.size).toBe(1);
  });

  it("reads the shared refs of a repository with linked worktrees", async () => {
    const r = repository();
    git(r.dir, "update-ref", "refs/remotes/origin/a", r.commits[0]!);
    const linked = join(base, `linked${count++}`);
    git(r.dir, "worktree", "add", "-q", "--detach", linked, r.commits[1]!);
    git(linked, "update-ref", "refs/remotes/origin/b", r.commits[2]!);
    const common = realpathSync(
      git(linked, "rev-parse", "--path-format=absolute", "--git-common-dir").trim(),
    );
    expect(common).toBe(r.common);
    const got = await tips(common);
    expect(got && [...got].sort()).toEqual([...listed(linked)].sort());
  });

  it("gives up on a symlinked refs/remotes or ref, which git follows its own way", async () => {
    const r = repository();
    git(r.dir, "update-ref", "refs/remotes/origin/a", r.commits[0]!);
    symlinkSync("a", join(r.common, "refs", "remotes", "origin", "link"));
    expect(await tips(r.common)).toBeUndefined();
    rmSync(join(r.common, "refs", "remotes", "origin", "link"));
    renameSync(join(r.common, "refs", "remotes"), join(r.common, "refs", "real"));
    symlinkSync("real", join(r.common, "refs", "remotes"));
    expect(await tips(r.common)).toBeUndefined();
  });

  it.skipIf(process.getuid?.() === 0)("gives up on an unreadable ref", async () => {
    const r = repository();
    git(r.dir, "update-ref", "refs/remotes/origin/a", r.commits[0]!);
    const file = join(r.common, "refs", "remotes", "origin", "a");
    chmodSync(file, 0o000);
    try {
      expect(await tips(r.common)).toBeUndefined();
    } finally {
      chmodSync(file, 0o644);
    }
  });

  it("gives up when GIT_DIR points git elsewhere, or the deadline has passed", async () => {
    const r = repository();
    git(r.dir, "update-ref", "refs/remotes/origin/a", r.commits[0]!);
    expect(await remoteTips(r.common, { ...env, GIT_DIR: "/elsewhere" }, Infinity)).toBeUndefined();
    expect(await tips(r.common, performance.now() - 1)).toBeUndefined();
  });

  it("agrees with git over random sequences of ref changes", async () => {
    let seed = 12345;
    const random = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n);
    for (let round = 0; round < 6; round++) {
      const r = repository(round % 4 === 3 ? "sha256" : "sha1");
      const names = [
        "origin/a",
        "origin/b",
        "origin/feat/x",
        "origin/feat/y",
        "up/a",
        "up/z",
        "o/p/q",
      ];
      for (let step = 0; step < 12; step++) {
        const name = `refs/remotes/${names[random(names.length)]}`;
        const op = random(7);
        try {
          if (op < 3) git(r.dir, "update-ref", name, r.commits[random(5)]!);
          else if (op === 3) git(r.dir, "update-ref", "-d", name);
          else if (op === 4) git(r.dir, "pack-refs", "--all", ...(random(2) ? ["--prune"] : []));
          else if (op === 5)
            git(
              r.dir,
              "symbolic-ref",
              `${name}-head`,
              `refs/remotes/${names[random(names.length)]}`,
            );
          else git(r.dir, "update-ref", "refs/heads/other", r.commits[random(5)]!);
        } catch {
          // A name that clashes with a folder or file of another ref: git said no, nothing changed.
        }
        await same(r);
      }
    }
  }, 30_000);
});
