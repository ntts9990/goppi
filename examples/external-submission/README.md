# Submit answers from your Codex CLI or Claude Code CLI

These two examples run the cases of a sealed plan with a coding CLI on your computer. Each example
writes one [external submission](../../docs/EXTERNAL_SUBMISSION_FORMAT.md) for each run and gives it
to Goppi.

**These examples use your account.** Each run starts the real CLI and can use your money or your
quota. Goppi does not include a CLI and does not ask for a key. Only the example reads the key, and
only the CLI gets it.

**Do not use these results as evidence for hidden tests.** The CLI runs with your user account, on
the disk that also has the plan and the verifier. See [What the examples do not
prevent](#what-the-examples-do-not-prevent).

| File | Function |
| --- | --- |
| `codex.mjs` | Runs `codex exec`. |
| `claude-code.mjs` | Runs `claude -p`. |
| `paired-run.mjs` | Contains the part that both examples use. |
| `cli-process.mjs` | Makes the environment of the CLI, and ends its processes. |
| `isolated-git.mjs` | Writes the files of a commit, and makes a patch. |
| `run-ledger.mjs` | Counts the runs and the usage of a plan. |
| `support.mjs` | Contains small functions that the other files use. |
| `make-synthetic-project.mjs` | Makes a small trial plan and a harness repository with two commits. |
| `repo-head.submission.json` | Shows a synthetic `repo_head` submission. The [repository example](../external-repo-head/README.md) makes submissions of this kind. |

## Before you start

1. Use macOS or Linux.
2. Install Git, Node.js 24.x or 26.15.1 or later 26.x, `goppi`, and `eosa`. Put them on your PATH.
3. Install the CLI. The examples accept Codex CLI 0.179.0 or later, and Claude Code 2.1.354 or later.
   On Linux, Claude Code also needs bubblewrap: `sudo apt-get install -y bubblewrap`. The example sets
   `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`, and without bubblewrap Claude Code then does not start.
4. Get these files. Clone this repository, or copy this directory.
5. Use only a harness repository that you trust. The CLI starts in its files without a trust
   question, and project settings in those files can start programs.
6. For Codex, select the cases before you seal the plan. Do not use this example for a case that needs
   a program that [Codex cannot start here](#programs-that-codex-cannot-start). The two arms then work
   without that program, and the results are different from those of your usual agent.

## Give the key

The examples use an API key by default. `codex.mjs` reads `CODEX_API_KEY`, and `claude-code.mjs`
reads `ANTHROPIC_API_KEY`. To use a variable with another name, add `--credential-env <NAME>`. The CLI
always gets the key under the name that it knows.

Set the variable only for one terminal. This command does not show the key and does not put it in
the history of the shell:

```sh
read -rs EVAL_API_KEY && export EVAL_API_KEY
```

After the runs, use `unset EVAL_API_KEY`.

Do not set `ANTHROPIC_API_KEY` in a file that your shell reads at each start. Your usual Claude Code
sessions can then use the key in place of your subscription, and you pay the API price for them.

For Claude Code, use a key that belongs to one workspace. A key for the complete organization needs
the `anthropic-workspace-id` header in each request, and the example does not send this header. See
[API keys](https://platform.claude.com/docs/en/manage-claude/api-keys).

If the key is missing, or if its value has a space or a line end, the example starts nothing. It does
not change to the saved sign-in. If the API refuses the account in a run, the example starts no other
run.

### Use the saved sign-in

To use the sign-in that the CLI saved, add `--saved-sign-in`. The CLI then gets no API key.

The companies write this about the two methods (read on 2026-12-22):

- Anthropic, [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance): Developers
  of products or services should use API key authentication through Claude Console or a supported
  cloud provider. Anthropic does not permit third-party developers to offer Claude.ai login in their
  own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf
  of their users. This does not prevent an end user from signing in to the unmodified Claude Code
  binary with their own Claude subscription.
- OpenAI, [Authentication](https://learn.chatgpt.com/docs/auth): "Use API key authentication for
  programmatic Codex CLI workflows, such as CI/CD jobs."
- OpenAI, [Non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode): "`codex exec`
  reuses saved CLI authentication by default."

## Run the trial

Replace `<examples>` with the path of this directory.

1. Make the trial:

   ```sh
   node <examples>/make-synthetic-project.mjs trial
   cd trial/project
   ```

   The plan has two cases, two repeats, and two arms. Thus it needs eight runs. The candidate commit
   adds one rule about the last line of each answer. The verifier checks that line.

2. Start one run to check the key and the CLI. Make a new trial for the other example. For Codex,
   first [calculate `<tokens>`](#calculate-the-token-limit) from the amount of money that you permit.

   To select the model, add `--model <name>` to this first command. You cannot add or change it later.
   Codex does not report its model, so without `--model` the Codex submissions declare no model.

   ```sh
   node <examples>/codex.mjs --plan plan.json --repo ../harness --credential-env EVAL_API_KEY \
     --max-runs 8 --max-tokens <tokens> --runs-now 1
   ```

   ```sh
   node <examples>/claude-code.mjs --plan plan.json --repo ../harness --credential-env EVAL_API_KEY \
     --max-runs 8 --max-cost-usd 2 --runs-now 1
   ```

3. Start the same command without `--runs-now 1`. The example runs only the empty slots. Do this
   before you run `paired-grade`. After that, Goppi refuses new submissions, and the example starts
   no run. While a slot can still get a result, the line `Next:` of the example tells you to start it
   again, and which limits you must raise first.

   For Codex, the ledger now shows the usage of the earlier runs. You can [calculate the limit again
   from the ledger](#calculate-the-limit-again-from-the-ledger).

4. Grade the submissions:

   ```sh
   goppi assessment paired-grade --assessment external-example --json
   ```

5. Compare the pairs with eosa. Replace `<input>` with the `pair_binary_input_path` of the report:

   ```sh
   eosa pair-binary --input <input> --policy eosa-policy.json --json
   ```

[Assess external answers in pairs](../../docs/EXTERNAL_PAIRED_ASSESSMENT.md#compare-with-eosa)
describes the eosa inputs. Two cases are sufficient to test the flow. They are not sufficient to select a harness.

## Limits

The limits apply to a plan, not to one start of the example. The ledger
`submissions/<plan>/ledger.json` has each run. The example writes a run and its largest usage in the
ledger before it starts the run.

| Option | Function |
| --- | --- |
| `--max-runs` | The largest number of runs. It is necessary. If the plan needs more runs, the example starts nothing. |
| `--max-cost-usd` | The largest cost with Claude Code. It is necessary. Each run gets an equal part of it as `--max-budget-usd`. |
| `--max-tokens` | The largest number of input and output tokens with Codex. It is necessary. Each run gets an equal part of it as its budget. |
| `--runs-now` | The largest number of runs in this start. A later start continues. |
| `--raise-limits` | Permits a limit that is higher than the limit in the ledger. The part of each later run changes too. |
| `--timeout-minutes` | The time for one run. The default is 30 minutes. |
| `--model` | The model for the two arms. See [The model](#the-model). |
| `--artifact` | `final_answer` or `patch`. The default is `final_answer`. |

- A run with unknown usage counts as its largest usage. This includes a run that failed or that you
  stopped, if the CLI did not report its usage.
- A run can use more than its part. The example then starts fewer runs.
- Claude Code reports an estimate of the cost.
- `codex exec` reports tokens and no cost. The ledger has the tokens of each run. The example counts
  cached input tokens too.
- The budget of a Codex run is the setting `features.rollout_budget`. Codex tells the budget to the
  model. The [documentation](https://learn.chatgpt.com/docs/config-file/config-reference) says that
  this function is under development. It does not count cached input tokens, and the last request can
  go above the budget. Thus, if the usage of a Codex run is unknown, all tokens that remained count as
  used, and no other run starts.
- These limits are in the CLI and in the example. Also set a limit at the provider: a prepaid balance
  without automatic recharge, or a project budget that stops the requests.
- If the ledger is missing or damaged after the first start, the example starts nothing. Let the
  example seal the plan, because a seal without a ledger also has this effect.
- Only one example can use a plan at a time.

### Calculate the token limit

`--max-tokens` is not a limit in money, because the example does not know the price of the model.
Calculate it from the amount that you permit:

```text
tokens = amount / price of one output token - tokens that the last run can use above its budget
```

- The formula uses the price of an output token for all tokens, because that price is usually the
  highest. If another price of the model is higher, use that price. Some models have higher prices
  for long requests. If a request can be that long, use those prices.
- The last run can go above its budget by one request. Add the largest output of the model and the
  input of one request.
- The budget of Codex does not count cached input tokens. If their price is important, also add the
  cached input tokens of one run × the price of cached input / the price of an output token.
- For example, you permit 2 USD, and one million output tokens cost 5 USD. The largest output is
  128,000 tokens, and the input of one request is 15,000 tokens. The limit is then
  400,000 - 143,000 = 257,000 tokens.
- If the result is zero or less, the amount is too small for this model. Do not start a run.

#### Calculate the limit again from the ledger

A run starts only if the tokens that remain are not less than `--max-tokens` divided by `--max-runs`.
The first formula uses the highest price for all tokens. Thus the plan can stop when you used only a
small part of the amount. After the first run, and each time that the plan stops at this limit, you
can calculate a new limit from the ledger:

```text
new limit = used tokens + (amount - cost of the earlier runs) / price of one output token
            - tokens that the last run can use above its budget
```

- The amount is for all runs of the plan, not only for the later runs.
- The used tokens are the `Counted usage` that the example shows. The earlier runs are all runs in the
  ledger, also the runs that failed or that you stopped.
- In the ledger, `tokens` has the numbers of one run. `input_tokens` includes `cached_input_tokens`
  and `cache_write_input_tokens`, and these two do not overlap. `output_tokens` includes
  `reasoning_output_tokens`. The [cost](https://developers.openai.com/api/docs/guides/prompt-caching)
  of the run is the sum of:
  - (`input_tokens` - `cached_input_tokens` - `cache_write_input_tokens`) × the price of input.
  - `cache_write_input_tokens` × the price of cache writes. If the model has more than one such
    price and you do not know which one applied, use the highest one. If it has none, use the price of input.
  - `cached_input_tokens` × the price of cached input.
  - `output_tokens` × the price of output.
- If a run has no `cache_write_input_tokens`, its cache writes are unknown. Then use the price of
  cache writes for all of `input_tokens` - `cached_input_tokens`. Do the same if the number is 0 in
  all runs and the model has a price for cache writes, because Codex also writes 0 if the API does not
  report this number.
- The tokens that a run can use above its budget are the same as in the first formula. The ledger now
  shows the cached input of the earlier runs. Thus also add the largest `cached_input_tokens` of a
  run × the price of cached input / the price of an output token. If a later case is larger, use a
  larger number.
- If `used` of a run is `null`, its usage is unknown. Add the tokens that a run can use above its
  budget to its `reserved` tokens, and use the price of an output token for all of them.
- Do not subtract the cached input tokens from the used tokens. They also cost money.

Then start the same command with the new `--max-tokens` and `--raise-limits`. If no run starts
because the plan is at its usage limit again, the amount is too small to continue. Do not use a limit
that is higher than the result, also if the line `Next:` asks for one, unless you permit a larger
amount.

For example, eight runs of the trial with `gpt-6.1-terra` on 2026-12-22 used 165,841 tokens: 66,760
input tokens that were not cached, 98,161 cached input tokens, and 920 output tokens. One run used
16,408 to 33,467 tokens. With the prices of that day for one million tokens (1.25 USD for cache
writes, 0.05 USD for cached input, and 5 USD for output), the cost was not more than 0.093 USD. That
ledger did not have the cache writes, so this uses the price of a cache write that stays for 30
minutes for all input that was not cached.

For an amount of 2 USD, the money that remains is the price of 381,400 output tokens. The last run
can use 143,000 tokens above its budget, as in the first example. For cached input, add 335 tokens:
33,467 × 0.05 / 5. No run had more cached input than the 33,467 tokens of the largest run. The new
limit is then 165,841 + 381,400 - 143,335 = 403,906 tokens.

If each run used 33,467 tokens, run 8 would not start with the limit of 257,000 tokens. Other models
and other cases use different quantities.

## The model

All runs of a plan must have the same `--model` and the same `--artifact`. The ledger records the two
values before the first run. If you change, add, or remove one of them after the first run, the
example starts nothing and shows the earlier values and the new values. Use the earlier values, or
make a plan with a new `id`. If an older version of the example made the ledger, the values are
missing, and the example also starts nothing.

Each submission declares the model in `tool.model`. The ledger keeps the same name for each finished
run:

- Claude Code reports the models that it used in `modelUsage`. The example declares that name. It is
  a full name, also if `--model` is an alias. It is the model that Claude Code requested. If the API
  answers with another name, this output does not show it.
- If Claude Code reports more than one model, for example because a subagent used another one, the
  example declares the main model. A `Stop` hook of the example records that name.
- `codex exec --json` usually does not report a model. The example declares the name of `--model`.
  Without `--model`, the submission declares no model.
- If Claude Code reports no model, the example also declares the name of `--model`.

An alias or a default can select a new model between two runs. The example does not stop then. The
report of Goppi shows the models as mixed or different.

In these conditions, the example files the result without a model and tells you the cause:

- Claude Code reports more than one model, and the `Stop` hook does not show one of them as the main
  model.
- Codex reports that the API answered with another model (`model rerouted`). Its output does not show
  which requests that model got.
- The name is not printable ASCII text of 1 to 128 characters. Goppi would refuse the file and close
  the slot.
- The name contains the API key.

In the first two conditions, the message also has the names that the CLI reported. It does not show a
name that contains the API key or that Goppi does not accept.

Goppi shows a model that is not declared as unknown. To know the model of Codex runs, use `--model`.

## What each run does

1. The example calls `goppi assessment paired-seal`. Goppi refuses a plan that changed after its seal.
2. It writes the files of the baseline or candidate commit to a new temporary directory. The directory
   has no Git history. The files have the bytes of the commit, so Git LFS files and filters have no
   effect.
3. It starts the CLI in that directory. The prompt is the `instruction` of the case and nothing else.
4. It ends all processes of the CLI. If they ignore the request to stop for five seconds, it forces
   the end. The same occurs at the time limit and when you press Ctrl+C.
5. It writes the submission to `submissions/<plan>/` and calls `goppi assessment paired-submit`.
6. It deletes the temporary directory.

By default, the CLI can only read files, and the artifact is the final answer. With
`--artifact patch`, the CLI can change files in the temporary directory. The artifact is then a patch
of these changes. After the CLI ends, the example makes a new Git repository from the commit to
calculate the patch. It uses no Git settings, hooks, or filters of the CLI, of the harness, or of you.

If a run fails, its slot stays empty, and a later start can run it again. The failed run counts. Thus,
if `--max-runs` is equal to the number of slots, a later start starts nothing. To permit one more run,
use a higher `--max-runs` with `--raise-limits`. For Codex, a run with unknown usage used all tokens.
Then also use a higher `--max-tokens`. If a run gives a result that cannot be filed, only that slot
stays empty, and no later start runs it again:

| Code | Cause |
| --- | --- |
| `ARTIFACT_TOO_LARGE`, `EXTERNAL_PAIRED_CAPTURE_TOO_LARGE` | The result is too large for Goppi. |
| `EXTERNAL_PAIRED_SUBMISSION_FORMAT_INVALID` | The text is not well-formed Unicode. Goppi counts a format error. |
| `IMMUTABLE_CONFLICT` | Goppi already has a different result for the slot. |
| `API_KEY_IN_RESULT` | The answer or the patch contains the API key. The example does not save it. |
| `PATCH_NOT_POSSIBLE` | The changes are not UTF-8 text, or they contain another Git repository. |

The example keeps a file that Goppi refused as `<slot>.refused.json`. Goppi counts an empty slot as
missing. Do not delete a submission because you do not like the answer. That selection makes the
comparison incorrect.

## What the CLI gets

The example makes a new environment for the CLI. No other variable goes to the CLI:

| Variable | Value |
| --- | --- |
| `PATH` | Your value, without the directories in the project and in the harness repository |
| `PWD`, `TMPDIR` | New temporary directories |
| `LANG`, `LC_ALL`, `LC_CTYPE` | Your values |
| `HOME`, and `CODEX_HOME` or `CLAUDE_CONFIG_DIR` | New empty directories. With `--saved-sign-in`, your values |
| `USER`, `LOGNAME` | Your values, only with `--saved-sign-in` |
| `CODEX_API_KEY` or `ANTHROPIC_API_KEY` | The key. With `--saved-sign-in`, it is absent |
| `DISABLE_AUTOUPDATER`, `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` | `1`, only for Claude Code. On Linux, the second variable needs bubblewrap |

Thus variables such as `OLDPWD`, `GITHUB_TOKEN`, and proxy settings do not go to the CLI. `git` and
`goppi` get no key. If a value or an argument contains the path of the project or of the harness
repository, the example starts nothing.

Some variables select another account, provider, or server. If one of these is set, the example starts
nothing and gives its name:

- Codex: `CODEX_ACCESS_TOKEN`, `OPENAI_FEDERATION_RULE_ID`.
- Claude Code: `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`,
  `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`, `CLAUDE_CODE_USE_MANTLE`,
  `CLAUDE_CODE_USE_ANTHROPIC_AWS`, `CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD`.
- Claude Code with `--saved-sign-in`: also `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_PROFILE`,
  `ANTHROPIC_FEDERATION_RULE_ID`.

The options of the CLI also decrease its access:

- Codex: A permission profile gives commands access to the temporary workspace and to the system
  files that programs need. Commands cannot read the other files in `/tmp` or in `TMPDIR`. On macOS,
  commands can read and change files in `/var/tmp`. Do not set `TMPDIR` to a directory in it. On Linux,
  the example first runs commands with `codex sandbox` and the same permissions. This uses no model and
  no key. The commands must be able to read a file in the workspace, and must not be able to read a
  file next to it. If not, nothing starts. So `TMPDIR` cannot be in a system directory such as `/usr`.
  The rules that an administrator set for Codex on the computer also apply to this check. With
  `--saved-sign-in`, a company account can also get rules from the cloud, and the check cannot see them.
  These rules can replace the permissions, so ask your administrator before you start. If the sandbox
  does not find the program of Codex, the commands can also read that one file. The example first makes
  sure that the file is the program that your `codex` command starts, and that it is not in the project
  or in the harness repository. If the sandbox has no `/proc`, for example in some containers, the example cannot do this. Then install Codex
  in a system directory such as `/usr/local/bin`. A link to a file in your home directory is not
  sufficient. If the sandbox does not operate, or if it does not answer in 60 seconds, nothing starts.
  Commands have no network and do not get the key. Your configuration and your rules files, web search,
  and subagents are off. See [Programs that Codex cannot start](#programs-that-codex-cannot-start).
  If Codex reports that all commands of a run failed, the example shows a warning and submits the
  result. A search that found nothing also counts as failed. To look for the cause before the next runs
  cost money, use `--runs-now 1` for the first run.
- Claude Code: The CLI has only the tools to read and find files, and to change files for a patch. Its
  settings block reads and writes outside the workspace. Your settings and your MCP servers are off.
  Hooks do not get the key.

Claude Code has a [bare mode](https://code.claude.com/docs/en/headless#start-faster-with-bare-mode)
that does not read `CLAUDE.md`. Its documentation says that this mode will become the default for
`claude -p`. The two arms would then have the same conditions. The example records what Claude Code
loads. If `CLAUDE.md` of the commit was not loaded, the example starts no other run.

### Programs that Codex cannot start

The commands of Codex can start the programs in system directories and in the temporary workspace.
They cannot start a program in your home directory, for example Node.js that you installed there. On
macOS, some programs in `/usr/bin` also do not start:

- The developer tools, for example `git`, `python3`, `pip3`, `make`, `cc`, `clang`, and `swift`. These
  files start other programs, for example in `/Library/Developer/CommandLineTools`, and the commands
  cannot read that directory.
- `perl`, `shasum`, and `osascript`.

Do not use this example for a case that needs one of these programs. See step 6 of [Before you
start](#before-you-start).

## What the examples do not prevent

- The CLI runs with your user account. The CLI, or a program that the harness starts, can look at the
  disk and at the list of processes outside these limits. It could find the plan, the verifier, or an
  earlier answer. Thus the report always has `grader_isolation: "prompt_only"` and needs human review.
- The example searches the result for the exact text of the key. It does not find a key that the agent
  changed, for example with Base64.
- A process can leave the process group of the CLI. The example looks for such processes each second.
  It can miss a process that disconnects before the first look.
- If you press `Ctrl+\`, or if the system stops the example with SIGKILL, the CLI continues, can cost
  money, and has no time limit. The lock file `submissions/<plan>/ledger.lock` then stays. End the CLI
  yourself before you delete the lock file. If you pause the example with Ctrl+Z, the CLI also
  continues, and the time limit applies only after you continue the example. Use Ctrl+C to stop.
- The tool name, version, model, time, and cost are `operator_declared_unverified`. The example declares one
  agent for each run.
- The examples ignore your personal configuration. The result can differ from your usual sessions.
- The automatic tests use fake CLIs. The real CLIs also completed the trial: eight runs, the grading,
  and the comparison with eosa.
  - On 2026-12-22, on macOS (arm64) with an API key: Codex CLI 0.179.0 with `gpt-6.1-terra`, and Claude
    Code 2.1.354 with `claude-sonnet-5-6`.
  - On Linux, the same two versions with a local server in place of the API, also without `TMPDIR`.
- These were not tested with a real account: Linux, `--artifact patch`, `--saved-sign-in`, and other
  models. A Codex CLI in a system directory such as `/usr` was not tested on Linux.
