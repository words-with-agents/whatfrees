<h1><img src=".github/assets/banner.svg" alt="whatfrees: what deleting each thing on the disk really frees" width="100%"></h1>

<!-- automd:comark-badges packages=whatfrees -->

[![npm version](https://comark-ui.onmax.me/badge.svg?source=npm-version&package=whatfrees&label=whatfrees&icon=npm)](https://www.npmjs.com/package/whatfrees)
[![npm downloads](https://comark-ui.onmax.me/badge.svg?source=npm-downloads&package=whatfrees&period=month&icon=npm)](https://www.npmjs.com/package/whatfrees)
[![CI](https://comark-ui.onmax.me/badge.svg?source=github-actions&repository=words-with-agents%2Fwhatfrees&workflow=pkg-pr-new.yml&icon=github)](https://github.com/words-with-agents/whatfrees/actions/workflows/pkg-pr-new.yml)
[![license: MIT](https://comark-ui.onmax.me/badge.svg?label=license&value=MIT)](./LICENSE)

<!-- /automd -->

[![docs](https://comark-ui.onmax.me/badge.svg?label=docs&value=whatfrees.loadsheet.dev)](https://whatfrees.loadsheet.dev)

Tells a coding agent what deleting each thing on the disk really frees, whether it's safe, and the command to run. It deletes nothing.

[Docs](https://whatfrees.loadsheet.dev) · [Installation](https://whatfrees.loadsheet.dev/guide/installation) · [Verdicts](https://whatfrees.loadsheet.dev/guide/verdicts) · [Sources](https://whatfrees.loadsheet.dev/guide/sources) · [JSON report](https://whatfrees.loadsheet.dev/reference/report) · [API](https://whatfrees.loadsheet.dev/reference/api) · [For agents](https://whatfrees.loadsheet.dev/guide/agents)

## Install

```sh
npx whatfrees
```

```sh
npm install whatfrees
```

Node.js 22.20 or later, on Linux or macOS.

## Use

```sh
whatfrees --min 10MB
```

It prints what deleting each thing frees, a verdict (`safe`, `orphan`, `ask`, `unsaved`, `live` or `unchecked`) with its evidence, and a command. Run `whatfrees check --json <path>` right before deleting a worktree. Require exit code 0 and a `safe` verdict for automatic cleanup. An `orphan` may still contain unique work, so have a person inspect it and approve deletion even when the check exits with 0.

```ts
import { check, scan } from "whatfrees";

const report = await scan({ min: 10 * 1024 ** 2 });
for (const entry of report.entries) {
  if (entry.source !== "worktrees" || entry.verdict !== "safe" || entry.path === undefined)
    continue;
  if ((await check(entry.path)).verdict === "safe") console.log(entry.command);
}
```

Docker recommendations target the host or context that supplied the sizes. If you change a named context's endpoint, scan again before using its commands. A Docker daemon on another machine (`tcp://`, `ssh://` or a bare `host:port`) is skipped, since its bytes aren't on this disk. When Buildx may prune another builder than the one measured, the build cache keeps its size as an upper bound and asks first. OrbStack and Docker Desktop are read through their Docker sockets. Podman isn't read yet: querying its disk usage can initialize or update its store.

## For agents

The package ships a skill in the Agent Skills format, [`skills/whatfrees/SKILL.md`](./skills/whatfrees/SKILL.md). Copy it into your agent's skills folder, or paste this into `AGENTS.md` or `CLAUDE.md`:

```md
## Free disk space

When the disk is full or you're asked to free space, run `npx whatfrees --json`. Delete only `safe` entries, by running the entry's exact `command`, then its `then`. Run `whatfrees check --json <path>` right before each `worktrees` entry and skip it unless the exit code is 0 and the verdict is unchanged. Leave `live`, `unsaved` and `unchecked` entries alone, and ask the user about `orphan` and `ask`. Run `df -h ~` before and after, and report what you deleted and what it freed.
```

`pnpm eval` runs a real agent with the skill on a fixture machine and checks what it deleted and what it left alone. See [For agents](https://whatfrees.loadsheet.dev/guide/agents) for the loop.

## License

MIT
