# Assess four synthetic repositories

This example makes a trial for `repo_head` cases: a private Goppi project with a plan, and four small
repositories with a bundle file and a submission file for each. No coding tool runs. The example
shows the commands that you use for your own repositories.

Goppi builds each submitted repository in a Docker container and runs it there.
[Assess a repository head](../../docs/EXTERNAL_PAIRED_ASSESSMENT.md#assess-a-repository-head)
describes the plan, the limits, and the report.

The automatic tests seal this plan and submit the four repositories. A test with a real Docker
daemon grades them. That test runs only when a person starts the Docker tests.

## Before you start

1. Install Git 2.45 or later, Node.js 24 or 26, Docker, and `goppi`. Put them on your PATH. Start
   Docker.
2. Pull an image that has Node.js at `/usr/local/bin/node` and a shell at `/bin/sh`. Then get the
   repository digest of the image:

   ```sh
   docker pull node:26-slim
   docker image inspect --format '{{index .RepoDigests 0}}' node:26-slim
   ```

   The second command prints a reference in the form `node@sha256:<64 hexadecimal characters>`.
3. Get this directory. Clone this repository, or copy the directory.

## Run the trial

1. Make the trial. Replace `<examples>` with the path of this directory. Replace `<image>` with the
   reference from the step before:

   ```sh
   node <examples>/make-synthetic-project.mjs trial --image <image>
   cd trial/project
   ```

   The plan has two cases, two repeats, and two arms. For each case, the baseline repository has an
   incorrect calculation and the candidate repository has the correct one. The example makes
   submissions for the first repeat only. Thus four of the eight slots stay empty.

2. Seal the plan:

   ```sh
   goppi assessment paired-seal --spec plan.json --human
   ```

3. Submit the four repositories. The example prints these commands:

   ```sh
   goppi assessment paired-submit --assessment repo-head-example --case sum --arm baseline --repeat 0 --input sum-baseline-0.json --bundle sum-baseline-0.bundle --human
   goppi assessment paired-submit --assessment repo-head-example --case sum --arm candidate --repeat 0 --input sum-candidate-0.json --bundle sum-candidate-0.bundle --human
   goppi assessment paired-submit --assessment repo-head-example --case product --arm baseline --repeat 0 --input product-baseline-0.json --bundle product-baseline-0.bundle --human
   goppi assessment paired-submit --assessment repo-head-example --case product --arm candidate --repeat 0 --input product-candidate-0.json --bundle product-candidate-0.bundle --human
   ```

   Goppi reads each bundle. It runs nothing from a repository in this step.

4. Grade the submissions:

   ```sh
   goppi assessment paired-grade --assessment repo-head-example --human
   ```

   For each submission, Goppi builds the control of the case, then the submission. The result
   shows four observed slots and four missing slots. Each repository row has
   `Row isolation: unreadable`.

5. Read the verdicts in the JSON report:

   ```sh
   goppi assessment paired-show --assessment repo-head-example --json
   ```

   The rows of the candidate have `"value": 1`. The rows of the baseline have `"value": 0`.

## What the files show

- `plan.json` has schema `goppi.external_paired_plan.v2`. Each case has `"grader": "repo_head"`, an
  image, two exercises, a verifier, and a control submission.
- An exercise starts `./out/answer` with a stdin. The build script of a repository must make that
  program.
- The verifier is trusted code on your computer. It gets one observation of the two exercises and
  compares the output with `private_material`. A submitted program cannot read the verifier or
  `private_material`.
- Each `<slot>.json` file is a submission in the
  [v2 format](../../docs/EXTERNAL_SUBMISSION_FORMAT.md#repo_head). Each `<slot>.bundle` file is the
  result of `git bundle create <file> HEAD`, with mode 0600.

## What the result does not show

- No tool made these repositories. The trial shows the flow, not the quality of a harness.
- The report has `grader_isolation: "prompt_only"` for the assessment and needs human review. Goppi
  cannot see what a tool could read before you submitted its repository.
- Two cases are sufficient to try the flow. They are not sufficient to select a harness.
