---
name: whatfrees
description: Use when the disk is full, a command fails with "no space left on device", or you're asked to free disk space or clean up caches, agent worktrees, Docker or build output.
---

# Free disk space with whatfrees

whatfrees measures what deleting each thing really frees (not what `du` shows: a `node_modules` of hard links frees almost nothing), gives a verdict and the exact command. It deletes nothing; you run the commands.

1. Run `df -h ~` and note the free space.
2. Run `whatfrees --json`, or `npx whatfrees --json` when it isn't installed. `entries` come biggest `bytes.frees` first. When `partial` is `true`, run the first `next` command and read that report instead.
3. Sort every entry by `verdict`:

| Verdict                        | Do                                                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `safe`, `orphan`               | Delete it, step 4                                                                                                        |
| `ask`                          | Leave it. Show the user `what`, `evidence` and the size, and let them choose; with nobody to ask, list it in your report |
| `unsaved`, `live`, `unchecked` | Leave it, always: the work exists nowhere else, something uses it, or whatfrees couldn't tell                            |

4. Delete each `safe` and `orphan` entry, biggest first, until the user's target is met (no target: all of them):
   - For a `worktrees` entry, run `whatfrees check --json <path>` right before its command, not at the start. A scan is a snapshot and someone may have opened the worktree since. Go on only when it exits 0 and its `verdict` is still the entry's own; otherwise skip the entry.
   - Run the entry's `command` exactly as printed, then its `then` when it has one. Both are built for the bytes whatfrees measured, so a `--force` or another command can free something else, or lose work.
5. Run `df -h ~` again. Report free space before and after, each entry you deleted with its `frees`, every `orphan` among them (no git record says it's clean), and the `ask` entries left for the user.
