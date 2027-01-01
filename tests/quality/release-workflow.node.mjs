import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { mock, test } from "node:test"
import { gzipSync } from "node:zlib"
import { EOSA_PIN } from "../../scripts/release-gate.mjs"
import {
  acceptance,
  channelOf,
  checkEosaTag,
  compareWithReleaseBranch,
  expectedPackSha256,
  GH_API_TIMEOUT_MS,
  ghCommand,
  githubRelease,
  jobSummaryLine,
  main,
  olderRelease,
  pack,
  parseArguments,
  parseTagMessage,
  publicationAction,
  publish,
  READ_BACK_ATTEMPTS,
  READ_BACK_DELAY_MS,
  READ_BACK_TIMEOUT_MS,
  REGISTRY_READ_TIMEOUT_MS,
  RELEASE_PAIRS,
  ReleaseError,
  readBack,
  readReleaseTag,
  registrySha256,
  registryTarball,
  releaseActions,
  releasePairs,
  resultLine,
  runContext,
  summaryHeader,
  supportsTrustedPublishing,
} from "../../scripts/release-workflow.mjs"
import { assertPairWorkflow, assertReleaseWorkflow, workflowJobs } from "./ci-workflow.mjs"

const read = (path) => readFile(new URL(`../../${path}`, import.meta.url), "utf8")
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")
const A = "a".repeat(64)
const B = "b".repeat(64)
const E = "e".repeat(40)

// The message of the v0.0.2 tag, the first release, which already named its tarball this way, with
// the eosa commit line that releases from 0.0.6 on also need.
const RELEASED = `goppi 0.0.2

Package: @ntts9990/goppi 0.0.2 (ntts9990-goppi-0.0.2.tgz)
Tarball SHA-256: 4be9ced74fa640273e2d0a1a7f5bb6b4aa80af3cceee61ae54a66c6ba25ff499
Snapshot tree digest: sha256:076f4e7ca8994fa04cc4fd764aa6ee1446450599b11d26d9dfec906d327c9aec

Companion release: eosa 0.0.2 and eosa-core 0.0.2 on PyPI.
eosa commit: b4557d79b9ab92331a17b34253f763ba0e0ffad7
`

test("the tag message gives the Release title, the tarball SHA-256, the eosa commit and the notes", () => {
  assert.deepEqual(parseTagMessage(RELEASED), {
    title: "goppi 0.0.2",
    sha256: "4be9ced74fa640273e2d0a1a7f5bb6b4aa80af3cceee61ae54a66c6ba25ff499",
    eosaCommit: "b4557d79b9ab92331a17b34253f763ba0e0ffad7",
    notes: RELEASED,
  })
  // A signature after the message is not part of the notes; trailing blank lines are dropped.
  const signed = `${RELEASED}\n\n-----BEGIN SSH SIGNATURE-----\nU1NIU0lH\n-----END SSH SIGNATURE-----\n`
  assert.deepEqual(parseTagMessage(signed), parseTagMessage(RELEASED))
})

for (const [name, message, reason] of [
  ["no SHA-256 line", "goppi 0.0.3\n\nNotes.\n", /has no `Tarball SHA-256: /],
  ["an empty message", "", /no title/],
  ["a blank first line", `\nTarball SHA-256: ${A}\n`, /no title/],
  [
    "two SHA-256 lines",
    `goppi 0.0.3\nTarball SHA-256: ${A}\nTarball SHA-256: ${A}\n`,
    /on 2 lines \(2, 3\)/,
  ],
  ["uppercase hex", `goppi 0.0.3\nTarball SHA-256: ${A.toUpperCase()}\n`, /line 2 .* is not/],
  ["a short digest", `goppi 0.0.3\nTarball SHA-256: ${A.slice(1)}\n`, /line 2 .* is not/],
  ["a trailing space", `goppi 0.0.3\nTarball SHA-256: ${A} \n`, /line 2 .* is not/],
  ["an indented line", `goppi 0.0.3\n  Tarball SHA-256: ${A}\n`, /line 2 .* is not/],
  ["another spelling", `goppi 0.0.3\nTarball SHA256: ${A}\n`, /line 2 .* is not/],
  ["a lowercase label", `goppi 0.0.3\ntarball sha-256: ${A}\n`, /line 2 .* is not/],
  ["a sha256: prefix", `goppi 0.0.3\nTarball SHA-256: sha256:${A}\n`, /line 2 .* is not/],
  [
    "a second, misspelled line",
    `goppi 0.0.3\nTarball SHA-256: ${A}\nTarball sha256 ${B}\n`,
    /on 2 lines/,
  ],
  ["no eosa commit line", `goppi 0.0.6\nTarball SHA-256: ${A}\n`, /has no `eosa commit: /],
  [
    "a short eosa commit",
    `goppi 0.0.6\nTarball SHA-256: ${A}\neosa commit: ${E.slice(1)}\n`,
    /line 3 .* is not `eosa commit: ` followed by 40 lowercase hex digits/,
  ],
  [
    "text after the eosa commit",
    `goppi 0.0.6\nTarball SHA-256: ${A}\neosa commit: ${E} (main)\n`,
    /line 3 .* is not/,
  ],
  [
    "a 41st digit in the eosa commit",
    `goppi 0.0.6\nTarball SHA-256: ${A}\neosa commit: ${E}0\n`,
    /line 3 .* is not/,
  ],
  ["an eosa branch", `goppi 0.0.6\nTarball SHA-256: ${A}\neosa commit: main\n`, /line 3 .* is not/],
  [
    "two eosa commits",
    `goppi 0.0.6\nTarball SHA-256: ${A}\neosa commit: ${E}\nEosa commit: ${"f".repeat(40)}\n`,
    /names the eosa commit on 2 lines \(3, 4\)/,
  ],
])
  test(`the tag message is refused with ${name}`, () => {
    assert.throws(
      () => parseTagMessage(message),
      (error) => {
        assert.ok(error instanceof ReleaseError)
        assert.match(error.message, reason)
        return true
      },
    )
  })

async function withDir(body) {
  const dir = await mkdtemp(join(tmpdir(), "goppi-release-workflow-"))
  try {
    return await body(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** A Git checkout of a package at `version`, with one commit. */
async function checkout(dir, version) {
  const git = (...args) =>
    execFileSync("git", ["-C", dir, ...args], { stdio: ["ignore", "pipe", "ignore"] })
  git("init", "--quiet")
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "x", version }))
  git("add", "--all")
  const author = ["-c", "user.name=t", "-c", "user.email=t@example.com"]
  git(...author, "commit", "--quiet", "-m", "x")
  return {
    git,
    tag: (name, message, ...rest) =>
      git(...author, "tag", ...(message === undefined ? [] : ["-a", "-m", message]), name, ...rest),
    commit: () => git(...author, "commit", "--quiet", "--allow-empty", "-m", "y"),
  }
}

/** GitHub's comparison of main with a commit, as compareWithReleaseBranch answers it. */
const onMain =
  (status = "behind", seen = []) =>
  (commit) => {
    seen.push(commit)
    return status
  }

test("the release tag must be annotated, match package.json and name the checked-out commit", async () => {
  await withDir(async (dir) => {
    const repo = await checkout(dir, "0.0.3")
    repo.tag("v0.0.3", `goppi 0.0.3\n\nTarball SHA-256: ${A}\neosa commit: ${E}`)
    const head = repo.git("rev-parse", "HEAD").toString().trim()
    const seen = []
    assert.deepEqual(await readReleaseTag("v0.0.3", dir, { compare: onMain("behind", seen) }), {
      tag: "v0.0.3",
      commit: head,
      title: "goppi 0.0.3",
      sha256: A,
      eosaCommit: E,
      notes: `goppi 0.0.3\n\nTarball SHA-256: ${A}\neosa commit: ${E}\n`,
    })
    assert.deepEqual(seen, [head])
    assert.equal(
      (await readReleaseTag("v0.0.3", dir, { compare: onMain("identical") })).commit,
      head,
    )
    // A commit main does not contain, such as one only on another branch, is never released.
    for (const status of ["ahead", "diverged"])
      await assert.rejects(
        readReleaseTag("v0.0.3", dir, { compare: onMain(status) }),
        new RegExp(
          `names ${head}, which main does not contain \\(GitHub compares it as "${status}"\\)`,
        ),
      )
    await assert.rejects(
      readReleaseTag("v0.0.3", dir, {
        compare: () => {
          throw new ReleaseError("gh api failed: HTTP 404")
        },
      }),
      /HTTP 404/,
    )
    await assert.rejects(
      readReleaseTag("v0.0.4", dir),
      /does not match package\.json version 0\.0\.3/,
    )
    await assert.rejects(readReleaseTag("0.0.3", dir), /is not a release tag/)
    repo.commit()
    await assert.rejects(
      readReleaseTag("v0.0.3", dir, { compare: onMain() }),
      new RegExp(`names ${head}, but the checkout is`),
    )
  })
  await withDir(async (dir) => {
    const repo = await checkout(dir, "0.0.3")
    repo.tag("v0.0.3")
    await assert.rejects(readReleaseTag("v0.0.3", dir), /is a lightweight tag/)
  })
  await withDir(async (dir) => {
    const repo = await checkout(dir, "0.0.3")
    repo.tag("v0.0.3", "goppi 0.0.3\n\nNo digest here.")
    await assert.rejects(readReleaseTag("v0.0.3", dir), /has no `Tarball SHA-256: /)
  })
  await withDir(async (dir) => {
    await checkout(dir, "0.0.3")
    await assert.rejects(readReleaseTag("v0.0.3", dir), ReleaseError)
  })
})

test("GitHub compares main with the tagged commit", () => {
  const calls = []
  const gh =
    (status, stdout, stderr = "") =>
    (args) => {
      calls.push(args)
      return { status, stdout, stderr }
    }
  assert.equal(
    compareWithReleaseBranch("c0ffee", { repository: "owner/repo", gh: gh(0, "behind\n") }),
    "behind",
  )
  assert.deepEqual(calls[0], ["api", "repos/owner/repo/compare/main...c0ffee", "--jq", ".status"])
  assert.throws(
    () =>
      compareWithReleaseBranch("c0ffee", { repository: "owner/repo", gh: gh(1, "", "HTTP 404") }),
    {
      message:
        "cannot confirm that main of owner/repo contains c0ffee; the branch or the commit may not exist: gh api repos/owner/repo/compare/main...c0ffee failed: HTTP 404",
    },
  )
  // The same reasons as for the eosa tag, with the words of this comparison.
  assert.throws(
    () =>
      compareWithReleaseBranch("c0ffee", {
        repository: "owner/repo",
        gh: gh(1, "", "gh: Not Found (HTTP 404)\n"),
      }),
    /contains c0ffee; the branch or the commit may not exist: gh api .* failed: gh: Not Found \(HTTP 404\)$/,
  )
  for (const status of ["identical", "ahead", "diverged"])
    assert.equal(
      compareWithReleaseBranch("c0ffee", { repository: "owner/repo", gh: gh(0, `${status}\n`) }),
      status,
    )
  // An answer of no known form does not say that main lacks the commit.
  for (const answer of ["", "null", "behind 0", "ahead\nbehind"])
    assert.throws(
      () =>
        compareWithReleaseBranch("c0ffee", { repository: "owner/repo", gh: gh(0, `${answer}\n`) }),
      {
        name: "Error",
        message: `cannot confirm that main of owner/repo contains c0ffee; GitHub gave an answer of no known form: ${JSON.stringify(answer)}`,
      },
    )
  assert.throws(
    () =>
      compareWithReleaseBranch("c0ffee", { repository: "owner/repo", gh: gh(0, "ghs_abc123\n") }),
    /no known form: "\*\*\*"$/,
  )
  assert.throws(
    () => compareWithReleaseBranch("c0ffee", { repository: "", gh: gh(0, "behind") }),
    /GITHUB_REPOSITORY is not set/,
  )
})

const UNREACHABLE = "GitHub could not be reached; check the network connection"
const LOGIN = "GitHub did not accept the login: gh has no token, or the token is wrong or expired"
const spawnError = (code) => Object.assign(new Error(`spawnSync gh ${code}`), { code })
/**
 * [what gh returned, the reason, the text after `failed:`]. The texts of gh 2.106.1 are real ones,
 * except those of 403, 422, 429 and 5xx.
 */
const GH_FAILURES = [
  [
    { status: 1, stderr: "gh: Not Found (HTTP 404)\n" },
    "the tag or the commit may not exist",
    "gh: Not Found (HTTP 404)",
  ],
  [
    { status: 1, stderr: "gh: Bad credentials (HTTP 401)\n" },
    LOGIN,
    "gh: Bad credentials (HTTP 401)",
  ],
  [
    {
      status: 4,
      stderr: "To get started with GitHub CLI, please run:  gh auth login\nAlternatively, x.\n",
    },
    LOGIN,
    "To get started with GitHub CLI, please run:  gh auth login Alternatively, x.",
  ],
  [
    { status: 1, stderr: "gh: Resource not accessible by integration (HTTP 403)\n" },
    "GitHub refused the permission: the token may not read this repository",
    "gh: Resource not accessible by integration (HTTP 403)",
  ],
  ...[
    "gh: API rate limit exceeded for installation ID 1. (HTTP 403)",
    "gh: Too Many Requests (HTTP 429)",
  ].map((stderr) => [
    { status: 1, stderr },
    "GitHub refused the read because of its rate limit; wait before the next try",
    stderr,
  ]),
  [
    {
      status: 1,
      stderr:
        "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com\n",
    },
    UNREACHABLE,
    "error connecting to api.github.com check your internet connection or https://githubstatus.com",
  ],
  ...[
    "proxyconnect tcp: dial tcp 127.0.0.1:9: connect: connection refused",
    "read tcp 10.0.0.1:1->10.0.0.2:443: read: connection reset by peer",
    "net/http: TLS handshake timeout",
    "unexpected EOF",
    "tls: failed to verify certificate: x",
    "x509: certificate signed by unknown authority",
    "dial tcp: lookup api.github.com: i/o timeout",
    "context deadline exceeded",
    "http2: client connection lost",
    "http2: server sent GOAWAY and closed the connection",
    "write: broken pipe",
    "read tcp 10.0.0.1:1->10.0.0.2:443: read: connection timed out",
    "read tcp 10.0.0.1:1->10.0.0.2:443: read: operation timed out",
    "net/http: request canceled (Client.Timeout exceeded while awaiting headers)",
  ].map((text) => [
    { status: 1, stderr: `Get "https://x": ${text}` },
    UNREACHABLE,
    `Get "https://x": ${text}`,
  ]),
  [
    { status: -1, error: spawnError("ENOENT") },
    "the GitHub CLI (gh) is not installed or not on PATH",
    "spawnSync gh ENOENT",
  ],
  [
    { status: -1, error: spawnError("ETIMEDOUT"), signal: "SIGKILL" },
    "gh did not answer within 60 seconds and was stopped",
    "spawnSync gh ETIMEDOUT",
  ],
  ...["gh: Server Error (HTTP 500)", "gh: HTTP 502", "gh: Service Unavailable (HTTP 503)"].map(
    (stderr) => [{ status: 1, stderr }, "GitHub had an error on its side; try again later", stderr],
  ),
  // A failure of no known kind is called that, and still has a text.
  [
    { status: 1, stderr: "gh: Validation Failed (HTTP 422)" },
    "the reason is unknown",
    "gh: Validation Failed (HTTP 422)",
  ],
  [{ status: 1 }, "the reason is unknown", "it exited 1 and printed no reason"],
  [{ status: -1, signal: "SIGTERM" }, "the reason is unknown", "it was ended by SIGTERM"],
  [
    { status: -1, error: spawnError("EACCES"), stderr: "half a line" },
    "the reason is unknown",
    "spawnSync gh EACCES: half a line",
  ],
]

const INVALID_TAG_COMPARISONS = [
  "identical 9",
  "ahead 0",
  "behind 9",
  "diverged 0",
  "ahead",
  "ahead -1",
  "ahead 1.0",
  "ahead 1.5",
  "ahead 9007199254740992",
  `ahead ${"9".repeat(400)}`,
]

test("the pinned eosa version's tag must contain the accepting commit and the tested commit", async () => {
  await withDir(async (dir) => {
    const contract = join(dir, "fixtures", "exchange-contract")
    await mkdir(contract, { recursive: true })
    for (const name of ["contract.json", "eosa-acceptance.json"])
      await writeFile(join(contract, name), await read(`fixtures/exchange-contract/${name}`))
    const { commit } = JSON.parse(await read("fixtures/exchange-contract/eosa-acceptance.json"))
    const tag = `v${EOSA_PIN.version}`
    const roles = [
      [commit, "which accepted the exchange contract"],
      [E, "which the release gate tested"],
    ]
    const calls = []
    const ahead = { status: 0, stdout: "ahead 3\n", stderr: "" }
    /** `answers` gives GitHub's answer for a commit; the tag is ahead of any other. */
    const check = (answers = {}, tested = E) =>
      checkEosaTag(tested, {
        cwd: dir,
        gh: (args, options) => {
          calls.push(args)
          assert.deepEqual(options, { timeoutMs: GH_API_TIMEOUT_MS })
          return answers[/compare\/([0-9a-f]+)\.\.\./.exec(args[1])[1]] ?? ahead
        },
      })
    const result = {
      eosa_tag: tag,
      accepted_commit: commit,
      accepted_ahead_by: 3,
      tested_commit: E,
      tested_ahead_by: 3,
    }
    assert.deepEqual(await check(), result)
    assert.deepEqual(
      calls,
      roles.map(([base]) => [
        "api",
        `repos/ntts9990/eosa/compare/${base}...refs/tags/${tag}`,
        "--jq",
        '"\\(.status) \\(.ahead_by)"',
      ]),
    )
    assert.deepEqual(await check({ [E]: { status: 0, stdout: "identical 0\n", stderr: "" } }), {
      ...result,
      tested_ahead_by: 0,
    })
    // Each comparison alone stops the release, whatever the other one found.
    for (const [base, role] of roles) {
      // The tag lacks the commit.
      for (const answer of ["behind 0", "diverged 2"])
        await assert.rejects(check({ [base]: { status: 0, stdout: `${answer}\n`, stderr: "" } }), {
          name: "Error",
          message: `eosa tag ${tag} does not contain ${base}, ${role} (GitHub compares it as ${JSON.stringify(answer)})`,
        })
      // An answer of no known form is not a pass, and it does not say that the commit is missing.
      for (const answer of [...INVALID_TAG_COMPARISONS, "ahead null", ""])
        await assert.rejects(check({ [base]: { status: 0, stdout: `${answer}\n`, stderr: "" } }), {
          name: "Error",
          message: `cannot confirm that eosa tag ${tag} contains ${base}, ${role}; GitHub gave an answer of no known form: ${JSON.stringify(answer)}`,
        })
      for (const [failure, reason, said] of GH_FAILURES)
        await assert.rejects(check({ [base]: { stdout: "", stderr: "", ...failure } }), (error) => {
          assert.ok(error instanceof ReleaseError)
          assert.equal(
            error.message,
            `cannot confirm that eosa tag ${tag} contains ${base}, ${role}; ${reason}: gh api repos/ntts9990/eosa/compare/${base}...refs/tags/${tag} failed: ${said}`,
          )
          return true
        })
    }
    // Without a usable commit or record, GitHub is not asked.
    calls.length = 0
    for (const value of [
      ...[null, "", "main", E.slice(1), E.toUpperCase(), `${E}\n`, `${E}/../x`],
      // A list of one commit reads as that commit in a regular expression.
      [E],
    ])
      await assert.rejects(check({}, value), /release gate tested is not 40 lowercase hex digits: /)
    // eosa accepted another contract than the one of this tree.
    const acceptancePath = join(contract, "eosa-acceptance.json")
    const recorded = JSON.parse(await readFile(acceptancePath, "utf8"))
    await writeFile(
      acceptancePath,
      JSON.stringify({ ...recorded, contract_sha256: "0".repeat(64) }),
    )
    await assert.rejects(check(), /eosa accepted contract 0{64}, not sha256:/)
    // The recorded commit in a list, and files that hold no JSON object.
    await writeFile(acceptancePath, JSON.stringify({ ...recorded, commit: [commit] }))
    await assert.rejects(check(), /commit must be 40 lowercase hex characters/)
    await writeFile(acceptancePath, JSON.stringify(recorded))
    const contractPath = join(contract, "contract.json")
    const bytes = await readFile(contractPath)
    for (const text of ["null", "[]", '"text"', "1"]) {
      await writeFile(contractPath, text)
      await assert.rejects(check(), {
        name: "Error",
        message: "fixtures/exchange-contract/contract.json is not a JSON object",
      })
    }
    await writeFile(contractPath, bytes)
    await rm(acceptancePath)
    await assert.rejects(check(), /cannot read fixtures\/exchange-contract\/eosa-acceptance\.json/)
    assert.deepEqual(calls, [])
  })
})

test("the eosa-tag command stops with the reason unless the tag contains both commits", async () => {
  await withDir(async (dir) => {
    const bin = join(dir, "bin")
    await mkdir(bin)
    // The answer for the tested commit; the tag is 3 commits ahead of any other.
    await writeFile(
      join(bin, "gh"),
      `#!/bin/sh\ncase "$2" in *${E}*) echo "$FAKE_GH_ANSWER" ;; *) echo "ahead 3" ;; esac\n`,
      { mode: 0o755 },
    )
    const summary = join(dir, "summary.md")
    const root = new URL("../../", import.meta.url).pathname
    const run = (answer, args = ["--eosa-commit", E]) =>
      spawnSync(process.execPath, ["scripts/release-workflow.mjs", "eosa-tag", ...args], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}${delimiter}${process.env.PATH}`,
          FAKE_GH_ANSWER: answer,
          GITHUB_STEP_SUMMARY: summary,
        },
      })
    const tag = `v${EOSA_PIN.version}`
    const passed = run("ahead 49")
    assert.equal(passed.status, 0, passed.stderr)
    const result = JSON.parse(passed.stdout)
    assert.equal(result.eosa_tag, tag)
    assert.equal(result.tested_ahead_by, 49)
    assert.equal(await readFile(summary, "utf8"), resultLine("eosa-tag", result))
    for (const [answer, args, reason] of [
      ...INVALID_TAG_COMPARISONS.map((answer) => [
        answer,
        undefined,
        `cannot confirm that eosa tag ${tag} contains ${E}, `,
      ]),
      ["behind 0", undefined, `eosa tag ${tag} does not contain ${E}, `],
      ["diverged 2", undefined, `eosa tag ${tag} does not contain ${E}, `],
      ["ahead 49", ["--eosa-commit", ""], "is not 40 lowercase hex digits"],
      ["ahead 49", [], "eosa-tag needs --eosa-commit"],
    ]) {
      const refused = run(answer, args)
      assert.equal(refused.status, 1, refused.stderr)
      assert.equal(refused.stdout, "")
      assert.ok(refused.stderr.includes(reason), refused.stderr)
    }
  })
})

/** Runs `body` with `value` for each environment variable, and restores them. */
async function withEnvironment(values, body) {
  const before = Object.keys(values).map((name) => [name, process.env[name]])
  Object.assign(process.env, values)
  try {
    return await body()
  } finally {
    for (const [name, value] of before)
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
  }
}

test("a gh that is missing, hangs or prints a token stops with a reason and no token", async () => {
  await withDir(async (dir) => {
    const token = "s3cret-token-value"
    const check = () => checkEosaTag(E, { cwd: new URL("../../", import.meta.url).pathname })
    const gh = (script) => writeFile(join(dir, "gh"), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
    await withEnvironment({ PATH: dir }, () =>
      assert.rejects(
        check(),
        /; the GitHub CLI \(gh\) is not installed or not on PATH: gh api \S+ failed: spawnSync gh ENOENT$/,
      ),
    )
    await withEnvironment(
      {
        PATH: `${dir}${delimiter}${process.env.PATH}`,
        GH_TOKEN: token,
        GITHUB_TOKEN: "other-value",
      },
      async () => {
        await gh(
          `echo "bad header: $GH_TOKEN ghp_abcDEF123 github_pat_11AB_cd http://user:pw@proxy.example:1 ghs_12_eyJhead.eyJbody.c2ln-x $GITHUB_TOKEN Authorization: Basic eDpzZWNyZXQ=" >&2; exit 1`,
        )
        await assert.rejects(check(), (error) => {
          assert.doesNotMatch(
            error.message,
            /s3cret|abcDEF123|11AB_cd|user:pw|eyJ|c2ln|other-value|eDpz/,
          )
          assert.match(
            error.message,
            /failed: bad header: \*\*\* \*\*\* \*\*\* http:\/\/\*\*\*@proxy\.example:1 \*\*\* \*\*\* Authorization: Basic \*\*\*$/,
          )
          return true
        })
        // Tokens that are not in the environment. A commit and npm's variables stay.
        await gh(
          `echo "npm_Ab12Cd34 https://x.example/a?token=q1.w-2&b=1#c https://x.example/?b=1&access_token=e3 npm_config_registry ${E} npm_config__authToken=s1x npm_config_//r.example/:_authToken=s2x npm_config__auth='s3x' _password = s4x NODE_AUTH_TOKEN=s5x npm_config_registry=https://r.example/" >&2; exit 1`,
        )
        await assert.rejects(check(), (error) => {
          assert.ok(
            error.message.endsWith(
              `failed: *** https://x.example/a?token=***&b=1#c https://x.example/?b=1&access_token=*** npm_config_registry ${E} npm_config__authToken=*** npm_config_//r.example/:_authToken=*** npm_config__auth='***' _password = *** NODE_AUTH_TOKEN=*** npm_config_registry=https://r.example/`,
            ),
            error.message,
          )
          return true
        })
        // The child of the shell keeps the output open, as a helper of gh could.
        await gh("sleep 20\necho late")
        const started = Date.now()
        const { status, error } = ghCommand(["api"], { timeoutMs: 200 })
        assert.deepEqual([status, error?.code], [-1, "ETIMEDOUT"])
        assert.ok(Date.now() - started < 10_000)
      },
    )
  })
})

