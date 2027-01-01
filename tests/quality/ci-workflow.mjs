import assert from "node:assert/strict"

/** A GitHub Actions expression, written without a template-like string literal. */
const expression = (inner) => ["$", "{{ ", inner, " }}"].join("")
/** The workflow text without its comment lines. */
const code = (text) => text.replace(/^\s*#.*\n/gm, "")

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
 *   `always()`, `success()` or `failure()`, which run a job whose dependencies failed; only the
 *   step that removes a job's temporary directory has `always()`, since it checks nothing;
 * - a command has no pipe or `||` (the last command decides), `;`, `!` except the runner
 *   temporary root symlink check, or `&` (background), a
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
  const conditions = workflowEntries(
    code.replace(
      /^( {8}| {6}- )name: Remove job temporary directory\n {8}if: always\(\)$/gm,
      "$1name: Remove job temporary directory",
    ),
  )
    .filter((entry) => entry.key === "if")
    .map((entry) => entry.value)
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
    const checkedCommand = command
      .replace(/^test ! -L "\$CI_TEMP_ROOT"$/gm, "")
      .replaceAll(
        'printf \'%s\\n\' "TMPDIR=$job_tmp" "TMP=$job_tmp" "TEMP=$job_tmp" >> "$GITHUB_ENV"',
        "",
      )
    assert.doesNotMatch(
      checkedCommand,
      /[|;`\\]|(?<!&)&(?!&)|(?:^|\s)!\s|\bset\s+\+|\b(?:exit|eval)\b|<<|\b(?:ba|da|k|z)?sh\s+-c\b/,
      command,
    )
    // A whole `name=$(...)` assignment fails with its substitution; any other `$(` does not.
    const unwrapped = command
      .replaceAll("free_bytes=$((free_blocks * block_size))", "")
      .replace(/^[A-Za-z_]\w*=\$\(([^()\n]*)\)$/gm, "$1")
    assert.doesNotMatch(unwrapped, /\$\(/, command)
    if (command.includes("\n")) assert.doesNotMatch(command, /&&/, command)
  }
}

/**
 * The release workflow starts from an annotated `v*` tag push or, as a dry run, by hand, and
 * keeps every decision in scripts/release-workflow.mjs, so its steps are plain commands that
 * assertNoFailureTurnedGreen accepts. The checks pin what makes it safe:
 * - the tag is read, with GitHub's token to ask whether main contains its commit, and its tarball
 *   SHA-256 taken from its message, before anything is installed or packed; one pack from the
 *   clean checkout, before the tests, must equal that SHA-256;
 * - the plan job, on a tag push before the approval as on a manual run, has no environment and no
 *   write permission, and passes `--dry-run` to every publishing command;
 * - the publish job, on a tag push, after the plan and behind the `npm` environment, uses OIDC
 *   and prepares the GitHub Release as a draft before submitting npm publication;
 * - the readback job depends on successful submission, reads the exact npm tarball, and only then
 *   uses `contents: write` to make the GitHub Release public;
 * - every step has an ID and every job ends with the summary step, which runs after a failure too,
 *   so the run summary names the step that stopped a job;
 * - the installed pairs are checked twice with read-only permission: on the packed tarball before
 *   the publish job, which needs them to pass, and on npm's tarball after readback; both take the
 *   eosa commit from the tag message;
 * - nothing else builds, packs, publishes or touches a GitHub Release.
 */
export function assertReleaseWorkflow(workflow) {
  assertNoFailureTurnedGreen(workflow)
  // Exactly two triggers: a tag push, and a manual dry run whose only input is optional.
  assert.match(
    code(workflow),
    /^on:\n {2}push:\n {4}tags: \["v\*"\]\n {2}workflow_dispatch:\n {4}inputs:\n {6}sha256:\n {8}description: .+\n {8}required: false\n {8}type: string\n\npermissions:/m,
  )
  assert.match(workflow, /^permissions:\n {2}contents: read\n\n/m)
  const jobs = workflowJobs(workflow)
  assert.deepEqual(
    [...jobs.keys()],
    ["verify", "plan", "candidate-pairs", "publish", "readback", "published-pairs"],
  )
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
  // The tag step asks GitHub whether main contains the tagged commit.
  const tagStep = (step) => {
    assert.ok(step.includes(`          GH_TOKEN: ${expression("github.token")}\n`))
    assert.ok(step.includes(`          RELEASE_TAG: ${expression("github.ref_name")}\n`))
    assert.ok(step.includes(`          ${script} tag --tag "$RELEASE_TAG" `))
  }
  tagStep(verify[tag])
  // The step after it asks GitHub whether the released eosa contains the commit that accepted the
  // exchange contract and the one that the tag message names.
  assert.equal(
    verify[tag + 1],
    [
      "      - name: Check the released eosa tag",
      "        id: eosa-tag",
      "        if: github.event_name == 'push'",
      "        env:",
      `          GH_TOKEN: ${expression("github.token")}`,
      `          EOSA_COMMIT: ${expression("steps.tag.outputs.eosa_commit")}`,
      `        run: ${script} eosa-tag --eosa-commit "$EOSA_COMMIT"`,
      "",
    ].join("\n"),
  )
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

  // Read only and before the approval, on a tag push as on a manual run: npm and the Release.
  const plan = code(jobs.get("plan"))
  assert.match(plan, /^ {4}needs: verify$/m)
  assert.doesNotMatch(plan, /^ {4}(?:if|environment|permissions):/m)
  const planned = [...plan.matchAll(new RegExp(`${script} (publish|github-release) .*$`, "gm"))]
  assert.deepEqual(
    planned.map((match) => match[1]),
    ["publish", "github-release"],
  )
  for (const [command] of planned) assert.match(command, / --dry-run$/)

  const publish = code(jobs.get("publish"))
  assert.match(publish, /^ {4}needs: \[verify, plan, candidate-pairs\]$/m)
  assert.match(publish, /^ {4}if: github\.event_name == 'push'$/m)
  assert.match(publish, /^ {4}environment: npm$/m)
  assert.match(publish, /^ {4}permissions:\n {6}contents: write\n {6}id-token: write\n {4}steps:$/m)
  const publishSteps = stepsOf("publish")
  const read = index(publishSteps, /^ {6}- name: Read the release tag$/m)
  const draft = index(publishSteps, /^ {6}- name: Prepare the GitHub Release as a draft$/m)
  const npm = index(publishSteps, /^ {6}- name: Publish the verified bytes to npm$/m)
  assert.ok(read >= 0 && read < draft && draft < npm)
  assert.equal(npm, publishSteps.length - 2)
  tagStep(publishSteps[read])
  for (const step of [publishSteps[draft], publishSteps[npm]]) {
    assert.ok(
      step.includes(`          EXPECTED_SHA256: ${expression("steps.tag.outputs.sha256")}\n`),
    )
    assert.doesNotMatch(step, /--dry-run/)
  }
  assert.match(
    publishSteps[draft],
    new RegExp(`^ {8}run: ${script} github-release .* --draft$`, "m"),
  )
  // Both npm steps name the tag, so a tarball of another version stops.
  const npmStep = (step, name, command) =>
    assert.equal(
      step,
      [
        `      - name: ${name}`,
        "        id: npm",
        "        env:",
        `          PACKAGE: ${expression("needs.verify.outputs.package")}`,
        `          EXPECTED_SHA256: ${expression("steps.tag.outputs.sha256")}`,
        `          RELEASE_TAG: ${expression("github.ref_name")}`,
        `        run: ${script} ${command}`,
        "",
      ].join("\n"),
    )
  const verified = `--tarball "$RUNNER_TEMP/package/$PACKAGE" --expected-sha256 "$EXPECTED_SHA256" --tag "$RELEASE_TAG"`
  npmStep(
    publishSteps[npm],
    "Publish the verified bytes to npm",
    `publish ${verified} --submit-only`,
  )
  assert.doesNotMatch(publish, new RegExp(`${script} read-back `))

  const readback = code(jobs.get("readback"))
  assert.match(readback, /^ {4}needs: \[verify, publish\]$/m)
  assert.match(readback, /^ {4}if: github\.event_name == 'push'$/m)
  assert.match(readback, /^ {4}permissions:\n {6}contents: write\n {4}steps:$/m)
  assert.doesNotMatch(
    readback,
    /^ {4}environment:|^ {6}id-token: write|node scripts\/release-workflow\.mjs publish /m,
  )
  const readbackSteps = stepsOf("readback")
  const reread = index(readbackSteps, /^ {6}- name: Read the release tag$/m)
  const npmRead = index(readbackSteps, /^ {6}- name: Verify npm tarball read-back$/m)
  const release = index(readbackSteps, /^ {6}- name: Publish the GitHub Release$/m)
  assert.ok(reread >= 0 && reread < npmRead && npmRead < release)
  assert.equal(release, readbackSteps.length - 2)
  tagStep(readbackSteps[reread])
  for (const step of [readbackSteps[npmRead], readbackSteps[release]]) {
    assert.ok(
      step.includes(`          EXPECTED_SHA256: ${expression("steps.tag.outputs.sha256")}\n`),
    )
    assert.doesNotMatch(step, /--dry-run/)
  }
  npmStep(readbackSteps[npmRead], "Verify npm tarball read-back", `read-back ${verified}`)
  assert.match(readbackSteps[release], new RegExp(`^ {8}run: ${script} github-release `, "m"))
  assert.doesNotMatch(readbackSteps[release], /--draft/)

  // The eosa commit comes from the tag: a commit written in the tagged tree could not be the one
  // that records the tagged tree's own commit.
  assert.ok(
    code(jobs.get("verify")).includes(
      `      eosa_commit: ${expression("steps.tag.outputs.eosa_commit")}\n`,
    ),
  )
  const pairJob = (name, needs, inputs) =>
    [
      `    name: ${name}`,
      `    needs: ${needs}`,
      "    if: github.event_name == 'push'",
      "    permissions:",
      "      contents: read",
      "    uses: ./.github/workflows/published-pairs.yml",
      "    with:",
      ...["eosa_commit", "sha256", ...inputs].map(
        (input) => `      ${input}: ${expression(`needs.verify.outputs.${input}`)}`,
      ),
    ].join("\n")
  const bodyOf = (job) => code(jobs.get(job)).trimEnd().split("\n").slice(1).join("\n")
  assert.equal(
    bodyOf("candidate-pairs"),
    pairJob("Check installed pairs before npm", "verify", ["package"]),
  )
  assert.equal(
    bodyOf("published-pairs"),
    pairJob("Check installed npm and PyPI pairs", "[verify, readback]", []),
  )

  for (const [job, name] of [
    ["verify", "Verify release tarball"],
    ["plan", "Plan npm and the GitHub Release"],
    ["publish", "Submit npm publication"],
    ["readback", "Verify npm and publish GitHub Release"],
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

/**
 * Fails when the workflow that checks the installed pairs could pass without checking them. GitHub
 * reports a job as successful when a condition skipped its checks, and npm publication follows that
 * job. The text of its jobs is therefore exact, except for the pinned action versions: one job
 * without a condition, and one check for each value of `package`, on the packed tarball or on
 * npm's. Above the jobs there is no `env` or `defaults`, which would apply to every check: a
 * NODE_OPTIONS there could end the script before it checks anything.
 */
export function assertPairWorkflow(workflow) {
  assertNoFailureTurnedGreen(workflow)
  const pinned = (actual, expected) => {
    try {
      assert.deepEqual(actual, expected)
    } catch (error) {
      assert.fail(
        `published-pairs.yml decides whether npm publication goes ahead. If you intended this change, check that every call still runs one of its two pair checks and fails when a pair fails, then update assertPairWorkflow in tests/quality/ci-workflow.mjs.\n\n${error.message}`,
      )
    }
  }
  const topLevel = code(workflow).match(/^\S.*$/gm)
  pinned(
    topLevel.map((line) => line.split(":")[0]),
    ["name", "on", "permissions", "jobs"],
  )
  const check =
    '        run: node scripts/check-published-pair.mjs release --tag "$RELEASE_TAG" --eosa-ref "$EOSA_COMMIT" --goppi-sha256 "$GOPPI_SHA256"'
  pinned(
    code(workflow.slice(workflow.search(/^jobs:$/m))).replace(
      /@[0-9a-f]{40} # v\d+\.\d+\.\d+$/gm,
      "@<pinned>",
    ),
    [
      "jobs:",
      "  installed-pairs:",
      "    name: Install and check every pair",
      "    runs-on: ubuntu-24.04",
      "    timeout-minutes: 45",
      "    env:",
      `      RELEASE_TAG: ${expression("github.ref_name")}`,
      `      EOSA_COMMIT: ${expression("inputs.eosa_commit")}`,
      `      GOPPI_SHA256: ${expression("inputs.sha256")}`,
      "    steps:",
      "      - uses: actions/checkout@<pinned>",
      "        with:",
      "          persist-credentials: false",
      "      - uses: actions/setup-node@<pinned>",
      "        with:",
      "          node-version-file: .nvmrc",
      "          package-manager-cache: false",
      "      - uses: actions/setup-python@<pinned>",
      "        with:",
      "          python-version: '3.12'",
      "      - name: Install pinned uv for the candidate pair",
      "        run: python -m pip install --disable-pip-version-check uv==0.13.13",
      "      - name: Download the packed tarball",
      "        if: inputs.package != ''",
      "        uses: actions/download-artifact@<pinned>",
      "        with:",
      "          name: npm-package",
      `          path: ${expression("runner.temp")}/package`,
      "      - name: Check the pairs with the packed tarball",
      "        if: inputs.package != ''",
      "        env:",
      `          PACKAGE: ${expression("inputs.package")}`,
      `${check} --goppi-tarball "$RUNNER_TEMP/package/$PACKAGE"`,
      "      - name: Check the pairs with the published tarball",
      "        if: inputs.package == ''",
      check,
      "",
    ].join("\n"),
  )
}
