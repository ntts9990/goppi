# Tasks for the pilot of the A/A rate study

Status: draft. The pilot has not run. No model has answered these tasks for the study.

The [A/A rate study](../aa-rate/README.md) needs tasks that an agent sometimes passes and sometimes
fails. The pilot runs each of the 40 tasks 10 times and keeps 12 tasks. It takes tasks with 3 to 7
passes first, and tasks with 2 or 8 passes only when there are fewer than 12 of them. Section 5 of
the [pre-registration](../aa-rate/PREREGISTRATION.md) has the full rule. This folder holds the
tasks, their answers and the grading rule. It holds no runner, and its commands call no model.

| Path | Content |
| --- | --- |
| `tasks.json` | 40 tasks in `tasks`, five more tasks in `spare`, and the source files with digests. |
| `grade.mjs` | The grading rule. |
| `answers.mjs` | The calculation of the answer of each question. |
| `build.mjs` | The command that builds `tasks.json` from the source files. |
| `THIRD_PARTY_NOTICES.md` | The licenses of the sources, and what we changed. |

## Tasks

| Family | Tasks | Question | Answer |
| --- | ---: | --- | --- |
| `tracking` | 8 | Which object does a person have after three or five swaps? | Option letter |
| `ordering` | 6 | Which thing has a given place, when four or six facts set the order? | Option letter |
| `counting` | 6 | How many things does a list name? | Number |
| `navigate` | 5 | Do the steps end at the starting point? | `yes` or `no` |
| `truth-chain` | 5 | Does the last of five persons tell the truth? | `yes` or `no` |
| `sorting` | 5 | What is the alphabetical order of 12 to 19 words? | Words with commas |
| `multiplication` | 5 | What is the product of two numbers with three digits? | Number |

An `instruction` is the text of the source without a change, and a last line that asks for the
answer form, for example "Reply with the number only." The name of a task ends with the index of the
question in its source file, from 0. So `navigate-82` is always the same question.

## Sources

