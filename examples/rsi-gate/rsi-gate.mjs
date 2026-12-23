#!/usr/bin/env node
// The example RSI gate as a command. The contract is docs/RSI_GATE_CONTRACT.md and the rules are
// in gate-rules.mjs.
//
//   node rsi-gate.mjs --registration FILE --call FILE --result FILE
//
// This file always runs the gate. It has no test for "is this the main module": such a test can
// be false, for example when the file is started through a symbolic link, and the process would
// then end with 0 and no answer. The exit code is a rejection from the first line, and only an
// answer of the gate changes it. So a fault at any point, also a contract schema that cannot be
// read, is a rejection.
const REJECTED_EXIT_CODE = 3
process.exitCode = REJECTED_EXIT_CODE
try {
  const { runGateCommand } = await import("./gate-rules.mjs")
  const exitCode = runGateCommand(process.argv.slice(2))
  if (Number.isInteger(exitCode) && exitCode !== 0) process.exitCode = exitCode
} catch {
  process.stderr.write("goppi rsi gate: internal error. The candidate is rejected.\n")
  process.exitCode = REJECTED_EXIT_CODE
}
