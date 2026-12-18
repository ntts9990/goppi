import { createHash } from "node:crypto"
import { isAbsolute } from "node:path"
import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { PiModelIdSchema } from "../../contracts/pi-provider.js"
import {
  CLAUDE_CODE_ADAPTER_SUPPORT,
  CLAUDE_CODE_ADAPTER_VERSION,
  CLAUDE_CODE_OUTPUT_SCHEMA_DIGEST,
} from "../../runner/claude-agent-runner.js"
import {
  calculateAnyNativeRequestDigest,
  NativeProcessReceiptSchema,
  NativeProcessRequestV2Schema,
} from "../../runtime/native-contracts.js"
import { credentialLeakScannable } from "../../security/credential-leak-scan.js"
import type { GeneratedHarnessControl, HarnessInventory } from "./harness-snapshot.js"
import { calculateNativeSnapshotFileDigest } from "./native-snapshot-publication.js"
import { ProtectedProjectEnvError, readProtectedProjectEnv } from "./private-env.js"

export const CLAUDE_PREVIEW_RUNNER_PROFILE = "claude_code_2_1_283_preview" as const
export const CLAUDE_PREVIEW_CREDENTIAL_RESOLVER = "project_private_env_v1" as const
const PROVIDER_POLICY_DOMAIN = "goppi:claude-preview-provider-policy:v1"
const RUNNER_IDENTITY_DOMAIN = "goppi:claude-preview-runner:v1"
const LAUNCH_IDENTITY_DOMAIN = "goppi:claude-preview-launch-profile:v1"
const SYSTEM_PROMPT_DOMAIN = "goppi:claude-preview-system-prompt:v1"
export const CLAUDE_CODE_EXPECTED_VERSION_OUTPUT = "2.1.283 (Claude Code)\n" as const

const executableSchema = z
  .object({ path: z.string().min(1).refine(isAbsolute), content_digest: DigestSchema })
  .strict()
  .readonly()

const providerPolicyPayloadSchema = z
  .object({
    selected_base_url: z.string().url(),
    allowed_base_urls: z.array(z.string().url()).min(1).max(32).readonly(),
    endpoint_class: z.enum(["provider_https", "loopback_conformance"]),
  })
  .strict()
  .readonly()

export const ClaudePreviewProviderPolicySchema = providerPolicyPayloadSchema
  .unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const { content_digest: _digest, ...payload } = value
    if (value.content_digest !== providerPolicyDigest(payload))
      context.addIssue({ code: "custom", path: ["content_digest"], message: "digest mismatch" })
    if (
      new Set(value.allowed_base_urls).size !== value.allowed_base_urls.length ||
      [...value.allowed_base_urls]
        .sort()
        .some((entry, index) => entry !== value.allowed_base_urls[index]) ||
      !value.allowed_base_urls.includes(value.selected_base_url)
    )
      context.addIssue({
        code: "custom",
        path: ["allowed_base_urls"],
        message: "allowlist mismatch",
      })
    for (const endpoint of value.allowed_base_urls) {
      const url = new URL(endpoint)
      if (url.username || url.password || url.search || url.hash)
        context.addIssue({
          code: "custom",
          path: ["allowed_base_urls"],
          message: "unsafe endpoint",
        })
      const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost"
      if (
        (value.endpoint_class === "provider_https" && (url.protocol !== "https:" || loopback)) ||
        (value.endpoint_class === "loopback_conformance" && (url.protocol !== "http:" || !loopback))
      )
        context.addIssue({ code: "custom", path: ["endpoint_class"], message: "endpoint mismatch" })
    }
  })

export type ClaudePreviewProviderPolicy = z.infer<typeof ClaudePreviewProviderPolicySchema>

const runnerPayloadObject = z
  .object({
    profile: z.literal(CLAUDE_PREVIEW_RUNNER_PROFILE),
    support_scope: z.literal(CLAUDE_CODE_ADAPTER_SUPPORT),
    executable: executableSchema,
    profile_identity_digest: DigestSchema,
    cli_version: z.literal(CLAUDE_CODE_ADAPTER_VERSION),
    model: PiModelIdSchema,
    formatter_schema_digest: z.literal(CLAUDE_CODE_OUTPUT_SCHEMA_DIGEST),
    provider_policy: ClaudePreviewProviderPolicySchema,
    credential_binding: z
      .object({ resolver_id: z.literal(CLAUDE_PREVIEW_CREDENTIAL_RESOLVER) })
      .strict()
      .readonly(),
    retries: z
      .object({ api: z.literal(0), structured_output: z.literal(0) })
      .strict()
      .readonly(),
    environment_tools: z.tuple([]).readonly(),
  })
  .strict()
