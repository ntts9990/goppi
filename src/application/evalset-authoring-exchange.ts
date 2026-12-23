import { createHash } from "node:crypto"
import { readdir } from "node:fs/promises"
import { basename, join } from "node:path"

import { z } from "zod"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { exactUtf8 } from "../content-addressing/exact-utf8.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import { EvalsetApprovalReceiptSchema } from "../evalset/authoring.js"
import { createAuthoringView } from "../evalset/split.js"
import { loadApprovedEvalset, loadEvalsetDraft, loadPrivateConfirm } from "../evalset/storage.js"
import { AuthoringViewSchema } from "../evalset/types.js"
import { readProjectFile } from "../project/artifacts.js"
import {
  isMissing,
  publishPrivateFileNoReplace,
  reserveFreshPrivateExchangeDirectory,
} from "../project/private-filesystem.js"
import { readStableDirectory } from "../project/stable-directory-reader.js"

const FILE_MAX = 8 * 1024 * 1024
const MANIFEST_DOMAIN = "goppi:evalset-authoring-exchange:v1"
const GENERATION_DOMAIN = "goppi:evalset-generation-export:v1"
const PUBLIC_DRAFT_DOMAIN = "goppi:evalset-authoring-public-draft:v1"
const PublicDraftSchema = z
  .object({
    schema: z.literal("goppi.evalset_authoring_public_draft.v1"),
    draft_digest: DigestSchema,
    evalset_digest: DigestSchema,
    evalset_id: z.string().min(1),
    classification: z.enum(["synthetic_fixture", "curated_development"]),
    split_policy_digest: DigestSchema,
    assignment_digest: DigestSchema,
    split_salt_origin: z.enum(["csprng_generated", "unmarked"]),
    case_ids: z.array(z.string().min(1)).min(2),
    authoring_view_sha256: DigestSchema,
    content_digest: DigestSchema,
  })
  .strict()
const GenerationSchema = z
  .object({
    schema: z.literal("goppi.evalset_generation_export.v1"),
    draft_digest: DigestSchema,
    generation_digest: DigestSchema,
    spec_digest: DigestSchema,
    response_sha256: DigestSchema,
    tool: z.string().min(1),
    model: z.string().min(1),
    content_digest: DigestSchema,
  })
  .strict()
const MemberSchema = z
  .object({ sha256: DigestSchema, byte_length: z.number().int().nonnegative() })
  .strict()
const ManifestSchema = z
  .object({
    schema: z.literal("goppi.evalset_authoring_exchange.v1"),
    state: z.enum(["draft_pending_review", "evalset_approved"]),
    draft_digest: DigestSchema,
    evalset_digest: DigestSchema,
    approval_receipt_digest: DigestSchema.nullable(),
    generation_digest: DigestSchema.nullable(),
    members: z.record(z.string(), MemberSchema),
    content_digest: DigestSchema,
  })
  .strict()

/** The JSON shape of each exchange member. The exchange contract publishes these as JSON Schema. */
export const EVALSET_AUTHORING_EXCHANGE_MEMBER_SCHEMAS = Object.freeze({
  "authoring-view.json": AuthoringViewSchema,
  "draft-binding.json": PublicDraftSchema,
  "evalset-approval.json": EvalsetApprovalReceiptSchema,
  "generation.json": GenerationSchema,
  "manifest.json": ManifestSchema,
})

export class EvalsetAuthoringExchangeError extends Error {
  readonly name = "EvalsetAuthoringExchangeError"
  constructor(
    readonly code:
      | "AUTHORING_EXCHANGE_INVALID"
      | "AUTHORING_EXCHANGE_SOURCE_INVALID"
      | "AUTHORING_EXCHANGE_OUTPUT_INVALID"
      | "AUTHORING_EXCHANGE_GENERATION_RECORD_MISSING",
    options?: ErrorOptions,
  ) {
    super(code, options)
  }
}