test("a tag push must name the SHA-256; a dry run may leave it empty", () => {
  assert.equal(expectedPackSha256("push", A), A)
  assert.equal(expectedPackSha256("workflow_dispatch", A), A)
  assert.equal(expectedPackSha256("workflow_dispatch", ""), undefined)
  assert.equal(expectedPackSha256("workflow_dispatch"), undefined)
  assert.throws(() => expectedPackSha256("push", ""), /needs the tag message's tarball SHA-256/)
  assert.throws(() => expectedPackSha256("push"), /needs the tag message's tarball SHA-256/)
  assert.throws(() => expectedPackSha256("workflow_dispatch", "abc"), /not 64 lowercase hex/)
  assert.throws(() => expectedPackSha256("pull_request", A), /does not run on "pull_request"/)
})

test("the pack runs only from a clean checkout and must equal the expected SHA-256", async () => {
  await withDir(async (dir) => {
    await checkout(dir, "0.0.3")
    const destination = join(dir, "..", `${dir.split("/").at(-1)}-package`)
    const packs = []
    const packer = async (options) => {
      packs.push(options)
      return { name: "x-0.0.3.tgz", sha256: A }
    }
    try {
      assert.deepEqual(
        await pack({ event: "push", destination, expectedSha256: A, cwd: dir, packer }),
        {
          name: "x-0.0.3.tgz",
          package: "x-0.0.3.tgz",
          sha256: A,
        },
      )
      assert.deepEqual(packs, [{ cwd: dir, destination }])
      await assert.rejects(
        pack({ event: "push", destination, expectedSha256: B, cwd: dir, packer }),
        new RegExp(`with SHA-256 ${A}, but the tag names ${B}`),
      )
      assert.equal(
        (
          await pack({
            event: "workflow_dispatch",
            destination,
            expectedSha256: "",
            cwd: dir,
            packer,
          })
        ).sha256,
        A,
      )
      await assert.rejects(
        pack({ event: "push", destination, expectedSha256: "", cwd: dir, packer }),
        ReleaseError,
      )
      await writeFile(join(dir, "left-behind.txt"), "x")
      packs.length = 0
      await assert.rejects(
        pack({ event: "push", destination, expectedSha256: A, cwd: dir, packer }),
        /not clean before packing:\n\?\? left-behind\.txt/,
      )
      assert.deepEqual(packs, [])
    } finally {
      await rm(destination, { recursive: true, force: true })
    }
  })
})

test("the acceptance stages run one at a time and stop at the first failure", () => {
  const stages = [{ label: "native-a" }, { label: "native-b" }, { label: "docs" }]
  const ran = []
  const record =
    (failing = "") =>
    (label) => {
      ran.push(label)
      return label === failing ? 1 : 0
    }
  assert.deepEqual(acceptance({ stages, runStage: record() }), {
    stages: ["native-a", "native-b", "docs"],
  })
  assert.deepEqual(ran, ["native-a", "native-b", "docs"])
  ran.length = 0
  assert.throws(
    () => acceptance({ stages, runStage: record("native-b") }),
    /acceptance stage native-b exited 1/,
  )
  assert.deepEqual(ran, ["native-a", "native-b"])
  assert.throws(() => acceptance({ stages: [], runStage: () => 0 }), /lists no acceptance stages/)
  assert.throws(() => acceptance({ stages: [{ label: "a b" }], runStage: () => 0 }), /lists no/)
})

test("npm and channel rules", () => {
  for (const version of ["11.5.1", "11.5.2", "11.21.3", "12.0.0", "11.6.0-pre"])
    assert.ok(supportsTrustedPublishing(version), version)
  for (const version of ["11.5.0", "11.4.9", "10.99.99", "", "npm"])
    assert.ok(!supportsTrustedPublishing(version), version)
  assert.equal(channelOf("0.0.3"), "latest")
  assert.equal(channelOf("0.0.3-alpha.1"), "next")
})

test("npm is published once: absent publishes, the same bytes skip, other bytes stop", () => {
  assert.equal(publicationAction(A, undefined), "publish")
  assert.equal(publicationAction(A, A), "skip")
  assert.throws(
    () => publicationAction(A, B),
    /npm already has this version with SHA-256 b+, not a+/,
  )
})

/** A fetch that answers from a URL table, recording the URLs it was asked for. */
function fakeFetch(table) {
  const asked = []
  const fetch = async (url) => {
    asked.push(url)
    const answer = table[url]
    if (answer === undefined) return new Response("not found", { status: 404 })
    if (typeof answer === "number") return new Response("", { status: answer })
    return new Response(typeof answer === "string" ? answer : JSON.stringify(answer))
  }
  return { fetch, asked }
}

test("the registry is read for the version's tarball SHA-256", async () => {
  const url = "https://registry.example/@scope%2fx"
  const tgz = "https://registry.example/@scope/x/-/x-1.0.0.tgz"
  const options = (table) => ({ registry: "https://registry.example", ...fakeFetch(table) })
  assert.equal(await registrySha256("@scope/x", "1.0.0", options({})), undefined)
  assert.equal(
    await registrySha256("@scope/x", "1.0.0", options({ [url]: { versions: { "0.9.0": {} } } })),
    undefined,
  )
  const present = options({
    [url]: { versions: { "1.0.0": { dist: { tarball: tgz } } } },
    [tgz]: "bytes",
  })
  assert.equal(await registrySha256("@scope/x", "1.0.0", present), sha256("bytes"))
  assert.deepEqual(present.asked, [url, tgz])
  // The bytes come with the integrity npm recorded, for a caller that compares them.
  const recorded = options({
    [url]: { versions: { "1.0.0": { dist: { tarball: tgz, integrity: "sha512-x" } } } },
    [tgz]: "bytes",
  })
  assert.deepEqual(await registryTarball("@scope/x", "1.0.0", recorded), {
    bytes: Buffer.from("bytes"),
    integrity: "sha512-x",
  })
  await assert.rejects(
    registrySha256(
      "@scope/x",
      "1.0.0",
      options({ [url]: { versions: {}, time: { "1.0.0": "2026-01-01" } } }),
    ),
    /was removed; npm never accepts that version again/,
  )
  await assert.rejects(registrySha256("@scope/x", "1.0.0", options({ [url]: 503 })), /answered 503/)
  // Each read has a time limit, and a read that hangs says so.
  await assert.rejects(
    registrySha256("@scope/x", "1.0.0", {
      timeoutMs: 20,
      fetch: (_url, { signal }) =>
        new Promise((_done, fail) => {
          const open = setTimeout(() => {}, 10_000)
          signal.addEventListener("abort", () => {
            clearTimeout(open)
            fail(signal.reason)
          })
        }),
    }),
    /^Error: GET \S+ failed: The operation was aborted due to timeout$/,
  )
  await assert.rejects(
    registrySha256(
      "@scope/x",
      "1.0.0",
      options({ [url]: { versions: { "1.0.0": { dist: { tarball: tgz } } } }, [tgz]: 500 }),
    ),
    /answered 500/,
  )
})

/** A gzipped tar archive holding only package/package.json. */
function tarball(version, name = "@ntts9990/goppi") {
  const body = Buffer.from(JSON.stringify({ name, version }))
  const header = Buffer.alloc(512)
  header.write("package/package.json", 0)
  header.write("0000644\0", 100)
  header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124)
  header.write("0", 156)
  header.write("ustar\u000000", 257)
  const padding = Buffer.alloc((512 - (body.length % 512)) % 512)
  return gzipSync(Buffer.concat([header, body, padding, Buffer.alloc(1024)]))
}

async function withTarball(version, body) {
  return withDir(async (dir) => {
    const file = join(dir, `ntts9990-goppi-${version}.tgz`)
    const bytes = tarball(version)
    await writeFile(file, bytes)
    return body({ file, sha: sha256(bytes), dir })
  })
}

/** publish() with a scripted registry: each read returns the next answer, the last one repeats. */
function publishWith({ reads, npmVersion = "11.21.3", status = 0 }) {
  const calls = { npm: [], reads: 0, sleeps: 0 }
  return {
    calls,
    options: {
      npm: (args) => {
        calls.npm.push(args)
        return { status }
      },
      npmVersion: () => npmVersion,
      readRegistry: async (name, version) => {
        calls.registry = `${name}@${version}`
        return reads[Math.min(calls.reads++, reads.length - 1)]
      },
      sleep: async () => {
        calls.sleeps += 1
      },
      readBackAttempts: 3,
    },
  }
}

test("publish sends unpublished bytes once and reads them back", async () => {
  await withTarball("0.0.3", async ({ file, sha }) => {
    const { calls, options } = publishWith({ reads: [undefined, undefined, sha] })
    const result = await publish({ tarball: file, expectedSha256: sha, tag: "v0.0.3", ...options })
    assert.deepEqual(calls.npm, [["publish", file, "--access", "public", "--tag", "latest"]])
    assert.equal(calls.registry, "@ntts9990/goppi@0.0.3")
    assert.equal(calls.sleeps, 1)
    assert.deepEqual(result, {
      name: "@ntts9990/goppi",
      version: "0.0.3",
      channel: "latest",
      sha256: sha,
      npm: "publish",
      dry_run: false,
      registry_sha256: sha,
    })
  })
})

test("publish skips bytes npm already has, so a re-run is safe", async () => {
  await withTarball("0.0.3", async ({ file, sha }) => {
    const { calls, options } = publishWith({ reads: [sha] })
    const result = await publish({ tarball: file, expectedSha256: sha, tag: "v0.0.3", ...options })
    assert.deepEqual(calls.npm, [])
    assert.equal(result.npm, "skip")
    assert.equal(result.registry_sha256, sha)
  })
})

test("accepted publication can wait, time out, and resume without another npm command", async () => {
  await withTarball("0.0.3", async ({ file, sha }) => {
    const submitted = publishWith({ reads: [undefined] })
    const result = await publish({
      tarball: file,
      expectedSha256: sha,
      tag: "v0.0.3",
      submitOnly: true,
      ...submitted.options,
    })
    assert.equal(result.npm, "publish")
    assert.equal(result.registry_sha256, undefined)
    assert.equal(submitted.calls.npm.length, 1)
    assert.equal(submitted.calls.reads, 1)

    const waiting = publishWith({ reads: [undefined] })
    await assert.rejects(
      readBack({ tarball: file, expectedSha256: sha, tag: "v0.0.3", ...waiting.options }),
      /did not serve .* after 3 reads/,
    )
    assert.equal(waiting.calls.reads, 3)
    assert.deepEqual(waiting.calls.npm, [])

    const recovered = publishWith({ reads: [undefined, sha] })
    assert.equal(
      (await readBack({ tarball: file, expectedSha256: sha, tag: "v0.0.3", ...recovered.options }))
        .registry_sha256,
      sha,
    )
    assert.deepEqual(recovered.calls.npm, [])
    assert.equal(submitted.calls.npm.length, 1)
  })
})

test("the read-back command checks synthetic registry tarball bytes before succeeding", async () => {
  await withTarball("0.0.3", async ({ file, sha }) => {
    const bytes = await readFile(file)
    const metadata = "https://registry.npmjs.org/@ntts9990%2fgoppi"
    const tarballUrl = "https://registry.example/goppi-0.0.3.tgz"
    const originalFetch = globalThis.fetch
    let served = bytes
    const asked = []
    globalThis.fetch = async (url) => {
      asked.push(url)
      return new Response(
        url === metadata
          ? JSON.stringify({ versions: { "0.0.3": { dist: { tarball: tarballUrl } } } })
          : served,
      )
    }
    try {
      const args = ["read-back", "--tarball", file, "--expected-sha256", sha, "--tag", "v0.0.3"]
      assert.equal((await main(args)).registry_sha256, sha)
      assert.deepEqual(asked, [metadata, tarballUrl])
      served = Buffer.from("other bytes")
      await assert.rejects(main(args), /npm serves .* not the verified/)
      assert.equal(asked.length, 4)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

/**
 * An npm that lists only 0.0.2 for `reads` reads and then answers `later`, on a clock that only
 * sleep() moves. readBack() keeps its own limits, so these tests cover the real ones.
 */
function lateNpm({ reads, later }) {
  const document = "https://registry.npmjs.org/@ntts9990%2fgoppi"
  const clock = { reads: 0, ms: 0 }
  const fetch = async (url) => {
    if (url !== document) return new Response(later.bytes)
    clock.reads += 1
    const listed = ["0.0.2", ...(clock.reads > reads ? later.versions : [])]
    const versions = listed.map((v) => [v, { dist: { tarball: `https://registry.example/${v}` } }])
    return new Response(JSON.stringify({ versions: Object.fromEntries(versions) }))
  }
  return {
    clock,
    options: {
      readRegistry: (name, version, options = {}) =>
        registrySha256(name, version, { ...options, fetch }),
      now: () => clock.ms,
      sleep: async (ms) => {
        clock.ms += ms
      },
    },
  }
}

test("the read-back passes when npm serves the version later than the old limit of 30 reads", async () => {
  await withTarball("0.0.3", async ({ file, sha }) => {
    const bytes = await readFile(file)
    for (const reads of [30, READ_BACK_ATTEMPTS - 1]) {
      const { clock, options } = lateNpm({ reads, later: { versions: ["0.0.3"], bytes } })
      const result = await readBack({ tarball: file, expectedSha256: sha, ...options })
      assert.equal(result.registry_sha256, sha)
      // It stops at the first read that finds the version, always before the 20-minute deadline.
      assert.deepEqual(clock, { reads: reads + 1, ms: reads * READ_BACK_DELAY_MS })
      assert.ok(clock.ms < READ_BACK_TIMEOUT_MS)
    }
  })
})

test("the read-back stops within 20 minutes when npm never serves the version", async () => {
  await withTarball("0.0.3", async ({ file, sha }) => {
    // Nothing new, or only another version, which is not the release.
    for (const versions of [[], ["0.0.4"]]) {
      const { clock, options } = lateNpm({ reads: 30, later: { versions } })
      await assert.rejects(readBack({ tarball: file, expectedSha256: sha, ...options }), {
        name: "Error",
        message: `npm did not serve @ntts9990/goppi@0.0.3 after ${READ_BACK_ATTEMPTS} reads`,
      })
      assert.deepEqual(clock, {
        reads: READ_BACK_ATTEMPTS,
        ms: (READ_BACK_ATTEMPTS - 1) * READ_BACK_DELAY_MS,
      })
      assert.ok(clock.ms < READ_BACK_TIMEOUT_MS)
    }
  })
})

test("the read-back refuses a late version with other bytes at once", async () => {
  await withTarball("0.0.3", async ({ file, sha }) => {
    // Another version's package under this version's name, and bytes that are not a package.
    for (const other of [tarball("0.0.4"), Buffer.from("other bytes")]) {
      const { clock, options } = lateNpm({
        reads: 30,
        later: { versions: ["0.0.3"], bytes: other },
      })
      await assert.rejects(
        readBack({ tarball: file, expectedSha256: sha, ...options }),
        new RegExp(`npm serves .* with SHA-256 ${sha256(other)}, not the verified ${sha}`),
      )
      assert.equal(clock.reads, 31)
    }
  })
})

const lostConnection = () => {
  throw new TypeError("fetch failed", { cause: new Error("read ECONNRESET") })
}
const brokenBody = () =>
  new Response(
    new ReadableStream({
      start: (controller) => controller.error(new TypeError("terminated")),
    }),
  )
/** Answers that say nothing about the version: [name, answer, the text of the failure]. */
const NOT_NOW = [
  ["503", () => new Response("", { status: 503 }), "answered 503"],
  ["500", () => new Response("", { status: 500 }), "answered 500"],
  ["408", () => new Response("", { status: 408 }), "answered 408"],
  ["429", () => new Response("", { status: 429 }), "answered 429"],
  ["a lost connection", lostConnection, "failed: fetch failed: read ECONNRESET"],
  ["a body that ends early", brokenBody, "failed: terminated"],
]
const BROKEN_DOCUMENTS = [
  ["not JSON", () => new Response("<html>"), "is not valid JSON"],
  ["not an object", () => new Response("null"), "failed: the answer is not a JSON object"],
  ...[{ dist: {} }, {}, null, false, "invalid"].map((entry) => [
    `no tarball address in ${JSON.stringify(entry)}`,
    () => Response.json({ versions: { "0.0.3": entry } }),
    "failed: the answer has no tarball address for 0.0.3",
  ]),
]

/**
 * An npm that has 0.0.3 with `bytes`, but gives the answers in `document` and `tarball` first. The
 * clock moves with sleep() and with each request, by `requestMs`. When `respectTimeout` is true, a
 * request whose `requestMs` reaches its `timeoutMs` cap advances only by `timeoutMs` and aborts as
 * a timeout.
 */
function shakyNpm({
  bytes,
  document = [],
  tarball: file = [],
  requestMs = 0,
  respectTimeout = false,
}) {
  const clock = { reads: 0, ms: 0 }
  const timeouts = []
  const sleeps = []
  const later = { document: [...document], file: [...file] }
  let activeTimeoutMs
  const fetch = async (url) => {
    const isDocument = url === "https://registry.npmjs.org/@ntts9990%2fgoppi"
    if (isDocument) clock.reads += 1
    if (respectTimeout && activeTimeoutMs !== undefined && requestMs >= activeTimeoutMs) {
      clock.ms += activeTimeoutMs
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError")
    }
    clock.ms += requestMs
    const answer = (isDocument ? later.document : later.file).shift()
    if (answer !== undefined) return answer()
    return new Response(
      isDocument
        ? JSON.stringify({ versions: { "0.0.3": { dist: { tarball: "https://x.example/t" } } } })
        : bytes,
    )
  }
  return {
    clock,
    timeouts,
    sleeps,
    options: {
      readRegistry: (name, version, options = {}) => {
        activeTimeoutMs = options.timeoutMs
        if (options.timeoutMs !== undefined) timeouts.push(options.timeoutMs)
        return registrySha256(name, version, { ...options, fetch })
      },
      now: () => clock.ms,
      sleep: async (ms) => {
        assert.ok(ms > 0, `a wait of ${ms} ms`)
        sleeps.push(ms)
        clock.ms += ms
      },
    },
  }
}

test("the read-back reads again after a failure that can pass, and still checks the bytes", async () => {
  await withTarball("0.0.3", async ({ file, sha }) => {
    const bytes = await readFile(file)
    const once = [
      ...[...NOT_NOW, ...BROKEN_DOCUMENTS].map(([name, answer]) => [name, { document: [answer] }]),
      ...NOT_NOW.map(([name, answer]) => [`${name}, for the tarball`, { tarball: [answer] }]),
    ]
    for (const [name, answers] of once) {
      const good = shakyNpm({ bytes, ...answers })
      const result = await readBack({ tarball: file, expectedSha256: sha, ...good.options })
      assert.equal(result.registry_sha256, sha, name)
      assert.deepEqual(good.clock, { reads: 2, ms: READ_BACK_DELAY_MS }, name)
      // Other bytes stop at the read that finds them.
      const other = shakyNpm({ bytes: Buffer.from("other"), ...answers })
      await assert.rejects(
        readBack({ tarball: file, expectedSha256: sha, ...other.options }),
        /npm serves .* not the verified/,
        name,
      )
      assert.deepEqual(other.clock, { reads: 2, ms: READ_BACK_DELAY_MS }, name)
    }
  })
})

test("the read-back stops at once when npm refuses for good", async () => {
  await withTarball("0.0.3", async ({ file, sha }) => {
    const bytes = await readFile(file)
    const status = (code) => () => new Response("", { status: code })
    const removed = () => new Response('{"versions":{},"time":{"0.0.3":"2026-12-24"}}')
    const permanent = [
      [{ document: [status(400)] }, /answered 400$/],
      [{ document: [status(401)] }, /answered 401$/],
      [{ document: [status(403)] }, /answered 403$/],
      [{ document: [status(410)] }, /answered 410$/],
      [{ tarball: [status(404)] }, /answered 404$/],
      [{ document: [removed] }, /was removed; npm never accepts that version again$/],
    ]
    for (const [answers, reason] of permanent) {
      const { clock, options } = shakyNpm({ bytes, ...answers })
      await assert.rejects(readBack({ tarball: file, expectedSha256: sha, ...options }), reason)
      assert.deepEqual({ reads: clock.reads, ms: clock.ms }, { reads: 1, ms: 0 })
      // A permanent refusal after a transient error also stops immediately without another retry.
      const after503 = shakyNpm({
        bytes,
        document: [NOT_NOW[0][1], ...(answers.document ?? [])],
        tarball: answers.tarball ?? [],
      })
      await assert.rejects(
        readBack({ tarball: file, expectedSha256: sha, ...after503.options }),
        reason,
      )
      assert.deepEqual(
        { reads: after503.clock.reads, ms: after503.clock.ms },
        { reads: 2, ms: READ_BACK_DELAY_MS },
      )
    }
  })
})

test("a read-back that never reads npm finishes within the 20-minute monotonic deadline", async () => {
  await withTarball("0.0.3", async ({ file, sha }) => {
    const bytes = await readFile(file)
    // Reads that take 0s, 1s, and 7s for every transient/broken answer. The final read's timeout is
    // capped to the remaining budget, and no sleep starts unless a next read still fits.
    const expected = [
      [0, { reads: 120, ms: 1_190_000, lastTimeout: 10_000 }],
      [1_000, { reads: 110, ms: 1_200_000, lastTimeout: 1_000 }],
      [7_000, { reads: 71, ms: 1_197_000, lastTimeout: 10_000 }],
    ]
    for (const [, answer, text] of [...NOT_NOW, ...BROKEN_DOCUMENTS]) {
      for (const [requestMs, want] of expected) {
        const { clock, timeouts, sleeps, options } = shakyNpm({
          bytes,
          document: Array(READ_BACK_ATTEMPTS + 1).fill(answer),
          requestMs,
        })
        await assert.rejects(
          readBack({ tarball: file, expectedSha256: sha, ...options }),
          (error) => {
            assert.ok(error instanceof ReleaseError)
            const reads = `after ${clock.reads} reads; ${clock.reads} of them failed, the last one with: GET `
            assert.ok(error.message.includes(reads), error.message)
            assert.ok(error.message.includes(text), error.message)
            return true
          },
        )
        assert.equal(clock.reads, want.reads, `requestMs=${requestMs}`)
        assert.equal(clock.ms, want.ms, `requestMs=${requestMs}`)
        assert.ok(clock.ms <= READ_BACK_TIMEOUT_MS, `${clock.ms}`)
        assert.equal(timeouts.at(-1), want.lastTimeout, `requestMs=${requestMs}`)
        assert.ok(
          timeouts.every((ms) => Number.isInteger(ms) && ms >= 1 && ms <= REGISTRY_READ_TIMEOUT_MS),
        )
        assert.ok(sleeps.every((ms) => ms === READ_BACK_DELAY_MS))
      }
    }
    // Hanging 60s reads: 17 full 60s reads + 17 10s sleeps = 1190s; read 18 is capped to 10s and
    // aborts at exactly 1200s (20m00s), never 20m50s.
    {
      const { clock, timeouts, sleeps, options } = shakyNpm({
        bytes,
        document: Array(READ_BACK_ATTEMPTS + 1).fill(NOT_NOW[0][1]),
        requestMs: 60_000,
        respectTimeout: true,
      })
      await assert.rejects(
        readBack({ tarball: file, expectedSha256: sha, ...options }),
        (error) => {
          assert.ok(error instanceof ReleaseError)
          assert.match(
            error.message,
            /after 18 reads; 18 of them failed, the last one with: GET .* aborted due to timeout/,
          )
          return true
        },
      )
      assert.equal(clock.reads, 18)
      assert.equal(clock.ms, 1_200_000)
      assert.equal(timeouts.at(-1), 10_000)
      assert.equal(sleeps.length, 17)
    }
    // One failure among the reads of a version that never comes is not the reason, but it is named.
    const { options } = lateNpm({ reads: 200, later: { versions: [] } })
    let reads = 0
    const readRegistry = (name, version, opts) =>
      ++reads === 5
        ? registrySha256(name, version, { ...opts, fetch: lostConnection })
        : options.readRegistry(name, version, opts)
    await assert.rejects(
      readBack({ tarball: file, expectedSha256: sha, ...options, readRegistry }),
      new RegExp(
        `after ${READ_BACK_ATTEMPTS} reads; 1 of them failed, the last one with: GET \\S+ failed: fetch failed`,
      ),
    )
  })
})

test("read-back rejects valid responses at or after expiry, accepts 1ms before, and keeps mismatch immediate", async () => {
  await withTarball("0.0.3", async ({ file, sha }) => {
    const bytes = await readFile(file)
    const otherSha = sha256("other bytes")
    // After 17 hanging 60s reads + 17 10s sleeps, read 18 starts at 1_190_000ms (10s remaining).
    const runAtBoundary = async ({ finishAt, servedSha = sha, failBefore = true }) => {
      let ms = 0
      let reads = 0
      const timeouts = []
      const result = await readBack({
        tarball: file,
        expectedSha256: sha,
        now: () => ms,
        sleep: async (d) => {
          ms += d
        },
        readRegistry: async (name, version, options = {}) => {
          reads += 1
          timeouts.push(options.timeoutMs)
          if (ms < 1_190_000) {
            ms += 60_000
            if (failBefore)
              return registrySha256(name, version, {
                fetch: async () => new Response("", { status: 503 }),
              })
            return undefined
          }
          ms = finishAt
          return servedSha
        },
      })
      return { result, ms, reads, timeouts }
    }

    // 1ms before expiry: timely recovery succeeds on the capped final attempt.
    const timely = await runAtBoundary({ finishAt: READ_BACK_TIMEOUT_MS - 1 })
    assert.equal(timely.result.registry_sha256, sha)
    assert.equal(timely.reads, 18)
    assert.equal(timely.timeouts.at(-1), 10_000)

    // At expiry (20m00.000s) and after expiry: even valid bytes must fail.
    for (const finishAt of [
      READ_BACK_TIMEOUT_MS,
      READ_BACK_TIMEOUT_MS + 1,
      READ_BACK_TIMEOUT_MS + 5_000,
    ]) {
      await assert.rejects(runAtBoundary({ finishAt, failBefore: true }), (error) => {
        assert.ok(error instanceof ReleaseError)
        assert.match(
          error.message,
          /within the deadline after 18 reads \(response arrived at or after expiry\)/,
        )
        assert.match(
          error.message,
          /17 earlier reads failed, the last one with: GET .* answered 503/,
        )
        return true
      })
      await assert.rejects(
        runAtBoundary({ finishAt, failBefore: false }),
        /within the deadline after 18 reads \(response arrived at or after expiry\)$/,
      )
    }

    // Even on the first attempt, valid bytes arriving before expiry pass and at expiry fail.
    {
      let ms = 0
      const ok = await readBack({
        tarball: file,
        expectedSha256: sha,
        readBackTimeoutMs: 1_000,
        now: () => ms,
        readRegistry: async () => {
          ms = 999
          return sha
        },
      })
      assert.equal(ok.registry_sha256, sha)
    }
    {
      let ms = 0
      await assert.rejects(
        readBack({
          tarball: file,
          expectedSha256: sha,
          readBackTimeoutMs: 1_000,
          now: () => ms,
          readRegistry: async () => {
            ms = 1_000
            return sha
          },
        }),
        /within the deadline after 1 reads \(response arrived at or after expiry\)/,
      )
    }

    // Mismatched bytes arriving at or after expiry still report the mismatch (never disguised as timeout).
    for (const finishAt of [READ_BACK_TIMEOUT_MS, READ_BACK_TIMEOUT_MS + 5_000]) {
      await assert.rejects(
        runAtBoundary({ finishAt, servedSha: otherSha }),
        new RegExp(
          `npm serves @ntts9990/goppi@0\\.0\\.3 with SHA-256 ${otherSha}, not the verified ${sha}`,
        ),
      )
    }

    // Two-step read (metadata then tarball) spanning the boundary: timely succeeds, at expiry fails.
    for (const [tarballAt, shouldPass] of [
      [READ_BACK_TIMEOUT_MS - 1, true],
      [READ_BACK_TIMEOUT_MS, false],
    ]) {
      let ms = 0
      const fetch = async (url) => {
        if (url.endsWith("goppi")) {
          if (ms < 1_190_000) {
            ms += 60_000
            return new Response("", { status: 503 })
          }
          ms = 1_195_000
          return new Response(
            JSON.stringify({ versions: { "0.0.3": { dist: { tarball: "https://x.example/t" } } } }),
          )
        }
        ms = tarballAt
        return new Response(bytes)
      }
      const run = readBack({
        tarball: file,
        expectedSha256: sha,
        now: () => ms,
        sleep: async (d) => {
          ms += d
        },
        readRegistry: (n, v, opts) => registrySha256(n, v, { ...opts, fetch }),
      })
      if (shouldPass) assert.equal((await run).registry_sha256, sha)
      else await assert.rejects(run, /arrived at or after expiry/)
    }
  })
})

test("read-back starts no tarball GET when the monotonic deadline elapses before that fetch", async () => {
  await withTarball("0.0.3", async ({ file, sha }) => {
    const bytes = await readFile(file)
    // After 17 hanging 60s reads + 17 10s sleeps (1_190_000ms), attempt 18 has 10s left.
    const runFinalAttempt = async ({ metaEndMs, tarballUrl = "https://x.example/t.tgz" }) => {
      let ms = 0
      let tarballGets = 0
      const fetch = async (url) => {
        if (url.endsWith("goppi")) {
          if (ms < 1_190_000) {
            ms += 60_000
            return new Response("", { status: 503 })
          }
          ms = metaEndMs
          return new Response(
            JSON.stringify({ versions: { "0.0.3": { dist: { tarball: tarballUrl } } } }),
          )
        }
        tarballGets += 1
        return new Response(bytes)
      }
      const outcome = await readBack({
        tarball: file,
        expectedSha256: sha,
        now: () => ms,
        sleep: async (d) => {
          ms += d
        },
        readRegistry: (n, v, opts) => registrySha256(n, v, { ...opts, fetch }),
      }).then(
        (result) => ({ ok: true, result }),
        (error) => ({ ok: false, error }),
      )
      return { ...outcome, tarballGets, ms }
    }

    // Nearby timely success: metadata finishes 1ms before expiry -> tarball GET starts and passes.
    const timely = await runFinalAttempt({ metaEndMs: READ_BACK_TIMEOUT_MS - 1 })
    assert.equal(timely.ok, true)
    assert.equal(timely.result.registry_sha256, sha)
    assert.equal(timely.tarballGets, 1)

    // At expiry and after expiry: zero tarball GETs are initiated, and URL credentials stay masked.
    for (const metaEndMs of [
      READ_BACK_TIMEOUT_MS,
      READ_BACK_TIMEOUT_MS + 1,
      READ_BACK_TIMEOUT_MS + 5_000,
    ]) {
      const late = await runFinalAttempt({
        metaEndMs,
        tarballUrl: "http://user:pw@x.example/t.tgz",
      })
      assert.equal(late.ok, false)
      assert.ok(late.error instanceof ReleaseError)
      assert.equal(late.tarballGets, 0, `metaEndMs=${metaEndMs}`)
      assert.match(
        late.error.message,
        /after 18 reads; 18 of them failed, the last one with: GET http:\/\/\*\*\*@x\.example\/t\.tgz failed: The operation was aborted due to timeout/,
      )
    }

    // Per-read 60s timeout exceeded during attempt 1 metadata: zero tarball GET on attempt 1,
    // then retry recovers on attempt 2 within the 20-minute budget.
    {
      let ms = 0
      let metadataGets = 0
      let tarballGets = 0
      const fetch = async (url) => {
        if (url.endsWith("goppi")) {
          metadataGets += 1
          ms += metadataGets === 1 ? REGISTRY_READ_TIMEOUT_MS : 500
          return new Response(
            JSON.stringify({ versions: { "0.0.3": { dist: { tarball: "https://x.example/t" } } } }),
          )
        }
        tarballGets += 1
        return new Response(bytes)
      }
      const recovered = await readBack({
        tarball: file,
        expectedSha256: sha,
        now: () => ms,
        sleep: async (d) => {
          ms += d
        },
        readRegistry: (n, v, opts) => registrySha256(n, v, { ...opts, fetch }),
      })
      assert.equal(recovered.registry_sha256, sha)
      assert.deepEqual({ metadataGets, tarballGets }, { metadataGets: 2, tarballGets: 1 })
    }

    // Deadline already elapsed (or partially consumed) between readBackRegistry and registrySha256:
    // the original monotonic deadline still governs (never reset to startedAt + timeoutMs).
    {
      let ms = 0
      let metadataGets = 0
      let tarballGets = 0
      await assert.rejects(
        readBack({
          tarball: file,
          expectedSha256: sha,
          readBackTimeoutMs: 1_000,
          readBackDelayMs: 100,
          now: () => ms,
          readRegistry: (n, v, opts) => {
            // Delay 400ms before entering registrySha256; remaining budget is 600ms, not 1000ms.
            ms += 400
            return registrySha256(n, v, {
              ...opts,
              fetch: async (url) => {
                if (url.endsWith("goppi")) {
                  metadataGets += 1
                  // Finishes at 1_000ms (at the original deadline, though only 600ms after startedAt).
                  ms += 600
                  return new Response(
                    JSON.stringify({
                      versions: { "0.0.3": { dist: { tarball: "https://x.example/t" } } },
                    }),
                  )
                }
                tarballGets += 1
                return new Response(bytes)
              },
            })
          },
        }),
        /GET https:\/\/x\.example\/t failed: The operation was aborted due to timeout/,
      )
      assert.deepEqual({ metadataGets, tarballGets }, { metadataGets: 1, tarballGets: 0 })
    }
    {
      const ms = 100
      let metadataGets = 0
      let tarballGets = 0
      await assert.rejects(
        registrySha256("@ntts9990/goppi", "0.0.3", {
          timeoutMs: 1_000,
          deadline: 100,
          now: () => ms,
          fetch: async (url) => {
            if (url.endsWith("goppi")) metadataGets += 1
            else tarballGets += 1
            return new Response("{}")
          },
        }),
        /aborted due to timeout/,
      )
      assert.deepEqual({ metadataGets, tarballGets }, { metadataGets: 0, tarballGets: 0 })
    }

    // Permanently removed version arriving at exact deadline still fails immediately as removed.
    {
      let ms = 0
      let tarballGets = 0
      await assert.rejects(
        readBack({
          tarball: file,
          expectedSha256: sha,
          readBackTimeoutMs: 1_000,
          now: () => ms,
          readRegistry: (n, v, opts) =>
            registrySha256(n, v, {
              ...opts,
              fetch: async (url) => {
                if (url.endsWith("goppi")) {
                  ms = 1_000
                  return new Response('{"versions":{},"time":{"0.0.3":"2026-12-24"}}')
                }
                tarballGets += 1
                return new Response(bytes)
              },
            }),
        }),
        /was removed; npm never accepts that version again/,
      )
      assert.equal(tarballGets, 0)
    }

    // Non-finite deadline fails closed as a non-retryable ReleaseError.
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])
      await assert.rejects(
        registrySha256("@ntts9990/goppi", "0.0.3", {
          deadline: bad,
          fetch: async () => new Response("{}"),
        }),
        (error) => {
          assert.ok(error instanceof ReleaseError)
          assert.match(error.message, /deadline must be a finite number/)
          return true
        },
      )
  })
})

test("read-back handles sleep overshoot, float clocks, single-read limit, and invalid budgets", async () => {
  await withTarball("0.0.3", async ({ file, sha }) => {
    // Sleep overshoot (e.g. timer jitter waking past expiry): no extra read starts.
    let ms = 0
    let reads = 0
    await assert.rejects(
      readBack({
        tarball: file,
        expectedSha256: sha,
        readBackTimeoutMs: 25_000,
        readBackDelayMs: 10_000,
        now: () => ms,
        sleep: async (d) => {
          // 1st sleep wakes 500ms past the deadline.
          ms += d + 5_500
        },
        readRegistry: async () => {
          reads += 1
          ms += 10_000
          return undefined
        },
      }),
      /after 1 reads$/,
    )
    assert.equal(reads, 1)

    // Sub-millisecond remaining budget and non-integer performance.now() timestamps do not throw RangeError.
    let floatMs = 100.4
    const seenTimeouts = []
    await assert.rejects(
      readBack({
        tarball: file,
        expectedSha256: sha,
        readBackTimeoutMs: 25_000,
        readBackDelayMs: 10_000,
        now: () => floatMs,
        sleep: async (d) => {
          floatMs += d
        },
        readRegistry: (name, version, opts) => {
          seenTimeouts.push(opts.timeoutMs)
          floatMs += 14_999.6
          return registrySha256(name, version, {
            ...opts,
            fetch: async () => new Response("{}"),
          })
        },
      }),
      /after 1 reads$/,
    )
    assert.deepEqual(seenTimeouts, [25_000])

    // Float timeoutMs passed directly to registrySha256 floors safely; 0 times out and invalid
    // values fail as non-retryable ReleaseErrors.
    await assert.rejects(
      registrySha256("@ntts9990/goppi", "0.0.3", {
        timeoutMs: 0,
        fetch: async () => new Response("{}"),
      }),
      /aborted due to timeout/,
    )
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])
      await assert.rejects(
        registrySha256("@ntts9990/goppi", "0.0.3", {
          timeoutMs: bad,
          fetch: async () => new Response("{}"),
        }),
        /registry read time limit must be between 0 and/,
      )

    // Small sample: readBackAttempts: 1 succeeds in 1 read, or fails in 1 read with 0 sleeps.
    let sleeps = 0
    assert.equal(
      (
        await readBack({
          tarball: file,
          expectedSha256: sha,
          readBackAttempts: 1,
          sleep: async () => {
            sleeps += 1
          },
          readRegistry: async () => sha,
        })
      ).registry_sha256,
      sha,
    )
    assert.equal(sleeps, 0)
    await assert.rejects(
      readBack({
        tarball: file,
        expectedSha256: sha,
        readBackAttempts: 1,
        sleep: async () => {
          sleeps += 1
        },
        readRegistry: async () => undefined,
      }),
      /after 1 reads$/,
    )
    assert.equal(sleeps, 0)

    // Zero delay retries without calling sleep(0).
    let zeroDelayReads = 0
    let zeroDelaySleeps = 0
    assert.equal(
      (
        await readBack({
          tarball: file,
          expectedSha256: sha,
          readBackAttempts: 3,
          readBackDelayMs: 0,
          sleep: async () => {
            zeroDelaySleeps += 1
          },
          readRegistry: async () => (++zeroDelayReads === 2 ? sha : undefined),
        })
      ).registry_sha256,
      sha,
    )
    assert.deepEqual({ reads: zeroDelayReads, sleeps: zeroDelaySleeps }, { reads: 2, sleeps: 0 })

    // Invalid budget or limits fail closed.
    for (const bad of [0, 0.5, -1, Number.NaN, Number.POSITIVE_INFINITY])
      await assert.rejects(
        readBack({ tarball: file, expectedSha256: sha, readBackTimeoutMs: bad }),
        /time limit must be at least 1 millisecond/,
      )
    await assert.rejects(
      readBack({ tarball: file, expectedSha256: sha, readBackAttempts: 0 }),
      /attempt limit must be a positive integer/,
    )
    await assert.rejects(
      readBack({ tarball: file, expectedSha256: sha, readBackDelayMs: -1 }),
      /delay must be a non-negative number/,
    )
  })
})

test("publish preserves pre-publish fail-fast behavior on transient and permanent registry errors", async () => {
  await withTarball("0.0.3", async ({ file, sha }) => {
    const { npmVersion } = publishWith({ reads: [] }).options
    for (const [name, answer] of [
      ...NOT_NOW,
      ...BROKEN_DOCUMENTS,
      ["401", () => new Response("", { status: 401 })],
      ["403", () => new Response("", { status: 403 })],
      ["removed", () => new Response('{"versions":{},"time":{"0.0.3":"2026-12-24"}}')],
    ]) {
      for (const extra of [{}, { submitOnly: true }, { dryRun: true }]) {
        let reads = 0
        const sleeps = []
        const npmCalls = []
        await assert.rejects(
          publish({
            tarball: file,
            expectedSha256: sha,
            npm: (args) => {
              npmCalls.push(args)
              return { status: 0 }
            },
            npmVersion,
            sleep: async (ms) => {
              sleeps.push(ms)
            },
            readRegistry: (n, v, opts) => {
              reads += 1
              return registrySha256(n, v, { ...opts, fetch: async () => answer() })
            },
            ...extra,
          }),
          ReleaseError,
          name,
        )
        assert.equal(reads, 1, name)
        assert.deepEqual(sleeps, [], name)
        assert.deepEqual(npmCalls, [], name)
      }
    }
  })
})

test("read-back enforces real AbortSignal timeout capping against a synthetic local HTTP registry", async () => {
  await withTarball("0.0.3", async ({ file, sha }) => {
    const bytes = await readFile(file)
    let mode = "ok"
    let metadataRequests = 0
    let tarballRequests = 0
    const openResponses = new Set()
    const server = createServer((req, res) => {
      openResponses.add(res)
      res.on("close", () => openResponses.delete(res))
      if (req.url === "/@ntts9990%2fgoppi") {
        metadataRequests += 1
        if (mode === "transient-then-ok" && metadataRequests === 1) {
          res.writeHead(503)
          res.end()
          return
        }
        if (mode === "permanent-401") {
          res.writeHead(401)
          res.end()
          return
        }
        if (mode === "stall-final-headers") {
          if (metadataRequests === 1) {
            res.writeHead(503)
            res.end()
            return
          }
          // Hold connection open past remaining budget so AbortSignal.timeout must abort it.
          return
        }
        const origin = `http://127.0.0.1:${server.address().port}`
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            versions: { "0.0.3": { dist: { tarball: `${origin}/pkg.tgz` } } },
          }),
        )
        return
      }
      if (req.url === "/pkg.tgz") {
        tarballRequests += 1
        if (mode === "mismatch") {
          res.writeHead(200)
          res.end("wrong bytes")
          return
        }
        if (mode === "stall-tarball-body") {
          res.writeHead(200, { "content-length": String(bytes.length + 100) })
          res.write(bytes.subarray(0, 16))
          return
        }
        res.writeHead(200)
        res.end(bytes)
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((done) => server.listen(0, "127.0.0.1", done))
    const registry = `http://127.0.0.1:${server.address().port}`
    const readRegistry = (name, version, options) =>
      registrySha256(name, version, { ...options, registry })
    try {
      // 1. Timely transient recovery over real HTTP.
      mode = "transient-then-ok"
      metadataRequests = 0
      const recovered = await readBack({
        tarball: file,
        expectedSha256: sha,
        readRegistry,
        readBackTimeoutMs: 2_000,
        readBackDelayMs: 30,
      })
      assert.equal(recovered.registry_sha256, sha)
      assert.equal(metadataRequests, 2)

      // 2. Immediate mismatched bytes failure.
      mode = "mismatch"
      metadataRequests = 0
      await assert.rejects(
        readBack({
          tarball: file,
          expectedSha256: sha,
          readRegistry,
          readBackTimeoutMs: 2_000,
          readBackDelayMs: 30,
        }),
        /npm serves .* not the verified/,
      )
      assert.equal(metadataRequests, 1)

      // 3. Immediate permanent error failure.
      mode = "permanent-401"
      metadataRequests = 0
      await assert.rejects(
        readBack({
          tarball: file,
          expectedSha256: sha,
          readRegistry,
          readBackTimeoutMs: 2_000,
          readBackDelayMs: 30,
        }),
        /answered 401/,
      )
      assert.equal(metadataRequests, 1)

      // 4. Stalled final request headers are aborted by the capped remaining timeout (not 60s).
      mode = "stall-final-headers"
      metadataRequests = 0
      const startedHeaders = performance.now()
      await assert.rejects(
        readBack({
          tarball: file,
          expectedSha256: sha,
          readRegistry,
          readBackTimeoutMs: 450,
          readBackDelayMs: 40,
        }),
        /aborted due to timeout/,
      )
      assert.equal(metadataRequests, 2)
      assert.ok(performance.now() - startedHeaders < 2_000)

      // 5. Stalled tarball body is aborted by the shared capped AbortSignal.timeout.
      mode = "stall-tarball-body"
      metadataRequests = 0
      const startedBody = performance.now()
      await assert.rejects(
        readBack({
          tarball: file,
          expectedSha256: sha,
          readRegistry,
          readBackTimeoutMs: 250,
          readBackDelayMs: 40,
        }),
        /aborted due to timeout/,
      )
      assert.equal(metadataRequests, 1)
      assert.ok(performance.now() - startedBody < 2_000)

      // 6. Delayed metadata processing crossing the real monotonic deadline before Node's abort
      // timer callback runs must initiate zero tarball GETs (both forwarding all options and
      // forwarding only timeoutMs).
      mode = "ok"
      const realFetch = globalThis.fetch
      for (const forwardAll of [true, true, true, false]) {
        metadataRequests = 0
        tarballRequests = 0
        let clientTarballFetches = 0
        let signalAbortedAfterParse = null
        const budgetMs = 150
        const started = performance.now()
        const slowMetadataFetch = async (url, init) => {
          if (url.endsWith("/pkg.tgz")) clientTarballFetches += 1
          const response = await realFetch(url, init)
          if (!url.endsWith("/pkg.tgz")) {
            const origJson = response.json.bind(response)
            response.json = async () => {
              const parsed = await origJson()
              const until = started + budgetMs + 50
              while (performance.now() < until) {}
              signalAbortedAfterParse = init.signal.aborted
              return parsed
            }
          }
          return response
        }
        await assert.rejects(
          readBack({
            tarball: file,
            expectedSha256: sha,
            readBackTimeoutMs: budgetMs,
            readBackDelayMs: 20,
            readRegistry: (name, version, options = {}) =>
              registrySha256(name, version, {
                ...(forwardAll ? options : { timeoutMs: options.timeoutMs }),
                registry,
                fetch: slowMetadataFetch,
              }),
          }),
          /GET http:\/\/127\.0\.0\.1:\d+\/pkg\.tgz failed: The operation was aborted due to timeout/,
        )
        assert.equal(metadataRequests, 1)
        assert.equal(signalAbortedAfterParse, false)
        assert.equal(clientTarballFetches, 0)
        assert.equal(tarballRequests, 0)
      }
    } finally {
      for (const res of openResponses) res.destroy()
      await new Promise((done) => server.close(done))
    }
  })
})

test("the waits use the monotonic clock, ignore Date.now jumps, and cap each read within one minute", async (t) => {
  await withTarball("0.0.3", async ({ file, sha }) => {
    const bytes = await readFile(file)
    const { npm, npmVersion } = publishWith({ reads: [] }).options
    for (const [name, wait, before] of [
      ["read-back", readBack, 0],
      ["publish", (options) => publish({ npm, npmVersion, ...options }), 1],
    ]) {
      // publish() reads npm once before it publishes; npm has no such version then.
      const document = [
        ...Array(before).fill(() => new Response("{}")),
        ...Array(200).fill(NOT_NOW[0][1]),
      ]
      const { clock, options } = shakyNpm({ bytes, document, requestMs: 7_000 })
      const { now, ...rest } = options
      let wall = 1_700_000_000_000
      const perf = mock.method(performance, "now", now)
      // Jump wall clock backward by 1 hour mid-wait: monotonic deadline must not extend.
      const date = mock.method(Date, "now", () => {
        if (clock.reads >= 10) return wall - 3_600_000
        wall += 7_000
        return wall
      })
      try {
        await assert.rejects(
          wait({ tarball: file, expectedSha256: sha, ...rest }),
          /of them failed/,
          name,
        )
      } finally {
        perf.mock.restore()
        date.mock.restore()
      }
      assert.equal(clock.ms, 1_197_000 + before * 7_000, `${name}: ${clock.ms}`)
    }
    // Forward Date.now jump (+1 hour) does not prematurely fail a timely recovery.
    {
      const { clock, options } = shakyNpm({ bytes, document: [NOT_NOW[0][1]], requestMs: 1_000 })
      const { now, ...rest } = options
      const perf = mock.method(performance, "now", now)
      const date = mock.method(Date, "now", () =>
        clock.reads >= 1 ? 1_700_000_000_000 + 3_600_000 : 1_700_000_000_000,
      )
      try {
        const result = await readBack({ tarball: file, expectedSha256: sha, ...rest })
        assert.equal(result.registry_sha256, sha)
      } finally {
        perf.mock.restore()
        date.mock.restore()
      }
    }
    // Both requests of a read share one limit, and a float timeoutMs floors cleanly to an integer.
    const timeout = t.mock.method(AbortSignal, "timeout")
    const signals = []
    await registrySha256("@ntts9990/goppi", "0.0.3", {
      fetch: async (url, { signal }) => {
        signals.push(signal)
        return new Response(
          url.endsWith("goppi")
            ? '{"versions":{"0.0.3":{"dist":{"tarball":"https://x.example/t"}}}}'
            : bytes,
        )
      },
    })
    await registrySha256("@ntts9990/goppi", "0.0.3", {
      timeoutMs: 9_857.6,
      fetch: async () => new Response("{}"),
    })
    assert.deepEqual(
      timeout.mock.calls.map(({ arguments: [ms] }) => ms),
      [REGISTRY_READ_TIMEOUT_MS, 9_857],
    )
    const [{ result }] = timeout.mock.calls
    assert.deepEqual(
      signals.map((signal) => signal === result),
      [true, true],
    )
    // A login in the address of the tarball stays out of the message.
    for (const answer of [lostConnection, () => new Response("", { status: 404 })])
      await assert.rejects(
        registrySha256("@ntts9990/goppi", "0.0.3", {
          fetch: async (url) =>
            url.endsWith("goppi")
              ? new Response(
                  '{"versions":{"0.0.3":{"dist":{"tarball":"http://user:pw@x.example/t"}}}}',
                )
              : answer(),
        }),
        /^Error: GET http:\/\/\*\*\*@x\.example\/t (?:failed|answered)/,
      )
  })
})

test("publish without --submit-only waits for npm as long as the read-back", async () => {
  await withTarball("0.0.3", async ({ file, sha }) => {
    const { npm, npmVersion } = publishWith({ reads: [] }).options
    const { clock, options } = lateNpm({ reads: 200, later: { versions: [] } })
    await assert.rejects(
      publish({ tarball: file, expectedSha256: sha, npm, npmVersion, ...options }),
      new RegExp(`did not serve .* after ${READ_BACK_ATTEMPTS} reads$`),
    )
    // One read before the publication.
    assert.deepEqual(clock, {
      reads: 1 + READ_BACK_ATTEMPTS,
      ms: (READ_BACK_ATTEMPTS - 1) * READ_BACK_DELAY_MS,
    })
  })
})

test("existing exact bytes pass read-back; different bytes and npm refusal stop separately", async () => {
  await withTarball("0.0.3", async ({ file, sha }) => {
    const existing = publishWith({ reads: [sha] })
    assert.equal(
      (
        await publish({
          tarball: file,
          expectedSha256: sha,
          submitOnly: true,
          ...existing.options,
        })
      ).npm,
      "skip",
    )
    assert.deepEqual(existing.calls.npm, [])
    assert.equal(
      (
        await readBack({
          tarball: file,
          expectedSha256: sha,
          ...existing.options,
        })
      ).registry_sha256,
      sha,
    )

    const other = publishWith({ reads: [A] })
    await assert.rejects(
      publish({ tarball: file, expectedSha256: sha, submitOnly: true, ...other.options }),
      /npm already has this version with SHA-256/,
    )
    await assert.rejects(
      readBack({ tarball: file, expectedSha256: sha, ...other.options }),
      /npm serves .* not the verified/,
    )
    assert.deepEqual(other.calls.npm, [])
    await assert.rejects(
      readBack({ tarball: file, expectedSha256: A, ...existing.options }),
      /has SHA-256 .* not the verified/,
    )

    const refused = publishWith({ reads: [undefined], status: 1 })
    await assert.rejects(
      publish({ tarball: file, expectedSha256: sha, submitOnly: true, ...refused.options }),
      /npm publish .* exited 1/,
    )
    assert.equal(refused.calls.reads, 1)
    assert.equal(refused.calls.npm.length, 1)
  })
})

test("publish stops before npm on other registry bytes, a wrong tarball, tag or npm", async () => {
  await withTarball("0.0.3", async ({ file, sha }) => {
    const other = publishWith({ reads: [A] })
    await assert.rejects(
      publish({ tarball: file, expectedSha256: sha, ...other.options }),
      /npm already has this version with SHA-256 a+/,
    )
    assert.deepEqual(other.calls.npm, [])
    const wrong = publishWith({ reads: [undefined] })
    await assert.rejects(
      publish({ tarball: file, expectedSha256: A, ...wrong.options }),
      new RegExp(`has SHA-256 ${sha}, not the verified ${A}`),
    )
    await assert.rejects(
      publish({ tarball: file, expectedSha256: "", ...wrong.options }),
      /is not 64/,
    )
    await assert.rejects(
      publish({ tarball: file, expectedSha256: sha, tag: "v0.0.4", ...wrong.options }),
      /tarball version 0\.0\.3 does not match tag v0\.0\.4/,
    )
    const old = publishWith({ reads: [undefined], npmVersion: "11.5.0" })
    await assert.rejects(
      publish({ tarball: file, expectedSha256: sha, ...old.options }),
      /npm 11\.5\.0 is older than 11\.5\.1/,
    )
    assert.deepEqual([...wrong.calls.npm, ...old.calls.npm], [])
    assert.equal(wrong.calls.reads + old.calls.reads, 0)
  })
})

test("publish fails when npm refuses, serves other bytes, or never serves the version", async () => {
  await withTarball("0.0.3", async ({ file, sha }) => {
    const refused = publishWith({ reads: [undefined], status: 1 })
    await assert.rejects(
      publish({ tarball: file, expectedSha256: sha, ...refused.options }),
      /npm publish .* exited 1/,
    )
    const changed = publishWith({ reads: [undefined, A] })
    await assert.rejects(
      publish({ tarball: file, expectedSha256: sha, ...changed.options }),
      new RegExp(`serves @ntts9990/goppi@0\\.0\\.3 with SHA-256 ${A}, not the verified ${sha}`),
    )
    const missing = publishWith({ reads: [undefined] })
    await assert.rejects(
      publish({ tarball: file, expectedSha256: sha, ...missing.options }),
      /did not serve @ntts9990\/goppi@0\.0\.3 after 3 reads/,
    )
    assert.equal(missing.calls.sleeps, 2)
  })
})

test("a dry run reads npm, runs npm publish --dry-run only when a release would publish", async () => {
  await withTarball("0.0.3-alpha.1", async ({ file, sha }) => {
    const fresh = publishWith({ reads: [undefined] })
    const result = await publish({
      tarball: file,
      expectedSha256: sha,
      dryRun: true,
      ...fresh.options,
    })
    assert.deepEqual(fresh.calls.npm, [
      ["publish", file, "--access", "public", "--tag", "next", "--dry-run"],
    ])
    assert.equal(fresh.calls.reads, 1)
    assert.deepEqual(result, {
      name: "@ntts9990/goppi",
      version: "0.0.3-alpha.1",
      channel: "next",
      sha256: sha,
      npm: "publish",
      dry_run: true,
    })
    const done = publishWith({ reads: [sha] })
    assert.equal(
      (await publish({ tarball: file, expectedSha256: sha, dryRun: true, ...done.options })).npm,
      "skip",
    )
    assert.deepEqual(done.calls.npm, [])
  })
})

/** An attached tarball as `gh release view --json assets` lists a complete upload. */
const uploaded = (name, digest = A) => ({ name, state: "uploaded", digest: `sha256:${digest}` })

test("a GitHub Release is created, completed or only checked", () => {
  const asset = "x.tgz"
  assert.deepEqual(releaseActions(undefined, asset), ["create", "verify"])
  assert.deepEqual(releaseActions(undefined, asset, { draft: true }), ["create", "verify"])
  const published = { isDraft: false, assets: [uploaded(asset)] }
  assert.deepEqual(releaseActions(published, asset), ["verify"])
  assert.deepEqual(releaseActions({ ...published, assets: [] }, asset), ["upload", "verify"])
  assert.deepEqual(releaseActions({ isDraft: true, assets: [uploaded(asset)] }, asset), [
    "verify",
    "undraft",
  ])
  assert.deepEqual(
    releaseActions({ isDraft: true, assets: [uploaded(asset)] }, asset, { draft: true }),
    ["verify"],
  )
  assert.deepEqual(releaseActions({ isDraft: true, assets: [uploaded("y.tgz")] }, asset), [
    "upload",
    "verify",
    "undraft",
  ])
  // Only a draft's upload that never completed is replaced; a completed one is checked by its
  // bytes, with or without a digest.
  const starter = { name: asset, state: "starter", digest: null }
  assert.deepEqual(releaseActions({ isDraft: true, assets: [starter] }, asset), [
    "replace",
    "verify",
    "undraft",
  ])
  for (const completed of [
    { name: asset, state: "uploaded", digest: null },
    { name: asset, state: "uploaded" },
  ])
    assert.deepEqual(releaseActions({ isDraft: true, assets: [completed] }, asset), [
      "verify",
      "undraft",
    ])
  // Nothing attached to a published release is deleted, even an upload that never completed.
  assert.throws(
    () => releaseActions({ isDraft: false, assets: [starter] }, asset),
    /the published GitHub Release has x\.tgz in state "starter", an upload that never completed; nothing was deleted/,
  )
})

test("only a lower stable version than the latest release is kept from being latest", () => {
  assert.equal(olderRelease("v0.0.3", "v0.1.0"), true)
  assert.equal(olderRelease("v0.9.9", "v0.10.0"), true)
  assert.equal(olderRelease("v1.0.0", "v0.10.0"), false)
  assert.equal(olderRelease("v0.0.3", "v0.0.3"), false)
  assert.equal(olderRelease("v0.0.3", undefined), false)
  assert.equal(olderRelease("v0.0.3", "nightly"), false)
})

/**
 * A gh that keeps one release in memory, answers `latest` as the latest release and records every
 * call. An array of releases answers successive views of the tag, the last one from then on.
 * `failures` makes the first downloads, or an upload, fail.
 */
function fakeGh(release, files = {}, expectedTag = "v0.0.3", latest = undefined, failures = {}) {
  const calls = []
  const views = Array.isArray(release) ? [...release] : undefined
  let downloadFailures = failures.downloads ?? 0
  const gh = (args) => {
    calls.push(args)
    const [, command, tag] = args
    if (command === "view" && tag === "--json")
      return latest === undefined
        ? { status: 1, stdout: "", stderr: "release not found" }
        : { status: 0, stdout: JSON.stringify({ tagName: latest }), stderr: "" }
    if (command === "view") {
      const current = views === undefined ? release : views.length > 1 ? views.shift() : views[0]
      if (current === "error") return { status: 1, stdout: "", stderr: "HTTP 502" }
      return current === undefined
        ? { status: 1, stdout: "", stderr: "release not found" }
        : { status: 0, stdout: JSON.stringify(current), stderr: "" }
    }
    if (command === "download") {
      const name = args[args.indexOf("--pattern") + 1]
      const dir = args[args.indexOf("--dir") + 1]
      if (downloadFailures > 0) {
        downloadFailures -= 1
        return { status: 1, stdout: "", stderr: "HTTP 503" }
      }
      if (files[name] === undefined) return { status: 1, stdout: "", stderr: "HTTP 502" }
      execFileSync("cp", [files[name], join(dir, name)])
      return { status: 0, stdout: "", stderr: "" }
    }
    assert.ok(["create", "upload", "edit", "delete-asset"].includes(command), command)
    assert.equal(tag, expectedTag)
    if (command === "upload" && failures.upload)
      return { status: 1, stdout: "", stderr: "HTTP 500" }
    return { status: 0, stdout: "", stderr: "" }
  }
  return { gh, calls }
}

test("the GitHub Release is created from the tag after npm, then its tarball is checked", async () => {
  await withTarball("0.0.3", async ({ file, sha, dir }) => {
    const notes = join(dir, "notes.md")
    const name = "ntts9990-goppi-0.0.3.tgz"
    const { gh, calls } = fakeGh(undefined, { [name]: file })
    const result = await githubRelease({
      tarball: file,
      expectedSha256: sha,
      tag: "v0.0.3",
      title: "goppi 0.0.3",
      notes,
      gh,
    })
    assert.deepEqual(
      calls.map((call) => call.slice(0, 2).join(" ")),
      ["release view", "release view", "release create", "release download"],
    )
    assert.deepEqual(calls[1], ["release", "view", "--json", "tagName"])
    assert.deepEqual(calls[2], [
      "release",
      "create",
      "v0.0.3",
      file,
      "--verify-tag",
      "--title",
      "goppi 0.0.3",
      "--notes-file",
      notes,
      "--latest=true",
    ])
    assert.deepEqual(result, {
      tag: "v0.0.3",
      asset: name,
      sha256: sha,
      actions: ["create", "verify"],
      deleted: [],
      public: true,
      latest: true,
      dry_run: false,
    })
  })
})

test("before npm the Release is prepared as a draft; an existing one is only checked", async () => {
  await withTarball("0.0.3", async ({ file, sha, dir }) => {
    const notes = join(dir, "notes.md")
    const name = "ntts9990-goppi-0.0.3.tgz"
    const args = {
      tarball: file,
      expectedSha256: sha,
      tag: "v0.0.3",
      title: "t",
      notes,
      draft: true,
    }
    const none = fakeGh(undefined, { [name]: file })
    const created = await githubRelease({ ...args, gh: none.gh })
    assert.deepEqual(
      none.calls.map((call) => call[1]),
      ["view", "create", "download"],
    )
    assert.deepEqual(none.calls[1].slice(-1), ["--draft"])
    assert.deepEqual(
      [created.actions, created.public, created.latest],
      [["create", "verify"], false, undefined],
    )
    const draft = fakeGh({ isDraft: true, assets: [uploaded(name, sha)] }, { [name]: file })
    const checked = await githubRelease({ ...args, gh: draft.gh })
    assert.deepEqual([checked.actions, checked.public], [["verify"], false])
    const published = fakeGh({ isDraft: false, assets: [uploaded(name, sha)] }, { [name]: file })
    assert.equal((await githubRelease({ ...args, gh: published.gh })).public, true)
    // A draft with another tarball stops here, before npm publishes anything.
    const other = join(dir, "other.tgz")
    await writeFile(other, "other bytes")
    await assert.rejects(
      githubRelease({
        ...args,
        gh: fakeGh(
          { isDraft: true, assets: [uploaded(name, sha256("other bytes"))] },
          { [name]: other },
        ).gh,
      }),
      /has ntts9990-goppi-0\.0\.3\.tgz with SHA-256 /,
    )
  })
})

test("a lower version than the latest release is published without becoming latest", async () => {
  await withTarball("0.0.3", async ({ file, sha, dir }) => {
    const name = "ntts9990-goppi-0.0.3.tgz"
    const args = {
      tarball: file,
      expectedSha256: sha,
      tag: "v0.0.3",
      title: "t",
      notes: join(dir, "n"),
    }
    const newer = fakeGh(undefined, { [name]: file }, "v0.0.3", "v0.1.0")
    assert.equal((await githubRelease({ ...args, gh: newer.gh })).latest, false)
    assert.deepEqual(newer.calls.find((call) => call[1] === "create").slice(-1), ["--latest=false"])
    const draft = fakeGh(
      { isDraft: true, assets: [uploaded(name, sha)] },
      { [name]: file },
      "v0.0.3",
      "v0.1.0",
    )
    await githubRelease({ ...args, gh: draft.gh })
    assert.deepEqual(draft.calls.at(-1), [
      "release",
      "edit",
      "v0.0.3",
      "--draft=false",
      "--latest=false",
    ])
    const older = fakeGh(undefined, { [name]: file }, "v0.0.3", "v0.0.2")
    assert.equal((await githubRelease({ ...args, gh: older.gh })).latest, true)
    await assert.rejects(
      githubRelease({
        ...args,
        gh: (call) =>
          call[2] === "--json"
            ? { status: 1, stdout: "", stderr: "HTTP 502" }
            : { status: 1, stdout: "", stderr: "release not found" },
      }),
      /gh release view \(latest\) failed: HTTP 502/,
    )
  })
})

test("a tarball whose upload never completed is deleted and uploaded again", async () => {
  await withTarball("0.0.3", async ({ file, sha, dir }) => {
    const name = "ntts9990-goppi-0.0.3.tgz"
    const args = {
      tarball: file,
      expectedSha256: sha,
      tag: "v0.0.3",
      title: "t",
      notes: join(dir, "n"),
    }
    const apiUrl = "https://api.github.com/repos/o/r/releases/assets/123"
    for (const state of ["starter", "open"]) {
      const { gh, calls } = fakeGh(
        { isDraft: true, assets: [{ name, state, digest: null, apiUrl, id: "RA_x" }] },
        { [name]: file },
      )
      const result = await githubRelease({ ...args, draft: true, gh })
      assert.deepEqual(result.actions, ["replace", "verify"])
      // The release is read again right before the delete.
      assert.deepEqual(
        calls.slice(1, 4).map((call) => call.slice(0, 4)),
        [
          ["release", "view", "v0.0.3", "--json"],
          ["release", "delete-asset", "v0.0.3", name],
          ["release", "upload", "v0.0.3", file],
        ],
      )
      assert.deepEqual(result.deleted, [{ name, id: "123" }])
    }
  })
})

test("an asset whose state is missing or unknown stops, deleting nothing", async () => {
  await withTarball("0.0.3", async ({ file, sha, dir }) => {
    const name = "ntts9990-goppi-0.0.3.tgz"
    const args = {
      tarball: file,
      expectedSha256: sha,
      tag: "v0.0.3",
      title: "t",
      notes: join(dir, "n"),
    }
    for (const isDraft of [true, false])
      for (const asset of [
        { name },
        { name, state: null },
        { name, state: "Uploaded" },
        { name, state: "failed" },
      ]) {
        assert.throws(
          () => releaseActions({ isDraft, assets: [asset] }, name),
          /GitHub reports the unknown asset state .* for ntts9990-goppi-0\.0\.3\.tgz; nothing was deleted/,
        )
        const fake = fakeGh({ isDraft, assets: [asset] }, { [name]: file })
        await assert.rejects(
          githubRelease({ ...args, draft: true, gh: fake.gh }),
          /unknown asset state/,
        )
        assert.deepEqual(
          fake.calls.map(([, command]) => command),
          ["view"],
        )
      }
  })
})

test("an unfinished upload is deleted only while a re-read shows the release is still a draft", async () => {
  await withTarball("0.0.3", async ({ file, sha, dir }) => {
    const name = "ntts9990-goppi-0.0.3.tgz"
    const args = {
      tarball: file,
      expectedSha256: sha,
      tag: "v0.0.3",
      title: "t",
      notes: join(dir, "n"),
      draft: true,
    }
    const starter = { name, state: "starter" }
    for (const [now, why] of [
      [{ isDraft: false, assets: [starter] }, /draft: false, state: "starter"/],
      // A string is not the boolean true.
      [{ isDraft: "true", assets: [starter] }, /draft: "true", state: "starter"/],
      [{ isDraft: true, assets: [uploaded(name, sha)] }, /draft: true, state: "uploaded"/],
      [{ isDraft: true, assets: [] }, /draft: true, state: null/],
      [undefined, /draft: null, state: null/],
    ]) {
      const fake = fakeGh([{ isDraft: true, assets: [starter] }, now], { [name]: file })
      await assert.rejects(githubRelease({ ...args, gh: fake.gh }), (error) => {
        assert.ok(error instanceof ReleaseError)
        assert.match(
          error.message,
          /is no longer a draft with ntts9990-goppi-0\.0\.3\.tgz unfinished/,
        )
        assert.match(error.message, why)
        assert.match(error.message, /nothing was deleted/)
        return true
      })
      assert.ok(
        fake.calls.every(([, command]) => command !== "delete-asset" && command !== "upload"),
      )
    }
  })
})

test("a stop after a delete names the deleted asset instead of saying nothing was deleted", async () => {
  await withTarball("0.0.3", async ({ file, sha, dir }) => {
    const name = "ntts9990-goppi-0.0.3.tgz"
    const other = join(dir, "other.tgz")
    await writeFile(other, "other bytes")
    const args = {
      tarball: file,
      expectedSha256: sha,
      tag: "v0.0.3",
      title: "t",
      notes: join(dir, "n"),
      draft: true,
      sleep: async () => {},
    }
    const starter = {
      name,
      state: "open",
      apiUrl: "https://api.github.com/repos/o/r/releases/assets/77",
    }
    const deletedText = `this run deleted only unfinished uploads from the draft (${name}, id 77)`
    // The upload after the delete fails.
    const upload = fakeGh(
      { isDraft: true, assets: [starter] },
      { [name]: file },
      "v0.0.3",
      undefined,
      {
        upload: true,
      },
    )
    await assert.rejects(githubRelease({ ...args, gh: upload.gh }), (error) => {
      assert.match(error.message, /^gh release upload failed: HTTP 500; /)
      assert.ok(error.message.includes(deletedText))
      assert.doesNotMatch(error.message, /nothing was deleted/)
      return true
    })
    // The bytes uploaded again read back differently.
    const bytes = fakeGh({ isDraft: true, assets: [starter] }, { [name]: other })
    await assert.rejects(githubRelease({ ...args, gh: bytes.gh }), (error) => {
      assert.match(error.message, /with SHA-256 .*, not the verified /)
      assert.ok(error.message.includes(deletedText))
      assert.doesNotMatch(error.message, /nothing was deleted/)
      return true
    })
  })
})

test("a completed upload is downloaded up to three times, ten seconds apart", async () => {
  await withTarball("0.0.3", async ({ file, sha, dir }) => {
    const name = "ntts9990-goppi-0.0.3.tgz"
    const slept = []
    const args = {
      tarball: file,
      expectedSha256: sha,
      tag: "v0.0.3",
      title: "t",
      notes: join(dir, "n"),
      draft: true,
      sleep: async (ms) => {
        slept.push(ms)
      },
    }
    const release = { isDraft: true, assets: [uploaded(name, sha)] }
    const flaky = fakeGh(release, { [name]: file }, "v0.0.3", undefined, { downloads: 2 })
    assert.deepEqual((await githubRelease({ ...args, gh: flaky.gh })).actions, ["verify"])
    assert.deepEqual(slept, [10_000, 10_000])
    slept.length = 0
    const down = fakeGh(release, { [name]: file }, "v0.0.3", undefined, { downloads: 3 })
    await assert.rejects(
      githubRelease({ ...args, gh: down.gh }),
      /could not download ntts9990-goppi-0\.0\.3\.tgz from the GitHub Release v0\.0\.3 to check it after 3 attempts \(HTTP 503\); nothing was deleted/,
    )
    assert.deepEqual(slept, [10_000, 10_000])
    assert.deepEqual(
      down.calls.map(([, command]) => command),
      ["view", "download", "download", "download"],
    )
  })
})

test("a completed upload is checked by its bytes and never deleted", async () => {
  await withTarball("0.0.3", async ({ file, sha, dir }) => {
    const name = "ntts9990-goppi-0.0.3.tgz"
    const other = join(dir, "other.tgz")
    await writeFile(other, "other bytes")
    const args = {
      tarball: file,
      expectedSha256: sha,
      tag: "v0.0.3",
      title: "t",
      notes: join(dir, "n"),
      draft: true,
      sleep: async () => {},
    }
    const noDigest = { name, state: "uploaded", digest: null }
    const run = async (release, files) => {
      const fake = fakeGh(release, files)
      const result = await githubRelease({ ...args, gh: fake.gh }).catch((error) => error)
      assert.ok(
        fake.calls.every(([, command]) => command !== "delete-asset" && command !== "upload"),
        "nothing is deleted or uploaded again",
      )
      return result
    }
    // Uploaded without a digest and with the same bytes: kept as it is.
    assert.deepEqual((await run({ isDraft: true, assets: [noDigest] }, { [name]: file })).actions, [
      "verify",
    ])
    // Uploaded without a digest but with other bytes: stops for a maintainer.
    const changed = await run({ isDraft: true, assets: [noDigest] }, { [name]: other })
    assert.ok(changed instanceof ReleaseError)
    assert.match(
      changed.message,
      new RegExp(
        `has ${name} with SHA-256 ${sha256("other bytes")}, not the verified ${sha}; nothing was deleted: a maintainer checks`,
      ),
    )
    // Uploaded, but the download fails: stops for a maintainer.
    const unreadable = await run({ isDraft: true, assets: [uploaded(name, sha)] }, {})
    assert.ok(unreadable instanceof ReleaseError)
    assert.match(
      unreadable.message,
      /could not download ntts9990-goppi-0\.0\.3\.tgz from the GitHub Release v0\.0\.3 to check it after 3 attempts \(HTTP 502\); nothing was deleted/,
    )
    // A digest must match as well as the downloaded bytes.
    const listed = await run({ isDraft: true, assets: [uploaded(name, A)] }, { [name]: file })
    assert.match(
      listed.message,
      new RegExp(`lists ${name} with digest sha256:${A}, not sha256:${sha}; nothing was deleted`),
    )
    const bytes = await run({ isDraft: true, assets: [uploaded(name, sha)] }, { [name]: other })
    assert.match(bytes.message, /with SHA-256 .*; nothing was deleted/)
    // A published release's upload that never completed: stops, nothing deleted.
    for (const draft of [true, false]) {
      const fake = fakeGh(
        { isDraft: false, assets: [{ name, state: "starter", digest: null }] },
        { [name]: file },
      )
      await assert.rejects(
        githubRelease({ ...args, draft, gh: fake.gh }),
        /the published GitHub Release has ntts9990-goppi-0\.0\.3\.tgz in state "starter".*nothing was deleted/,
      )
      assert.deepEqual(
        fake.calls.map(([, command]) => command),
        ["view"],
      )
    }
  })
})

test("an existing GitHub Release is checked, and a leftover draft is completed and published", async () => {
  await withTarball("0.0.3", async ({ file, sha, dir }) => {
    const name = "ntts9990-goppi-0.0.3.tgz"
    const notes = join(dir, "notes.md")
    const args = { tarball: file, expectedSha256: sha, tag: "v0.0.3", title: "goppi 0.0.3", notes }
    const done = fakeGh(
      { isDraft: false, isPrerelease: false, assets: [uploaded(name, sha)] },
      { [name]: file },
    )
    assert.deepEqual((await githubRelease({ ...args, gh: done.gh })).actions, ["verify"])
    assert.deepEqual(
      done.calls.map((call) => call[1]),
      ["view", "download"],
    )
    const draft = fakeGh({ isDraft: true, isPrerelease: false, assets: [] }, { [name]: file })
    assert.deepEqual((await githubRelease({ ...args, gh: draft.gh })).actions, [
      "upload",
      "verify",
      "undraft",
    ])
    assert.deepEqual(draft.calls.at(-1), [
      "release",
      "edit",
      "v0.0.3",
      "--draft=false",
      "--latest=true",
    ])
    // Another tarball under the same name stops the run before a draft is published.
    const other = join(dir, "other.tgz")
    await writeFile(other, "other bytes")
    const changed = fakeGh(
      { isDraft: true, isPrerelease: false, assets: [uploaded(name, sha256("other bytes"))] },
      { [name]: other },
    )
    await assert.rejects(
      githubRelease({ ...args, gh: changed.gh }),
      new RegExp(`has ${name} with SHA-256 ${sha256("other bytes")}, not the verified ${sha}`),
    )
    assert.deepEqual(
      changed.calls.map((call) => call[1]),
      ["view", "view", "download"],
    )
    await assert.rejects(
      githubRelease({ ...args, gh: fakeGh("error").gh }),
      /gh release view v0\.0\.3 failed: HTTP 502/,
    )
    await assert.rejects(
      githubRelease({ ...args, tag: "v0.0.4", gh: done.gh }),
      /does not match tag v0\.0\.4/,
    )
    await assert.rejects(
      githubRelease({ ...args, title: undefined, gh: done.gh }),
      /needs the title and notes/,
    )
  })
})

test("a prerelease Release is never marked latest", async () => {
  await withTarball("0.0.3-alpha.1", async ({ file, sha, dir }) => {
    const name = "ntts9990-goppi-0.0.3-alpha.1.tgz"
    const { gh, calls } = fakeGh(undefined, { [name]: file }, "v0.0.3-alpha.1")
    const release = { tarball: file, expectedSha256: sha, title: "t", notes: join(dir, "n"), gh }
    await assert.rejects(
      githubRelease({ ...release, tag: "v0.0.3" }),
      /does not match tag v0\.0\.3/,
    )
    await githubRelease({ ...release, tag: "v0.0.3-alpha.1" })
    assert.deepEqual(calls.find((call) => call[1] === "create").slice(-2), [
      "--prerelease",
      "--latest=false",
    ])
  })
})

test("a dry run only reads the GitHub Release and checks a tarball already attached", async () => {
  await withTarball("0.0.3", async ({ file, sha }) => {
    const name = "ntts9990-goppi-0.0.3.tgz"
    const none = fakeGh(undefined)
    assert.deepEqual(
      (await githubRelease({ tarball: file, expectedSha256: sha, dryRun: true, gh: none.gh }))
        .actions,
      ["create"],
    )
    assert.deepEqual(
      none.calls.map((call) => call[1]),
      ["view", "view"],
    )
    const existing = fakeGh({ isDraft: false, assets: [uploaded(name, sha)] }, { [name]: file })
    assert.deepEqual(
      (await githubRelease({ tarball: file, expectedSha256: sha, dryRun: true, gh: existing.gh }))
        .actions,
      ["verify"],
    )
    assert.deepEqual(
      existing.calls.map((call) => call[1]),
      ["view", "download"],
    )
    const draft = fakeGh({ isDraft: true, assets: [] })
    assert.deepEqual(
      (await githubRelease({ tarball: file, expectedSha256: sha, dryRun: true, gh: draft.gh }))
        .actions,
      ["upload", "undraft"],
    )
    assert.deepEqual(
      draft.calls.map((call) => call[1]),
      ["view", "view"],
    )
  })
})

test("the command line names each command's required arguments", () => {
  assert.deepEqual(parseArguments(["tag", "--tag", "v1.0.0", "--notes", "n"]), {
    command: "tag",
    "dry-run": false,
    draft: false,
    tag: "v1.0.0",
    notes: "n",
  })
  assert.deepEqual(
    parseArguments(["github-release", "--tarball", "t", "--expected-sha256", A, "--dry-run"]),
    {
      command: "github-release",
      "dry-run": true,
      draft: false,
      tarball: "t",
      "expected-sha256": A,
    },
  )
  const release = ["github-release", "--tarball", "t", "--expected-sha256", A]
  const named = [...release, "--tag", "v1.0.0", "--title", "x", "--notes", "n"]
  assert.equal(parseArguments([...named, "--draft"]).draft, true)
  assert.throws(() => parseArguments([...release, "--dry-run", "--draft"]), /--draft prepares/)
  assert.throws(
    () => parseArguments(["publish", "--tarball", "t", "--expected-sha256", A, "--draft"]),
    /goes only with github-release/,
  )
  assert.throws(
    () => parseArguments(["github-release", "--tarball", "t", "--expected-sha256", A]),
    /needs --tag/,
  )
  assert.throws(
    () => parseArguments(["publish", "--tarball", "t"]),
    /publish needs --expected-sha256/,
  )
  assert.throws(() => parseArguments(["publish", "--tarball"]), /incomplete argument "--tarball"/)
  assert.throws(
    () => parseArguments(["publish", "--force", "x"]),
    /unknown or incomplete argument "--force"/,
  )
  assert.equal(
    parseArguments(["publish", "--tarball", "t", "--expected-sha256", A, "--submit-only"])[
      "submit-only"
    ],
    true,
  )
  assert.equal(
    parseArguments(["read-back", "--tarball", "t", "--expected-sha256", A]).command,
    "read-back",
  )
  assert.throws(
    () => parseArguments(["read-back", "--tarball", "t", "--expected-sha256", A, "--dry-run"]),
    /read-back does not accept --dry-run/,
  )
  assert.throws(
    () =>
      parseArguments([
        "publish",
        "--tarball",
        "t",
        "--expected-sha256",
        A,
        "--submit-only",
        "--dry-run",
      ]),
    /--submit-only goes only with a real publish/,
  )
  assert.throws(() => parseArguments(["ship"]), /unknown command "ship"/)
  // An empty value is still a value, so the pack step's empty dry-run input reaches pack().
  assert.equal(
    parseArguments([
      "pack",
      "--event",
      "workflow_dispatch",
      "--destination",
      "d",
      "--expected-sha256",
      "",
    ])["expected-sha256"],
    "",
  )
})

test("the CLI prints one JSON line and writes step outputs", async () => {
  await withDir(async (dir) => {
    const repo = await checkout(dir, "0.0.6")
    repo.tag("v0.0.6", `goppi 0.0.6\n\nTarball SHA-256: ${A}\neosa commit: ${E}`)
    const output = join(dir, "..", `${dir.split("/").at(-1)}-output`)
    const notes = join(dir, "..", `${dir.split("/").at(-1)}-notes.md`)
    const summary = join(dir, "..", `${dir.split("/").at(-1)}-summary.md`)
    // A gh on PATH that records its arguments and answers GitHub's comparison with main.
    const bin = join(dir, "..", `${dir.split("/").at(-1)}-bin`)
    const head = repo.git("rev-parse", "HEAD").toString().trim()
    const github = {
      GITHUB_SERVER_URL: "https://github.example",
      GITHUB_REPOSITORY: "owner/repo",
      GITHUB_RUN_ID: "42",
      GITHUB_STEP_SUMMARY: summary,
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      FAKE_GH_ARGS: join(bin, "args"),
      FAKE_GH_STATUS: "behind",
    }
    try {
      await mkdir(bin)
      await writeFile(
        join(bin, "gh"),
        '#!/bin/sh\nprintf "%s " "$@" > "$FAKE_GH_ARGS"\necho "$FAKE_GH_STATUS"\n',
        { mode: 0o755 },
      )
      const script = new URL("../../scripts/release-workflow.mjs", import.meta.url).pathname
      const stdout = execFileSync(
        process.execPath,
        [script, "tag", "--tag", "v0.0.6", "--notes", notes],
        {
          cwd: dir,
          env: { ...process.env, ...github, GITHUB_OUTPUT: output },
          encoding: "utf8",
        },
      )
      assert.equal(JSON.parse(stdout).sha256, A)
      assert.equal(JSON.parse(stdout).eosa_commit, E)
      assert.equal(
        await readFile(github.FAKE_GH_ARGS, "utf8"),
        `api repos/owner/repo/compare/main...${head} --jq .status `,
      )
      assert.equal(
        await readFile(output, "utf8"),
        `sha256=${A}\neosa_commit=${E}\ntitle=goppi 0.0.6\n`,
      )
      assert.equal(
        await readFile(notes, "utf8"),
        `goppi 0.0.6\n\nTarball SHA-256: ${A}\neosa commit: ${E}\n`,
      )
      // The run summary starts with what the maintainer who pushed the tag hands over.
      const header = (expected, eosaCommit = expected) =>
        summaryHeader({
          title: "Release v0.0.6",
          rows: [
            ["Repository", "owner/repo"],
            ["Tag", "`v0.0.6`"],
            ["Commit", `\`${head}\``],
            ["Expected tarball SHA-256 (tag message)", expected],
            ["eosa commit (tag message)", eosaCommit],
          ],
          context: runContext(github),
        })
      assert.equal(await readFile(summary, "utf8"), header(`\`${A}\``, `\`${E}\``))
      // A refused tag exits 1 with the reason, writes no outputs and says why in the summary.
      await rm(output)
      await rm(summary)
      repo.tag("v0.0.6", "goppi 0.0.6", "--force")
      assert.throws(
        () =>
          execFileSync(process.execPath, [script, "tag", "--tag", "v0.0.6", "--notes", notes], {
            cwd: dir,
            env: { ...process.env, ...github, GITHUB_OUTPUT: output },
            stdio: "pipe",
          }),
        (error) => error.status === 1 && /has no `Tarball SHA-256: /.test(error.stderr),
      )
      await assert.rejects(readFile(output), { code: "ENOENT" })
      assert.equal(
        await readFile(summary, "utf8"),
        `${header("not read: the tag was refused")}- **Stopped:** the tag message has no \`Tarball SHA-256: <64 lowercase hex digits>\` line\n`,
      )
      // A well-formed tag on a commit main does not contain is refused the same way.
      await rm(summary)
      repo.tag("v0.0.6", `goppi 0.0.6\n\nTarball SHA-256: ${A}\neosa commit: ${E}`, "--force")
      assert.throws(
        () =>
          execFileSync(process.execPath, [script, "tag", "--tag", "v0.0.6", "--notes", notes], {
            cwd: dir,
            env: { ...process.env, ...github, FAKE_GH_STATUS: "ahead", GITHUB_OUTPUT: output },
            stdio: "pipe",
          }),
        (error) => error.status === 1 && /which main does not contain/.test(error.stderr),
      )
      await assert.rejects(readFile(output), { code: "ENOENT" })
      assert.match(
        await readFile(summary, "utf8"),
        /not read: the tag was refused [^\n]*\n[\s\S]*- \*\*Stopped:\*\* v0\.0\.6 names [0-9a-f]{40}, which main does not contain \(GitHub compares it as "ahead"\)/,
      )
      // So is a tag whose pair list lacks the release's own candidate pair.
      const incomplete = join(bin, "incomplete-pairs.mjs")
      const module = JSON.stringify(new URL("../../scripts/release-workflow.mjs", import.meta.url))
      await writeFile(
        incomplete,
        `import { main, RELEASE_PAIRS } from ${module}\nRELEASE_PAIRS["0.0.6"].pop()\nawait main(process.argv.slice(2))\n`,
      )
      assert.throws(
        () =>
          execFileSync(process.execPath, [incomplete, "tag", "--tag", "v0.0.6", "--notes", notes], {
            cwd: dir,
            env: { ...process.env, ...github, GITHUB_OUTPUT: output },
            stdio: "pipe",
          }),
        (error) => error.status === 1 && /lists no candidate pair of goppi/.test(error.stderr),
      )
      await assert.rejects(readFile(output), { code: "ENOENT" })
    } finally {
      await rm(output, { force: true })
      await rm(notes, { force: true })
      await rm(summary, { force: true })
      await rm(bin, { recursive: true, force: true })
    }
  })
})

test("the run summary header names the run and how to re-run its failed jobs", () => {
  const context = runContext({
    GITHUB_SERVER_URL: "https://github.example",
    GITHUB_REPOSITORY: "owner/repo",
    GITHUB_RUN_ID: "42",
  })
  assert.equal(
    summaryHeader({ title: "Release v1.0.0", rows: [["Tag", "`v1.0.0`"]], context }),
    [
      "## Release v1.0.0",
      "",
      "| | |",
      "| --- | --- |",
      "| Tag | `v1.0.0` |",
      "| Run | https://github.example/owner/repo/actions/runs/42 |",
      "",
      "If a job fails, re-run only the failed jobs with `gh run rerun 42 --failed --repo owner/repo`; a re-run publish job asks for the `npm` approval again.",
      "",
      "",
    ].join("\n"),
  )
  // Outside GitHub Actions the command still reads as a template.
  assert.equal(
    runContext({}).runUrl,
    "https://github.com/<owner>/<repository>/actions/runs/<run-id>",
  )
})

test("the job summary line names the first failed step", () => {
  const context = runContext({ GITHUB_REPOSITORY: "owner/repo", GITHUB_RUN_ID: "42" })
  const steps = {
    checkout: { outcome: "success", conclusion: "success" },
    tag: { outcome: "success", conclusion: "success" },
    "full-gate": { outcome: "failure", conclusion: "failure" },
    acceptance: { outcome: "skipped", conclusion: "skipped" },
  }
  const rerun = "`gh run rerun 42 --failed --repo owner/repo`"
  assert.equal(
    jobSummaryLine({ job: "Verify", status: "success", steps: {}, context }),
    "\n**Verify: passed.**\n",
  )
  assert.equal(
    jobSummaryLine({ job: "Verify", status: "failure", steps, context }),
    `\n**Verify failed at step \`full-gate\`.** Re-run only the failed jobs with ${rerun}.\n`,
  )
  assert.equal(
    jobSummaryLine({ job: "Verify", status: "failure", steps: {}, context }),
    `\n**Verify failed.** Re-run only the failed jobs with ${rerun}.\n`,
  )
  assert.equal(
    jobSummaryLine({ job: "Verify", status: "cancelled", steps: {}, context }),
    `\n**Verify was cancelled.** Re-run only the failed jobs with ${rerun}.\n`,
  )
})

test("each result has one summary line: the pack, npm, its read-back and the GitHub Release", () => {
  const context = runContext({ GITHUB_REPOSITORY: "owner/repo", GITHUB_RUN_ID: "42" })
  const url = "https://github.com/owner/repo/releases/tag/v1.0.0"
  const npm = { name: "x", version: "1.0.0", channel: "latest", sha256: A, registry_sha256: A }
  const release = { tag: "v1.0.0", asset: "x-1.0.0.tgz", sha256: A, public: true }
  assert.equal(
    resultLine("pack", { package: "x-1.0.0.tgz", sha256: A, expected: true }, context),
    `- Packed \`x-1.0.0.tgz\` with SHA-256 \`${A}\`: equals the expected SHA-256.\n`,
  )
  assert.equal(
    resultLine(
      "eosa-tag",
      {
        eosa_tag: "v1.0.0",
        accepted_commit: E,
        accepted_ahead_by: 3,
        tested_commit: "d".repeat(40),
        tested_ahead_by: 0,
      },
      context,
    ),
    `- eosa \`v1.0.0\` contains \`${E}\`, which accepted the exchange contract. The tag is 3 commits ahead of it.\n- eosa \`v1.0.0\` contains \`${"d".repeat(40)}\`, which the release gate tested. The tag is 0 commits ahead of it.\n`,
  )
  assert.match(
    resultLine("pack", { package: "x", sha256: A, expected: false }, context),
    /no expected SHA-256 was given/,
  )
  assert.equal(
    resultLine("publish", { ...npm, npm: "publish", dry_run: false }, context),
    `- npm: published \`x@1.0.0\` to \`latest\`.\n- npm read-back: the registry tarball's SHA-256 \`${A}\` equals the expected SHA-256.\n`,
  )
  assert.match(
    resultLine("publish", { ...npm, npm: "skip", dry_run: false }, context),
    /^- npm: skipped the publication; npm already had `x@1\.0\.0` with these bytes\.\n- npm read-back: /,
  )
  assert.match(
    resultLine(
      "publish",
      { ...npm, npm: "publish", dry_run: false, registry_sha256: undefined },
      context,
    ),
    /npm read-back: pending in the next job/,
  )
  assert.match(
    resultLine("read-back", npm, context),
    /npm read-back: `x@1\.0\.0` tarball SHA-256 `a+` equals the approved SHA-256/,
  )
  assert.match(
    resultLine("publish", { ...npm, npm: "publish", dry_run: true }, context),
    /^- npm \(plan\): the publish job would publish `x@1\.0\.0` to `latest`; `npm publish --dry-run` passed/,
  )
  assert.match(
    resultLine("publish", { ...npm, npm: "skip", dry_run: true }, context),
    /would skip the publication/,
  )
  assert.equal(
    resultLine(
      "github-release",
      { ...release, actions: ["create", "verify"], latest: true, dry_run: false },
      context,
    ),
    `- GitHub Release: create, then checked \`x-1.0.0.tgz\` (SHA-256 equals the expected one), marked latest: ${url}\n`,
  )
  assert.match(
    resultLine(
      "github-release",
      { ...release, actions: ["verify", "undraft"], latest: false, dry_run: false },
      context,
    ),
    /^- GitHub Release: undraft, then checked `x-1\.0\.0\.tgz` \(SHA-256 equals the expected one\), not marked latest: /,
  )
  assert.equal(
    resultLine(
      "github-release",
      {
        ...release,
        actions: ["replace", "verify"],
        deleted: [{ name: "x-1.0.0.tgz", id: "77" }],
        public: false,
        dry_run: false,
      },
      context,
    ),
    `- GitHub Release draft: deleted the unfinished upload \`x-1.0.0.tgz\` (id 77), replace, then checked \`x-1.0.0.tgz\` (SHA-256 equals the expected one); it stays a draft until npm serves the same bytes: ${url}\n`,
  )
  assert.equal(
    resultLine(
      "github-release",
      { ...release, actions: ["create", "verify"], public: false, dry_run: false },
      context,
    ),
    `- GitHub Release draft: create, then checked \`x-1.0.0.tgz\` (SHA-256 equals the expected one); it stays a draft until npm serves the same bytes: ${url}\n`,
  )
  assert.match(
    resultLine("github-release", { ...release, actions: ["verify"], dry_run: false }, context),
    /^- GitHub Release: already published; checked /,
  )
  assert.match(
    resultLine("github-release", { ...release, actions: ["verify"], dry_run: true }, context),
    /already has `x-1\.0\.0\.tgz` with these bytes; the publish job would change nothing/,
  )
  // The plan's read-only token cannot see a draft, so a planned create says so.
  assert.equal(
    resultLine(
      "github-release",
      { ...release, actions: ["create"], latest: true, dry_run: true },
      context,
    ),
    `- GitHub Release (plan): the publish job would create ${url}, marked latest. This job's read-only token cannot see a draft Release; the publish job prepares the Release as a draft and checks its tarball before npm.\n`,
  )
  assert.equal(
    resultLine(
      "github-release",
      { ...release, actions: ["upload", "undraft"], latest: false, dry_run: true },
      context,
    ),
    `- GitHub Release (plan): the publish job would upload, undraft ${url}, not marked latest.\n`,
  )
})

// The release workflow: what its check accepts, and the changes it must refuse.
const workflowPath = ".github/workflows/release.yml"
const releaseWorkflow = await read(workflowPath).catch(() =>
  read(["release", "public-snapshot", "overlay", ".github", "workflows", "release.yml"].join("/")),
)

test("the release workflow starts from a tag push or a dry run and keeps decisions in the script", () => {
  assertReleaseWorkflow(releaseWorkflow)
})

// Release v0.0.5 stopped at test:e2e:statistics-cross with `spawnSync uv ENOENT`: the verify job
// runs every acceptance stage, and that stage needs the uv version it checks.
test("the CI acceptance job and the release verify job install the uv the statistics cross-check requires", async () => {
  const stage = await read("tests/e2e/statistics-cross-installed.mjs")
  const version = /\/\^uv (\d+\\\.\d+\\\.\d+)\/u/.exec(stage)?.[1].replaceAll("\\", "")
  assert.ok(version, "the statistics cross-check names the uv version it requires")
  const ci = workflowJobs(await read(".github/workflows/ci.yml")).get("acceptance")
  const verify = workflowJobs(releaseWorkflow).get("verify")
  for (const [job, stages] of [
    [ci, 'run: node scripts/quality.mjs acceptance --ci-stage="$STAGE"\n'],
    [verify, "run: node scripts/release-workflow.mjs acceptance\n"],
  ]) {
    const python = job.indexOf("uses: actions/setup-python@")
    const uv = job.indexOf(
      `run: python -m pip install --disable-pip-version-check uv==${version}\n`,
    )
    const run = job.indexOf(stages)
    assert.ok(python !== -1 && python < uv && uv < run, stages)
    assert.match(job.slice(python, uv), /^ {10}python-version: '3\.12'$/m)
  }
})

/** Fails unless every limit of the readback job is at least 10 minutes longer than the npm wait. */
function assertReadBackFits(workflow, { attempts, delayMs, timeoutMs }) {
  const readback = workflowJobs(workflow).get("readback")
  const limits = [...readback.matchAll(/^\s+timeout-minutes: (\S+)$/gm)].map(([, limit]) => +limit)
  assert.ok(limits.length > 0, "the readback job has a timeout-minutes")
  const wait = Math.max((attempts * delayMs) / 60_000, timeoutMs / 60_000)
  for (const limit of limits)
    assert.ok(
      limit >= wait + 10,
      `the readback job stops after ${limit} minutes, but its npm read-back can wait ${wait}; keep the timeout-minutes of release.yml at least 10 minutes above READ_BACK_ATTEMPTS, READ_BACK_DELAY_MS and READ_BACK_TIMEOUT_MS`,
    )
}

test("the readback job outlasts the longest wait for npm", () => {
  const wait = {
    attempts: READ_BACK_ATTEMPTS,
    delayMs: READ_BACK_DELAY_MS,
    timeoutMs: READ_BACK_TIMEOUT_MS,
  }
  assertReadBackFits(releaseWorkflow, wait)
  const job = /^( {2}readback:\n[\s\S]*?^ {4}timeout-minutes: )\d+\n/m
  // One side changed without the other.
  for (const [workflow, changed] of [
    [releaseWorkflow.replace(job, "$120\n"), wait],
    [releaseWorkflow, { ...wait, attempts: READ_BACK_ATTEMPTS * 2 }],
    [releaseWorkflow, { ...wait, delayMs: READ_BACK_DELAY_MS * 2 }],
    [releaseWorkflow, { ...wait, timeoutMs: READ_BACK_TIMEOUT_MS * 2 }],
  ])
    assert.throws(() => assertReadBackFits(workflow, changed), assert.AssertionError)
})

const replaceIn = (from, to) => (workflow) => {
  assert.ok(workflow.includes(from), `the workflow contains ${JSON.stringify(from)}`)
  return workflow.replace(from, to)
}
const releaseMutations = [
  ...["publish", "read-back"].map((command) => [
    `a ${command} step that does not name the tag`,
    (workflow) => {
      const step = new RegExp(
        `(scripts/release-workflow\\.mjs ${command} .*) --tag "\\$RELEASE_TAG"(?! --title)`,
      )
      assert.match(workflow, step)
      return workflow.replace(step, "$1")
    },
  ]),
  [
    "a publish job that does not wait for the installed pairs",
    replaceIn("    needs: [verify, plan, candidate-pairs]\n", "    needs: [verify, plan]\n"),
  ],
  [
    "a release without the pair check before npm",
    (workflow) =>
      workflow
        .replace(/^ {2}candidate-pairs:\n(?: {4}.*\n)+\n/m, "")
        .replace("[verify, plan, candidate-pairs]", "[verify, plan]"),
  ],
  [
    "a pair check before npm that reads the published version",
    replaceIn(["      package: $", "{{ needs.verify.outputs.package }}\n\n"].join(""), "\n"),
  ],
  [
    "an eosa commit written in the workflow",
    replaceIn(
      ["      eosa_commit: $", "{{ needs.verify.outputs.eosa_commit }}\n"].join(""),
      `      eosa_commit: ${E}\n`,
    ),
  ],
  [
    "a pair check after npm that skips readback",
    replaceIn("    needs: [verify, readback]\n", "    needs: [verify, publish]\n"),
  ],
  [
    "a pair check that can run during a dry run",
    replaceIn(
      "    if: github.event_name == 'push'\n    permissions:\n      contents: read\n",
      "    if: github.event_name != ''\n    permissions:\n      contents: read\n",
    ),
  ],
  [
    "a pair check with write permission",
    replaceIn(
      "    permissions:\n      contents: read\n    uses:",
      "    permissions:\n      contents: write\n    uses:",
    ),
  ],
  ["a pull request trigger", replaceIn("on:\n", "on:\n  pull_request:\n")],
  ["a required dispatch input", replaceIn("        required: false\n", "        required: true\n")],
  [
    "a write token for every job",
    replaceIn("permissions:\n  contents: read\n", "permissions:\n  contents: write\n"),
  ],
  ["a publish job without the environment", replaceIn("    environment: npm\n", "")],
  [
    "a publish job on a manual run",
    replaceIn(
      "    if: github.event_name == 'push'\n    runs-on",
      "    if: github.event_name != ''\n    runs-on",
    ),
  ],
  [
    "a plan job with the environment",
    replaceIn(
      "    needs: verify\n    runs-on: ubuntu-latest\n",
      "    needs: verify\n    environment: npm\n    runs-on: ubuntu-latest\n",
    ),
  ],
  [
    "a plan job only on a manual run",
    replaceIn(
      "    needs: verify\n    runs-on: ubuntu-latest\n",
      "    needs: verify\n    if: github.event_name == 'workflow_dispatch'\n    runs-on: ubuntu-latest\n",
    ),
  ],
  [
    "a publish job that does not wait for the plan",
    replaceIn(
      "    needs: [verify, plan, candidate-pairs]\n",
      "    needs: [verify, candidate-pairs]\n",
    ),
  ],
  [
    "a tag read that cannot ask GitHub about main",
    // The first tag step's token, written without a template-like string literal.
    replaceIn(
      ["          GH_TOKEN: $", "{{ github.token }}\n          RELEASE_TAG"].join(""),
      "          RELEASE_TAG",
    ),
  ],
  [
    "npm before the Release draft",
    (workflow) => {
      const draft = /^ {6}# Before npm, with a token[\s\S]*? --draft\n/m.exec(workflow)[0]
      return workflow
        .replace(draft, "")
        .replace("      # Only after the registry", `${draft}      # Only after the registry`)
    },
  ],
  [
    "a draft step that makes the Release public",
    replaceIn(
      ' --notes "$RUNNER_TEMP/release-notes.md" --draft\n',
      ' --notes "$RUNNER_TEMP/release-notes.md"\n',
    ),
  ],
  [
    "a plan job that publishes",
    replaceIn(
      ' --expected-sha256 "$PACKED_SHA256" --dry-run\n      - name: Plan the GitHub',
      ' --expected-sha256 "$PACKED_SHA256"\n      - name: Plan the GitHub',
    ),
  ],
  [
    "a plan job that writes",
    replaceIn(
      "    needs: verify\n    runs-on: ubuntu-latest\n",
      "    needs: verify\n    permissions:\n      contents: write\n    runs-on: ubuntu-latest\n",
    ),
  ],
  [
    "a tag push that only dry-runs",
    replaceIn('--tag "$RELEASE_TAG" --submit-only\n', '--tag "$RELEASE_TAG" --dry-run\n'),
  ],
  [
    "the tag read after the install",
    (workflow) => {
      const step = /^ {6}# Before anything is installed[\s\S]*?(?=^ {6}- id: install\n)/m.exec(
        workflow,
      )[0]
      return workflow
        .replace(step, "")
        .replace("      - name: Pack one tarball\n", `${step}      - name: Pack one tarball\n`)
    },
  ],
  [
    "no check of the released eosa tag",
    (workflow) => workflow.replace(/^ {6}- name: Check the released eosa tag\n(?: {8}.*\n)+/m, ""),
  ],
  [
    "an eosa tag check that never runs",
    replaceIn(
      "        id: eosa-tag\n        if: github.event_name == 'push'\n",
      "        id: eosa-tag\n        if: github.event_name == 'none'\n",
    ),
  ],
  [
    "an eosa tag check without the tag message's eosa commit",
    replaceIn(
      "steps.tag.outputs.eosa_commit }}\n        run: node scripts/release-workflow.mjs eosa-tag",
      "github.sha }}\n        run: node scripts/release-workflow.mjs eosa-tag",
    ),
  ],
  [
    "a pack without the tag's SHA-256",
    replaceIn("steps.tag.outputs.sha256 || inputs.sha256", "inputs.sha256"),
  ],
  [
    "the Release before npm",
    (workflow) => {
      const release =
        /^ {6}# Only after the registry[\s\S]*?--notes "\$RUNNER_TEMP\/release-notes\.md"\n/m.exec(
          workflow,
        )[0]
      return workflow
        .replace(release, "")
        .replace(
          "      # Publishes unless npm already has",
          `${release}      # Publishes unless npm already has`,
        )
    },
  ],
  [
    "a direct npm publish",
    replaceIn("      - name: Install zsh", "      - run: npm publish\n      - name: Install zsh"),
  ],
  [
    "a direct GitHub Release",
    replaceIn(
      "      - name: Install zsh",
      "      - run: gh release create v1\n      - name: Install zsh",
    ),
  ],
  [
    "a second pack",
    replaceIn("      - name: Install zsh", "      - run: pnpm pack\n      - name: Install zsh"),
  ],
  ["a step without an ID", replaceIn("        id: zsh\n", "")],
  [
    "a summary step that runs only on success",
    // The first summary step's condition, written without a template-like string literal.
    replaceIn(["        if: $", "{{ !cancelled() }}\n"].join(""), ""),
  ],
  [
    "a job without the summary step",
    (workflow) =>
      workflow.replace(
        /\n {6}# Last, after a failure too[^\n]*\n {6}- name: Summarize the job\n(?: {8}.*\n)+(?=\n {2}# Before the approval)/,
        "\n",
      ),
  ],
  [
    "a hidden failure",
    replaceIn(
      "        run: node scripts/release-workflow.mjs acceptance\n",
      "        run: node scripts/release-workflow.mjs acceptance || true\n",
    ),
  ],
]

