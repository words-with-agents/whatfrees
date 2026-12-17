<h1><img src=".github/assets/banner.svg" alt="whatfrees: what deleting each thing on the disk really frees" width="100%"></h1>

<!-- automd:comark-badges packages=whatfrees -->

[![npm version](https://comark-ui.onmax.me/badge.svg?source=npm-version&package=whatfrees&label=whatfrees&icon=npm)](https://www.npmjs.com/package/whatfrees)
[![npm downloads](https://comark-ui.onmax.me/badge.svg?source=npm-downloads&package=whatfrees&period=month&icon=npm)](https://www.npmjs.com/package/whatfrees)
[![CI](https://comark-ui.onmax.me/badge.svg?source=github-actions&repository=words-with-agents%2Fwhatfrees&workflow=pkg-pr-new.yml&icon=github)](https://github.com/words-with-agents/whatfrees/actions/workflows/pkg-pr-new.yml)
[![license: MIT](https://comark-ui.onmax.me/badge.svg?label=license&value=MIT)](./LICENSE)

<!-- /automd -->

[![docs](https://comark-ui.onmax.me/badge.svg?label=docs&value=whatfrees.wordswithagents.com)](https://whatfrees.wordswithagents.com)

Tells a coding agent what deleting each thing on the disk really frees, whether it's safe, and the command to run. It deletes nothing.

[Docs](https://whatfrees.wordswithagents.com) · [Installation](https://whatfrees.wordswithagents.com/guide/installation) · [Verdicts](https://whatfrees.wordswithagents.com/guide/verdicts) · [Sources](https://whatfrees.wordswithagents.com/guide/sources) · [JSON report](https://whatfrees.wordswithagents.com/reference/report) · [API](https://whatfrees.wordswithagents.com/reference/api) · [For agents](https://whatfrees.wordswithagents.com/guide/agents)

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

It prints what deleting each thing frees, a verdict (`safe`, `orphan`, `ask`, `unsaved`, `live` or `unchecked`) with its evidence, and a command. A worktree's `safe` means clean when `git status` last ran, which `checkedAt` dates when that was an earlier run. Run `whatfrees check --json <path>` right before deleting a worktree. Require exit code 0 and a `safe` verdict for automatic cleanup. An `orphan` may still contain unique work, so have a person inspect it and approve deletion even when the check exits with 0.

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

When the disk is full or you're asked to free space, run `df -h ~` and `npx whatfrees --json`. If the JSON is partial, retry once only if `next` suggests a larger `--budget`, keeping `npx` and `--json`. Report any remaining scan limits. Delete only `safe` entries automatically, using the exact `command` (after a scan with `npx`, put `npx` in front of a worktree command's `whatfrees check`), then its `then` if present. Show `orphan` and `ask` entries to the user and get explicit approval before deleting any of them. Leave `ask` worktrees for manual handling: their command rechecks rather than deletes. For any eligible `worktrees` entry, run `npx whatfrees check --json <path>` right before deletion and skip it unless the exit code is 0 and the verdict is unchanged. Never touch `live`, `unsaved` or `unchecked`. Run `df -h ~` again and report what you deleted and what it freed. When the report's `next` suggests `whatfrees map`, run it with `npx` and `--json` and show the user its `rows`: they have no verdict or command, so delete none of them.
```

`pnpm eval` runs a real agent in a disposable Linux container with no host directories or sockets mounted. It checks what the agent deleted and what it left alone. It requires a working Docker daemon, network access, and a dedicated `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` for the agent. See [For agents](https://whatfrees.wordswithagents.com/guide/agents) for the loop.

If `ANTHROPIC_BASE_URL` points to a loopback proxy, the eval uses Docker's [host networking](https://docs.docker.com/engine/network/drivers/host/). On Docker Desktop this requires version 4.34 or later and **Enable host networking** in Settings. In this mode, the agent can reach other host-local network services as well as the proxy. Unset the base URL or use a non-loopback endpoint to keep the default network.

## License

MIT
