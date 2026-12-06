// Checks by hand every worktree a whatfrees report calls `safe`, with git and the process table
// instead of whatfrees' own code: nothing changed or untracked, no stash made on its HEAD or branch,
// HEAD on a remote branch, and no process working inside it. Prints each failure and a summary, and
// exits 1 when any check fails.
// Usage: node bench/verify-safe.mjs report.json   (or the report on stdin: whatfrees --json | node bench/verify-safe.mjs)
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join, sep } from "node:path";

const report = JSON.parse(readFileSync(process.argv[2] ?? 0, "utf8"));
const safe = report.entries.filter(
  (entry) => entry.source === "worktrees" && entry.verdict === "safe" && entry.path,
);

const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" };
const git = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, "-c", "core.fsmonitor=false", ...args], {
    env,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });

/** Every running process's working directory. */
function cwds() {
  if (process.platform === "linux") {
    const out = [];
    for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name)))
      try {
        out.push({ pid, cwd: readlinkSync(join("/proc", pid, "cwd")) });
      } catch {
        // Gone, or another user's process: it can't hold this user's worktree open anyway.
      }
    return out;
  }
  const lines = execFileSync("lsof", ["-a", "-d", "cwd", "-Fpn"], { encoding: "utf8" }).split("\n");
  const out = [];
  let pid;
  for (const line of lines) {
    if (line.startsWith("p")) pid = line.slice(1);
    else if (line.startsWith("n")) out.push({ pid, cwd: line.slice(1) });
  }
  return out;
}

const processes = cwds();
const failures = [];
for (const { path } of safe) {
  const fail = (why) => failures.push(`${path}: ${why}`);
  try {
    const changed = git(path, "status", "--porcelain", "--untracked-files=normal");
    if (changed.trim() !== "")
      fail(`git status lists ${changed.trim().split("\n").length} changes`);
    const head = git(path, "rev-parse", "HEAD").trim();
    const branch = git(path, "rev-parse", "--abbrev-ref", "HEAD").trim();
    // The stash is shared by every worktree of a repository; one made here sits on HEAD or names the branch.
    const stashes = git(path, "stash", "list", "--format=%P%x09%gs")
      .split("\n")
      .filter(Boolean)
      .filter((line) => {
        const [parents, subject] = line.split("\t");
        return (
          parents.split(" ")[0] === head ||
          subject.startsWith(`WIP on ${branch}:`) ||
          subject.startsWith(`On ${branch}:`)
        );
      });
    if (stashes.length > 0) fail(`${stashes.length} stash entries made on it`);
    if (git(path, "branch", "-r", "--contains", head).trim() === "")
      fail(`HEAD ${head.slice(0, 12)} is on no remote branch`);
  } catch (error) {
    fail(`git failed: ${String(error.message).split("\n")[0]}`);
  }
  const inside = processes.filter(({ cwd }) => cwd === path || cwd.startsWith(path + sep));
  if (inside.length > 0)
    fail(`processes work inside it: ${inside.map(({ pid }) => pid).join(", ")}`);
}

for (const line of failures) console.log(`FAIL ${line}`);
console.log(`${safe.length} safe worktrees checked, ${failures.length} failures`);
process.exitCode = failures.length > 0 ? 1 : 0;
