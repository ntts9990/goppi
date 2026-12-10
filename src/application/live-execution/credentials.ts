import { GLM_CODING_PLAN_URL } from "../../contracts/pi-provider.js"
import { credentialLeakScannable } from "../../security/credential-leak-scan.js"
import { ProtectedProjectEnvError, readProtectedProjectEnv } from "./private-env.js"

export class LocalCredentialError extends Error {
  constructor(
    readonly code:
      | "GLM_CREDENTIAL_MISSING"
      | "GLM_CREDENTIAL_TOO_SHORT"
      | "GLM_ENV_INVALID"
      | "GLM_ENDPOINT_CONFLICT",
  ) {
    super(code)
    this.name = "LocalCredentialError"
  }
}

export function normalizeLocalGlmCredential(
  input: Readonly<Record<string, string>>,
): Readonly<{ ZAI_API_KEY: string }> {
  const keys = Object.keys(input)
  const { ZAI_API_KEY: key } = input
  if (key === undefined || key.trim().length === 0 || key.trim() === "configured") {
    throw new LocalCredentialError("GLM_CREDENTIAL_MISSING")
  }
  if (
    keys.length !== 1 ||
    keys[0] !== "ZAI_API_KEY" ||
    key !== key.trim() ||
    key.length > 8_192 ||
    /[\r\n\0]/u.test(key)
  ) {
    throw new LocalCredentialError("GLM_ENV_INVALID")
  }
  // A run whose output holds the key stops, which only works for a key the leak scan can find.
  if (!credentialLeakScannable(key)) throw new LocalCredentialError("GLM_CREDENTIAL_TOO_SHORT")
  return Object.freeze({ ZAI_API_KEY: key })
}

/** Called only at explicit Pi execution, never during authoring or stored-result views. */
export async function resolveLocalGlmCredential(input: {
  readonly projectRoot: string
  readonly environment: Readonly<Record<string, string | undefined>>
}): Promise<Readonly<{ ZAI_API_KEY: string }>> {
  const { GLM_API_KEY: configuredKey, GOPPI_GLM_BASE_URL: configuredEndpoint } = input.environment
  let file: Readonly<Record<string, string | undefined>> = {}
  try {
    file = configuredKey === undefined ? await readProtectedProjectEnv(input.projectRoot) : {}
  } catch (cause) {
    if (cause instanceof ProtectedProjectEnvError) throw new LocalCredentialError("GLM_ENV_INVALID")
    throw cause
  }
  const { GLM_API_KEY: fileKey, GOPPI_GLM_BASE_URL: fileEndpoint } = file
  const endpoint = configuredEndpoint ?? fileEndpoint
  if (endpoint !== undefined && endpoint !== GLM_CODING_PLAN_URL) {
    throw new LocalCredentialError("GLM_ENDPOINT_CONFLICT")
  }
  const key = configuredKey ?? fileKey
  return normalizeLocalGlmCredential(key === undefined ? {} : { ZAI_API_KEY: key })
}
