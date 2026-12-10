import { describe, expect, it } from "vitest"

import {
  ApplicationCommandRequestSchema,
  ApplicationCommandRequestV2Schema,
  type ApplicationCommandResultPayload,
  ApplicationCommandResultSchema,
  calculateApplicationCommandResultDigest,
  sealApplicationCommandResult,
} from "../../src/application/command-contracts.js"

it("keeps legacy request hosts strict and gives MCP a separate request version", () => {
  const request = {
    schema: "goppi.command_request.v2",
    command: "run",
    args: ["list"],
    format: "json",
    host: { kind: "mcp", trusted: true, has_ui: false },
    system: { cwd: "/test-project", env: {}, node_version: "24.20.0", platform: "linux" },
  }
  expect(ApplicationCommandRequestV2Schema.safeParse(request).success).toBe(true)
  expect(
    ApplicationCommandRequestSchema.safeParse({ ...request, schema: "goppi.command_request.v1" })
      .success,
  ).toBe(false)
  expect(
    ApplicationCommandRequestV2Schema.safeParse({
      ...request,
      host: { ...request.host, trusted: false },
    }).success,
  ).toBe(false)
})

const VALID_TUPLES = [
  [
    "success",
    "COMMAND_COMPLETED",
    0,
    "sha256:8ab56fd549f09644c245916f35117deee25e10e9372cbe2b315f389844c4f889",
  ],
  [
    "success",
    "COMMAND_HELP",
    0,
    "sha256:3f07790c73affa6ed6473c98d834d32ede730faa796993a7d3f524ebd704395c",
  ],
  [
    "setup_incomplete",
    "COMMAND_COMPLETED",
    2,
    "sha256:70b370bd2ac56c1b20c60a1497a8536e905a97caa3769ffcbe13211fb278ccbc",
  ],
  [
    "setup_incomplete",
    "ISOLATED_EXECUTION_UNAVAILABLE",
    2,
    "sha256:8477da4be6710b3088df149c3b7a59cfe0fd921fc7cef2862f886407daf76b11",
  ],
  [
    "refused",
    "COMMAND_COMPLETED",
    3,
    "sha256:df22f56f17ebb6c75b64c74478e149d5653ef00f6933b24d3318005743dfaa37",
  ],
  [
    "refused",
    "COMMAND_FAILED",
    3,
    "sha256:3c19d9b025dd91d117b4cdd2d50fc5871edca18d0eee5af0c8ef4a8e3ffdf9fe",
  ],
  [
    "refused",
    "COMMAND_INPUT_INVALID",
    3,
    "sha256:bdc7e129af8c00fa0e3c666f6fd545e9a40952c6d14c3ae956ef116c9524260c",
  ],
  [
    "refused",
    "PROJECT_UNTRUSTED",
    3,
    "sha256:fcb26c78f80406509dc2cd77f1863bd6f46abf65e1f1f725e1e090c70748de20",
  ],
] as const satisfies readonly ValidResultTuple[]

const STATUSES = ["success", "setup_incomplete", "refused"] as const
const CODES = [
  "COMMAND_COMPLETED",
  "COMMAND_FAILED",
  "COMMAND_HELP",
  "COMMAND_INPUT_INVALID",
  "ISOLATED_EXECUTION_UNAVAILABLE",
  "PROJECT_UNTRUSTED",
] as const
const EXIT_CODES = [0, 2, 3] as const

const INVALID_TUPLES = STATUSES.flatMap((status) =>
  CODES.flatMap((code) =>
    EXIT_CODES.map((exitCode) => [status, code, exitCode] as const).filter(
      (candidate) =>
        !VALID_TUPLES.some(
          ([validStatus, validCode, validExitCode]) =>
            candidate[0] === validStatus &&
            candidate[1] === validCode &&
            candidate[2] === validExitCode,
        ),
    ),
  ),
)

describe("application command result tuple policy", () => {
  it.each(VALID_TUPLES)(
    "accepts status=%s code=%s exit_code=%i with its stable digest",
    (status, code, exitCode, expectedDigest) => {
      const result = sealApplicationCommandResult(payload(status, code, exitCode))

      expect(result.content_digest).toBe(expectedDigest)
      expect(ApplicationCommandResultSchema.parse(result)).toEqual(result)
    },
  )

  it.each(INVALID_TUPLES)(
    "rejects status=%s code=%s exit_code=%i while sealing",
    (status, code, exitCode) => {
      expect(() => sealApplicationCommandResult(payload(status, code, exitCode))).toThrow(
        "invalid command result tuple",
      )
    },
  )

  it.each(INVALID_TUPLES)(
    "rejects status=%s code=%s exit_code=%i with a matching digest",
    (status, code, exitCode) => {
      const invalidPayload = payload(status, code, exitCode)
      const digest = calculateApplicationCommandResultDigest(invalidPayload)

      expect(() =>
        ApplicationCommandResultSchema.parse({
          ...invalidPayload,
          content_digest: digest,
        }),
      ).toThrow("invalid command result tuple")
    },
  )
})

type ResultTuple = readonly [
  ApplicationCommandResultPayload["status"],
  ApplicationCommandResultPayload["code"],
  ApplicationCommandResultPayload["exit_code"],
]

type ValidResultTuple = readonly [...ResultTuple, `sha256:${string}`]

function payload(
  status: ApplicationCommandResultPayload["status"],
  code: ApplicationCommandResultPayload["code"],
  exitCode: ApplicationCommandResultPayload["exit_code"],
): ApplicationCommandResultPayload {
  return {
    schema: "goppi.command_result.v1",
    command: "run",
    status,
    code,
    exit_code: exitCode,
    data: { fixture: "tuple-policy" },
    human_review: "required",
    merge_authorized: false,
    revert_authorized: false,
  }
}