export async function exportEvalsetAuthoring(
  input: Readonly<{ projectRoot: string; draftDigest: string; outputRoot: string }>,
) {
  let publishing = false
  try {
    const draft = await loadEvalsetDraft(
      `${input.projectRoot}/goppi.project.json`,
      input.draftDigest,
    )
    const draftBytes = await readProjectFile(
      input.projectRoot,
      `.goppi/evalset/draft/${draft.content_digest.slice(7)}.json`,
      { maxBytes: FILE_MAX },
    )
    if (draftBytes !== `${canonicalJson(draft)}\n`) throw new Error("private draft bytes changed")
    const privateConfirm = await loadPrivateConfirm(
      `${input.projectRoot}/goppi.project.json`,
      draft.evalset.content_digest,
    )
    if (privateConfirm.artifact.content_digest !== draft.private_confirm_digest)
      throw new Error("private confirmation binding changed")
    const authoring = createAuthoringView(draft.evalset)
    let viewBytes = `${canonicalJson(authoring)}\n`
    let approvalBytes: string | undefined
    try {
      const approved = await loadApprovedEvalset(
        `${input.projectRoot}/goppi.project.json`,
        draft.content_digest,
      )
      approvalBytes = await readProjectFile(
        input.projectRoot,
        `.goppi/evalset/approved/${draft.content_digest.slice(7)}/approval-receipt.json`,
        { maxBytes: FILE_MAX },
      )
      if (
        approved.receipt.content_digest !==
        EvalsetApprovalReceiptSchema.parse(JSON.parse(approvalBytes)).content_digest
      )
        throw new Error("approval changed")
      if (approvalBytes !== `${canonicalJson(approved.receipt)}\n`)
        throw new Error("approval bytes changed")
      viewBytes = await readProjectFile(
        input.projectRoot,
        `.goppi/evalset/approved/${draft.content_digest.slice(7)}/authoring.json`,
        { maxBytes: FILE_MAX },
      )
      if (
        viewBytes !== `${canonicalJson(authoring)}\n` ||
        canonicalJson(approved.authoring) !== canonicalJson(authoring)
      )
        throw new Error("authoring view changed")
    } catch (cause) {
      if (
        !isMissing(cause) &&
        !(cause instanceof Error && "code" in cause && cause.code === "ARTIFACT_NOT_FOUND")
      )
        throw cause
    }
    const publicDraft = sealPublicDraft({
      schema: "goppi.evalset_authoring_public_draft.v1",
      draft_digest: draft.content_digest,
      evalset_digest: draft.evalset.content_digest,
      evalset_id: draft.evalset.evalset_id,
      classification: draft.evalset.classification,
      split_policy_digest: authoring.split_policy_digest,
      assignment_digest: authoring.assignment_digest,
      split_salt_origin: draft.split_salt_origin ?? "unmarked",
      case_ids: draft.evalset.cases.map((item) => item.case_id),
      authoring_view_sha256: rawDigest(viewBytes),
    })
    const files: Record<string, string> = {
      "draft-binding.json": `${canonicalJson(publicDraft)}\n`,
      "authoring-view.json": viewBytes,
    }
    if (approvalBytes !== undefined) files["evalset-approval.json"] = approvalBytes
    const linkPath = `.goppi/evalset/generation-links/${draft.content_digest.slice(7)}.json`
    let linkBytes: string | undefined
    try {
      linkBytes = await readProjectFile(input.projectRoot, linkPath, { maxBytes: 4096 })
    } catch (cause) {
      if (!isMissing(cause)) throw cause
    }
    if (linkBytes !== undefined) {
      const link = JSON.parse(linkBytes) as Record<string, unknown>
      if (
        link["schema"] !== "goppi.evalset_generation_link.v1" ||
        link["draft_digest"] !== draft.content_digest ||
        !DigestSchema.safeParse(link["generation_digest"]).success
      )
        throw new Error("generation link invalid")
      const generationDigest = String(link["generation_digest"])
      let recordBytes: string
      try {
        recordBytes = await readProjectFile(
          input.projectRoot,
          `.goppi/authoring/generation-${generationDigest.slice(7)}.json`,
          { maxBytes: FILE_MAX },
        )
      } catch (cause) {
        if (isMissing(cause))
          throw new EvalsetAuthoringExchangeError("AUTHORING_EXCHANGE_GENERATION_RECORD_MISSING", {
            cause,
          })
        throw cause
      }
      const record = JSON.parse(recordBytes) as Record<string, unknown>
      const { content_digest: recordDigest, ...payload } = record
      if (
        recordDigest !== generationDigest ||
        calculateLengthPrefixedSha256(["goppi:evalset-generation:v1", canonicalJson(payload)]) !==
          generationDigest ||
        record["state"] !== "proposal_ready_for_human_review"
      )
        throw new Error("generation record invalid")
      const generation = sealGeneration({
        schema: "goppi.evalset_generation_export.v1",
        draft_digest: draft.content_digest,
        generation_digest: generationDigest,
        spec_digest: DigestSchema.parse(record["spec_digest"]),
        response_sha256: DigestSchema.parse(record["response_sha256"]),
        tool: basename(String(record["tool"])),
        model: String(record["model"]),
      })
      files["generation.json"] = `${canonicalJson(generation)}\n`
    }
    const manifest = makeManifest(files)
    validateClosure({ ...files, "manifest.json": `${canonicalJson(manifest)}\n` })
    publishing = true
    const output = await reserveFreshPrivateExchangeDirectory(input.projectRoot, input.outputRoot)
    for (const [name, content] of Object.entries({
      ...files,
      "manifest.json": `${canonicalJson(manifest)}\n`,
    })) {
      await publishPrivateFileNoReplace({ target: join(output, name), artifact: name, content })
    }
    return {
      schema: "goppi.evalset_authoring_exchange_export_result.v1",
      action: "evalset_export_authoring",
      state: manifest.state,
      output,
      draft_digest: draft.content_digest,
      approval_receipt_digest: manifest.approval_receipt_digest,
      generation_digest: manifest.generation_digest,
      manifest_digest: manifest.content_digest,
      source_private_draft_checked: true,
      profile_criteria_sealed: false,
      independent_provenance_established: false,
    }
  } catch (cause) {
    if (cause instanceof EvalsetAuthoringExchangeError) throw cause
    throw new EvalsetAuthoringExchangeError(
      publishing ? "AUTHORING_EXCHANGE_OUTPUT_INVALID" : "AUTHORING_EXCHANGE_SOURCE_INVALID",
      { cause },
    )
  }
}

