import { readFile } from "node:fs/promises"

import { beforeEach, describe, expect, it, vi } from "vitest"
import { executeLocalAaForHost } from "../../../src/application/assembly/local-aa.js"
import {
  type LocalExecutionCancellationCode,
  LocalExecutionCancellationError,
} from "../../../src/application/live-execution/cancellation.js"
import { serializeLocalAaPairSummary } from "../../../src/application/local-aa/backend-contracts.js"
import {
  executeLocalAaCommand,
  LocalAaCommandInputError,
} from "../../../src/application/local-aa/command.js"
import { LocalAaError } from "../../../src/application/local-aa/errors.js"
import { DocumentVersionError } from "../../../src/measurement/document-version.js"

vi.mock("../../../src/application/local-aa/command.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/application/local-aa/command.js")>()),
  executeLocalAaCommand: vi.fn(),
}))
vi.mock("../../../src/application/local-aa/backend-contracts.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../src/application/local-aa/backend-contracts.js")
  >()),
  serializeLocalAaPairSummary: vi.fn(() => "SERIALIZED_SUMMARY\n"),
}))

const SUMMARY = {
  schema: "goppi.local_aa_pair_summary.v1",
  status: "complete",
  complete_pairs: 1,
  planned_pairs: 1,
} as Awaited<ReturnType<typeof executeLocalAaCommand>>
const execute = vi.mocked(executeLocalAaCommand)
const serialize = vi.mocked(serializeLocalAaPairSummary)

beforeEach(() => {
  execute.mockReset()
  execute.mockResolvedValue(SUMMARY)
  serialize.mockClear()
})

describe("Local A/A host assembly", () => {
  it("executes and serializes one valid host request", async () => {
    const signal = new AbortController().signal
    await expect(
      executeLocalAaForHost({
        projectRoot: "/project",
        args: ["--run", "golden", "--finalize-existing-result"],
        signal,
        hostInput: "valid",
      }),
    ).resolves.toEqual({
      status: "complete",
      summary: SUMMARY,
      serialized: "SERIALIZED_SUMMARY\n",
      privateDataAccess: expect.stringMatching(/^Private data access: unknown\. /u),
    })
    expect(execute).toHaveBeenCalledWith({
      projectRoot: "/project",
      args: ["--run", "golden", "--finalize-existing-result"],
      signal,
    })
    expect(serialize).toHaveBeenCalledWith(SUMMARY)
  })

  it("refuses invalid host syntax before calling the feature", async () => {
    await expect(
      executeLocalAaForHost({ projectRoot: "/project", args: [], hostInput: "invalid" }),
    ).resolves.toEqual({ status: "refused", code: "LOCAL_AA_INPUT_INVALID" })
    expect(execute).not.toHaveBeenCalled()
    expect(serialize).not.toHaveBeenCalled()
  })

  it.each([
    [new LocalAaCommandInputError(), "LOCAL_AA_INPUT_INVALID"],
    [new LocalAaError("LOCAL_AA_BUSY"), "LOCAL_AA_BUSY"],
    [
      new LocalExecutionCancellationError("LOCAL_CANCELLATION_CLEANUP_PENDING"),
      "LOCAL_CANCELLATION_CLEANUP_PENDING" satisfies LocalExecutionCancellationCode,
    ],
  ] as const)("preserves the known code %s", async (failure, code) => {
    execute.mockRejectedValue(failure)
    await expect(
      executeLocalAaForHost({ projectRoot: "/project", args: [], hostInput: "valid" }),
    ).resolves.toEqual({ status: "refused", code })
  })

  it("preserves VERSION_NOT_READ with message and remediation", async () => {
    const failure = new DocumentVersionError(
      "VERSION_NOT_READ",
      "goppi.measurement_policy.v1",
      "This document version is not read: goppi.measurement_policy.v1. Read the run with goppi 0.0.6. For a new test, write the new policy.",
      "Read the run with goppi 0.0.6. For a new test, write the new policy.",
    )
    execute.mockRejectedValue(failure)
    await expect(
      executeLocalAaForHost({ projectRoot: "/project", args: [], hostInput: "valid" }),
    ).resolves.toEqual({
      status: "refused",
      code: "VERSION_NOT_READ",
      message: failure.message,
      remediation: failure.remediation,
    })
  })

  it("withholds unknown error details", async () => {
    execute.mockRejectedValue(new Error("PRIVATE_CANARY"))
    const result = await executeLocalAaForHost({
      projectRoot: "/project",
      args: [],
      hostInput: "valid",
    })
    expect(result).toEqual({ status: "refused", code: "LOCAL_AA_COMMAND_FAILED" })
    expect(JSON.stringify(result)).not.toContain("PRIVATE_CANARY")
  })

  it("withholds serializer error details", async () => {
    serialize.mockImplementationOnce(() => {
      throw new Error("PRIVATE_CANARY")
    })
    const result = await executeLocalAaForHost({
      projectRoot: "/project",
      args: [],
      hostInput: "valid",
    })
    expect(result).toEqual({ status: "refused", code: "LOCAL_AA_COMMAND_FAILED" })
    expect(JSON.stringify(result)).not.toContain("PRIVATE_CANARY")
    expect(serialize).toHaveBeenCalledWith(SUMMARY)
  })

  it("keeps feature and cancellation imports out of the CLI host", async () => {
    const source = await readFile(new URL("../../../src/cli/aa.ts", import.meta.url), "utf8")
    expect(source).not.toContain("application/local-aa/")
    expect(source).not.toContain("application/live-execution/cancellation")
    expect(source).toContain("application/assembly/local-aa")
  })
})
