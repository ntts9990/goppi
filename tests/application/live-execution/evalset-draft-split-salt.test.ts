import { createHash } from "node:crypto"
import {
  chmod,
  link,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import { Base64Salt32Schema } from "../../../src/contracts/common.js"
import { calculateSplitPolicyDigest } from "../../../src/evalset/digests.js"
import { assignSplit } from "../../../src/evalset/split.js"
import { writeImmutableProjectJson } from "../../../src/project/immutable-artifacts.js"
import {
  CALL_CASE_IDS,
  CASE_IDS,
  callSpec,
  createProject,
  curatedSpec,
  DraftSchema,
  listFiles,
  PRE_RULE,
  policy,
  RefusalSchema,
  removeProjects,
  requiredCase,
  saltWithBothSplits,
  saltWithOneSplit,
  syntheticSpec,
} from "./split-salt-cli-fixture.js"

const CHANGE_WARNING =
  "Changing the salt or confirm_fraction changes the split of existing cases; if this evaluation set already has candidate results, use a new evalset_id."
const KEPT_SALT = Buffer.alloc(32, 9).toString("base64")

/** A valid record of this evalset_id, padded with JSON whitespace to exactly this many bytes. */
function paddedRecord(evalsetId: string, bytes: number): string {
  const record = JSON.stringify({
    evalset_id: evalsetId,
    salt: KEPT_SALT,
    schema: "goppi.private_split_salt.v1",
  })
  return `${record}${" ".repeat(bytes - record.length - 1)}\n`
}

afterEach(removeProjects)

describe("goppi evalset draft split salt", () => {
  it("refuses a salt written in a curated spec before writing anything, in JSON and human form", async () => {
    const project = await createProject()
    await project.writeSpec(curatedSpec({ salt: "a-person-chose-this-salt" }))
    const before = await project.files()

    const drafted = await project.draft()
    const human = await project.draft("--human")

    expect(drafted.exitCode).toBe(3)
    const refused = RefusalSchema.parse(drafted.result)
    expect(refused).toMatchObject({
      code: "COMMAND_INPUT_INVALID",
      data: { failure_code: "SPLIT_SALT_SUPPLIED", invalid_fields: ["split_policy.salt"] },
    })
    expect(refused.data.remediation).toContain("Remove split_policy.salt")
    expect(refused.data.remediation).toContain(CHANGE_WARNING)
    expect(human.exitCode).toBe(3)
    expect(human.stdout.trimEnd().split("\n")).toEqual([
      "goppi evalset: refused (SPLIT_SALT_SUPPLIED)",
      "Invalid fields: split_policy.salt",
      `Remediation: ${refused.data.remediation}`,
    ])
    expect(await project.files()).toEqual(before)
  })

  it.each([
    ["an empty", ""],
    ["a null", null],
  ])("refuses %s salt in a curated spec with the same guidance", async (_name, salt) => {
    const project = await createProject()
    await project.writeSpec(curatedSpec({ salt }))
    const before = await project.files()

    const drafted = await project.draft()

    expect(RefusalSchema.parse(drafted.result).data).toMatchObject({
      failure_code: "SPLIT_SALT_SUPPLIED",
      invalid_fields: ["split_policy.salt"],
    })
    expect(await project.files()).toEqual(before)
  })

  it("keeps the general input refusal for an empty synthetic fixture salt", async () => {
    const project = await createProject()
    await project.writeSpec(syntheticSpec({ salt: "" }))

    const drafted = await project.draft()

    expect(RefusalSchema.parse(drafted.result)).toMatchObject({
      code: "COMMAND_INPUT_INVALID",
      data: { failure_code: "LOCAL_COMMAND_INPUT_INVALID" },
    })
  })

  it("generates a private 32-byte salt for a curated spec and reuses it on a redraft", async () => {
    const project = await createProject()
    await project.writeSpec(curatedSpec())

    const drafted = await project.draft()
    const output = DraftSchema.parse(drafted.result).data
    const salt = await project.draftSalt(output.draft_digest)
    const record = await project.record("split-salt-curated-v1")

    expect(drafted.exitCode).toBe(0)
    expect(output.split_salt_record).toBe("created")
    expect((await project.storedDraft(output.draft_digest)).split_salt_origin).toBe(
      "csprng_generated",
    )
    expect(Base64Salt32Schema.parse(salt)).toBe(salt)
    expect(Buffer.from(salt, "base64")).toHaveLength(32)
    expect(record.text).toBe(
      `${JSON.stringify({
        evalset_id: "split-salt-curated-v1",
        salt,
        schema: "goppi.private_split_salt.v1",
        split_policy_digest: calculateSplitPolicyDigest(policy(salt)),
      })}\n`,
    )
    expect(record.mode).toBe(0o600)
    expect(record.directoryMode).toBe(0o700)
    const splits = CASE_IDS.map((caseId) => assignSplit(caseId, policy(salt)))
    expect(splits).toContain("explore")
    expect(splits).toContain("confirm")
    expect(drafted.stdout).not.toContain(salt)

    const beforeIdempotentDraft = await snapshotProjectFiles(project.root)
    const redrafted = DraftSchema.parse((await project.draft()).result).data
    expect(redrafted).toMatchObject({
      draft_digest: output.draft_digest,
      split_salt_record: "reused",
      approval_spec_status: "existing_preserved",
    })
    expect((await project.storedDraft(redrafted.draft_digest)).split_salt_origin).toBe(
      "csprng_generated",
    )
    expect(await snapshotProjectFiles(project.root)).toEqual(beforeIdempotentDraft)
  })

  it("refuses a mixed backup before changing its key, draft reference, or sealed result", async () => {
    const id = "split-salt-curated-v1"
    const saltA = saltWithBothSplits(CASE_IDS)
    const saltB = differentSalt(CASE_IDS, saltA)
    const sealed = await createProject()
    await sealed.writeRecord(id, { salt: saltA })
    await sealed.writeSpec(curatedSpec({ evalsetId: id }))
    const draftA = DraftSchema.parse((await sealed.draft()).result).data
    await sealed.writeApproval(CASE_IDS)
    expect((await sealed.approve(draftA.draft_digest)).exitCode).toBe(0)

    const otherTime = await createProject()
    await otherTime.writeRecord(id, { salt: saltB })
    await otherTime.writeSpec(curatedSpec({ evalsetId: id }))
    const draftB = DraftSchema.parse((await otherTime.draft()).result).data

    await copyAssignmentFiles(otherTime.root, sealed.root)
    await sealed.writeSpec(curatedSpec({ evalsetId: id }))
    const before = await snapshotProjectFiles(sealed.root)

    const refused = RefusalSchema.parse((await sealed.draft()).result)

    expect(refused.data.failure_code).toBe("SPLIT_ASSIGNMENT_MISMATCH")
    expect(await snapshotProjectFiles(sealed.root)).toEqual(before)
    expect(
      Object.hasOwn(
        before,
        `evalset/approved/${digestHex(draftA.draft_digest)}/approval-receipt.json`,
      ),
    ).toBe(true)
    expect(Object.hasOwn(before, `evalset/draft/${digestHex(draftB.draft_digest)}.json`)).toBe(true)
  })

  it("refuses an orphan generated draft when its key is missing, without recreating the alias", async () => {
    const project = await createProject()
    await project.writeSpec(curatedSpec())
    const first = DraftSchema.parse((await project.draft()).result).data
    await rm(join(project.root, project.recordPath("split-salt-curated-v1")))
    await rm(join(project.root, ".goppi/local-references/draft/split-salt-curated-v1.json"))
    const before = await snapshotProjectFiles(project.root)

    const refused = RefusalSchema.parse((await project.draft()).result)

    expect(refused.data.failure_code).toBe("SPLIT_SALT_RECORD_MISSING")
    expect(await snapshotProjectFiles(project.root)).toEqual(before)
    expect(Object.hasOwn(before, `evalset/draft/${digestHex(first.draft_digest)}.json`)).toBe(true)
    expect(Object.hasOwn(before, "local-references/draft/split-salt-curated-v1.json")).toBe(false)
  })

  it.each([
    ["missing", "SPLIT_SALT_RECORD_MISSING", async (path: string) => rm(path)],
    [
      "damaged",
      "SPLIT_SALT_RECORD_INVALID",
      async (path: string) => writeFile(path, "{", { mode: 0o600 }),
    ],
    ["unreadable", "PATH_INVALID", async (path: string) => chmod(path, 0o644)],
  ] as const)(
    "refuses a %s key with an existing draft and leaves the whole project snapshot unchanged",
    async (_name, failureCode, damage) => {
      const project = await createProject()
      await project.writeSpec(curatedSpec())
      await project.draft()
      await damage(join(project.root, project.recordPath("split-salt-curated-v1")))
      const before = await snapshotProjectFiles(project.root)

      const refused = RefusalSchema.parse((await project.draft()).result)

      expect(refused.data.failure_code).toBe(failureCode)
      expect(await snapshotProjectFiles(project.root)).toEqual(before)
    },
  )

  it("refuses an unreadable current draft reference before replacing it", async () => {
    const project = await createProject()
    await project.writeSpec(curatedSpec())
    await project.draft()
    const reference = join(project.root, ".goppi/local-references/draft/split-salt-curated-v1.json")
    await writeFile(reference, "{ damaged reference", { mode: 0o600 })
    const before = await snapshotProjectFiles(project.root)

    const refused = RefusalSchema.parse((await project.draft()).result)

    expect(refused.data.failure_code).toBe("SPLIT_ASSIGNMENT_UNVERIFIABLE")
    expect(await snapshotProjectFiles(project.root)).toEqual(before)
  })

  it("maps a conflicting private confirmation to the evalset storage error", async () => {
    const project = await createProject()
    await project.writeSpec(curatedSpec())
    const first = DraftSchema.parse((await project.draft()).result).data
    const privateConfirmPath = join(
      project.root,
      ".goppi/evalset/private",
      digestHex(first.evalset_digest),
      "confirm.json",
    )
    const conflictingBytes = "conflicting private confirmation\n"
    await writeFile(privateConfirmPath, conflictingBytes, { mode: 0o600 })

    const refused = RefusalSchema.parse((await project.draft()).result)

    expect(refused.data.failure_code).toBe("IMMUTABLE_ARTIFACT_EXISTS")
    expect(await readFile(privateConfirmPath, "utf8")).toBe(conflictingBytes)
  })

  it("recovers an interrupted immutable draft prefix only with its original key", async () => {
    const project = await createProject()
    await project.writeSpec(curatedSpec())
    const first = DraftSchema.parse((await project.draft()).result).data
    const draftFiles = await listFiles(join(project.root, ".goppi/evalset/draft"))
    expect(draftFiles).toHaveLength(1)
    const draftPath = draftFiles[0]
    if (draftPath === undefined) throw new Error("missing interrupted draft")
    const draftBytes = await readFile(draftPath)
    const privateConfirmPath = join(
      project.root,
      ".goppi/evalset/private",
      digestHex(first.evalset_digest),
      "confirm.json",
    )
    const privateConfirmBytes = await readFile(privateConfirmPath)
    const privateExplorePath = join(
      project.root,
      ".goppi/evalset/private",
      digestHex(first.evalset_digest),
      "explore.json",
    )
    const privateExploreBytes = await readFile(privateExplorePath)
    const keyPath = join(project.root, project.recordPath("split-salt-curated-v1"))
    const originalKey = await readFile(keyPath)
    const referencePath = join(
      project.root,
      ".goppi/local-references/draft/split-salt-curated-v1.json",
    )
    const referenceBytes = await readFile(referencePath)
    const approvalPath = join(
      project.root,
      ".goppi/authoring",
      `evalset-approval-${digestHex(first.draft_digest)}.json`,
    )
    const approvalBytes = await readFile(approvalPath)

    // Model interruption after the draft write, before confirm, explore, reference, or worksheet.
    await rm(join(project.root, ".goppi/evalset/private", digestHex(first.evalset_digest)), {
      recursive: true,
    })
    await rm(referencePath)
    await rm(approvalPath)

    await project.writeRecord("split-salt-curated-v1", {
      salt: differentSalt(CASE_IDS, JSON.parse(originalKey.toString()).salt as string),
    })
    const beforeMixedRetry = await snapshotProjectFiles(project.root)
    const mixedRetry = RefusalSchema.parse((await project.draft()).result)
    expect(mixedRetry.data.failure_code).toBe("SPLIT_ASSIGNMENT_MISMATCH")
    expect(await snapshotProjectFiles(project.root)).toEqual(beforeMixedRetry)
    await writeFile(keyPath, originalKey, { mode: 0o600 })

    const recovered = DraftSchema.parse((await project.draft()).result).data
    expect(recovered.draft_digest).toBe(first.draft_digest)
    expect(recovered.split_salt_record).toBe("reused")
    expect(await readFile(draftPath)).toEqual(draftBytes)
    expect(await readFile(privateConfirmPath)).toEqual(privateConfirmBytes)
    expect(await readFile(privateExplorePath)).toEqual(privateExploreBytes)
    expect(await readFile(referencePath)).toEqual(referenceBytes)
    expect(await readFile(approvalPath)).toEqual(approvalBytes)
    expect(await readFile(keyPath)).toEqual(originalKey)
    expect(await project.record("split-salt-curated-v1")).toMatchObject({ mode: 0o600 })
  })

  it("finishes an interrupted approval prefix when every saved byte matches the same seal", async () => {
    const project = await createProject()
    await project.writeRecord("split-salt-curated-v1", { salt: saltWithBothSplits(CASE_IDS) })
    await project.writeSpec(curatedSpec())
    const drafted = DraftSchema.parse((await project.draft()).result).data
    const stored = JSON.parse(
      await readFile(
        join(project.root, ".goppi/evalset/draft", `${digestHex(drafted.draft_digest)}.json`),
        "utf8",
      ),
    ) as { evalset: unknown }
    await writeImmutableProjectJson(
      project.root,
      `.goppi/evalset/approved/${digestHex(drafted.draft_digest)}/evalset.json`,
      stored.evalset,
    )
    await project.writeApproval(CASE_IDS)

    const approved = await project.approve(drafted.draft_digest)

    expect(approved.exitCode).toBe(0)
    expect(await project.approvalReceipt(drafted.draft_digest)).toMatchObject({
      draft_digest: drafted.draft_digest,
      decision: "approved",
    })
  })

  it("keeps the salt and existing assignments across edits under one evalset_id", async () => {
    const project = await createProject()
    await project.writeSpec(curatedSpec())
    const first = DraftSchema.parse((await project.draft()).result).data
    const salt = await project.draftSalt(first.draft_digest)

    const edited = curatedSpec({ extraCase: true })
    edited.cases[0] = { ...requiredCase(edited.cases[0]), instruction: "An edited instruction." }
    await project.writeSpec(edited)
    const second = DraftSchema.parse((await project.draft()).result).data

    expect(second.draft_digest).not.toBe(first.draft_digest)
    expect(second.split_salt_record).toBe("reused")
    expect(await project.draftSalt(second.draft_digest)).toBe(salt)
    expect((await project.storedDraft(second.draft_digest)).split_salt_origin).toBe(
      "csprng_generated",
    )

    await project.writeSpec(curatedSpec({ evalsetId: "split-salt-curated-v2" }))
    const other = DraftSchema.parse((await project.draft()).result).data
    expect(other.split_salt_record).toBe("created")
    expect(await project.draftSalt(other.draft_digest)).not.toBe(salt)
  })

  it("draws a fresh salt in every project, so production drafting is not deterministic", async () => {
    const salts = []
    for (const _ of [1, 2]) {
      const project = await createProject()
      await project.writeSpec(curatedSpec())
      const drafted = DraftSchema.parse((await project.draft()).result).data
      salts.push(await project.draftSalt(drafted.draft_digest))
    }
    expect(salts[0]).not.toBe(salts[1])
  })

  it("refuses when 64 draws leave a split empty and writes nothing", async () => {
    const project = await createProject()
    await project.writeSpec(curatedSpec({ confirmFraction: 5e-324 }))
    const before = await project.files()

    const drafted = await project.draft()

    expect(drafted.exitCode).toBe(3)
    const refused = RefusalSchema.parse(drafted.result)
    expect(refused).toMatchObject({
      code: "COMMAND_FAILED",
      data: { failure_code: "PARTITION_INCOMPLETE" },
    })
    expect(refused.data.remediation).toContain("64 random salts")
    expect(refused.data.remediation).toContain(CHANGE_WARNING)
    expect(await project.files()).toEqual(before)
  })

  it("refuses instead of drawing again when the kept salt leaves this case set's split empty", async () => {
    const project = await createProject()
    const caseIds = CASE_IDS.slice(0, 2)
    const salt = saltWithOneSplit(caseIds)
    await project.writeRecord("split-salt-two-cases", { salt })
    await project.writeSpec(curatedSpec({ evalsetId: "split-salt-two-cases", caseIds }))
    const recordBefore = (await project.record("split-salt-two-cases")).text

    const drafted = await project.draft()

    expect(RefusalSchema.parse(drafted.result).data.failure_code).toBe("PARTITION_INCOMPLETE")
    expect((await project.record("split-salt-two-cases")).text).toBe(recordBefore)
    expect(await listFiles(join(project.root, ".goppi/evalset/draft"))).toEqual([])
  })

  it.each([
    ["truncated JSON", (_salt: string) => "{"],
    [
      "another schema",
      (salt: string) =>
        JSON.stringify({ evalset_id: "split-salt-curated-v1", salt, schema: "goppi.other.v1" }),
    ],
    [
      "another evalset_id",
      (salt: string) =>
        JSON.stringify({
          evalset_id: "split-salt-curated-v9",
          salt,
          schema: "goppi.private_split_salt.v1",
        }),
    ],
    [
      "a 43-character salt",
      (salt: string) =>
        JSON.stringify({
          evalset_id: "split-salt-curated-v1",
          salt: salt.slice(0, 43),
          schema: "goppi.private_split_salt.v1",
        }),
    ],
  ])(
    "refuses a record with %s as a failed private record, not invalid input",
    async (_name, text) => {
      const project = await createProject()
      await project.writeRecord("split-salt-curated-v1", {
        text: text(Buffer.alloc(32, 9).toString("base64")),
      })
      await project.writeSpec(curatedSpec())

      const refused = RefusalSchema.parse((await project.draft()).result)

      expect(refused).toMatchObject({
        code: "COMMAND_FAILED",
        data: { failure_code: "SPLIT_SALT_RECORD_INVALID" },
      })
      expect(refused.data.remediation).toContain(project.recordPath("split-salt-curated-v1"))
      expect(refused.data.remediation).toContain(CHANGE_WARNING)
      expect(await listFiles(join(project.root, ".goppi/evalset/draft"))).toEqual([])
    },
  )

  it("refuses a record whose bytes are not UTF-8 as damaged, not as an unsafe path", async () => {
    const project = await createProject()
    await project.writeRecord("split-salt-curated-v1", { salt: KEPT_SALT })
    const recordPath = project.recordPath("split-salt-curated-v1")
    await writeFile(join(project.root, recordPath), Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x7d]))
    await project.writeSpec(curatedSpec())

    const refused = RefusalSchema.parse((await project.draft()).result)

    expect(refused).toMatchObject({
      code: "COMMAND_FAILED",
      data: { failure_code: "SPLIT_SALT_RECORD_INVALID" },
    })
    expect(refused.data.remediation).toContain(recordPath)
    expect(refused.data.remediation).toContain(CHANGE_WARNING)
    expect(refused.data.remediation).not.toContain("chmod")
    expect(await listFiles(join(project.root, ".goppi/evalset/draft"))).toEqual([])
  })

  it.each([
    ["has mode 0644", "PATH_INVALID", (path: string) => chmod(path, 0o644)],
    ["has a second hard link", "PATH_INVALID", (path: string) => link(path, `${path}.second`)],
    [
      "is a directory",
      "PATH_INVALID",
      async (path: string) => {
        await rm(path)
        await mkdir(path, { mode: 0o700 })
      },
    ],
    [
      "is a symlink",
      "PATH_SYMLINK_REJECTED",
      async (path: string) => {
        await rename(path, `${path}.target`)
        await symlink(`${path}.target`, path)
      },
    ],
    [
      "is over 4 KiB",
      "ARTIFACT_TOO_LARGE",
      (path: string) => writeFile(path, paddedRecord("split-salt-curated-v1", 4 * 1024 + 1)),
    ],
  ])(
    "keeps the file failure code and names the record and its repair when the record %s",
    async (_name, code, damage) => {
      const project = await createProject()
      await project.writeRecord("split-salt-curated-v1", { salt: KEPT_SALT })
      const recordPath = project.recordPath("split-salt-curated-v1")
      await damage(join(project.root, recordPath))
      await project.writeSpec(curatedSpec())

      const refused = RefusalSchema.parse((await project.draft()).result)

      expect(refused).toMatchObject({ code: "COMMAND_FAILED", data: { failure_code: code } })
      expect(refused.data.remediation).toContain(`'${recordPath}'`)
      expect(refused.data.remediation).toContain(`chmod 600 '${recordPath}'`)
      expect(refused.data.remediation).toContain("a regular file of at most 4 KiB")
      expect(await listFiles(join(project.root, ".goppi/evalset/draft"))).toEqual([])
    },
  )

  it("reads a record of exactly 4 KiB", async () => {
    const project = await createProject()
    await project.writeRecord("split-salt-curated-v1", {
      text: paddedRecord("split-salt-curated-v1", 4 * 1024),
    })
    await project.writeSpec(curatedSpec())

    const drafted = DraftSchema.parse((await project.draft()).result).data

    expect(drafted.split_salt_record).toBe("reused")
    expect(await project.draftSalt(drafted.draft_digest)).toBe(KEPT_SALT)
  })

  it("keeps a private directory's own repair when the record's directory is not private", async () => {
    const project = await createProject()
    await project.writeRecord("split-salt-curated-v1", { salt: KEPT_SALT })
    await chmod(join(project.root, dirname(project.recordPath("split-salt-curated-v1"))), 0o755)
    await project.writeSpec(curatedSpec())

    const refused = RefusalSchema.parse((await project.draft()).result)

    expect(refused.data.failure_code).toBe("PATH_INVALID")
    expect(refused.data.remediation).toContain("chmod 700")
    expect(refused.data.remediation).not.toContain("chmod 600")
  })

  it.each([
    ["split-salts directory", ".goppi/authoring/private/split-salts", 0o600],
    ["private directory", ".goppi/authoring/private", 0o600],
    [
      "split-salts directory, over an unsound record,",
      ".goppi/authoring/private/split-salts",
      0o644,
    ],
  ])(
    "keeps a directory refusal's own guidance when the record's %s is a symlink",
    async (_name, directory, recordMode) => {
      const project = await createProject()
      await project.writeRecord("split-salt-curated-v1", { salt: KEPT_SALT })
      await chmod(join(project.root, project.recordPath("split-salt-curated-v1")), recordMode)
      await rename(join(project.root, directory), join(project.root, `${directory}-real`))
      await symlink(join(project.root, `${directory}-real`), join(project.root, directory))
      await project.writeSpec(curatedSpec())

      const refused = RefusalSchema.parse((await project.draft()).result)

      expect(refused.data.failure_code).toBe("PATH_SYMLINK_REJECTED")
      expect(refused.data.remediation).not.toContain("split salt record")
      expect(refused.data.remediation).not.toContain("chmod 600")
    },
  )

  it("keeps the scan's own guidance for a damaged temporary name beside a sound record", async () => {
    const project = await createProject()
    await project.writeRecord("split-salt-curated-v1", { salt: KEPT_SALT })
    const directory = join(project.root, dirname(project.recordPath("split-salt-curated-v1")))
    await writeFile(join(directory, ".damaged.tmp"), "", { mode: 0o600 })
    await project.writeSpec(curatedSpec())

    const refused = RefusalSchema.parse((await project.draft()).result)

    expect(refused.data.failure_code).toBe("PATH_INVALID")
    expect(refused.data.remediation).not.toContain("split salt record")
    expect(refused.data.remediation).not.toContain("chmod 600")
  })

  it.each([
    ["longer than 128 characters", "e".repeat(4_100)],
    ["outside the alias grammar", "split-salt/curated"],
  ])(
    "refuses an evalset_id %s before writing anything, so no record goppi writes is unreadable",
    async (_name, evalsetId) => {
      const project = await createProject()
      await project.writeSpec(curatedSpec({ evalsetId }))
      const before = await project.files()

      const refused = RefusalSchema.parse((await project.draft()).result)

      expect(refused).toMatchObject({
        code: "COMMAND_INPUT_INVALID",
        data: { failure_code: "LOCAL_COMMAND_INPUT_INVALID", invalid_fields: ["evalset_id"] },
      })
      expect(refused.data.remediation).toContain("evalset_id")
      expect(await project.files()).toEqual(before)
    },
  )

  it("reuses the record of the longest evalset_id it accepts", async () => {
    const project = await createProject()
    await project.writeSpec(curatedSpec({ evalsetId: "e".repeat(128) }))

    const first = DraftSchema.parse((await project.draft()).result).data
    const again = DraftSchema.parse((await project.draft()).result).data

    expect(first.split_salt_record).toBe("created")
    expect(again).toMatchObject({ draft_digest: first.draft_digest, split_salt_record: "reused" })
  })

  it("reuses a fixed synthetic assignment and refuses a different one for the same ID", async () => {
    const project = await createProject()
    const saltA = saltWithBothSplits(CASE_IDS)
    const saltB = differentSalt(CASE_IDS, saltA)
    await project.writeSpec(syntheticSpec({ salt: saltA }))
    const fixed = DraftSchema.parse((await project.draft()).result).data
    expect(fixed.split_salt_record).toBe("created")
    expect(await project.storedDraft(fixed.draft_digest)).not.toHaveProperty("split_salt_origin")
    await project.writeSpec(syntheticSpec())
    const redraftResult = await project.draft()
    expect(redraftResult.result).toMatchObject({ status: "success" })
    const redrafted = DraftSchema.parse(redraftResult.result).data
    expect(redrafted.draft_digest).toBe(fixed.draft_digest)
    expect(redrafted.split_salt_record).toBe("reused")
    expect(await project.draftSalt(redrafted.draft_digest)).toBe(saltA)

    await project.writeSpec(syntheticSpec({ salt: saltB }))
    const before = await snapshotProjectFiles(project.root)
    const drafted = await project.draft()

    const refused = RefusalSchema.parse(drafted.result)
    expect(refused.data.failure_code).toBe("SPLIT_ASSIGNMENT_MISMATCH")
    expect(await snapshotProjectFiles(project.root)).toEqual(before)
  })

  it("refuses a confirm_fraction change that moves an existing case for the same ID", async () => {
    const project = await createProject()
    const salt = Buffer.alloc(32, 9).toString("base64")
    const oldPolicy = policy(salt)
    const oldAssignment = assignSplit("split-salt-case-8", {
      ...oldPolicy,
      confirm_fraction: 0.3,
    })
    const newAssignment = assignSplit("split-salt-case-8", oldPolicy)
    expect(oldAssignment).toBe("explore")
    expect(newAssignment).toBe("confirm")
    await project.writeSpec(syntheticSpec({ salt, confirmFraction: 0.3 }))
    const first = DraftSchema.parse((await project.draft()).result).data
    const samePolicySnapshot = await snapshotProjectFiles(project.root)
    const repeated = DraftSchema.parse((await project.draft()).result).data
    expect(repeated.draft_digest).toBe(first.draft_digest)
    expect(await snapshotProjectFiles(project.root)).toEqual(samePolicySnapshot)

    await project.writeSpec(syntheticSpec({ salt, confirmFraction: 0.5 }))
    const beforeChangedPolicy = await snapshotProjectFiles(project.root)
    const refused = RefusalSchema.parse((await project.draft()).result)

    expect(refused.data.failure_code).toBe("SPLIT_ASSIGNMENT_MISMATCH")
    expect(await snapshotProjectFiles(project.root)).toEqual(beforeChangedPolicy)
  })

  it("reuses the public salt in a legacy synthetic draft when its binding record is absent", async () => {
    const project = await createProject()
    const salt = saltWithBothSplits(CASE_IDS)
    await project.writeSpec(syntheticSpec({ salt }))
    const first = DraftSchema.parse((await project.draft()).result).data
    const draftPath = join(
      project.root,
      ".goppi/evalset/draft",
      `${digestHex(first.draft_digest)}.json`,
    )
    const referencePath = join(
      project.root,
      ".goppi/local-references/draft/split-salt-synthetic-v1.json",
    )
    const [draftBytes, referenceBytes] = await Promise.all([
      readFile(draftPath),
      readFile(referencePath),
    ])
    await rm(join(project.root, project.recordPath("split-salt-synthetic-v1")))
    await project.writeSpec(syntheticSpec())

    const restoredResult = await project.draft()
    expect(restoredResult.result).toMatchObject({ status: "success" })
    const restored = DraftSchema.parse(restoredResult.result).data

    expect(restored).toMatchObject({
      draft_digest: first.draft_digest,
      split_salt_record: "created",
    })
    expect(await project.draftSalt(restored.draft_digest)).toBe(salt)
    expect((await project.record("split-salt-synthetic-v1")).text).toContain(salt)
    expect(await readFile(draftPath)).toEqual(draftBytes)
    expect(await readFile(referencePath)).toEqual(referenceBytes)
  })

  it("refuses to re-split a draft written before the rule, which kept a salt a person chose", async () => {
    const project = await createProject()
    await project.materializePreRuleDraft()
    const spec = JSON.parse(await readFile(join(PRE_RULE, "spec.json"), "utf8"))

    await project.writeSpec(spec)
    expect(RefusalSchema.parse((await project.draft()).result).data.failure_code).toBe(
      "SPLIT_SALT_SUPPLIED",
    )
    const { salt: _salt, ...splitPolicy } = spec.split_policy
    await project.writeSpec({ ...spec, split_policy: splitPolicy })
    const before = await project.files()

    const refused = RefusalSchema.parse((await project.draft()).result)

    expect(refused.data.failure_code).toBe("SPLIT_SALT_RECORD_MISSING")
    expect(await project.files()).toEqual(before)
  })

  it("refuses after the record of a generated salt is removed, and reuses it once restored", async () => {
    const project = await createProject()
    await project.writeSpec(curatedSpec())
    const first = DraftSchema.parse((await project.draft()).result).data
    const recordPath = join(project.root, project.recordPath("split-salt-curated-v1"))
    const record = await readFile(recordPath, "utf8")
    await rm(recordPath)
    const before = await project.files()

    const refused = RefusalSchema.parse((await project.draft()).result)

    expect(refused.data.failure_code).toBe("SPLIT_SALT_RECORD_MISSING")
    expect(await project.files()).toEqual(before)
    await writeFile(recordPath, record, { mode: 0o600 })
    const restored = DraftSchema.parse((await project.draft()).result).data
    expect(restored).toMatchObject({
      draft_digest: first.draft_digest,
      split_salt_record: "reused",
    })
  })

  it("writes no commitment record before a salt refusal, even for candidate calls", async () => {
    const exhausted = await createProject()
    await exhausted.writeSpec(callSpec({ confirmFraction: 5e-324 }))
    expect(RefusalSchema.parse((await exhausted.draft()).result).data.failure_code).toBe(
      "PARTITION_INCOMPLETE",
    )
    expect(await exhausted.privateAuthoringFiles()).toEqual([])

    const fixed = await createProject()
    await fixed.writeSpec(
      callSpec({ salt: saltWithBothSplits(CALL_CASE_IDS), confirmFraction: 5e-324 }),
    )
    expect(RefusalSchema.parse((await fixed.draft()).result)).toMatchObject({
      code: "COMMAND_FAILED",
      data: { failure_code: "PARTITION_INCOMPLETE" },
    })
    expect(await fixed.privateAuthoringFiles()).toEqual([])

    const supplied = await createProject()
    await supplied.writeSpec(callSpec({ curated: true, salt: "a-person-chose-this-salt" }))
    expect(RefusalSchema.parse((await supplied.draft()).result).data.failure_code).toBe(
      "SPLIT_SALT_SUPPLIED",
    )
    expect(await supplied.privateAuthoringFiles()).toEqual([])

    const fixedBinding = await createProject()
    const fixedSalt = saltWithBothSplits(CALL_CASE_IDS)
    await fixedBinding.writeSpec(callSpec({ salt: fixedSalt }))
    const first = DraftSchema.parse((await fixedBinding.draft()).result).data
    expect(first.split_salt_record).toBe("created")
    expect(await fixedBinding.privateAuthoringFiles()).toContain(
      join(fixedBinding.root, fixedBinding.recordPath("split-salt-call-v1")),
    )
    await fixedBinding.writeSpec(callSpec())
    const second = DraftSchema.parse((await fixedBinding.draft()).result).data
    expect(second).toMatchObject({ draft_digest: first.draft_digest, split_salt_record: "reused" })
    expect(await fixedBinding.draftSalt(second.draft_digest)).toBe(fixedSalt)
  })

  it("names the salt record state in the human draft result", async () => {
    const generated = await createProject()
    await generated.writeSpec(curatedSpec())
    expect((await generated.draft("--human")).stdout).toContain("Split salt record: created\n")
    expect((await generated.draft("--human")).stdout).toContain("Split salt record: reused\n")

    const fixed = await createProject()
    await fixed.writeSpec(syntheticSpec({ salt: saltWithBothSplits(CASE_IDS) }))
    expect((await fixed.draft("--human")).stdout).toContain("Split salt record: created\n")
    expect((await fixed.draft("--human")).stdout).toContain("Split salt record: reused\n")
  })
})