export async function verifyEvalsetAuthoringExchange(inputRoot: string) {
  try {
    const names = (await readdir(inputRoot)).toSorted()
    const allowed = new Set([
      "manifest.json",
      "draft-binding.json",
      "authoring-view.json",
      "evalset-approval.json",
      "generation.json",
    ])
    if (
      !names.includes("manifest.json") ||
      !names.includes("draft-binding.json") ||
      !names.includes("authoring-view.json") ||
      names.some((name) => !allowed.has(name))
    )
      throw new Error("exchange members invalid")
    const read = await readStableDirectory({
      root: inputRoot,
      files: names.map((name) => ({ name, maxBytes: FILE_MAX })),
      maxBytes: FILE_MAX * 4,
      maxReadMs: 30_000,
    })
    const files: Record<string, string> = {}
    for (const name of names) {
      const bytes = read.bytes[name]
      const decoded = bytes === undefined ? null : exactUtf8(bytes)
      if (decoded === null) throw new Error("exchange member is not exact UTF-8")
      files[name] = decoded
    }
    const manifest = validateClosure(files)
    await read.assertUnchanged()
    return {
      schema: "goppi.evalset_authoring_exchange_verify_result.v1",
      action: "evalset_verify_authoring_exchange",
      state: manifest.state,
      draft_digest: manifest.draft_digest,
      approval_receipt_digest: manifest.approval_receipt_digest,
      generation_digest: manifest.generation_digest,
      manifest_digest: manifest.content_digest,
      integrity_scope: "self_consistent_content_closure",
      authenticity: "content_digest_only",
      private_draft_digest_independently_recomputed: false,
      profile_criteria_sealed: false,
      independent_provenance_established: false,
      next_command: null,
    }
  } catch (cause) {
    throw new EvalsetAuthoringExchangeError("AUTHORING_EXCHANGE_INVALID", { cause })
  }
}

