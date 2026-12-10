"use strict"

const fs = require("node:fs")
const request = JSON.parse(fs.readFileSync(0, "utf8"))
const answer = request.task.assistant_output
const value = answer === "known correct\n" || answer === "subject answer\n\0tail"
process.stdout.write(
  JSON.stringify({
    schema: "goppi.assessment_verifier_response.v1",
    request_digest: request.request_digest,
    verifier_runtime_digest: request.verifier.runtime_digest,
    outcome: { kind: "binary", value },
  }),
)
