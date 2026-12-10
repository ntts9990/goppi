const required = new Set(["glm-5.3", "glm-5.3-flash"])
const found = new Set()
let catalog = ""

for await (const chunk of process.stdin) {
  catalog += chunk.toString("utf8")
  if (Buffer.byteLength(catalog, "utf8") > 131_072) {
    throw new Error("PI_MODEL_CATALOG_TOO_LARGE")
  }
}

for (const line of catalog.split(/\r?\n/u)) {
  const [provider, model] = line.trim().split(/\s+/u)
  if (provider === "zai" && model !== undefined && required.has(model)) found.add(model)
}

if (found.size !== required.size) throw new Error("PI_REQUIRED_GLM_MODEL_MISSING")
process.stdout.write(`${JSON.stringify({ models: [...found].sort(), status: "verified" })}\n`)