const runnerPayloadSchema = runnerPayloadObject.readonly()

export const ClaudePreviewRunnerSchema = runnerPayloadSchema.superRefine((value, context) => {
  const { profile_identity_digest: _digest, ...payload } = value
  if (value.profile_identity_digest !== runnerIdentityDigest(payload))
    context.addIssue({
      code: "custom",
      path: ["profile_identity_digest"],
      message: "digest mismatch",
    })
})

export type ClaudePreviewRunner = z.infer<typeof ClaudePreviewRunnerSchema>

export const ClaudePreviewProfileMaterialSchema = z
  .object({
    schema: z.literal("goppi.native_claude_preview_profile.v1"),
    runner_profile_identity_digest: DigestSchema,
    executable: executableSchema,
    cli_version: z.literal(CLAUDE_CODE_ADAPTER_VERSION),
    model: PiModelIdSchema,
    formatter_schema_digest: z.literal(CLAUDE_CODE_OUTPUT_SCHEMA_DIGEST),
    provider_policy_digest: DigestSchema,
    credential_resolver_id: z.literal(CLAUDE_PREVIEW_CREDENTIAL_RESOLVER),
    support_scope: z.literal(CLAUDE_CODE_ADAPTER_SUPPORT),
    system_prompt_control: z
      .object({
        path: z.string().regex(/^\.goppi-runtime\/[a-f0-9]{64}\/system-prompt\.md$/),
        digest: DigestSchema,
        bytes: z.number().int().positive(),
      })
      .strict()
      .readonly(),
    version_preflight: z
      .object({
        schema: z.literal("goppi.native_claude_preview_version_preflight.v1"),
        expected_output: z.literal(CLAUDE_CODE_EXPECTED_VERSION_OUTPUT),
        request: NativeProcessRequestV2Schema,
        receipt: NativeProcessReceiptSchema,
        credential_loaded: z.literal(false),
        model_contacted: z.literal(false),
      })
      .strict()
      .readonly()
      .superRefine((value, context) => {
        const expectedDigest = rawDigest(CLAUDE_CODE_EXPECTED_VERSION_OUTPUT)
        if (
          value.request.operation !== "conformance" ||
          canonicalJson(value.request.argv) !== canonicalJson(["--bare", "--version"]) ||
          value.request.stdin.content !== "" ||
          canonicalJson(value.request.environment) !==
            canonicalJson(claudePreviewPreflightEnvironment()) ||
          value.request.private_environment_names.length !== 0 ||
          value.receipt.request_digest !== calculateAnyNativeRequestDigest(value.request) ||
          value.receipt.attempt_id !== value.request.attempt_id ||
          value.receipt.executable_digest !== value.request.executable.content_digest ||
          value.receipt.profile_identity_digest !== value.request.profile_identity_digest ||
          value.receipt.snapshot_digest !== value.request.harness_snapshot.source_digest ||
          value.receipt.termination_reason !== "completed" ||
          value.receipt.exit_code !== 0 ||
          value.receipt.exit_signal !== null ||
          !value.receipt.output_available ||
          value.receipt.stdout.truncated ||
          value.receipt.stdout.bytes !== Buffer.byteLength(CLAUDE_CODE_EXPECTED_VERSION_OUTPUT) ||
          value.receipt.stdout.digest !== expectedDigest ||
          value.receipt.stderr.truncated ||
          value.receipt.stderr.bytes !== 0
        )
          context.addIssue({ code: "custom", message: "version preflight mismatch" })
      }),
    launch_profile_identity_digest: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const { launch_profile_identity_digest: _digest, ...payload } = value
    if (value.launch_profile_identity_digest !== launchIdentityDigest(payload))
      context.addIssue({
        code: "custom",
        path: ["launch_profile_identity_digest"],
        message: "digest mismatch",
      })
    if (
      canonicalJson(value.version_preflight.request.executable) !==
        canonicalJson(value.executable) ||
      value.version_preflight.request.profile_identity_digest !==
        value.runner_profile_identity_digest
    )
      context.addIssue({ code: "custom", message: "preflight runner mismatch" })
  })

export type ClaudePreviewProfileMaterial = z.infer<typeof ClaudePreviewProfileMaterialSchema>
export type ClaudePreviewSystemPromptControl = Readonly<{
  control: GeneratedHarnessControl
  descriptor: Readonly<{ path: string; digest: string; bytes: number }>
}>

