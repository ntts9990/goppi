# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Entries describe what was verified. Capabilities that were not measured are written as
limitations rather than omitted.

## [0.0.7] - 2027-01-02

Goppi now locks a question before a comparison: "is it better?" or "did it not get worse?". `goppi try`
and `goppi gate` then ask the installed eosa to calculate the result again. This version reads no
comparison run of 0.0.6 or earlier.

### Before you update

Finish the comparisons that you started with 0.0.6 or earlier. These things stop working or need a change:

- **Comparison runs of 0.0.6 and earlier.** `goppi report`, `goppi run show`, `goppi gate` and a new
  export refuse them with `VERSION_NOT_READ`. `goppi run list` shows them as `invalid`. The files do not
  change. Keep the project folder, and read or export these runs with `npx @ntts9990/goppi@0.0.6`.
  Baselines of 0.0.6, and the paired export files (v1 and v2) of 0.0.5 and 0.0.6, stay readable.
- **Project folders.** You can use the folder of your own project again, with a new plan and a new run
  alias. In an example folder that `goppi try` of an earlier version made, `goppi try` stops with
  `EXAMPLE_TEMPLATE_CHANGED`. Use a new folder, for example `goppi try --dir goppi-try-2`.
- **Plans and policies.** Goppi refuses `goppi.measurement_policy.v1`, native plan v1 and Docker plans
  v1 to v4, with their authoring files. Write a new plan with native authoring v2 or Docker authoring v5.
  `goppi config plan draft` writes a worksheet with policy v2, which is only for the next item. For
  another comparison, change `measurement_policy`, `gate_policy` and `independence_declared` as in
  `.goppi/examples/local/better/comparison-native-plan-authoring.json`, which `goppi try` writes.
- **`goppi.measurement_policy.v2`** is only for the gate of an agent that improves itself. Add
  `--for-self-improvement-gate` to the commands that seal, run and resume such a plan. In MCP, set
  `for_self_improvement_gate`. Without it, Goppi refuses with `VERSION_ONLY_FOR_THE_GATE`. For all other
  comparisons, use `goppi.measurement_policy.v3`.
- **`goppi aa`** uses policy v2, so it also needs `--for-self-improvement-gate`. This version cannot
  continue an A/A pair that 0.0.6 or earlier started and that has no result, also with this option.
  Finish it with the version that started it.
- **Scripts that run `goppi run export-paired`.** For a comparison with policy v3, such as the one that
  `goppi try` now makes, add `--exchange-format v4 --assignment-salt-output <new private directory>`.
  The default is still v1. Goppi refuses such a run in v1, v2 and v3, with
  `PAIRED_EXPORT_UNSUPPORTED_SOURCE` in the JSON.
- **`goppi gate` needs eosa.** For a comparison with policy v3, it exits with 4
  (`human_review_required`) only if eosa agrees. Without eosa, with an eosa that cannot read the record,
  or after a different result, it exits with 3. eosa 0.0.6 cannot read this record. Install both
  packages in version 0.0.7: `uv tool install eosa@latest`. For a Docker comparison with policy v3, the
  gate always exits with 3 (`export_unsupported_backend`), because there is no export for eosa yet.
- **`goppi assessment paired-grade` with eosa.** The file at `common_input_path` now has the format
  `goppi_eosa.paired_binary_common_input.v2`. eosa 0.0.6 cannot read it: `eosa statistics-paired` refuses
  it with `INVALID_INPUT` (exit code 2). Use eosa 0.0.7, which also reads the v1 files of Goppi 0.0.6.
- **Scripts that read `goppi gate` or `goppi report`.** With policy v3, `goppi gate` exits only with 3 or 4.
  A comparison without a conclusion, which gave 2 (`indeterminate`) in 0.0.6, now gives 3. The JSON has
  the run view `goppi.local_run_view.v7`: `classification` has values such as `better`, not
  `improvement_observed`, and `comparison_result`, `observed_change`, `hard_failures`, `accounting` and
  `limitations` are not at the top level. With policy v2, the exit codes and view v6 stay.
- **Other scripts.** `goppi --version` prints a code number after the version. If `goppi gate --json` cannot
  read the run view, it gives a refusal. The result of `statistics-paired` can be a v3 report. Lists of
  reasons and formats have new values. The entries below give the details.
- **RSI gate** (in `examples/rsi-gate/` of the repository, not in the npm package). The contract is
  version 2. Register the loop again: the gate does not accept a registration or a call of version 1.
  Your gate runner must also copy `unplanned_image_failures` from `goppi gate --json`. Without this
  value, the gate rejects the call.
  If your independent check runs `eosa statistics-ledger` with `statistics_synthesis_policy.v1`, add
  `--for-self-improvement-gate` for eosa 0.0.7. It refuses this policy without the option (exit code 2).
  eosa 0.0.6 does not know the option.
- **The way back.** 0.0.6 cannot read the comparison runs of this version.

### Added

