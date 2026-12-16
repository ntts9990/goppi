import { ProviderCredentialEnvNameSchema } from "../../contracts/pi-provider.js"
import { credentialLeakScannable } from "../../security/credential-leak-scan.js"
import { ProtectedProjectEnvError, readProtectedProjectEnv } from "./private-env.js"

export class LocalCredentialError extends Error {
  constructor(
    readonly code:
      | "PROVIDER_CREDENTIAL_MISSING"
      | "PROVIDER_CREDENTIAL_TOO_SHORT"
      | "PROVIDER_ENV_INVALID",
  ) {
    super(code)
    this.name = "LocalCredentialError"
  }
}

/**
 * Validates one credential under the exact environment variable name a sealed plan declares.
 * Nothing is defaulted or guessed: the name comes from the plan, and the entry must be the only
 * one supplied. Called only at explicit model-backed execution, never during authoring or views.
 */
export function normalizeLocalProviderCredential(
  input: Readonly<Record<string, string>>,
  credentialEnvName: string,
): Readonly<Record<string, string>> {
  if (!ProviderCredentialEnvNameSchema.safeParse(credentialEnvName).success) {
    throw new LocalCredentialError("PROVIDER_ENV_INVALID")
  }
  const keys = Object.keys(input)
  const key = input[credentialEnvName]
  if (key === undefined || key.trim().length === 0 || key.trim() === "configured") {
    throw new LocalCredentialError("PROVIDER_CREDENTIAL_MISSING")
  }
  if (
    keys.length !== 1 ||
    keys[0] !== credentialEnvName ||
    key !== key.trim() ||
    key.length > 8_192 ||
    /[\r\n\0]/u.test(key)
  ) {
    throw new LocalCredentialError("PROVIDER_ENV_INVALID")
  }
  // A run whose output holds the key stops, which only works for a key the leak scan can find.
  if (!credentialLeakScannable(key)) throw new LocalCredentialError("PROVIDER_CREDENTIAL_TOO_SHORT")
  return Object.freeze({ [credentialEnvName]: key })
}

export type LocalProviderCredentialRequest = Readonly<{
  readonly projectRoot: string
  /** The exact environment variable name the sealed plan declares for this runner. */
  readonly credentialEnvName: string
}>

/**
 * Resolves the credential under the exact variable a sealed plan declares, from the process
 * environment first and otherwise from the project's protected mode-0600 `.env`. The provider
 * endpoint is the one sealed in the plan; no environment variable can redirect it, so no endpoint
 * conflict can arise here. Never guesses a provider or falls back to an undeclared name.
 */
export async function resolveLocalProviderCredential(input: {
  readonly projectRoot: string
  readonly environment: Readonly<Record<string, string | undefined>>
  readonly credentialEnvName: string
}): Promise<Readonly<Record<string, string>>> {
  const { credentialEnvName } = input
  if (!ProviderCredentialEnvNameSchema.safeParse(credentialEnvName).success) {
    throw new LocalCredentialError("PROVIDER_ENV_INVALID")
  }
  const configuredKey = input.environment[credentialEnvName]
  let file: Readonly<Record<string, string | undefined>> = {}
  if (configuredKey === undefined) {
    try {
      file = await readProtectedProjectEnv(input.projectRoot)
    } catch (cause) {
      if (cause instanceof ProtectedProjectEnvError)
        throw new LocalCredentialError("PROVIDER_ENV_INVALID")
      throw cause
    }
  }
  const key = configuredKey ?? file[credentialEnvName]
  return normalizeLocalProviderCredential(
    key === undefined ? {} : { [credentialEnvName]: key },
    credentialEnvName,
  )
}
