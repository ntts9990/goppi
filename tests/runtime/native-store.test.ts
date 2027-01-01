import { createHash, createHmac } from "node:crypto"
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import {
  sealNativeProcessReceipt,
  verifyNativeProcessReceipt,
} from "../../src/runtime/native-contracts.js"
import { unknownReceipt } from "../../src/runtime/native-receipt.js"
import {
  createNativeAttemptStore,
  hasNativeAttemptState,
  NATIVE_AUTHENTICATED_STATE_MAX_BYTES,
  openNativeAttemptReader,
} from "../../src/runtime/native-store.js"

const digest = `sha256:${"a".repeat(64)}`
const metadata = {
  attempt_id: "test",
  request_digest: digest,
  executable_digest: digest,
  executable_source: "private_content_snapshot" as const,
  profile_identity_digest: digest,
  snapshot_digest: digest,
}
describe("authenticated native attempt store", () => {
  it("reads and verifies a library-bound receipt beside historical v1 records", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-native-closure-record-"))
    try {
      const store = await createNativeAttemptStore(root)
      const historicalMetadata = { ...metadata, attempt_id: "historical" }
      await store.reserve(historicalMetadata)
      const historicalSnapshot = await store.inspect("historical")
      if (historicalSnapshot === null) throw new Error("historical reservation missing")
      const historicalReceipt = unknownReceipt(historicalSnapshot)
      expect(historicalReceipt.schema).toBe("goppi.native_process_receipt.v1")
      await store.persistReceipt("historical", historicalReceipt)
      const newMetadata = { ...metadata, attempt_id: "library", library_closure_digest: digest }
      await store.reserve(newMetadata)
      const snapshot = await store.inspect("library")
      if (snapshot === null) throw new Error("reservation missing")
      const receipt = unknownReceipt(snapshot)
      expect(receipt.schema).toBe("goppi.native_process_receipt.v2")
      expect(() =>
        verifyNativeProcessReceipt({
          ...receipt,
          library_closure_digest: `sha256:${"b".repeat(64)}`,
        }),
      ).toThrow()
      // A project of an earlier version has no ignore file, and this write makes no directory.
      await rm(join(root, ".goppi/.gitignore"))
      await store.persistReceipt("library", receipt)
      expect(await readFile(join(root, ".goppi/.gitignore"), "utf8")).toBe("*\n")
      const reader = await openNativeAttemptReader(root)
      expect((await reader.inspect("historical"))?.receipt).toEqual(historicalReceipt)
      expect(() => verifyNativeProcessReceipt(historicalReceipt)).not.toThrow()
      expect((await reader.inspect("library"))?.receipt).toEqual(receipt)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("detects retained attempt entries without creating absent or empty state", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-native-retained-state-"))
    try {
      expect(await hasNativeAttemptState(root, "absent")).toBe(false)
      expect(await readdir(root)).toEqual([])

      const store = await createNativeAttemptStore(root)
      const empty = join(root, ".goppi/native-attempts/empty")
      await mkdir(empty, { mode: 0o700 })
      expect(await hasNativeAttemptState(root, "empty")).toBe(false)

      await store.reserve(metadata)
      expect(await hasNativeAttemptState(root, "test")).toBe(true)

      const temporary = join(root, ".goppi/native-attempts/temporary")
      await mkdir(temporary, { mode: 0o700 })
      await writeFile(join(temporary, ".reservation.json.interrupted.tmp"), "partial", {
        mode: 0o600,
      })
      expect(await hasNativeAttemptState(root, "temporary")).toBe(true)
      await expect(hasNativeAttemptState(root, "../unsafe")).rejects.toBeDefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("rejects a symlinked retained-attempt directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-native-retained-link-"))
    const outside = await mkdtemp(join(tmpdir(), "goppi-native-retained-outside-"))
    try {
      await createNativeAttemptStore(root)
      await writeFile(join(outside, "receipt.json"), "retained")
      await symlink(outside, join(root, ".goppi/native-attempts/linked"))
      await expect(hasNativeAttemptState(root, "linked")).rejects.toMatchObject({
        code: "PATH_SYMLINK_REJECTED",
      })
    } finally {
      await Promise.all([
        rm(root, { recursive: true, force: true }),
        rm(outside, { recursive: true, force: true }),
      ])
    }
  })

  it("does not initialize an empty project when opened for inspection", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-native-reader-empty-"))
    try {
      await expect(openNativeAttemptReader(root)).rejects.toMatchObject({
        code: "AUTHENTICATION_KEY_MISSING",
      })
      expect(await readdir(root)).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("authenticates existing evidence without exposing write operations or creating absent attempts", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-native-reader-"))
    try {
      const store = await createNativeAttemptStore(root)
      await store.reserve(metadata)
      const path = join(root, ".goppi/native-attempts/test/reservation.json")
      const before = await readFile(path)
      const key = await readFile(join(root, ".goppi/native-authentication-key.json"))
      const reader = await openNativeAttemptReader(root)
      expect(Object.keys(reader).sort()).toEqual(["inspect", "root"])
      expect(await reader.inspect("test")).toEqual(await store.inspect("test"))
      expect(await reader.inspect("missing")).toBeNull()
      expect(await readdir(join(root, ".goppi/native-attempts"))).toEqual(["test"])
      expect(await readFile(path)).toEqual(before)
      expect(await readFile(join(root, ".goppi/native-authentication-key.json"))).toEqual(key)
      await writeFile(
        path,
        before.toString().replace('"attempt_id":"test"', '"attempt_id":"fake"'),
        { mode: 0o600 },
      )
      await expect(reader.inspect("test")).rejects.toMatchObject({ code: "AUTHENTICATION_INVALID" })
      await unlink(join(root, ".goppi/native-authentication-key.json"))
      await expect(openNativeAttemptReader(root)).rejects.toMatchObject({
        code: "AUTHENTICATION_KEY_MISSING",
      })
      expect((await readdir(join(root, ".goppi"))).sort()).toEqual([
        ".gitignore",
        "native-attempts",
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("charges read-only key and attempt artifacts to one caller budget", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-native-reader-budget-"))
    try {
      const store = await createNativeAttemptStore(root)
      await store.reserve(metadata)
      await expect(
        openNativeAttemptReader(root, { budget: { remainingBytes: 1 } }),
      ).rejects.toBeDefined()
      const budget = { remainingBytes: 1024 * 1024 }
      const reader = await openNativeAttemptReader(root, { budget })
      await reader.inspect("test")
      expect(budget.remainingBytes).toBeLessThan(1024 * 1024)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("reserves one durable attempt and rejects modified authentic metadata", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-native-store-"))
    try {
      const store = await createNativeAttemptStore(root)
      await store.reserve(metadata)
      const path = join(root, ".goppi/native-attempts/test/reservation.json")
      const text = await readFile(path, "utf8")
      await writeFile(path, text.replace('"attempt_id":"test"', '"attempt_id":"fake"'), {
        mode: 0o600,
      })
      // When / Then
      await expect(store.inspect("test")).rejects.toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("fails closed after authentication key loss with existing attempts", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-native-key-"))
    try {
      const store = await createNativeAttemptStore(root)
      await store.reserve(metadata)
      await unlink(join(root, ".goppi/native-authentication-key.json"))
      // When / Then
      await expect(createNativeAttemptStore(root)).rejects.toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("reads a pre-limit v1 canonical HMAC fixture without changing its bytes", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-native-legacy-envelope-"))
    try {
      const attemptRoot = join(root, ".goppi/native-attempts/legacy")
      await mkdir(attemptRoot, { recursive: true, mode: 0o700 })
      for (const path of [join(root, ".goppi"), join(root, ".goppi/native-attempts"), attemptRoot])
        await chmod(path, 0o700)
      const canonicalRoot = await realpath(root)
      const key = Buffer.from("11".repeat(32), "hex")
      const keyFixture = {
        schema: "goppi.native_authentication_key.v1",
        key: key.toString("hex"),
      }
      await writeFile(
        join(root, ".goppi/native-authentication-key.json"),
        `${canonicalJson(keyFixture)}\n`,
        { mode: 0o600 },
      )
      const artifact = ".goppi/native-attempts/legacy/reservation.json"
      const payload = {
        schema: "goppi.native_reservation.v1",
        metadata: { ...metadata, attempt_id: "legacy" },
        owner_instance_id: "11111111-1111-4111-8111-111111111111",
        owner_pid: 42,
        owner_hostname: "fixture-host",
        project_root_digest: `sha256:${createHmac("sha256", key).update(canonicalRoot).digest("hex")}`,
      }
      const authentication = createHmac("sha256", key)
        .update(canonicalJson({ root: canonicalRoot, artifact, payload }))
        .digest("hex")
      const fixture = `${canonicalJson({
        schema: "goppi.native_authenticated_state.v1",
        payload,
        authentication,
      })}\n`
      const reservationPath = join(root, artifact)
      await writeFile(reservationPath, fixture, { mode: 0o600 })

      const reader = await openNativeAttemptReader(root)
      await expect(reader.inspect("legacy")).resolves.toMatchObject({ reservation: payload })
      expect(await readFile(reservationPath, "utf8")).toBe(fixture)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("pins the pre-limit v1 canonical envelope and HMAC domain", () => {
    // This is a protocol string, not a path resolved on the current host, so the vector is
    // identical on POSIX and Windows runners.
    const root = "/fixture/project"
    const artifact = ".goppi/native-attempts/legacy/reservation.json"
    const key = Buffer.from("11".repeat(32), "hex")
    const payload = {
      schema: "goppi.native_reservation.v1",
      metadata: { ...metadata, attempt_id: "legacy" },
      owner_instance_id: "11111111-1111-4111-8111-111111111111",
      owner_pid: 42,
      owner_hostname: "fixture-host",
      project_root_digest: `sha256:${createHmac("sha256", key).update(root).digest("hex")}`,
    }
    expect(payload.project_root_digest).toBe(
      "sha256:3a8f5230aa6a261f669dbfb3b3cae0e43f8d8d648bd995ec7e09af3ce367fe21",
    )
    const authentication = createHmac("sha256", key)
      .update(canonicalJson({ root, artifact, payload }))
      .digest("hex")
    expect(authentication).toBe("8e1ef01f4a0a0b66a586b8689077c68c3f1d6b1d33022197d567f0ddc2021180")
    const fixture = `${canonicalJson({
      schema: "goppi.native_authenticated_state.v1",
      payload,
      authentication,
    })}\n`
    expect(createHash("sha256").update(fixture).digest("hex")).toBe(
      "7493962f41673a03b384293bc51fdbee0d3490765141a727bdab1922475ad0bb",
    )
  })
  it("publishes an exact-limit UTF-8 receipt and refuses one byte more before publication", async () => {
    const roots = await Promise.all([
      mkdtemp(join(tmpdir(), "goppi-native-receipt-exact-")),
      mkdtemp(join(tmpdir(), "goppi-native-receipt-over-")),
    ])
    try {
      const base = receipt("")
      const baseBytes = authenticatedBytes(base)
      const available = NATIVE_AUTHENTICATED_STATE_MAX_BYTES - baseBytes
      const token = `${"한".repeat(Math.floor(available / 3))}${"x".repeat(available % 3)}`
      const exact = receipt(token)
      expect(authenticatedBytes(exact)).toBe(NATIVE_AUTHENTICATED_STATE_MAX_BYTES)

      const exactStore = await createNativeAttemptStore(roots[0] ?? "")
      await exactStore.reserve(metadata)
      await expect(exactStore.persistReceipt("test", exact)).resolves.toEqual(exact)
      const exactPath = join(roots[0] ?? "", ".goppi/native-attempts/test/receipt.json")
      expect((await stat(exactPath)).size).toBe(NATIVE_AUTHENTICATED_STATE_MAX_BYTES)
      await expect(exactStore.inspect("test")).resolves.toMatchObject({ receipt: exact })

      const overStore = await createNativeAttemptStore(roots[1] ?? "")
      await overStore.reserve(metadata)
      await expect(overStore.persistReceipt("test", receipt(`${token}x`))).rejects.toMatchObject({
        code: "STATE_TOO_LARGE",
      })
      const overPath = join(roots[1] ?? "", ".goppi/native-attempts/test/receipt.json")
      await expect(access(overPath)).rejects.toMatchObject({ code: "ENOENT" })
      await expect(overStore.inspect("test")).resolves.toMatchObject({ receipt: null })
    } finally {
      await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
    }
  })
})

function receipt(observedStartToken: string) {
  return sealNativeProcessReceipt({
    schema: "goppi.native_process_receipt.v1",
    backend: "native",
    evidence_class: "trusted_local_operator_observation",
    attempt_id: "test",
    request_digest: digest,
    executable_digest: digest,
    executable_source: "private_content_snapshot",
    profile_identity_digest: digest,
    snapshot_digest: digest,
    platform: process.platform === "darwin" ? "darwin" : "linux",
    architecture: process.arch,
    process_instance_id: null,
    observed_pid: null,
    observed_pgid: null,
    observed_start_token: observedStartToken,
    termination_reason: "outcome_unknown_after_start",
    exit_code: null,
    exit_signal: null,
    output_available: false,
    stdout: { bytes: 0, digest: null, truncated: false },
    stderr: { bytes: 0, digest: null, truncated: false },
    observed_started_at: null,
    observed_finished_at: "2026-10-16T00:00:00.000Z",
    duration_ms: null,
  })
}

function authenticatedBytes(payload: unknown): number {
  return Buffer.byteLength(
    `${canonicalJson({
      schema: "goppi.native_authenticated_state.v1",
      payload,
      authentication: "0".repeat(64),
    })}\n`,
  )
}
