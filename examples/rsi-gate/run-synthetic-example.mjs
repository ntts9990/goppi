#!/usr/bin/env node
// Runs each synthetic scenario through the example RSI gate as a gate runner starts it: one
// process for each candidate. No model is called and no network is used.
//
//   node run-synthetic-example.mjs
//
// This file always runs the scenarios. It has no test for "is this the main module". The exit
// code is a failure from the first line. It becomes 0 only when one scenario or more ran and each
// verdict, exit code and reason list is the expected one.
process.exitCode = 1
const { runSyntheticExample } = await import("./scenario-runner.mjs")
process.exitCode = runSyntheticExample()
