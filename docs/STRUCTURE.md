# Structure of the docs

Each page under `docs/content/` has one job and a budget. Keep a page to both when you edit it, and add a row here before you add a page.

## The reader

A developer whose Linux or macOS disk filled up with agent worktrees, caches, Docker data and build output, and the coding agent they hand the job to. In the first hour they want one scan, a report they can read, and one `safe` command that gives space back without losing work. In the first week they hand the loop to an agent, re-check paths before deletes, meet `Recheck first`, `orphan`, `ask` and `Partial:`, look for the space no entry explains, and look up flags, JSON fields, source ids and the functions of the library.

## Pages

Budget is the page's prose words, outside code blocks and tables. A quick start or a guide shows its first code within 160 words. A fact is stated on one page, and the other pages link to it. Output on a page is output of a real run.

Site total: at most 6,500 words of prose and tables. Code blocks and output are outside it. A new row or sentence takes the place of one that leaves.

The sidebar has two sections, the folders `guide/` and `reference/`, in that order. The docs layer shows the first page of a section as the section's own row. The pages of `guide/` carry a `navigation.group` label, in this order: Start, Tasks, Concepts, Lookup. A page keeps its path: the repository allows no redirect, so a moved page is a dead link for every reader who holds the old one.

| Page | Kind | Group | Title | Budget | Holds |
| --- | --- | --- | --- | --- | --- |
| `index.md` | home | | whatfrees | 115 | The hero with the agent prompt, `npx whatfrees` and the captured first report, and four cards. The prompt tells the agent to install the command before it runs an entry's command. |
| `guide/index.md` | entry | Start | Introduction | 170 | What whatfrees is, that it deletes nothing, when to use it and when to use something else, `npx whatfrees` as a look without installing, and one link to the quick start. No table of pages. |
| `guide/installation.md` | quick start | Start | Quick start | 350 | Four steps: install the command (shown without output, since an install needs the network), scan with `whatfrees`, run the command of one `safe` worktree, see it gone in `git worktree list`. One sentence for the reader who already ran `npx whatfrees`: the second scan prints `Recheck first`, and `whatfrees --exact` prints the command again. One line links to the agent prompt on `/guide/agents`. |
| `guide/check.md` | guide | Tasks | Check a path before you delete it | 240 | `whatfrees check <path>` with its captured answers, `--require=safe` and `--require=orphan` in front of a delete, and what check does not know. Its JSON fields are on `reference/report.md`. |
| `guide/agents.md` | guide | Tasks | Free space with an agent | 320 | The prompt (the same text as the home page), the shipped skill, the loop an agent follows starting with the install, a table of what to do with each verdict, the `sudo` rule, and the captured script. |
| `guide/map.md` | guide | Tasks | Find the space no entry explains | 300 | Reading the `explains` line, `whatfrees map ~` with its captured rows, `--min`, `--root`, and why a row has no verdict and no command. |
| `guide/verdicts.md` | concept | Concepts | Verdicts | 450 | The six verdicts, what decides each, which a person or an agent may delete, and the guarded command an entry carries. |
| `guide/sizes.md` | concept | Concepts | What deleting frees | 300 | `frees`, `shared` and `apparent` on the captured `measure` run of two trees that share files, precision in one sentence with `≤` and `~` in captured lines and a link to the table of values, and a "Limits" paragraph on why the disk can get back less than `frees`. No table. |
| `guide/speed.md` | concept | Concepts | Budget, cache and partial results | 360 | The budget, what a report says when it runs out, why a second run prints `Recheck first`, the flags that force a fresh read, where the cache is and what a run writes. No diagram: the flow has no branch that the page's one table does not hold. |
| `guide/sources.md` | reference | Lookup | Sources | 280 | The captured `whatfrees sources` list, then one table per family: where each source looks, the variable that moves it, the verdict on a default folder, the exceptions, the command. `--only` and `--root`. Every per-source environment variable is here and nowhere else. |
| `reference/cli.md` | reference | | Command line | 240 | The four commands, each with one captured example, every flag with its default, the lines of the text report as one table that links each line to the page that explains it, exit codes, and `XDG_CACHE_HOME`. A line no run printed (`then:`, `≥`) is given as its shape and says so. |
| `reference/report.md` | reference | | JSON report | 150 | Captured `whatfrees --json`, then field tables for `report@1`, `check@1`, `map@1`, `sources@1` and the failure document. The six values of `precision`, with the mark each prints in the text report, are here and nowhere else. |
| `reference/api.md` | reference | | JavaScript API | 260 | Install as a library, the four entries with every exported value in one table, then `scan`, `summarize`, `check`, `measure`, `defineSource` and `runSources`: signature, options, what it returns, what it throws, one captured example each. |
| `reference/troubleshooting.md` | reference | | Troubleshooting | 240 | Four literal lines that do not state their own fix, each as a heading with the cause and the fix: `Recheck first` on a second run, `Partial:` with no `next: whatfrees --budget` line, `whatfrees: command not found` from a printed command, and git's refusal that suggests `--force`. |

## What the docs leave out

| Kind of fact | Why |
| --- | --- |
| A second copy of a fact | Each fact has one page and the others link to it. |
| Messages that state their own fix | The reader has the message. Troubleshooting holds the ones that do not. |
| Timers, thread counts and process layout | No effect a reader can act on. |
| How git state and T3 Code's database are read | The verdict and its evidence line are what the reader sees. |
| Measurements of one machine | They hold for that machine only. |
| Cache keys and limits, and how the tmp source parses rule files | No reader sets them. |
| The parts of the source contract that only built-in sources use | `defineSource` documents what a custom source can pass. |
| Contributor facts and internal errors no user causes | `AGENTS.md` and the tests hold them. |
