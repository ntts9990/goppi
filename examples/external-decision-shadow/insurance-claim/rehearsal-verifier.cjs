"use strict"

const fs = require("node:fs")

const request = JSON.parse(fs.readFileSync(0, "utf8"))
let value = false
try {
  const oracle = JSON.parse(request.material.private_material)
  const candidate = JSON.parse(request.task.assistant_output)
  value =
    oracle.schema === "synthetic.insurance_claim_oracle.v1" &&
    oracle.synthetic_only === true &&
    canonicalJson(candidate) === canonicalJson(oracle.expected_answer)
} catch {
  value = false
}

process.stdout.write(
  JSON.stringify({
    schema: "goppi.assessment_verifier_response.v1",
    request_digest: request.request_digest,
    verifier_runtime_digest: request.verifier.runtime_digest,
    outcome: { kind: "binary", value },
  }),
)

function canonicalJson(value) {
  if (value === null) return "null"
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (typeof value === "object")
    return `{${Object.entries(value)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, nested]) => `${JSON.stringify(key)}:${canonicalJson(nested)}`)
      .join(",")}}`
  if (["string", "number", "boolean"].includes(typeof value)) return JSON.stringify(value)
  throw new TypeError("unsupported JSON value")
}
