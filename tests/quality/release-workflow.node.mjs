import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { gzipSync } from "node:zlib"

import {
  acceptance,
  channelOf,
  expectedPackSha256,
  githubRelease,
  jobSummaryLine,
  pack,
  parseArguments,
  parseTagMessage,
  publicationAction,
  publish,
  ReleaseError,
  readReleaseTag,
  registrySha256,
  releaseActions,
  resultLine,
  runContext,
  summaryHeader,
  supportsTrustedPublishing,
} from "../../scripts/release-workflow.mjs"
import { assertReleaseWorkflow } from "./ci-workflow.mjs"

const read = (path) => readFile(new URL(`../../${path}`, import.meta.url), "utf8")
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")
const A = "a".repeat(64)
const B = "b".repeat(64)

// The message of the v0.0.2 tag, the first release, which already named its tarball this way.
const RELEASED = `goppi 0.0.2

Package: @ntts9990/goppi 0.0.2 (ntts9990-goppi-0.0.2.tgz)
Tarball SHA-256: 4be9ced74fa640273e2d0a1a7f5bb6b4aa80af3cceee61ae54a66c6ba25ff499
Snapshot tree digest: sha256:076f4e7ca8994fa04cc4fd764aa6ee1446450599b11d26d9dfec906d327c9aec

Companion release: eosa 0.0.2 and eosa-core 0.0.2 on PyPI.
`

