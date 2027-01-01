// A release job that runs a tool its runner image does not have fails for the first time on the
// release tag. The 0.0.5 release stopped that way (`spawnSync uv ENOENT`), and the installed pair
// check of 0.0.6 would have: the Ubuntu 24.04 and 26.04 images list no uv. This follows each
// release job from its commands to the scripts they run and requires a uv install before the first
// use.
//
// It does not find uv behind a path built from shell variables, `cd x && uv ...`, `uvx`, a `.sh`
// or `.py` script, or a script that another script starts. No release workflow needs uv in these
// ways now. A workflow that adds one also needs a check here.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, posix } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import { parseArgs } from "../../scripts/check-published-pair.mjs"
import { getAcceptanceCiStages, getGate } from "../../scripts/quality.mjs"
import { RELEASE_PAIRS } from "../../scripts/release-workflow.mjs"
import { workflowEntries, workflowJobs } from "./ci-workflow.mjs"

const root = fileURLToPath(new URL("../..", import.meta.url))
const read = (path) => readFile(new URL(`../../${path}`, import.meta.url), "utf8")
const own = (name) => read(`.github/workflows/${name}`)
/** The workflow `name` as the public repository has it; its overlay exists only before publication. */
const published = (name) =>
  read(["release", "public-snapshot", "overlay", ".github", "workflows", name].join("/")).catch(
    () => own(name),
  )

/** Whether a script that runs from an eosa checkout, which nothing here can read, needs uv. */
const EOSA_SCRIPTS = { "scripts/check_goppi_installed_pair.py": true }

const { scripts: packageScripts } = JSON.parse(await read("package.json"))

/**
 * The repository scripts a command runs, through `pnpm run` and the stages of a quality gate.
 * Vitest files are not followed: the only one that runs uv needs an eosa checkout beside this one.
 */
function scriptsOf(command) {
  const scripts = command.match(/\b(?:scripts|tests)\/[\w./-]+\.mjs\b/g) ?? []
  const stages = [
    ...(/scripts\/release-workflow\.mjs acceptance\b/.test(command) ? getAcceptanceCiStages() : []),
    ...[...command.matchAll(/scripts\/quality\.mjs (\w+)/g)].flatMap(([, gate]) => getGate(gate)),
  ].map((stage) => [stage.command, ...stage.args].join(" "))
  const named = [...command.matchAll(/\bpnpm run ([\w:-]+)/g)].map(([, name]) => {
    assert.ok(Object.hasOwn(packageScripts, name), `package.json has the script ${name}`)
    return packageScripts[name]
  })
  return [...scripts, ...[...stages, ...named].flatMap(scriptsOf)]
}

/** The scripts among `paths` and their imports that run uv, themselves or through eosa's script. */
async function uvUsers(paths, seen = new Set()) {
  const users = []
  for (const path of paths) {
    if (seen.has(path)) continue
    seen.add(path)
    const text = await read(path)
    if (/[([]\s*"uv"/.test(text)) users.push(path)
    for (const [, script] of text.matchAll(/"(scripts\/[\w/-]+\.py)"/g)) {
      assert.ok(
        Object.hasOwn(EOSA_SCRIPTS, script),
        `${path} runs eosa's ${script}. Look up whether it needs uv and add it to EOSA_SCRIPTS.`,
      )
      if (EOSA_SCRIPTS[script]) users.push(`${path} with eosa's ${script}`)
    }
    const imports = [
      ...text.matchAll(/^(?:import|export|\}).*? from "(\.{1,2}\/[^"]+\.mjs)"$/gm),
    ].map(([, file]) => posix.join(posix.dirname(path), file))
    users.push(...(await uvUsers(imports, seen)))
  }
  return users
}

async function assertUvInstalled(name, workflow) {
  for (const [job, text] of workflowJobs(workflow)) {
    const ready = { python: false, uv: false }
    for (const step of text.split(/^(?= {6}- )/m).slice(1)) {
      const entries = workflowEntries(step)
      const always = entries.every(({ key }) => key !== "if")
      for (const { key, value } of entries) {
        if (key === "uses" && value.startsWith("actions/setup-python@")) ready.python ||= always
        if (key !== "run") continue
        if (/^python -m pip install --disable-pip-version-check uv==\d+\.\d+\.\d+$/.test(value))
          ready.uv ||= always && ready.python
        const users = await uvUsers(scriptsOf(value))
        if (/^uv\s/m.test(value)) users.push("the command itself")
        assert.ok(
          users.length === 0 || ready.uv,
          `${name}: the job ${job} runs \`${value}\`, which needs uv (${users.join(", ")}). Install Python and the pinned uv in earlier steps without a condition, as the verify job of release.yml does.`,
        )
      }
    }
  }
}

