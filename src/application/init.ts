import { lstat } from "node:fs/promises"
import { basename, relative, resolve } from "node:path"
import {
  ensurePrivateProjectDirectory,
  ensurePrivateProjectJsonTemplate,
  projectDirectoryExists,
  resolveProjectDirectoryPath,
} from "../project/artifacts.js"
import { RelativeProjectPathSchema, sealProjectConfig } from "../project/contracts.js"
import { GOPPI_IGNORE_FILE, GOPPI_LAYOUT } from "../project/layout.js"
import {
  enrollProjectDataIdentity,
  PROJECT_DATA_IDENTITY_PATH,
  readProjectDataIdentity,
} from "../project/project-identity-store.js"
import { isSupportedNodeVersion } from "../runtime/node-version.js"
import { ApplicationError } from "./errors.js"

const POLICY_TEMPLATE = {
  schema: "goppi.policy.v1",
  scheduler: { enabled: false },
  sandbox: { container_required_for_automation: false },
} as const

export type InitResult = Readonly<{
  readonly command: "init"
  readonly created: readonly string[]
  readonly existing: readonly string[]
}>

export async function initializeProject(root: string, targetInput: unknown): Promise<InitResult> {
  const relativeTarget = relative(
    resolve(root),
    resolve(root, parseTarget(targetInput)),
  ).replaceAll("\\", "/")
  const target = RelativeProjectPathSchema.safeParse(relativeTarget)
  if (!target.success) {
    throw new ApplicationError("INIT_TARGET_INVALID", {}, { cause: target.error })
  }
  if (!isSupportedNodeVersion(process.versions.node))
    throw new ApplicationError("NODE_VERSION_UNSUPPORTED")
  await resolveProjectDirectoryPath(root, target.data)
  const ignoreFileExisted = await lstat(resolve(root, GOPPI_IGNORE_FILE.path)).then(
    () => true,
    () => false,
  )
  const existingIdentity = await readProjectDataIdentity(root)
  const privateNamespaceExists = await projectPrivateNamespaceExists(root)
  const identityEnrollment =
    existingIdentity !== undefined || !privateNamespaceExists
      ? await enrollProjectDataIdentity(root)
      : undefined
  const projectId = projectIdFromRoot(root)
  const config = sealProjectConfig({
    schema: "goppi.project_config.v1",
    project_id: projectId,
    target_root: target.data,
    environment_allowlist: ["CI", "PATH"],
    runner: {
      schema: "goppi.runner_command.v1",
      executable: process.execPath,
      argv: [],
    },
    verifier: {
      schema: "goppi.verifier_command.v1",
      executable: process.execPath,
      argv: [],
      protocol: "json_stdio_v1",
    },
    budgets: {
      case: { max_rollouts: 1, max_tokens: 10_000, max_cost_usd: 1, timeout_ms: 60_000 },
      stage: { max_rollouts: 10, max_tokens: 100_000, max_cost_usd: 10, timeout_ms: 600_000 },
      run: { max_rollouts: 20, max_tokens: 200_000, max_cost_usd: 20, timeout_ms: 1_200_000 },
    },
    proposal_provider: {
      schema: "goppi.proposal_provider.v1",
      kind: "deterministic",
      enabled: true,
    },
  })
  const directoryPaths = Object.values(GOPPI_LAYOUT).filter((path) => !path.endsWith(".json"))
  await Promise.all(directoryPaths.map((path) => ensurePrivateProjectDirectory(root, path)))
  const outcomes = await Promise.all([
    ensurePrivateProjectJsonTemplate(root, GOPPI_LAYOUT.config, config),
    ensurePrivateProjectJsonTemplate(root, GOPPI_LAYOUT.policy, POLICY_TEMPLATE),
  ])
  const files = [GOPPI_LAYOUT.config, GOPPI_LAYOUT.policy]
  return {
    command: "init",
    created: [
      ...files.filter((_path, index) => outcomes[index] === "created"),
      ...(identityEnrollment?.disposition === "created" ? [PROJECT_DATA_IDENTITY_PATH] : []),
      ...(ignoreFileExisted ? [] : [GOPPI_IGNORE_FILE.path]),
    ],
    existing: [
      ...files.filter((_path, index) => outcomes[index] === "existing"),
      ...(identityEnrollment?.disposition === "existing" ? [PROJECT_DATA_IDENTITY_PATH] : []),
      ...(ignoreFileExisted ? [GOPPI_IGNORE_FILE.path] : []),
    ],
  }
}

async function projectPrivateNamespaceExists(root: string): Promise<boolean> {
  return projectDirectoryExists(root, ".goppi")
}

function parseTarget(input: unknown): string {
  if (typeof input !== "string" || input.trim().length === 0) {
    throw new ApplicationError("INIT_TARGET_INVALID")
  }
  return input
}

function projectIdFromRoot(root: string): string {
  const normalized = basename(resolve(root))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return /^[a-z]/.test(normalized) ? normalized : `project-${normalized || "local"}`
}