test("the tag message gives the Release title, the tarball SHA-256 and the notes", () => {
  assert.deepEqual(parseTagMessage(RELEASED), {
    title: "goppi 0.0.2",
    sha256: "4be9ced74fa640273e2d0a1a7f5bb6b4aa80af3cceee61ae54a66c6ba25ff499",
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

test("the release tag must be annotated, match package.json and name the checked-out commit", async () => {
  await withDir(async (dir) => {
    const repo = await checkout(dir, "0.0.3")
    repo.tag("v0.0.3", `goppi 0.0.3\n\nTarball SHA-256: ${A}`)
    const head = repo.git("rev-parse", "HEAD").toString().trim()
    assert.deepEqual(await readReleaseTag("v0.0.3", dir), {
      tag: "v0.0.3",
      commit: head,
      title: "goppi 0.0.3",
      sha256: A,
      notes: `goppi 0.0.3\n\nTarball SHA-256: ${A}\n`,
    })
    await assert.rejects(
      readReleaseTag("v0.0.4", dir),
      /does not match package\.json version 0\.0\.3/,
    )
    await assert.rejects(readReleaseTag("0.0.3", dir), /is not a release tag/)
    repo.commit()
    await assert.rejects(
      readReleaseTag("v0.0.3", dir),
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
  await assert.rejects(
    registrySha256(
      "@scope/x",
      "1.0.0",
      options({ [url]: { versions: {}, time: { "1.0.0": "2026-01-01" } } }),
    ),
    /was removed; npm never accepts that version again/,
  )
  await assert.rejects(registrySha256("@scope/x", "1.0.0", options({ [url]: 503 })), /answered 503/)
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

test("a GitHub Release is created, completed or only checked", () => {
  const asset = "x.tgz"
  assert.deepEqual(releaseActions(undefined, asset), ["create", "verify"])
  const published = { isDraft: false, assets: [{ name: asset }] }
  assert.deepEqual(releaseActions(published, asset), ["verify"])
  assert.deepEqual(releaseActions({ ...published, assets: [] }, asset), ["upload", "verify"])
  assert.deepEqual(releaseActions({ isDraft: true, assets: [{ name: asset }] }, asset), [
    "verify",
    "undraft",
  ])
  assert.deepEqual(releaseActions({ isDraft: true, assets: [{ name: "y.tgz" }] }, asset), [
    "upload",
    "verify",
    "undraft",
  ])
})

/** A gh that keeps one release in memory and records every call. */
function fakeGh(release, files = {}, expectedTag = "v0.0.3") {
  const calls = []
  const gh = (args) => {
    calls.push(args)
    const [, command, tag] = args
    if (command === "view") {
      if (release === "error") return { status: 1, stdout: "", stderr: "HTTP 502" }
      return release === undefined
        ? { status: 1, stdout: "", stderr: "release not found" }
        : { status: 0, stdout: JSON.stringify(release), stderr: "" }
    }
    if (command === "download") {
      const name = args[args.indexOf("--pattern") + 1]
      const dir = args[args.indexOf("--dir") + 1]
      execFileSync("cp", [files[name], join(dir, name)])
      return { status: 0, stdout: "", stderr: "" }
    }
    assert.ok(["create", "upload", "edit"].includes(command), command)
    assert.equal(tag, expectedTag)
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
      ["release view", "release create", "release download"],
    )
    assert.deepEqual(calls[1], [
      "release",
      "create",
      "v0.0.3",
      file,
      "--verify-tag",
      "--title",
      "goppi 0.0.3",
      "--notes-file",
      notes,
      "--latest",
    ])
    assert.deepEqual(result, {
      tag: "v0.0.3",
      asset: name,
      sha256: sha,
      actions: ["create", "verify"],
      dry_run: false,
    })
  })
})

test("an existing GitHub Release is checked, and a leftover draft is completed and published", async () => {
  await withTarball("0.0.3", async ({ file, sha, dir }) => {
    const name = "ntts9990-goppi-0.0.3.tgz"
    const notes = join(dir, "notes.md")
    const args = { tarball: file, expectedSha256: sha, tag: "v0.0.3", title: "goppi 0.0.3", notes }
    const done = fakeGh(
      { isDraft: false, isPrerelease: false, assets: [{ name }] },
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
    assert.deepEqual(draft.calls.at(-1), ["release", "edit", "v0.0.3", "--draft=false", "--latest"])
    // Another tarball under the same name stops the run before a draft is published.
    const other = join(dir, "other.tgz")
    await writeFile(other, "other bytes")
    const changed = fakeGh(
      { isDraft: true, isPrerelease: false, assets: [{ name }] },
      { [name]: other },
    )
    await assert.rejects(
      githubRelease({ ...args, gh: changed.gh }),
      new RegExp(`has ${name} with SHA-256 ${sha256("other bytes")}, not the verified ${sha}`),
    )
    assert.deepEqual(
      changed.calls.map((call) => call[1]),
      ["view", "download"],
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
      ["view"],
    )
    const existing = fakeGh({ isDraft: false, assets: [{ name }] }, { [name]: file })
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
      ["view"],
    )
  })
})

test("the command line names each command's required arguments", () => {
  assert.deepEqual(parseArguments(["tag", "--tag", "v1.0.0", "--notes", "n"]), {
    command: "tag",
    "dry-run": false,
    tag: "v1.0.0",
    notes: "n",
  })
  assert.deepEqual(
    parseArguments(["github-release", "--tarball", "t", "--expected-sha256", A, "--dry-run"]),
    { command: "github-release", "dry-run": true, tarball: "t", "expected-sha256": A },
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
    const repo = await checkout(dir, "0.0.3")
    repo.tag("v0.0.3", `goppi 0.0.3\n\nTarball SHA-256: ${A}`)
    const output = join(dir, "..", `${dir.split("/").at(-1)}-output`)
    const notes = join(dir, "..", `${dir.split("/").at(-1)}-notes.md`)
    const summary = join(dir, "..", `${dir.split("/").at(-1)}-summary.md`)
    const head = repo.git("rev-parse", "HEAD").toString().trim()
    const github = {
      GITHUB_SERVER_URL: "https://github.example",
      GITHUB_REPOSITORY: "owner/repo",
      GITHUB_RUN_ID: "42",
      GITHUB_STEP_SUMMARY: summary,
    }
    try {
      const script = new URL("../../scripts/release-workflow.mjs", import.meta.url).pathname
      const stdout = execFileSync(
        process.execPath,
        [script, "tag", "--tag", "v0.0.3", "--notes", notes],
        {
          cwd: dir,
          env: { ...process.env, ...github, GITHUB_OUTPUT: output },
          encoding: "utf8",
        },
      )
      assert.equal(JSON.parse(stdout).sha256, A)
      assert.equal(await readFile(output, "utf8"), `sha256=${A}\ntitle=goppi 0.0.3\n`)
      assert.equal(await readFile(notes, "utf8"), `goppi 0.0.3\n\nTarball SHA-256: ${A}\n`)
      // The run summary starts with what the maintainer who pushed the tag hands over.
      const header = (expected) =>
        summaryHeader({
          title: "Release v0.0.3",
          rows: [
            ["Repository", "owner/repo"],
            ["Tag", "`v0.0.3`"],
            ["Commit", `\`${head}\``],
            ["Expected tarball SHA-256 (tag message)", expected],
          ],
          context: runContext(github),
        })
      assert.equal(await readFile(summary, "utf8"), header(`\`${A}\``))
      // A refused tag exits 1 with the reason, writes no outputs and says why in the summary.
      await rm(output)
      await rm(summary)
      repo.tag("v0.0.3", "goppi 0.0.3", "--force")
      assert.throws(
        () =>
          execFileSync(process.execPath, [script, "tag", "--tag", "v0.0.3", "--notes", notes], {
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
    } finally {
      await rm(output, { force: true })
      await rm(notes, { force: true })
      await rm(summary, { force: true })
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
  const release = { tag: "v1.0.0", asset: "x-1.0.0.tgz", sha256: A }
  assert.equal(
    resultLine("pack", { package: "x-1.0.0.tgz", sha256: A, expected: true }, context),
    `- Packed \`x-1.0.0.tgz\` with SHA-256 \`${A}\`: equals the expected SHA-256.\n`,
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
    resultLine("publish", { ...npm, npm: "publish", dry_run: true }, context),
    /would publish `x@1\.0\.0` to `latest`; `npm publish --dry-run` passed/,
  )
  assert.match(
    resultLine("publish", { ...npm, npm: "skip", dry_run: true }, context),
    /would skip the publication/,
  )
  assert.equal(
    resultLine(
      "github-release",
      { ...release, actions: ["create", "verify"], dry_run: false },
      context,
    ),
    `- GitHub Release: create, then checked \`x-1.0.0.tgz\` (SHA-256 equals the expected one): ${url}\n`,
  )
  assert.match(
    resultLine("github-release", { ...release, actions: ["verify"], dry_run: false }, context),
    /^- GitHub Release: already published; checked /,
  )
  assert.match(
    resultLine("github-release", { ...release, actions: ["verify"], dry_run: true }, context),
    /already has `x-1\.0\.0\.tgz` with these bytes; a tag push would change nothing/,
  )
  assert.match(
    resultLine("github-release", { ...release, actions: ["create"], dry_run: true }, context),
    /a tag push would create https:/,
  )
})

// The release workflow: what its check accepts, and the changes it must refuse.
const workflowPath = ".github/workflows/release.yml"
const releaseWorkflow = await read(workflowPath).catch(() => undefined)

test("the release workflow starts from a tag push or a dry run and keeps decisions in the script", {
  skip: releaseWorkflow === undefined && "the development tree checks its overlay copy",
}, () => {
  assertReleaseWorkflow(releaseWorkflow)
})

const replaceIn = (from, to) => (workflow) => {
  assert.ok(workflow.includes(from), `the release workflow contains ${JSON.stringify(from)}`)
  return workflow.replace(from, to)
}
const releaseMutations = [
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
    "a dry run with the environment",
    replaceIn(
      "    if: github.event_name == 'workflow_dispatch'\n",
      "    if: github.event_name == 'workflow_dispatch'\n    environment: npm\n",
    ),
  ],
  [
    "a dry run that publishes",
    replaceIn(
      ' --expected-sha256 "$PACKED_SHA256" --dry-run\n      - name: Plan the GitHub',
      ' --expected-sha256 "$PACKED_SHA256"\n      - name: Plan the GitHub',
    ),
  ],
  [
    "a dry run that writes",
    replaceIn(
      "    if: github.event_name == 'workflow_dispatch'\n",
      "    if: github.event_name == 'workflow_dispatch'\n    permissions:\n      contents: write\n",
    ),
  ],
  [
    "a tag push that only dry-runs",
    replaceIn(
      '--tag "$RELEASE_TAG"\n      # Only after',
      '--tag "$RELEASE_TAG" --dry-run\n      # Only after',
    ),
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
        /\n {6}# Last, after a failure too[^\n]*\n {6}- name: Summarize the job\n(?: {8}.*\n)+(?=\n {2}publish:)/,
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
  test(`the release workflow check refuses ${name}`, {
    skip: releaseWorkflow === undefined && "the development tree checks its overlay copy",
  }, () => {
    const mutated = mutate(releaseWorkflow)
    assert.notEqual(mutated, releaseWorkflow)
    assert.throws(() => assertReleaseWorkflow(mutated), assert.AssertionError)
  })

test("the dry run needs no tag: its pack input is optional and its commands carry --dry-run", {
  skip: releaseWorkflow === undefined && "the development tree checks its overlay copy",
}, () => {
  // Every script command in the workflow parses, with placeholder values for its variables.
  const commands = [...releaseWorkflow.matchAll(/node scripts\/release-workflow\.mjs (.*)$/gm)].map(
    (match) => match[1].replace(/"[^"]*"/g, "x").split(" "),
  )
  assert.deepEqual(
    commands.map((args) => parseArguments(args).command),
    [
      ...["tag", "pack", "acceptance", "summary"],
      ...["tag", "publish", "github-release", "summary"],
      ...["publish", "github-release", "summary"],
    ],
  )
})