| Source | Revision | License | Families |
| --- | --- | --- | --- |
| [BIG-Bench Hard](https://github.com/suzgunmirac/BIG-Bench-Hard) | `9ee07bd481feebf959a6b59d61ea57bdcf30964d` | MIT | All except `multiplication` |
| [BIG-bench](https://github.com/google/BIG-bench) | `092b196c1f8f14a54bbc62f24759d43bde46dd3b` | Apache-2.0 | `multiplication` |

The questions of BIG-Bench Hard have one short answer, and a calculation can check it. Models often
fail them when they give the answer at once, as in this study. The arithmetic questions of this
source are too difficult for the study: six models had 4 % to 13 % right answers. So the products
come from BIG-bench.

```sh
node experiments/aa-rate-tasks/build.mjs --check
```

This command downloads the nine source files and checks the SHA-256 of each file. Then it calculates
the answers of all 3,000 questions in these files and compares them with the labels of the sources.
No label is wrong. Without `--check`, the command writes `tasks.json`. With `--from <directory>`, it
reads the files from a directory. The exit code is 1 when the data is different, and 2 when the
command cannot read a file.

## How the tasks were chosen

The best task for the study has a pass rate near 50 %. We cannot call the model before the pilot, so
the choice uses published outputs of other models.
[To CoT or not to CoT?](https://arxiv.org/abs/2409.12183) published the direct answers of 14 models
to the questions of BIG-Bench Hard. We graded these outputs again with a strict rule. Then we
compared the six strongest models: Qwen2 72B, Llama 3.1 70B, GPT-4o, Claude 3.5 Sonnet, Gemini 1.5
Pro and Gemini 1.5 Flash.

- 28 of the 30 chosen questions with published results had right answers from a third to two thirds
  of these models. Two harder questions had fewer right answers.
- We left out kinds of questions that give the same result almost always. For example, a person in a
  `tracking` question can have their first object again at the end. The six models had 0 % to 4 %
  right answers there. With another object at the end, they had 45 % to 61 %.
- The letters, the numbers, and `yes` and `no` are mixed in each family. So a model that prefers one
  answer does not pass or fail a whole family.
- No product has a digit two times, and no list has a word two times.
- We read each chosen question. The questions hold no personal data and nothing offensive.

## Expected difficulty

These values are expectations and not measurements. The pilot gives the pass rates.

`difficulty` compares the tasks of this set with each other. It comes from the published results,
and from the number of swaps, words or partial products. If the model is as good as the six models,
we expect about 6 passes of 10 for an `easier` task, 5 for a `middle` task and 4 for a `harder` task.

| Family | Easier, middle, harder | Published right answers | Why a model is not sure |
| --- | --- | ---: | --- |
| `tracking` | 3, 3, 2 | 55 % | The answer needs one or two steps back through the swaps. |
| `ordering` | 2, 2, 2 | 49 % | The answer needs all four or six facts together. |
| `counting` | 2, 2, 2 | 39 % | The answer is the sum of 8 to 10 numbers and is from 12 to 18. |
| `navigate` | 2, 1, 2 | 46 % | The models say `no` too often. Three of the five answers are `yes`. |
| `truth-chain` | 1, 2, 2 | 45 % | Each "lies" in the chain changes the answer. |
| `sorting` | 1, 2, 2 | no data | One word in a wrong place is a fail. |
| `multiplication` | 1, 2, 2 | no data | The answer has six digits, and each digit must be right. |

The published outputs for `sorting` stop before the end of a long list, so we did not use them.
For `multiplication`, a [study of small models](https://arxiv.org/abs/2610.38634) gives a value to
compare with: a model with 2 billion parameters had 26.5 % right products of this size.

Three things can move the pass rates away from the middle.

- A model can be sure of a wrong answer. Then the task has 0 passes, and not 5.
- The expectations are for a sampling with `temperature` 1, `top_p` 1 and no presence penalty. A
  lower `top_p` removes the less probable answers, so a pass rate moves to 0 or 10 of 10.
- The questions are public since 2022, so a model can know them from its training. This changes the
  pass rate. It does not make an A/A comparison wrong, because the two arms are the same.

## Grading rule

`grade(output, expected)` is true when the output is the expected answer and nothing else.

| Output | Expected | Result |
| --- | --- | --- |
| `**(C)**.` | `C` | Pass. Bold marks, a final period, and parentheses around a letter are a form. |
| `Yes` | `yes` | Pass. Upper and lower case are the same. |
| `apple,pear` | `apple, pear` | Pass. The white space next to a comma is a form. |
| `(C) Ulysses` | `C` | Fail. The instruction asks for the letter only. |
| `C, because Bob has it.` | `C` | Fail. The output holds an explanation. |
| `A or C` | `C` | Fail. The output holds two answers. |
| `104,257` | `104257` | Fail. The instruction forbids the comma. |

The function uses no name from outside its body, so its source text can go into the verifier script:

```js
const verifier = [
  grade,
  'const request = JSON.parse(require("node:fs").readFileSync(0, "utf8"))',
  "const value = grade(request.task.assistant_output, request.material.verifierBody)",
  // The script then writes the verifier response with `value`.
].join("\n")
```

## Spare tasks

A case set of goppi has two parts, `explore` and `confirm`, and each part needs a case. A spare task
is for `confirm`, and the pilot does not measure it. goppi puts the cases into the parts at random
for each new `evalset_id`. So use one spare task and a small `confirm_fraction`, and try more than one
`evalset_id`. With `confirm_fraction` 0.005, about one ID in 45 has the 40 tasks in `explore` and
the spare task in `confirm`. With all five spare tasks in `confirm`, it is about one in 79 billion,
and with the best fraction for five tasks, about 0.11, it is still only one in 6.5 million.

The [runner of the study](../aa-campaign-runner/README.md) needs no spare task. It puts an unused
task of its own into `confirm`, and it looks for a split that fits before the first session.
