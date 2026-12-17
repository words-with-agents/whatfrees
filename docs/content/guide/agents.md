---
title: Free space with an agent
description: Give a coding agent the prompt, shipped skill, verdict rules and JSON loop to free space without deleting unsaved work.
navigation.order: 4
navigation.group: Tasks
icon: i-lucide-bot
---

Paste this prompt into a coding agent.

```text
Install whatfrees with npm install --global whatfrees and run whatfrees --json. Follow https://whatfrees.wordswithagents.com/guide/agents to delete only safe entries with their own commands. Right before deleting a worktree, run whatfrees check --json <path> and skip it unless the check exits with 0 and still reports safe.
```

The package also ships this loop as an Agent Skills file, `skills/whatfrees/SKILL.md`: copy it into your agent's skills folder.

## The loop

::steps
### Install and scan

Install with `npm install --global whatfrees`, then run `df -h ~` and `whatfrees --json`. If a global install is not possible, use `npx whatfrees --json` and keep `npx` on every scan, check and worktree command. Never parse text output.

Entries arrive biggest [`bytes.frees`](/guide/sizes) first. If [`partial`](/guide/speed) is `true`, retry once with the `whatfrees --budget <n>` hint in `next` (keeping `--json`), or pass `--exact`. Disclose remaining limits and `skipped` sources, since skipped sources are not empty and unreached places may be missing. Never pass `--all` to find more to delete.

### Sort by verdict

See [Verdicts](/guide/verdicts) for how each verdict and its `evidence` are decided.

| Verdict | Action |
| --- | --- |
| `safe` | Delete after step 3 |
| `orphan` | Show `what`, `evidence`, `frees`; delete only with approval |
| `ask` | Show `what`, `evidence`, `frees`; get approval for non-worktrees, leave `ask` worktrees to the user |
| `unsaved`, `live`, `unchecked` | Never touch |

### Re-check worktrees

For each eligible `worktrees` entry, run `whatfrees check --json <path>` right before its command. This checks Git checkouts and agents' leftovers only, not caches or images.

```sh
whatfrees check --json ~/.codex/worktrees/9f2c/app
```

```json [Output]
{
  "schema": "whatfrees/check@1",
  "path": "/home/you/.codex/worktrees/9f2c/app",
  "exists": true,
  "verdict": "safe",
  "deletable": true,
  "evidence": [
    "Clean, pushed and untouched for 9 days."
  ]
}
```

Continue only when exit code is `0` and `verdict` matches (`safe` automatically; `orphan` with approval). Skip on any error or missing verdict.

### Run the command

Run `entry.command` verbatim, then `entry.then` if present. Never add `--force` or swap commands. After scanning with `npx`, prefix a worktree command's `whatfrees check` with `npx` ([`whatfrees: command not found`](/reference/troubleshooting#whatfrees-command-not-found)).

```sh
whatfrees check --require=safe /home/you/.codex/worktrees/9f2c/app && git -C /home/you/app worktree remove /home/you/.codex/worktrees/9f2c/app
```

<!-- prettier-ignore -->
```text [Output]
✔ no problems /home/you/.codex/worktrees/9f2c/app is safe: deletable

Clean, pushed and untouched for 9 days.
```

> [!WARNING]
> Never run a command starting with `sudo` (like a swap resize or `/tmp` rule). Give it to the user, because it changes system state.

### Report results

Run `df -h ~` or `whatfrees --json` (`disk[].free`) and report free space before and after, deleted entries, and remaining `orphan` or `ask` items. If `next` suggests `whatfrees map <path>`, run it with `--json` and show its `rows` without deleting any.
::

## In code

```ts [safe-commands.ts]
import { check, scan } from "whatfrees";

const report = await scan();
for (const entry of report.entries) {
  if (entry.verdict !== "safe") continue;
  if (entry.source === "worktrees") {
    if (entry.path === undefined) continue;
    const answer = await check(entry.path);
    if (answer.verdict !== "safe") continue;
  }
  console.log(entry.command);
}
```

<!-- prettier-ignore -->
```text [Output]
whatfrees check --require=safe /home/you/.codex/worktrees/9f2c/app && git -C /home/you/app worktree remove /home/you/.codex/worktrees/9f2c/app
npm cache clean --force --cache /home/you/.npm
whatfrees check --require=safe /home/you/.codex/worktrees/a1d0/app && git -C /home/you/app worktree remove /home/you/.codex/worktrees/a1d0/app
```

## Next

- [JSON report](/reference/report), `report@1` and `check@1` fields.
- [Check a path](/guide/check), `--require` and edge cases.
- [Find unexplained space](/guide/map), when `next` suggests `map`.
