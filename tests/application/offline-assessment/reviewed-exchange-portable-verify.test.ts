import { createHash, randomBytes } from "node:crypto"
import {
  chmod,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import {
  buildReviewedAnswerExchangeArtifacts,
  REVIEWED_ANSWER_EXCHANGE_ARTIFACT_NAMES,
  reviewedAnswerSourceCommitment,
  serializeReviewedAnswerSourceSalt,
} from "../../../src/application/offline-assessment/reviewed-exchange-profile.js"
import {
  ReviewedAnswerExchangeVerificationResultSchema,
  verifyReviewedAnswerExchange,
} from "../../../src/application/offline-assessment/reviewed-exchange-verify.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"

const golden = join(import.meta.dirname, "../../../fixtures/conformance/reviewed-answer-exchange")
const rejections = join(
  import.meta.dirname,
  "../../../fixtures/conformance/reviewed-answer-exchange-rejections",
)
const G1_COMMITMENT = "sha256:acd941aefdfeb8383eb4a79a21ef8f0c7a6ed1e2711b1c56a1d2d0b262b32351"
const roots = new Set<string>()

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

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

describe("portable reviewed-answer exchange verification", () => {
  it("verifies the exact G1 closure without a project, key or source claim", async () => {
    const inputRoot = await copyGoldenExchange()
    const result = await verifyReviewedAnswerExchange({ inputRoot })

    expect(ReviewedAnswerExchangeVerificationResultSchema.parse(result)).toEqual(result)
    expect(result).toEqual({
      schema: "goppi.reviewed_answer_exchange_verification_result.v1",
      action: "verify_exchange",
      status: "valid",
      format: "goppi.reviewed_answer_exchange.v1",
      assessment_id: "claim-shadow-001",
      terminal_status: "complete",
      subject_count: 1,
      manifest_digest: "sha256:f04c34a88a295f0e15d445ef6672fadc0db98038b0b74c450b3955e09b95e085",
      integrity_scope: "self_consistent_content_closure",
      authenticity: "content_digest_only",
      source_binding: {
        commitment_profile: "salted_length_prefixed_sha256_v1",
        source_commitment: G1_COMMITMENT,
      },
      source_check: "not_checked",
      source_local_authentication_independently_reverified: false,
      case_inventory_review_local_authentication: "exporter_claimed_checked_not_reverified",
      review_declarations_local_authentication: "exporter_claimed_checked_not_reverified",
      exporter_local_chain_checks: {
        private_capture_to_input_binding: "exporter_claimed_checked_not_reverified",
        reviewed_answer_set_spec_to_intent: "exporter_claimed_checked_not_reverified",
        case_inventory_review: "exporter_claimed_checked_not_reverified",
        rows_result_completion: "exporter_claimed_checked_not_reverified",
        public_projection: "exporter_claimed_checked_not_reverified",
      },
      independent_provenance_established: false,
      privacy_status: "private_defaults_match",
      source_salt_privacy_status: "not_checked",
      human_review: "required",
      operational_effect_authorized: false,
      merge_authorized: false,
      revert_authorized: false,
      next_action: "check_retained_source",
    })
  })

  it("matches the retained source through its salt without returning private input", async () => {
    const inputRoot = await copyGoldenExchange()
    const sourceSaltPath = await goldenSaltDirectory()
    const sourcePath = await retainedFile(
      await readFile(join(golden, "synthetic-claim-packet.json")),
    )

    const result = await verifyReviewedAnswerExchange({ inputRoot, sourcePath, sourceSaltPath })

    expect(result).toMatchObject({
      source_check: "matched_source_commitment",
      source_salt_privacy_status: "private_defaults_match",
      source_local_authentication_independently_reverified: false,
      next_action: "inspect_structural_actions",
    })
    const serialized = JSON.stringify(result)
    const salt = JSON.parse(await readFile(join(golden, "source-salt.json"), "utf8")).salt
    for (const secret of [
      sourcePath,
      sourceSaltPath,
      salt,
      (await readFile(join(golden, "synthetic-claim-packet.json"))).toString("utf8"),
    ])
      expect(serialized).not.toContain(secret)
  })

  it("reports a salt others can access as a finding, never as a refusal or a closure-only success", async () => {
    const inputRoot = await copyGoldenExchange()
    const sourcePath = await retainedFile(
      await readFile(join(golden, "synthetic-claim-packet.json")),
    )
    for (const [directoryMode, fileMode] of [
      [0o755, 0o600],
      [0o700, 0o644],
      [0o755, 0o644],
    ] as const) {
      const open = await goldenSaltDirectory()
      await chmod(join(open, "source-salt.json"), fileMode)
      await chmod(open, directoryMode)

      await expect(
        verifyReviewedAnswerExchange({ inputRoot, sourcePath, sourceSaltPath: open }),
      ).resolves.toMatchObject({
        status: "valid",
        source_check: "matched_source_commitment",
        privacy_status: "private_defaults_match",
        source_salt_privacy_status: "private_defaults_differ",
        next_action: "inspect_structural_actions",
      })
    }
  })

  it("refuses one changed byte of the assessment whether or not the retained pair is given", async () => {
    const inputRoot = await copyGoldenExchange()
    const bytes = await readFile(join(inputRoot, "assessment.json"))
    const idField = '"assessment_id":"claim-shadow-001"'
    const idStart = bytes.indexOf(idField)
    expect(idStart).toBeGreaterThanOrEqual(0)
    // Still a valid ID of the same length, so only the content binding can refuse it.
    const changed = idStart + idField.length - 2
    bytes.writeUInt8(bytes.readUInt8(changed) ^ 0x03, changed)
    await writeFile(join(inputRoot, "assessment.json"), bytes)

    await expect(verifyReviewedAnswerExchange({ inputRoot })).rejects.toMatchObject({
      code: "REVIEWED_ANSWER_VERIFY_EXCHANGE_INVALID",
    })
    await expect(
      verifyReviewedAnswerExchange({
        inputRoot,
        sourcePath: await retainedFile(await readFile(join(golden, "synthetic-claim-packet.json"))),
        sourceSaltPath: await goldenSaltDirectory(),
      }),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_VERIFY_EXCHANGE_INVALID" })
  })

  it("refuses the superseded G0 wire whether or not the retained pair is given", async () => {
    const inputRoot = await copyExchange(join(rejections, "g0-wire"))
    await expect(verifyReviewedAnswerExchange({ inputRoot })).rejects.toMatchObject({
      code: "REVIEWED_ANSWER_VERIFY_EXCHANGE_INVALID",
    })
    await expect(
      verifyReviewedAnswerExchange({
        inputRoot,
        sourcePath: await retainedFile(await readFile(join(golden, "synthetic-claim-packet.json"))),
        sourceSaltPath: await goldenSaltDirectory(),
      }),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_VERIFY_EXCHANGE_INVALID" })
  })

  it.each(FORMER_UME1_PINS)(
    "refuses a self-consistent exchange made with the former $name schema pin as invalid, not oversized",
    async (pin) => {
      // Rebuild the exchange as a profile with that pin wrote it: the earlier schema bytes with
      // matching attribution and manifest claims.
      const inputRoot = await copyGoldenExchange()
      const sha256 = (bytes: Uint8Array) =>
        `sha256:${createHash("sha256").update(bytes).digest("hex")}`
      const json = (value: unknown) => Buffer.from(`${canonicalJson(value)}\n`)
      const ume1 = Buffer.from(
        (await readFile(join(inputRoot, "ume1-schema.json")))
          .toString("utf8")
          .replace("urn:eosa:contract:", `urn:${pin.name}:contract:`),
      )
      expect(sha256(ume1)).toBe(pin.sha256)
      const schemas = JSON.parse(await readFile(join(inputRoot, "schemas.json"), "utf8"))
      schemas.ume1 = {
        ...schemas.ume1,
        project: pin.name,
        url: `https://github.com/ntts9990/${pin.name}`,
        commit: pin.commit,
        sha256: sha256(ume1),
        notice_text: schemas.ume1.notice_text.replaceAll("eosa", pin.name),
      }
      const schemasBytes = json(schemas)
      const manifest = JSON.parse(await readFile(join(inputRoot, "manifest.json"), "utf8"))
      for (const [index, bytes] of [
        [2, schemasBytes],
        [3, ume1],
      ] as const) {
        manifest.files[index].bytes = bytes.byteLength
        manifest.files[index].sha256 = sha256(bytes)
      }
      const { content_digest: _digest, ...payload } = manifest
      manifest.content_digest = calculateLengthPrefixedSha256([
        "goppi:reviewed-answer-exchange-manifest:v1",
        canonicalJson(payload),
      ])
      await writeFile(join(inputRoot, "schemas.json"), schemasBytes)
      await writeFile(join(inputRoot, "ume1-schema.json"), ume1)
      await writeFile(join(inputRoot, "manifest.json"), json(manifest))
      await expect(verifyReviewedAnswerExchange({ inputRoot })).rejects.toMatchObject({
        code: "REVIEWED_ANSWER_VERIFY_EXCHANGE_INVALID",
      })
    },
  )

  it("refuses a same-length one-byte tamper and a length change as source mismatches", async () => {
    const inputRoot = await copyGoldenExchange()
    const sourceSaltPath = await goldenSaltDirectory()
    const original = await readFile(join(golden, "synthetic-claim-packet.json"))
    const sameLength = Buffer.from(original)
    sameLength[10] = (sameLength[10] ?? 0) ^ 0x01
    for (const bytes of [
      sameLength,
      Buffer.concat([original, Buffer.from(" ")]),
      original.subarray(1),
    ])
      await expect(
        verifyReviewedAnswerExchange({
          inputRoot,
          sourcePath: await retainedFile(bytes),
          sourceSaltPath,
        }),
      ).rejects.toMatchObject({
        code: "REVIEWED_ANSWER_VERIFY_SOURCE_MISMATCH",
        message: "REVIEWED_ANSWER_VERIFY_SOURCE_MISMATCH",
      })
  })

  it("names a salt from another export and a tampered salt, never a closure-only success", async () => {
    const inputRoot = await copyGoldenExchange()
    const sourcePath = await retainedFile(
      await readFile(join(golden, "synthetic-claim-packet.json")),
    )
    const otherSalt = Uint8Array.from({ length: 32 }, (_, index) => 255 - index)
    const otherExport = await saltDirectoryFor(
      otherSalt,
      reviewedAnswerSourceCommitment(
        otherSalt,
        await readFile(join(golden, "synthetic-claim-packet.json")),
      ),
    )
    await expect(
      verifyReviewedAnswerExchange({ inputRoot, sourcePath, sourceSaltPath: otherExport }),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_VERIFY_SOURCE_SALT_MISMATCH" })

    const tampered = await saltDirectoryFor(otherSalt, G1_COMMITMENT)
    await expect(
      verifyReviewedAnswerExchange({ inputRoot, sourcePath, sourceSaltPath: tampered }),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_VERIFY_SOURCE_MISMATCH" })
  })

  it("refuses either half of the retained-source pair alone before reading anything", async () => {
    const missingRoot = join(await temporary("goppi-reviewed-pair-"), "absent")
    await expect(
      verifyReviewedAnswerExchange({ inputRoot: missingRoot, sourcePath: "/absent/packet" }),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_VERIFY_SOURCE_PAIR_INCOMPLETE" })
    await expect(
      verifyReviewedAnswerExchange({ inputRoot: missingRoot, sourceSaltPath: "/absent/salt" }),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_VERIFY_SOURCE_PAIR_INCOMPLETE" })
  })

  it("accepts an empty retained source only when the closure commits to it", async () => {
    const { inputRoot, sourceSaltPath } = await generatedExchange(Buffer.alloc(0))
    await expect(
      verifyReviewedAnswerExchange({
        inputRoot,
        sourcePath: await retainedFile(""),
        sourceSaltPath,
      }),
    ).resolves.toMatchObject({ source_check: "matched_source_commitment" })
    await expect(
      verifyReviewedAnswerExchange({
        inputRoot,
        sourcePath: await retainedFile("x"),
        sourceSaltPath,
      }),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_VERIFY_SOURCE_MISMATCH" })
  })

  it("accepts the exact 1 MiB boundary and refuses a larger file as a mismatch without reading it", async () => {
    const bytes = Buffer.alloc(1_048_576, 0x61)
    const { inputRoot, sourceSaltPath } = await generatedExchange(bytes)
    await expect(
      verifyReviewedAnswerExchange({
        inputRoot,
        sourcePath: await retainedFile(bytes),
        sourceSaltPath,
      }),
    ).resolves.toMatchObject({ source_check: "matched_source_commitment" })
    await expect(
      verifyReviewedAnswerExchange({
        inputRoot,
        sourcePath: await retainedFile(Buffer.alloc(1_048_577, 0x61)),
        sourceSaltPath,
      }),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_VERIFY_SOURCE_MISMATCH" })
  })

  it("identifies the retained answer by its bytes, whatever its mode, owner, links or encoding", async () => {
    const goldenSource = await readFile(join(golden, "synthetic-claim-packet.json"))
    const inputRoot = await copyGoldenExchange()
    const sourceSaltPath = await goldenSaltDirectory()
    for (const mode of [0o400, 0o640, 0o666]) {
      const sourcePath = await retainedFile(goldenSource)
      await chmod(sourcePath, mode)
      await expect(
        verifyReviewedAnswerExchange({ inputRoot, sourcePath, sourceSaltPath }),
      ).resolves.toMatchObject({ source_check: "matched_source_commitment" })
    }
    const linked = await retainedFile(goldenSource)
    await link(linked, `${linked}.again`)
    await expect(
      verifyReviewedAnswerExchange({ inputRoot, sourcePath: linked, sourceSaltPath }),
    ).resolves.toMatchObject({ source_check: "matched_source_commitment" })
    const effectiveUid = process.geteuid?.()
    if (effectiveUid !== undefined) {
      vi.spyOn(process, "geteuid").mockReturnValue(effectiveUid + 1)
      await expect(
        verifyReviewedAnswerExchange({ inputRoot, sourcePath: linked, sourceSaltPath }),
      ).resolves.toMatchObject({ source_check: "matched_source_commitment" })
      vi.restoreAllMocks()
    }
    const notUtf8 = Buffer.from([0xff, 0xfe, 0x00])
    const generated = await generatedExchange(notUtf8)
    await expect(
      verifyReviewedAnswerExchange({
        inputRoot: generated.inputRoot,
        sourcePath: await retainedFile(notUtf8),
        sourceSaltPath: generated.sourceSaltPath,
      }),
    ).resolves.toMatchObject({ source_check: "matched_source_commitment" })
  })

  it("accepts another self-consistent closure without treating the G1 bytes as universal", async () => {
    const { inputRoot } = await generatedExchange(undefined, "claim-shadow-self-consistent")

    await expect(verifyReviewedAnswerExchange({ inputRoot })).resolves.toMatchObject({
      assessment_id: "claim-shadow-self-consistent",
      authenticity: "content_digest_only",
    })
  })

  it("rejects closure tamper, BOM and member identity races with command-specific codes", async () => {
    const tampered = await copyGoldenExchange()
    await writeFile(join(tampered, "assessment.json"), "{}\n", { mode: 0o600 })
    await expect(verifyReviewedAnswerExchange({ inputRoot: tampered })).rejects.toMatchObject({
      code: "REVIEWED_ANSWER_VERIFY_EXCHANGE_INVALID",
    })

    const bom = await copyGoldenExchange()
    const assessment = await readFile(join(bom, "assessment.json"))
    await writeFile(
      join(bom, "assessment.json"),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), assessment]),
    )
    await expect(verifyReviewedAnswerExchange({ inputRoot: bom })).rejects.toMatchObject({
      code: "REVIEWED_ANSWER_VERIFY_EXCHANGE_INVALID",
    })

    const raced = await copyGoldenExchange()
    await expect(
      verifyReviewedAnswerExchange(
        { inputRoot: raced },
        {
          afterExchangeRead: async (name) => {
            if (name === "assessment.json")
              await writeFile(join(raced, name), "{}\n", { mode: 0o600 })
          },
        },
      ),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_VERIFY_INPUT_INVALID" })
  })

  it("rejects missing, extra, symlinked and hardlinked exchange members", async () => {
    const missing = await copyGoldenExchange()
    await rm(join(missing, "manifest.json"))
    await expect(verifyReviewedAnswerExchange({ inputRoot: missing })).rejects.toMatchObject({
      code: "REVIEWED_ANSWER_VERIFY_INPUT_INVALID",
    })

    const extra = await copyGoldenExchange()
    await writeFile(join(extra, "extra.json"), "{}\n", { mode: 0o600 })
    await expect(verifyReviewedAnswerExchange({ inputRoot: extra })).rejects.toMatchObject({
      code: "REVIEWED_ANSWER_VERIFY_INPUT_INVALID",
    })

    const saltInside = await copyGoldenExchange()
    await copyFile(join(golden, "source-salt.json"), join(saltInside, "source-salt.json"))
    await chmod(join(saltInside, "source-salt.json"), 0o600)
    await expect(verifyReviewedAnswerExchange({ inputRoot: saltInside })).rejects.toMatchObject({
      code: "REVIEWED_ANSWER_VERIFY_INPUT_INVALID",
    })
    await expect(
      verifyReviewedAnswerExchange({
        inputRoot: saltInside,
        sourcePath: await retainedFile(await readFile(join(golden, "synthetic-claim-packet.json"))),
        sourceSaltPath: saltInside,
      }),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_VERIFY_INPUT_INVALID" })

    const symbolic = await copyGoldenExchange()
    await rm(join(symbolic, "assessment.json"))
    await symlink(join(golden, "assessment.json"), join(symbolic, "assessment.json"))
    await expect(verifyReviewedAnswerExchange({ inputRoot: symbolic })).rejects.toMatchObject({
      code: "REVIEWED_ANSWER_VERIFY_INPUT_INVALID",
    })

    const hardlinked = await copyGoldenExchange()
    const other = await temporary("goppi-reviewed-hardlink-")
    await link(join(hardlinked, "assessment.json"), join(other, "other-link"))
    await expect(verifyReviewedAnswerExchange({ inputRoot: hardlinked })).rejects.toMatchObject({
      code: "REVIEWED_ANSWER_VERIFY_INPUT_INVALID",
    })
  })

  it("rejects a symlinked exchange root and a mutable symlink ancestor", async () => {
    const actualRoot = await copyGoldenExchange()
    const rootAliasParent = await temporary("goppi-reviewed-root-link-")
    const rootAlias = join(rootAliasParent, "exchange")
    await symlink(actualRoot, rootAlias)
    await expect(verifyReviewedAnswerExchange({ inputRoot: rootAlias })).rejects.toMatchObject({
      code: "REVIEWED_ANSWER_VERIFY_INPUT_INVALID",
    })

    const ancestorContainer = await temporary("goppi-reviewed-ancestor-link-")
    const actualParent = join(ancestorContainer, "actual")
    const aliasParent = join(ancestorContainer, "alias")
    const actualExchange = join(actualParent, "exchange")
    await mkdir(actualExchange, { recursive: true, mode: 0o700 })
    await chmod(actualExchange, 0o700)
    for (const name of REVIEWED_ANSWER_EXCHANGE_ARTIFACT_NAMES) {
      await copyFile(join(golden, name), join(actualExchange, name))
      await chmod(join(actualExchange, name), 0o600)
    }
    await symlink(actualParent, aliasParent)
    await expect(
      verifyReviewedAnswerExchange({ inputRoot: join(aliasParent, "exchange") }),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_VERIFY_INPUT_INVALID" })
  })

  it("reports private-mode drift without turning it into authenticity", async () => {
    const inputRoot = await copyGoldenExchange()
    await chmod(join(inputRoot, "assessment.json"), 0o644)

    await expect(verifyReviewedAnswerExchange({ inputRoot })).resolves.toMatchObject({
      status: "valid",
      privacy_status: "private_defaults_differ",
      authenticity: "content_digest_only",
    })
  })

  it("rejects unusable retained-source paths, types and read races", async () => {
    const inputRoot = await copyGoldenExchange()
    const sourceSaltPath = await goldenSaltDirectory()
    const goldenSource = await readFile(join(golden, "synthetic-claim-packet.json"))
    const sourceRoot = await temporary("goppi-reviewed-hostile-source-")
    const refused = (sourcePath: string, hooks = {}) =>
      expect(
        verifyReviewedAnswerExchange({ inputRoot, sourcePath, sourceSaltPath }, hooks),
      ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_VERIFY_SOURCE_INVALID" })

    await refused("relative.json")
    const sub = join(sourceRoot, "sub")
    await mkdir(sub, { mode: 0o700 })
    await writeFile(join(sourceRoot, "packet.json"), goldenSource, { mode: 0o600 })
    await refused(`${sub}/../packet.json`)
    await refused(`${sourceRoot}//packet.json`)
    await refused(join(sourceRoot, "absent.json"))
    await refused(sub)
    const leaf = join(sourceRoot, "leaf-link.json")
    await symlink(join(sourceRoot, "packet.json"), leaf)
    await refused(leaf)
    const actual = join(sourceRoot, "actual")
    await mkdir(actual, { mode: 0o700 })
    await writeFile(join(actual, "packet.json"), goldenSource, { mode: 0o600 })
    await symlink(actual, join(sourceRoot, "alias"))
    await refused(join(sourceRoot, "alias", "packet.json"))
    const raced = join(sourceRoot, "raced.json")
    await writeFile(raced, goldenSource, { mode: 0o600 })
    await refused(raced, { afterSourceFirstRead: () => writeFile(raced, "changed\n") })
  })

  it("rejects unusable salt directories", async () => {
    const inputRoot = await copyGoldenExchange()
    const sourcePath = await retainedFile(
      await readFile(join(golden, "synthetic-claim-packet.json")),
    )
    const refused = (sourceSaltPath: string) =>
      expect(
        verifyReviewedAnswerExchange({ inputRoot, sourcePath, sourceSaltPath }),
      ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_VERIFY_SOURCE_SALT_INVALID" })

    await refused("relative-salt")
    const valid = await goldenSaltDirectory()
    await refused(`${valid}/../${valid.split("/").at(-1)}`)
    await refused(join(valid, "source-salt.json"))
    const extra = await goldenSaltDirectory()
    await writeFile(join(extra, "extra.json"), "{}\n", { mode: 0o600 })
    await refused(extra)
    const empty = await temporary("goppi-reviewed-empty-salt-")
    await refused(empty)
    const linked = await temporary("goppi-reviewed-linked-salt-")
    await symlink(join(golden, "source-salt.json"), join(linked, "source-salt.json"))
    await refused(linked)
    const pretty = await temporary("goppi-reviewed-pretty-salt-")
    const record = JSON.parse(await readFile(join(golden, "source-salt.json"), "utf8"))
    await writeFile(join(pretty, "source-salt.json"), `${JSON.stringify(record, null, 2)}\n`, {
      mode: 0o600,
    })
    await refused(pretty)
    const short = await temporary("goppi-reviewed-short-salt-")
    await copyFile(
      join(rejections, "short-source-salt", "source-salt.json"),
      join(short, "source-salt.json"),
    )
    await chmod(join(short, "source-salt.json"), 0o600)
    await refused(short)
    const ancestor = await temporary("goppi-reviewed-salt-ancestor-")
    await mkdir(join(ancestor, "actual"), { mode: 0o700 })
    await mkdir(join(ancestor, "actual", "salt"), { mode: 0o700 })
    await copyFile(
      join(golden, "source-salt.json"),
      join(ancestor, "actual", "salt", "source-salt.json"),
    )
    await chmod(join(ancestor, "actual", "salt", "source-salt.json"), 0o600)
    await symlink(join(ancestor, "actual"), join(ancestor, "alias"))
    await refused(join(ancestor, "alias", "salt"))
  })

  it("rechecks the exchange after the retained source and normalizes the exchange path", async () => {
    const inputRoot = await copyGoldenExchange()
    const sourceSaltPath = await goldenSaltDirectory()
    const sourcePath = await retainedFile(
      await readFile(join(golden, "synthetic-claim-packet.json")),
    )
    await expect(
      verifyReviewedAnswerExchange(
        { inputRoot, sourcePath, sourceSaltPath },
        {
          afterSourceFirstRead: () =>
            writeFile(join(inputRoot, "evidence-result.json"), "{}\n", { mode: 0o600 }),
        },
      ),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_VERIFY_INPUT_INVALID" })

    const normalized = await copyGoldenExchange()
    const parent = normalized.split("/").slice(0, -1).join("/")
    await mkdir(join(parent, `${normalized.split("/").at(-1)}-sibling`), { mode: 0o700 })
    await expect(
      verifyReviewedAnswerExchange({
        inputRoot: `${normalized}-sibling/../${normalized.split("/").at(-1)}`,
      }),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_VERIFY_INPUT_INVALID" })
  })

  it("keeps the production read deadline bounded", async () => {
    const inputRoot = await copyGoldenExchange()
    for (const maxReadMs of [0, 30_001, 1.5])
      await expect(verifyReviewedAnswerExchange({ inputRoot, maxReadMs })).rejects.toMatchObject({
        code: "REVIEWED_ANSWER_VERIFY_LIMIT_EXCEEDED",
      })
  })
})

async function temporary(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.add(root)
  await chmod(root, 0o700)
  return root
}

async function copyGoldenExchange(): Promise<string> {
  return copyExchange(golden)
}

async function copyExchange(source: string): Promise<string> {
  const root = await temporary("goppi-reviewed-verify-")
  for (const name of REVIEWED_ANSWER_EXCHANGE_ARTIFACT_NAMES) {
    await copyFile(join(source, name), join(root, name))
    await chmod(join(root, name), 0o600)
  }
  return root
}

async function goldenSaltDirectory(): Promise<string> {
  const root = await temporary("goppi-reviewed-salt-")
  await copyFile(join(golden, "source-salt.json"), join(root, "source-salt.json"))
  await chmod(join(root, "source-salt.json"), 0o600)
  return root
}

async function saltDirectoryFor(salt: Uint8Array, commitment: string): Promise<string> {
  const root = await temporary("goppi-reviewed-salt-")
  await writeFile(
    join(root, "source-salt.json"),
    serializeReviewedAnswerSourceSalt(salt, commitment),
    {
      mode: 0o600,
    },
  )
  return root
}

async function retainedFile(bytes: string | Uint8Array): Promise<string> {
  const root = await temporary("goppi-reviewed-retained-")
  const path = join(root, "packet")
  await writeFile(path, bytes, { mode: 0o600 })
  return path
}

async function generatedExchange(
  source?: Uint8Array,
  assessmentId = "claim-shadow-generated",
): Promise<Readonly<{ inputRoot: string; sourceSaltPath: string }>> {
  const assessment = JSON.parse(await readFile(join(golden, "assessment.json"), "utf8"))
  const salt = randomBytes(32)
  const commitment =
    source === undefined
      ? assessment.source.source_commitment
      : reviewedAnswerSourceCommitment(salt, source)
  const snapshot = {
    assessment_id: assessmentId,
    terminal_status: assessment.terminal_status,
    source: { ...assessment.source, source_commitment: commitment },
    case: assessment.case,
    controls: assessment.controls,
    counts: assessment.counts,
    review_declarations: assessment.review_declarations,
    exporter_local_chain_checks: assessment.exporter_local_chain_checks,
  }
  const artifacts = buildReviewedAnswerExchangeArtifacts(
    snapshot,
    await readFile(join(golden, "ume1-schema.json")),
  )
  const root = await temporary("goppi-reviewed-generated-")
  for (const artifact of artifacts)
    await writeFile(join(root, artifact.name), artifact.bytes, { mode: 0o600 })
  return { inputRoot: root, sourceSaltPath: await saltDirectoryFor(salt, commitment) }
}
