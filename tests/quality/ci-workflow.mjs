import assert from "node:assert/strict"

/** The text of each CI workflow job, by job ID. */
export function workflowJobs(workflow) {
  const jobs = workflow.slice(workflow.search(/^jobs:$/m)).split(/^(?= {2}[\w-]+:$)/m)
  return new Map(jobs.slice(1).map((job) => [/^ {2}([\w-]+):/.exec(job)[1], job]))
}

/**
 * Each `key: value` entry of a block-style workflow, with a quoted key or value unquoted. A value
 * that continues on more deeply indented lines, a `|` or `>` block scalar or a folded plain
 * scalar, includes those lines.
 */
export function workflowEntries(workflow) {
  const lines = workflow.split("\n")
  const entries = []
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(\s*(?:-\s+)?)(["']?)([\w-]+)\2\s*:(?:\s+(.*))?$/.exec(lines[index])
    if (!match || lines[index].trimStart().startsWith("#")) continue
    const column = match[1].length
    const value = [match[4] ?? ""]
    if (value[0] !== "")
      while (
        index + 1 < lines.length &&
        (lines[index + 1].trim() === "" || lines[index + 1].search(/\S/) > column)
      )
        value.push(lines[++index])
    entries.push({
      key: match[3],
      value: value
        .map((line) => line.trim())
        .filter((line) => line !== "" && !/^[|>][+-]?\d?[+-]?$/.test(line))
        .join("\n")
        .replace(/^(["'])([\s\S]*)\1$/, "$2"),
    })
  }
  return entries
}

/**
 * Fails when a job or step could leave a run green without its check. The workflows use plain
 * commands under the runner's default `bash -e` shell, so the rules forbid whole constructs
 * instead of recognizing each way to misuse them:
 * - no `continue-on-error` or `shell` key, quoted or in a flow mapping, which would tolerate a
 *   failure or drop `-e`, and no `BASH_ENV`, `ENV`, `SHELLOPTS` or `BASHOPTS`, which change the
 *   shell before the command runs;
 * - every condition depends on the event, inputs or cancellation, never on a constant or on
 *   `always()`, `success()` or `failure()`, which run a job whose dependencies failed;
 * - a command has no pipe or `||` (the last command decides), `;`, `!`, `&` (background), a
 *   backtick or a `$(...)` other than a whole `name=$(...)` line (`-e` ignores a failed
 *   substitution inside an argument), `exit`, `eval`, a here-document, `sh -c` or `bash -c`
 *   (the inner shell has no `-e`), `set +`, or a backslash (a YAML escape could hide any of
 *   these); `&&` appears only as a whole one-line command, and a command is never a YAML alias.
 * docs/LOCAL_CI.md says how to keep logic that needs these out of the workflow.
 */
export function assertNoFailureTurnedGreen(workflow) {
  // Flow mappings can also hold the forbidden keys, so the raw text is checked as well.
  const code = workflow.replace(/^\s*#.*$/gm, "")
  assert.doesNotMatch(
    code,
    /(?:^|[\s{,])["']?(?:continue-on-error|shell|BASH_ENV|ENV|SHELLOPTS|BASHOPTS)["']?\s*:/m,
  )
  // A flow mapping, even inside a flow sequence, hides its keys from the block-style reader.
  assert.doesNotMatch(code, /^\s*(?:-\s+)?(?:["']?[\w-]+["']?\s*:\s*)?\[?\s*\{(?!\{)/m)
  const entries = workflowEntries(workflow)
  const conditions = entries.filter((entry) => entry.key === "if").map((entry) => entry.value)
  assert.ok(conditions.length > 0)
  for (const condition of conditions) {
    assert.match(condition, /\b(?:github|inputs)\.|\bcancelled\(\)/, `constant if: ${condition}`)
    assert.doesNotMatch(condition, /\bfalse\b/, `constant if: ${condition}`)
    assert.doesNotMatch(condition, /\b(?:always|success|failure)\(\)/, condition)
  }
  const commands = entries.filter((entry) => entry.key === "run").map((entry) => entry.value)
  assert.ok(commands.length > 0)
  for (const command of commands) {
    assert.doesNotMatch(command, /^[*&]/, command)
    assert.doesNotMatch(
      command,
      /[|;`\\]|(?<!&)&(?!&)|(?:^|\s)!\s|\bset\s+\+|\b(?:exit|eval)\b|<<|\b(?:ba|da|k|z)?sh\s+-c\b/,
      command,
    )
    // A whole `name=$(...)` assignment fails with its substitution; any other `$(` does not.
    const unwrapped = command.replace(/^[A-Za-z_]\w*=\$\(([^()$]*)\)$/gm, "$1")
    assert.doesNotMatch(unwrapped, /\$\(/, command)
    if (command.includes("\n")) assert.doesNotMatch(command, /&&/, command)
  }
}

/**
 * The release workflow starts from an annotated `v*` tag push or, as a dry run, by hand, and
 * keeps every decision in scripts/release-workflow.mjs, so its steps are plain commands that
 * assertNoFailureTurnedGreen accepts. The checks pin what makes it safe:
 * - the tag is read, and its tarball SHA-256 taken from its message, before anything is installed
 *   or packed; one pack from the clean checkout, before the tests, must equal that SHA-256;
 * - only the publish job, on a tag push and behind the `npm` environment, may write: OIDC for npm
 *   and `contents: write` for the GitHub Release, which it makes only after the npm read-back;
 * - the dry-run job runs only by hand, has no environment and no write permission, and passes
 *   `--dry-run` to every publishing command;
 * - every step has an ID and every job ends with the summary step, which runs after a failure too,
 *   so the run summary names the step that stopped a job;
 * - nothing else builds, packs, publishes or touches a GitHub Release.
 */
export function assertReleaseWorkflow(workflow) {
  // A GitHub Actions expression, written without a template-like string literal.
  const expression = (inner) => ["$", "{{ ", inner, " }}"].join("")
  assertNoFailureTurnedGreen(workflow)
  const code = (text) => text.replace(/^\s*#.*\n/gm, "")
  // Exactly two triggers: a tag push, and a manual dry run whose only input is optional.
  assert.match(
    code(workflow),
    /^on:\n {2}push:\n {4}tags: \["v\*"\]\n {2}workflow_dispatch:\n {4}inputs:\n {6}sha256:\n {8}description: .+\n {8}required: false\n {8}type: string\n\npermissions:/m,
  )
  assert.match(workflow, /^permissions:\n {2}contents: read\n\n/m)
  const jobs = workflowJobs(workflow)
  assert.deepEqual([...jobs.keys()], ["verify", "publish", "dry-run"])
  const stepsOf = (job) =>
    code(jobs.get(job))
      .split(/^(?= {6}- )/m)
      .slice(1)
  const index = (steps, pattern) => steps.findIndex((step) => pattern.test(step))
  const script = "node scripts/release-workflow.mjs"

  const verify = stepsOf("verify")
  const tag = index(verify, /^ {6}- name: Read the release tag$/m)
  const install = index(verify, /^ {8}run: pnpm install --frozen-lockfile --ignore-scripts$/m)
  const pack = index(verify, /^ {6}- name: Pack one tarball$/m)
  assert.ok(tag >= 0 && tag < install && install < pack)
  assert.ok(pack < index(verify, /^ {6}- name: Full gate$/m))
  assert.match(verify[tag], /^ {8}if: github\.event_name == 'push'$/m)
  assert.ok(verify[tag].includes(`          RELEASE_TAG: ${expression("github.ref_name")}\n`))
  assert.ok(verify[tag].includes(`          ${script} tag --tag "$RELEASE_TAG" `))
  assert.equal(
    verify[pack],
    [
      "      - name: Pack one tarball",
      "        id: pack",
      "        env:",
      `          EXPECTED_SHA256: ${expression("steps.tag.outputs.sha256 || inputs.sha256")}`,
      `        run: ${script} pack --event "$GITHUB_EVENT_NAME" --destination "$RUNNER_TEMP/package" --expected-sha256 "$EXPECTED_SHA256"`,
      "",
    ].join("\n"),
  )
  const tarball = `${expression("runner.temp")}/package/${expression("steps.pack.outputs.package")}`
  const check =
    verify[index(verify, /^ {6}- name: Check the packed tarball as an installed package$/m)]
  assert.ok(check.includes(`          GOPPI_ACCEPTANCE_TARBALL: ${tarball}\n`))
  assert.ok(
    check.includes(
      `          GOPPI_ACCEPTANCE_TARBALL_SHA256: ${expression("steps.pack.outputs.sha256")}\n`,
    ),
  )
  assert.ok(
    verify[index(verify, /uses: actions\/upload-artifact@/)].includes(
      `          path: ${tarball}\n`,
    ),
  )

  const publish = code(jobs.get("publish"))
  assert.match(publish, /^ {4}if: github\.event_name == 'push'$/m)
  assert.match(publish, /^ {4}environment: npm$/m)
  assert.match(publish, /^ {4}permissions:\n {6}contents: write\n {6}id-token: write\n {4}steps:$/m)
  const publishSteps = stepsOf("publish")
  const read = index(publishSteps, /^ {6}- name: Read the release tag$/m)
  const npm = index(publishSteps, /^ {6}- name: Publish the verified bytes to npm$/m)
  const release = index(publishSteps, /^ {6}- name: Publish the GitHub Release$/m)
  assert.ok(read >= 0 && read < npm && npm < release && release === publishSteps.length - 2)
  for (const step of [publishSteps[npm], publishSteps[release]]) {
    assert.ok(
      step.includes(`          EXPECTED_SHA256: ${expression("steps.tag.outputs.sha256")}\n`),
    )
    assert.doesNotMatch(step, /--dry-run/)
  }
  assert.match(publishSteps[npm], new RegExp(`^ {8}run: ${script} publish `, "m"))
  assert.match(publishSteps[release], new RegExp(`^ {8}run: ${script} github-release `, "m"))

  const dryRun = code(jobs.get("dry-run"))
  assert.match(dryRun, /^ {4}if: github\.event_name == 'workflow_dispatch'$/m)
  assert.doesNotMatch(dryRun, /^ {4}(?:environment|permissions):/m)
  const planned = [...dryRun.matchAll(new RegExp(`${script} (publish|github-release) .*$`, "gm"))]
  assert.deepEqual(
    planned.map((match) => match[1]),
    ["publish", "github-release"],
  )
  for (const [command] of planned) assert.match(command, / --dry-run$/)

  for (const [job, name] of [
    ["verify", "Verify release tarball"],
    ["publish", "Publish to npm and GitHub"],
    ["dry-run", "Dry run without publication"],
  ]) {
    const steps = stepsOf(job)
    for (const step of steps.slice(0, -1))
      assert.match(step, /^ {6}- id: [\w-]+$|^ {8}id: [\w-]+$/m, step)
    // The last step of a job, without the blank line that separates it from the next job.
    assert.equal(
      steps.at(-1).replace(/\n+$/, "\n"),
      [
        "      - name: Summarize the job",
        `        if: ${expression("!cancelled()")}`,
        "        env:",
        `          JOB_STATUS: ${expression("job.status")}`,
        `          STEPS: ${expression("toJSON(steps)")}`,
        `        run: ${script} summary --job "${name}" --status "$JOB_STATUS" --steps "$STEPS"`,
        "",
      ].join("\n"),
    )
  }

  // Only the release script packs, publishes or changes a GitHub Release.
  assert.equal(
    [
      ...code(workflow).matchAll(
        /\b(?:(?:npm|pnpm|yarn) (?:run build|pack|publish)|gh release|npm dist-tag)\b/g,
      ),
    ].length,
    0,
  )
}
