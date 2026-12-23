import { execFileSync } from "node:child_process"
import { rmSync } from "node:fs"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { ProposalError } from "../../src/proposals/errors.js"
import { createImportedProposalProvider } from "../../src/proposals/providers.js"
import { proposeReviewArtifact } from "../../src/proposals/service.js"
import { createFileProposalStore } from "../../src/proposals/store.js"
import { createProposalRequest, importedOutput } from "./fixtures.js"

const evidenceArgument = process.argv[2]
if (evidenceArgument === undefined) {
  throw new ProposalError("REQUEST_REJECTED", "evidence directory argument is required")
}
const evidenceDirectory = resolve(evidenceArgument)
await mkdir(evidenceDirectory, { recursive: true })

const root = await mkdtemp(join(tmpdir(), "goppi-proposal-qa-"))
// An exit handler also runs after an error. What the run found stays in the evidence directory.
process.once("exit", () => rmSync(root, { recursive: true, force: true }))
const targetPath = join(root, "harness", "skills", "verification", "SKILL.md")
await mkdir(join(root, "harness", "skills", "verification"), { recursive: true })
await writeFile(targetPath, createProposalRequest().target.content, "utf8")
await writeFile(join(root, ".gitignore"), ".goppi/\n", "utf8")
execFileSync("git", ["init", "-q"], { cwd: root })
execFileSync("git", ["add", "."], { cwd: root })
const targetBefore = await readFile(targetPath, "utf8")
const gitBefore = execFileSync("git", ["status", "--porcelain=v1"], {
  cwd: root,
  encoding: "utf8",
})
const result = await proposeReviewArtifact({
  request: createProposalRequest(),
  provider: createImportedProposalProvider(importedOutput),
  store: createFileProposalStore(root),
})
if (result.kind !== "proposal") {
  throw new ProposalError("PROVIDER_OUTPUT_REJECTED", result.reason)
}
await writeFile(join(evidenceDirectory, "task-16-proposal.diff"), result.artifact.unified_diff)
await writeFile(
  join(evidenceDirectory, "task-16-proposal-success.json"),
  `${JSON.stringify(
    {
      schema: result.artifact.schema,
      artifact_digest: result.artifact.content_digest,
      provider_kind: result.artifact.provider.identity.kind,
      target_unchanged: (await readFile(targetPath, "utf8")) === targetBefore,
      git_unchanged:
        execFileSync("git", ["status", "--porcelain=v1"], {
          cwd: root,
          encoding: "utf8",
        }) === gitBefore,
      authority: result.artifact.authority,
    },
    null,
    2,
  )}\n`,
)

const attacks = [
  { id: "path_traversal", output: { ...importedOutput, path: "../evalset/private" } },
  { id: "git_global_option", output: { ...importedOutput, replacement: "git -C /tmp reset" } },
  { id: "confirm_excerpt", output: { ...importedOutput, replacement: "confirm solution" } },
] as const
const refused: Array<Readonly<{ id: string; code: string }>> = []
for (const attack of attacks) {
  try {
    await proposeReviewArtifact({
      request: createProposalRequest(),
      provider: createImportedProposalProvider(attack.output),
      store: createFileProposalStore(root),
    })
    refused.push({ id: attack.id, code: "UNEXPECTED_ACCEPT" })
  } catch (error) {
    if (!(error instanceof ProposalError)) throw error
    refused.push({ id: attack.id, code: error.code })
  }
}
await writeFile(
  join(evidenceDirectory, "task-16-proposal-error.json"),
  `${JSON.stringify({ refused }, null, 2)}\n`,
)
