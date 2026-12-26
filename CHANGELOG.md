# Changelog

Release notes for Hmind, a decision-layer plugin for Claude Code.

## 0.8.1

A test for every `/hmind` command, and every function run in a live session (headless and interactive), with the fixes both asked for.

Fixed

- **Agents launched together slipped past the duplicate check and the cap.** Several agents asked for in one message reach Hmind at once, before the engine lists any of them, so two identical ones both started and a burst could pass the cap. Each launch is now known from the moment it arrives: a twin of one still starting is refused (the same words need no judge), and the launches ahead count toward the cap.
- **A headless session asked the judge about a compaction it could never take.** The engine offers a plugin no compaction under `claude -p` or an SDK host yet. Hmind found that out again at every turn's end, a judge call each time, while its status line promised a compaction. It finds out once now. Boundary compaction itself was checked in an interactive session, where it runs.
- **`/hmind forget <n>` could remove another project's rule.** The numbers `/hmind rules` shows count every project's rules, and a number the list did not show still removed the rule standing there. Only a rule of this project is removed now.
- **`/hmind verify off` did nothing where the `autoVerify` setting was on**, while answering that auto-verify was off. What the command says for a project now holds there, on or off, and the setting decides where it said nothing.
- **A question the judge left out printed as `undefined p=undefined`**, in the `decide` tool's answer and in `/hmind log`. It reads as unanswered now.
- **Times were printed in UTC with nothing saying so**, in `/hmind usage`, `/hmind log`, `/hmind runs` and `/hmind run`. They follow the machine's clock now.
- With no plan usage window to read, the budget line said "0% of the none window used". It says that no window was reported. The budget line under `/hmind` could also be a reading from before the session's first figures; it is read when asked.
- `/hmind` said "0 output trims saving 1K chars" after a report was digested: the characters kept out of the context are counted on their own now.
- `/hmind log` cut a chosen option's text short mid-word; it now names the choice in a few words.
- The help line under `/hmind` did not list `budget`.

New

- A command that needs an argument and got none says what it takes (`/hmind run`, `report`, `allow`, `forget`, `right`, `wrong`), and a word `/hmind` does not know says so, in place of printing the stats. `/hmind help` prints the commands. Commands are read whatever their case.
- 34 tests: every `/hmind` command, the done check with each `doneCheck` setting, auto-verify end to end, a rule learned from an approval, agents routed by kind, the cap and its hold, fork warnings, launches that arrive together, digested output, a refused compaction, the settings that switch a part off, and the `decide` tool with every type of question. 77 in all.

## 0.8.0

A review of every hook against the engine it runs on, with the fixes checked in a live session as well as in the test kit.

Fixed

- **Prices.** The price table knew nothing newer than Fable 5.1, Opus 5.5 and Sonnet 5.5, so a session on Fable 5.2 or Opus 5.6 was priced as an older, dearer model (cache reads up to five times too high). The table now follows the published prices, the aliases point at the current models, a cache write kept an hour is priced at 2x the input price where the API reports it, and a turn's usage is priced per request (Haiku's long-prompt prices go by one request's prompt, so a turn of five short requests was priced five times too high).
- **The guard could be talked past.** A safe first word excused what followed it: `env rm -rf x`, `cat a > /etc/hosts`, `fd -x rm`, `git branch -D`, `git remote rm`. Redirections, process substitution and more git, database, container and cloud commands are now judged, and a redirection that keeps nothing (`2>/dev/null`, `2>&1`) no longer costs a judge call.
- **Bookkeeping could let a command through.** A store that refused a write (it holds 4 MiB, and Hmind never let go of digested reports or old session ledgers) made the guard's hook fail after the judge had said "destructive", and the command ran. Bookkeeping can no longer throw, the verdict is settled first, and the store is bounded: reports and full run reports are files now, a dozen session ledgers are kept.
- **Lost counts.** Stats and the decision log were read, changed and written with nothing between hooks that run at once; they now take turns, and compare-and-set against other sessions.
- **A rule for a long command matched other commands** that shared its first 200 characters. A long command's rule now carries a hash of the whole.
- **Boundary compaction never ran.** The engine refuses a compaction asked for from a prompt hook. It is now taken at the end of a turn that has finished its task. Summaries computed ahead got different instructions from the compaction that followed; every trigger gets the same now.
- **Effort routing could cost more than it saved.** The lowered effort was sent on a turn's first request only, and a change of effort rewrites the prompt cache on a model that takes effort as a setting of the whole request. The turn's effort now rides on every request, and routing pauses itself for a model where a change is seen to rewrite the cache. Only prompts the person typed are sized (a task notification is not a trivial ask), a reply such as "yes, go ahead" is sized by what it sets going, and no question is asked when there is nothing to gain.
- **Orchestration.** The engine does not run a plugin's spawn hook for the plugin's own spawns, so orchestrated agents were never recorded as such: no ledger row, no parent-model comparison. An aborted wait was read as a task timeout. A timed-out agent's tokens were not counted. An agent's end could arrive before its launcher listened. Hand-backs are now taken at `agent.report`, with the report passed on to the run.
- **Governance broke what it should not touch.** A workflow script's agent, a resumed agent and a teammate are no longer capped, refused as duplicates or rerouted.
- **Verification.** A `tests` folder made any project a Python one (Rust, Go); a result rewritten by a hook was shown as JSON; a test runner that watches could hang the run.
- **A trim the model worked around was applied again** to the same command. It now comes back whole.

