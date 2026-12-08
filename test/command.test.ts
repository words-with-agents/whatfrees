import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vite-plus/test";
import { ALLOWED_COMMANDS, isAllowed, quote } from "../src/sources.ts";
import { shellCommand } from "../src/command.ts";

const awkward = [
  "plain",
  "with space",
  "it's",
  "$(touch pwned)",
  "`id`",
  "a;b&&c|d",
  "~/home",
  "*",
  "new\nline",
  "-rf",
  "",
  "'''",
  "back\\slash",
];

describe("quote", () => {
  it("gives a POSIX shell back every word exactly", () => {
    const line = awkward.map(quote).join(" ");
    const out = execFileSync("sh", ["-c", `printf '%s\\0' ${line}`], { encoding: "utf8" });
    expect(out.split("\0").slice(0, -1)).toEqual(awkward);
  });

  it("leaves plain words bare", () => {
    expect(quote("/home/me/.cache/pnpm")).toBe("/home/me/.cache/pnpm");
    expect(quote("--force")).toBe("--force");
  });
});

describe("the allow-list", () => {
  // A new verb is a choice someone makes on purpose: update this list in the same change.
  it("holds only known verbs", () => {
    const verbs = new Set(ALLOWED_COMMANDS.map((c) => c.split(" ").slice(0, 2).join(" ")));
    expect([...verbs].sort()).toEqual([
      "avdmanager delete",
      "brew cleanup",
      "bun pm",
      "cargo cache",
      "docker --config",
      "docker --host",
      "docker builder",
      "docker container",
      "docker image",
      "docker volume",
      "env ANDROID_AVD_HOME=<path>",
      "env CCACHE_DIR=<path>",
      "env GOCACHE=<path>",
      "env GOMODCACHE=<path>",
      "git -C",
      "go clean",
      "hf cache",
      "ls -l",
      "make -C",
      "npm cache",
      "npx playwright",
      "ollama rm",
      "pip cache",
      "pnpm store",
      "podman builder",
      "podman container",
      "podman image",
      "podman volume",
      "rm -rf",
      "sdkmanager --uninstall",
      "uv cache",
      "whatfrees check",
      "xcrun simctl",
      "yarn cache",
    ]);
  });

  it("allows rm -rf only on one absolute, normalized path after --", () => {
    expect(isAllowed(["rm", "-rf", "--", "/home/me/.t3/worktrees/old"])).toBe(true);
    for (const argv of [
      ["rm", "-rf", "--", "/"],
      ["rm", "-rf", "--", "relative/dir"],
      ["rm", "-rf", "--", "/home/me/../../etc"],
      ["rm", "-rf", "--", "/home/me/"],
      ["rm", "-rf", "/home/me/x"],
      ["rm", "-rf", "--", "/a", "/b"],
    ])
      expect(isAllowed(argv), argv.join(" ")).toBe(false);
  });

  it("allows a name, never an option, where a pattern takes one", () => {
    expect(isAllowed(["docker", "volume", "rm", "pg-data"])).toBe(true);
    expect(isAllowed(["docker", "volume", "rm", "--force"])).toBe(false);
  });

  it("allows asking pnpm which store it uses", () => {
    expect(shellCommand(["pnpm", "store", "path"])).toBe("pnpm store path");
  });

  it("allows only the intended Docker commands under a pinned endpoint", () => {
    const host = ["docker", "--host", "unix:///run/docker.sock"];
    expect(isAllowed([...host, "image", "rm", "app:1"])).toBe(true);
    expect(isAllowed([...host, "image", "rm", "--force"])).toBe(false);
    expect(isAllowed([...host, "image", "prune", "-a"])).toBe(false);
    expect(isAllowed([...host, "image", "prune", "-a", "-f"])).toBe(false);
    expect(isAllowed([...host, "builder", "prune", "-a"])).toBe(true);
    expect(isAllowed([...host, "builder", "prune", "-a", "-f"])).toBe(true);
    expect(isAllowed([...host, "container", "prune", "-f"])).toBe(false);
    expect(isAllowed([...host, "system", "prune", "-a", "-f"])).toBe(false);
    const context = ["docker", "--config", "/home/me/.docker", "--context", "desktop"];
    expect(isAllowed([...context, "container", "prune"])).toBe(true);
  });

  it("refuses to print a command outside it", () => {
    expect(() => shellCommand(["curl", "https://example.com"])).toThrow(/doesn't print/);
    expect(shellCommand(["git", "-C", "/repo", "worktree", "remove", "/repo wt"])).toBe(
      "git -C /repo worktree remove '/repo wt'",
    );
  });

  it("chains a re-check before a removal of the same path, with && unquoted", () => {
    const path = "/home/me/.t3/worktrees/p/it's";
    expect(
      shellCommand([
        "whatfrees",
        "check",
        "--require=safe",
        path,
        "&&",
        "git",
        "-C",
        "/repo",
        "worktree",
        "remove",
        path,
      ]),
    ).toBe(
      `whatfrees check --require=safe ${quote(path)} && git -C /repo worktree remove ${quote(path)}`,
    );
    for (const verdict of ["safe", "orphan"]) {
      const guard = ["whatfrees", "check", `--require=${verdict}`, "/a"] as const;
      expect(shellCommand([...guard, "&&", "rm", "-rf", "--", "/a"])).toBe(
        `whatfrees check --require=${verdict} /a && rm -rf -- /a`,
      );
      expect(isAllowed([...guard, "&&", "rm", "-rf", "--", "/b"])).toBe(false);
      expect(isAllowed([...guard, ";", "rm", "-rf", "--", "/a"])).toBe(false);
    }
    expect(isAllowed(["whatfrees", "check", "/a", "&&", "rm", "-rf", "--", "/a"])).toBe(false);
    expect(isAllowed(["docker", "volume", "rm", "&&"])).toBe(true);
    expect(shellCommand(["docker", "volume", "rm", "&&"])).toBe("docker volume rm '&&'");
  });

  it("validates paths inside flags and environment assignments", () => {
    expect(shellCommand(["env", "GOCACHE=/home/me/go cache", "go", "clean", "-cache"])).toBe(
      "env 'GOCACHE=/home/me/go cache' go clean -cache",
    );
    expect(isAllowed(["env", "GOCACHE=/", "go", "clean", "-cache"])).toBe(false);
    expect(isAllowed(["env", "CCACHE_DIR=/home/me/.ccache", "ccache", "-C"])).toBe(true);
    expect(isAllowed(["env", "CCACHE_DIR=.ccache", "ccache", "-C"])).toBe(false);
    expect(isAllowed(["make", "-C", "/home/me/linux", "clean"])).toBe(true);
    expect(isAllowed(["make", "-C", "/home/me/linux", "mrproper"])).toBe(false);
    expect(
      isAllowed(["sdkmanager", "--uninstall", "platforms;android-34", "--sdk_root=relative"]),
    ).toBe(false);
  });
});
