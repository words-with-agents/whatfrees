---
name: whatfrees
description: Use when the disk is full, a command fails with "no space left on device", or you're asked to free disk space or clean up caches, agent worktrees, Docker or build output.
---

# Free disk space with whatfrees

whatfrees measures what deleting each thing really frees (not what `du` shows: a `node_modules` of hard links frees almost nothing), gives a verdict and the exact command. It deletes nothing; you run the commands.

1. Run `df -h ~` and note the free space.
2. Run `whatfrees --json`, or `npx whatfrees --json` when it isn't installed. Use that same invocation for every scan and recheck. `entries` come biggest `bytes.frees` first. When `partial` is `true`, look for a `whatfrees --budget <seconds>` hint in `next`. If present, retry once with that budget and keep `--json` (for example, `npx whatfrees --budget 10 --json`). Otherwise use the current JSON report. If the report you use is still partial, disclose the scan limits; missing or partially measured entries aren't fully accounted for, and places the budget didn't reach may be absent from `entries`.
3. Sort every entry by `verdict`:

| Verdict                        | Do                                                                                                                                                                                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `safe`                         | Delete it, step 4                                                                                                                                                                                                                                             |
| `orphan`                       | Leave it unless the user approves that specific entry after seeing `what`, `evidence` and `frees`. An `orphan` may hold work Git can't see, even if the check exits 0                                                                                         |
| `ask`                          | Show the user `what`, `evidence` and `frees`. For `worktrees` entries, leave cleanup to the user: `check` cannot authorize an unchanged `ask`, and the printed command only rechecks it. For other sources, proceed only with explicit approval of that entry |
| `unsaved`, `live`, `unchecked` | Leave it, always: the work exists nowhere else, something uses it, or whatfrees couldn't tell                                                                                                                                                                 |

4. Delete eligible entries from step 3, biggest first, until the user's target is met (no target: all eligible entries):
   - For a `worktrees` entry, run `whatfrees check --json <path>` (or `npx whatfrees check --json <path>` if you scanned with `npx`) right before its command, not at the start. A scan is a snapshot and someone may have opened the worktree since. Go on only when it exits 0 and its `verdict` is still the entry's own; otherwise skip the entry.
   - Run the entry's `command` exactly as printed (after a scan with `npx`, put `npx` in front of a worktree command's `whatfrees check`), then its `then` when it has one. Both are built for the bytes whatfrees measured, so a `--force` or another command can free something else, or lose work.
   - A command that starts with `sudo` changes the system, such as a swap file or a rule for `/tmp`. Give it to the user to run.
5. Run `df -h ~` again. Report free space before and after, each entry you deleted with its `frees`, and the `orphan` and `ask` entries left for the user.
6. When the target isn't met and `next` suggests `whatfrees map <path>`, `unexplained` says how much of the disk no entry explains. Run the map with `--json` (it walks the whole disk and takes minutes) and show the user its `rows`. They are not entries: no verdict, no command, so never delete one yourself.
