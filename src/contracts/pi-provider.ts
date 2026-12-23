import { z } from "zod"

/** Generic OpenAI-compatible provider identifier selected explicitly by the operator. */
export const OPENAI_COMPATIBLE_PROVIDER = "openai_compatible" as const

/**
 * Container-local Pi provider name used inside generated `models.json` when Pi talks to Goppi's
 * isolated attempt gateway over loopback/Unix socket. It identifies no external vendor.
 */
export const TASK_WORLD_PI_GATEWAY_PROVIDER_ID = "goppi_gateway" as const

/**
 * The context length that Goppi gives Pi for a model at an OpenAI-compatible endpoint. Pi lowers the
 * output limit of a request when its own estimate of the input comes near the context length. Goppi
 * does not know the real length, so this value is longer than any input: Pi then always sends the
 * output limit of the plan, and the provider decides whether the request fits.
 */
export const PI_UNKNOWN_CONTEXT_TOKENS = 1_000_000_000

const BLOCKED_CREDENTIAL_ENV_PREFIXES = [
  "DOCKER_",
  "NODE_",
  "NPM_",
  "YARN_",
  "PNPM_",
  "BUN_",
  "DENO_",
  "LD_",
  "DYLD_",
  "GOPPI_",
  "PI_",
  "LC_",
] as const

const BLOCKED_CREDENTIAL_ENV_NAMES = new Set([
  "HOME",
  "HOSTNAME",
  "PATH",
  "SHELL",
  "TMP",
  "TEMP",
  "TMPDIR",
  "USER",
  "LOGNAME",
  "PWD",
  "OLDPWD",
  "LANG",
  "TERM",
  "TZ",
  "CI",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
])

/** Bounded provider identifier selected explicitly by the user; no vendor is defaulted. */
export const PiProviderIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/u)

/** Bounded model identifier selected explicitly by the user; no model is defaulted. */
export const PiModelIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/u)

/** Operator-selected environment variable name that supplies a provider credential at runtime. */
export const ProviderCredentialEnvNameSchema = z
  .string()
  .min(2)
  .max(64)
  .regex(/^[A-Z][A-Z0-9_]{1,63}$/u)
  .refine(
    (name) =>
      !BLOCKED_CREDENTIAL_ENV_NAMES.has(name) &&
      !BLOCKED_CREDENTIAL_ENV_PREFIXES.some((prefix) => name.startsWith(prefix)),
    { message: "reserved environment variable name cannot hold a provider credential" },
  )

export type ParsedOpenAiCompatibleEndpoint = Readonly<{
  baseUrl: string
  host: string
  port: number
  authority: string
  chatCompletionsPath: string
}>

const DNS_HOST_PATTERN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u
const IPV4_LITERAL_PATTERN = /^(?:\d{1,3}\.){3}\d{1,3}$/u

/**
 * Validates and normalizes an operator-declared HTTPS OpenAI-compatible API base URL.
 * Refuses plain HTTP, credentials in URL, query/fragment, IP literals, loopback/local hosts,
 * trailing dots, and dot-segment traversal paths, and derives the exact egress `host:port`
 * authority and `/chat/completions` request path.
 */
export function parseOpenAiCompatibleEndpoint(rawUrl: string): ParsedOpenAiCompatibleEndpoint {
  if (rawUrl.length === 0 || rawUrl.length > 1_024 || rawUrl !== rawUrl.trim())
    throw new TypeError("PROVIDER_ENDPOINT_INVALID")
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new TypeError("PROVIDER_ENDPOINT_INVALID")
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  )
    throw new TypeError("PROVIDER_ENDPOINT_INVALID")
  const host = parsed.hostname.toLowerCase()
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.includes(":") ||
    IPV4_LITERAL_PATTERN.test(host) ||
    !DNS_HOST_PATTERN.test(host)
  )
    throw new TypeError("PROVIDER_ENDPOINT_INVALID")
  const port = parsed.port === "" ? 443 : Number(parsed.port)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535)
    throw new TypeError("PROVIDER_ENDPOINT_INVALID")
  // Reject non-canonical port formatting (e.g. leading zeros or explicit :443 mismatch in raw URL).
  if (parsed.port !== "" && String(port) !== parsed.port)
    throw new TypeError("PROVIDER_ENDPOINT_INVALID")
  const normalizedPath = parsed.pathname.replace(/\/+$/u, "")
  if (
    normalizedPath.includes("//") ||
    normalizedPath.split("/").some((segment) => segment === "." || segment === "..") ||
    /[\0\r\n\s]/u.test(normalizedPath)
  )
    throw new TypeError("PROVIDER_ENDPOINT_INVALID")
  const portSuffix = port === 443 ? "" : `:${port}`
  const baseUrl = `https://${host}${portSuffix}${normalizedPath}`
  // Reject unnormalized input spellings so sealed endpoint strings are always canonical.
  if (rawUrl.replace(/\/+$/u, "") !== baseUrl) throw new TypeError("PROVIDER_ENDPOINT_INVALID")
  const chatCompletionsPath = `${normalizedPath}/chat/completions`
  return Object.freeze({
    baseUrl,
    host,
    port,
    authority: `${host}:${port}`,
    chatCompletionsPath,
  })
}

export function isValidOpenAiCompatibleEndpoint(value: unknown): value is string {
  if (typeof value !== "string") return false
  try {
    return parseOpenAiCompatibleEndpoint(value).baseUrl === value
  } catch {
    return false
  }
}

/** Canonical HTTPS base URL for an OpenAI-compatible provider endpoint. */
export const OpenAiCompatibleEndpointSchema = z
  .string()
  .min(1)
  .max(1_024)
  .refine(isValidOpenAiCompatibleEndpoint, {
    message: "endpoint must be a canonical HTTPS base URL on a public DNS hostname",
  })

/** Strict `host:port` egress authority derived from an HTTPS OpenAI-compatible endpoint. */
export const ProviderEgressAuthoritySchema = z
  .string()
  .min(3)
  .max(260)
  .refine((value) => {
    const colon = value.lastIndexOf(":")
    if (colon <= 0) return false
    const host = value.slice(0, colon)
    const portText = value.slice(colon + 1)
    if (!/^[1-9][0-9]{0,4}$/u.test(portText)) return false
    const port = Number(portText)
    return (
      port >= 1 &&
      port <= 65_535 &&
      DNS_HOST_PATTERN.test(host) &&
      !IPV4_LITERAL_PATTERN.test(host) &&
      host !== "localhost" &&
      !host.endsWith(".localhost") &&
      !host.endsWith(".local") &&
      !host.endsWith(".internal")
    )
  })