async function snapshotProjectFiles(root: string): Promise<Readonly<Record<string, unknown>>> {
  const paths = await listFiles(join(root, ".goppi"))
  const entries = await Promise.all(
    paths.map(async (path) => {
      const [bytes, metadata] = await Promise.all([readFile(path), stat(path)])
      return [
        path.slice(join(root, ".goppi").length + 1),
        { bytes: bytes.toString("base64"), mode: metadata.mode & 0o777 },
      ] as const
    }),
  )
  return Object.fromEntries(entries)
}

async function copyAssignmentFiles(fromRoot: string, toRoot: string): Promise<void> {
  const from = join(fromRoot, ".goppi")
  for (const source of await listFiles(from)) {
    const relative = source.slice(from.length + 1)
    if (
      !relative.startsWith("evalset/draft/") &&
      !relative.startsWith("evalset/private/") &&
      !relative.startsWith("authoring/private/") &&
      !relative.startsWith("local-references/draft/")
    )
      continue
    const target = join(toRoot, ".goppi", relative)
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    const [bytes, metadata] = await Promise.all([readFile(source), stat(source)])
    await writeFile(target, bytes, { mode: metadata.mode & 0o777 })
  }
}

function differentSalt(caseIds: readonly string[], excluded: string): string {
  for (let index = 0; index < 10_000; index += 1) {
    const salt = createHash("sha256").update(`goppi-split-assignment-mix-${index}`).digest("base64")
    if (salt === excluded) continue
    const splits = new Set(
      caseIds.map((caseId) =>
        assignSplit(caseId, {
          schema: "goppi.split_policy.v1",
          algorithm: "sha256_threshold_v1",
          salt,
          confirm_fraction: 0.5,
        }),
      ),
    )
    if (splits.size === 2) return salt
  }
  throw new Error("no second deterministic split salt found")
}

function digestHex(digest: string): string {
  return digest.slice("sha256:".length)
}
