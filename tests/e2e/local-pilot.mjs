import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { installConsumerDependencies } from "./consumer-install.mjs"
import { releaseTarballIn } from "./release-tarball.mjs"

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url))
const temporaryRoot = await mkdtemp(join(tmpdir(), "goppi-local-pilot-"))
let invocationEnvironment

try {
  assert.ok(Number(process.versions.node.split(".")[0]) >= 20)
  await releaseTarballIn(repositoryRoot, temporaryRoot)
  const packageTarball = await findPackedTarball(temporaryRoot)
  const consumerDirectory = join(temporaryRoot, "consumer")
  await writeConsumer(consumerDirectory, packageTarball)
  installConsumerDependencies(consumerDirectory)

  const blockedRunnerDirectory = join(temporaryRoot, "blocked-runner")
  const blockedRunnerLog = join(temporaryRoot, "unexpected-pi-invocations.log")
  await mkdir(blockedRunnerDirectory)
  await writeFile(
    join(blockedRunnerDirectory, "pi"),
    `#!/bin/sh\nprintf 'unexpected pi invocation\\n' >> "$GOPPI_FIXTURE_PI_LOG"\nexit 99\n`,
  )
  await chmod(join(blockedRunnerDirectory, "pi"), 0o755)
  invocationEnvironment = {
    GOPPI_FIXTURE_PI_LOG: blockedRunnerLog,
    PATH: `${blockedRunnerDirectory}:${process.env.PATH ?? ""}`,
  }

  const targetDirectory = join(consumerDirectory, "harness")
  await mkdir(join(targetDirectory, "skills", "verification"), { recursive: true })
  await writeFile(
    join(targetDirectory, "skills", "verification", "SKILL.md"),
    [
      "# Verification",
      "<!-- GOPPI:EVOLVE:verification:START -->",
      "Report completion when the task is done.",
      "<!-- GOPPI:EVOLVE:verification:END -->",
      "",
    ].join("\n"),
  )
  const beforeTarget = await fingerprint(targetDirectory)
  const bin = join(consumerDirectory, "node_modules", ".bin", "goppi")

  invoke(bin, consumerDirectory, ["init", "--target", "./harness", "--json"])
  const drafted = invoke(bin, consumerDirectory, ["evalset", "draft", "--fixture", "--json"])
  assert.equal(drafted.status, "success")
  const draftDigest = drafted.data.draft_digest
  assert.match(draftDigest, /^sha256:[a-f0-9]{64}$/)

  const approved = invoke(bin, consumerDirectory, [
    "evalset",
    "approve",
    "--fixture",
    "--draft",
    draftDigest,
    "--reviewer",
    "fixture-human-reviewer",
    "--json",
  ])
  assert.equal(approved.data.decision, "approved")
  assert.equal(approved.data.synthetic_only, true)
  const partitioned = invoke(bin, consumerDirectory, [
    "evalset",
    "partition",
    "--fixture",
    "--draft",
    draftDigest,
    "--json",
  ])
  assert.ok(partitioned.data.explore_case_ids.length > 0)
  assert.ok(partitioned.data.confirm_case_ids.length > 0)

  const paused = invoke(bin, consumerDirectory, [
    "cycle",
    "--fixture",
    "--draft",
    draftDigest,
    "--pause-after",
    "same_batch",
    "--json",
  ])
  assert.equal(paused.data.status, "paused")
  assert.equal(paused.data.next_stage, "held_in")
  const resumed = invoke(bin, consumerDirectory, [
    "cycle",
    "--fixture",
    "--draft",
    draftDigest,
    "--resume",
    paused.data.run_id,
    "--json",
  ])
  assert.equal(resumed.data.status, "stopped")
  assert.equal(resumed.data.classification, "indeterminate")
  assert.equal(resumed.data.lifecycle_state, "screened")
  assertAuthority(resumed.data)

  const run = invoke(bin, consumerDirectory, ["run", "--fixture", "--draft", draftDigest, "--json"])
  const measurement = invoke(bin, consumerDirectory, [
    "measure",
    "--fixture",
    "--draft",
    draftDigest,
    "--json",
  ])
  const gate = invoke(bin, consumerDirectory, [
    "gate",
    "--fixture",
    "--draft",
    draftDigest,
    "--json",
  ])
  assert.equal(run.data.replay_mode, "recorded_replay")
  assert.equal(run.data.verifier, "synthetic-replay-verifier-v1")
  assert.equal(measurement.data.profile, "stable")
  assert.equal(measurement.data.receipt_digests.length, 3)
  assert.equal(gate.data.classification, "indeterminate")
  assert.equal(gate.data.lifecycle_state, "screened")
  assertAuthority(gate.data)

  const proposal = invoke(bin, consumerDirectory, [
    "propose",
    "--fixture",
    "--draft",
    draftDigest,
    "--json",
  ])
  assert.equal(proposal.data.kind, "proposal")
  assert.equal(proposal.data.authority.human_review, "required")
  assert.equal(proposal.data.authority.apply_authorized, false)
  assert.equal(proposal.data.authority.merge_authorized, false)
  const report = invoke(bin, consumerDirectory, [
    "report",
    "--fixture",
    "--draft",
    draftDigest,
    "--proposal",
    proposal.data.proposal_digest,
    "--json",
  ])
  assert.equal(report.data.classification, "indeterminate")
  assert.equal(report.data.lifecycle_state, "screened")
  assert.equal(report.data.synthetic_policy, "declared")
  assertAuthority(report.data.authority)

  const runArtifacts = join(consumerDirectory, ".goppi", "runs")
  const beforeRunArtifacts = await fingerprint(runArtifacts)
  const proposalName = proposal.data.proposal_digest.slice("sha256:".length)
  const reportName = report.data.report_digest.slice("sha256:".length)
  const proposalJson = join(consumerDirectory, ".goppi", "proposals", `${proposalName}.json`)
  const proposalDiff = join(consumerDirectory, ".goppi", "proposals", `${proposalName}.diff`)
  const reportJson = join(consumerDirectory, ".goppi", "reports", `${reportName}.json`)
  const authoritativeBytes = await Promise.all(
    [proposalJson, proposalDiff, reportJson].map((path) => readFile(path, "hex")),
  )
  const repeated = invoke(bin, consumerDirectory, [
    "cycle",
    "--fixture",
    "--draft",
    draftDigest,
    "--json",
  ])
  const repeatedProposal = invoke(bin, consumerDirectory, [
    "propose",
    "--fixture",
    "--draft",
    draftDigest,
    "--json",
  ])
  const repeatedReport = invoke(bin, consumerDirectory, [
    "report",
    "--fixture",
    "--draft",
    draftDigest,
    "--proposal",
    proposal.data.proposal_digest,
    "--json",
  ])
  assert.equal(repeated.data.content_digest, resumed.data.content_digest)
  assert.deepEqual(repeated.data.stage_artifacts, resumed.data.stage_artifacts)
  assert.deepEqual(repeatedProposal.data, proposal.data)
  assert.deepEqual(repeatedReport.data, report.data)
  assert.equal(await fingerprint(runArtifacts), beforeRunArtifacts)
  assert.deepEqual(
    await Promise.all(
      [proposalJson, proposalDiff, reportJson].map((path) => readFile(path, "hex")),
    ),
    authoritativeBytes,
  )
  assert.equal(await fingerprint(targetDirectory), beforeTarget)
  await assert.rejects(stat(blockedRunnerLog), { code: "ENOENT" })

  process.stdout.write(
    `${JSON.stringify({
      status: "pass",
      package: basename(packageTarball),
      draft_digest: draftDigest,
      run_id: resumed.data.run_id,
      cycle_digest: resumed.data.content_digest,
      stage_digests: resumed.data.stage_artifacts.map((artifact) => artifact.content_digest),
      proposal_digest: proposal.data.proposal_digest,
      report_digest: report.data.report_digest,
      artifact_fingerprint: beforeRunArtifacts,
      target_fingerprint: beforeTarget,
      authority: {
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
      },
    })}\n`,
  )
} finally {
  await rm(temporaryRoot, { force: true, recursive: true })
}