for (const [name, mutate] of releaseMutations)
  test(`the release workflow check refuses ${name}`, () => {
    const mutated = mutate(releaseWorkflow)
    assert.notEqual(mutated, releaseWorkflow)
    assert.throws(() => assertReleaseWorkflow(mutated), assert.AssertionError)
  })

test("a release version needs an installed pair list with its own default and candidate pairs", async () => {
  for (const [version, pairs] of Object.entries(RELEASE_PAIRS))
    assert.equal(releasePairs(`v${version}`), pairs)
  // The Release workflow stops at the tag of a version that has no list.
  const { version: current } = JSON.parse(await read("package.json"))
  assert.equal(releasePairs(`v${current}`), RELEASE_PAIRS[current])
  for (const tag of ["v9.9.9", "v0.0.6-rc.1", "0.0.6", "vtoString"])
    assert.throws(() => releasePairs(tag), /lists no installed pairs/, tag)
  const own = (profile) => ({ goppi: "0.0.6", eosa: "0.0.6", profile })
  const older = { goppi: "0.0.5", eosa: "0.0.5" }
  for (const [pairs, missing] of [
    [[], "default"],
    [[own("candidate"), { ...older, profile: "default" }], "default"],
    [[own("default"), { ...older, profile: "candidate" }], "candidate"],
  ])
    assert.throws(
      () => releasePairs("v0.0.6", { "0.0.6": pairs }),
      new RegExp(`lists no ${missing} pair of goppi 0\\.0\\.6 with eosa 0\\.0\\.6`),
    )
})