New

- **Nothing is lost to a trim.** The whole output of a trimmed command and the whole text of a digested report are kept in files under `.hmind/` in the project, and the note names the file. `keepFullOutput` turns this off.
- **Background agents' reports are digested too**, at `agent.report`, not only the reports that come back as the Agent tool's result.
- **A token bar for compaction** (`compactAtTokens`, 150,000 by default) beside the percentage: on a model with a million-token window, a share of the window is far more than a session should carry on every request. A finished task is also summarized shortly before its prompt cache lapses, while reading the conversation is still cheap.
- **A budget for a run**: `runBudgetUsd`, or `budgetUsd` in the plan. The run stops launching tasks there and reports the ones it left. The result is also written to `result.md` beside the board, which a session that nobody types into is told to wait for.
- **A command nothing makes safe is refused even with no judge to ask**: the root or home folder removed, a disk written over or formatted, a fork bomb. Everything else still fails open.
- A verdict of "harmless" is remembered for the session, so the same command is not asked about twice.
- The judge is understood when it answers in a fenced block, an array or an option's text, and has room to think on a judge model that always does.
- The eval gains 16 cases (replies that set work going, and whether a turn finished its task): 100% on seven kinds over 90 cases.

## 0.7.2

- The shell guard no longer trusts a safe-looking prefix: a command that chains, pipes or substitutes (`pwd && rm -rf .git`) is judged whole. Found while recording the demo, where the model chained the destructive command behind `pwd`.
- README rewritten with a quick start, reference tables for commands and settings, and an FAQ; an MIT license file; author email in the manifest.

## 0.7.1

- The two orchestration questions are measured: 12 labeled duplicate-agent cases and 10 task-outcome cases in `eval/cases-agents.mts`, run by the same harness; Haiku scores 100% on both, and on every other kind, over 74 cases.
- Two question wordings sharpened from the misses: a report-only task whose report delivers what was asked counts as done, and the done-claim check judges what a message claims rather than whether the claim could be true.

## 0.7.0

