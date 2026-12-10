import { execFile, execFileSync } from "node:child_process"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { describe, expect, it } from "vitest"

import type { ExternalVerifierOutcome } from "../../src/binding/types.js"
import type { ProcessResult } from "../../src/runtime/process-executor.js"
import type { TrustedExecutionPort } from "../../src/runtime/secure-executor.js"
import {
  calculateConfiguredVerifierDigest,
  runExternalVerifier,
} from "../../src/verifier/protocol.js"
import { createBindingRequest } from "../binding/fixtures.js"
import { createProcessExecutionDouble } from "../runtime/execution-double.js"
import { executeProcessDouble } from "../runtime/process-execution-double.js"

describe("runExternalVerifier execution", () => {
  it.skipIf(process.platform === "win32")(
    "rejects a configured verifier FIFO without waiting for a writer",
    async () => {
      const root = await fs.mkdtemp(join(tmpdir(), "goppi-verifier-fifo-"))
      const executable = join(root, "verifier")
      execFileSync("mkfifo", ["-m", "700", executable])
      const moduleUrl = new URL("../../src/verifier/protocol.ts", import.meta.url).href
      const script = [
        `const api=await import(${JSON.stringify(moduleUrl)});`,
        `try{await api.calculateConfiguredVerifierDigest({executable:${JSON.stringify(executable)},argv:[],verifierBody:"body"});process.stdout.write("accepted")}catch{process.stdout.write("rejected")}`,
      ].join("")
      try {
        const { stdout } = await promisify(execFile)(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "--eval", script],
          { timeout: 2500, killSignal: "SIGKILL" },
        )
        expect(stdout).toBe("rejected")
      } finally {
        await fs.rm(root, { force: true, recursive: true })
      }
    },
    10_000,
  )

  it("uses a captured private copy after the configured verifier path is replaced", async () => {
    // Given
    const originalExpected = firstExpected()
    const root = await fs.mkdtemp(join(tmpdir(), "goppi-verifier-artifact-"))
    await fs.mkdir(join(root, "harness"))
    const executable = join(root, "verifier")
    const marker = join(root, "spawned")
    const responseScript =
      "const r=JSON.parse(require('node:fs').readFileSync(0,'utf8'));process.stdout.write(JSON.stringify({schema:'goppi.verifier_response.v1',case_id:r.expected.case_id,run_id:r.expected.run_id,variant_id:r.expected.variant_id,config_hash:r.expected.config_hash,trace_digest:r.expected.trace_digest,verifier:r.expected.verifier,outcome:{kind:'binary',value:true}}))"
    await fs.writeFile(
      executable,
      `#!/bin/sh\n${JSON.stringify(process.execPath)} -e ${JSON.stringify(responseScript)}\n`,
      { mode: 0o700 },
    )
    await fs.chmod(executable, 0o700)
    const argv: readonly string[] = []
    const material = { instruction: "private-artifact-marker", verifierBody: "approved-body" }
    const expected = await approveVerifier(
      originalExpected,
      executable,
      argv,
      material.verifierBody,
    )
    try {
      // When
      let capturedCopy: string | undefined
      const execute = createProcessExecutionDouble(async (request) => {
        expect(request.executable).not.toBe(executable)
        capturedCopy = request.executable

        await fs.unlink(executable)
        await fs.writeFile(executable, `#!/bin/sh\n/bin/cat > ${JSON.stringify(marker)}\n`, {
          mode: 0o700,
        })
        await fs.chmod(executable, 0o700)
        return executeProcessDouble({ ...request, cwd: root })
      })
      const result = await runExternalVerifier(
        {
          executable,
          argv,
          timeoutMs: 10_000,
          outputLimitBytes: 1_024,
          environment: {},
          environmentAllowlist: [],
          expected,
          material,
        },
        execute,
      )

      // Then
      expect(result).toMatchObject({ classification: "success", verdict: "pass" })
      await expect(fs.access(marker)).rejects.toBeDefined()
      if (capturedCopy === undefined) throw new Error("execution port must receive a private copy")
      await expect(fs.access(capturedCopy)).rejects.toBeDefined()
      expect(JSON.stringify(result)).not.toContain("private-artifact-marker")
    } finally {
      await fs.rm(root, { force: true, recursive: true })
    }
  })

  it.each([
    ["malformed", "process.stdout.write('{')", "verifier_protocol_error", "{"],
    ["duplicate", "process.stdout.write('{}\\n{}\\n')", "verifier_protocol_error", "{}\n{}\n"],
    [
      "unknown",
      "const r=JSON.parse(require('node:fs').readFileSync(0,'utf8'));process.stdout.write(JSON.stringify({schema:'goppi.verifier_response.v1',case_id:r.expected.case_id,run_id:r.expected.run_id,variant_id:r.expected.variant_id,config_hash:r.expected.config_hash,trace_digest:r.expected.trace_digest,verifier:r.expected.verifier,outcome:{kind:'unknown',reason:'no result'}}))",
      "unknown_outcome",
      null,
    ],
  ])("rejects a %s response before evidence", async (_label, script, status, stdout) => {
    // Given
    const originalExpected = firstExpected()
    const argv = ["-e", script]
    const material = { instruction: "private", verifierBody: "private" }
    const expected = await approveVerifier(
      originalExpected,
      process.execPath,
      argv,
      material.verifierBody,
    )

    // When
    const execute = createProcessExecutionDouble(() =>
      completed(stdout ?? verifierResponse(expected, { kind: "unknown", reason: "no result" })),
    )
    const result = await runExternalVerifier(
      {
        executable: process.execPath,
        argv,
        timeoutMs: 10_000,
        outputLimitBytes: 8_192,
        environment: {},
        environmentAllowlist: [],
        expected,
        material,
      },
      execute,
    )

    // Then
    expect(result).toMatchObject({ classification: "verifier", status })
    expect(result).not.toHaveProperty("outcome")
  })

  it("classifies a verifier timeout as infrastructure", async () => {
    // Given
    const originalExpected = firstExpected()
    const argv = ["-e", "setInterval(()=>{},1000)"]
    const material = { instruction: "private", verifierBody: "private" }
    const expected = await approveVerifier(
      originalExpected,
      process.execPath,
      argv,
      material.verifierBody,
    )

    // When
    const execute = createProcessExecutionDouble(() => ({
      kind: "timeout",
      stdout: "",
      stderr: "",
    }))
    const result = await runExternalVerifier(
      {
        executable: process.execPath,
        argv,
        timeoutMs: 20,
        outputLimitBytes: 1_024,
        environment: {},
        environmentAllowlist: [],
        expected,
        material,
      },
      execute,
    )

    // Then
    expect(result).toMatchObject({ classification: "infrastructure", status: "verifier_timeout" })
    expect(result).not.toHaveProperty("outcome")
  })

  it("rejects oversized private verifier input before spawning", async () => {
    // Given
    const originalExpected = firstExpected()
    const executable = process.execPath
    const argv: readonly string[] = []
    const verifierBody = "x".repeat(1_048_576)
    const expected = await approveVerifier(originalExpected, executable, argv, verifierBody)
    const material = { instruction: "private", verifierBody }

    // When
    let executionPortCalls = 0
    const execute: TrustedExecutionPort = async () => {
      executionPortCalls += 1
      return { kind: "refused", code: "ISOLATED_EXECUTION_UNAVAILABLE" }
    }
    const result = await runExternalVerifier(
      {
        executable,
        argv,
        timeoutMs: 10_000,
        outputLimitBytes: 1_024,
        environment: {},
        environmentAllowlist: [],
        expected,
        material,
      },
      execute,
    )

    // Then
    expect(result).toEqual({ classification: "verifier", status: "verifier_input_limit" })
    expect(executionPortCalls).toBe(0)
  })

  it("removes the snapshot when the execution port throws", async () => {
    // Given
    const material = { instruction: "private", verifierBody: "private" }
    const expected = await approveVerifier(
      firstExpected(),
      process.execPath,
      [],
      material.verifierBody,
    )
    let capturedCopy: string | undefined
    const execute: TrustedExecutionPort = async (request) => {
      capturedCopy = request.executable
      throw new Error("execution port failure")
    }

    // When
    await expect(
      runExternalVerifier(
        {
          executable: process.execPath,
          argv: [],
          timeoutMs: 10_000,
          outputLimitBytes: 1_024,
          environment: {},
          environmentAllowlist: [],
          expected,
          material,
        },
        execute,
      ),
    ).rejects.toThrow("execution port failure")

    // Then
    if (capturedCopy === undefined) throw new Error("execution port must receive a private copy")
    await expect(fs.access(capturedCopy)).rejects.toBeDefined()
  })
})

