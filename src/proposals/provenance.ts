import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import type { ProviderProposal } from "./contracts.js"

const DeterministicProviderIdentitySchema = z
  .object({
    kind: z.literal("deterministic"),
    template_id: z.literal("goppi.deterministic_proposal.v1"),
    config_digest: DigestSchema,
  })
  .strict()
  .readonly()

const ImportedProviderIdentitySchema = z
  .object({ kind: z.literal("imported"), config_digest: DigestSchema })
  .strict()
  .readonly()

const CommandProviderIdentitySchema = z
  .object({
    kind: z.literal("command"),
    provider: z.string().trim().min(1),
    model: z.string().trim().min(1),
    executable_digest: DigestSchema,
    config_digest: DigestSchema,
    max_cost_usd: z.number().positive(),
  })
  .strict()
  .readonly()

export const ProposalProviderIdentitySchema = z.discriminatedUnion("kind", [
  DeterministicProviderIdentitySchema,
  ImportedProviderIdentitySchema,
  CommandProviderIdentitySchema,
])

export type ProposalProviderIdentity = z.infer<typeof ProposalProviderIdentitySchema>

export const ProposalProviderProvenanceSchema = z
  .object({ identity: ProposalProviderIdentitySchema, output_digest: DigestSchema })
  .strict()
  .readonly()

export function digestProviderValue(kind: string, value: unknown): string {
  return calculateLengthPrefixedSha256(["goppi:proposal-provider:v1", kind, canonicalJson(value)])
}

export function digestProviderOutput(output: ProviderProposal): string {
  return digestProviderValue("output", output)
}