- Orchestrated runs happen in the background: the `orchestrate` tool answers at once with the run id and the first wave, and the result reaches the model as a message when the run finishes (a tool call's hook has a ten-second budget, so a run cannot live inside it).
- The reports orchestrated agents hand back on their own are absorbed by Hmind, so the main conversation receives one digest per task instead of every report in full.
- An agent launched over the cap is held a few seconds for a slot, then refused with the list of what is running, instead of waiting without bound.
- `FILES` lines are split on commas and semicolons only, so a path with spaces stays whole; `/hmind runs` shows the run in flight.
- The manifest names the author and ships an icon; a changelog; the README names every command alias and setting.

## 0.6.0

- Every orchestrated run keeps a plan board in the project under `.hmind/runs/<id>/` (ignored by git), listing the goal, the rules, each task with its status, model, agent name, dependencies and files, and the digest of every finished task.
- Agents are named `hmind-<task>`, know about every other task and its state, read the board before starting and before reporting, and keep a notes file that the others can read, so two tasks do not edit the same file or invent two names for one thing.
- When files changed, the project's verification runs, an integrator on the parent model checks the combined work for consistency and fixes small problems, and verification runs again.
- The answer carries one digest per task, a consistency section and the cost.
- `orchestrate` accepts `conventions`, `integrate` and `verify` options.

## 0.5.0

- New `orchestrate` tool: the model hands Hmind a plan of tasks with dependencies, and Hmind runs them as parallel subagents in waves, each on the cheapest model suited to its kind of work, with the digested results of its dependencies in its prompt.
- A task that ends failed, blocked, silent or out of time is retried once on a stronger model; a task whose dependency did not finish is skipped.
- The result is one digest per task (status, model, tokens, cost) plus what the run would have cost with every task on the parent model; `/hmind runs` and `/hmind run <id>` show past runs.
- Agents the model launches itself are now governed: a cap on how many run at once (lowered under budget pressure), and a duplicate check that refuses an agent doing the work of one already running.
- Long agent reports are digested before they return to the main conversation (`/hmind report <agent>` shows the full text), and `/hmind agents` gives a per-agent account.

## 0.4.0

- The local Ollama tier is gone: every question now goes to a Claude judge model (haiku by default) through the session, and an answer is acted on above the confidence threshold.
- Nothing to install beyond the plugin: no server, no local model, no GPU.
- The `judgeModel` setting replaces `ollamaUrl`, `ollamaModel`, `escalateModel`, `escalate`, `localTrust` and `shadowRate`.
- The per-kind trust, shadow checks and self-calibration that existed only to grade the local model are removed, and `/hmind trust` no longer exists; labels, rules, verify, budget and usage remain.
- The usage ledger no longer has a local row.

## 0.3.0

- Every model call is now recorded in a usage ledger by model: the main loop, subagents, subagents Hmind routed to a cheaper model, compaction, and Hmind's own judge and digest calls.
- Input, cache-write, cache-read and output tokens are priced at list price, and cost for subagents routed cheaper is shown against the parent-model alternative.
- Trimmed tool output is credited with what carrying it through every later request would have cost, reset at compaction.
- `/hmind usage [all]` prints the breakdown and the netted savings estimate, `/hmind` shows the session's spend in one line, and `/hmind reset` clears the ledger.

## 0.2.1

- Support for macOS, Linux and Windows.
- The shell guard recognises PowerShell and cmd forms such as `Remove-Item`, `rd /s`, `del`, `format`, `diskpart`, `Stop-Process`, `reg delete`, `Set-ExecutionPolicy` and `irm | iex`, and treats read-only cmdlets as safe.
- Auto-verify spells commands for the platform (python vs python3, `gradlew.bat` vs `./gradlew`, `mvnw.cmd` vs `./mvnw`) and recognises Gradle, Maven, .NET and PHPUnit projects.
- The shell guard starts out more cautious about calling a command safe, since a wrong "safe" is the costly mistake, and the local model only retries without `think` after a 400 error.
- The evaluation harness runs on Windows, and the README gives setup steps per platform.

## 0.2.0

- Trust for each kind of decision recalibrates itself from shadow checks against Claude, from the local attempt behind every escalation, and from labels.
- Budget pressure mode reads the plan's 5-hour and 7-day usage windows and tightens effort, trimming and compaction as they fill.
- Subagent routing sends lookup work to haiku and mechanical work to sonnet, and warns when a full-context fork is launched for a self-contained task.
- "Errors only" trims become a Claude-written digest of the failures.
- Opt-in auto-verify runs the project's test or build command after an unverified "done" claim and shows the result to the model; approving a refused command teaches a per-project allow rule.
- `/hmind` gains `trust`, `rules`, `allow`, `forget`, `verify` and `budget` subcommands.

## 0.1.0

- First release: a decision layer that runs inside Claude Code as a hooks module, with a fast local judge that escalates to Claude when unsure.
- Trust per kind of decision is measured on a labeled set.
- Guards destructive shell commands and trims bulky tool output.
- Right-sizes effort per turn, flags unverified "done" claims, and compacts at task boundaries.
- Gives the model a `decide` tool for typed decisions.
