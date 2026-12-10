import { z } from "zod"

import type { ProposalRequest, ProviderProposal } from "./contracts.js"
import { ProviderProposalSchema } from "./contracts.js"
import { ProposalError } from "./errors.js"
import { digestProviderValue, type ProposalProviderIdentity } from "./provenance.js"

export type ProposalProviderContext = Readonly<{
  readonly failureSummary: ProposalRequest["failure_summary"]
  readonly target: ProposalRequest["target"]
}>

export type ProposalProvider = Readonly<{
  readonly kind: "deterministic" | "imported" | "command"
  readonly identity: ProposalProviderIdentity
  readonly maxCostUsd?: number
  readonly generate: (context: ProposalProviderContext) => Promise<unknown>
}>

export function createDeterministicProposalProvider(): ProposalProvider {
  return {
    kind: "deterministic",
    identity: {
      kind: "deterministic",
      template_id: "goppi.deterministic_proposal.v1",
      config_digest: digestProviderValue("deterministic-config", {
        template_id: "goppi.deterministic_proposal.v1",
      }),
    },
    async generate(context) {
      const attribution = context.failureSummary.attributions[0]
      const block = context.target.evolve_blocks[0]
      if (attribution === undefined || block === undefined) {
        throw new ProposalError("PROVIDER_OUTPUT_REJECTED", "missing target attribution or block")
      }
      return {
        schema: "goppi.provider_proposal.v1",
        component: attribution.component,
        path: context.target.path,
        evolve_block_id: block.id,
        root_cause_hypothesis: context.failureSummary.hypothesis,
        replacement: deterministicReplacement(context.failureSummary.failure_code),
        prediction: {
          benefit: `Address the observed ${context.failureSummary.failure_code} failure.`,
          regressions: [
            {
              risk: "The added instruction may increase execution latency.",
              case_ids: [`explore:${context.failureSummary.summary_id}`],
            },
          ],
        },
        rollout_budget: { max_runs: 20, max_cost_usd: 25 },
      }
    },
  }
}

export function createImportedProposalProvider(output: unknown): ProposalProvider {
  return {
    kind: "imported",
    identity: {
      kind: "imported",
      config_digest: digestProviderValue("imported-config", { mode: "explicit" }),
    },
    async generate() {
      return output
    },
  }
}

const CommandProviderConfigSchema = z
  .object({
    executable: z.string().trim().min(1),
    provider: z.string().trim().min(1),
    model: z.string().trim().min(1),
    max_cost_usd: z.number().positive(),
  })
  .strict()
  .readonly()

export type CommandProviderRunner = (
  config: z.infer<typeof CommandProviderConfigSchema>,
  context: ProposalProviderContext,
) => Promise<unknown>

export function createCommandProposalProvider(
  configInput: unknown,
  runner: CommandProviderRunner,
): ProposalProvider {
  const parsed = CommandProviderConfigSchema.safeParse(configInput)
  if (!parsed.success) {
    throw new ProposalError(
      "PROVIDER_NOT_CONFIGURED",
      "executable, provider, model, and budget required",
    )
  }
  const config = parsed.data
  return {
    kind: "command",
    identity: {
      kind: "command",
      provider: config.provider,
      model: config.model,
      executable_digest: digestProviderValue("executable", config.executable),
      config_digest: digestProviderValue("command-config", config),
      max_cost_usd: config.max_cost_usd,
    },
    maxCostUsd: config.max_cost_usd,
    async generate(context) {
      return runner(config, context)
    },
  }
}

export function parseProviderProposal(input: unknown): ProviderProposal {
  const parsed = ProviderProposalSchema.safeParse(input)
  if (!parsed.success) {
    throw new ProposalError("PROVIDER_OUTPUT_REJECTED", "provider output violates schema")
  }
  return parsed.data
}

function deterministicReplacement(failureCode: string): string {
  if (failureCode === "verification_omitted") {
    return "Run the verifier before reporting success."
  }
  return `Address the observed ${failureCode} condition before reporting success.`
}
