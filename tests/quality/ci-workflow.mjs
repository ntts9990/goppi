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
 * The release workflow publishes only what scripts/pack-release.mjs packs, the script the release
 * gate runs too, and only when it is the tarball the gate passed: the pack step runs that script
 * from the clean checkout before the tests and compares its SHA-256 with the `sha256` input, the
 * tests and the upload use that tarball, the publish step compares it again, and no other command
 * builds or packs. The pack and publish steps must be exactly these: checking only that their
 * lines exist would accept a removed `exit 1`, a dropped comparison or a `cp` over the tarball.
 * No other line of the workflow may name the runner's temporary directory, where the tarball is.
 */
export function assertReleasePacksWithScript(workflow) {
  // A GitHub Actions expression, written without a template-like string literal.
  const expression = (inner) => ["$", "{{ ", inner, " }}"].join("")
  assert.match(
    workflow,
    /^ {6}sha256:\n {8}description: .*release gate.*\n {8}required: true\n {8}type: string$/m,
  )
  const code = (text) => text.replace(/^\s*#.*\n/gm, "")
  const stepsOf = (job) => (workflowJobs(workflow).get(job) ?? "").split(/^(?= {6}- )/m).slice(1)
  const verify = stepsOf("verify")
  const publish = stepsOf("publish")
  const index = (steps, pattern) => steps.findIndex((step) => pattern.test(step))
  const packIndex = index(verify, /^ {6}- name: Pack one tarball$/m)
  assert.ok(packIndex >= 0 && packIndex < index(verify, /^ {6}- name: Full gate$/m))
  const pack = [
    "      - name: Pack one tarball",
    "        id: pack",
    "        env:",
    `          GATE_SHA256: ${expression("inputs.sha256")}`,
    "        run: |",
    '          if test -n "$(git status --porcelain --untracked-files=all)"; then',
    "            git status --short >&2",
    '            echo "the checkout is not clean before packing" >&2',
    "            exit 1",
    "          fi",
    '          mkdir -p "$RUNNER_TEMP/package"',
    '          packed="$(node scripts/pack-release.mjs --pack-destination "$RUNNER_TEMP/package")"',
    `          package="$(node -p 'JSON.parse(process.argv[1]).name' "$packed")"`,
    `          sha256="$(sha256sum "$RUNNER_TEMP/package/$package" | cut -d ' ' -f 1)"`,
    '          echo "$packed" >> "$GITHUB_STEP_SUMMARY"',
    '          if test "$sha256" != "$GATE_SHA256"; then',
    '            echo "packed $package with SHA-256 $sha256, but the release gate passed $GATE_SHA256" >&2',
    "            exit 1",
    "          fi",
    '          echo "package=$package" >> "$GITHUB_OUTPUT"',
    '          echo "sha256=$sha256" >> "$GITHUB_OUTPUT"',
    "",
  ].join("\n")
  assert.equal(code(verify[packIndex]), pack)
  const send = [
    "      - name: Publish the verified bytes",
    "        env:",
    `          PACKAGE: ${expression("needs.verify.outputs.package")}`,
    `          EXPECTED_SHA256: ${expression("needs.verify.outputs.sha256")}`,
    `          RELEASE_TAG: ${expression("inputs.tag")}`,
    "        run: |",
    '          tarball="$RUNNER_TEMP/package/$PACKAGE"',
    `          actual="$(sha256sum "$tarball" | cut -d ' ' -f 1)"`,
    '          if test "$actual" != "$EXPECTED_SHA256"; then',
    '            echo "tarball SHA-256 $actual does not match the verified $EXPECTED_SHA256" >&2',
    "            exit 1",
    "          fi",
    `          version="$(tar -xzOf "$tarball" package/package.json | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).version')"`,
    '          if test "v$version" != "$RELEASE_TAG"; then',
    '            echo "tarball version $version does not match tag $RELEASE_TAG" >&2',
    "            exit 1",
    "          fi",
    '          case "$version" in',
    "            *-*) channel=next ;;",
    "            *) channel=latest ;;",
    "          esac",
    '          npm publish "$tarball" --access public --tag "$channel"',
    "",
  ].join("\n")
  const sendIndex = index(publish, /^ {6}- name: Publish the verified bytes$/m)
  assert.equal(sendIndex, publish.length - 1)
  assert.equal(code(publish[sendIndex]), send)
  // Outside those two steps, only the tests, the upload and the download name the tarball's place.
  const tarball = `${expression("runner.temp")}/package/${expression("steps.pack.outputs.package")}`
  const rest = code(workflow).replace(code(verify[packIndex]), "").replace(send, "")
  assert.deepEqual(
    rest.split("\n").filter((line) => /RUNNER_TEMP|runner\.temp/.test(line)),
    [
      `          GOPPI_ACCEPTANCE_TARBALL: ${tarball}`,
      `          path: ${tarball}`,
      `          path: ${expression("runner.temp")}/package`,
    ],
  )
  const check =
    verify[index(verify, /^ {6}- name: Check the packed tarball as an installed package$/m)]
  assert.ok(check.includes(`          GOPPI_ACCEPTANCE_TARBALL: ${tarball}\n`))
  assert.ok(
    check.includes(
      `          GOPPI_ACCEPTANCE_TARBALL_SHA256: ${expression("steps.pack.outputs.sha256")}\n`,
    ),
  )
  const upload = verify[index(verify, /uses: actions\/upload-artifact@/)]
  assert.ok(upload.includes(`          path: ${tarball}\n`))
  assert.equal([...code(workflow).matchAll(/\b(?:npm|pnpm|yarn) (?:run build|pack)\b/g)].length, 0)
}
