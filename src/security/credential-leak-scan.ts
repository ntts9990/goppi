import { createHmac } from "node:crypto"

import { z } from "zod"

import { DigestSchema } from "../contracts/common.js"

import { scanForCredentialLeak } from "./credential-leak-scan-core.js"

export {
  CREDENTIAL_LEAK_MINIMUM_LENGTH,
  type CredentialLeakScanResult,
  credentialLeakScannable,
  scanForCredentialLeak,
} from "./credential-leak-scan-core.js"
export {
  CREDENTIAL_LEAK_SCAN_EMBEDDED_FUNCTION,
  CREDENTIAL_LEAK_SCAN_EMBEDDED_SOURCE,
  CREDENTIAL_LEAK_SCAN_EMBEDDED_SOURCE_DIGEST,
} from "./credential-leak-scan-source.generated.js"

const CREDENTIAL_SET_DOMAIN = "goppi:producer-credential-set:v1\0"

export const ProducerCredentialScanAttestationSchema = z
  .object({
    policy: z.literal("goppi.credential_leak_scan.v1"),
    passed: z.literal(true),
    source: z.literal("producer_stdout_stderr"),
    producer_receipt_digest: DigestSchema,
    stdout_digest: DigestSchema,
    stderr_digest: DigestSchema,
    credential_count: z.number().int().nonnegative().max(256),
    credential_set_tag: DigestSchema,
  })
  .strict()
  .readonly()

export type ProducerCredentialScanAttestation = z.infer<
  typeof ProducerCredentialScanAttestationSchema
>

export type ProducerCredentialScanResult =
  | Readonly<{ status: "credential_detected"; hit: true }>
  | Readonly<{ status: "scan_failed" }>
  | Readonly<{
      status: "clean"
      hit: false
      attestation: ProducerCredentialScanAttestation
    }>

type DigestibleStream = Readonly<{
  bytes(): Uint8Array
  digest(stream: "stdout" | "stderr"): string
}>

type ProducerScanOutput = Readonly<{ stdout: DigestibleStream; stderr: DigestibleStream }>
type ProducerScanReceipt = Readonly<{
  content_digest: string
  stdout_digest: string | null
  stderr_digest: string | null
}>

/**
 * Scans the exact producer streams and, only on a pass, binds that judgment to the receipt and the
 * copied credential set. The values themselves and their unkeyed hashes never enter the record.
 */
export function scanAndAttestProducerCredentials(
  input: Readonly<{
    credentials: Readonly<Record<string, string>>
    output: ProducerScanOutput
    receipt: ProducerScanReceipt
    integrityKey: Uint8Array
  }>,
): ProducerCredentialScanResult {
  const credentials = Object.entries(input.credentials)
    .map(([name, value]) => [name, value] as const)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  const sources = [input.output.stdout.bytes(), input.output.stderr.bytes()]
  if (
    input.receipt.stdout_digest !== input.output.stdout.digest("stdout") ||
    input.receipt.stderr_digest !== input.output.stderr.digest("stderr")
  ) {
    return { status: "scan_failed" }
  }
  const scan = scanForCredentialLeak(
    credentials.map(([, value]) => value),
    sources,
  )
  if (scan.status !== "clean") return scan
  return {
    hit: false,
    status: "clean",
    attestation: ProducerCredentialScanAttestationSchema.parse({
      policy: "goppi.credential_leak_scan.v1",
      passed: true,
      source: "producer_stdout_stderr",
      producer_receipt_digest: input.receipt.content_digest,
      stdout_digest: input.receipt.stdout_digest,
      stderr_digest: input.receipt.stderr_digest,
      credential_count: credentials.length,
      credential_set_tag: credentialSetTag(credentials, input.integrityKey),
    }),
  }
}

/** The authenticated scan must name the receipt and both stream byte digests it judged. */
export function producerCredentialScanMatchesReceipt(
  attestationInput: unknown,
  receipt: ProducerScanReceipt,
): boolean {
  const parsed = ProducerCredentialScanAttestationSchema.safeParse(attestationInput)
  return (
    parsed.success &&
    parsed.data.producer_receipt_digest === receipt.content_digest &&
    parsed.data.stdout_digest === receipt.stdout_digest &&
    parsed.data.stderr_digest === receipt.stderr_digest
  )
}

function credentialSetTag(
  credentials: readonly (readonly [string, string])[],
  key: Uint8Array,
): string {
  const hmac = createHmac("sha256", key)
  updateLengthPrefixed(hmac, CREDENTIAL_SET_DOMAIN)
  for (const [name, value] of credentials) {
    updateLengthPrefixed(hmac, name)
    updateLengthPrefixed(hmac, value)
  }
  return `sha256:${hmac.digest("hex")}`
}

function updateLengthPrefixed(hmac: ReturnType<typeof createHmac>, value: string): void {
  const bytes = Buffer.from(value, "utf8")
  hmac.update(`${bytes.byteLength}:`, "ascii")
  hmac.update(bytes)
}
