import { chmod, cp, readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { z } from "zod"

import {
  type ApplicationCommandResult,
  ApplicationCommandResultSchema,
} from "../../src/application/command-contracts.js"
import { DigestSchema } from "../../src/contracts/common.js"
import { runCapturedCli } from "../application/split-salt-canary.js"

export const fixturesRoot = fileURLToPath(new URL("../../fixtures", import.meta.url))
export const contractPath = join(fixturesRoot, "exchange-contract/contract.json")

const CountSchema = z.number().int().nonnegative()
const ArmOutcomesSchema = z.strictObject({
  observed_true: CountSchema,
  observed_false: CountSchema,
  endpoint_failure: CountSchema,
  missing: CountSchema,
})
const FactsSchema = z.union([
  z.strictObject({
    planned: CountSchema,
    observed_true: CountSchema,
    observed_false: CountSchema,
    missing: CountSchema,
    /** The number of rows with each usage status. */
    usage: z.record(z.string(), CountSchema),
    cost_total: z.strictObject({
      status: z.string(),
      value: z.number().nullable(),
      source: z.string(),
    }),
  }),
  z.strictObject({
    row_count: CountSchema,
    cycle_status: z.string(),
    capture_counts: z.record(z.string(), CountSchema),
    stages: z.array(
      z.strictObject({
        stage: z.string(),
        execution_status: z.string(),
        rows: CountSchema,
        outcomes: z.strictObject({ baseline: ArmOutcomesSchema, candidate: ArmOutcomesSchema }),
      }),
    ),
    /** Only v2 has a runner declaration. */
    thinking_level: z
      .strictObject({ value: z.string().nullable(), source: z.string().nullable() })
      .optional(),
  }),
  z.strictObject({
    state: z.string(),
    approval_recorded: z.boolean(),
    generation_recorded: z.boolean(),
  }),
  z.strictObject({
    planned: CountSchema,
    observed: CountSchema,
    abstained: CountSchema,
    missing: CountSchema,
    error: CountSchema,
  }),
])
const MemberSchema = z.union([
  z.strictObject({
    schema: z.string(),
    pointer: z.string(),
    optional: z.literal(true).optional(),
  }),
  z.strictObject({ copy_of: z.string() }),
])
const SchemaOverridesSchema = z.record(z.string(), z.string())
const ExampleSchema = z.strictObject({
  name: z.string(),
  path: z.string(),
  verdict: z.enum(["accepted", "refused"]),
  /** The schemas that this example uses in place of the schemas of the format. */
  schema_overrides: SchemaOverridesSchema.optional(),
  facts: FactsSchema.optional(),
  verifier: z.strictObject({ command: z.array(z.string()), result: z.string() }).optional(),
  inputs: z
    .strictObject({
      exchange: z.string(),
      stage: z.string(),
      split: z.string(),
      policy: z.string(),
    })
    .optional(),
})
const FormatSchema = z.strictObject({
  id: z.string(),
  producer: z.enum(["goppi", "both"]),
  consumer: z.enum(["eosa", "both"]),
  goppi_command: z.string(),
  eosa_command: z.string(),
  members: z.record(z.string(), MemberSchema),
  examples: z.array(ExampleSchema).min(1),
})
export const ExchangeContractSchema = z.strictObject({
  schema: z.literal("goppi_eosa.exchange_contract.v1"),
  contract_version: z.string().regex(/^[1-9][0-9]*\.[0-9]+\.[0-9]+$/),
  schemas: z.record(
    z.string(),
    z.discriminatedUnion("owner", [
      z.strictObject({ owner: z.literal("goppi") }),
      z.strictObject({ owner: z.literal("eosa"), eosa_path: z.string() }),
    ]),
  ),
  formats: z.array(FormatSchema).min(1),
  files: z.record(z.string(), z.strictObject({ sha256: DigestSchema, bytes: CountSchema })),
})
export type ExchangeContract = z.infer<typeof ExchangeContractSchema>
export type SchemaOverrides = z.infer<typeof SchemaOverridesSchema>
export type ContractFormat = z.infer<typeof FormatSchema>
export type ContractExample = z.infer<typeof ExampleSchema>

export async function readContract(): Promise<ExchangeContract> {
  return ExchangeContractSchema.parse(JSON.parse(await readFile(contractPath, "utf8")))
}

export function contractFormat(contract: ExchangeContract, id: string): ContractFormat {
  const format = contract.formats.find((item) => item.id === id)
  if (format === undefined) throw new Error(`contract has no format ${id}`)
  return format
}

/** List each file in `target` that is not a member of the format. */
export async function unknownMembers(format: ContractFormat, target: string): Promise<string[]> {
  return (await readdir(target, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(target.length + 1))
    .filter((file) => !Object.hasOwn(format.members, file))
}

/**
 * List each missing member in `target`, and each document that its goppi schema refuses. This
 * function does not check eosa schemas, because Zod does not read all of their rules. The eosa gate
 * checks the same example bytes with those schemas.
 */
export async function schemaProblems(
  contract: ExchangeContract,
  format: ContractFormat,
  target: string,
  overrides: SchemaOverrides = {},
): Promise<string[]> {
  const problems: string[] = []
  for (const [member, rule] of Object.entries(format.members)) {
    const bytes = await readFile(join(target, member)).catch(() => null)
    if (bytes === null) {
      if ("copy_of" in rule || rule.optional !== true) problems.push(`${member}: missing`)
      continue
    }
    if ("copy_of" in rule) {
      const schema = overrides[rule.copy_of] ?? rule.copy_of
      if (!bytes.equals(await readFile(join(fixturesRoot, schema))))
        problems.push(`${member}: schema bytes differ`)
      continue
    }
    const schema = overrides[rule.schema] ?? rule.schema
    const listed = contract.schemas[schema]
    if (listed === undefined) throw new Error(`${schema}: not in the contract`)
    if (listed.owner !== "goppi") continue
    const text = bytes.toString("utf8")
    const validator = await contractValidator(schema, rule.pointer)
    const documents = member.endsWith(".jsonl") ? text.trimEnd().split("\n") : [text]
    for (const [index, document] of documents.entries()) {
      const issue = validator.safeParse(JSON.parse(document)).error?.issues[0]
      if (issue !== undefined)
        problems.push(`${member}[${index}] ${issue.path.join("/")}: ${issue.message}`)
    }
  }
  return problems
}

const validators = new Map<string, z.ZodType>()

/** The value at the pointer is a stand-alone schema document. */
async function contractValidator(path: string, pointer: string): Promise<z.ZodType> {
  const key = `${path}#${pointer}`
  const known = validators.get(key)
  if (known !== undefined) return known
  let schema = JSON.parse(await readFile(join(fixturesRoot, path), "utf8"))
  for (const token of pointer.split("/").slice(1)) schema = schema[token]
  if (schema === undefined) throw new Error(`${key}: no schema`)
  const validator = z.fromJSONSchema(schema)
  validators.set(key, validator)
  return validator
}

/** Copy one exchange with the private modes that the readers require. */
export async function copyPrivateExchange(source: string, target: string): Promise<string> {
  await cp(source, target, { recursive: true })
  await chmod(target, 0o700)
  for (const entry of await readdir(target, { recursive: true, withFileTypes: true }))
    await chmod(join(entry.parentPath, entry.name), entry.isDirectory() ? 0o700 : 0o600)
  return target
}

/** Run the goppi CLI in this process and read its JSON result. */
export async function runGoppi(args: readonly string[]): Promise<ApplicationCommandResult> {
  const { stdout } = await runCapturedCli([...args, "--json"], fixturesRoot)
  return ApplicationCommandResultSchema.parse(JSON.parse(stdout))
}

/** Replace the values that change with the input directory. */
export function verifierTemplate(result: ApplicationCommandResult, input: string): unknown {
  const text = JSON.stringify({ ...result, content_digest: "<CONTENT_DIGEST>" })
  return JSON.parse(text.replaceAll(input, "<INPUT>"))
}
