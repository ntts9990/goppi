# Use goppi from an agent

This guide is for an agent that uses goppi to do a task for a user. Read it one time from top to bottom.
If you want to change the source code of goppi, read [AGENTS.md](https://github.com/ntts9990/goppi/blob/main/AGENTS.md) instead.

goppi has two commands. `goppi` runs the version before a change and the version after it, and records the differences.
`eosa` reads finished evaluation files and tells you what they show and what they do not show.
The two commands do not approve a change. A person makes that decision.

## Choose what to install

| The user has | Install |
| --- | --- |
| A change to the prompt or the settings of an agent | `goppi` and `eosa` (default) |
| A change, and wants only the comparison | `goppi` only |
| Only DeepEval, Langfuse or Promptfoo result files | `eosa` only. Then use the [eosa guide](https://github.com/ntts9990/eosa/blob/main/AGENT_USAGE.md), not this one. |

Get the packages from these two places only:

- `goppi` is the package `@ntts9990/goppi` on npm.
- `eosa` is the package `eosa` on PyPI. The npm package `eosa` belongs to someone else. Do not install it.
- Do not guess other package names.

## Install and check

goppi operates on macOS and Linux. You must have Node.js 24.x, or 26.15.1 or later on 26.x. Look at the version first:

```sh
node --version
```

Install `goppi`:

```sh
npm install -g @ntts9990/goppi@latest
goppi --version
```

- Keep `@latest`. Without it, npm can install an older goppi, without a message, if the newest goppi does not accept your Node.js.
- If the user has an older goppi and an unfinished run, do not update first. Finish the run with the version that started it. Versions `0.0.x` do not keep backward compatibility. See [Versions and compatibility](https://github.com/ntts9990/goppi/blob/main/README.md#versions-and-compatibility).
- If npm stops with `EACCES`, do not use `sudo`. Add `--prefix "$HOME"/.local` to the npm command. Then run `export PATH="$HOME"/.local/bin:"$PATH"`.
- If your 26.x version is too old, `goppi try` stops with `NODE_VERSION_UNSUPPORTED`. The message gives the versions that work.
- On Ubuntu, a script can install all the parts. See [Install with an agent](https://github.com/ntts9990/goppi/blob/main/README.md#install-with-an-agent).

Install `eosa`. You must have [uv](https://docs.astral.sh/uv/). If uv or Node.js is not installed, tell the user before you install it. The second line is necessary because a terminal that is already open does not always find `eosa`. The first command below downloads numpy and scipy, up to about 50 MB. On a slow connection, this can take several minutes. Do not stop it. Set the time limit of your tool to 10 minutes before you run it.

```sh
uv tool install eosa@latest
export PATH="$(uv tool dir --bin):$PATH"
eosa --version
```

- Keep `@latest` here also. Without it, uv does not replace an older `eosa` that is already installed.
- On macOS, the first `eosa` command after the installation can take about 30 seconds, or one to two minutes if the Mac is busy. It prints nothing during this time. Do not stop it. Set the time limit of your tool to 5 minutes.
- If your tool starts a new shell for each command, run `export PATH="$HOME"/.local/bin:"$PATH"` and then the `export` line again before you use `goppi` or `eosa`.

## Commands for each task

If the user gives you a result, read that first. If the user asks about a result that they do not give you, or about "this" without a name, for example "Can I adopt this?", look first for a run. In the directory where you started, run `find . -maxdepth 3 -type d -name .goppi`. Look in the parent directories also. Each directory that contains `.goppi` is a goppi project. The question is then usually about a run in such a project, and not about goppi itself. Read the run before you answer, and say which project and which run you read.

- If the only result is the example of goppi, give its result, and say that it is not a change of the user. The synthetic example prints `(synthetic example, not model or harness evidence)` in `goppi try` and `Synthetic conformance only. This does not measure model efficacy.` in stored views (legacy `--scenario policy-better` prints `Limitation: Synthetic conformance only`).
- `goppi run list` shows runs only. Also if it shows runs, look in `.goppi/baseline-discoveries`, `.goppi/external-paired` and `.goppi/external` of each project. If they do not exist, there are no such results. Each directory there has the name of a stored result. Read it with `goppi baseline inspect --run 'NAME' --human` or `goppi assessment paired-show --assessment 'NAME' --human`. The second command shows, for each version, how many results passed, failed, are missing, had a format error, or got no value from the grader. It also shows how many cases changed between pass and fail in the first run. Only `failed` counts failed answers. A pair that is `not compared` can hide a lost pass: tell the user about it. If the command succeeds but no line starts with `Baseline:`, goppi is 0.0.6 and does not show these counts. Count them from `--json`. For each case, use `--json`: `value` in `data.rows` is 1 for a pass, 0 for a failure and `null` for no result, for each case, version (`arm`) and run (`repeat_index`). goppi makes no decision about these answers. The second command gives `refused` if the answers are not graded yet. Read a result in `.goppi/external` with `goppi external show --import 'NAME' --human`. If it has three stages, use `goppi external staged-show --import 'NAME' --human`. The first command gives counts and makes no decision. The second command gives the state and the result of each stage.
- If you find no result, say so. It can be in a different directory. In this case, and if there is only the example, ask if the user means goppi itself, a run in a different directory, or a change that is not compared yet.
- If there is more than one run or stored result, give the name and the result of each, and ask which one the user means.

| The user asks you to | Go to |
| --- | --- |
| Install goppi and show that it works | [Show that goppi works](#show-that-goppi-works) |
| Explain a result, or say if they can adopt a change | [Read a stored run](#read-a-stored-run) |
| Say what a result that they give you means, or if exit code 0 is a pass | [How to read the result](#how-to-read-the-result) |
| Check a goppi result with a second command | [Check a run with eosa](#check-a-run-with-eosa) |
| Compare their own prompt or settings | [Compare a change of the user](#compare-a-change-of-the-user) |

Make a new directory outside the project of the user, because the example stores secret keys. Do not make it in `/tmp` or in another temporary directory. A project for a real comparison goes next to the example later, and the evaluated model could find the hidden answers there. The system can also delete the files. Run the commands of the next three sections in that directory. The parentheses keep you in it. If your tool starts each command in the project directory, start each command with `cd "/absolute/path/of/the/new/directory" &&`. For a run that exists, replace `goppi-try` in the commands with the absolute path of its project, in quotes. To read it, you do not need the new directory. To check it with `eosa`, you do.

### Show that goppi works

This example compares two synthetic versions. The version after the change is worse on purpose. It makes no model call and you do not need an API key.

The example can take one to three minutes. If the computer is busy, it takes longer. Set the time limit of your tool to 10 minutes, or run the command in the background. A long time between two lines of progress is usual. It does not mean that the command is blocked.

- If `goppi try` stops with `RUN_DIRECTORY_UNAVAILABLE`, goppi could not write and start programs in a temporary directory outside the project. This occurs if your tool permits writes only in the project. Ask the user to permit writes in `/tmp`. On macOS, permission for only the directory that `TMPDIR` names is usually not sufficient, because its path is too long. Then run the same command again. If it still stops, follow `Remediation` in the output.
- If your tool stopped the command before its end, the same command does not give a good result: it stops with `TRY_LOCK_STALE` or shows `incomplete`. Use a new directory, for example `goppi try --dir goppi-try-2 --scenario worse --human`, and use its name in the next commands.

```sh
goppi try --scenario worse --human
```

`goppi try` makes the directory `goppi-try`, runs the comparison, exports paired exchange v4, runs the installed `eosa check-result`, saves the raw `eosa` JSON to `goppi-try/.goppi/eosa-checks/try-1.json`, and prints one conclusion line, the reason, the JSON path, and the next action. With `eosa` installed, it prints `Result: worse; gate rejected; eosa checked` (and `(cd goppi-try && goppi gate --run try-1 --human)` exits with 3). Without `eosa`, it prints `eosa not checked (eosa_not_found)` with installation advice and `goppi gate` exits with 3. **This is the correct result for the worse example.** goppi found the worse version. The installation is not broken.

`goppi-try` holds one example. The same command shows the stored result again. A different scenario in the same directory stops with `SCENARIO_CONFLICT`. Give it a new directory, for example `goppi try --dir goppi-better --human`.

### Read a stored run

These commands read the example. For a different project, replace `goppi-try` with the directory that contains `.goppi`, and `try-1` with the name of the run.

```sh
(cd goppi-try && goppi run list --human)
(cd goppi-try && goppi run show --run try-1 --human)
(cd goppi-try && goppi run show --run try-1 --json)
```

The first command gives the names of the runs. The second command gives the result and its limits. The third command gives the same result as one line of JSON. `goppi gate`, as in the section before, gives the result again and an exit code for it. Use `goppi report --run try-1 --human` only if you must have more details, for example the number of `endpoint failures`. It shows more than one classification. The result is the word that `goppi gate` prints, not a different word from `goppi report`.

### Check a run with eosa

For comparison runs (`measurement_policy.v3`), `goppi try` and `goppi gate --run <alias> --human` automatically export paired exchange v4, run the installed `eosa check-result`, reconcile `eosa`'s `goppi` block against goppi's own result (showing the worse side on any disagreement), and save the raw `eosa` JSON under `.goppi/eosa-checks/<alias>.json` so large JSON output does not fill your context.

```sh
(cd goppi-try && goppi gate --run try-1 --human)
```

- `goppi gate` exits with `4` (`human_review_required`, `merge_authorized: false`) only when `eosa` checked the v4 exchange, passed, agreed with goppi, and concluded `human_review_required`.
- `goppi gate` exits with `3` (`rejected`) whenever `eosa` is missing, its first two version numbers differ, the format is unsupported, the check failed or rejected the record, or `eosa`'s `goppi` block disagrees with goppi.
- When `eosa` is skipped because of a version mismatch or unsupported format, read the `Selected eosa:` line to see which binary on `PATH` was picked. When a directory is world-writable, follow the `chmod` guidance in the output.
- Do not dump the entire saved `.goppi/eosa-checks/<alias>.json` file into your context if it is large; read only the summary fields you need.

### Compare a change of the user

The example does not tell you anything about the agent of the user. A real comparison needs decisions from the user, and it can cost money. Before you start, ask the user for these items:

1. The task, and real cases with the correct results.
2. The part of the prompt or the settings that changes.
3. The program that runs the agent. goppi can run only Pi and Claude Code, in the versions in [Supported environments](https://github.com/ntts9990/goppi/blob/main/README.md#supported-environments). For a different program, use [Assess external answers in pairs](https://github.com/ntts9990/goppi/blob/main/docs/EXTERNAL_PAIRED_ASSESSMENT.md).
4. The model, and the maximum cost. For an OpenAI-compatible endpoint that is not OpenRouter, ask for the token prices also. goppi does not know them.
5. If the model needs an API key, the name of the environment variable that contains it. Do not ask for the key. Claude Code needs an API key. A `claude.ai` login does not work. If the user has only a subscription, use [Assess external answers in pairs](https://github.com/ntts9990/goppi/blob/main/docs/EXTERNAL_PAIRED_ASSESSMENT.md).
6. The person who reviews the cases and approves them. You cannot do this approval.

To compare with Pi, you must have Pi, which is a separate installation. Ask the user before you install it. See [Install Pi](https://github.com/ntts9990/goppi/blob/main/docs/QUICKSTART.en.md#install-pi).

Then follow [First evaluation with your own agent](https://github.com/ntts9990/goppi/blob/main/docs/FIRST_OWN_EVALUATION.md) step by step:

- Its first step makes a new project next to `goppi-try` and copies a file from `goppi-try/.goppi/examples/local/better/`. If your example is `worse`, write `worse` in place of `better` in this path.
- It first runs only the current version. It can compare the change only if the current version fails at least one case. Tell the user this before the first run that costs money.
- Write the file with the cases in your own session, from the cases of the user. Do not use `goppi evalset generate`. It is not ready for use, and each try is a paid model call without a cost limit.
- Stop before each command that calls a model: `goppi baseline execute` and `goppi cycle`. Show the user the plan and the cost limit, and wait for a clear yes. The cost that goppi shows is an estimate. The bill can be higher than the limit.
- Do not copy the cases, the approval or the result of the example.

If the user has only one final answer to check, use [Assess one final answer](https://github.com/ntts9990/goppi/blob/main/docs/OPERATOR_ANSWER_ASSESSMENT.md). A person must review that case also.

## How to read the result

For default comparison runs (`measurement_policy.v3` / `goppi.local_run_view.v7`), read the first line of `goppi gate` first — for example `better (improvement_met, held_in). ... Gate human_review_required (eosa checked, exit 4).` or `worse (decline_confirmed, held_in). ... Gate rejected (result_not_accepted; eosa checked, exit 3).` — then read the `Eosa check:` and `Eosa JSON:` lines. For legacy self-improvement gate runs (`measurement_policy.v2`, such as `--scenario policy-better`), read the word after `goppi gate:` first, then read `Comparison result:` and `Required conditions:`, if they are there. The exit code alone is not sufficient.

**If the comparison result is `worse` (on the first line of a v7 run or after `Comparison result:` on a legacy v6 run), tell the user that the version after the change was worse in this run, also when the exit code is 0 or 2.**

| `goppi gate` prints | Exit code | Meaning | Tell the user |
| --- | --- | --- | --- |
| `rejected` | 3 | The change did not pass the rules of the plan, or the run stopped at a limit. This word alone does not mean that the change was worse. | If a line starts with `Required conditions: failed`, read the first point below this table. If not: goppi rejected the change. Give the observed change, the comparison result and the number of pairs. The user decides to keep the old version, or to revise the change and compare again. |
| `human_review_required` | 4 | Comparison run (`measurement_policy.v3`) passed `eosa check-result` and both agreed. | This is not an approval. A person must inspect the report and the saved `eosa` JSON before adopting the change. |
| `improvement_observed` | 4 | Legacy self-improvement gate run (`measurement_policy.v2`): the change was better in this run, not confirmed. | This is not an approval. A person must review the result. |
| `indeterminate` | 2 | The data does not give an answer. | There is no conclusion, also if `Observed change` or `Comparison result` is `better`. If `Comparison result` is `worse`, say that. |
| `incomplete` | 2 | A stage did not finish, or results are missing. For example, `goppi try` was stopped and then started again in the same directory. | There is no conclusion. Run the example again in a new directory. For a real run, ask the user first. |
| `screened` or `confirmed` | 0 | The change passed the checks of the plan that ran. `screened` means that the run stopped before its last stage. | This is not an approval. A person must review the result. Give the limits, and say if the last stage did not run. If `Comparison result` is `worse`, say that first. |
| `refused` | 3 | The command did not read a result, for example because the run name is wrong or the run did not finish. | This says nothing about the change. Correct the name, or run the example in a new directory. For a real run, ask the user first. |

- If the line `Required conditions: failed` contains `budget_exceeded`, the run reached its cost limit or its limit of runs (`max_cost_usd` or `max_runs` in the proposal) before the comparison was complete. There is no conclusion about the change, also if `Observed change` is `better`. If `Observed change` is `worse`, say that the part that ran was worse. Tell the user that the limit stopped the run, and give the cost, if goppi shows it. Do not tell the user to revise the change because of this result. Do not increase the limit or start a new run without a clear yes. For a different hard failure, give its name to the user.
- The default "better" example (`measurement_policy.v3`) gives `better` with `Gate human_review_required` (exit 4) when a matching `eosa` is installed, or `Gate rejected` (exit 3, `eosa_not_found`) without `eosa`. The legacy `--scenario policy-better` example (`measurement_policy.v2`) gives `improvement_observed` (exit 4).
- Give the line `Comparison result:` to the user with its reason, and each line between it and `Observed effect:`, for example `Decision:`. `unchanged` does not mean that there is no difference.
- If `goppi baseline execute` prints a line that starts with `Stopped by the`, `Cut answers:` or `Cut model responses:`, give it to the user, with the line `Reason:` if there is one. `Stopped by the` means that goppi stopped the agent at a limit of the plan and counted the attempt as failed. A cut answer stopped at a limit before it was complete, and goppi scored it as it is. Thus a failed case can come from the limit, and not from the agent.
- If there are lines with `Both failed:`, give all the numbers in these lines. `unchanged` can mean that the two versions failed on the same cases, or passed on the same cases. If the result is `incomplete`, give the numbers after `Pass to fail:` and `Fail to pass:` first. Say that they are only from the part that ran, and that there is no conclusion. The `Limitation:` lines can give the cause of the stop.
- `Pairs` is the number of comparisons, not the number of different cases. `missing` is the number of missing results. A comparison has two results, so it can count two times. If there is a line `Runs per task:`, the two numbers are about the first run of each task only, and `missing` is a number of comparisons. A missing result is not a zero and not a failure of the model. The two numbers do not include a stage that a limit or a failure stopped. Thus `missing: 0` does not mean that the comparison is complete.
- Read the line `Planned arm order:` of a real run. Current paired plans run the two sessions of a case one after the other under a sealed per-case schedule, so a problem that lasts for a time is shared by the two versions, but a short problem can still hit only one of them. Older fixed-order plans are no longer read (`VERSION_NOT_READ`). If `Observed change` is `better` or `worse`, run `goppi report` and read `endpoint failures` before you answer. They are the runs in which the agent did not finish in its time or budget, or gave no answer that goppi could check. goppi counts them as failures, so a version with more of them looks worse. If `baseline` has some, tell the user, and do not use a `better` result as evidence of an improvement until you know the cause. If `candidate` has some, tell the user that the cause of a `worse` result can be the change itself, or a limit or a slow provider. `goppi run show --run try-1 --include-attempts --human` gives the number for each reason, for example `agent_timeout`, for the two versions together. A line that starts with `Stopped by the` gives, for each version, how many of them stopped at the time limit or the output limit. See [Read a stop at a limit of the plan](https://github.com/ntts9990/goppi/blob/main/docs/FIRST_OWN_EVALUATION.md#read-a-stop-at-a-limit-of-the-plan) and [Run order and its limit](https://github.com/ntts9990/goppi/blob/main/docs/LOCAL_NATIVE_EVALUATION.md#run-order-and-its-limit).
- If a command says `the local run view cannot be read` (in JSON, `LOCAL_RUN_VIEW_UNREADABLE`) and exits with 3, there is no conclusion about the change. The run is stored. Give the user the cause (the line `Cause:`, or for `goppi try` the line `Remediation:`), and tell the user to keep the stored run and to report this as a goppi defect. Do not start a new run: it can fail in the same way and can cost money.
- `goppi run show` and `goppi report` exit with 0 also for a rejected change. `goppi run show` exits with 0 also if there is no such run or the run did not finish. Read the text, not the code.
- In JSON, `exit_code` tells you only that the command completed. It is 0 also for a rejected change. The result is in `classification` and `quality_exit_code`, and the names of the hard failures, for example `budget_exceeded`, are in `hard_failures`. These fields are in `data` for `goppi gate` and `goppi report`, and in `data.view` for `goppi run show`. If there is no `data.view`, read `data.reason_codes`, for example `run_not_found`.
- `merge_authorized` is `false` in each result, because goppi does not approve a merge.
- `goppi cycle` and `goppi baseline execute` can also exit with 3 and the status `refused` after a run that is finished and stored, for example with `RUN_MEASURED_NOTHING`, if no case has a result. That run can have cost money, and its name is used. Give the user the lines `ERROR:` and `Remediation:`. Do not start a new run without a clear yes.
- Exit code 0 from `eosa` means that it made a report. It does not mean that the change passed. `eosa` cannot tell you if the run occurred as the files record it.
- The text `Synthetic conformance only. This does not measure model efficacy.` (or `Limitation: Synthetic conformance only` on legacy `--scenario policy-better` runs, and `(synthetic example, not model or harness evidence)` in `goppi try`) means that the run did not use a model, as in the example. Such a run tells you nothing about the agent of the user.

A good answer about the example: "goppi rejected the change with `worse (decline_confirmed, held_in)` and `Gate rejected` (exit 3). In `held_in`, 12 recorded pairs without blanks gave 0 improved and 12 worsened, and `held_out` did not run (`not_run`). This is a synthetic example, so it tells us only that goppi works here. You decide what to do with a change."

## What not to say and not to do

- Do not say that a result is proven, verified or approved. Say what the command printed.
- Do not say that a change is safe to adopt or to merge. Give the result and its limits (the lines that start with `Limitation:`), and let the user decide.
- Do not say that an agent became better because the example shows `better`. The example is synthetic.
- Do not hide a `rejected` result, missing pairs or a limit. After you see the result, do not change cases or rules to get a different result. New cases need a new comparison, and a person must approve them first.
- Do not write a human approval yourself, and do not start a command that costs money without a clear yes.
- Do not delete `.goppi` or run `goppi init` again to repair a problem. The stored results are there.
- Do not share `.goppi`, and do not add it to Git. It contains secret keys, and the cases and checks that the agent must not see. goppi does not tell Git to ignore it.
- Do not write an API key in a command, in a plan or in your answer.

If a command stops, give the user the exact code, for example `SCENARIO_CONFLICT`, and the text after `Remediation:`, if there is one. In JSON, the exact code can be in `data`.

## Detailed documents

| Subject | Document |
| --- | --- |
| Each field of the example | [Quickstart](https://github.com/ntts9990/goppi/blob/main/docs/QUICKSTART.en.md) |
| All workflows, and what the evidence means | [Workflows and evidence](https://github.com/ntts9990/goppi/blob/main/docs/WORKFLOWS.md) |
| Compare two versions with a real agent | [Native evaluation](https://github.com/ntts9990/goppi/blob/main/docs/LOCAL_NATIVE_EVALUATION.md) |
| Contract for a loop in which an agent changes itself | [RSI gate contract](https://github.com/ntts9990/goppi/blob/main/docs/RSI_GATE_CONTRACT.md) |
| Connect a client through MCP | [MCP setup](https://github.com/ntts9990/goppi/blob/main/docs/MCP.md) |
| The export, and formats for other tools | [Paired export](https://github.com/ntts9990/goppi/blob/main/docs/PAIRED_EXPORT.md) |
| Operating systems, Node.js and known limits | [Support matrix](https://github.com/ntts9990/goppi/blob/main/docs/SUPPORT_MATRIX.md) |
| All commands of `eosa` | [eosa guide for agents](https://github.com/ntts9990/eosa/blob/main/AGENT_USAGE.md) |