- Comparison policy v3 (`goppi.measurement_policy.v3`). You set the question (`improvement` or
  `non_regression`), the improvement threshold and, for `non_regression`, the margin before the run. A
  blank result counts against the candidate. The report (`goppi.local_run_view.v7`) shows the question,
  the counts of each stage, the notices, the result and the reason. See
  [comparison policy v3](docs/MEASUREMENT_PROFILES.md#comparison-policy-v3).
- `goppi try` runs the example, exports the record, asks the installed `eosa check-result` to calculate
  the result again, and prints one conclusion line, the reason and the next action. It stores the answer of
  eosa in `.goppi/eosa-checks/<run>.json`. `goppi gate` makes the same check. If the two disagree, Goppi
  shows the worse result. Goppi does not run an eosa from the project folder or from a place that
  another user can change.
- `goppi run export-paired --exchange-format v4` writes the policy v3 comparison and its result for eosa.
  A Docker comparison with policy v3 has no v4 export yet.
- Goppi runs the two versions of a case one after the other. The plan seals which version goes first, and
  each version goes first in half of the cases. Before, all baseline sessions ran first, so a problem
  that lasted for some time could affect one version only. The seal output, `goppi run show` and
  `goppi report` show the order.
- A run shows if the harness selected a model that is not in the plan (`selected_model`), for each
  version and with the number of answers. Such a difference can cause the comparison result.
- Results show whether the evaluated program could read the hidden answers and the signing key:
  `private_data_access` is `possible`, `blocked` or `unknown`.
- Goppi can send its Pi requests to the Responses API of OpenAI. Use `request_api` in
  `runner.declared_model`, or `--request-api responses`. The results show the API of the requests.
- `thinking_level` and `--thinking-level` also accept `none`, `minimal`, `medium` and `xhigh` for an
  OpenAI-compatible endpoint. Goppi sends the selected level without a change.
- A plan can declare that the model accepts images (`input_types`, `--input-types text,image`). Pi then
  sends the images that the agent opens. Without it, Goppi sends only text, as before. Baseline runs and
  comparisons now show how many images did not reach the model, and how to correct it.
- `goppi baseline execute --human` shows the progress of each case in a terminal, on standard error.
- `goppi run statistics-paired` names each reason that blocks the result. Before, a missing result hid a
  rule that the policy does not assert, for example `fixed_sample_unasserted`. With two or more reasons,
  the report is `goppi_eosa.paired_binary_common_report.v3` and its result is
  `goppi_eosa.paired_binary_common_result.v3`. The new field `reasons` has all reasons, and `reason`
  stays the first. A program that accepts only v1 must add v3. With one reason or none, the bytes do not
  change. See [result version 3](docs/STATISTICS_COMMON_REASONS_V3.md).
- `goppi report --cost-records` compares recorded runs at the same cost, at the same time, and at both
  limits together. It counts how often the run with the higher score at the end is also ahead there, how
  often it is not, and how often the records do not show it. It also shows the cost frontier. It reads the
  draft format `goppi.cost_score_records.v1`, and `--json` gives the draft format
  `goppi.cost_score_report.v1`. It makes no decision.
- `goppi --version` also prints a number for the installed code, for example `(code 7172dc1addd1)`. It is
  the start of the `build_digest` in the records of that Goppi, so you can compare a result with an
  installation. It is `unknown` for a source checkout and for a package that Goppi cannot check. See
  [Installed code number](docs/PAIRED_EXPORT.md#installed-code-number).
- `goppi external` records results from a runner that Goppi did not start. The commands are `declare`,
  `review`, `reserve`, `attach`, `grade`, `show` and `export-common`. You store the declaration and its
  review before the first attachment. `attach` checks the nonce of the slot, the arm identity and the
  declared forbidden fields. `export-common` writes the input for `statistics-paired`. Goppi does not
  authenticate the runner or the reviewer.
- `goppi external export-paired` writes a closed import as an exchange of external results.
  `goppi run verify-paired` reads it and counts who judged each slot. eosa 0.0.7 reads it with
  `eosa statistics-paired --external`. eosa 0.0.6 refuses it.
- `goppi external staged-*` seals three stages before the first attachment. A stage opens only after the
  gate of the earlier stage is `screened`. External held-out evidence never gives `confirmed`, but a
  failed `disqualifying` claim gives `rejected` at each stage. A stage with too few cases to reach its
  alpha is `indeterminate`. `staged-export` writes a separate exchange. `goppi run verify-paired` reads
  it, but eosa does not. `goppi external list`, the MCP tools `goppi_list_external` and
  `goppi_get_external`, and the Pi command `/goppi-external` read stored imports. They return no private
  case text and no value of a fixed condition.
- `goppi assessment` can grade a repository. A `goppi.external_paired_plan.v2` plan can hold `repo_head`
  cases. `paired-submit --bundle` reads the bundle and runs nothing. `paired-grade` builds and runs the
  repository only in Docker containers without a network, and reports `build_failure` and
  `infrastructure_failure` apart from a verdict. A build failure has no value in the statistics of this
  release. The automatic tests use a fake Docker.
- `goppi assessment paired-grade --human` and `paired-show --human` show how many results of each version
  passed, failed, are missing, had a format error, or got no value from the grader. They also show how
  many pairs of the first run went from pass to fail and from fail to pass. The text `grader failures` is
  now `no value from the grader`. Goppi does not judge external answers.
- `goppi run list`, the help text and `/goppi-runs` in Pi name the commands that open external results.
- The seal of a policy v2 plan shows a `Limitation:` line if the plan has too few approved cases, or if a
  pass by chance is more probable than the plan allows. The seal does not refuse the plan, and the exit
  code stays 0.
- `goppi config plan seal` and `goppi config docker-plan seal` now say when a comparison with policy v3
  has too few cases for `better`, or for `not_worse` if no case changes. If more cases can help, they
  also say how many cases are needed. Goppi does not refuse to seal such a plan, and sealed plans do
  not change. See [comparison policy v3](docs/MEASUREMENT_PROFILES.md#comparison-policy-v3).
- When a comparison with policy v3 ends `unchanged` or `inconclusive` because an improvement or a margin
  was not met, the `Next:` line now says that too few cases can be the cause, and how to test again. If
  the record has missing outcomes or stops of the new version, the line names them first. Goppi does not
  calculate the cause. `goppi report`, `goppi run show`, `goppi gate` and `goppi try` give the same
  advice, if eosa agrees or did not run.
  When you test again, use new cases. Do not repeat the test until the result is `better`: each repeat
  makes it more likely that `better` occurs by chance.
- Two new values of `comparison_result_reason`, `observed_better_too_few_pairs` and
  `observed_worse_too_few_pairs`, show that no result could meet the rule, because a stage has fewer
  complete pairs than `minimum_pairs`. A program that reads the reasons strictly must accept them.
- When `goppi task run`, `task evaluate` or `task check` with `--human` ends with an error, the last line
  says how to correct it: `고칠 방법:` in a Korean locale and `Fix:` in all others.
- `goppi doctor` reports `GOPPI_DIRECTORY_TRACKED` if Git already tracks files in `.goppi/`, and
  `GOPPI_DIRECTORY_NOT_IGNORED` if the next `git add .` can add them. If Goppi cannot ask Git, it reports
  `GOPPI_DIRECTORY_GIT_UNCHECKED`.

### Changed

- **유지관리자 결정(2026-12-24):** Versions `0.0.x` do not keep backward compatibility. This replaces
  the baseline that the `0.0.3` entry below describes. Plans, policies, records and commands of an
  earlier `0.0.x` version can stop working in a later one. Finish an experiment with the version that
  started it. See [Versions and compatibility](README.md#versions-and-compatibility).
- `goppi report`, `measure`, `cycle`, `run show` and `try` exit with 3 if Goppi cannot read the run view
  that it made of a stored run. Before, they exited with 0 and could show a classification. JSON output,
  also that of `goppi gate`, is a refusal with `LOCAL_RUN_VIEW_UNREADABLE` and the cause. The MCP tools
  give an error without a verdict, and the Pi commands show an error.
- A Pi run whose plan declares token prices stops if the harness selects a model that is not in the plan
  (`SELECTED_MODEL_CHANGED`, exit code 3), because the cost would be wrong. A run through OpenRouter
  continues, because the provider reports its cost. `goppi run export-paired` refuses a run with such a
  change (`PAIRED_EXPORT_SELECTED_MODEL_CHANGED`).
- When a Pi session reaches its time limit while its first model request is still open, Goppi can
  calculate the highest cost of that request from the token prices of the plan. The run continues only
  while the reported cost, these maximums and the cost limit of the next session fit in the approved
  budget. The reported cost never includes the maximum, and the output shows it in one
  `Unknown-cost sessions:` line with "at most". Claude Code runs, OpenRouter, plans without prices,
  harnesses with Pi extensions, and requests with an image still stop with `cost_unknown`. A session
  without a complete model answer also stops the run with `cost_unknown` if its output is cut or cannot be
  read, or if it reaches an output limit (`stdout_bytes` or `stderr_bytes`, in Docker `output_bytes`) and
  not the time limit. A later session can exceed its own case limit, and Goppi trusts the provider to keep
  `max_tokens`.
- A native Claude run stops at the first case when the provider refuses the billing of the account
  (`CLAUDE_BILLING_REFUSED`) or does not find the model or the address (`CLAUDE_MODEL_NOT_FOUND`). Before,
  Goppi started each later case, and each one failed in the same way. The run stops only while no case
  has an outcome.
- `goppi task run`, `task evaluate` and `task check` with `--human` keep one record for each different
  result, in one private directory for each user (`goppi-task-output-<user ID>` in the temporary
  directory). Before, each call made a new directory. Goppi does not delete a record. For a task that does
  not exist, they keep no record: the third line is `Record: none.` The exit code and the JSON output do
  not change.
- `paired-submit` refuses a `repo_head` artifact for a case that takes a text with
  `EXTERNAL_PAIRED_ARTIFACT_KIND_MISMATCH`, in place of `EXTERNAL_PAIRED_REPO_HEAD_NOT_GRADED`. The slot
  stays open.
- If you stop `paired-grade` with Ctrl+C or SIGTERM, it completes the verifier that runs, removes its
  containers, writes no report, and ends with `EXTERNAL_PAIRED_GRADING_STOPPED`.
- The [RSI gate contract](docs/RSI_GATE_CONTRACT.md) is version 2. The gate rejects a candidate when the
  baseline of its comparison is not the version in use. A registration can have 6, 12, 20, 24, 36 or
  50 pairs. The gate refuses a policy or plan that it cannot use before it uses a sealed call.
- `goppi try` and other native runs take less time, because Goppi calculates the hash of the same program
  file only once for each check. In one test on Linux, `goppi try` took 36 seconds in place of 47.
  `goppi --help` starts faster too.
- The proposal check refuses more shell commands, such as `/bin/bash -c` and `/bin/zsh -c`. It can also
  refuse a line of plain text that looks like one.
- The [exchange contract](docs/EXCHANGE_CONTRACT.md) with eosa is version `1.3.0`. Since `1.1.0`, it adds
  `paired-run-exchange.v4`, `paired-binary-common.v3`, `paired-binary-common-report.v3`,
  `paired-binary-common-input.v2` and `external-paired-exchange.v1`.

### Removed

- `goppi.measurement_policy.v1`; `goppi.local_native_cycle_plan.v1`; `goppi.local_docker_cycle_plan.v1`
  to `v4`; the authoring versions of these plans; `goppi.local_run_result.v1` to `v3`; and
  `goppi.local_run_view.v1` to `v5`. Goppi refuses each with `VERSION_NOT_READ` (exit code 3) and says
  what to do. With the plans, the run order "all baseline sessions first" is gone.

### Fixed

- The gate for an agent that improves itself (`examples/rsi-gate/` of the repository) now rejects a run
  in which a test failed after the model opened an image, if the plan does not declare that the model
  accepts images. Goppi does not send the image to such a model, so the test can fail for that reason.
  Before, the gate could send such a run to a person as an improvement. One failed test of either version
  is sufficient: a wrong answer, a refusal, an empty answer, a timeout or a stop at a limit. The reason is
  `unplanned_image_failure`. A right answer after an image does not reject. See
  [Failed tests after an image](docs/RSI_GATE_CONTRACT.md#failed-tests-after-an-image).
- A run that stops before its end now grades the sessions that had finished. Before, it graded none of
  them. This includes a session that ended with an answer but whose cost is unknown. Grading runs only
  the local verifier and starts no session. The run stays `partial`, or its stage stays closed, and a
  session without a result stays `missing`.
  - `goppi baseline execute` counts these sessions, `goppi run export-baseline` exports them, and the
    output says why the run stopped (`stop` in JSON). A stopped baseline can now exit with 0. Exit code 0
    does not mean that every case ran: read `status` and `missing`, and do not compute a rate.
  - `goppi cycle` keeps these grades in `stopped_stage_grades`. They are not a comparison: the gate, the
    classification and the exit codes do not read them.
  - `goppi baseline execute` handles Ctrl+C and SIGTERM as `goppi cycle` does. The exit code is 130 or 143.
- `git add .` no longer adds the signing keys and the hidden cases of a project. When Goppi creates
  `.goppi/`, it writes `.goppi/.gitignore` with the line `*`. In an older project, the next command that
  writes a record adds the file. If this version started `goppi config identity adopt` and it stopped
  before the end, continue with this version. Version 0.0.6 can continue only after you delete
  `.goppi/.gitignore`.
- The `Next:` line of a run that its approved limit stopped no longer tells you to revise the proposal. It
  says that there is no conclusion, and that a person must decide whether to start a new run. The line of
  a run that stopped at `same_batch` names the `same_batch` evidence.
- If you run `goppi gate`, `goppi report` or another command that reads stored results in a folder that is
  not a goppi project, goppi says so (`PROJECT_NOT_FOUND`) and tells you which folder to go to. Before,
  it said that the integrity key was missing.
- `goppi try` shows a warning when an agent run of the example did not end before the time limit or failed
  for a different reason. Such a run counts as a wrong answer. In the JSON result, `run_clean` is then
  `false` and `run_warning` has the same text.
- `goppi --version` no longer fails in a directory that was removed, or when the program that reads its
  output stops early.
- When Claude Code does not start because bubblewrap is missing, Goppi says so
  (`CLAUDE_BUBBLEWRAP_REQUIRED`) and tells how to install it. For another error before the first result,
  `CLAUDE_CLI_FAILED` gives a command that shows the error of Claude Code. When an error without a name
  ends an answer that had started, the screen tells this (`error_after_answer_start`).
- `goppi task run` refuses a provider key that the gateway would refuse (`credential_invalid`) before it
  spends the grant.
- `goppi task evaluate --human` names the reason that stopped this command, and not the reason of an
  earlier one. If Docker did not show the start of the test container and attempts remain, it gives
  `evaluation_infrastructure_unobserved` and tells you to check Docker and try again. In the JSON output,
  in `goppi task result` and in the MCP tool `goppi_get_task`, `reason_code` has this value. Before, it
  was `null`.
- `goppi world check-docker`, `show-attempt`, `show-check` and `show-observation` no longer say that a
  Docker attempt has no record when its folder moved away and back during the lookup.
- If the gateway container of an interrupted task attempt appears late, the next recovery finds and removes
  it. This container has the API key. Before, Goppi could record it as removed while it still existed.
- When Goppi and its supervisor are both killed, the next run no longer removes the run directory of a
  program that still runs. If Goppi cannot tell, it keeps the directory and says when you can remove it.
- `goppi mcp` and `goppi cycle` stop sooner if they get a stop signal while Goppi measures its package.
- Goppi no longer refuses a verifier bundle, such as one from browserify, that has all its modules. A
  refusal names the link in a harness, a second way to load a package that has only `exports`, a path that
  Goppi cannot read, or the place that has no free space.
- Run records and exports keep the build digest of Goppi when another project installs the same package at
  the same time and only a hard link changes. See
  [Producer build records](docs/PAIRED_EXPORT.md#producer-build-records).
- The report of a local run states the same cost in the same words at the top and in its accounting. In
  the rare case that only the second read of a baseline plan fails, a cost of 0 without a cost source is
  now unknown and not `$0`.
- The Ubuntu installer:
  - It no longer uses a Python without `uuid`, `ctypes` or `zlib`, on which eosa does not start. It uses
    the `python3` of Ubuntu instead.
  - When the eosa that it installed does not start, the next run installs it again.
  - It does not replace a file or link of your own in the place of `eosa` and `eosa-mcp`. It exits with 10
    and prints the `mv` command that keeps yours under another name.
  - `--only eosa` ends with how to install Pi when goppi is already installed.
- The Codex submission example starts on Linux when `TMPDIR` is not set or is in `/tmp`, and stops after
  about one minute if the Codex sandbox does not answer. It lets the commands of Codex read only the
  program of Codex. If it cannot read `/proc` in the sandbox, install Codex in a system directory such as
  `/usr/local`. The submission examples warn if all commands of a run failed.
- `docs/LOCAL_NATIVE_EVALUATION.md` runs the installed `goppi` command. Before, five commands used `npx`
  with the name `goppi`, which is not the name of this package.

### Security

- `goppi task run` no longer stores the answer of a provider when the answer is an error. The records keep
  the HTTP status code and a reason that Goppi chose.
- `scripts/pack-release.mjs` checks the name and content of every file in the npm tarball with the rules
  of the public snapshot. Before, no check read the build output in `dist/`. A finding stops the pack.

### Known limitations

- Records that `goppi task run` of 0.0.6 or earlier wrote can have the text of a provider error, and a
  part of the API key in it. Goppi does not change these files. Do not share the evidence project.
- For a baseline that this version stopped early, or that has an image count, a new stop reason or a new
  setting such as `request_api`, 0.0.6 gives `BASELINE_DISCOVERY_ARTIFACT_INVALID`. The record is not
  damaged. Read it with this version.
- For HTTP 400, Goppi cannot tell an empty balance from an error text that repeats a case with the
  sentence "credit balance is too low". Such a case can stop a run that has no outcome yet.
- With the Responses API, Pi does not report the model name in the response, so Goppi does not check it.
  If one response has a `commentary` text and a `final_answer`, Goppi joins the two texts, and a verifier
  that needs an exact answer can count a correct answer as wrong. Goppi does not support this API for
  OpenRouter, and `goppi task` uses only Chat Completions. Only some models and levels were tried.
- `goppi aa`, the sealed final test and a stopped arm under Docker isolated JSON scoring are not graded
  after a stop.
- The result of a comparison with policy v3 does not say that your own team wrote the verifier, or that
  the cost was not measured. Check both before you decide. This is planned for a later version.
- If an outside problem stops both versions on a case before they answer, Goppi cannot run the two again
  for this case only. The case stays without a result. For a complete comparison, make a new run.
- In eosa, the old policy of the self-improvement gate can give the opposite conclusion without a warning.
  This occurs if 1 means a bad event, such as a leaked secret, and `statistics_synthesis_policy.v1` has
  `harm_margin`: more bad events then look like no harm. **If 1 means a bad event, use
  `statistics_synthesis_policy.v4`** with `"one_means": "bad_event"` and a limit in `max_violations`. It
  refuses `harm_margin` for such data.
- In a run for the self-improvement gate (policy v2), `catastrophe_absence` (no critical failure) and
  `selection_validity` (the candidate was selected before the test) pass, although Goppi does not measure
  them. Do not read these two as checked. Check them yourself before you accept a candidate.
- The self-improvement gate does not find a test that failed because Pi could not open a broken image
  file. The output has no sign of it, and the gate can send such a run to a person as an improvement.
  Check the image files of your cases before the run.
- The same gate does not find a test that stopped at the output limit (`stdout_bytes`) because of a large
  image. The output shows the stops in `limit_stops`. Look there before you accept a candidate, and use
  smaller images or a higher limit.
- On macOS, commands that Codex runs in the Codex submission example can read and change other files in
  `/var/tmp`. Do not keep private files there, and do not set `TMPDIR` to a directory in it. See the
  [README of the example](examples/external-submission/README.md).
- The safety check of a proposal does not refuse a shell command in a list without quotation marks, such
  as `[bash, -c, ls]`. The check does not run the proposal. A person must review each proposal before a
  run uses it, so look for such lines.
- In a baseline run and in a comparison, Goppi does not send an instruction that starts with `@` to Pi,
  because Pi can read it as a file name. With and without Docker, the run stops at this case with the cause
  `instruction_unrepresentable`, and starts no later case. The cases before it can have a cost. Before you
  start, find such instructions and start them with a different character. `goppi task run` does not have
  this limit: it sends a text that starts with `@` to the model as text.

### Release and development checks

These changes are for the people who release goppi. They do not change the installed commands.

- The `agent-run` check of the release gate runs the oldest and the newest Claude Code version that Goppi
  accepts, now `2.1.341` and `2.1.356`. In `result.json`, `agent_run.claude_code` is now a list, and
  `agent_run.tests` is gone.
- The `eosa` check of the release gate exports in formats v1, v2 and v4. For v4, `eosa check-result` must
  calculate the recorded result again, and `goppi run verify-paired` must accept the files.
- The release checks compare the exchange contract copy of eosa with its `pins.json` and with the
  contract of goppi, and allow a newer contract version in eosa. The release gate also checks the contract
  path and SHA-256 in the release pin of eosa.
- The release gate refuses a tarball that `scripts/pack-release.mjs` did not check. It does not start when
  `git rev-parse --local-env-vars` does not list the variables that bind Git to one repository, and it
  gives its first Git command only `PATH`.
- The npm check after a publication reads again after a temporary error. The whole wait stays 20 minutes,
  and other bytes still stop the job at once. If npm lists a version without a tarball address, the plan
  stops before publication.
- When the Release workflow cannot compare a tag or a commit on GitHub, it gives the reason and hides
  tokens. It stops if the comparison gives a count that disagrees with the status.
- `scripts/check-published-pair.mjs` and the release checks refuse values that are not text, and an
  exchange contract file that holds no JSON object.

## [0.0.6] - 2026-12-24

### Added

- `goppi assessment paired-seal`, `paired-submit`, and `paired-grade` accept external final answers
  or patch text. The sealed plan fixes cases, repeats, and both commits. Submissions have no verdict.
  The private report separates missing slots, format errors, and verifier failures.
  It exports input files for eosa `pair-binary` and `statistics-paired`. The result has
  `evidence_grade: "external_submission"` and `grader_isolation: "prompt_only"`.
  Human review is required. The current CLI cannot verify a stronger isolation level.
  The sealed plan records the isolation level. `paired-show` checks both retained eosa input
  files against the signed report. Eosa direct input does not authenticate this local binding.
- `goppi assessment paired-submit` also accepts `goppi.external_paired_submission.v2`. This draft
  format names the case, the arm, and the repeat. It holds a final answer, a patch, or a `repo_head`
  artifact: a commit SHA, a bundle hash, and a build script path. It also holds the tool name and
  version, and optional agent count, agent hours, cost, and times. These values are
  `operator_declared_unverified`. The report keeps them and counts submitted slots with no cost in
  `cost_declarations`. No verdict and no eosa input uses them. The format has no verdict or score
  field, and an unknown field is a format error. This release does not grade `repo_head`:
  `paired-submit` refuses it and keeps the slot open. The npm package includes the JSON Schema.
- `goppi.external_paired_submission.v2` has an optional field `tool.model` for the name of the model.
  You declare this name, and Goppi does not check it. `paired-grade` and `paired-show` compare the
  tool name, version, and model of the baseline and the candidate. The report field `tool_comparison`
  and the `--human` output show if they are different, mixed in one arm, or not comparable. A model
  that is not declared is unknown. The comparison does not change a verdict, the exit code, or an eosa
  input file.
- `paired-submit` accepts a submission file of 1 MiB or less.
- `paired-grade` closes the submissions before it grades and makes every empty slot final as missing.
  They stay closed if the grading stops. If a stored submission changes while the verifiers run, the
  grading ends without a report.
- A native plan can seal an optional analysis plan (`goppi.analysis_plan.v1`) before a stage runs.
  It holds the shape-only Eosa `statistics_selection_input.v1` declaration, test families with the
  Holm adjustment, one primary specification and robustness options. Sealing applies the Eosa
  declaration's ranges and cross-field checks. The counts in the declaration are planned values.
  The plan digest covers the analysis plan.
  A plan without it keeps its earlier digest. Gates and their results do not change.
- `goppi run export-paired --exchange-format v3` adds the sealed analysis plan and its digest to
  the v2 execution document. v1 stays the default. The v1 and v2 bytes do not change. A run whose
  plan has no analysis plan is refused with `PAIRED_EXPORT_UNSUPPORTED_SOURCE`.
  `verify-paired` and `statistics-paired` read v3. Eosa does not read v3 yet.
- The release gate has an `agent-run` check. The manual Linux workflow runs the installed Claude Code
  CLI on the commit that the gate judges, with no network and a fake provider. `result.json` keeps
  the schema `goppi.release_gate_result.v1` and has a new field, `agent_run`. The field records the
  tested commit, the result and the run link. A candidate now needs the Linux run: a macOS run alone
  ends as `incomplete`.
- goppi and eosa have one [exchange contract](docs/EXCHANGE_CONTRACT.md), version `1.1.0`. It
  records the schemas, examples and SHA-256 of seven formats that goppi and eosa both handle.
  eosa imports the same files by their digest. The goppi quick gate makes new exports with synthetic
  local runs and compares them with the contract. It fails if a format changes and eosa has not
  accepted the new contract. The contract does not contain paired v3 or the external submission
  formats.
- Two examples in `examples/external-submission` run a sealed plan with your Codex CLI or your Claude
  Code CLI and submit each answer or patch. They need an API key in a variable, a run limit, and a
  cost or token limit. `--saved-sign-in` selects the saved sign-in of the CLI. A ledger keeps the
  limits of a plan across starts. The CLI gets a new environment without the project path. Do not use
  the results as evidence for hidden tests. Automatic tests use fake CLIs. On macOS (arm64), each real
  CLI also completed a plan of eight runs with an API key. Linux, `--artifact patch`, and
  `--saved-sign-in` were not tested with a real account.
- The two examples declare the model in `tool.model` and keep it in the ledger. The name is the one that
  the CLI reports, or the one of `--model` if the CLI reports none. If Claude Code reports many, a
  `Stop` hook shows the main one. If the name cannot be used, the example files the result without it.
  All runs of a plan must have the same `--model` and `--artifact`. If they change after the first run,
  or if an older ledger does not have them, no run starts. On Linux, the Codex example examines the
  sandbox of Codex before the first run. If the sandbox cannot run a command, no run starts.
- The public Release workflow installs goppi with eosa from PyPI and checks that they work together,
  before the npm approval and again after publication. `0.0.6` has four same-series patch pairs and
  the exact three-package candidate. npm publication needs every pair to pass. The check refuses a
  yanked eosa release, a wheel that differs from the hash PyPI lists, and a goppi tarball that
  differs from npm's recorded integrity or the tag's SHA-256.
- A release tag's message must have a line `eosa commit: <40 lowercase hex digits>` beside the
  tarball SHA-256. The check reads the eosa commit there, because that commit records the goppi
  commit and so cannot be named inside it. A version without a pair list, a prerelease included, is
  refused when its tag is read.
- A synthetic Korean verdict regression set covers 37 deterministic verifier cases and 36 English
  pairs. The Hangul script property case has no equivalent English pair. The full quality gate
  includes the regression test.
- The baseline v2 export can say that the tokens are known and the cost is unknown
  (`usage.status: "cost_unknown"`). The export also writes the source of a known cost of an
  `openai_compatible` run: `user_declared_token_prices` or `provider_reported`. Only a file with one
  of the new values has the new extended schema. A response of such a run that reported 0 tokens now
  has an unknown usage, not 0, with the schema as before. All other files keep their bytes.
- `experiments/aa-rate/` holds the pre-registration document, the file formats and the commands
  of the A/A rate study. The study measures how often the pass rule of goppi gives an improvement
  signal when it compares one configuration with a second copy of itself. This version has no
  runner and no measurement result. The goppi commands and their outputs do not change.
- The release gate has an `eosa-acceptance` check. The eosa commit that accepted the exchange
  contract must be in the history of eosa `main` and of the eosa commit given with `--eosa-ref`. The
  release workflow makes two comparisons with the tag of the pinned eosa version before publication.
  It stops if the tag does not contain that commit, or if the tag does not contain the eosa commit
  that the release gate tested.
- A contract for the gate of a self-improvement loop: `docs/RSI_GATE_CONTRACT.md`, the schema
  `goppi.rsi_gate_result.v1` and an example with synthetic inputs in `examples/rsi-gate/`. The gate
  rejects a candidate or sends it to a person. It never approves. The registration fixes the harm
  margin, the stage and the policy file of the independent check. The gate rejects a check that used
  other values. When the evidence is valid, the result shows the registered values and the used
  values. It also tells when the cost and time limit of Eosa was not checked. Only a better result
  of Goppi that the independent check passed goes to a person. These are repository files: the npm
  package does not include them, and no command is added.
- A Pi plan for an OpenAI-compatible endpoint has a new object, `runner.declared_model`
  (`goppi.pi_declared_model.v1`). It holds the token prices of the model in US dollars for one
  million tokens. It also states whether the model accepts the `reasoning_effort` request field.
  `goppi config baseline-plan draft` and
  `goppi config plan profile --context baseline-no-extensions` have the new options
  `--token-prices`, `--reasoning-field` and `--thinking-level`.
- A baseline result has the new fields `cost_source` and `thinking_level_sent`. The paired report
  and its JSON have the same facts. `cost_source` is `user_declared_token_prices` or
  `provider_reported`. Neither cost is a bill.
- `goppi run show --include-attempts` has the optional field `provider_errors` in
  `goppi.run_attempt_diagnostics.v1`. It gives the number of runner attempts for each kind of
  provider error and HTTP status code. It counts attempts, not cases. If the field is absent, no
  retained attempt has a stored provider error. This does not show that the provider returned no
  error.
- `AGENT_USAGE.md` is a one-page guide for an agent that uses Goppi for a user. It tells the agent
  what to install, which command to use for each task, how to read the result, and what not to say.
  Both READMEs tell an agent to read it first. The npm package does not include it.
- Goppi now records each model name that the provider reported and that is not the requested name.
  `goppi baseline inspect` and `goppi report` show these names. `goppi cycle` shows them if the two
  arms had different names or if one arm had more than one name. A name does not prove which model
  answered.
- When the verifier gave no verdict for some answers, `goppi cycle` and `goppi baseline execute`
  show the number and how to check the verifier without a model call.
- The result of a run now shows how many answers the provider cut, and why. If a comparison has cut
  answers and an observed change of `better`, `worse` or `unchanged`, Goppi adds a caution, also
  when both arms have the same number. `goppi cycle`, `goppi report`, `goppi gate`, `goppi run show`
  and `goppi baseline` show the same lines, and their JSON has `cut_answers`. A cut answer is still
  scored as it is. An attempt that has no answer because the provider cut its tool calls until the
  step limit also counts as a cut answer. For a Claude Code run, Goppi does not check this.
- `runner.declared_model` has the new optional field `output_limit_request_field`, and
  `goppi config baseline-plan draft` and `goppi config plan profile` have the new option
  `--output-limit-field`. Use it for a model that accepts only `max_completion_tokens`.
- The result of a baseline run shows the provider errors by kind and status code
  (`provider_errors`). After a status code 400, Goppi names the usual causes and the options that
  can help.
- Goppi stops an attempt that prints more than the plan allows or that reaches the time limit, and
  counts it as failed, although the agent could solve the case. The result of a run now says how
  many attempts of each arm each limit stopped, and names the setting and its value. `goppi cycle`,
  `goppi gate`, `goppi report`, `goppi run show`, `goppi baseline execute` and
  `goppi baseline inspect` show the lines, and their JSON has `limit_stops`. To check a comparison
  that Goppi 0.0.5 already finished, use `goppi run show --run <run-name> --human` in this version.
  An attempt that a limit of the plan stopped does not also count as a cut answer: `cut_answers` has
  it in `stopped_before_answer`.
- `goppi baseline prepare` now says when a case has a longer time limit than the plan. Goppi uses
  the lower limit.
- Both READMEs have a short text that you can copy and send to your agent. It has the address of
  `AGENT_USAGE.md` and one request. If a user asks only "Can I adopt this?", the guide tells the
  agent to find and read the stored runs of that user first.
- Native Claude runs accept Claude Code `2.1.341` and `2.1.345` to `2.1.356`. `0.0.5` accepted only
  `2.1.341`. Goppi keeps a list of tested versions. The real CLI of each version completed a
  baseline and a paired comparison on macOS arm64 and Linux x64 with a fake local provider.
  `docs/CLAUDE_CODE_VERSIONS.md` explains how to add a version without a real account.
- Records of native Claude runs keep the CLI version, the sign-in that the CLI reported and, for a
  failed attempt, a fixed error kind and the HTTP status, or the exit code or signal of a crash.
  When a run stops at another model name, the record and the error show that name. Goppi does not
  keep the error text of the provider in these fields. A comparison whose two sides ran different
  versions is refused.
- `docs/REPORT_GUIDE.md` tells how to write a report from measurement results. The package includes it.
- The Markdown report shows the planned and complete pairs of each stage and the missing slots by
  reason. It marks the counts that goppi does not measure as `not measured`.
- goppi records the execution time of each stage in the optional field `execution_time` of
  `goppi.cycle_stage_artifact.v1`. In `goppi.review_report.v1`, `time` can now be `measured`, in
  microseconds. It stays `not_measured` if a stage has no valid direct time, for example in an older
  record. goppi 0.0.5 and earlier refuse a stage artifact that has the new field.
- If Docker gives no finish time, the receipt has `observed_finished_at: null`, `duration_ms: null`
  and `duration_unavailable_reason: docker_finish_time_missing`. goppi does not use its own clock
  instead.
- goppi shows a `Limitation:` line when the number of case pairs makes a wrong pass more likely than
  the target, and when there are too many pairs for this calculation. This applies only to a plan
  that declares its own criteria (policy v2). The line does not change a result or an exit code.

### Changed

- The Ubuntu installer installs eosa 0.0.6 beside goppi, with `uv tool install`. `--only goppi`
  installs goppi alone, as before. `--only eosa` installs eosa alone and installs no Node.js. The
  installer uses your uv when it is 0.4.0 or newer. Otherwise it downloads a pinned uv, checks its
  SHA-256 and does not put it on your PATH. eosa runs on a Python 3.12 or newer that uv finds. Only
  when uv finds none, the installer installs Ubuntu's `python3` with `apt-get`, which needs
  administrator rights. Without them, it stops and prints the command to run. It does not replace an
  eosa that you installed, and says how to replace it. The new exit codes are 9 when uv or Python
  could not be installed, 10 when eosa could not be installed or another eosa was left as it is, and
  11 when eosa's first check failed. Exit codes 0 to 8 keep their meaning.
- Node.js 26 is supported from 26.15.1. That version fixes
  [CVE-2026-143945](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability)
  in `JSON.parse()`, which does not affect Node.js 24. `package.json` engines are `^24.0.0 || ^26.15.1`, matching the
  runtime gate. `goppi try`, `init`, `init example` and `doctor` refuse an older 26.x with
  `NODE_VERSION_UNSUPPORTED`, and the message names the releases to use. Other commands do not check
  the Node.js version, as before. Building from source also needs 26.15.1 or later on Node.js 26.
  Node.js 24 support does not change: any 24.x release, and 24.11.0 or later to build.
  The installed package completed `goppi try` with Homebrew Node 26.15.1 on macOS arm64.
- Newly authored JSON compare cases apply NFC to string keys and values before comparison. They
  refuse keys that become duplicates after NFC. Existing sealed v1 and v2 plans keep their original
  program bytes and comparison results. JSON answer refusals keep their machine reason. With a
  Korean locale, task test errors include a Korean message and a correction in CLI error v2.
- Goppi no longer installs Pi or an AI provider SDK. An install adds only
  `@modelcontextprotocol/server`, `@modelcontextprotocol/core` and `zod`. To evaluate with Pi,
  install it yourself: `npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.8.0`.
  Goppi uses the `pi` command in the new `GOPPI_PI_EXECUTABLE` variable, a Pi beside Goppi, or the
  `pi` command on `PATH`, in this order. If the variable is set, Goppi looks nowhere else. It
  supports only Pi `1.8.0`. `goppi try`, stored records, Claude Code runs, Docker runs and the Pi
  extension work as before. See [Install Pi](docs/QUICKSTART.en.md#install-pi).
- The quick gate now checks the dependencies of the package. It fails if `src` imports an external
  package that `dependencies` does not have. A type-only import is permitted. It also fails if a
  dependency is not an exact version, for example a tarball or git address.
- A native Pi command that finds no usable Pi ends with exit code 3 and one of three new codes:
  `NATIVE_PI_NOT_FOUND`, `NATIVE_PI_VERSION_UNSUPPORTED` or `NATIVE_PI_INSTALLATION_INVALID`. Standard
  error starts with `ERROR: <code>`, and the next line tells how to correct the problem. With
  `--json`, standard error has the same code and remediation as `goppi.cli_error.v2`, and standard
  output keeps the command result.
- The MCP tools `goppi_validate_plan` and `goppi_evaluate_plan` end in the same three codes, with the
  status `blocked` and the new next action `install_pi`, which a person does. They do not tell the
  agent to change the plan. The `goppi.validate_plan_result.v1` data has two additions: the check
  `pi_installation` and the optional field `remediation`.
- The Pi launcher changed, so the Pi profile identity changed. A native Pi plan that an earlier Goppi
  sealed is refused with `NATIVE_PI_PROFILE_IDENTITY_MISMATCH`, and the message tells how to replace it:
  run `goppi config plan profile`, then seal a new plan with the new identity. The two MCP tools give
  the same code and message. Stored records stay readable.
- If you made a paired plan with `goppi config plan draft` from a baseline of an earlier Goppi, run the
  baseline again with this version, then draft and seal a new plan. `goppi config plan seal` refuses a
  plan from the old baseline. A local check with a 0.0.5 baseline and a fake provider confirmed this.
- In the development repository, the **Release gate** workflow requires the `eosa_version` input.
- The local run view has a new classification, `improvement_observed`: improvement observed, not
  confirmed. It applies when the sealed cycle is `indeterminate`, the evidence is complete, the
  held-in stage passed its screen, its sealed claim met the improvement rule, and the last evaluated
  stage shows a positive paired difference. `goppi gate` exits with the new code 4 for it. The
  built-in `goppi try` example now has this classification, and `goppi gate` exits with 4 for it;
  before, they were `indeterminate` and 2. A script that reads exit code 2 as the expected end of
  that example must also expect 4. Exit code 4 is not a pass: a person must read the report. A
  stored run of an earlier version can also change from `indeterminate` and exit code 2 to this
  classification and exit code 4, because the view is computed again when it is read. No other
  classification changes. The sealed cycle classification, the sealed result bytes and the report
  digest do not change. Human review stays required and nothing is authorized.
- The local run view schema is now `goppi.local_run_view.v6`. It adds `comparison_result` (`better`,
  `unchanged`, `worse` or `not_available`), `comparison_result_reason` and `hard_failures`. One
  improvement rule decides `better` and `worse`. `better` means that the held-in stage passed its
  screen and met the rule, and that the last evaluated stage shows a positive difference. `worse`
  means that the held-in stage or the last evaluated stage meets the rule with the two arms
  exchanged. `unchanged` is not proof of no difference. A sealed `rejected` is not `worse`. An
  unchanged run and a worse run do not have one classification, because the sealed gate policy
  decides it. To tell these runs apart, read `comparison_result`. A hard failure is a separate fact,
  and the human output shows it in a `Required conditions:` line. This version reads v5 and v6
  views. An earlier version does not read a v6 view.
- `run list`, `run show`, `run diagnose`, the execution state (`goppi.execution_state.v1`) and the
  agent result (`goppi.agent_result.v1`) can now carry `improvement_observed` as a classification or
  decision value. The two schema names did not change. A reader that has a closed list of these
  values must add the new value.
- `goppi gate` now exits with 3 when it cannot read the local run view, and shows the cause. Before,
  it exited with 0. The exit code of the help text and of the fixture pilot does not change.
- The human output of a run that has the comparison result `worse` and quality exit code 0, such as
  a paused run, now shows a `Decision:` line. The comparison result is not the decision.
- The next action of a rejected run now names the gate reasons in the report. Before, it named
  regression evidence, also when no decline was found.
- The run screen now shows why a difference is 0. For each measured stage, a line gives the complete
  pairs and their four outcomes: `Both failed`, `Both passed`, `Fail to pass` and `Pass to fail`.
  The v6 view carries them in `accounting.pair_outcomes`, and `goppi report` adds them to its
  recorded paired binary counts. This includes the totals of held-out, but no case result or case
  ID. A pair with a missing arm is in none of the four. A stage without a complete pair has no line.
  The stored result, the report digest, the classification and the exit code do not change.
- Goppi refuses a plan for an OpenAI-compatible endpoint without token prices
  (`TOKEN_PRICES_REQUIRED`). It refuses the plan before it uses a grant or calls a model. For a
  model that you run yourself and that costs nothing, declare each price as 0. An endpoint at
  `openrouter.ai` needs no prices, because OpenRouter reports the cost of each response.
- Goppi also refuses a plan that sets `thinking_level` but does not declare the request field
  (`REASONING_FIELD_REQUIRED`). It refuses a case cost limit of 0 when the plan declares a price
  above 0 (`CASE_COST_LIMIT_REQUIRED`).
- The Release workflow now waits up to 20 minutes, not 5, for npm to serve a new version. It stops
  waiting when the version appears. Before eosa is published on PyPI, the release guide now checks
  every pair that has a new package, from wheels built at the eosa commit that the release gate
  tested. The eosa tag goes only on that commit, which eosa `main` must contain and whose changelog
  must have a section for the version, and the guide checks the tag before the PyPI approval. The
  guide pushes the goppi tag only after the same tag check, the `eosa-tag` check and the installed
  pair check pass. The guide also has a block that prepares the Python and uv that these checks
  need.
- `goppi run export-paired` refuses a run if the two arms had different names or if one arm had more
  than one name, because the exchange files cannot carry this fact.
- A native process starts in a run directory outside the project. Before, its working directory,
  `HOME` and temporary directory were below `.goppi/native-attempts/` in the project. A process that
  looked at the parent directories found the private evaluation data and the signing keys. The run
  directory is `goppi-<user ID>/<16 hexadecimal digits>` below `TMPDIR`, `/tmp` or `/var/tmp`. It
  holds a copy of the harness files. Goppi removes it after the run.
- The arguments and environment of a native process name the copy of the harness files. Goppi
  removes each directory that is in the project from `PATH`. Stored requests, receipts, sealed plans
  and their digests keep their formats. Records and interrupted runs from 0.0.5 stay readable.
- **A harness that uses a package from the `node_modules` of the project stops before the run.** In
  0.0.5 such a harness worked. The new code is `HARNESS_IMPORT_OUTSIDE`. A relative path that leaves
  the harness fails in the run, as before. Put the package in the harness, seal a new plan, and use
  a new run alias. See [When a harness needs files of the
  project](docs/EXECUTION_BOUNDARIES.md#when-a-harness-needs-files-of-the-project).
- Native execution keeps its executable copies in `goppi-<user ID>-executables` below `TMPDIR` when
  it is set, then `/var/tmp`, then `/tmp`. Before, they were in `.goppi/native-runtime/` in the
  project. All projects of the user share a copy. Goppi writes a copy again after the system removed
  its files. You can remove `.goppi/native-runtime/`.
- Native execution returns the new code `RUN_DIRECTORY_UNAVAILABLE` when no directory outside the
  project is usable. It then reserves no attempt. It also does not use a directory that has a
  `node_modules` above it. Set `TMPDIR` to a short directory outside the project, on a file system
  that permits execution (not mounted `noexec`).
- A verifier that uses a package or a relative path of the project worked in 0.0.5. A native run now
  starts the verifier outside the project, so Goppi refuses such a verifier with
  `VERIFIER_IMPORT_OUTSIDE` before it calls a model. To correct it, put all code in the one verifier
  file, or use an absolute path in the code, for example
  `require("/absolute/path/of/your/project/node_modules/lodash")`, or make Node the executable and
  give the script as an absolute path. Then make a new plan and use a new run alias. See [When a
  verifier needs files of the
  project](docs/EXECUTION_BOUNDARIES.md#when-a-verifier-needs-files-of-the-project).
- `goppi config baseline-plan draft` now sets `resources.stdout_bytes` to 64 MiB. Before, it was 1
  MiB. Pi prints about 330 bytes for each piece of a response, so a model that reasoned for about
  3,000 tokens could pass the limit, and Goppi counted its correct answer as failed. A plan that has
  a lower value keeps it.
- Native Claude runs use an API key and no longer use a `claude.ai` login.
  `goppi config plan profile --agent claude-account` takes `--credential-env <ENV_NAME>` in place of
  `--config-dir`. The plan keeps the name of the variable, not the key. When the key is missing,
  Goppi stops before it uses the grant. A `claude.ai` login is not supported yet. Plans and records
  of `0.0.5` stay readable, but a login plan starts no new run.
- `goppi baseline execute` now exits with 3 and an `ERROR:` message when no case has an outcome.
  `goppi cycle` does the same when no case has an outcome on both sides. Before, they exited with 0.
  `goppi try` also exits with 3 then, and tells you how to run the example again. This applies to
  Claude, Pi and Docker runs, and to a stored result that the same command reads again. A run that
  stops at its budget exits with 3 only if no case has an outcome. The record does not change.
- A native Claude run stops at the first case when the provider refuses the key, when the key is not
  limited to one workspace, when the CLI ends with an error before a result, or when the CLI reports
  another version, sign-in, tool list, model or output format. It starts no later case.
- When a provider key appears in the output of a run, the message now says so. It tells you not to
  run the same command again, what to check, and when to replace the key. When Goppi cannot finish
  the search for the key, the message says that instead.
- When the provider answers a native Claude case with an error, that case is missing. It is not a
  failure of the agent. Claude Code does not repeat a refused request (`CLAUDE_CODE_MAX_RETRIES=0`).
  If an answer breaks off after it started, it can send one more request. When every case ends so,
  the run exits with 3.
- When an attempt of Claude Code reaches `max_steps`, the cost limit of the case or the output limit
  of the model, or ends without an answer, it counts as a failure, and the screen shows the reason.
  `max_steps` counts the answers of the model: set it to 3 for Claude Code. One case can usually
  send up to four paid requests, also with `max_steps` 1. A case that ends with a refusal of the
  model has no result.
- An unsupported Claude Code version, a changed executable and a missing key now give a one-line
  `ERROR:` message with the accepted versions or the fix.
- Goppi no longer holds a whole executable in memory. It computes the digest while it reads or
  copies the file. A copy that stops early no longer blocks later runs.
- With `--human`, `goppi task run`, `goppi task evaluate` and `goppi task check` print a short result.
  A failure starts with `ERROR:` and the reason. The full record goes to a private file with mode
  0600, and the output gives its path. The record keeps the long text in `full_text`. If goppi cannot
  save the record, the output says so. A script that reads the old `--human` text must change to the
  JSON output or to the record. The default JSON output does not change.
- `goppi report` now says "Native call duration" where it said "Native-observed duration".

### Fixed

- Goppi no longer refuses a private directory because it holds 4,096 or more ordinary files. After
  approximately 1,000 baseline sessions in one project, `goppi baseline execute` stopped after a
  model answer, which can have a cost. Goppi could also not read or export earlier baselines. After
  many more runs, `goppi cycle` stopped in the same way at a different directory. The same project
  now opens, and you do not move or delete files. Goppi still refuses leftover temporary files that
  are not safe, symbolic links, incorrect permissions and incorrect owners. The limit of 256
  temporary files and the 30-second limit do not change. See
  [Private observation storage](docs/OBSERVATION_STORAGE.md#number-of-files-in-one-directory).
- The paired v2 and v3 exports no longer claim a thinking level that goppi did not send. goppi 0.0.5
  sent no level to an `openai_compatible` provider, but its export wrote `max` with
  `runner_default`, or the level of the plan. If no level was sent, the export now writes
  `thinking_level: null` with `thinking_level_source: "not_sent"`. This does not mean that the model
  did no reasoning: a Pi extension in the harness can add a level that goppi does not know. Only
  these exports have the new extended schema. eosa 0.0.5 refuses them. An export from goppi 0.0.5 or
  earlier keeps the wrong value, so export such a run again.
- A native Pi command no longer stops when another project installs the same Pi package at the same
  time and only a hard link changes. Goppi reads the file again and continues if the content is the
  same. It still refuses a changed content, type, mode, owner, path or modification time. For the
  mode and the owner, it compares only what `stat` shows. It now also accepts a changed access control
  list, extended attribute or file flag, and a mode, owner or name that was changed and set back: they
  look the same as a hard link. See [Local native evaluation](docs/LOCAL_NATIVE_EVALUATION.md).
- `goppi config plan profile` now shows why it refuses Pi files that changed while it read them:
  `NATIVE_PI_RUNTIME_CHANGED`, the file and how to prevent it. Before, it showed
  `LOCAL_COMMAND_FAILED`, or `LOCAL_COMMAND_INPUT_INVALID` with `--context`. A link, a special file or
  too much data in the Pi installation is now `NATIVE_PI_INSTALLATION_INVALID`.
- A missing or empty first-party Pi file that Goppi can recognize as damage, or a `package.json` that
  is not JSON, is now `NATIVE_PI_INSTALLATION_INVALID` with the path and how to install Pi again. If
  Pi files differ from the plan, `NATIVE_PI_PROFILE_IDENTITY_MISMATCH` now tells you to install Pi
  again before you seal a new plan.
- `goppi assessment paired-submit`, `paired-grade`, and `paired-show` now tell you what you can do
  after each `EXTERNAL_PAIRED_*` refusal. Before, the output said "then retry" also when the slot
  could not take a file again. A format error names the incorrect fields in `invalid_fields`. It
  does not show a value or an unknown field name from the file. The refusal codes, the exit codes,
  and the stored records do not change.
- The cost cap now stops a Pi run at an OpenAI-compatible endpoint. Before, Goppi recorded a cost of
  0 for each response, so the run stopped only at the attempt limit. Goppi now calculates the cost
  from the declared token prices. This applies to baseline runs, native paired runs and Docker
  paired runs. OpenRouter runs still use the cost that OpenRouter reports.
- An answer that the provider ended itself, for example by its content filter, now counts toward the
  cap when it reports token usage. A rounding error no longer lets one more attempt start when the
  cost is equal to the cap.
- A response without token usage is now recorded as unknown, not as 0. Goppi then starts no other
  attempt. The same applies when a response reports more reasoning tokens than output tokens. If the
  tokens are known and only the cost is unknown, the baseline exchange v2 keeps the tokens.
- The cost of an attempt that ended at a step or time limit, or in a provider outage, is now marked
  as a lower bound. If Goppi ended the attempt before it had a complete answer, the cost is unknown,
  and Goppi starts no other attempt. `goppi run export-baseline` no longer refuses a run that had a
  provider outage. The exported `aggregate_cost` is always the sum of the rows. The cost of an
  attempt without a row is not in it, so the `Reported cost` line on the screen can show more.
- The text output and the report now show a cost without floating-point noise, for example `$0.3`
  and not `$0.30000000000000004`. The numbers in JSON and in stored records do not change.
- The reasoning level of the plan now goes into the request of a model that is declared to accept
  it. Before, Pi removed the level, and the record still showed it. A plan without a level is
  recorded as `not_sent`.
- Goppi no longer shows the recorded cost of 0 of an OpenAI-compatible run of 0.0.5 or earlier as a
  cost, and it shows the reasoning level of that run as not sent. The JSON then has `not_measured`
  in `cost.status`, not `measured`, and no `pi_reported_estimate_usd`. The stored files do not
  change.
- `goppi cycle` now says why it cannot continue a run that another plan, another Goppi version or
  other inputs started (`LOCAL_RUN_IDENTITY_CONFLICT`), and what to do. Before, it showed only
  `LOCAL_COMMAND_FAILED`.
- `goppi try` now gives its full result if the computer stops for about 12 seconds during the run.
  Before, a stop while a judge process ran ended the example as `incomplete` with
  `11 paired / 1 missing`, and a stop while a runner process ran could count a correct answer as
  wrong. The example now gives each process and each Docker CLI call 20 seconds, not 10 and 5. A
  judge that never ends still makes the run `incomplete`. If no judge ever ends, the wait is about 8
  minutes, not 4. The digests of the generated example change.
- `goppi try` still runs in a directory that 0.0.3, 0.0.4 or 0.0.5 made. It keeps the example there
  with its earlier limits. To get the new limits, use a new directory with `--dir`. goppi 0.0.5
  refuses a directory that this version made, with `EXAMPLE_TEMPLATE_CHANGED`.
- The operations runbook said that Git ignores `.goppi/`. Goppi does not write this rule. Add the
  line `.goppi/` to the `.gitignore` of your project. If a commit already contains `.goppi/`, copy
  the folder to a private place first, because Git can delete or replace the files when you remove
  it. Then follow [the steps in the runbook](docs/OPERATIONS_RUNBOOK.md#what-is-stored-and-what-each-part-is-for).
  If other people can read the commit, treat the keys and the private cases as known to them. Goppi
  has no command that replaces a key. For new keys, start a new project in an empty directory.
- The operations runbook said that a restore into a project with its own key fails. The restore
  replaces the key without an error, and Goppi can then no longer verify the records of that
  project. Restore into an empty directory.
- A native start that fails before a process exists now ends with complete cleanup. Examples are
  `E2BIG` and `ENOEXEC`. Before, its cleanup stayed `pending`, and its directories stayed.
- The next run removes the directory that a killed Goppi process left. In 0.0.5 it stayed in the
  project.
- On macOS, the directory of a finished native run could stay on the disk.
- A long input no longer makes Pi lower the output limit of a request to an OpenAI-compatible
  endpoint. Before, the limit could go down to 1 token, and the cut answer was scored as a failure.
- `goppi cycle` also says why it cannot continue a Docker run that goppi 0.0.5 or earlier started
  with OpenRouter (`LOCAL_RUN_IDENTITY_CONFLICT`).
- The human output of `goppi cycle`, `goppi gate` and `goppi run show` now gives the observed effect
  of a comparison with complete evidence. Before, it said `not measured`. If the evidence is
  incomplete or if a stage closed before its evaluation, the line says so and gives no number. The
  JSON does not change.
- Goppi now runs the real Claude Code file. `0.0.5` refused it: `goppi config plan profile` ended
  with `EXECUTABLE_IDENTITY_MISMATCH` and exit code 3, because the limit was 256 MiB and the files
  have 294 MB to 351 MB. The limit for Claude Code is now 512 MiB. The limit for Node.js, Pi and
  verifiers stays at 256 MiB. A larger file is refused with `EXECUTABLE_TOO_LARGE`, which shows the
  file size and the limit.

### Security

- Goppi no longer keeps the error text of a provider in the records of `goppi cycle` and
  `goppi baseline`. A record now has only a fixed kind, for example `authentication`, and the HTTP
  status code. Goppi still stops a run when an output contains the complete key.
- Goppi reads the records of 0.0.5 and earlier and shows only the kind and the status code. It does
  not change these files. The folder `.goppi` of a project from 0.0.5 or earlier can still have the
  error text, and so can the record of each `goppi task run`. This text can contain a part of your
  provider key. Do not share the folder `.goppi`, which also has signing keys and hidden answers, or
  an archive of a run. Share an export in its place (`goppi run export-paired` or
  `goppi run export-baseline`). The part "Provider errors in stored records" of
  `docs/OPERATIONS_RUNBOOK.md` names the files.

### Known limitations

- `goppi cycle` runs all baseline cases before all candidate cases in each stage and repeat. A
  change over time, for example in the provider, can look like an effect of the candidate. The
  size of this effect was not measured. The native and Docker evaluation guides now give the
  direction and the checks that a person can make.
- An agent failure (time limit, budget, no accepted answer) counts as 0 in either arm. One failed
  baseline unit can change `rejected` to `screened`. This was calculated with the measurement and
  gate functions for the values of the `policy-better` example; no complete `goppi cycle` run with
  a real time limit was made. The guides say what to do when the report shows a baseline count
  above 0 in `endpoint failures`.
- For measurement policy v1, the output does not show `alpha` or the minimum number of pairs. A
  policy with a large `alpha` and a small minimum can give `improvement_observed` from very few
  pairs. Read the sealed plan.
- The example gate keeps no state and trusts the values that the gate runner writes. It does not
  count the calls and it cannot tell that a run is of the candidate. The contract lists these
  values.
- The contract has a table from the output of Eosa to the result of the independent check. It has no
  code that reads that output. Eosa 0.0.5 does not have the command `eosa statistics-ledger`, which
  gives the necessary values.
- Goppi 0.0.5 and earlier refuse records that have `cost_source` or `thinking_level_sent`.
- A request that is open when Goppi or the provider ends an attempt can be billed without a usage
  report. The recorded cost is then a lower bound, so the real cost can pass the cap by more than
  one attempt.
- Goppi does not check the token prices that the user declares.
- An unfinished Docker run that goppi 0.0.5 or earlier started with OpenRouter and without a
  reasoning level cannot be resumed. Read its earlier charges with
  `goppi run state --run <alias> --human`, then start again with a new run alias.
- The gate does not judge the size of the registered harm margin: the reviewer must look at it. The
  registration does not have the cost and time limit of Eosa.
- Goppi 0.0.5 and earlier refuse records that have `provider_error`, and a strict reader of an
  earlier version refuses diagnostics that have `provider_errors`.
- Goppi does not store the kind of a provider error for a Claude Code run or for a failed baseline
  attempt.
- On Linux, a hook that an administrator or your organization set for Claude Code gets the API key of
  a native Claude run. On macOS, Goppi sets `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`, so Claude Code
  removes the key from the environment of its subprocesses. On Linux, Claude Code does not start with
  this setting if bubblewrap is not installed, so Goppi does not set it there. The Claude Code example
  in `examples/external-submission` sets it on both systems, so on Linux it needs bubblewrap.
- If a provider sends an error in the body of a successful response, the text of the provider
  decides the kind and the status code. They can be wrong.
- `goppi evalset generate` is not ready for use since 0.0.4, the first version that has it. Goppi
  gives the model a wrong description of the verifier response and then refuses the verifier. Each
  try is a paid model call. Write the draft in
  [your current agent session](docs/FIRST_OWN_EVALUATION.md#draft-in-your-current-agent-session).
- If Goppi recorded no other model name, it cannot tell if the provider sent the requested name or no
  name. Goppi does not check the names for `goppi task` and for providers whose API in Pi does not
  report another name, for example the built-in `openai` provider.
- Goppi 0.0.5 and earlier cannot read runs that have recorded model names. For older runs, Goppi
  0.0.6 shows no names.
- If the harness itself selects another model, Goppi does not see it.
- A native process can still read the private evaluation data and the signing keys of the project.
  It has the permissions of the user, so it can open the project by its absolute path. A Pi run
  gives the model the `read` and `bash` tools. The run directory only keeps the process from meeting
  these files by accident. See [Where a native process
  runs](docs/EXECUTION_BOUNDARIES.md#where-a-native-process-runs).
- Goppi does not find a project file that a harness opens by a computed name or from a shell script.
  The run then fails, and the failure counts against the harness.
- Goppi does not remove executable copies. Each new version of a tool adds one.
- If Goppi and its supervisor process are killed together, the next run can remove the run directory
  of a program that still runs.
- Native execution does not start when each usable directory is mounted `noexec`.
- With an OpenAI key, Goppi cannot run GPT-5.5 or later models yet. They accept tools only with the
  reasoning off or only in the Responses API, and Goppi supports neither.
- With Pi, Goppi does not send pictures to a model, and the result does not show this.
- The exchange files for eosa do not show which answers were cut. Read `cut_answers` in the project
  that ran the comparison.
- `goppi task` sends the output limit only as `max_tokens`, and its screen does not show which
  answers were cut.
- Goppi does not know the context length of a model. If an input and the output limit do not fit
  together, the provider refuses the request or cuts the answer. A local server can also remove a
  part of the input without a message.
- Goppi 0.0.5 and earlier cannot read a record that has `answer_stop` or a plan that has
  `output_limit_request_field`.
- Native Claude runs had one small check with a real API key: 12 cases on macOS arm64 with
  `claude-haiku-5-5`, on Claude Code `2.1.341` and `2.1.355`. A real key on Linux, other models, the
  bill of the provider and the quality of the answers were not checked.
- Use the full model ID that the provider writes in its answers. With a short name, a run can stop
  at its first case with `CLAUDE_MODEL_CHANGED`. The error shows the name that the provider wrote.
- If the provider answers one request with HTTP 429 or 529, that case has no result. If this occurs
  in the first repeat, a paired comparison has no comparison result, and you run all of it again
  with a new alias.
- Goppi does not give `HTTPS_PROXY` or `ANTHROPIC_BASE_URL` to Claude Code. On a computer that needs
  a proxy, set `HTTPS_PROXY` in the `env` of the administrator file `managed-settings.json`.
- `goppi config plan draft` does not accept a baseline that ran with Claude Code. Write the
  comparison plan as `docs/BASELINE_DISCOVERY.md` describes.
- `goppi config plan seal` accepts a plan whose `minimum_pairs` is higher than its number of explore
  cases. Such a comparison costs model calls and can never show an improvement.
- Goppi 0.0.5 and 0.0.6 refuse a paired export that Goppi 0.0.3 or 0.0.4 wrote
  (`PAIRED_VERIFY_EXCHANGE_INVALID`). Export the run again from the original project with the new
  version.

## [0.0.5] - 2026-12-18

This is the target release date. This entry does not confirm publication.
The candidate contains changes after `0.0.4`.

### Added

- An Ubuntu installer is added. The READMEs link to its `v0.0.5` tag URL. It reuses a working
  Node.js 24 or 26. When none works, it installs pinned Node.js 26.15.1 by default; `--node 24`
  selects the pinned Node.js 24 release. Node.js 26.15.1 fixes CVE-2026-143945 in `JSON.parse()`. It
  does not use a Node.js 26 older than 26.15.1. Without `--node`, it then stops before installing
  goppi and explains how to update that Node.js. With `--node 24` or `--node 26`, it installs its
  own pinned Node.js beside it and leaves the old one as it is. For a Node.js 26 that an earlier
  run of the installer put in place, it offers `--node 26`, which installs the new release and
  links the installer's `node` to it. It exits with 8 when the PATH still finds the old Node.js 26 first. It installs `libatomic1` only when needed. The clean Linux install
  job installed the candidate package on Ubuntu 24.04 and 26.04 with Node.js 24 and 26. All of these
  installs passed.
- Native execution copies libraries found through relative Mach-O or ELF paths.
  The cache key and v2 receipt bind the executable and library digests.
  Historical v1 receipts remain readable.
  Before this port, the reviewed source completed `goppi try` with Homebrew Node 26.15.0.
  That run had 36 paired results and no missing attempts.
  The integrated source has completed targeted tests only.

### Changed

- Development, CI and the release workflow use Node.js 26.15.1 from `.nvmrc`.
  Node.js 26.15.1 fixes CVE-2026-143945. The packed tarball does not change.
- Guided CLI errors and live `task policy`, `task grant`, and pre-dispatch `task run` refusals
  on standard error now use `goppi.cli_error.v2`.
  Default `world show-check` refusals use it too.
  These errors carry fixed remediation and allowlisted context fields.
  `world show-check --json-envelope` still writes `goppi.agent_result.v1` to standard output.
  Dispatched task results, successful command JSON, and paired evidence keep their existing formats.
- A v5 or v6 Pi pod now records a closed reason when `docker create` returns no container ID.
  The reason includes `DAEMON_UNREACHABLE` and `DAEMON_CHANGED` where applicable.
  Goppi does not store the daemon message. A pending v5 conclusion keeps its refusal code.
- The opt-in native Claude runner adds `claude_code_2_1_341_native` to paired exchange v1 and v2
  schema documents. The produced v1 `schema.json` SHA-256 is now
  `72dd71c70e6677c774643952bdc52f8a26cb34bd36531c5bf1abfd6a76d27ab8`. The produced v2
  SHA-256 is now `4deb9e768f2e31e198955597a78a10dada2da9acbbe712a5c498af198ebc553e`.
  The v1 bytes change because the default export includes the Claude profile in its runner enum.
  The v2 verifier accepts only the current v2 schema bytes. It refuses the earlier fixed fixture.
- Eosa must verify both 0.0.5 schema documents and the Claude runner declaration against the
  exact integrated package. Eosa acceptance of these new bytes is not yet verified.
- **유지관리자 결정(2026-12-17):** Earlier published schema bytes and historical record reading
  are not a forward-compatibility requirement for this change. Existing evidence files remain
  intact, and a new export must pass its own producer-to-verifier checks.

### Fixed

- Docker CLI children receive the host's selected daemon variables. A workload cannot replace
  them. A captured daemon session still checks the engine identity before and after each call.
- A second `goppi cycle` now refuses an alias held by a live controller before it prepares or
  starts an attempt. The run claim records its PID namespace on Linux. An unknown or unreadable
  owner stays unconfirmed; an exited owner can be taken over. Sealed replay takes no claim.
  A pending workload cleanup releases the run claim but still blocks a new attempt through its
  attempt journal. The CLI and MCP report the existing in-progress family without a new call.
- An unsettled Docker create now returns `EVALUATION_RECOVERY_REQUIRED` through MCP.
  After other commands finish, the same plan and alias can recover it without another start.
  `goppi try` gives the same wait and retry instruction.
- After Goppi sends a start, an acceptance run that Docker proved never started is now recorded as
  never started. This also applies when Docker reports no start error. The next evaluation can then
  run it again. Before, the record was `unknown` without a reported start error. The record stays
  `unknown` if Goppi cannot inspect the container before its removal.

### Verification

- Current v2 producer exports passed paired and trajectory verification with synthetic local
  runners. The earlier fixed fixture and refusal vectors remain as historical data. Native Claude
  v2 exports passed verification and sealed-result replay with a fake local runner. These checks
  do not establish real provider billing or answer quality.


## [0.0.4] - 2026-12-16

This is the target release date. This entry does not confirm publication.
The candidate contains changes after `0.0.3`.

### Changed

- Task policy input now requires an explicitly selected OpenAI-compatible HTTPS endpoint, model,
  and credential environment name. The live gateway seals the exact egress authority. No provider
  or model is inferred from the caller's agent session.
- New live policies use schema v4 with separate content and host binding digest domains. Stored
  v2 and v3 policies keep their original domains and remain read-only.
- `goppi task submit` seals an externally prepared local patch without a model key, grant, Docker,
  or network call. `task evaluate` runs the already sealed acceptance test; producer identity and
  patch attribution remain unverified, and no result authorizes merge.
- Public examples and synthetic conformance vectors use neutral provider and model labels.
  Historical vendor names in older entries below are anonymized; their dated outcomes are not
  new verification of this candidate.

### Fixed

- Stored live v2 and earlier v3 policies keep their original digest and host binding checks.
  Goppi reads their evidence but refuses a new attempt under those retired policies.
- `goppi task submit` completes an interrupted seal publication when the submitted bytes match.
  A different submission remains a conflict.
- The task quickstart names the local `0.0.4` tarball and CLI version.

### Known limitations

- Homebrew's `node` is refused with `NODE_EXECUTABLE_LOCATION_DEPENDENT`.
  Use a self-contained Node.js 24 or 26 from nodejs.org, nvm, or fnm.

### Security advisories

- Pi `1.8.0` pins `semver 7.8.5`. The moderate advisory `GHSA-rfgr-cjwv-66j6`
  applies to the repository lock, Docker image, and a clean npm consumer install.
- A clean npm consumer installs `minimatch 11.0.9` through Pi. The low advisory
  `GHSA-3924-r96c-gp9w` remains there. The repository lock and Docker bootstrap
  use `minimatch 11.0.10`.
- **유지관리자 결정(2026-12-16):** Record both advisories. Continue release
  preparation after the required checks and human review of protected files.
  Neither advisory is resolved by those checks.

## [0.0.3] - 2026-12-14

The `0.0.3` package is published. The compatibility baseline starts at this version.

### Compatibility baseline and companion compatibility

- `0.0.3` is the first specification for which forward compatibility is maintained (maintainer
  decision (2026-12-14)). Compatibility with and migration from earlier specifications and records
  (including `0.0.2`, pre-`0.0.3` Pi `1.5.0` records, and eosa `0.0.2` inputs, seals, hashes and
  case IDs) are outside the compatibility guarantee. Regenerate and seal any evidence needed under
  `0.0.3` from its source.
- eosa `0.0.3` changes its input format identifiers, four digest domain tags
  (`eosa.measurement_semantics.v1`, `eosa.expected_case_inventory.v1`, `eosa.declared_claims.v3`
  and `eosa.regression_case.v1`), the canonical JSON identifier `eosa-canonical-json/v1`,
  and the receipt predicate URI `urn:eosa:contract:receipt.v1`, and aligns paired trajectory
  inspection with goppi's `pi_1_8_0` runner profile and `native_pi_1_8_lifecycle.v1` capture
  profile.
- Both READMEs pair goppi `0.0.3` with eosa `0.0.3`, and `scripts/release-gate.mjs` expects eosa
  `0.0.3` while keeping its default commit at the `0.0.2` baseline so neither repository pins an
  unconfirmed commit in source. Verify goppi `0.0.3` with the matching eosa `0.0.3` commit from
  `https://github.com/ntts9990/eosa` using `--eosa-ref <commit>`, where
  `fixtures/conformance/goppi-execution-v2/pins.json` records this exact candidate tarball's
  `goppi_tarball_sha256`, and check both paired formats and the companion's acceptance of the goppi
  verifier report. The existing goppi exchange schema identifiers and the historical UME-1 resource
  pin are separate contracts. See [the release guide](docs/RELEASING.md).

### Added

- `goppi world draft` can search source outside `src/` (maintainer decision (2026-12-12)): repeat
  `--source-root <dir>` to name monorepo directories such as `apps` or `packages`. The option is
  shared by `world draft`, `materialize`, `exposure`, `delta`, `predict`, `select-files`,
  `make-workspace`, `check-docker` and `task create`, and `world predict` accepts a source file under
  the same roots. The draft request `goppi.task_world_draft_request.v1` gains the optional field
  `source_roots` (1 to 16 relative directories, deduplicated and sorted); repository-wide `.`, parent
  or absolute paths, and held names (tests, verifiers, fixtures, hidden, private, dot-prefixed,
  non-ASCII) are refused. With roots, `search_scope` reports
  `profile: "source_roots_excluding_tests_and_verifiers"` and `source_roots`. The test, verifier and
  fixture exclusions and the search limits are unchanged. Without the option, the draft output and its
  digests are byte-identical to before.

### Changed

- Upgrade the selected Pi runtime from `1.5.0` to `1.8.0` (`@earendil-works/pi-coding-agent`
  `1.8.0`, runner profile `pi_1_8_0`, native profile `native_pi_1_8_0`, trajectory capture profile
  `native_pi_1_8_lifecycle.v1`, system-message digest domain `goppi.pi_1_8_0.system_message.v1`,
  task-world `declared_1_8_0_unverified` / `pi_1_8_0_local_tools_v1`, and Docker bootstrap
  `docker/pi-1.8.0/` producing `goppi-pi:1.8.0`) following a maintainer decision (2026-12-14). This
  removes the transitive `minimatch` high (`GHSA-cf2h-pxjq-68xw`), `cross-spawn` critical/high
  (`GHSA-ghv9-86vm-4v8m`, `GHSA-m6qr-m48x-3xhh`, `GHSA-w3gc-668g-rf8f`), `ws` high
  (`GHSA-37g9-w4hg-h9qr`) and moderate advisories from the downstream npm install tree, development
  lockfile and Docker Pi image (`minimatch` `11.0.9`, `cross-spawn` `7.1.2`, `ws` `8.23.2`,
  `protobufjs` `7.6.6`, `undici` `8.12.4`). One low-severity advisory remains on pinned
  `minimatch` `11.0.9` (`GHSA-3924-r96c-gp9w`). Compatibility with and migration from `pi_1_5_0`
  records are not provided.
- A release starts from an annotated `v*` tag push instead of a manual run (maintainer decision
  (2026-12-11)). The tag message names the tarball SHA-256 on one `Tarball SHA-256:` line, which
  the release workflow reads before it installs or packs anything, and the tagged commit must be on
  `main`; approving the `npm` environment, which admits only `v*` tags, is the only manual step
  left. Before that approval a read-only plan job stops when npm has other bytes for the version or
  removed it, or a published GitHub Release has another tarball. The publish job prepares the
  GitHub Release as a draft with the tarball and the tag message as notes, skips npm when it
  already has those exact bytes, reads the registry tarball back, and only then makes the Release
  public, marked latest unless a higher version already is. An existing Release's tarball is
  downloaded and checked, with retries, and only a draft's tarball in a documented unfinished
  upload state (`open` or `starter`) is deleted and uploaded again, after a re-read shows the
  Release is still a draft; other bytes, a failed check or an unknown asset state stop with nothing
  else deleted, and the summary names any asset the run deleted, so re-running failed jobs is safe.
  The run summary starts with the repository, tag, commit, expected SHA-256 and run link, adds one
  line per result, and names the step and reason of a failure with the
  `gh run rerun <run-id> --failed` command. A manual run is a dry run on a branch: the same
  verification and plan with `npm publish --dry-run`, without the environment, a publication or a
  GitHub Release. The decisions are in `scripts/release-workflow.mjs` with unit tests, and the public workflow policy
  allows `contents: write`, like `id-token: write`, only in a job behind an environment. See
  [the release guide](docs/RELEASING.md).
- Restructure both READMEs around install, features, supported environments, MCP, eosa compatibility
  and documentation links, and move longer workflow, coding-task-world and execution-boundary
  guides into bilingual documents (`docs/WORKFLOWS.md`, `docs/WORKFLOWS.ko.md`,
  `docs/TASK_WORLD.md`, `docs/TASK_WORLD.ko.md`, `docs/EXECUTION_BOUNDARIES.md` and
  `docs/EXECUTION_BOUNDARIES.ko.md`).
- Update packaged guides (`docs/QUICKSTART.md`, `docs/QUICKSTART.en.md`, `docs/SUPPORT_MATRIX.md`,
  `docs/LOCAL_NATIVE_EVALUATION.md`, `docs/PRODUCT_CONTRACT.md`, `SECURITY.md`,
  `CONTRIBUTING.md`, `docs/TASK_QUICKSTART.md`) and the bug report form to install the scoped npm
  package `@ntts9990/goppi`, keep source builds and maintainer-provided candidate tarballs
  separate, and align packaged version references with `0.0.3`. Add regression coverage in
  `tests/docs/published-install.test.ts`.
- Retire remaining active legacy companion-name references across documentation, third-party
  notices, experiments and the release gate, pointing `EOSA_PIN.repository` to
  `https://github.com/ntts9990/eosa`.

### Fixed

- `goppi world draft|materialize|exposure|delta --help` now prints the world command usage and
  exits 0 instead of returning `world_usage_invalid` (exit 3), and a rejected `--fix` value names
  the option and explains how to pass the full hexadecimal commit ID.
- `goppi world exposure` and `world materialize` now read base Git blobs through one validated
  batch session (`git cat-file --batch`), keep validated batch framing outside the 64 MiB inventory
  output payload budget, and report the structured `limit` object (`name`, `value`, `limit`) when
  exiting 3 with `resource_limit`, while preserving successful output and receipts.
- Detect rootless Docker daemons (user-namespace mapping) and run bind-mounted task-world
  candidates as container root on rootless daemons where UID 61000 cannot access host-mapped bind
  mounts, while preserving UID 61000 isolation on standard daemons and tmpfs live workspaces.
- Tighten `scripts/release-gate.mjs` and `scripts/pack-release.mjs`: require explicit
  `--eosa-ref` (`options.eosa_ref_explicit: true`) when merging gate results, refuse
  different-commit or cross-repository merges (snapshot/public run paired with a development run),
  keep earlier-attempt `cancelled` CI jobs visible alongside failures as rerun warnings, verify
  `pip freeze` reports both `eosa-core` and `eosa` installed from the pinned repository and commit,
  compare only `fixtures/conformance/goppi-execution-v2/pins.json` for the tarball pin, and harden
  PAX header bounds and parent-directory path checks in `scripts/pack-release.mjs`.
- Keep `docs/LOCAL_DOCKER_EVALUATION.md` free of repository-only relative links outside the
  packaged document set, and enforce packaged link closure in
  `tests/e2e/package-content-allowlist.mjs`.
- Isolate `world materialize` Git test fixtures from global, system, `HOME` and XDG Git config
  (with CRLF and tree-mismatch coverage), and support BSD `stat` alongside GNU `stat` plus
  pre- and post-symlink system-endpoint rejection in the development CI Docker socket ownership
  check.

### Verification and limits

- Final `0.0.3` evidence must identify the exact development candidate commit, retained tarball
  SHA-256, confirmed `--eosa-ref` commit and verification scope; results for earlier candidate
  bytes do not establish verification of changed bytes. Synthetic tests establish workflow
  mechanics, not real-user adoption, model improvement or independent producer provenance.
- Run-wide storage and memory are not pre-reserved; normal queries retain their documented
  per-artifact and total-read limits.

### Known limitations

These limitations from `0.0.2` remain in `0.0.3`:

- Task views (`task show`, `task check`, `task result` and MCP `goppi_get_task`) read a task's
  calibration and run records more than once, so they slow down as calibration runs accumulate.
- Task, calibration, attempt and Docker evidence checks do not yet tie a positive answer to the
  exact files read in that one call. If another process replaces an evidence directory at the same
  path while goppi reads it, goppi may answer from a mix of old and new files instead of refusing.
  Do not change a project's `.goppi/` directory while a goppi command is using it.
- Two goppi processes running `goppi cycle` with the same `--run` alias at the same time are not
  kept apart: the second does not refuse while the first is still running. Run one cycle per alias
  at a time.
- When stored runs are graded again without running the agent again, with missing grades filled in
  or a different grader, criterion, judge model or prompt version, or a changed human review
  decision, goppi does not yet record which of these changed. A score that moves this way can look
  like an agent improvement; compare only runs graded the same way.
- Native execution does not run with a Node.js that loads libnode from a path relative to its own
  location, such as Homebrew's `node` on macOS; use a self-contained Node.js 24 or 26 from
  nodejs.org, nvm or fnm. `goppi try` and `goppi doctor` report `NODE_EXECUTABLE_LOCATION_DEPENDENT`,
  while `goppi cycle` still records the refused attempts as missing without naming the cause.

## [0.0.2] - 2026-12-10

The first public release is available as [GitHub Release v0.0.2](https://github.com/ntts9990/goppi/releases/tag/v0.0.2)
and npm `@ntts9990/goppi@0.0.2`.

### Release identity

- `0.0.2` is the first public version, published from a new public repository that starts from
  a reviewed source snapshot without earlier development history, following a maintainer
  decision (2026-12-08). npm already holds the `0.0.1` preview, so the first public version is `0.0.2`.
  The earlier `0.1.0` candidate number was never published and is withdrawn.
- goppi and its companion analysis tool eosa are released together
  with the same version number: goppi `0.0.2` works with eosa `0.0.2` (maintainer decision
  (2026-12-08)). The READMEs, policy and documentation links use the eosa name.
- The operator-answer and reviewed-answer exchanges now pin eosa's common evidence schema at eosa commit
  `36f6ace6d9cf2c2a278feb0cf56b26fb42c90b6a`, whose identifier is
  `urn:eosa:contract:evidence_result.v1` (maintainer decision (2026-12-08)). The profile changed in
  place because no release carried the exchange commands, and the reviewed-answer `schemas.json`
  digest moved with it: an exchange exported with an earlier pin, such as
  commit `048daf268b63ba67c8c0ad54e3c29c01b14b11fe` with its earlier schema identifier,
  is refused; export it again from the stored assessment.
- Security reports go through GitHub private vulnerability reporting instead of a personal e-mail
  address.
- Correct the third-party notice for the MCP server: its package manifests declare Apache-2.0, and
  its LICENSE file describes the MIT-to-Apache-2.0 transition.

### Changed

- Use the current scoped baseline export and comprehensive observation storage inspection by default.
  Retire `--format v1/v2` from these commands; existing serialized schema IDs remain unchanged.
  Baseline exports include private scope metadata by default and omit answer bodies unless requested.
- Present execution-bound evaluation evidence through bilingual first-use guidance, a local CLI,
  and read-only-by-default agent access. Submitted answers, baseline observations and paired runs
  retain separate meanings; no result grants merge or revert authority.
- Select Pi `1.5.0` for new baseline and paired execution, while keeping Pi `0.84.4` and `1.3.0` records
  readable but not executable. Claude remains an opt-in baseline preview; Docker is explicit.
- Generate a private pending review worksheet when drafting an evalset, including ordered case IDs
  and a digest-bound next command. Repeated drafting preserves user edits; actual review remains required.
- Generate one private, source-bound, unfinished proposal template from an authenticated binary-false
  baseline case. Case discovery and template creation start no model run and confer no approval or
  import readiness; repeated drafting preserves reviewed author edits.
- Retain bounded native Pi execution traces beside their bound paired outcomes and automatically
  export one directory containing paired results and trajectory coverage. Historical missing capture
  remains explicit, and the verifier recognizes both the new handoff and old bare paired files.
  Portable integrity checks do not authenticate the producer or prove the private projection.

### Fixed

- Align doctor readiness with native execution's macOS/Linux admission policy while preserving
  historical receipt schemas. Mark WSL2 compatibility as unverified and clarify CLI-client authority.
- Reconcile native verifier policy and concurrent completion, preserve fresh-checkout local
  preflight, and bound supported evidence and authoring reads without changing sealed bytes.
- Refuse oversized native reservation/receipt envelopes before publishing records the normal
  reader cannot reopen; report deterministic `STATE_TOO_LARGE` as non-retryable.
- Project only required Docker container identity and terminal fields so large accepted argv
  cannot make post-execution inspection discard successfully captured output.
- Limit the package to runtime files and user-facing documents, add an English first-use guide,
  and validate the exact Pi `1.5.0` installed closure before execution.
- Keep manual Docker CI and active transport/resume tests aligned with the selected Pi runtime.
- Include the private security-reporting policy in the installed package and link both READMEs
  to it.

### Verification and limits

- Final `0.0.2` evidence must identify the exact source commit, retained tarball and verification
  scope; results for earlier candidate bytes do not establish verification of changed bytes.
  Synthetic tests establish workflow mechanics, not real-user adoption, model improvement or
  independent producer provenance.
- Run-wide storage and memory are not pre-reserved; normal queries retain their documented
  per-artifact and total-read limits. Private security reporting uses the route named in the
  packaged policy; naming it does not claim that the route was tested by an outside reporter.

### Known limitations

These are planned for `0.0.3`:

- Task views (`task show`, `task check`, `task result` and MCP `goppi_get_task`) read a task's
  calibration and run records more than once, so they slow down as calibration runs accumulate.
- Task, calibration, attempt and Docker evidence checks do not yet tie a positive answer to the
  exact files read in that one call. If another process replaces an evidence directory at the same
  path while goppi reads it, goppi may answer from a mix of old and new files instead of refusing.
  Do not change a project's `.goppi/` directory while a goppi command is using it.
- Two goppi processes running `goppi cycle` with the same `--run` alias at the same time are not
  kept apart: the second does not refuse while the first is still running. Run one cycle per alias
  at a time.
- When stored runs are graded again without running the agent again, with missing grades filled in
  or a different grader, criterion, judge model or prompt version, or a changed human review
  decision, goppi does not yet record which of these changed. A score that moves this way can look
  like an agent improvement; compare only runs graded the same way.
- Native execution does not run with a Node.js that loads libnode from a path relative to its own
  location, such as Homebrew's `node` on macOS; use a self-contained Node.js 24 or 26 from
  nodejs.org, nvm or fnm. This defect has been in every source version with native execution, from
  the first public source (`0.1.0-alpha.1`) on; the npm `0.0.1` preview held only a README, LICENSE
  and `package.json`. `0.0.2` names the cause in `goppi try` and `goppi doctor`, while `goppi cycle`
  still records the refused attempts as missing without naming it. Copying such a Node.js's engine
  library beside the private copy and pinning its digest is planned for `0.0.3` (maintainer decision
  (2026-12-09)).


## [Pre-0.0.2 development log]

Detailed development entries recorded prior to the `0.0.2` release:

### Added

- `pnpm run release:gate` decides whether a commit is a public release candidate (maintainer
  decision (2026-12-09)): a committed tree and pinned tools, documents that agree with the package,
  a public snapshot without internal or secret markers, the full quality gate for that commit, the
  packed tarball's install and Quickstart on Node.js 24 and 26, eosa `0.0.2` auditing both paired
  export formats, the Homebrew Node.js limitation against behavior, and the real Docker gate. A
  skipped check stays not checked and is never a pass. The manual `Release gate` workflow runs it on
  Linux without Docker, and `merge` combines that result with a macOS run that has Docker. See
  [the release gate](docs/release/RELEASE_GATE.md).
- The release gate checks the tarball the release publishes (maintainer decision (2026-12-10)):
  the public `release.yml` and the gate both run `scripts/pack-release.mjs`, which builds, runs
  `npm pack --ignore-scripts` and fails unless the tarball's `package.json` and executable bits
  equal the source. Before, the gate installed a `pnpm pack` tarball, whose `package.json` and
  file modes differ from the published one. The script sets umask 022 and also requires every
  packed file to have mode 0644 or 0755 and to be tracked by Git or under `dist/`. The result
  records the tarball's SHA-256, pack command and npm version, and the packaged Docker lanes
  install that same tarball and fail instead of packing their own when it is missing. Every
  packaged test packs with the same script. The release workflow packs before the tests from the
  clean checkout and takes the release gate's `package.sha256` as a required `sha256` input,
  publishing nothing unless the bytes match; the local release process checks the same SHA-256.
- The release gate's `eosa` check now fails unless the eosa commit it uses pins the gate's tarball
  in `goppi_tarball_sha256` of its `fixtures/conformance/goppi-execution-v2/pins.json`
  (maintainer decision (2026-12-10)); before, an eosa commit that pinned an older tarball passed.
  `--eosa-ref <commit>` names that eosa commit for one run, the result records it, and `merge`
  refuses runs checked against different eosa commits. `result.json` now records the Node.js
  version used for each supported major in `options.nodes`, which was always `null`. The local
  release commands stop before `npm publish`, or before taking the GitHub draft public, when the
  release gate's SHA-256 is empty or differs, also in a shell without `set -e`, and the release
  workflow test pins its pack and publish steps whole.
- A v1/v2 Docker attempt that ends `start_failed`, its container never reported started, now
  journals why before its terminal record (an attempt that may have started, `transport_failed`,
  does not): `27-unstarted-cause.json` (`goppi.docker_unstarted_cause.v1`) names the step
  that stopped it (`look`, `event_watch` or `attached_start`), the reason, and only codes for the
  failing call (the watcher's event, the Docker CLI's end and exit code, an unavailable or spawn
  error code), never Docker's stderr or message text. Its receipt is unchanged (`start_failed`
  without a start time, so the run's Docker-observed duration stays not measured); the record lets
  one such attempt be explained from the journal alone. A failure to write it no longer loses the
  observed end: the terminal record and receipt are still journaled with the same verdict, and
  `28-unstarted-cause-unrecorded.json` (`goppi.docker_unstarted_cause_unrecorded.v1`) marks the
  step, reason and write failure code when it can be written.
- `goppi run export-paired --exchange-format v2 --assignment-salt-output <dir>` writes the paired
  exchange v2 (`goppi.paired_run_exchange.row.v2`, `goppi.paired_run_exchange.execution.v2`,
  companion `goppi.paired_trajectory_exchange.document.v2`; the manifest stays
  `goppi.paired_run_exchange.manifest.v1`). Its `assignment_digest` is a salted commitment, one value
  in the execution source, every row and every trajectory case context, marked by
  `assignment_binding.commitment_profile: "salted_length_prefixed_sha256_v1"`; the 32-byte salt is
  written first to a private `assignment-salt.json` outside the exchange. Its stage inventory lists
  every planned stage with the producer stage classification and, for a stage never run, a closed
  `not_run_reason` and its planned case count only. `source.runner_declaration` declares the model
  and thinking level from the sealed plan (`max` when the plan omits the level) with provider `historical-provider`,
  which every Pi profile selects, or no model for the deterministic runner; export and verification
  refuse a trajectory case context whose runner differs from it. v1 stays the default with
  unchanged bytes and can be pinned with `--exchange-format v1`; `run verify-paired` reads both,
  and for v2 input only `data.format` and `data.trajectory.format` gain the value `"v2"`. Verified
  locally with controlled synthetic native cycles, a v2 golden and refusal vectors under
  `fixtures/conformance/`; no provider was contacted and no consumer reads v2 yet.
- `goppi task run` runs a task's one live attempt in the live model under its sealed grant v2 file, and
  `goppi task recover`, `task evaluate`, `task result`, `task show`, `task check` and MCP
  `goppi_get_task` read and continue that live attempt. New versioned records: the live attempt
  observation `goppi.task_world_pi_live_attempt_observation.v1`, the live patch seal
  `goppi.task_world_patch_seal.v2` and refusal `goppi.task_world_patch_refusal.v2`. Run and
  recovery reports print `grant_consumption` (`consumed`, `not_consumed`, `unknown`) with
  `grant_consumed` true, false or null. Verified locally with a fake TLS upstream and a synthetic
  key; no real provider was contacted, and the full installed sequence with a provider is left to
  the separately authorized live rehearsal.
- Additive contract changes a strict consumer must accept: `goppi.task_world_task_view.v1` gains
  the execution gate `grant_consumed_claim_unrecorded` and the model execution value
  `live_provider_dimensions`; `goppi.task_world_task_result.v1` gains the optional
  `attempt.live` object and the gateway exchange reasons `response_missing` and
  `ledger_unavailable`; the patch ineligibility and evaluation reasons gain
  `provider_turn_incomplete`, `workspace_not_collected`, `workspace_quota_exceeded`,
  `test_profile_not_live_evidence` and `collected_workspace_changed`. A fixture attempt's view
  and result bytes are unchanged, and `goppi task grant` no longer prints `task_run`.
  The view's policy attempt also gains `decided_on_policy_host` (a live attempt the project has not
  claimed, read under another account, host or host key than its policy's) and its next action
  `run_on_policy_host`, which `goppi.agent_result.v1` names too; `goppi task policy` run again
  gains the attempt values `grant_consumed_claim_unrecorded` and `unknown`.
- Add a CLI-only private five-file exchange for terminal reviewed answer assessments. The new
  `assessment export --source-salt-output` authenticates the local record before publication and
  writes, outside the exchange, a private salt directory; the exchange carries only a salted
  commitment to the retained answer, never its digest or length. `assessment verify-exchange`
  checks content closure and, given both `--source` and `--source-salt`, the commitment; either
  alone is refused. An answer whose review reused an earlier authenticated case review exports
  too. The portable result does not establish independent provenance, answer quality or
  operational authority. Historical operator-answer exchange commands remain separate.
- Exchange output directories for paired, historical operator-answer and reviewed exports refuse a
  destination whose parent chain reaches the source project by directory identity, so a macOS
  firmlink alias (`/System/Volumes/Data/...`) is refused like the canonical path, and the new
  directory's mode is set through its own no-follow handle. Exported bytes are unchanged.

- Add evaluator-only `goppi task result --private`, which binds exact base64 candidate output and
  its stdout arrival index to the same verified public task-result snapshot while keeping raw bytes
  out of MCP, agent envelopes, public JSON, human output, and result pages.

- `goppi task evaluate --project <evidence-directory> --task <id> --workspace-root
  <evaluator-only-directory> [--docker <executable>]` seals a recorded fixture attempt's patch and
  runs its sealed acceptance test once in local read-only Docker without network, a model, a
  provider or a grant, and prints the existing `goppi.task_world_attempt_evaluation_result.v1`.
  Exit 0 means the run is recorded, not accepted; a pending or blocked call exits 3. SIGINT or
  SIGTERM stops a started run through the executor's own end, which records it, or leaves it for
  the next `goppi task evaluate` to recover when Docker cannot confirm its end; a started run is
  never rerun. The result is printed and the command exits 130 or 143; a signal before the call
  seals and runs nothing.
- `goppi task result --project <evidence-directory> --task <id>` prints the new
  `goppi.task_world_task_result.v1` read model without Docker or writes, even after the source and
  workspaces are gone: the task view, the single attempt's evidence and changed paths, the patch
  seal and sealed acceptance run with its reason code, `world_prediction: not_bound`, one `limits`
  object (`merge_authorized: false`) and raw trace slots: the candidate output's state, raw size
  and record digest, and the gateway exchange, which no build records yet (`not_recorded`). A
  delta of more than 5,100 changed paths is now recorded as unavailable with a known scope
  violation, so `task show`, `check`, `result` and `goppi_get_task` remain readable with a bounded
  path projection and no patch eligibility.
- Keep a v5 Pi attempt's candidate output, whose receipt digests named bytes nothing kept. Before
  its terminal record `30`, the owner seals the candidate's stdout and stderr as the bytes it wrote
  in `25-candidate-output.json` (`goppi.task_world_pi_candidate_output.v1`), with when each of the
  first 65,536 stdout chunks arrived. One store reader returns them only as the receipt vouches for
  them (`recorded`), or says why not: `withheld`, `not_recorded` (an older journal),
  `not_available`, `not_vouched` (a record no receipt vouches for, as between `25` and `30`) or
  `invalid`. The record is local private evidence: the task result's
  `attempt_trace.candidate_output` shows that reader's state with only the raw size and the
  record's digest, the result enum widening without a new schema version. The task result reads
  `25`: a damaged record changes only its slot, while a read that may clear on retry, such as
  `EACCES` or `EIO`, fails the whole read (`read_failed` in `task show`, `check`, `result` and
  `goppi_get_task`) like any journal record's, and a `25` write interrupted midway leaves a
  temporary file that closes the whole journal, as for every journal record. The receipt binds
  only the two stream digests, so the `withheld` mark and the arrival index rest on the record's own
  digest until profile v2 cites it. When the output holds a provider credential the attempt's
  gateway was given, in a form the leak scan finds (see Security), or the scan cannot complete,
  both streams are kept as digests only; a fixture attempt's gateway in this build is given none.
  Other values, such as a
  secret the repository holds, are not filtered, so treat the evidence directory as privately as
  the repository, and output an executor held when it stopped before `25` is lost. A refusal
  before the start, an unobserved end and a recovery write no `25`. A v5 request now asks for at
  most 48,362,492 bytes of candidate output, the largest whose `25` one project file read admits;
  the product asks for 8 MiB.

### Changed

- Support Node.js 24 and 26, following a maintainer decision (2026-12-08) to support the newest
  LTS line. `package.json` engines are `^24.0.0 || ^26.0.0`, matching the runtime gate; `goppi
  doctor`, `init`, `try` and the local example still refuse other majors, such as 25 or a 27
  pre-release, with `NODE_VERSION_UNSUPPORTED`. Building from source needs Node 26, or 24.11.0 or
  newer on Node 24, because the build chain (`tsdown`) requires it; `pnpm run build` and the quality
  gates refuse an older Node. Builds use exact versions: `.nvmrc` pins Node 26.14.0 for development,
  the required CI checks and the release workflow, and the Node 24 CI job uses 24.20.0. The
  `pnpm.executionEnv.nodeVersion` setting is removed: it made pnpm 9 download and run Node 24.20.0
  for every script, so a Node 26 build was never exercised and a Node 24 check could not be
  selected.
- `goppi task result` and MCP `goppi_get_task` name the reported cost a live policy declares the
  way `goppi task policy` and `task grant` do. Wherever a live policy is stored and the attempt's
  records verify (every execution gate of such a task but `execution_evidence_invalid`),
  `goppi.task_world_task_result.v1` carries the optional `attempt.declared_reported_cost`
  (`max_reported_cost_usd`, `measurement: "not_measured"`,
  `reported_cost_is_not_provider_billing_cap: true`), the policy's declaration, which one contract
  owner (`taskWorldDeclaredReportedCost`) builds for the policy and grant output and the task
  result. No live attempt measures reported cost, so it bounds nothing. Additive contract change a
  strict consumer must accept; a result without a live policy keeps its bytes. The MCP tool list is
  unchanged in size, since a result envelope's subject is plain JSON in its output schema.
- `goppi task policy` and `goppi task grant` keep the declared reported cost apart from the limits
  a live attempt enforces. The policy printed `max_reported_cost_usd` on its `Limits:` line and in
  its JSON `limits`, and the grant on its `Bound policy:` line and at its JSON top level, yet no
  live attempt measures reported cost or stops on it; a grant only checks that its value is at most
  the policy's. The policy's `Limits:` line and JSON `limits` now hold only what the attempt
  enforces: the request count, the request size, the output tokens each request may ask for, the
  workload time and, on the `Workspace:` line and in `limits.workspace`, the workspace. Both
  commands carry the declaration in a separate `Declared reported cost: …` sentence and a
  `declared_reported_cost` object (`max_reported_cost_usd`, `measurement: "not_measured"`,
  `reported_cost_is_not_provider_billing_cap: true`), which replaces the grant JSON's top-level
  `max_reported_cost_usd`. `goppi task run`, `task show`, `task check` and `task result` say that
  the attempt measures no cost instead of "reported cost is not a provider billing cap", and the run
  JSON's `limits` replaces `reported_cost_is_not_provider_billing_cap` with `cost: "not_measured"`.
  These JSON changes remove fields, so a strict consumer of the old output must change; no consumer
  in this repository reads them. The sealed policy and grant records and their digests are
  unchanged. Measuring the provider's usage and stopping on it is not implemented.
- A conformance runner that fails once the candidate's code has started is the candidate's own
  failure (decision 판-14): `endpoint_failure`/`agent_answer` with the new detail
  `candidate_code_failed`, scored `false` against its arm, where it was `missing`/`infra`. The
  runner's version 3 marker, the first bytes of its stderr, shows that the code started. It first
  reads the instruction and opens the runner file; a missing or unreadable runner stays `infra`.
  Natively only a non-zero exit counts: the runner runs as the same user as goppi and the other arm, so any
  signal, a fault's included, may come from outside and stays `infra`, and a genuine native crash,
  such as V8's abort when its heap is exhausted, is missing too. In Docker, where the runner is the
  container's PID 1 and the kernel drops every signal but SIGKILL it has no handler for, the exit
  status 128 + n of a synchronous fault (SIGILL, SIGTRAP, SIGABRT, SIGBUS, SIGFPE, SIGSEGV or
  SIGSYS) counts as well; any other status from 129 to 192, 137 above all, and Docker's 137 without
  an OOM report (`killed_cause_unknown`) stay `infra`. So does an end before the marker, or one
  whose stderr does not begin with it, as when Node, a native supervisor or a Docker CLI warning
  wrote first; goppi reports no diagnostic for that. Docker's OOM report after the marker is
  `agent_budget`, and the runner span keeps the new attribute `goppi.observation.process_cause`
  (`candidate_code_oom`) for it. goppi judges this when the runner first runs; a resumed unit that
  only its receipt rebuilds stays `infra` with `resume_replays`, and the local A/A projection, which
  reads receipts only, keeps `infra`. The paired exchange carries such a unit as its existing
  `agent_answer`: the detail stays in goppi's records and the runner span's
  `goppi.observation.answer_detail`, so the exchange schema is unchanged, while the row moves from
  missing to an observed failure. The native study experiment takes such a unit by the same rule,
  and the run summary table names the new detail. The isolated JSON producer's failures are
  attributed next.
- The `incomplete` example scenario's candidate runner now ends its own process for its one case
  instead of throwing an error: with SIGKILL natively, and with SIGKILL's exit status 137 in a
  container, where the runner is PID 1 and the kernel drops a SIGKILL it sends itself
  (pid_namespaces(7)); Docker then reports no OOM kill, so the end is `killed_cause_unknown`. A
  runner that is not PID 1 and whose kill was refused ends with `abort()`'s signal instead of an exit
  status, which natively would be the candidate's own end. The
  case stays missing (`infra`), as before: goppi cannot tell either end from a kill sent from
  outside, so it never counts it against the candidate. An error the runner throws once the
  candidate's code has started is the candidate's own failure (the entry above), so a throwing
  runner would show no missing evidence. Its generated proposal, and so the candidate's snapshot
  digest, change. A directory that already holds the earlier example keeps its files, and `goppi
  try` refuses it there as a changed template: try the new example in a new `--dir`, or create it in
  a new empty project. `goppi try` now also warns when an `incomplete` run has nothing missing.
- New runs record fixed-program version 3 (decision 판-14). The producer keeps version 2's bytes;
  both versions 2 and 3 add the marker's 27 bytes to their request output limit. The conformance
  runner's version 3, in Docker and natively, reads the instruction and opens the harness runner
  file before writing `goppi:candidate-code:start` as the first bytes of stderr, then imports it.
  A missing or unreadable runner stays `infra`; a later non-zero exit can be attributed to candidate
  code (the entry above). A producer that exits non-zero is still `infra`. Version 2 wrote the marker
  before import, so its saved `candidate_code_failed` detail cannot establish that the runner loaded:
  cycle replay refuses that attribution with `LOCAL_RUN_FIXED_PROGRAM_EVIDENCE_UNVERIFIED`, and
  offline source inspection marks it unavailable. Missing or unreadable version evidence is also
  unverified. Both keep the original sealed bytes unchanged.
  - The producer no longer refuses a return value over the 64 KiB candidate output cap itself, which
    made it exit 1 like a goppi failure, and writes nothing for a value JSON cannot write, such as
    `undefined`. It writes the JSON as it is, and the output admission scores the bytes as the
    candidate's invalid output (`agent_answer`/`candidate_output_invalid`), or `agent_budget` past
    the plan's output limit, where it was `missing`/`infra`. The unit is a Docker one, so the paired
    exchange, which takes native runs only, never carries it; `local-result.json` keeps its form and
    counts it as an endpoint failure instead of missing infrastructure.
  - Versions 2 and 3 requests' output limits add the marker's 27 bytes (stderr on native, the combined
    limit in Docker, within each executor's ceiling), so the plan's limit still bounds what the
    candidate's code writes.
  - A producer that writes nothing and exits 0 is now the candidate's invalid output as well
    (`agent_answer`/`candidate_output_invalid`): a return value JSON cannot write, a candidate that
    ends the process with status 0 before the producer writes, or a promise that never settles while
    nothing else keeps the process alive (a handle that keeps it alive, such as an interval, makes
    it a timeout instead; a non-zero exit before the write stays `infra`). Recording its evidence
    stopped the stage with a schema error, since the record of raw stdout holds at least one byte;
    empty output now keeps none, and the receipt's stdout digest binds the empty bytes.
  - New runs' request digests change with the programs' bytes. Versions 1 and 2 remain available to
    reconstruct finished run evidence except for the v2 candidate-failure attribution above,
    chosen by the version its marker records; an unfinished run that began under either earlier
    version is refused on resume, as the entry below says.
- A run that starts goppi's fixed programs (the conformance runner, or the isolated JSON producer
  of a Docker run with candidate calls) resumes only under the fixed program version it began
  with. A resumed run rebuilds its requests with the current programs, so resuming across versions
  would compare two programs as one; `goppi cycle` now refuses such an alias with
  `LOCAL_RUN_FIXED_PROGRAM_CHANGED` before it rebuilds any attempt or reuses any stage, and asks
  to finish the run with the goppi that started it or to evaluate the same plan under a new
  alias. `goppi run show` and `goppi run state` say the same: the reason
  `run_fixed_program_changed`, the next action of a new alias, and `resume_possible: "no"`. Their
  MCP tools send an agent to the run's execution state first, for its possible charges, and then to
  a new alias, and a refused `goppi_evaluate_plan` ends in the error
  `EVALUATION_RUN_PROGRAM_CHANGED` with the same two actions.
  - The version is recorded in the run's inventory-presence marker
    (`goppi.local_run_inventory_presence.v2`), not in the reservation, so the sealed
    `local-result.json` keeps its form. The fixed programs are now version 3 (entry above), so an
    unfinished cycle run of version 1 or 2 that starts them is refused.
  - A marker written before versions were recorded is read from the reservation alone: a native
    Pi run starts no fixed program and resumes; every other such run is taken to be version 1,
    without reading its plan or evalset. This simplification refuses some runs that start no fixed
    program, such as a Docker Pi run without candidate calls, once the version changes; no
    unfinished run of that age was known when it was chosen.
  - A local A/A pair compares its recorded runner argv with the one it would now build and refuses
    a resume that differs with `LOCAL_AA_RUNNER_PROGRAM_CHANGED`, before it takes the pair's owner
    and while it still has cases to run. The argv differs under another goppi's runner program and,
    for a native pair, whose runner argv names the harness by its absolute path, at another project
    location: a native pair moved before it finished is refused already now. The pair is finished
    with the goppi and project location that began it, or started again under a new alias.
- Results now say where an evaluation set's split salt came from. `evalset approve` (JSON and
  `--human`), the fixture pilot's approval, `run export-paired` (v1 and v2) and `run export-baseline`
  return `split_salt: {origin, limitations}`; `origin` is `csprng_generated`, `human_supplied` or
  `synthetic_fixture_fixed`, and every origin but the first carries `split_salt_guessable`.
  `export-baseline` puts it beside `manifest`, which stays the exchange file's own object. Human
  output, the fixture pilot's approval included, prints a `Split salt:` or
  `Evaluation-set split salt:` line and, for a guessable salt, a `Limitation:` line. `evalset draft`
  returns `split_salt_record` (`created`, `reused` or
  `not_used`). `run archive-terminal` and `run export-terminal` return `private_contents` and
  `handling` and print a `Private:` line; the stored closure manifest and its digests are unchanged.
  Exchange bytes and `run verify-paired` output are unchanged.
- The raw `draftEvalset` API drafts only synthetic fixtures (`CURATED_DRAFT_REQUIRES_AUTHORING`); a
  curated evaluation set goes through `goppi evalset draft`, which generates its split salt. The
  32-byte salt checks of the paired v2 assignment salt and the reviewed exchange source salt now
  share one schema, with unchanged refusal codes. The self-development pilot takes the drafted
  explore task as a required `--case`.
- `goppi evalset draft` refuses a split that would leave explore or confirm empty as
  `COMMAND_FAILED` with `failure_code: "PARTITION_INCOMPLETE"` and guidance on cases and
  `confirm_fraction`; it was `COMMAND_INPUT_INVALID` with `LOCAL_COMMAND_INPUT_INVALID`. It checks
  `evalset_id` against the local alias grammar (1 to 128 portable characters) before writing
  anything and names it in `invalid_fields`; before, such a name failed only when the draft alias
  was stored, after the draft and its private files were written. A split salt record that is not
  a private regular file of at most 4 KiB keeps the file's own refusal code, such as
  `PATH_INVALID`, `PATH_SYMLINK_REJECTED` or `ARTIFACT_TOO_LARGE`, and its guidance now names the
  record and its repair.
- Compatibility: `goppi.evalset_draft.v1` and `goppi.evalset_approval_receipt.v1` gained the optional
  `split_salt_origin` without a version change; a record without it keeps its bytes and digests. A
  build from before this change refuses a draft or approved evaluation set that has the field, so
  it cannot approve, prepare, run, export or resume that work, and a mixed-build cycle fails at that
  read. After a downgrade, draft a new `evalset_id`. See
  [schema versions](docs/OPERATIONS_RUNBOOK.md#schema-versions).
- The live model is `historical-live-model`: on 2026-11-23 the historical provider Coding Plan answered every `historical-retired-model`
  request with HTTP 400 code 1210. `goppi task policy` now seals the new
  `goppi.task_world_execution_policy.v3`, whose model is one of the live models, an append-only
  list that `src/contracts/task-world-execution-v2.ts` alone keeps (a listed model must also be in
  the pinned Pi image's catalog); the v6 request, the gateway program, the candidate's `--model`
  argument and its model controls take it from the policy. Its policy file keeps the schema
  `goppi.task_world_execution_policy_input.v2` but must name `historical-live-model`, and another model is
  refused as `policy_input_invalid` with the cause `model_retired` or `model_unsupported`. A stored
  `goppi.task_world_execution_policy.v2` (which names `historical-retired-model`) and its grant, claim, v6 journal
  and results stay readable and verifiable (regression tests pin the policy, grant, v6 request and
  program bytes), but its attempt never runs: `task policy` and `task grant` refuse it as
  `policy_model_retired` before any host probe, and so does the live claim decision behind
  `task run` while no claim is recorded, before any credential read or claim, so the refusal
  consumes no grant. Every `policy_model_retired` refusal, like every `task run` refusal once its
  grant is consumed, names the task view's own next action and sentence, read after the refusal,
  so `task policy`, `task grant`, `task run` and the views name the same step whatever its attempt
  already holds (an input file or readiness refusal comes first with its own fix). A v6 journal now
  reads as its policy's attempt only when its model and program digests are that policy's. Additive
  contract changes a strict consumer must accept: `goppi.task_world_task_view.v1` gains the policy
  attempt `model_retired`, whose next action is the existing `create_new_task`; the live policy,
  grant and claim refusals gain `policy_model_retired`; and the `next_action` of a
  `policy_model_retired` policy or grant refusal is any task view next action.
- A Pi stream line whose event goppi's canonical JSON cannot hold, once the event schema and its
  lifecycle accept it, is now refused on its line as `event_schema` by both readers, including the
  system-message lines Pi 1.3 and 1.5 project: a number past a double's range, or values nested
  more than 256 deep, a limit far below canonical JSON's own because goppi digests events inside
  further containers. Such a line no longer reaches the parse, where a digest of it ended the run
  with an exception; the parse refuses such captures as malformed too, while any other canonical
  JSON refusal, of a value only goppi builds, still throws. Canonical JSON names why it refuses a
  value (`CanonicalJsonError`, still a `TypeError` by name and message) and defines its form only
  up to 1,000 nested levels: a deeper value, which before failed only once the call stack ran out,
  is now refused when serialization reaches the limit, so the stack a value needs is bounded by
  the limit's depth.
- A candidate's output-format violation on the paired evaluation path now counts against the
  candidate's arm instead of leaving the comparison as missing `infra` (decision 판-14):
  - An isolated JSON producer's stdout over the 64 KiB candidate output cap is
    `agent_answer` / `candidate_output_invalid`, recorded in the new failure checkpoint
    `goppi.isolated_json_producer_failure.v3`, which keeps the output's size and digest past the
    cap and its bytes within it. New failures within the cap are written as v3 too; v1 and v2
    still read.
  - A conformance runner's answer that is not UTF-8 is `agent_answer` with the new detail
    `answer_not_utf8`.
  - For such units the paired exchange row changes from `missing` / `infra` to
    `endpoint_failure` / `agent_answer`; the exchange schema is unchanged.
  - The native study experiment and the run summary table read `answer_not_utf8` as the runner
    answer failure it is.
  - Still open (판-14 partly closed): a fixed producer that exits non-zero stays `infra`; historical
    version 2 conformance failure details cannot prove the runner loaded and are unavailable on
    replay. Version 3 preflights the runner before its marker, as above. A returned value over the cap
    no longer exits non-zero; see the producer behavior above. A native run also does not yet stop an
    extension's accidental write to Pi's stdout, such as a stray `console.log` (launcher v4 backlog,
    outside 판-14).
  - Documented as an inherent limit: a Pi stream goppi's reader refused because of a line the
    candidate harness's extension wrote on purpose stays `infra`. The extension shares Pi's
    process, so no reader can tell its lines from Pi's, and from there it can also forge the usage
    and steps the cost and step limits read on the paired path; the evaluator attack suite
    records forged usage and turns as accepted attacks. The task run live path reads neither: its
    gateway counts the provider requests (`docs/LOCAL_NATIVE_EVALUATION.md`,
    `docs/LOCAL_DOCKER_EVALUATION.md`, `docs/OPERATIONS_RUNBOOK.md`).
  - Covered by the evaluator attack suite's native cases, which run the fixed producer program
    itself, and by focused regressions.
- When goppi's reader refuses a Pi stream, the attempt stays `infra`, and its trace span now says
  why: `goppi.observation.output_rejection` (`not_utf8`, `not_json`, `event_schema`,
  `event_sequence`, or at the stream's end `stream_unfinished` and `empty_trace`), the 1-based
  stdout line (the lines read, for a reason found at the end) and, only for a field the event schema
  refused, its path. Of the stream's own text only that path's identifiers of at most 64 characters
  can be kept, never a value or a key that starts like a secret's value. Pi stdout is now split at
  LF before each line is decoded exactly, so the line that holds bytes that are not UTF-8 is named.
  Such a line now stops the run when it ends, not at its first invalid byte; the executor's output
  limit still bounds it. The lines of a chunk before such a line are now read (other refusals
  already read them), so such a failed attempt can keep more captured events and a larger
  completed-usage lower bound than before. The public `PiTraceAdapterError` gains an optional
  `field`: for `event_shape`, the event field refused, by the name goppi's schema gives it.
- Contract changes of the isolated-judge profile, which a strict consumer of an older build
  refuses: `task test create` takes `goppi.task_world_acceptance_input.v2` (`exercise_script`,
  `judge_script`) and refuses a v1 input with `test_profile_retired`; `task test review` takes
  `goppi.task_world_acceptance_review_input.v2`, whose reviewer declares
  `exercise_reports_observations_only: true`. New records: the candidate
  `goppi.task_world_acceptance_candidate.v2`, the review `goppi.task_world_acceptance_review.v2`,
  the calibration intent, control and result `goppi.task_world_calibration_{intent,control,result}.v2`
  and the acceptance record `goppi.task_world_attempt_acceptance.v2`, each naming its exercise and
  judge runs. `goppi.task_world_attempt_evaluation_result.v1` and the task result's
  `limits.verdict_integrity` widen to `candidate_code_shares_test_process` or
  `candidate_code_outside_judge_container`; the evaluation reason and refusal enums gain
  `exercise_receipt_not_completed`, `exercise_input_unverified`, `exercise_output_unavailable` and
  `test_profile_retired`; `goppi.task_world_task_view.v1`'s `independent_acceptance` gains
  `profile_retired`. A test of the retired profile is never reviewed, sealed, calibrated or run
  again; a task with a sealed one is `profile_retired` with the next action `create_new_task`,
  and only a run journaled under it is resumed. `task test create` refuses an exercise and a judge
  that are one script (`test_scripts_identical`), and calibration refuses a known-wrong commit
  that changes more than 32 selected files (`known_wrong_too_broad`), more than its hostile
  controls can name. Records written under the retired profile stay
  readable and keep their bytes and digests.
- Recheck a v5 Pi recovery's reservation envelope, original owner and pinned Docker Engine under
  its recovery lock before mutation. Emergency stop now re-inspects candidate and gateway
  ownership by attempt labels, role and journaled ID, and leaves unverified or foreign resources
  pending instead of sending them a Docker mutation. If creation may have happened before its ID
  was journaled, a missing or foreign reserved name no longer proves that the container never ran:
  recovery leaves `STOP_UNCONFIRMED` without a receipt or cleanup claim. A renamed container that
  lost its journaled locator may still run until its owner is identified and stopped. Recovery now
  searches only after lock-held admission, with six exact labels and a bounded full-ID list, to
  stop a unique renamed candidate or gateway. Zero, multiple or malformed matches remain unknown;
  discovery never creates a journaled locator, terminal, receipt or cleanup claim.

- New local Docker attempts open their journal store only after request-only refusal checks, then
  bind one captured Docker context and Engine ID into the atomic `00-reserved.json`. Every daemon
  read and mutation in that attempt is pinned to the recorded context and verifies the Engine ID
  before and after the call; a mismatch leaves terminal and cleanup evidence pending instead of
  treating another daemon's missing resource as this attempt's result. Historical unbound journals
  remain readable but cannot use Docker to settle an unfinished attempt. New Pi gateway terminal
  and cleanup v2 records distinguish an observed stop, removal by this cleanup and an already
  missing container, so cleanup no longer inherits ownership from an earlier observation.

- Curate the SDK root before the first release by removing the approved 18 names
  `evaluateHistoricalCalibration`, `createHistoricalCalibrationPlan`,
  `createHistoricalCalibrationReceipt`, `DecisionSchema`, `EvidenceBundleSchema`, `PatchState`,
  `PatchManifestSchema`, `SealedReportStageSchema`, `authorGitTaskEvalsetSpec`,
  `getAuthoringCases`, `EvidenceAssemblyInput`, `GateClaimRequirement`,
  `calculateGateClaimPolicyDigest`, `assessRegression`, `AcceptanceReasonCodeSchema`,
  `parseAcceptanceDecision`, `RegressionAssessmentSchema`, and `parseRegressionAssessment`.
  This change is limited to the `goppi` root facade; the retained domain implementations and
  internal barrels continue to serve Goppi itself, and the packed-package checks enforce the
  curated runtime and type-only root export sets.
- The Pi workspace observation keeps v1 bytes and digests for historical records, including
  over-limit ones. New stable deltas with at most 5,100 changes still use v1; larger ones use a
  bounded v2 observation with `change_limit_exceeded`, total counts and one full file-change
  witness for a known scope violation. The reader verifies that witness against the reserved base
  and write policy; it cannot independently reconstruct the writer's totals or firstness from
  the bounded record. Identity loss and scan failure retain their earlier uncertainty reasons.
- The read-only MCP world attempt and observation tools are one `goppi_get_world_check` read,
  with `goppi world show-check` as its CLI twin. It distinguishes a failed attempt with no
  observation from a successful attempt whose observation has not been published, and preserves
  verified attempt evidence when the observation cannot be read. The old MCP names are removed;
  `world show-attempt` and `world show-observation` still provide their raw JSON and human reads,
  but their short-lived `--json-envelope` variants are removed before the first release. The
  execution MCP tool is named `goppi_evaluate_plan` instead of `goppi_evaluate`; its effects and
  input remain the same. The published tool table is generated from the application registry.
  Read-only `tools/list` is back within its 57,000-byte target: each `outputSchema` defines the
  JSON value once, where it held a copy of one definition for each field that holds a JSON value.
- A checked `goppi_get_task` result page now carries `check_workspace:true` into its next-page
  action and CLI twin (`goppi task check --json-envelope --paths-offset <n>`). Following the
  action preserves the workspace-check state and whole-result digest across pages.
- Every MCP tool result is one agent result, `goppi.agent_result.v1`: `status` says whether the
  call did its job, `verdict` what the evidence shows (`run_classification`, `plan_validity` or
  `task_acceptance`, with its authority and the reason codes that explain it), `limits` what it
  does not establish (the constants `merge_authorized: false` and `human_review: "required"` and
  registry codes such as `not_merge_approval`), `next_actions` who may act next, by which tool or
  CLI command and with which effects, and `error` a registry code with its category and retry
  rule. The previous result, such as the sealed `goppi.command_result.v1` or the task result read
  model, is its `subject`, byte for byte; `summary` is the first line `--human` prints. The one
  text block is the envelope as JSON with every control, formatting and line separator character
  escaped, so a candidate-chosen path or a task description reaches a text-only reader as
  neither a line nor bidi formatting. A tool error (`isError`, now also an unknown run alias,
  task or attempt, a run, task or attempt record that cannot be read or verified, invalid
  arguments and a busy or overloaded server) is the same envelope with its code and at least one
  next action. A refused evaluation's error names its failure's family:
  `EVALUATION_BUDGET_EXCEEDED`, `EVALUATION_TIME_LIMIT`, `EVALUATION_CANCELLED`,
  `EVALUATION_INFRASTRUCTURE_UNAVAILABLE` or `EVALUATION_EVIDENCE_UNVERIFIABLE`, each with its own
  retry rule and next steps, or `COMMAND_FAILED`. A busy server's retry is the same call with that
  call's own effects, and an unfinished Pi attempt's outcome is a second reason code
  (`attempt_outcome_timeout`, ...). Every tool's `outputSchema` is the envelope narrowed to its
  operation's verdict and errors. In the read-only profile an evaluation step names
  `goppi_evaluate_plan` as unavailable and gives its `goppi cycle` command, which runs in the project
  directory its `cwd` names. The `goppi.world_attempt_lookup.v1`,
  `goppi.world_observation_lookup.v1` and `goppi.task_world_task_list_failure.v1` results and the
  `task_result_too_large` tool error are gone.
- `goppi run list`, `run show` and `run state` with `--json-envelope` print the agent result their
  MCP tools return for the same arguments, refusals included (the command result is its subject
  and is still what `--json` prints), and `goppi task list`, `task show`, `task check`,
  `task result` and `world show-check` accept `--json-envelope` for
  the same. Malformed flags stay usage errors, and every other command keeps its
  `--json-envelope` output.
- `goppi_get_task` pages a delta whose changed paths exceed 100 or 16,000 escaped characters: the
  subject is then a `goppi.task_world_task_result_page.v1` page with the totals, the digest of
  both whole lists and its own digest, and the next page as the next action, read with the new
  `paths_offset` argument or `goppi task result --json-envelope --paths-offset <n>`; an offset
  past the last path is invalid input. The task result text starts with
  `evaluation=… verdict=… merge_authorized=false` instead of `status=…`, puts the candidate-chosen
  path lists last, labelled as chosen by the candidate and unverified, with at most 20 names in
  1,000 characters each, and a lookup that cannot read its task now says `status=unavailable`. A
  malformed task ID in a sentence is cut to 64 characters after escaping.
- Every MCP tool description follows one slot template: what the tool is for, when to use it,
  when not to, its effects and what it returns, with the limits a result does not state yet. The
  server instructions say what Goppi judges, when to search its tools and the authority boundary
  (a verdict is never merge, deploy or approval authority, and execution follows only an explicit
  user decision) within their first 512 characters, then that every tool works on the one project
  the server was started with and that no result is permission to run anything, by tool or CLI.
  The server advertises `tools.listChanged: false`, since its tool list is fixed at startup, and
  its input schemas no longer carry `readOnly`. With the agent result, the descriptions leave
  each limit to the result's `limits` and keep one limit phrase each, and the instructions say how
  to read the envelope.
- MCP `goppi_get_task` returns that task result read model, as its agent result's subject, instead
  of the bare view (the view is its `view`), and its summary is the first line of the one rendering
  `goppi task show --human`, `check --human` and `result --human` print. Paths the candidate chose
  appear in that text only inside escaped path blocks. An unknown or unreadable task is now a tool
  error (`isError`) with its code and next action, replacing the
  `goppi.task_world_task_lookup.v1` result. Its description follows the slot template, and the
  server instructions name the task and world tools by category instead of by name.
- The task sentences that said no command shows a result or evaluates an attempt now name
  `goppi task result` and `goppi task evaluate`, and the not-found sentence of every task command
  names its code and next action. A `--task` value that is not a task ID is reported as an unknown
  task and shown only escaped, in the human sentences and the JSON errors alike.
  `goppi task test calibrate` and `goppi task recover` hold SIGINT and SIGTERM like
  `task evaluate`: a signal before the call runs nothing, a control run that calibration started
  is stopped and recorded and no further control starts, and a recovery that started runs to its
  end.

- Tell why a v5 Pi attempt could not conclude instead of answering `DOCKER_UNAVAILABLE`. A run and
  a recovery each answer such an attempt once, at their boundary, from its journal: after a start
  intent (the gateway's `09` or the candidate's `20`) a retryable failure is `STOP_UNCONFIRMED`
  while the pod's stop is not recorded (`30` and `45`) or the journal cannot be read, so provider
  spending may continue until the gateway deadline, and `CONCLUSION_PENDING` once that stop is
  recorded, or when the conclusion began with nothing started, while the ledger (`46`), the receipt
  or the delta (`60`) is not recorded or readable yet. Both are retryable and keep the cause as their
  `detail`; a refusal before the start keeps its own code there when its conclusion fails
  retryably, and a deterministic failure keeps its code and detail. While the stop is unconfirmed,
  the run, or a recovery holding its lock, kills the pod's containers to stop spending and keeps
  them as evidence. A recovery whose lock cannot be released still answers its code, with
  `RECOVERY_RELEASE_FAILED` as the detail. A `60` that cannot be published, or an existing one that
  cannot be read, is no longer silent: the attempt answers `CONCLUSION_PENDING` (`OBSERVATION_*`) and
  a later recovery publishes the same delta, while an existing `60` whose bytes fail verification is
  a `STORAGE_FAILED` that is not retried. Recovery of a journal whose receipt is not settled (a
  pending cleanup, or a delta recovery could still derive) now changes it only on the recorded host,
  for a v5 pod only while no process holds the recorded owner PID and only under the recovery lock;
  otherwise it answers `recorded` from the journal without calling Docker or writing a file. A v1-v4
  recovery on another host likewise answers `recorded` with its pending cleanup, and on the recorded
  host still converges. The view and recovery judge settlement with one rule, and the recorded
  owner with one rule too: the same host by the host name this process read once, so a host renamed
  while it runs can no longer make a live owner look gone, and alive while a process holds the
  recorded PID; recovery, its lock and the view share it.
- Conclude a Docker attempt only after its container is observed stopped or Docker confirms its
  removal, by one rule the v1-v4 workload, the v5 candidate and gateway, and every recovery share.
  A container still running after its kill, one Docker cannot inspect, and one that never started
  although its start was requested are removed, because Docker can still process the start it was
  sent (an installed `test:e2e:docker` once caught such a late start running for 0.07 s); a start
  seen at a later look is recorded with the stop that followed, and a container this rule killed
  while it ran after its attach completed is a `transport_failed` run. When only the removal
  confirms the end, no container state Docker did not report is recorded: a container last seen
  running gets no exit code (Docker's 0 was recorded before), and one that could not be inspected
  after its attach is recorded as `timeout` or `transport_failed` without a container state; the
  receipt's finish time, which its schema requires, is then the time Goppi confirmed the end.
  When neither an inspection nor a removal confirms the end, nothing is recorded: the container
  gets one last kill
  to stop spending, a v1-v4 run answers `DOCKER_UNAVAILABLE` with the detail
  `WORKLOAD_END_UNCONFIRMED`, and a v5 pod `STOP_UNCONFIRMED`; recovery concludes it later. A v1-v4
  run whose journal write fails after its container exists now only kills that container and leaves
  it to recovery, instead of removing it without confirmation. Docker's answer that a container or
  volume is absent is judged by one rule: only its not-found errors count, never a permission
  error, an unreachable daemon, an API version mismatch or a removal already in progress. A v5
  gateway that this rule already removed keeps, in its cleanup record, the ownership its stop
  record observed. `goppi task recover` now checks only that the task exists, so an unrelated
  invalid acceptance or calibration record no longer blocks it, and its `--human` text explains both
  new codes. The formats and digests of requests, reservations, journal and recovery records and
  receipts are unchanged, and so are their bytes wherever Docker reports the same states; the view
  and result JSON keys and enums are unchanged too, and `executor_code` can now carry the two new
  codes, which belong to the v5 pod's answers only: the codes of v1-v4 runs and v4 evaluator tests
  and the stored evaluation reason codes are unchanged. Known limits: a start Docker processes
  between the last look and the removal of a never-started container runs until that removal (5 of
  12 such starts landed 8-1,084 ms after their start CLI was killed). A v1-v4 run records it from
  its start event as `transport_failed`, so a v4 acceptance run that started this way is final
  instead of retried; its receipt has no start time, which Docker never reported, so the local A/A
  assurance, which counts started runs by that time, counts it as not started; a v5 candidate still
  records it as `start_failed`. A container whose kill and removal both fail can spend until
  recovery; an attempt uses the daemon its Docker context names at each call, so switching the
  context during a run or before its recovery can make another daemon's not-found answer look like
  an end, which concludes the attempt while its container on the first daemon keeps running until it
  is stopped by hand; a v5 gateway caught by the same late-start race is recorded as
  `never_started`; a process started after the host name changed only reads attempts recorded under
  the old name; and the owner's own process still counts as alive, so an attempt it could not
  conclude waits for that process to exit before recovery.
- Keep Docker process output as the bytes the process wrote. POSIX and Docker deliver stdout and
  stderr as byte streams and the Docker CLI's output cap counts bytes, but Goppi decoded them to
  UTF-8 text first, turning each invalid sequence into U+FFFD, and that text became the evidence:
  output within the cap could decode past it, fail to store and leave a run without its receipt, and
  a verdict line with an invalid byte inside a JSON string parsed once that byte became U+FFFD. A
  Docker run now hands its caller how the process ended and its two captured streams, a value that
  gives text only as exact UTF-8 (WHATWG Encoding, `fatal`, the BOM kept) and refuses every implicit
  conversion to text or JSON; no text view is handed on, and a native run hands on the same
  captured bytes. Goppi's canonical JSON, which never calls `toJSON`, now serializes only JSON
  values (RFC 8259, 3) and refuses an object that is not plain, such as a Date, a Buffer or a
  captured stream, instead of writing its enumerable properties. Every v1-v5 receipt's
  `stdout_digest` and `stderr_digest` hash those bytes, framed as before, so a digest of UTF-8
  output keeps its value and its receipt verifies as before.
  A v4 calibration or acceptance run stores its streams in `25-calibration-output.json` as schema
  `goppi.task_world_calibration_output.v2`, their base64 under the same two digests; a v1 record,
  which holds their text, is still read as that text's UTF-8 bytes, a text that is not well formed
  (a lone surrogate, which WHATWG's UTF-8 encode would make U+FFFD's bytes) is refused, and either
  is read only within the run's raw cap, the request's `output_bytes`. A v4 request now keeps that
  cap within the 4 MiB a stored output holds, so output past it ends as the Docker CLI's
  `output_limit` with its bytes kept, where a larger cap let it pass the CLI and fail to store. One
  store reader returns a run's streams only when its receipt vouches for them and their digests
  match it, and only a judgment that needs a run's output reads it: a generation's state and the
  task view read it only for a run whose start was never observed, and a record that keeps no text
  never does. Stored bytes that fail that vouching are no input to retry: the run's input check
  records it `input_unverified` once, its verdict stays unknown and keeps no text, and it never
  counts as a run whose start was unobserved. One rule names a storage failure that may clear: a
  read or write that failed at a system call, also when the storage layer wrapped it as a failed
  write, and a bounded scan that another process's publication outlasted, whose code says the
  caller may run it again. Only such a failure is retried where a v4 run's input check reads the
  stored output or writes its record `60`, where a verdict reads the stored output, and where a
  v5 pod reads its stored delta `60`. Elsewhere a storage failure stays retryable whatever its
  cause, an integrity failure too: where the v4 executor opens its store or reads its journal,
  and where a v5 pod publishes its delta or writes its journal. A verdict whose
  stdout is not UTF-8 is no JSON text (RFC 8259, 8.1) and is `invalid_output`; stderr must be text
  too, because a record of an observed verdict keeps both streams' exact text bound to
  the receipt, so a calibration control or attempt acceptance record keeps a stream's text and
  SHA-256 only when the stream is text, and otherwise both are null and the bytes stay in `25`,
  which the receipt's digests name. Output that is not UTF-8 now ends each other role's run as that
  role's failure, the same on a first run and on a resume: an isolated JSON scorer's or a local
  verifier's response and a baseline verifier control's response as `verifier_process_failure`, and
  a conformance runner's answer as `infra`; the scorer's settlement binds the captured bytes to its
  receipt. The credential scan searches the bytes a process wrote, so a credential between bytes
  that are not UTF-8 is still found. The isolated JSON producer reads its candidate output from the
  run itself, and its failure evidence is checked against its receipt by those bytes. Workspace Git
  output is exact text or the call fails, so a path that is not UTF-8 is refused, never renamed.
  A v4 run recovered without its terminal observation (`outcome_unknown_after_start`) can never get
  an input check, so one rule that calibration, the attempt evaluation and the executor share now
  concludes it without one, as `operational_unknown` (`input_check_incomplete`, no longer
  retryable): a calibration control in that state no longer waits forever, and the attempt
  evaluation records what it recorded before, without its PID check. One function records the input
  check of a first owner and of a resumed run alike, from the receipt, the marker and the sources it
  checks: a resumed run whose copy or test changed records `workspace_changed` or `test_changed`
  and concludes, where it stayed in progress, and a journaled calibration control resumes from its
  own request, once its record's binding rule shows it is that control's, as an attempt evaluation
  does, rather than from a copy published again, which its journal refused as another request. A
  resumed run is answered and judged from its journal as its first owner's run is: one rule maps a
  recorded input check to the executor's answer for both, and a run without a verdict is named by
  the first verdict condition its journal fails, whichever of the two observed it; an executor
  answer that may change on the next call concludes nothing, so a passing storage failure never
  names a run, and only a refusal its journal does not record, such as a mount policy mismatch, is
  named by its first owner alone. A resumed run
  whose input check is `input_unverified` is therefore recorded with the reason its journal gives,
  as its first owner records it, such as `receipt_not_completed` for a start failure, no longer
  `input_check_incomplete`, and a resumed run never started is `operational_unknown` with
  `receipt_not_completed`, no longer `recorded_without_output` with `process_unavailable`, which
  remain only to read older records. The input check now tells a completed exit-0 run from any
  other by its receipt alone, so a run Docker reports OOM-killed while its process exited 0 records
  `input_unverified` and is judged `receipt_not_completed`, where its first owner recorded
  `marker_missing` and refused it as an input binding mismatch. A source check keeps text
  decoding, child process `encoding` options and output caps with their owners, and lists each
  read still outside them as an exception or as deferred to a named slice.
  Known limits: a receipt sealed before this change hashed the replacement text of output that was
  not UTF-8, so an isolated JSON producer failure recorded from such output no longer verifies
  against it, and a resume or view of it is refused; a v1 record that earlier unreleased code wrote
  from such output, whose replacement text outgrew the raw cap, fails its receipt's vouching, so
  its run concludes unverified; a v4 reservation journaled with an `output_bytes` over 4 MiB, which
  no product path requested, is refused; and the offline assessment verifier still reads a native
  run's text view with U+FFFD in place of invalid bytes.
- Make Goppi's runtime create every container with `--pull never`, so a v1-v4 run, like a v5 pod
  already, uses only the local image its executor inspected; one owner now builds the start of every
  create. Docker's default `--pull missing` pulls an image the daemon lacks, with the registry
  credentials of the Docker CLI's configuration, so an image removed between the executor's
  inspection and its create was fetched over the network and the run went on (Docker CLI reference
  for `docker container create` and docker/cli `createContainer`, checked 2026-11-15). Such a create
  now fails without a pull: the attempt is recorded without a container or output, v1/v2 as
  `transport_failed` and v3/v4 as `interrupted_before_start`, and recovery records its cleanup.
  `--pull` needs Docker CLI 20.10 or later; an older CLI rejects the flag, so its creates fail and
  its attempts are recorded as not started. Requests, reservations, receipts, journals and request
  digests are unchanged.
- Count a Docker v1-v4 workload's `workload_timeout_ms` from the container's start rather than
  from the `docker start --attach` call, so Docker's attach-to-start gap (over 4 s in 13 of 154
  local runs, at most 7.9 s) no longer uses the workload's time. Docker's start CLI reports neither
  the start nor the process's end, so the executor follows the container's own events from its
  creation (`docker events --since`) and both enforces the limit and judges it, as systemd's
  `RuntimeMaxSec=` and Podman's conmon do: it sends the start only after Docker has replayed the
  container's `create` event within `docker_cli_timeout_ms`, arms the limit when the `start` event
  arrives, counts it on its own monotonic clock alone, and clears it at the `die` event. A run is a
  `timeout` only when the limit fired before the `die` event and before the caller or the output
  consumer stopped it, so a workload that ends just inside its limit while its attach is still
  returning completes, and a `timeout` can be shorter than the limit by the events' few milliseconds
  of delivery. In 120 measured Docker Desktop starts the `start` event reached the executor a median
  2.2 ms and at most 18.3 ms after the workload's first output, never before it; a run the limit
  stopped can run past it by that delay and its kill: at most `docker_cli_timeout_ms` when the kill
  works, and otherwise until the removal or last kill of the end rule above. The start wait is the
  larger of `docker_cli_timeout_ms` and `workload_timeout_ms`, so every start the old deadline
  allowed is still allowed, and Docker Desktop's hold of a bind-mounted container's start falls
  within it, never within the limit: it was measured at up to 4.2 s in 120 starts, 6.85 s and 7.9 s
  in earlier measurements, 30.10 s in an installed end-to-end run, and 17.1 s behind another start
  held 50.8 s. A run whose start event does not come within the wait, or whose watcher ends before
  it, is stopped at once, and is `start_failed` only on proof that Docker never started it (no start
  was sent, the watcher saw the removal without a start, or Docker reported the start failed);
  otherwise it is `transport_failed` (v1/v2 `infra`), because a workload that may have started never
  had its limit; a v4 acceptance run recorded so is final, not retried. A created container is
  started only while Docker still reports it as the attempt's, by name, image and labels, and not
  yet started. v1/v2 never checked this after creation: a container Docker reports as another's or
  as already started now answers `CONTAINER_IDENTITY_MISMATCH` and is not started, and the attempt's
  own container, if it runs, is killed and left to recovery. v3/v4 checked only the ownership, at
  the mount check, which now also refuses a container already started and, as before, answers
  `MOUNT_POLICY_MISMATCH`, removes the attempt's own container and records the attempt
  `interrupted_before_start`. A malformed answer is `CONTAINER_IDENTITY_MISMATCH` in every version,
  and a v1/v2 look that fails or finds no container sends no start and is recorded as
  `start_failed`. The start intent `20` is now journaled right before the start, after that check
  and the event subscription, and a v4 run's streams `25` after its end only when `20` was
  journaled; a run that sent no start vouches for no output. The attached start call is capped at
  the start wait plus `workload_timeout_ms`; every other Docker call keeps its own
  `docker_cli_timeout_ms`, and the watcher ends at its `--until`, Docker's clock at the
  creation plus the start wait, `workload_timeout_ms` and the `docker_cli_timeout_ms` of the Docker
  calls around them, so it does not outlive an executor that died. Docker's own start time is not
  used to judge a run: since moby 27.0 it precedes task creation, so its meaning depends on the
  engine version. In v5 a deadline that passes before Docker reports any start is now recorded as
  `start_failed` instead of `timeout`, so a v5 `timeout` follows a reported start unless Docker
  cannot be inspected afterwards (`completed` always needs an inspection); in v1-v4 the proof rule
  above decides. An attach that ends without a start, formerly `completed` with exit 0, is also
  `start_failed`, in v1-v4 on the same proof: v1/v2 count it as `infra`, and the Pi version probe
  retries it as inconclusive instead of recording a permanent mismatch. A container Docker never
  started reports `exit_code: null` instead of Docker's creation default `0`, while a Docker start
  error keeps its code (such as `128`). In a v1/v2 Pi run a start slower than the start wait leaves
  no output, so that attempt's cost is unknown and the run starts no further paid attempt. The v5 Pi
  candidate still counts from its start call, which bounds the gateway's spending window.
  The attempt evaluation still reads a `timeout` without a start time as a run that never started,
  for receipts sealed before this change; a later `timeout` whose end only Docker's removal
  confirmed has no start time either, and counts so only without the input marker and with empty
  output, which the fixed loader prints before it imports the test, so its test never ran. Recording
  the start event in the journal (E4a-1b) will tell the two apart.
  Requests, reservations, journals, the receipt schema, and request digests are unchanged, so
  receipts sealed before this change carry the old deadline meaning under the same request digest;
  no byte marks the boundary, which is the commit introducing this change, and a paired run resumed
  across it can hold receipts of both meanings. Calibration and its resumed input check now read a
  run's stored output only when its receipt vouches for it, as the attempt evaluation already did: a
  control that never started is recorded as `operational_unknown` (`receipt_not_completed`, also
  when its input check had to be resumed) instead of stopping on the output
  reader's error, and an owner lost before the input check no longer makes every retry
  `STORAGE_FAILED`.
- Seal a coding task's completed fixture-provider attempt and run its sealed acceptance test, in the
  application API used by tests; no CLI or MCP command seals or evaluates an attempt yet. The
  attempt's one sealing outcome (`50-patch-seal.json`) is either the seal
  (`goppi.task_world_patch_seal.v1`), holding the exact after bytes of each added or modified file
  in the `60` observation's order and states, or a recorded refusal
  (`goppi.task_world_patch_refusal.v1`) when the stopped attempt copy, its empty `.git` placeholder,
  or the Pi controls changed after the run; both bind the policy, claim, Docker request, receipt,
  and observation, and one can never replace the other. A change made and reverted while the
  candidate ran is not detected (L12). Only an observed change is recorded: a copy that lost,
  replaced, or linked an entry, or grew past a size or count cap; a placeholder that is not the
  evaluator's own empty directory, including one the evaluator can no longer open, since the
  candidate controls it and `60` never reads it; or controls that differ. A changed task workspace,
  or an input that could not be read now (an access or I/O failure, the reread's time cap, or a file
  that changed while it was read), is refused without a record and can be retried. A sealing outcome
  or acceptance record stored before the attempt is recorded makes the execution evidence
  unverifiable, and no attempt starts beside one. A total above 16 MiB is not eligible, judged from
  `60` before any byte is read; a single file above 8 MiB already makes the `60` delta unavailable.
  The evaluator-only record (`goppi.task_world_attempt_acceptance.v1`, `60-attempt-acceptance.json`
  beside the calibration records) keeps the test ID, generation, loader digest, receipt, raw output,
  verdict, and apply status, and its verdict, evidence state, and reason code must agree. The run
  uses the Docker v4 owner calibration uses through a new `task_world_attempt_acceptance` operation,
  paired only with `evaluator_attempt_workspace`, `attempt_patch`, and an `acc-` attempt ID;
  calibration requests, their digests, and calibration control records are unchanged, and both share
  one set of verdict rules. A journaled generation or record counts only with the A2 candidate's
  image, test script, timeout, and limits. Each sealed patch has at most three deterministic `acc-`
  generations: a run proven never started is not a verdict, one call starts at most one new
  generation, and three such runs are recorded as `evaluation_attempts_exhausted`. Every other run
  is final, including one recorded as `transport_failed` because its event watcher failed, and one
  whose evaluator died while it ran is recorded as unknown once its owner is gone. A record a
  concurrent evaluation wrote first for the same run and verdict is the same result even when it
  names another reason; another verdict is a conflict. A journaled generation is always resumed from
  its own request. The evaluation takes no grant as input and consumes or extends none (it reads the
  stored grant record only to check the claim's binding), starts neither Pi nor the gateway, calls
  no provider, and writes neither the task workspace nor the attempt copy. An accept is only
  `observed_accept_local_unverified` with `verdict_integrity: candidate_code_shares_test_process`:
  the candidate's code runs in the hidden test's own process, where it can forge the verdict and
  read the hidden test, so the record's raw output stays evaluator-only; the accept grants no merge
  authority. Known limits: a receipt sealed before the start event watcher judged a start by
  Docker's last report alone, so a container that ran briefly without output while Docker reported
  no start would be run again; owner liveness is a PID
  check, so a reused PID keeps a run in progress and a run whose owner was recorded on another host
  never finishes on this one; a candidate that leaves enough empty directories to push the copy's
  reread past its time cap keeps sealing retryable, never sealed (E4a reviews the eligibility
  headroom); after a build changes its templates the view and the evaluation may disagree until
  N-a is resolved (E4).
- Widen `patch_receipt` and `acceptance_run` in the derived v1 task view and the v1 run/recover
  result from the `not_implemented` literal to enums that one classification computes for the
  view, the run/recover result, and the new evaluation result; the schema names are unchanged, and
  run/recover results now refuse a combination their execution gate cannot show. `next_action`
  gains `evaluate_attempt`, which a sealable or unrecorded sealed patch now shows instead of
  `inspect_attempt_result`; before the seal, a known changed task workspace shows
  `repair_workspace` first, and a sealed patch, which is tested on the task's base blobs, never
  does. Public outputs carry no test source, test output, or verdict reason.
- Report the execution gate of a coding task's single Pi attempt in `goppi task show`/`check` and
  MCP `goppi_get_task`, from the stored policy, one-use grant claim, and Docker attempt journal.
  This changes the derived v1 task view: the `execution_policy: "not_sealed"` literal is replaced
  by `execution_gate`, `attempt_outcome`, `policy_attempt`, `model_execution`, `patch_receipt`, and
  `acceptance_run`; the existing `agent_execution` field gains values; once a policy is stored,
  `missing` no longer lists `execution_policy`; and `next_action` gains `run_attempt`,
  `wait_for_attempt`, `recover_attempt`, `recover_on_owner_host`, `inspect_attempt_result`,
  `resolve_unstarted_claim`, `create_new_task`, and `preserve_evidence`. A locally matched
  calibration without a policy keeps `review_calibration`, as `goppi task test result` does,
  because no CLI or MCP command prepares a policy in this build. Stored task, acceptance,
  calibration, and execution records and their digests are unchanged. Records that cannot be
  verified against the task or this build show `execution_evidence_invalid` instead of failing
  the read.
- Add `goppi task recover`. It stops, records, collects the gateway ledger for, and cleans up the
  task's attempt when its recorded owner process is gone from this host; it never restarts Pi or
  the gateway and calls no provider. It reads only the policy record's attempt ID, and refuses
  while a process with the recorded owner PID exists on this host or when the owner was recorded
  on another host. No CLI or MCP command starts a Pi attempt yet: the preclaim check and the
  fixture-provider run exist only in the application API used by tests. A fixture rehearsal calls
  no model, consumes the policy's single attempt, and its delta is unattributed.
- Route cycle run aliases, baseline-discovery aliases, and submitted-answer assessment IDs
  separately in installed CLI help and in complete empty/missing run human views. A missing run
  still means only that no cycle run matched; machine result schemas, reason codes, and storage
  reads are unchanged.
- After a read-only offline assessment inspection, return `next_command: null` with a typed
  `next_action` for human review of terminal evidence or investigation of unresolved activity.
  Human output no longer recommends repeating the same inspection. This changes the derived v1
  inspection output; authenticated stored `assess_answers` records and their digests are unchanged.
- Separate an offline answer assessment's authenticated stored findings from this invocation's
  new-assessment, completed-replay, or read-only-inspection activity. The CLI command result now
  nests the unchanged stored view at `data.assessment` and reports observed local verifier process
  starts with explicit unresolved coverage in `data.invocation`. Consumers of the old flat
  `data.cases` path must use `data.assessment.cases`; the generic command envelope and historical
  assessment artifacts remain unchanged. A refusal without a returned assessment does not invent
  a zero-start claim.
- Fix new native and Docker cycles at reservation v3 and result v4 without a user-selectable
  generation. Keep sealed historical v1/v2/v3 results readable without live inventories while
  retaining fail-closed checks for result-bound evidence such as a paused run's fixed scope.
- Refuse unfinished historical v1/v2 reservations. Offer a human-gated resume for an unfinished v3
  reservation only when its authenticated presence marker and all three private inventory
  directories are valid. Missing or invalid coverage reports `inventory_coverage_unavailable` with
  no evaluate action; operators retain `.goppi/` and its integrity key and inspect possible prior
  charges before choosing a new alias.
- Treat the presence marker as proof of bound directory presence only, not record-roster
  completeness, provenance, truth, liveness, cleanup, or billing settlement. Results and resume
  guidance grant no automatic approval, merge, revert, publication, or deployment authority.

### Removed

- Remove the public companion-test evalset authoring function and its input types. The package did
  not ship the verifier program needed to run evalsets produced through that path. Historical
  companion-test verifier bodies, their exact serialized bytes and the readers of existing
  records remain supported.
- Remove the internal adversarial review code and its tests. No build entry reached it in the
  public history, and the built `dist` files are byte-identical. The product contract, the native
  evaluation guide and the support matrix no longer describe the review.
- Remove the internal repeat activation, rollout coordinator, old Git history importer, experimental
  estimators, unused barrel modules, orphan contracts and superseded single files with their tests,
  and the inert automation templates and GitHub workflow example. No build entry reached them, and
  the built `dist` files are byte-identical. The product contract, the measurement profiles, the
  report schema and the support matrix drop sentences about the removed code.
- Remove the internal execution-attempt kernel, the controlled submission bridge and the two older
  native Pi launchers (v1 for Pi 0.84.4, v2 for Pi 1.3.0) with their tests. No build entry reached
  the kernel or the bridge in the public history, the launchers left the build when v2 and v3
  replaced them, and the built `dist` files are byte-identical. The product contract, the native
  evaluation guide and the support matrix no longer describe the kernel or controlled submission.
  The product contract and the native evaluation guide drop compare from the disconnected features,
  since `goppi evalset compare-assessments` ships, and say, as `goppi doctor` does, that scheduler
  activation is not available in this CLI release.

### Fixed

- Name a Node.js that loads libnode from beside itself instead of letting native execution fail
  silently. Native execution runs a private copy of the requested executable, so that the bytes that
  run are the bytes whose digest was checked, and every native goppi process runs the Node.js that
  runs goppi. Homebrew's `node` 26.7.0 on macOS loads `@rpath/libnode.147.dylib` through the run paths
  `@loader_path` and `@loader_path/../lib`, which name the copy's directory, so dyld aborted the copy:
  `goppi try` ended `0 paired / 24 missing` with only `unsupported_profile` as a reason, and the
  native runtime tests failed three cases. A Mach-O executable that loads a library through
  `@executable_path` or `@loader_path`, directly or through an `@rpath` with such a run path, is now
  refused as `EXECUTABLE_LOCATION_DEPENDENT` before anything is copied, reserved or started, in every
  slice of a universal binary. `goppi try` on the native backend refuses such a Node.js with
  `NODE_EXECUTABLE_LOCATION_DEPENDENT`, exit 3, before claiming a directory, in human and JSON output,
  and `goppi doctor` reports `NODE_EXECUTABLE_LOCATION_DEPENDENT` as a failed system check, exit 2,
  `NODE_EXECUTABLE_SELF_CONTAINED` when a Mach-O executable passes inspection, or
  `NODE_EXECUTABLE_LINKAGE_UNCHECKED` as an advisory check when the executable is not Mach-O (such
  as ELF on Linux), cannot be read, or fails to read with another operating-system error, whose code
  (such as `EIO`) the check names; the refusal and failed check say to use a self-contained
  Node.js 24 or 26 from nodejs.org, nvm or fnm. When reading the Node.js executable fails with such
  an error, `goppi try` on the native backend refuses with that code as `failure_code`, exit 3,
  before claiming a directory. Of the 515 executables in one Apple silicon Mac's
  `/opt/homebrew/bin`, 96 load a library this way; copies of `node`, `brotli`, `adig` and `cjpeg`
  exited 134, and a copy of `ffmpeg`, which is not refused, ran. ELF executables are not checked.
  Records, request digests and receipts are unchanged.
- Two goppi processes minting this account's first host key or consuming the same grant together no
  longer refuse with `authorization_state_unknown` (`publication_residue` or `record_invalid`) when
  a peer's publication outlasts the other's publication scan, whether before the hard link (one
  link) or between the hard link and temporary unlink (two links paired with its own target while
  the writer's PID is live), as on a slow disk. A live writer's post-link two-link pair now
  exhausts the scan with `PUBLICATION_SCAN_BUDGET_EXHAUSTED` rather than `PATH_INVALID` (while a
  temporary linked elsewhere or a second hard link outside any live publication temporary still
  refuses as `PATH_INVALID`), and a read racing a peer's hard link between scan and open rescans
  once instead of refusing as `PATH_INVALID`. Because an exhausted scan says only that a writer has
  not finished, reads of the host key and of host records now retry with backoff for about 10
  seconds between scan attempts (a single attempt can itself take up to its own 30-second scan time
  limit, and reading the host key can run more than one read) and then share the one key minted or observe
  the settled record state (`already_consumed`, `record_partial`, or `record_conflict`). Past that
  retry window `task policy`, `task grant` and `task run` refuse with the new cause
  `publication_unsettled`, saying the state could not be confirmed within the wait limit (about 10
  seconds) rather than that another run took place, instead of naming residue or invalid records; a
  temporary in neither crash shape is still `publication_residue`. `task policy` and `task grant`
  consume no grant and name the same command again (`prepare_policy_again`, `seal_grant`).
  `task run` names `run_again` only when this account's host records then show the grant unused,
  and `preserve_evidence` while its consumption is unknown; the operations runbook lists what to
  preserve and how `goppi task show` confirms the grant unused before a retry. Verified with
  regressions that hold a key or record publication open at one link or two links under a fake
  clock and with real child processes, plus repeated multi-process store races.
- `goppi setup codex` installs on a default Ubuntu account, whose umask 002 leaves the repository
  and `.agents` directories group-writable. Group write is accepted only for the account's user
  private group as login.defs `USERGROUPS_ENAB` defines it: not root, UID equal to GID, a line for
  that GID in `/etc/group`, named after the account and with no other member. When that cannot be
  read or decided, and for other users' write, the refusal stays. POSIX ACL entries are not read:
  a named or inherited default ACL entry can still grant write that the mode does not show. A
  refusal now names the project-relative directory, its mode and the `chmod go-w` that fixes it,
  and a host authorization state refusal (`host_state_unsafe`) prints the `chmod go-w` for its
  directory on a line of its own; that store still accepts no group write. `goppi --help` names
  Node.js 24 or 26 instead of Node 24.
- A `pi_socket_v2` attempt's task result reads its candidate output as the receipt and the ledger
  vouch for it. The evidence read now hands the ledger citation check the receipt it judges by, so
  a completed attempt whose receipt vouches for `25-candidate-output.json` shows `recorded` or
  `withheld` again instead of `not_vouched`. Before the ledger exists the result answers as it did
  before the evidence read: a `25` that no receipt vouches for yet is `not_vouched`, and none kept
  is `not_available`, as while its owner runs. Where the result and the store's direct reader
  differ the result stays the stricter answer, since a `25` that fails verification reads `invalid`
  there; a vouched or rewritten `25` that no ledger cites stays `invalid`.
- A v1/v2 Docker create that the daemon may have accepted is no longer folded into an ordinary
  `unavailable` at the paired execution boundary, which a local Docker cycle's runner and verifier
  attempts pass through. When the runtime answers `DOCKER_UNAVAILABLE` with detail
  `DOCKER_CREATE_UNRESOLVED`, the boundary stops with `EXECUTION_RECOVERY_REQUIRED` instead of
  stopping the arm as partial and sealing the run incomplete. Its remediation says to keep the
  `.goppi` journal and the reserved Docker name, to rerun the same alias for a run that is not a
  final evaluation, and to inspect the reserved name by hand for a final evaluation, which never
  recovers an attempt; a new alias is not started either way.
- An attempt acceptance run keeps the start-record rule on the new attempt journal profile
  (`task_world_attempt_run_observation.v2`). As on profile v1, a generation whose durable start
  record (`22-run-observed.json`) says `started` or `unknown` is final whatever its receipt says,
  and only `closed_without_start` counts as never started. The reader had kept that rule for v1
  alone, so on the new profile a generation whose receipt named a start failure or a start-less
  timeout, with no input marker and no output, was run again although its record showed a start or
  left the start unresolved; it is now concluded and judged from its journal. An acceptance record
  written under the earlier reading for the new profile is refused after this change, as
  `evaluation_evidence_invalid`. Profile v2 is itself new in this section, introduced with the
  bound-v2 attempt profiles in the next entry.
- New daemon-bound v4 journals use sealed bound-v2 calibration and attempt profiles from their
  reservation. An owned container externally started before the mount check is ended and removed;
  the new profile records `outcome_unknown_after_start`, its observed start time, and unavailable
  output. Fully evidenced unstarted refusals remain `interrupted_before_start`. Historical
  reservations remain readable without rewriting. An unfinished historical journal whose
  pre-mount start is observed remains unsettled without a false terminal receipt. Predecessor
  binaries reject the new profiles at `00` and cannot recover them; deployment needs an owner
  decision about existing historical journals, predecessor access, and rollback.
- An isolated calibration that observes the nonretryable historical pre-mount refusal now stores a
  verified `repair_required` outcome in that pending control's immutable slot. Restarted reads and
  task views direct the operator to repair evidence without counting a control or verdict. A crash
  after Docker ends but before the slot is written can leave a temporary retry view until recovery
  re-evaluates the journal; predecessor access must still be quarantined.
- The `goppi task run` that loses the claim to another run, of the same grant or of another grant
  for the same policy, now answers as a run started then would be answered: `grant_already_claimed`
  with the grant consumed, or `grant_conflict` for another grant, and the task view's next step. It
  used to read the winner between its two host records, its project claim and its journal: it
  refused as `authorization_state_unknown` (`record_partial`, or `record_conflict` for another
  grant) with `inspect_host_state`, or as `grant_already_claimed` with the view's passing step
  (`resolve_unstarted_claim` or `preserve_evidence`), though nothing was wrong. A run whose own claim decision admitted the grant, and whose claim then finds the grant
  or the policy's attempt taken, now waits without printing, up to 15 seconds, for an attempt to show
  itself in a journal, stopping early on a signal. It then rereads the claim decision and this
  account's host records as a run started then would. The decision does not read the host records,
  so host records that a stopped acquisition left are answered the same way, after the whole wait. A
  refusal's `provider_contact` is that of the attempt it names, the winner's, so it reads `pending`
  while that attempt runs.
- Two `goppi task run` processes started together on one grant no longer refuse one of them as
  `pi_version_unavailable` with `fix_host_prerequisite`, a host fault that was never there. The Pi
  version check runs under a deterministic ID per policy, so the run that found the other's check in
  progress refused there; it now waits for that check, at most a fixed 150 seconds, reuses its
  record and meets the other run at the claim, where one of them is refused as
  `grant_already_claimed` (see the entry above). A signal during that wait stops the run as
  `interrupted` before any claim; a version refusal the check itself reached still takes precedence
  over a later signal. A check held by a dead run is still sealed
  without starting anything, and one held by another host or never settled within the bound is
  still `pi_version_unavailable`.
- A sealed patch whose `goppi task evaluate` the executor refused before any run now says why in
  the stored result. A refusal before the acceptance generation's journal concludes nothing,
  retryable or not, so no record followed: no Docker executable or a daemon that does not answer, no
  calibrated image or another image, an invalid source, a stop signal. `goppi task result` and MCP
  `goppi_get_task` showed `acceptance_run: not_run` with no reason, the same as an evaluation stopped
  after sealing, and only that call's own output named its `executor_code`. The refusal is now
  recorded beside the seal in `52-evaluation-not-run.json` (`goppi.task_world_evaluation_not_run.v1`,
  bound to the seal, the policy attempt, the acceptance candidate and the generation's exercise
  `acc-` attempt), which the next refused call replaces. While the first generation is not reserved,
  the result carries the refusal's lower-cased executor code as `reason_code` beside `not_run`,
  unless the test's profile is retired, which names itself; the next action stays
  `evaluate_attempt`, and a reserved generation's own record speaks after it.
  A failed write is returned as `evaluation_record_unavailable`; an unreadable or invalid record is
  `evaluation_evidence_invalid` with `preserve_evidence`.
- A live `goppi task run` whose agent ran out of a gateway budget is no longer evaluated as a
  finished attempt. The gateway refuses a request past the policy's request limit, over its byte
  limit or past the attempt's exchange budget without forwarding it (past the request limit it
  records `rejected_request_limit`), but the ledger reader read only forwarded requests: if Pi then
  exited 0, every forwarded turn had completed, so the patch was sealed and evaluated, and a reject
  read as an ordinary wrong answer; a non-zero exit read as any other Pi failure. The live ledger
  record is now `goppi.task_world_pi_live_gateway_ledger.v2`: once every forwarded turn completed,
  or before any was forwarded, a request the gateway refused for good ends the agent's session, so
  its model completion is `incomplete` with the refusal as its reason (`request_limit_reached`,
  `deadline`, or the reason of a refusal before forwarding; a refused concurrent request is
  transient and does not count). A v1 record an earlier build sealed is read as it was sealed. The
  patch is then not sealable, and an attempt that ran out of a budget names it whatever exit Pi
  took, as a timeout names `attempt_not_completed`: `request_limit_reached` past the request limit,
  `request_bytes_exceeded` for one request over the byte limit (as received or once normalized) and
  `exchange_budget_exceeded` past the fixed 524,288-byte exchange, which a response over it names
  too, so an attempt an earlier build recorded with one, read before as an incomplete provider turn,
  now names it as well. `task run` exits 3, and with `--human`, `task run`, `task recover` and
  `task result` add a `Budget:` line: the policy field a new task raises and its maximum, or that no
  field raises the exchange and the change is split into smaller tasks; every request and response
  still share that exchange. An agent result adds `create_new_task` after the view's own
  `inspect_attempt_result`, and the policy's `Limits:` line names the exchange budget. Additive
  contract change a strict consumer must accept: the three are new reason codes of
  `goppi.task_world_task_result.v1` (`attempt.reason_code`), of
  `goppi.task_world_attempt_evaluation_result.v1` and of the `goppi.agent_result.v1` verdict
  vocabulary, and `attempt.live.model_completion.reason` can name a gateway refusal
  (`request_limit_reached`, `deadline`, or a refusal before forwarding such as `request_bytes`). The
  human output now names an incomplete model turn's reason, as in
  `Model completion: incomplete(request_limit_reached).`
- The v2 live ledger now treats a truncated final line as unknown model completion when the preceding
  events otherwise look complete; historical v1 records keep their sealed reading. Policy JSON reports
  the fixed `exchange_budget_bytes` beside the matching human limit without adding it to the sealed
  policy. A live ledger `deadline` is explained separately from gateway request budgets through
  `workload_timeout_ms` and a `create_new_task` follow-up; an attempt outcome `timeout` alone does
  not identify an exhausted workload limit.
- A Docker run killed by the kernel's OOM killer is no longer recorded as `completed`. Docker
  reports an OOM kill only when it handles containerd's OOM event, apart from the exit and sometimes
  after it (Docker 24 and later then set `State.OOMKilled` and write an `oom` event; earlier
  versions write only the event for a kill handled after the exit), while Goppi took the first
  inspection after the exit and then removed the container, which discards a late report: CI run
  45161293865 (attempt 1, an AWS-hosted runner) recorded a real memory kill as `completed` with
  exit code 137 and `oom_killed: false`. Goppi now also subscribes to Docker's `oom` event and keeps
  a container that exited 137 without an OOM report and without its own kill for up to 2 s. Docker's
  `oom` event for the container ends the wait and is the report; without it (or without an event
  watcher, as in a task's Pi attempt) one more inspection takes `State.OOMKilled` of the same run.
  A kill still unexplained is recorded as the new terminal reason `killed_cause_unknown`, whose
  receipt keeps exit code 137 and the streams. Additive contract change a strict consumer must
  accept: `goppi.docker_process_receipt.v1`, `goppi.task_world_task_view.v1`'s `attempt_outcome`,
  `goppi.task_world_pi_attempt_result.v1`'s `outcome` and `goppi.task_world_attempt_acceptance.v1`'s
  `termination_reason` gain `killed_cause_unknown`, and `goppi.agent_result.v1` gains
  `attempt_outcome_killed_cause_unknown`. A receipt's `oom_killed` is true when Docker reported the
  kill either way. Stored receipts and their digests are unchanged and keep their reasons, so a
  stored `completed` receipt with exit code 137 and `oom_killed: false` may record such a kill.
  Paired cycles now count such an attempt as `infra` missing evidence and never as an agent's
  transport or answer failure; a Pi version probe that ends this way is inconclusive. A process
  that exits with another status is not waited for, so an OOM report after the first inspection
  still leaves it recorded by its own exit. Verified with scripted and fake Docker CLI tests (a late
  `oom` event, an event without `State.OOMKilled` as from Docker 23, no report, an ended watcher and
  second looks that fail or show another run); the real-daemon test requires `oom` exactly when
  Docker's log holds an `oom` event for the container and `killed_cause_unknown` otherwise.
- `goppi propose import` now names the spec fields behind a `SENSITIVE_CONTENT` refusal: up to
  eight `invalid_fields` paths, such as `prediction.regressions[0].risk`, in the JSON and human
  output, without their text. Its remediation states the rule (a proposal author neither sees nor
  mentions confirm or held-out cases, their solutions or evaluation-set paths, even to say they were
  not used) instead of generic artifact advice. The failure code, `COMMAND_FAILED`, exit 3 and the
  text that is refused are unchanged.
- The documentation no longer says that a derived paired plan needs a Pi 1.3 baseline or that new
  native Pi 1.3 reservations embed trajectory capture admission; both now name Pi 1.5.0. Pi 0.84.4
  and 1.3.0 records remain readable.
- Read real Pi 1.5.0 usage reports instead of ending the attempt as `infra`. Pi 1.5.0 adds
  `cost.totalFromProvider` to each usage report it prices (`false` for its catalog estimate, `true`
  for a provider-billed total). Goppi's strict Pi usage schema refused the key, so the first model
  response that reported usage aborted Pi, the attempt was recorded as `infra` without its usage,
  and the run stopped because that paid attempt's usage was unavailable. The Pi runner adapter,
  shared by the native and Docker backends, and the public `PiUsageSchema` and `adaptPiJson` now
  accept the key as an optional boolean; another value or an unknown cost key is still refused. The
  flag is not stored: `pi_reported_cost_usd` stays the Pi-reported total, and record schemas and
  digests are unchanged.
- Adopt a task attempt copy that another process published first instead of failing. When the
  copy's path is taken before its rename, or POSIX `rename(2)` refuses it with `EEXIST` or
  `ENOTEMPTY` because the other copy is already there, the losing copy now discards its staging
  copy. A calibration control or an attempt-acceptance copy then verifies the copy in place and
  adopts it when its files match; a copy with other content is still refused. So a
  `goppi task test calibrate` that loses this race to a concurrent one of the same test no longer
  stops with `calibration_preparation_incomplete`. A one-use Pi attempt never adopts a copy and ends
  as `attempt_conflict`, now also when the other copy appears just before its rename. A copy
  already in place is still rechecked without staging another, and an lstat failure other than
  absence now fails the publication instead of counting as a copy in place. Known limits: Node
  offers no no-replace rename, so an empty directory that a malicious concurrent process with the
  same user identity creates at the path between Goppi's check and its rename is replaced, as local
  integrity checks do not protect against such a process. Only macOS, whose `rename(2)` answers
  `ENOTEMPTY`, was measured; the `EEXIST` that Linux file systems such as XFS answer is covered by
  an injected error, not a Linux run.
- Run a native executable under the name it was requested by. The native executor runs a private
  copy of the executable (always on Linux, and on macOS unless it is a protected system command),
  and that copy was always named `executable`; a protected system command on macOS ran from its
  resolved path. Multi-call executables pick their function by the name they run under, so they
  failed or changed: on Ubuntu 26.04 `/bin/echo` exited 1 with `unknown program 'executable'`,
  because its Rust coreutils reads the kernel's `AT_EXECFN`; on Alpine BusyBox, which reads
  `argv[0]`, answered `applet not found` with exit 127 for `/bin/echo` and `/bin/sh`; and on macOS
  `/usr/bin/bzcmp` answered as the `bzdiff` it links to. The copy now keeps the last component of
  the requested path, so `/bin/echo` runs as `echo` although it links to `busybox`. The cache keeps
  one copy per content digest and name, alone in its own directory, so a name such as
  `manifest.json` cannot meet the cache's own files; a name that is not one POSIX filename (empty,
  `.`, `..`, containing `/` or NUL, or over 255 bytes) is refused as `INVALID_REQUEST` before
  anything is written. On macOS a protected system command now runs in place from its requested
  path, so `/usr/bin/bzcmp` answers as `bzcmp`, but only when `exec` resolves the path through no
  directory other than protected ones and their ancestors `/` and `/usr`, and every link it follows
  and the file it reaches sit in a protected directory: `/bin`, `/sbin`, `/usr/bin`, `/usr/sbin` or
  `/System`, without the mount points of the writable volumes under `/System/Volumes` and the trees
  that `/usr/share/firmlinks` joins from the writable Data volume, such as `/System/Library/Speech`.
  Directories are compared in their on-disk spelling, because APFS matches names case-insensitively
  (`/System/volumes` is `/System/Volumes`), and when the firmlinks file cannot be read or parsed, or
  writes a tree otherwise than its on-disk spelling, nothing runs in place. Everything else runs as
  the private copy, recorded as `private_content_snapshot`; before, only the resolved file was
  checked, so a link that its directory's owner can retarget, a path spelled through
  `/System/Volumes/Data` and a file in a firmlinked tree were recorded as
  `verified_host_system_path`. A file run in place is refused as `EXECUTABLE_IDENTITY_MISMATCH` when
  its reread just before the spawn would no longer run it in place. A requested path that `exec`
  cannot resolve to the file read, such as a file followed by `/`, `/.`, `/..` or a name, is refused
  as `EXECUTABLE_IDENTITY_MISMATCH` on both systems, and on macOS `/..` already was; before, macOS
  ran a path ending in `/` or `/.` as a copy and answered a retryable `STORAGE_FAILED` for a name,
  and Linux answered a retryable `STORAGE_FAILED` for all four. Request and receipt schemas and
  digests are unchanged; copies under `.goppi/native-runtime/executables/<digest>/executable` are no
  longer read and can be deleted.
  Measured in arm64 containers of `ubuntu:26.04`, `node:24.20.0-alpine` and
  `node:24.20.0-trixie-slim` and on macOS 26.6.2 with System Integrity Protection on, not on amd64.
  Known limits: macOS kills a copy of an Apple platform binary (copies of `/bin/echo` and
  `/bin/bash` exited 137), so such a binary reached through any other path now fails instead of
  running under its target's name; of the 92 links in `/bin`, `/sbin`, `/usr/bin` and `/usr/sbin`,
  80 run in place under their own names and `/usr/bin/safaridriver`, which reaches Safari's cryptex
  under `/System/Volumes/Preboot`, is the one that now fails this way. A copy whose path would pass
  `PATH_MAX` (1024 bytes on macOS), from a deep project root or a long name, is not published: the
  run answers `STORAGE_FAILED`, and when only the copy's own path is too long, later runs answer
  `EXECUTABLE_IDENTITY_MISMATCH` until `.goppi/native-runtime` is removed (measured on macOS only).

### Security

- Separate the acceptance verdict from the candidate's code (IV1). A task test is now two Node ESM
  scripts under the runtime profile `node_esm_isolated_judge.v1`: an exercise, which runs the
  candidate's code in a read-only, network-free container and prints what it observes, and a
  hidden judge, which runs afterwards in a separate container created once the exercise's is
  removed and reads only that observation (`/work/stdout`, `/work/stderr` and
  `/work/observation.json`, protocol `goppi.task_world_exercise_observation.v1`). The verdict is
  the judge's output, so candidate code can no longer forge the verdict line, patch the judge's
  `stdout` or `JSON.stringify`, read the hidden test, or find the hidden test's path, all of which
  the previous profile `node_esm_json_verdict.v1` allowed because its hidden test imported the
  candidate's code into its own process. A timeout, an OOM kill or an exercise whose start or end
  was not observed establishes no observation and so no verdict; an exercise that ended by itself
  or at its output limit is an observation the judge decides. Calibration adds three controls:
  the known-wrong files with the first file the known-wrong commit changed that the exercise
  imports as an ES module slowed by the test's whole timeout or made to exit 0 while it is
  imported, which must still be rejected, and a fixed forged observation holding an accept
  verdict line, which the judge must reject; a control's exercise that prints the verdict
  protocol's name fails calibration. The two known-wrong controls change only that one load, so
  a test that is gamed by a delay or an exit elsewhere passes them; the README lists those cases
  for the test review. The candidate's code still controls the observation: a candidate that
  knows the expected observation can print it, so an accept stays
  `observed_accept_local_unverified` and the public documents state this limit.
- Generate the split salt of a curated evaluation set instead of taking one from its spec. Exports
  publish a plain `split_policy_digest`, from which a salt a person chose can be guessed, revealing
  the split of any guessed case ID. `goppi evalset draft` now draws 32 bytes from a CSPRNG, discards
  a draw that would leave explore or confirm empty (up to 64 draws), and keeps the salt for its
  `evalset_id` in one private record under `.goppi/authoring/private/split-salts/`, which a later
  draft of that `evalset_id` reuses. A curated spec that writes `split_policy.salt`, even `""` or
  `null`, is refused as `SPLIT_SALT_SUPPLIED`; drafting an `evalset_id` whose draft exists but whose
  generated salt is not kept is refused as `SPLIT_SALT_RECORD_MISSING` rather than re-splitting its
  cases; a damaged record is `SPLIT_SALT_RECORD_INVALID`, and a split left empty, an exhausted draw
  included, is `PARTITION_INCOMPLETE`. These refusals come before drafting writes anything, with one
  exception: when another draft of the same `evalset_id` keeps its salt first and that salt leaves
  this case set's explore or confirm empty, or its record cannot be read, the refusal comes after
  any candidate-call commitment nonces were stored, and those stay unused. Synthetic fixtures keep
  their fixed, public salts. Evaluation sets drafted before this change keep their salts and are
  reported as `human_supplied` and guessable.
- Terminal closures now say that they are private material. They hold the split salt, both harness
  snapshots and the raw execution records, and hold no answer text. Canary tests cover every
  command that writes outside the project.
- Find a provider credential in a run's stored output in the forms it takes on the way there,
  before the first real provider call. The one leak scan (`src/security/credential-leak-scan.ts`),
  which keeps a v5 Pi candidate's output as digests only (`withheld`) and stops a live run with
  `CREDENTIAL_LEAK_DETECTED`, found a key only as written, as base64 starting where the key starts,
  or URL-encoded by `encodeURIComponent`. It now takes every credential of a run at once and reads
  each output in six views, each built by one pass over its bytes, so no view loses a character
  another keeps: as written; decoded, with two layers of JSON string escapes and percent-encoding
  undone, the second for a tool's escaped output inside Pi's JSON lines; decoded without line
  breaks; decoded without line breaks and terminal escape sequences; its letters and digits; and
  the data columns of hex and character dumps. Letters match in any case. It looks for the key and
  for each part of it between dots that is 16 characters or longer (an `id.secret` key's halves),
  each as written, as base64 from each of the three offsets in a 3-byte group (standard and
  URL-safe, without the characters the bytes around it also encode), as hex and as UTF-16 in
  either byte order, and for the key cut short by up to three characters at either end; the last
  two views get the letters and digits of those forms, so a key split by spaces, punctuation,
  zero-width or soft-hyphen characters, spaced hex, `xxd`, `hexdump -C` and `od -c` output are
  found. A key split where one output ends and the next begins, either way round, is found too;
  only neighbouring outputs are joined, so many outputs scan in linear time. A key cut shorter,
  split by other text or across more than two outputs, or encoded another way (base32,
  gzip, `\x` escapes, HTML entities, `hexdump`'s or `od -x`'s 16-bit words) or encrypted is still
  not found. The scan never throws, however long a run of escapes or an escape sequence is, and
  distinguishes an internal `scan_failed` from `credential_detected`; both withhold or stop the
  affected output without exposing the key or failure input. On the measuring host (Apple M5 Pro,
  load 7 to 8) 1
  MiB of Pi-shaped output scans in about 20 ms instead of 0.23 ms. A 46 MiB output, the largest
  a v5 record keeps, takes about 0.95 s and 93 MiB more resident memory when Pi-shaped, and at
  most 0.79 s and 72 MiB when made only of escapes (`%41` 0.35 s and 63 MiB, `\n` 0.79 s and 72
  MiB). A fresh process scanning two 64 MiB escape-only streams takes 0.90 s and adds 172 MiB RSS
  for `%41`, and 1.74 s and 172 MiB for `\n`. At their boundary the scanner joins the bounded ends
  of every transformed view and keeps a raw tail/head large enough for the 36-fold worst expansion
  of two JSON escape layers, rather than joining both full streams. A terminal sequence has no
  finite maximum length: if its introducer fell before that raw tail and it is still open at the
  boundary, the scan returns `scan_failed` instead of guessing clean. Detection keeps its meaning,
  while a scanner failure has its own fail-closed state.
- Derive the copy of that scan a gateway program will embed from the same owner rather than
  writing a second scanner. The scan core, `src/security/credential-leak-scan-core.ts`, imports
  nothing and needs no host global but `Buffer`; `pnpm run generate:leak-scan-source` transpiles
  it without type checking into one ES2022 script that binds `goppiScanForCredentialLeak`, kept
  with its sha256 in `src/security/credential-leak-scan-source.generated.ts`. The generator
  refuses a core that names any global outside ES2022 but `Buffer`, checked with only those
  declared. A test fails while that file differs from the generator's output; another runs the
  copy in a fresh `node:vm` context holding only `Buffer` and in a child `node -e` process, gets
  the TypeScript scan's result on a synthetic corpus of every form, view, boundary and failure
  case, and shows that removing a form, a view, the boundary handling or the fail-closed result
  changes a result. No gateway embeds the copy in this build.
- Scan everything a candidate controls that a live run stores with the same scan and the run's
  one resolved credential: the isolated JSON producer runs the candidate's code on the runner's
  answer, so its output text and the raw stdout a failed one keeps are now scanned before
  anything about them is recorded, and a hit stops the run with `CREDENTIAL_LEAK_DETECTED` as
  for the runner. On the task path, a patch seal and the acceptance test's output are stored
  without a scan, so an attempt whose profile's gateway held a provider credential never reaches
  them: `goppi task evaluate` refuses it (`provider_profile_not_enabled`) before it reads either;
  no profile in this build holds one. Scanning those two and a public reason for a hit
  (`credential_detected`) are left to TR-2.
- Refuse a provider key too short to scan for before any model is called, instead of leaving it
  out of the scan: a GLM key under 16 characters is `GLM_CREDENTIAL_TOO_SHORT` (task-world
  readiness `credential_invalid`), a Claude key `CLAUDE_CREDENTIAL_TOO_SHORT`
  (`BASELINE_DISCOVERY_CREDENTIAL_INVALID` in a baseline), each with the remediation to use the
  full key. The v5 pod refuses its own with a detail naming the cause:
  `GATEWAY_CREDENTIAL_TOO_SHORT`, or `GATEWAY_ENVIRONMENT_INVALID` for another name or a value no
  environment carries as given (a NUL, a line break or surrounding space).
- Scan a v5 Pi candidate's output for the credentials its gateway was actually given. The pod took
  the values to scan for as a separate `credentials` list, which nothing bound to what the gateway
  held, and decided whether a profile's gateway holds a key in two places, one of which passed a
  profile it did not describe. It now takes one `gatewayEnvironment` and keeps a frozen copy,
  creates the gateway with exactly it (each name in argv, each value in the Docker CLI's
  environment) and scans for its values; one descriptor (`taskWorldPiGatewayCredentialNames`) says
  which credentials a profile's gateway holds, and its names may not be ones the Docker CLI reads
  itself (`DOCKER_*`, `HOME`, `PATH`, `*_PROXY`, Go's `GO*` and `SSL_CERT_*` and the rest). The pod
  requires exactly those; the gateway check finds each held name with exactly the value the pod
  handed and no provider credential it does not hold, across every name a gateway can hold; and
  the pod, the gateway check and the evaluation all refuse a profile the descriptor does not
  describe. A withheld output is no longer returned to the pod's caller either. The fixture
  profile's gateway holds none, so nothing changes for this build's attempts.
- Generate the commitment nonce of each Docker isolated JSON candidate call in `goppi evalset draft`
  instead of reading it from the authoring spec. A person-written nonce, such as 64 zeros, let anyone
  holding the public evalset test guessed `module_path` and `export_name` pairs against a case's
  `candidate_call_digest` and so learn which code a held-out case calls. Each `cases[].candidate_call`
  now names only `schema`, `module_path`, `export_name` and empty `arguments`; draft refuses a
  `commitment_nonce` there, lists up to eight such calls in `invalid_fields` and writes nothing. A case
  with a call also needs a well-formed Unicode instruction. For every call, draft draws 256 bits from
  Node's CSPRNG, as it already did for the expected-value body, and keeps the draw once per case
  material (instruction, expected-value body and call) under
  `.goppi/authoring/private/candidate-call-commitments/`. While that record is kept, drafting the same
  material again reuses it, so a redraft keeps its digests and a renamed copy of held-out material
  keeps its exposure identity. Losing the record, or drafting again material whose nonce a person
  wrote, gives a new nonce, and the held-out exposure history no longer matches that material: keep
  the directory with `.goppi/local-integrity/`, and do not create, edit or copy its records from
  another project, since a record the same user put there is used as is. Two cases that call the same
  export with a different instruction or expected value get different nonces, so their public call
  digests do not show that they call the same code; cases whose material is all the same still share
  a call digest, and cases with the same expected-value body share a `verifier_digest`. The nonce
  stays out of the public evalset and the command output. Evalsets drafted with a person-written
  nonce stay readable and runnable, but Goppi claims no secrecy for that nonce; draft again without it
  and approve again to get the protection. Whoever can read `.goppi/authoring/private/` or the private
  case material can still read the nonce.
- Stop task workspace inspection from running a command named by the workspace's own Git metadata.
  Git treats a repository's config, hooks and attributes as places that name commands, and refuses
  them only for a repository another user owns; a task workspace belongs to the same user. So a
  process that could write its `.git` (an agent allowed only file writes, or a prompt steering one)
  could set `core.fsmonitor`, put a hook in `$GIT_DIR/hooks` or behind `core.hooksPath`, or name a
  clean filter in `$GIT_DIR/info/attributes`, and Goppi then ran that command with its own
  permissions, outside that agent's sandbox and before any approval, whenever it checked the
  workspace: the read-only MCP tool `goppi_get_task` with `check_workspace: true`, `goppi task
  check`, `files` and `review`, `goppi task resume` and a create retry, and the preparation of
  acceptance and calibration. A source repository's config could likewise turn on
  `log.showSignature` with its own `gpg.program`, which ran when `goppi task create`, a draft,
  calibration or `goppi evalset inventory` read a signed-looking fix commit. Every Git process Goppi
  starts now takes one environment whose `GIT_CONFIG_COUNT` pairs override the repository's config
  and anything it includes: `core.fsmonitor=false`, `core.hooksPath=/dev/null`, `diff.external=`,
  `log.showSignature=false`, `commit.gpgSign=false`, and `hook.<event>.enabled=false` for every hook
  event githooks(5) lists, aimed at configured hooks (`hook.<name>.command`, Git 2.54), which
  `core.hooksPath` does not cover; ubuntu-26.04 ships Git 2.56. On 2.56.1 a repository that also
  names a hook after its event narrows that switch to the named hook, but no Goppi read writes the
  index or a ref, so no read reaches a hook. The commit header reader also passes
  `--no-show-signature`. Workspace checks no longer run `git status`, which rehashes worktree files
  through whatever filter the attributes name; Goppi's own scan already compares those bytes, and
  recovery now compares HEAD with the index through `git diff-index --cached
  --ita-invisible-in-index`, so an intent-to-add entry cannot hide a change. Advice to set
  `core.fsmonitor` globally does not apply here, because Goppi reads no global Git config. The
  tested plants no longer run on macOS (Apple Git 2.50.1), Linux (Git 2.47) or a built Git 2.56.1;
  configured hooks were checked on 2.56.1 only, because older Git cannot arm them. Known limits: the
  overrides are a deny list of known execution keys and hook events, so a key or event a later Git
  adds needs its own entry, and filters stay safe only while no inspection asks Git to reread
  worktree content. An allow list, which would compare `.git`'s config, hooks and info files with
  digests recorded at creation and change the workspace receipt, is deferred until a candidate may
  access a task workspace natively. The agent host that runs Goppi is not protected by this change,
  and a same-user process that edits the workspace files is still only detected, not prevented.
- Stop a process that knows a task workspace's path from naming a command for Goppi to run while it
  creates that workspace. Goppi built the workspace's base-only history in the workspace's own
  `.git` (`git init`, `add`, `write-tree`, `commit`), so a same-user process that wrote that `.git`
  between the init and the commit could name a command those writes ran with Goppi's permissions:
  on Git 2.56.1 configured hooks named after their events (six ran in one creation), and on every
  Git a clean filter named in `$GIT_DIR/info/attributes`, which no environment setting turns off.
  Every creation path, `goppi world materialize`, `goppi world make-workspace` and `goppi task
  create`, now builds that history in an owner-only staging directory beside the workspace
  (`.<16 hex>.<pid>.<uuid>.git.tmp`, the hex from the SHA-256 of the workspace's name so that any
  name fits; on the same file system, named by no public path), checks its tree, remote,
  alternates, reference fix and unreachable objects there, and only then renames its `.git` into
  the workspace. A `.git` already in the workspace by then, of any kind, is left as it is, and
  creation fails as `materialization_failed`; a failed creation leaves the written files and no
  `.git`, which a retry or `goppi task resume` reports as `workspace_invalid` rather than a partial
  history, and a process that dies while building leaves its staging directory behind. The init
  names the object format, SHA-1 included, and `--ref-format=files`, and the commit passes
  `maintenance.auto=false`, so a Git whose defaults change (Git 3.0 makes them SHA-256 and reftable)
  builds the same workspace; none of them changes a byte the workspace receipt or its `.git` config
  records. The tested plants (configured hooks, a clean
  filter, `core.fsmonitor` directly or through `include.path`, a hooks-directory hook, commit
  signing) run nothing during creation on Apple Git 2.50.1 and a built Git 2.56.1, even without
  the read-only environment's execution overrides. A process that can write the workspace root
  could still find the staging directory while Goppi builds in it; there the read-only environment
  remains the second layer, which the named-hook and filter paths get past.
- Check a task workspace's Git only through a Git directory Goppi writes. Every check ran Git with
  the workspace's own `.git` as its Git directory, so it stayed safe only while the read-only
  environment named every execution key a Git release reads and no check reread worktree content:
  without those overrides, `core.fsmonitor`, directly or through `include.path` or `commondir`, ran
  on all four inspection entry points, and a promisor remote ran its transport when the check read
  HEAD's tree. Each check (`goppi_get_task` with `check_workspace: true`, `goppi task check`,
  `files`, `review` and `resume`, a create retry, acceptance and calibration preparation, and the
  check before `goppi task evaluate` seals an attempt, as before the application API prepares a
  policy or starts an attempt) now copies the workspace's HEAD, refs and index as bytes into a new
  owner-only bare Git directory beside the workspace (`.<16 hex>.<pid>.<uuid>.git-inspect.tmp`, as
  the creation staging is named), gives it Goppi's own config, borrows the workspace's objects
  read-only through one C-quoted `objects/info/alternates` line, runs the same reads there and
  removes it; a process that dies first leaves it behind. Git reads no config, hook or attribute
  the workspace wrote and has no work tree, so `git status` and `git diff HEAD` cannot run there;
  the tested plants run nothing on Apple Git 2.50.1 and a built Git 2.56.1 even without the
  overrides. A workspace whose object store lists alternates is refused before anything is copied.
  The workspace's config is read only as data (`git config --file <copy> --no-includes -z --list`,
  which runs nothing) and judged by Goppi, and creation judges its staging config the same way: a
  remote as `git remote` lists it, an include, a repository format version other than 0 or 1, or an
  `extensions.*` key other than the recorded object format and the files ref storage makes a
  workspace differ from its record. Goppi-made workspaces, receipts and task views keep their
  bytes. Stricter than before, for states Goppi never makes: an include without a remote, a linked
  worktree and alternates in the workspace's object store now read as changed; a symbolic-link or
  hard-linked HEAD, ref, index or config, a link or non-directory where `.git`, its `objects` or a
  directory under `refs` should be, a config that is not UTF-8 or over 1 MiB, another metadata file
  over 1 MiB, an index over 32 MiB, more than 4,096 entries under `refs`, a directory that changes
  while it is read, and a workspace root Goppi cannot write now read as unavailable; and a format
  Git refuses reads as changed rather than unavailable. A `branch.<name>.remote` that names a path
  is still not a remote, as before. Limits: Node offers no `openat`, so the copy resolves each path
  again; it checks every directory before and after it lists it and after each file it reads, but a
  same-user process that swaps one for a link and back between two checks can still make it copy
  bytes from outside the workspace into the inspection directory, which only a process that can
  read the workspace root can open; as before, a check observes one moment and a same-user writer
  can change the workspace before or after it. The evalset's source reads still use the source
  repository's `.git` under the overrides, and Git still parses the workspace's index, packs and
  commit-graph.


## [0.1.0-alpha.1] - OSS alpha

`0.1.0-alpha.1` was the version declared by the earlier Apache-2.0 OSS alpha source candidate.
This historical entry does not claim that a matching GitHub Release or npm package existed. For
unpublished candidates, retain the exact tarball described in
[the contribution guide](CONTRIBUTING.md) and record its source commit and SHA-256. The hash
identifies bytes; it is not publisher provenance.

### Added

- Native evaluation cycles by default, running baseline and candidate harnesses in supervised
  trusted local processes with an independent verifier and the existing measure, gate and report
  commands.
- Explicit optional Docker evaluation for isolation in separate unprivileged Linux containers.
- A CLI covering project init, doctor, config migration, safe Git inventory authoring,
  `cycle -> measure -> gate -> report`, stored-run lookup, and `goppi try` synthetic onboarding.
- A Pi `0.84.4` extension with evaluation, report, cancellation and stored-run commands.
- A local MCP server for protocol `2026-07-28`, with read-only tools by default and attached
  evaluation enabled only at startup.
- Durable execution-attempt records with content-addressed artifacts, HMAC-bound terminal results,
  tamper rejection, offline replay and interrupted-attempt recovery.
- Per-case Docker image mapping for isolated case execution, plus explicit limits explaining that
  image mapping is not a proof of model behavior or remote attestation.
- Synthetic measurement profiles, design diagnostics, local A/A execution and package first-run
  checks for the retained alpha surface.

### Supported Limits

- Node `24.x` is supported; repository verification pins Node `24.20.0` and pnpm `9.15.9`.
- macOS and Linux are supported. Native Windows is unsupported; use WSL2.
- Native execution does not contain hostile code. Optional Docker isolation requires a local
  Docker engine.
- Pi `0.84.4` is an installed dependency; native Pi execution needs no separate Pi installation.
  Docker Pi execution uses the pinned Pi container runtime.
- The `compare` user command is not wired in this alpha.
- No result authorizes merge, revert, publication or automatic adoption. Reported decisions retain
  `human_review: "required"` and `merge_authorized: false`.
- The evidence to date is synthetic conformance and local runtime verification. It is not an
  efficacy, cost-saving, customer-outcome or support-SLA claim.
- Local integrity checks prove content consistency only. They do not authenticate the producer, the
  approver or the execution environment.
