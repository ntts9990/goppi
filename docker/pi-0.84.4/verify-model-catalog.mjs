// Vendor-neutral catalog check for the pinned Pi image. The image's Pi must load the
// container-local `goppi_gateway` OpenAI-compatible provider from a models.json control file and
// list its model offline: that is the only provider every task attempt uses, whatever external
// provider the operator declares. No vendor provider or model is required or named.
const provider = "goppi_gateway"
const model = "goppi-gateway-catalog-check"
let catalog = ""

for await (const chunk of process.stdin) {
  catalog += chunk.toString("utf8")
  if (Buffer.byteLength(catalog, "utf8") > 131_072) {
    throw new Error("PI_MODEL_CATALOG_TOO_LARGE")
  }
}

const lines = catalog.split(/\r?\n/u)
if (!/^provider\s+model\s/u.test(lines[0] ?? ""))
  throw new Error("PI_GATEWAY_MODEL_CATALOG_UNAVAILABLE")
const listed = lines.slice(1).some((line) => {
  const [listedProvider, listedModel] = line.trim().split(/\s+/u)
  return listedProvider === provider && listedModel === model
})
if (!listed) throw new Error("PI_GATEWAY_MODEL_CATALOG_UNAVAILABLE")
process.stdout.write(`${JSON.stringify({ provider, model, status: "verified" })}\n`)
