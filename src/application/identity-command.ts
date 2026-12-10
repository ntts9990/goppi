import { isAbsolute } from "node:path"
import { DigestSchema } from "../contracts/common.js"
import { readProjectFile } from "../project/artifacts.js"
import { ProjectConfigSchema } from "../project/contracts.js"
import {
  enrollProjectDataIdentity,
  readProjectDataIdentity,
} from "../project/project-identity-store.js"
import {
  activateWorkspaceAuthority,
  readWorkspaceAuthority,
} from "../project/workspace-authority-store.js"
import type { ApplicationCommandRequest } from "./command-contracts.js"
import { ApplicationError } from "./errors.js"
import { adoptIdentityBearingObservationArchive } from "./project-adoption.js"
import { parseRequiredOptions } from "./required-options.js"

export async function executeIdentityCommand(request: ApplicationCommandRequest) {
  const [namespace, action, ...extra] = request.args
  if (namespace === "identity" && action === "adopt") {
    const options = parseRequiredOptions(extra, ["--archive-root", "--archive"], "config")
    const archiveRoot = options.get("--archive-root")
    const id = DigestSchema.safeParse(options.get("--archive"))
    if (archiveRoot === undefined || !isAbsolute(archiveRoot) || !id.success)
      throw new ApplicationError("CLI_USAGE_INVALID", { command: "config" })
    return adoptIdentityBearingObservationArchive({
      archiveProjectRoot: archiveRoot,
      destinationProjectRoot: request.system.cwd,
      identityArchiveId: id.data,
    })
  }
  if (
    namespace !== "identity" ||
    extra.length !== 0 ||
    !["show", "enroll", "activate"].includes(action ?? "")
  )
    throw new ApplicationError("CLI_USAGE_INVALID", { command: "config" })
  const root = request.system.cwd
  if (action !== "show") {
    // Identity mutation belongs to an initialized project, never an arbitrary folder.
    ProjectConfigSchema.parse(JSON.parse(await readProjectFile(root, ".goppi/config.json")))
    if (action === "enroll") await enrollProjectDataIdentity(root)
    else await activateWorkspaceAuthority(root)
  }
  const identity = await readProjectDataIdentity(root)
  const authority = await readWorkspaceAuthority(root)
  return {
    schema: "goppi.project_identity_view.v1" as const,
    action,
    data_identity: identity ?? null,
    execution_binding:
      authority === undefined
        ? { mode: "legacy_project_integrity" as const }
        : {
            mode: "workspace_authority" as const,
            authority_id: authority.record.authority_id,
            epoch: authority.record.epoch,
            binding_digest: authority.binding_digest,
          },
    fresh_attempts_started: 0,
    execution_authorized: false,
    merge_authorized: false,
  }
}