function makeManifest(files: Record<string, string>) {
  const draft = PublicDraftSchema.parse(JSON.parse(files["draft-binding.json"] ?? "null"))
  const approval =
    files["evalset-approval.json"] === undefined
      ? null
      : EvalsetApprovalReceiptSchema.parse(JSON.parse(files["evalset-approval.json"]))
  const generation =
    files["generation.json"] === undefined
      ? null
      : GenerationSchema.parse(JSON.parse(files["generation.json"]))
  const payload = {
    schema: "goppi.evalset_authoring_exchange.v1" as const,
    state: approval === null ? ("draft_pending_review" as const) : ("evalset_approved" as const),
    draft_digest: draft.draft_digest,
    evalset_digest: draft.evalset_digest,
    approval_receipt_digest: approval?.content_digest ?? null,
    generation_digest: generation?.generation_digest ?? null,
    members: Object.fromEntries(
      Object.entries(files).map(([name, text]) => [
        name,
        { sha256: rawDigest(text), byte_length: Buffer.byteLength(text, "utf8") },
      ]),
    ),
  }
  return ManifestSchema.parse({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([MANIFEST_DOMAIN, canonicalJson(payload)]),
  })
}

function validateClosure(files: Record<string, string>) {
  const manifest = ManifestSchema.parse(JSON.parse(files["manifest.json"] ?? "null"))
  const otherFiles = Object.fromEntries(
    Object.entries(files).filter(([name]) => name !== "manifest.json"),
  )
  if (canonicalJson(makeManifest(otherFiles)) !== canonicalJson(manifest))
    throw new Error("manifest mismatch")
  const draft = PublicDraftSchema.parse(JSON.parse(files["draft-binding.json"] ?? "null"))
  const { content_digest: _publicDigest, ...draftPayload } = draft
  const view = AuthoringViewSchema.parse(JSON.parse(files["authoring-view.json"] ?? "null"))
  if (
    files["draft-binding.json"] !== `${canonicalJson(draft)}\n` ||
    files["authoring-view.json"] !== `${canonicalJson(view)}\n` ||
    calculateLengthPrefixedSha256([PUBLIC_DRAFT_DOMAIN, canonicalJson(draftPayload)]) !==
      draft.content_digest ||
    draft.authoring_view_sha256 !== rawDigest(files["authoring-view.json"]) ||
    draft.evalset_digest !== view.evalset_digest ||
    draft.split_policy_digest !== view.split_policy_digest ||
    draft.assignment_digest !== view.assignment_digest ||
    new Set(draft.case_ids).size !== draft.case_ids.length ||
    view.cases.some((item) => !draft.case_ids.includes(item.case_id)) ||
    draft.case_ids.length <= view.cases.length
  )
    throw new Error("public draft binding invalid")
  if (manifest.state === "evalset_approved") {
    const approval = EvalsetApprovalReceiptSchema.parse(
      JSON.parse(files["evalset-approval.json"] ?? "null"),
    )
    if (
      files["evalset-approval.json"] !== `${canonicalJson(approval)}\n` ||
      approval.draft_digest !== draft.draft_digest ||
      approval.evalset_digest !== draft.evalset_digest ||
      approval.assignment_digest !== draft.assignment_digest ||
      approval.case_ids.length !== draft.case_ids.length ||
      approval.case_ids.some((id) => !draft.case_ids.includes(id)) ||
      (approval.split_salt_origin ?? "unmarked") !== draft.split_salt_origin
    )
      throw new Error("approval binding invalid")
  }
  if (files["generation.json"] !== undefined) {
    const generation = GenerationSchema.parse(JSON.parse(files["generation.json"]))
    const { content_digest: _digest, ...payload } = generation
    if (
      files["generation.json"] !== `${canonicalJson(generation)}\n` ||
      generation.draft_digest !== draft.draft_digest ||
      calculateLengthPrefixedSha256([GENERATION_DOMAIN, canonicalJson(payload)]) !==
        generation.content_digest
    )
      throw new Error("generation binding invalid")
  }
  return manifest
}

function sealPublicDraft(payload: Omit<z.infer<typeof PublicDraftSchema>, "content_digest">) {
  return PublicDraftSchema.parse({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([PUBLIC_DRAFT_DOMAIN, canonicalJson(payload)]),
  })
}

function sealGeneration(payload: Omit<z.infer<typeof GenerationSchema>, "content_digest">) {
  return GenerationSchema.parse({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([GENERATION_DOMAIN, canonicalJson(payload)]),
  })
}

function rawDigest(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`
}
