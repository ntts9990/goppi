import { expect, it } from "vitest"

import { ProjectError, storageFailureMayClear } from "../../src/project/errors.js"

/** A Node system error naming its system call, as a failed read or write reports one. */
function ioFailure(syscall: string): Error {
  return Object.assign(new Error(`EIO: i/o error, ${syscall}`), { code: "EIO", errno: -5, syscall })
}

it("lets a caller retry only what its code or its cause says may clear, never a verdict", () => {
  const scan = new ProjectError("PUBLICATION_SCAN_BUDGET_EXHAUSTED", { artifact: "25" })
  // An I/O failure, a bounded scan another process's publication outlasted, a lookup whose path
  // came back meanwhile, and a failed write whose cause may clear.
  for (const failure of [
    ioFailure("read"),
    scan,
    new ProjectError("LOOKUP_PATH_CHANGED", { artifact: "attempt" }),
    new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "60" }, { cause: ioFailure("write") }),
    new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "60" }, { cause: scan }),
  ])
    expect(storageFailureMayClear(failure), String(failure)).toBe(true)
  // Bytes or a path that fail verification, a write with no cause that may clear, and a path
  // verdict whose cause is a system error: no retry repairs them.
  for (const failure of [
    new SyntaxError("Unexpected token 'd'"),
    new TypeError("DOCKER_CALIBRATION_OUTPUT_RECEIPT_MISMATCH"),
    new ProjectError("PATH_INVALID", { artifact: "25" }, { cause: ioFailure("open") }),
    new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "60" }),
    new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "60" }, { cause: new TypeError("x") }),
    new ProjectError("IMMUTABLE_CONFLICT", { artifact: "60" }),
    undefined,
  ])
    expect(storageFailureMayClear(failure), String(failure)).toBe(false)
})