function invoke(bin, cwd, args) {
  const result = spawnSync(bin, args, {
    cwd,
    encoding: "utf8",
    env: invocationEnvironment,
  })
  assert.equal(result.signal, null, result.stderr)
  assert.equal(result.status, 0, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`)
  assert.equal(result.stderr, "")
  return JSON.parse(result.stdout)
}

function assertAuthority(value) {
  assert.equal(value.human_review, "required")
  assert.equal(value.merge_authorized, false)
  assert.equal(value.revert_authorized, false)
}

async function findPackedTarball(directory) {
  const tarballs = (await readdir(directory)).filter((name) => name.endsWith(".tgz"))
  assert.equal(tarballs.length, 1)
  return tarballs[0]
}

async function writeConsumer(directory, tarball) {
  await mkdir(directory)
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify(
      {
        name: "goppi-local-pilot-consumer",
        private: true,
        type: "module",
        dependencies: { "@ntts9990/goppi": `file:../${basename(tarball)}` },
      },
      null,
      2,
    ),
  )
}

async function fingerprint(root) {
  const entries = []
  await visit(root, root, entries)
  return createHash("sha256").update(entries.join("\n")).digest("hex")
}

async function visit(root, directory, entries) {
  for (const name of (await readdir(directory)).sort()) {
    const path = join(directory, name)
    const info = await stat(path)
    if (info.isDirectory()) {
      await visit(root, path, entries)
    } else {
      entries.push(`${relative(root, path)}\0${await readFile(path, "hex")}`)
    }
  }
}