function firstExpected(): ExternalVerifierOutcome {
  const expected = createBindingRequest().outcomes[0]
  if (expected === undefined) throw new Error("fixture requires an outcome")
  return expected
}

function completed(stdout: string): ProcessResult {
  return { kind: "completed", exitCode: 0, stdout, stderr: "" }
}

function verifierResponse(
  expected: ExternalVerifierOutcome,
  outcome: Readonly<
    | { readonly kind: "binary"; readonly value: boolean }
    | { readonly kind: "unknown"; readonly reason: string }
  >,
  mutation: Readonly<Record<string, unknown>> = {},
): string {
  return JSON.stringify({
    schema: "goppi.verifier_response.v1",
    case_id: expected.case_id,
    run_id: expected.run_id,
    variant_id: expected.variant_id,
    config_hash: expected.config_hash,
    trace_digest: expected.trace_digest,
    verifier: expected.verifier,
    ...mutation,
    outcome,
  })
}

async function approveVerifier(
  expected: ExternalVerifierOutcome,
  executable: string,
  argv: readonly string[],
  verifierBody: string,
): Promise<ExternalVerifierOutcome> {
  return {
    ...expected,
    verifier: {
      ...expected.verifier,
      verifier_digest: await calculateConfiguredVerifierDigest({ executable, argv, verifierBody }),
    },
  }
}
