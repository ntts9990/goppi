import { createHash } from "node:crypto"
import { chmod, copyFile, link, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { OPERATOR_ANSWER_EXCHANGE_ARTIFACT_NAMES } from "../../../src/application/offline-assessment/exchange-profile.js"
import { verifyOperatorAnswerAssessmentExchange } from "../../../src/application/offline-assessment/exchange-verify.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"

const fixtureRoot = join(
  import.meta.dirname,
  "../../../fixtures/conformance/operator-answer-exchange",
)
const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

async function copyExchange(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-answer-verify-"))
  roots.add(root)
  await chmod(root, 0o700)
  for (const name of OPERATOR_ANSWER_EXCHANGE_ARTIFACT_NAMES) {
    const path = join(root, name)
    await copyFile(join(fixtureRoot, name), path)
    await chmod(path, 0o600)
  }
  return root
}

// Earlier pins of the same schema: their bytes differ only in the contract ID, so in length too.
const FORMER_UME1_PINS = [
  {
    name: "underwrite",
    commit: "048daf268b63ba67c8c0ad54e3c29c01b14b11fe",
    sha256: "sha256:d36d9179ffdc28f6be43727dc5ed6ff3c006f100f523c5f3a2e8677c5b019631",
  },
  {
    name: "mapae",
    commit: "14f7257a74c303ce50991f0af1be636b35203abb",
    sha256: "sha256:4ce8e057bb2513aebb9c3b551a204b56bdbc1a99ef915ddfc99103f926c91f5e",
  },
] as const

describe("portable operator-answer exchange verification", () => {
  it("validates the fixture closure without claiming source authenticity", async () => {
    const root = await copyExchange()
    await expect(
      verifyOperatorAnswerAssessmentExchange({ inputRoot: root }),
    ).resolves.toMatchObject({
      status: "valid",
      terminal_status: "partial_operational",
      subject_count: 7,
      integrity_scope: "self_consistent_content_closure",
      authenticity: "content_digest_only",
      source_local_authentication_independently_reverified: false,
      independent_provenance_established: false,
      privacy_status: "private_defaults_match",
    })
    await chmod(join(root, "assessment.json"), 0o644)
    await expect(
      verifyOperatorAnswerAssessmentExchange({ inputRoot: root }),
    ).resolves.toMatchObject({
      status: "valid",
      privacy_status: "private_defaults_differ",
    })
  })

  it("rejects incomplete, extra, symlink, hardlink and changed content", async () => {
    const missing = await copyExchange()
    await rm(join(missing, "manifest.json"))
    await expect(
      verifyOperatorAnswerAssessmentExchange({ inputRoot: missing }),
    ).rejects.toMatchObject({
      code: "OPERATOR_ANSWER_VERIFY_INPUT_INVALID",
    })
    const extra = await copyExchange()
    await writeFile(join(extra, "extra.txt"), "extra")
    await expect(
      verifyOperatorAnswerAssessmentExchange({ inputRoot: extra }),
    ).rejects.toMatchObject({
      code: "OPERATOR_ANSWER_VERIFY_INPUT_INVALID",
    })
    const symbolic = await copyExchange()
    await rm(join(symbolic, "assessment.json"))
    await symlink(join(fixtureRoot, "assessment.json"), join(symbolic, "assessment.json"))
    await expect(
      verifyOperatorAnswerAssessmentExchange({ inputRoot: symbolic }),
    ).rejects.toMatchObject({
      code: "OPERATOR_ANSWER_VERIFY_INPUT_INVALID",
    })
    const hardlinked = await copyExchange()
    const external = await mkdtemp(join(tmpdir(), "goppi-answer-link-"))
    roots.add(external)
    await link(join(hardlinked, "assessment.json"), join(external, "other-link"))
    await expect(
      verifyOperatorAnswerAssessmentExchange({ inputRoot: hardlinked }),
    ).rejects.toMatchObject({
      code: "OPERATOR_ANSWER_VERIFY_INPUT_INVALID",
    })
    const changed = await copyExchange()
    await writeFile(join(changed, "assessment.json"), "{}\n")
    await expect(
      verifyOperatorAnswerAssessmentExchange({ inputRoot: changed }),
    ).rejects.toMatchObject({
      code: "OPERATOR_ANSWER_VERIFY_EXCHANGE_INVALID",
    })
  })

  it.each(FORMER_UME1_PINS)(
    "refuses a self-consistent exchange made with the former $name schema pin as invalid, not oversized",
    async (pin) => {
      // Rebuild the exchange as a profile with that pin wrote it: the earlier schema bytes with
      // matching attribution and manifest claims.
      const root = await copyExchange()
      const sha256 = (bytes: Uint8Array) =>
        `sha256:${createHash("sha256").update(bytes).digest("hex")}`
      const json = (value: unknown) => Buffer.from(`${canonicalJson(value)}\n`)
      const ume1 = Buffer.from(
        (await readFile(join(root, "ume1-schema.json")))
          .toString("utf8")
          .replace("urn:eosa:contract:", `urn:${pin.name}:contract:`),
      )
      expect(sha256(ume1)).toBe(pin.sha256)
      const schema = JSON.parse(await readFile(join(root, "schema.json"), "utf8"))
      schema.ume1 = {
        ...schema.ume1,
        project: pin.name,
        url: `https://github.com/ntts9990/${pin.name}`,
        commit: pin.commit,
        sha256: sha256(ume1),
        notice_text: schema.ume1.notice_text.replaceAll("eosa", pin.name),
      }
      const schemaBytes = json(schema)
      const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"))
      for (const [index, bytes] of [
        [2, schemaBytes],
        [3, ume1],
      ] as const) {
        manifest.files[index].bytes = bytes.byteLength
        manifest.files[index].sha256 = sha256(bytes)
      }
      const { content_digest: _digest, ...payload } = manifest
      manifest.content_digest = calculateLengthPrefixedSha256([
        "goppi:operator-answer-exchange-manifest:v1",
        canonicalJson(payload),
      ])
      await writeFile(join(root, "schema.json"), schemaBytes)
      await writeFile(join(root, "ume1-schema.json"), ume1)
      await writeFile(join(root, "manifest.json"), json(manifest))
      await expect(
        verifyOperatorAnswerAssessmentExchange({ inputRoot: root }),
      ).rejects.toMatchObject({ code: "OPERATOR_ANSWER_VERIFY_EXCHANGE_INVALID" })
    },
  )

  it("rejects over-limit and read-raced members", async () => {
    const invalidDeadline = await copyExchange()
    await expect(
      verifyOperatorAnswerAssessmentExchange({ inputRoot: invalidDeadline, maxReadMs: 30_001 }),
    ).rejects.toMatchObject({ code: "OPERATOR_ANSWER_VERIFY_LIMIT_EXCEEDED" })
    const oversized = await copyExchange()
    await writeFile(join(oversized, "assessment.json"), Buffer.alloc(1_048_577))
    await expect(
      verifyOperatorAnswerAssessmentExchange({ inputRoot: oversized }),
    ).rejects.toMatchObject({
      code: "OPERATOR_ANSWER_VERIFY_LIMIT_EXCEEDED",
    })
    const oversizedSchema = await copyExchange()
    await writeFile(join(oversizedSchema, "ume1-schema.json"), Buffer.alloc(1_048_577))
    await expect(
      verifyOperatorAnswerAssessmentExchange({ inputRoot: oversizedSchema }),
    ).rejects.toMatchObject({
      code: "OPERATOR_ANSWER_VERIFY_LIMIT_EXCEEDED",
    })
    const raced = await copyExchange()
    await expect(
      verifyOperatorAnswerAssessmentExchange(
        { inputRoot: raced },
        {
          afterRead: async (name) => {
            if (name === "assessment.json") {
              await writeFile(join(raced, name), "{}\n")
            }
          },
        },
      ),
    ).rejects.toMatchObject({ code: "OPERATOR_ANSWER_VERIFY_INPUT_INVALID" })
  })
})