export class ClaudePreviewCredentialError extends Error {
  readonly name = "ClaudePreviewCredentialError"
  constructor(
    readonly code:
      | "CLAUDE_CREDENTIAL_MISSING"
      | "CLAUDE_CREDENTIAL_TOO_SHORT"
      | "CLAUDE_ENV_INVALID"
      | "CLAUDE_ENDPOINT_CONFLICT"
      | "CLAUDE_PROVIDER_CONFLICT",
  ) {
    super(code)
  }
}

export function createClaudePreviewProviderPolicy(input: {
  selectedBaseUrl: string
  allowedBaseUrls: readonly string[]
  endpointClass: "provider_https" | "loopback_conformance"
}): ClaudePreviewProviderPolicy {
  const payload = providerPolicyPayloadSchema.parse({
    selected_base_url: normalizeBaseUrl(input.selectedBaseUrl),
    allowed_base_urls: [...input.allowedBaseUrls].map(normalizeBaseUrl).sort(),
    endpoint_class: input.endpointClass,
  })
  return ClaudePreviewProviderPolicySchema.parse({
    ...payload,
    content_digest: providerPolicyDigest(payload),
  })
}

export function createClaudePreviewRunner(input: {
  executable: Readonly<{ path: string; content_digest: string }>
  providerPolicy: ClaudePreviewProviderPolicy
  model: string
}): ClaudePreviewRunner {
  const payload = runnerPayloadObject.omit({ profile_identity_digest: true }).parse({
    profile: CLAUDE_PREVIEW_RUNNER_PROFILE,
    support_scope: CLAUDE_CODE_ADAPTER_SUPPORT,
    executable: input.executable,
    cli_version: CLAUDE_CODE_ADAPTER_VERSION,
    model: input.model,
    formatter_schema_digest: CLAUDE_CODE_OUTPUT_SCHEMA_DIGEST,
    provider_policy: input.providerPolicy,
    credential_binding: { resolver_id: CLAUDE_PREVIEW_CREDENTIAL_RESOLVER },
    retries: { api: 0, structured_output: 0 },
    environment_tools: [],
  })
  return ClaudePreviewRunnerSchema.parse({
    ...payload,
    profile_identity_digest: runnerIdentityDigest(payload),
  })
}

export function claudePreviewProfileMaterial(input: {
  runner: ClaudePreviewRunner
  systemPromptControl: ClaudePreviewSystemPromptControl["descriptor"]
  versionPreflight: Readonly<{
    schema: "goppi.native_claude_preview_version_preflight.v1"
    expected_output: typeof CLAUDE_CODE_EXPECTED_VERSION_OUTPUT
    request: z.infer<typeof NativeProcessRequestV2Schema>
    receipt: z.infer<typeof NativeProcessReceiptSchema>
    credential_loaded: false
    model_contacted: false
  }>
}): ClaudePreviewProfileMaterial {
  const parsed = ClaudePreviewRunnerSchema.parse(input.runner)
  const payload = {
    schema: "goppi.native_claude_preview_profile.v1",
    runner_profile_identity_digest: parsed.profile_identity_digest,
    executable: parsed.executable,
    cli_version: parsed.cli_version,
    model: parsed.model,
    formatter_schema_digest: parsed.formatter_schema_digest,
    provider_policy_digest: parsed.provider_policy.content_digest,
    credential_resolver_id: parsed.credential_binding.resolver_id,
    support_scope: parsed.support_scope,
    system_prompt_control: input.systemPromptControl,
    version_preflight: input.versionPreflight,
  }
  return ClaudePreviewProfileMaterialSchema.parse({
    ...payload,
    launch_profile_identity_digest: launchIdentityDigest(payload),
  })
}

export function createClaudePreviewSystemPromptControl(
  inventory: Readonly<{
    files: readonly Readonly<
      Pick<HarnessInventory["files"][number], "path" | "component" | "content" | "digest">
    >[]
  }>,
): ClaudePreviewSystemPromptControl {
  const supported = inventory.files.filter(
    (file) => file.component === "system_prompt" || file.component === "memory",
  )
  if (
    !supported.some((file) => file.component === "system_prompt") ||
    supported.length !== inventory.files.length
  )
    throw new TypeError("CLAUDE_HARNESS_COMPONENT_UNSUPPORTED")
  const content = `${canonicalJson({
    schema: "goppi.claude_harness_system_prompt.v1",
    resources: supported.map((file) => ({
      path: file.path,
      component: file.component,
      content: file.content,
      content_digest: file.digest,
    })),
  })}\n`
  const id = calculateLengthPrefixedSha256([SYSTEM_PROMPT_DOMAIN, content]).slice(7)
  const path = `.goppi-runtime/${id}/system-prompt.md`
  return Object.freeze({
    control: Object.freeze({ path, content }),
    descriptor: Object.freeze({
      path,
      digest: calculateNativeSnapshotFileDigest(content),
      bytes: Buffer.byteLength(content, "utf8"),
    }),
  })
}

