import { isAbsolute, relative, sep } from "node:path"

import { z } from "zod"

import { DigestSchema } from "../contracts/common.js"
import { createAuthoringTaskDrafts } from "../evalset/draft-task.js"
import { inventoryGitCandidates } from "../evalset/git-candidate-inventory.js"
import {
  canonicalizeGitRepositoryPath,
  createInventoryGitReadSession,
  type GitReadContext,
  type ReadOnlyGitOptions,
  readGitTopLevel,
} from "../evalset/git-object-reader.js"
import {
  StoredInventoryArtifactsSchema,
  storeInventoryArtifacts,
} from "../evalset/inventory-storage.js"
import { canonicalProjectRoot } from "../project/private-filesystem.js"
import { checkConfigMigration } from "./config.js"
import { ApplicationError } from "./errors.js"
import { parseRequiredOptions } from "./required-options.js"

const EvalsetInventoryActionSchema = z
  .object({
    root: z.string().min(1),
    args: z.array(z.string()).readonly(),
    gitExecutable: z.string().min(1).optional(),
  })
  .strict()
  .readonly()

const ParsedOptionsSchema = z
  .object({
    repository_path: z.string().min(1),
    limit: z.coerce.number().int().min(1).max(40),
  })
  .strict()
  .readonly()

export const EvalsetInventoryResultSchema = StoredInventoryArtifactsSchema.unwrap()
  .extend({
    schema: z.literal("goppi.evalset_inventory_result.v1"),
    repository_digest: DigestSchema,
    candidate_count: z.number().int().min(1).max(40),
    review_status: z.literal("pending_human_review"),
    execution_attempted: z.literal(false),
    source_write_attempted: z.literal(false),
  })
  .strict()
  .readonly()
export type EvalsetInventoryResult = z.infer<typeof EvalsetInventoryResultSchema>

export function isEvalsetInventoryCommand(args: readonly string[]): boolean {
  return args[0] === "inventory"
}

export async function inventoryEvalset(input: unknown): Promise<EvalsetInventoryResult> {
  const action = EvalsetInventoryActionSchema.parse(input)
  const options = parseOptions(action.args)
  const gitOptions: ReadOnlyGitOptions =
    action.gitExecutable === undefined ? {} : { gitExecutable: action.gitExecutable }
  const migration = await checkConfigMigration(action.root)
  if (migration.kind !== "up_to_date") {
    throw new ApplicationError("PROJECT_CONFIG_INVALID", { schema: migration.from_schema })
  }
  const gitSession = createInventoryGitReadSession(gitOptions)
  const repositoryTopLevel = canonicalGitTopLevel(options.repository_path, gitSession)
  const projectRoot = await canonicalProjectRoot(action.root)
  if (containsPath(repositoryTopLevel, projectRoot)) {
    throw new ApplicationError("EVALSET_SOURCE_PROJECT_OVERLAP")
  }
  const inventory = inventoryGitCandidates(
    {
      schema: "goppi.git_candidate_inventory_request.v1",
      repository_path: repositoryTopLevel,
      limit: options.limit,
    },
    gitSession,
  )
  const drafts = createAuthoringTaskDrafts(inventory)
  const stored = await storeInventoryArtifacts({
    project_root: action.root,
    inventory,
    drafts,
  })
  return EvalsetInventoryResultSchema.parse({
    schema: "goppi.evalset_inventory_result.v1",
    repository_digest: inventory.repository_digest,
    candidate_count: drafts.length,
    ...stored,
    review_status: "pending_human_review",
    execution_attempted: false,
    source_write_attempted: false,
  })
}

function canonicalGitTopLevel(repositoryPath: string, gitContext: GitReadContext): string {
  const canonicalInput = canonicalizeGitRepositoryPath(repositoryPath)
  return canonicalizeGitRepositoryPath(readGitTopLevel(canonicalInput, gitContext))
}

function containsPath(directory: string, candidate: string): boolean {
  const pathFromDirectory = relative(directory, candidate)
  return (
    pathFromDirectory.length === 0 ||
    (!pathFromDirectory.startsWith(`..${sep}`) &&
      pathFromDirectory !== ".." &&
      !isAbsolute(pathFromDirectory))
  )
}

function parseOptions(args: readonly string[]): z.infer<typeof ParsedOptionsSchema> {
  if (args[0] !== "inventory") {
    throw new ApplicationError("CLI_USAGE_INVALID", { command: "evalset inventory" })
  }
  const options = parseRequiredOptions(args.slice(1), ["--repo", "--limit"], "evalset inventory")
  const parsed = ParsedOptionsSchema.safeParse({
    repository_path: options.get("--repo"),
    limit: options.get("--limit"),
  })
  if (!parsed.success) {
    throw new ApplicationError(
      "CLI_USAGE_INVALID",
      { command: "evalset inventory" },
      {
        cause: parsed.error,
      },
    )
  }
  return parsed.data
}