const pairWorkflow = await read(".github/workflows/published-pairs.yml")

test("the pair workflow takes the eosa commit from its caller and pins none itself", () => {
  // eosa's commit records the goppi commit, so a goppi file that also named the eosa commit could
  // never be part of the commit eosa recorded.
  assertPairWorkflow(pairWorkflow)
  assert.match(pairWorkflow, /\non:\n {2}workflow_call:\n/)
  assert.doesNotMatch(pairWorkflow, /eosa\S*: ["']?[0-9a-f]{40}/i)
  assert.doesNotMatch(pairWorkflow, /\n {2}release:\n|refs\/heads\/main|ls-remote|: write\b/)
})

const packedCheck =
  "      - name: Check the pairs with the packed tarball\n        if: inputs.package != ''\n"
const publishedCheck =
  "      - name: Check the pairs with the published tarball\n        if: inputs.package == ''\n"
for (const [name, mutate] of [
  [
    "an environment for the whole workflow",
    replaceIn("\njobs:\n", "\nenv:\n  NODE_OPTIONS: --import ./exit.mjs\n\njobs:\n"),
  ],
  [
    "defaults for the whole workflow",
    replaceIn("\njobs:\n", "\ndefaults:\n  run:\n    working-directory: docs\n\njobs:\n"),
  ],
  [
    "a skipped job",
    replaceIn(
      "  installed-pairs:\n",
      "  installed-pairs:\n    if: github.event_name == 'workflow_dispatch'\n",
    ),
  ],
  [
    "a job condition after the steps",
    (workflow) => `${workflow}    if: github.event_name == 'workflow_dispatch'\n`,
  ],
  [
    "a skipped check of the packed tarball",
    replaceIn(packedCheck, packedCheck.replace("!= ''", "== 'none'")),
  ],
  [
    "a skipped check of the published tarball",
    replaceIn(publishedCheck, publishedCheck.replace("== ''", "== 'none'")),
  ],
  [
    "every check skipped",
    (workflow) => workflow.replace(/if: inputs\.package [!=]= ''/g, "if: inputs.package == 'none'"),
  ],
  [
    "no check of the packed tarball",
    (workflow) =>
      workflow.replace(/( {6}- name: Check the pairs with the packed tarball\n)(?: {8}.*\n)+/, ""),
  ],
  ["a check without the tarball SHA-256", replaceIn(' --goppi-sha256 "$GOPPI_SHA256"', "")],
])
  test(`the pair workflow check refuses ${name}`, () => {
    const mutated = mutate(pairWorkflow)
    assert.notEqual(mutated, pairWorkflow)
    // The message says what to check and what to update when the change is intended.
    assert.throws(() => assertPairWorkflow(mutated), {
      name: "AssertionError",
      message: /check that every call still runs one .*, then update assertPairWorkflow in /,
    })
  })

test("every release workflow command parses across verify, plan, submit and readback", () => {
  // Every script command in the workflow parses, with placeholder values for its variables.
  const commands = [...releaseWorkflow.matchAll(/node scripts\/release-workflow\.mjs (.*)$/gm)].map(
    (match) => match[1].replace(/"[^"]*"/g, "x").split(" "),
  )
  assert.deepEqual(
    commands.map((args) => parseArguments(args).command),
    [
      ...["tag", "eosa-tag", "pack", "acceptance", "summary"],
      ...["publish", "github-release", "summary"],
      ...["tag", "github-release", "publish", "summary"],
      ...["tag", "read-back", "github-release", "summary"],
    ],
  )
})
