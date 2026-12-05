---
title: For agents
description: The loop a coding agent follows to free disk space with whatfrees, and the rules that keep it from deleting work.
navigation.order: 7
icon: i-lucide-bot
---

Give an agent this prompt.

```text
Run npx whatfrees --json. Delete only entries whose verdict is safe or orphan, with the entry's own command.
Run whatfrees check <path> right before each delete, and stop when it exits with 1.
Read https://whatfrees.loadsheet.dev/guide/agents first.
```

## The loop

::steps
### Scan

```sh
whatfrees --json
```

Read `entries`. They are sorted by `bytes.frees`, biggest first. `disk[].free` is the free space before you start.

### Choose

Take an entry only when its `verdict` is `safe` or `orphan`. Leave the others:

| Verdict | What to do |
| --- | --- |
| `safe`, `orphan` | Go on to the next step |
| `ask` | Show the person the `what`, the `evidence` and the size, and let them decide |
| `unsaved` | Never delete. The work exists nowhere else |
| `live` | Never delete. Something uses it |
| `unchecked` | Never delete. whatfrees couldn't tell |

### Check again

For an entry from the `worktrees` source, run this right before the delete, not at the start of the session. `whatfrees check` only knows git checkouts and the agents' leftovers. For a cache, an image or a model, the report's verdict is the evidence.

```sh
whatfrees check /home/you/.codex/worktrees/9f2c/app
```

Exit code 0 means go on. Exit code 1 means stop, and skip that entry.

### Run the command

Run the entry's `command` as it is. It is a quoted POSIX command built from a short list of known verbs, so a path with spaces or `$(...)` in it can't become a second command. If the entry has a `then`, run it after, for the bytes to come back.

Don't add `--force`. Don't swap in another command.

### Confirm

Run `whatfrees` again. `disk[].free` should have grown by about the `frees` you counted. Report both numbers.
::

## Rules

- whatfrees deletes nothing. The agent does, and the agent is responsible for the delete.
- A `safe` verdict is true at the time of the scan. A person or another agent may start work afterwards. That is why `whatfrees check` comes right before each delete.
- Don't pass `--all` to find more to delete. It adds entries that are in use or small, and `live` stays `live`.
- When `partial` is `true`, sizes are lower bounds or missing. Run the first `next` command to get a longer budget, or pass `--exact`.
- A source in `skipped` has no entries in this report. It doesn't mean the thing is empty.
- Don't read the text report to parse it. Use `--json` and the fields in [the JSON report](/reference/report).

## In code

The same loop in a script.

```ts
import { check, scan } from "whatfrees";

const report = await scan();
for (const entry of report.entries) {
  if (entry.verdict !== "safe" && entry.verdict !== "orphan") continue;
  if (entry.source === "worktrees" && entry.path !== undefined) {
    const answer = await check(entry.path);
    if (!answer.deletable) continue;
  }
  console.log(entry.command);
}
```

whatfrees gives the command. Running it is up to you. See [the JavaScript API](/reference/api).