export async function resolveProjectClaudeCredential(input: {
  projectRoot: string
  runner: ClaudePreviewRunner
}): Promise<Readonly<{ ANTHROPIC_API_KEY: string }>> {
  const runner = ClaudePreviewRunnerSchema.parse(input.runner)
  let file: Readonly<Record<string, string | undefined>>
  try {
    file = await readProtectedProjectEnv(input.projectRoot)
  } catch (cause) {
    if (cause instanceof ProtectedProjectEnvError)
      throw new ClaudePreviewCredentialError("CLAUDE_ENV_INVALID")
    throw cause
  }
  const conflicts = [
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "ANTHROPIC_BEDROCK_BASE_URL",
    "ANTHROPIC_VERTEX_BASE_URL",
    "ANTHROPIC_FOUNDRY_BASE_URL",
  ]
  if (conflicts.some((name) => file[name] !== undefined))
    throw new ClaudePreviewCredentialError("CLAUDE_PROVIDER_CONFLICT")
  const { ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_MODEL: model } = file
  if (
    baseUrl !== undefined &&
    normalizeBaseUrl(baseUrl) !== runner.provider_policy.selected_base_url
  )
    throw new ClaudePreviewCredentialError("CLAUDE_ENDPOINT_CONFLICT")
  if (model !== undefined && model !== runner.model)
    throw new ClaudePreviewCredentialError("CLAUDE_PROVIDER_CONFLICT")
  if (key === undefined || key.trim().length === 0 || key.trim() === "configured")
    throw new ClaudePreviewCredentialError("CLAUDE_CREDENTIAL_MISSING")
  if (key !== key.trim() || key.length > 8_192 || /[\r\n\0]/u.test(key))
    throw new ClaudePreviewCredentialError("CLAUDE_ENV_INVALID")
  // A run whose output holds the key stops, which only works for a key the leak scan can find.
  if (!credentialLeakScannable(key))
    throw new ClaudePreviewCredentialError("CLAUDE_CREDENTIAL_TOO_SHORT")
  return Object.freeze({ ANTHROPIC_API_KEY: key })
}

export function claudePreviewPublicEnvironment(runner: ClaudePreviewRunner) {
  const value = ClaudePreviewRunnerSchema.parse(runner)
  return Object.freeze({
    ANTHROPIC_BASE_URL: value.provider_policy.selected_base_url,
    CLAUDE_CODE_MAX_RETRIES: "0",
    MAX_STRUCTURED_OUTPUT_RETRIES: "0",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_GROWTHBOOK: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_UPDATES: "1",
    ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false",
    CI: "1",
  })
}

export function claudePreviewPreflightEnvironment() {
  return Object.freeze({
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_GROWTHBOOK: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_UPDATES: "1",
    CI: "1",
  })
}

function normalizeBaseUrl(value: string) {
  const url = new URL(value)
  if (url.pathname === "/") url.pathname = ""
  return url.toString().replace(/\/$/u, "")
}

function providerPolicyDigest(value: unknown) {
  return calculateLengthPrefixedSha256([PROVIDER_POLICY_DOMAIN, canonicalJson(value)])
}

function runnerIdentityDigest(value: unknown) {
  return calculateLengthPrefixedSha256([RUNNER_IDENTITY_DOMAIN, canonicalJson(value)])
}

function launchIdentityDigest(value: unknown) {
  const input = value as {
    runner_profile_identity_digest: string
    system_prompt_control: unknown
    version_preflight: {
      expected_output: string
      request: {
        harness_snapshot: { source_digest: string }
        executable: { content_digest: string }
      }
      receipt: { stdout: { digest: string | null } }
    }
  }
  return calculateLengthPrefixedSha256([
    LAUNCH_IDENTITY_DOMAIN,
    input.runner_profile_identity_digest,
    canonicalJson(input.system_prompt_control),
    input.version_preflight.request.harness_snapshot.source_digest,
    input.version_preflight.request.executable.content_digest,
    input.version_preflight.expected_output,
    input.version_preflight.receipt.stdout.digest ?? "",
  ])
}

function rawDigest(value: string) {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`
}
