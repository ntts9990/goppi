#!/usr/bin/env node
// Writes the tables of docs/RSI_GATE_CONTRACT.md from the contract schema.
//
//   node write-contract-tables.mjs
//
// This file always writes. It has no test for "is this the main module". The exit code is a
// failure until the document is written.
process.exitCode = 1
const { writeContractTables } = await import("./contract-tables.mjs")
writeContractTables()
process.exitCode = 0