/** The release workflows and every workflow of this repository that they call. */
async function releaseWorkflows() {
  const found = new Map()
  const add = async (name, load, label) => {
    if (found.has(label)) return
    const workflow = await load(name)
    found.set(label, workflow)
    for (const [, called] of workflow.matchAll(/^ {4}uses: \.\/\.github\/workflows\/(\S+)$/gm))
      await add(called, load, label.replace(name, called))
  }
  await add("release.yml", published, "release.yml")
  await add("release-gate.yml", published, "release-gate.yml")
  await add("release-gate.yml", own, "this repository's release-gate.yml")
  return found
}
const workflows = await releaseWorkflows()

test("every release job installs uv before it runs a script that needs it", async () => {
  assert.ok(workflows.has("published-pairs.yml"), "release.yml calls the installed pair workflow")
  for (const [name, workflow] of workflows) await assertUvInstalled(name, workflow)
})

const INSTALL =
  /^ {6}- name: Install pinned uv .*\n(?: {8}id: uv\n)? {8}run: python -m pip install .* uv==\S+\n/m
for (const name of ["release.yml", "published-pairs.yml"])
  for (const [change, mutate] of [
    ["without its uv step", (workflow) => workflow.replace(INSTALL, "")],
    [
      "with a condition on its uv step",
      (workflow) =>
        workflow.replace(INSTALL, (step) => `${step}        if: github.event_name == 'push'\n`),
    ],
    [
      "with its uv step after the check",
      (workflow) => {
        const [step] = INSTALL.exec(workflow)
        return workflow
          .replace(step, "")
          .replace(
            /^ {8}run: node scripts\/(?:check-published-pair|release-workflow)\.mjs (?:release|acceptance)\b.*\n/m,
            (run) => run + step,
          )
      },
    ],
  ])
    test(`${name} is refused ${change}`, async () => {
      const mutated = mutate(workflows.get(name))
      assert.notEqual(mutated, workflows.get(name))
      await assert.rejects(assertUvInstalled(name, mutated), /needs uv \(.*Install Python and the/)
    })

/** The part of a guide from the first `start` to the next `end`. */
const section = (text, start, end) => {
  const from = text.indexOf(start)
  assert.notEqual(from, -1, start)
  return text.slice(from, text.indexOf(end, from + start.length))
}

/** The shell blocks of one section, which both release guides must hold in the same words. */
async function guideBlocks(sections) {
  const guides = []
  for (const [guide, title, next] of sections) {
    const text = section(await read(guide), title, next)
    guides.push([...text.matchAll(/^ {3}```sh\n([\s\S]*?)^ {3}```$/gm)].map((match) => match[1]))
  }
  assert.deepEqual(guides[1], guides[0])
  return guides[0]
}
const pairBlocks = await guideBlocks([
  ["docs/RELEASING.md", "### Check the pairs before eosa is published", "### Confirm names"],
  ["docs/RELEASING.ko.md", "### eosa를 게시하기 전에 짝 확인", "### 이름과 짝 도구"],
])
const releaseBlocks = await guideBlocks([
  ["docs/RELEASING.md", "\n## Releasing\n", "### Dry run"],
  ["docs/RELEASING.ko.md", "\n## 릴리스 단계\n", "### Dry run"],
])

test("both release guides name the tools of the pair check, at the workflow's versions", async () => {
  const pairs = workflows.get("published-pairs.yml")
  const uv = /uv==(\S+)$/m.exec(pairs)[1]
  const python = /python-version: '(.+)'$/m.exec(pairs)[1]
  for (const [guide, title, next, before] of [
    ["docs/RELEASING.md", "\n## Releasing\n", "### Dry run", "### Check the pairs before"],
    ["docs/RELEASING.ko.md", "\n## 릴리스 단계\n", "### Dry run", "### eosa를 게시하기 전에"],
  ]) {
    const text = await read(guide)
    // The tools come before the first command that needs them.
    const step = section(section(text, title, next), "\n2. ", "check-published-pair.mjs")
    assert.ok(step.includes(`\`uv ${uv}\``), `${guide} names uv ${uv}`)
    assert.ok(step.includes(`\`python3\` ${python}`), `${guide} names Python ${python}`)
    assert.match(step, /pip 23\.3[\s\S]*`pip install --dry-run`/, guide)
    const early = section(text, before, "\n1. ")
    assert.ok(early.includes(`\`uv ${uv}\``), `${guide} names uv ${uv} before eosa's release`)
    assert.ok(early.includes(`Python ${python}`), `${guide} names Python ${python} there`)
  }
  // The block that prepares them installs the workflow's uv, on a Python that is not older.
  const prepare = releaseBlocks.filter((block) => block.includes("uv venv"))
  assert.equal(prepare.length, 1)
  assert.deepEqual(/ uv==(\S+) /.exec(prepare[0])?.[1], uv)
  const [major, minor] = / --python (\d+)\.(\d+) /.exec(prepare[0]).slice(1).map(Number)
  const [oldestMajor, oldestMinor] = python.split(".").map(Number)
  assert.ok(major === oldestMajor && minor >= oldestMinor, prepare[0])
})

test("both release guides check every pair of the new packages before eosa is published", async () => {
  assert.equal(pairBlocks.length, 4)
  const [values, build, check] = pairBlocks
  const variables = {
    ...Object.fromEntries([...values.matchAll(/^ *(\w+)=(.+)$/gm)].map((match) => match.slice(1))),
    GOPPI_RELEASE_EOSA_COMMIT: "e".repeat(40),
    GOPPI_RELEASE_GATE_SHA256: "a".repeat(64),
  }
  const version = variables.GOPPI_PAIR_VERSION
  // The wheels are built as eosa's release builds them.
  assert.match(
    build,
    /SOURCE_DATE_EPOCH="\$\(git .*%ct HEAD\)" uv build .*--all-packages --no-sources --out-dir "\$GOPPI_PAIR_DIR\/dist" &&$/m,
  )
  for (const [name, wheel] of [
    ["GOPPI_PAIR_EOSA_WHEEL", "eosa"],
    ["GOPPI_PAIR_CORE_WHEEL", "eosa_core"],
  ]) {
    const path = `$GOPPI_PAIR_DIR/dist/${wheel}-$GOPPI_PAIR_VERSION-py3-none-any.whl`
    assert.ok(build.includes(`${name}="${path}"\n`), name)
    variables[name] = path
  }
  const command = "node scripts/check-published-pair.mjs "
  const checked = check
    .trim()
    .split(/ &&\s+/)
    .map((line) => {
      assert.ok(line.startsWith(command), line)
      const expanded = line
        .slice(command.length)
        .replace(/"\$\{?(\w+)(?::\?[^}]*\})?"/g, (_, name) => variables[name] ?? "")
      const options = parseArgs(expanded.split(" "))
      // The new packages are local files; only the older ones come from npm and PyPI.
      const built = options.eosa === version
      assert.equal(options["eosa-wheel"], built ? variables.GOPPI_PAIR_EOSA_WHEEL : undefined, line)
      assert.equal(
        options["eosa-core-wheel"],
        built ? variables.GOPPI_PAIR_CORE_WHEEL : undefined,
        line,
      )
      assert.equal(Boolean(options["goppi-tarball"]), options.goppi === version, line)
      assert.equal(Boolean(options["goppi-sha256"]), options.goppi === version, line)
      return { goppi: options.goppi, eosa: options.eosa, profile: options.profile }
    })
  assert.deepEqual(
    checked,
    RELEASE_PAIRS[version].filter((pair) => pair.goppi === version || pair.eosa === version),
  )
})

/**
 * Runs `block` of a release guide with `shell` from `cwd`, in `home`, with `tools` (name to sh script)
 * first on PATH. A Git hook's variables would point git at this repository, so none is passed.
 */
async function runBlock(block, { cwd, home, tools, env, shell = "bash" }) {
  const bin = join(home, "bin")
  await mkdir(bin, { recursive: true })
  for (const [name, script] of Object.entries(tools))
    await writeFile(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  const inherited = Object.entries(process.env).filter(([name]) => !/^(?:GIT|GOPPI)_/.test(name))
  return spawnSync(shell, [...(shell === "zsh" ? ["-f", "-o", "hashdirs"] : []), "-c", block], {
    cwd,
    encoding: "utf8",
    env: {
      ...Object.fromEntries(inherited),
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      TMPDIR: home,
      ...GIT_IDENTITY,
      ...env,
    },
  })
}
const GIT_IDENTITY = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
}

async function withHome(body) {
  const home = await mkdtemp(join(tmpdir(), "goppi-guide-"))
  try {
    return await body(home)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

const git = async (home, cwd, script) => {
  const result = await runBlock(`set -e\n${script}`, { cwd, home, tools: {}, env: {} })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

// zsh, the shell of macOS, looks for a new command only in the directories of PATH that it has not
// read yet, so without `hash -r` it runs the uv of the computer. That is the option hashdirs, which
// only an interactive zsh sets by itself, so runBlock sets it. bash empties its table when PATH
// changes; there `activate` puts the old path back into the table, as a shell that kept it would.
test("the guide's tools block runs the uv that it installed, not one the shell remembers", async (t) => {
  const [prepare, ...others] = releaseBlocks.filter((block) => block.includes("uv venv"))
  assert.deepEqual(others, [])
  const shells = [["bash", 'hash -p "$OLD_UV" uv']]
  if (spawnSync("zsh", ["-c", "exit 0"]).status === 0) shells.push(["zsh", ""])
  else t.diagnostic("zsh is not installed, so only bash ran the block")
  for (const [shell, remember] of shells)
    await withHome(async (home) => {
      const oldUv = join(home, "bin", "uv")
      const result = await runBlock(prepare, {
        cwd: home,
        home,
        shell,
        env: { OLD_UV: oldUv },
        tools: {
          // macOS's `mktemp -d` prefers the user's temporary folder to TMPDIR.
          mktemp: 'exec /usr/bin/mktemp -d "$TMPDIR/tools.XXXXXXXX"',
          // `uv venv` makes the environment. Its python3 installs the pinned uv beside itself.
          uv: `[ "$1" = venv ] || { echo "uv 0.0.1 (the computer's)"; exit; }
for dir; do :; done
mkdir -p "$dir/bin"
cat > "$dir/bin/activate" <<END
PATH="$dir/bin:\\$PATH"
${remember}
END
cat > "$dir/bin/python3" <<END
#!/bin/sh
case "\\$*" in
"-m pip install uv==0.13.13") printf '#!/bin/sh\\necho uv 0.13.13\\n' > "$dir/bin/uv"; chmod +x "$dir/bin/uv" ;;
*) echo "python \\$*" ;;
esac
END
chmod +x "$dir/bin/python3"`,
        },
      })
      assert.equal(result.status, 0, `${shell}: ${result.stderr}`)
      assert.equal(result.stdout, "python --version\npython -m pip --version\nuv 0.13.13\n", shell)
    })
})

/**
 * eosa's scripts/pypi_release.py for the guide's build block: `check-tag` reads the changelog of the
 * checked-out commit, and `hashes` would print the SHA-256 values.
 */
const PYPI_RELEASE = `case "$2 $3 $4" in
"check-tag --tag v0.0.7")
  grep -q '^## 0\\.0\\.7$' "\${1%/scripts/pypi_release.py}/CHANGELOG.md" && echo 0.0.7 && exit
  echo "pypi_release: CHANGELOG.md has no section for 0.0.7" >&2; exit 1 ;;
"hashes --dist "*) echo hashes ;;
*) exit 9 ;;
esac`

/** Makes git read eosa's GitHub address from the repository `path`, over its file transport. */
const eosaAt = (path) => ({
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: `url.file://${path}.insteadOf`,
  GIT_CONFIG_VALUE_0: "https://github.com/ntts9990/eosa.git",
})

test("the guide builds wheels only from an eosa commit on main with the changelog section and a containing contract copy", async () => {
  await withHome(async (home) => {
    const eosa = join(home, "origin")
    const copyRoot = "fixtures/conformance/goppi-exchange-contract"
    const contractRel = `${copyRoot}/exchange-contract/contract.json`
    const pinsRel = `${copyRoot}/pins.json`
    const rawContract = await readFile(join(root, "fixtures/exchange-contract/contract.json"))
    const parsedContract = JSON.parse(rawContract)
    const sha = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`
    for (const relPath of Object.keys(parsedContract.files)) {
      await mkdir(dirname(join(eosa, copyRoot, relPath)), { recursive: true })
      await cp(join(root, "fixtures", relPath), join(eosa, copyRoot, relPath))
    }
    await mkdir(dirname(join(eosa, contractRel)), { recursive: true })
    await writeFile(join(eosa, contractRel), rawContract)
    await writeFile(
      join(eosa, pinsRel),
      `${JSON.stringify(
        {
          schema: "eosa.goppi_exchange_contract_pins.v1",
          source_commit: "a".repeat(40),
          contract_version: parsedContract.contract_version,
          contract_sha256: sha(rawContract),
        },
        null,
        2,
      )}\n`,
    )
    await writeFile(join(eosa, "CHANGELOG.md"), "## 0.0.7\n")
    // goppi at the gate's commit has the contract; its working folder has another file.
    const goppi = join(home, "goppi")
    const own = join(goppi, "fixtures/exchange-contract/contract.json")
    await mkdir(dirname(own), { recursive: true })
    await cp(join(root, "fixtures/exchange-contract/contract.json"), own)
    await mkdir(join(goppi, "scripts"), { recursive: true })
    for (const scriptName of ["exchange-contract.mjs", "direct-run.mjs"])
      await cp(join(root, "scripts", scriptName), join(goppi, "scripts", scriptName))
    const gateCommit = await git(
      home,
      goppi,
      "git init --quiet && git add . && git commit --quiet -m G && git rev-parse HEAD",
    )
    await writeFile(own, "{}\n")
    const bumpedContract = structuredClone(parsedContract)
    bumpedContract.contract_version = "2.0.0"
    const bumpedRaw = Buffer.from(`${JSON.stringify(bumpedContract, null, 2)}\n`)
    const bumpedPins = JSON.stringify(
      {
        schema: "eosa.goppi_exchange_contract_pins.v1",
        source_commit: "a".repeat(40),
        contract_version: "2.0.0",
        contract_sha256: sha(bumpedRaw),
      },
      null,
      2,
    )
    const commits = await git(
      home,
      eosa,
      `git init --quiet --initial-branch=main && git add . && git commit --quiet -m base
git switch --quiet -c tested && git commit --quiet --allow-empty -m tested && git rev-parse HEAD
git switch --quiet main && git merge --quiet --no-ff -m merged tested
echo >> ${contractRel} && git commit --quiet -a -m changed && git rev-parse HEAD
git rm --quiet ${contractRel} && git commit --quiet -m missing && git rev-parse HEAD
git checkout --quiet tested -- ${contractRel} && echo '## Unreleased' > CHANGELOG.md && git commit --quiet -a -m unlisted && git rev-parse HEAD
git checkout --quiet tested -- CHANGELOG.md && git commit --quiet -m restored && git rev-parse HEAD
git switch --quiet -c squashed && git commit --quiet --allow-empty -m squashed && git rev-parse HEAD
git switch --quiet -c deleted main && git commit --quiet --allow-empty -m deleted && git rev-parse HEAD
git switch --quiet main && git branch --quiet -D deleted`,
    )
    await writeFile(join(eosa, contractRel), bumpedRaw)
    await writeFile(join(eosa, pinsRel), `${bumpedPins}\n`)
    const newerValid = await git(
      home,
      eosa,
      "git commit --quiet -a -m newer-valid && git rev-parse HEAD",
    )
    const [tested, changed, missing, unlisted, tip, squashed, deleted] = commits.split("\n")
    const [values, build] = pairBlocks
    for (const [name, gate, reason, goppiCommit = gateCommit] of [
      ["a commit before the tip of main", tested],
      ["the tip of main", tip],
      ["a newer eosa contract that still contains goppi's contract", newerValid],
      [
        "a squashed pull request with its branch",
        squashed,
        /stop: eosa main does not contain the gate eosa commit/,
      ],
      ["a squashed pull request without its branch", deleted, /^fatal: /m],
      ["no changelog section", unlisted, /pypi_release: CHANGELOG\.md has no section for 0\.0\.7/],
      ["another contract", changed, /not pins\.json's/],
      ["no contract", missing, /contract\.json: missing/],
      ["no gate commit", "", /Use the gate eosa commit/],
      [
        "a goppi commit that git cannot read",
        tested,
        /cannot read fixtures\/exchange-contract\/contract\.json at commit/,
        "e".repeat(40),
      ],
      ["no goppi commit", tested, /Use the gate commit/, ""],
    ]) {
      const work = join(home, name.replaceAll(" ", "-"))
      await mkdir(work)
      const result = await runBlock(`${values}${build}`, {
        cwd: goppi,
        home: work,
        // uv writes the wheel into --out-dir, its last argument.
        // macOS's `mktemp -d` prefers the user's temporary folder to TMPDIR, so it gets a template.
        tools: {
          mktemp: 'exec /usr/bin/mktemp -d "$TMPDIR/pair.XXXXXXXX"',
          uv: 'for out; do :; done; mkdir -p "$out" && : > "$out/eosa.whl"',
          python3: PYPI_RELEASE,
        },
        env: {
          GOPPI_RELEASE_EOSA_COMMIT: gate,
          GOPPI_RELEASE_GATE_COMMIT: goppiCommit,
          ...eosaAt(eosa),
        },
      })
      const files = await readdir(work, { recursive: true })
      const built = files.some((path) => /\.whl$/.test(path))
      assert.equal(built, reason === undefined, `${name}: ${result.stderr}`)
      if (reason === undefined) {
        assert.equal(result.status, 0, `${name}: ${result.stderr}`)
        assert.match(result.stdout, /^0\.0\.7\nExchange contract .*\nhashes\n$/m, name)
        const clone = join(
          work,
          files.find((path) => /^pair\.\w+$/.test(path)),
          "eosa",
        )
        assert.equal(await git(home, clone, "git rev-parse HEAD"), gate, name)
      } else {
        assert.notEqual(result.status, 0, name)
        assert.match(`${result.stdout}${result.stderr}`, reason, name)
      }
    }
  })
})

/**
 * eosa repositories whose tag v0.0.6 is on the gate's commit or not: [name, path, on it]. `gate` is
 * that commit.
 */
async function eosaTags(home) {
  const eosa = join(home, "eosa")
  await mkdir(eosa)
  const gate = await git(
    home,
    eosa,
    `git init --quiet --initial-branch=main && git commit --quiet --allow-empty -m tested
git rev-parse HEAD && git commit --quiet --allow-empty -m later
for name in light annotated later later-annotated none; do git clone --quiet --bare . ../eosa-$name; done
git -C ../eosa-light tag v0.0.6 main~1
git -C ../eosa-annotated tag --annotate -m eosa v0.0.6 main~1
git -C ../eosa-later tag v0.0.6 main
git -C ../eosa-later-annotated tag --annotate -m eosa v0.0.6 main`,
  )
  const cases = [
    ["light", true],
    ["annotated", true],
    ["later", false],
    ["later-annotated", false],
    ["none", false],
    ["unreadable", false],
  ].map(([name, same]) => [name, join(home, `eosa-${name}`), same])
  return { gate, cases }
}

test("the guide's check before the PyPI approval passes only for an eosa tag on the gate's commit", async () => {
  await withHome(async (home) => {
    const { gate, cases } = await eosaTags(home)
    for (const [name, path, same] of cases) {
      const result = await runBlock(`GOPPI_PAIR_VERSION=0.0.6\n${pairBlocks[3]}`, {
        cwd: home,
        home,
        tools: {},
        env: { GOPPI_RELEASE_EOSA_COMMIT: gate, ...eosaAt(path) },
      })
      assert.deepEqual(
        [result.status, result.stdout],
        same ? [0, "the eosa tag is on the gate eosa commit\n"] : [1, ""],
        name,
      )
      const stop =
        /^stop: eosa tag v0\.0\.6 is not on the gate eosa commit, or it could not be read$/m
      assert.equal(stop.test(result.stderr), !same, `${name}: ${result.stderr}`)
    }
  })
})

test("the guide pushes the goppi tag only after the eosa tag, the pairs and the tag message pass", async () => {
  const push = releaseBlocks.filter((block) => block.includes("git push"))
  assert.equal(push.length, 1)
  await withHome(async (home) => {
    const { gate: eosa, cases } = await eosaTags(home)
    const sha256 = "a".repeat(64)
    const tarball = join(home, "goppi.tgz")
    await writeFile(join(home, "message"), "goppi 0.0.6\n")
    const calls = join(home, "calls")
    // The eosa tag check and the pair check exit as told; the tag's reader answers `message`.
    const node = (eosaTag, pairs, message) => `echo "$2" >> ${calls}
case "$*" in
"scripts/release-workflow.mjs eosa-tag --eosa-commit ${eosa}") exit ${eosaTag} ;;
"scripts/check-published-pair.mjs release --tag v0.0.6 --eosa-ref ${eosa} --goppi-sha256 ${sha256} --goppi-tarball ${tarball}") exit ${pairs} ;;
"scripts/release-workflow.mjs tag --tag v0.0.6 --notes "*) echo '${JSON.stringify(message)}' ;;
*) exit 9 ;;
esac`
    const tags = (cwd) => git(home, cwd, "git tag --list")
    const [light] = cases
    const all = ["eosa-tag", "release", "tag"]
    const right = { sha256, eosa_commit: eosa }
    for (const [name, path, eosaTag, pairs, called, message = right] of [
      ...cases.map(([name, path, same]) => [name, path, 0, 0, same ? all : []]),
      ["eosa-tag fails", light[1], 1, 0, all.slice(0, 1)],
      ["a pair fails", light[1], 0, 1, all.slice(0, 2)],
      ["another SHA-256", light[1], 0, 0, all, { ...right, sha256: "b".repeat(64) }],
      ["another eosa commit", light[1], 0, 0, all, { ...right, eosa_commit: "b".repeat(40) }],
    ]) {
      const work = await mkdtemp(join(home, "run-"))
      const goppi = join(work, "goppi")
      const remote = join(work, "remote.git")
      await mkdir(goppi)
      const commit = await git(
        home,
        goppi,
        `git init --quiet && git commit --quiet --allow-empty -m P && git init --quiet --bare ${remote}
git rev-parse HEAD`,
      )
      await writeFile(calls, "")
      const result = await runBlock(push[0], {
        cwd: goppi,
        home: work,
        // As above: macOS's `mktemp` would leave its file outside `work`.
        tools: {
          mktemp: 'exec /usr/bin/mktemp "$TMPDIR/pair.XXXXXXXX"',
          node: node(eosaTag, pairs, message),
        },
        env: {
          GOPPI_RELEASE_TAG_MESSAGE: join(home, "message"),
          GOPPI_RELEASE_TAG: "v0.0.6",
          GOPPI_RELEASE_COMMIT: commit,
          GOPPI_RELEASE_GATE_SHA256: sha256,
          GOPPI_RELEASE_EOSA_COMMIT: eosa,
          GOPPI_RELEASE_TARBALL: tarball,
          GOPPI_RELEASE_PUBLIC_REMOTE: remote,
          ...eosaAt(path),
        },
      })
      const pushed = called === all && message === right
      assert.equal(result.status, pushed ? 0 : 1, `${name}: ${result.stderr}`)
      assert.deepEqual((await readFile(calls, "utf8")).split("\n").filter(Boolean), called, name)
      assert.equal(/^stop: eosa tag v0\.0\.6 /m.test(result.stderr), called.length === 0, name)
      assert.equal(/^stop: the tag message /m.test(result.stderr), message !== right, name)
      // The reader needs the tag, so a wrong message leaves it on this computer.
      const local = called === all ? "v0.0.6" : ""
      assert.deepEqual([await tags(remote), await tags(goppi)], [pushed ? local : "", local], name)
    }
  })
})

test("the gate guides say what a default pair does not show, in both copies", async () => {
  const overlay = ["release", "public-snapshot", "overlay", ""].join("/")
  for (const [name, title, next] of [
    ["RELEASE_GATE.md", "### Installed pair check", "### eosa pin"],
    ["RELEASE_GATE.ko.md", "### 설치된 짝 검사", "### eosa 고정값"],
  ]) {
    const path = `docs/release/${name}`
    const guide = section(await read(path), title, next)
    assert.match(guide.slice(guide.lastIndexOf("####")), /v1[\s\S]*`goppi run export-paired`/, name)
    // The public copy of the guide has the same section.
    const copy = await read(`${overlay}${path}`).catch(() => read(path))
    assert.equal(section(copy, title, next), guide, name)
  }
})
