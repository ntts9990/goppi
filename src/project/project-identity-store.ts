import { randomUUID } from "node:crypto"

import { z } from "zod"

import { ensurePrivateProjectJsonTemplate, readProjectFile } from "./artifacts.js"
import { isMissing } from "./private-filesystem.js"
import {
  type ProjectDataIdentity,
  ProjectDataIdentitySchema,
  sealProjectDataIdentity,
} from "./project-identity-contracts.js"

export const PROJECT_DATA_IDENTITY_PATH = ".goppi/identity/data.json"
const PROJECT_DATA_IDENTITY_MAX_BYTES = 64 * 1_024

export class ProjectDataIdentityError extends Error {
  readonly code = "PROJECT_DATA_IDENTITY_INVALID"

  constructor() {
    super("PROJECT_DATA_IDENTITY_INVALID")
    this.name = "ProjectDataIdentityError"
  }
}

export type ProjectDataIdentityEnrollment = Readonly<{
  identity: ProjectDataIdentity
  disposition: "created" | "existing"
}>

/** Reads the portable data identity without creating project state. */
export async function readProjectDataIdentity(
  root: string,
): Promise<ProjectDataIdentity | undefined> {
  let text: string
  try {
    text = await readProjectFile(root, PROJECT_DATA_IDENTITY_PATH, {
      maxBytes: PROJECT_DATA_IDENTITY_MAX_BYTES,
    })
  } catch (cause) {
    if (isMissing(cause)) return undefined
    throw cause
  }
  try {
    return ProjectDataIdentitySchema.parse(JSON.parse(text))
  } catch (cause) {
    if (cause instanceof SyntaxError || cause instanceof z.ZodError) {
      throw new ProjectDataIdentityError()
    }
    throw cause
  }
}

/** Explicit data-only enrollment. It does not create or rotate execution authority. */
export async function enrollProjectDataIdentity(
  root: string,
): Promise<ProjectDataIdentityEnrollment> {
  const existing = await readProjectDataIdentity(root)
  if (existing !== undefined) return { identity: existing, disposition: "existing" }

  const candidate = sealProjectDataIdentity({
    schema: "goppi.project_data_identity.v1",
    data_id: randomUUID(),
  })
  const disposition = await ensurePrivateProjectJsonTemplate(
    root,
    PROJECT_DATA_IDENTITY_PATH,
    candidate,
  )
  const identity = await readProjectDataIdentity(root)
  if (identity === undefined) throw new ProjectDataIdentityError()
  return { identity, disposition }
}
