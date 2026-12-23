/**
 * Checks a value against the part of JSON Schema 2020-12 that the study schemas use. The schema
 * files are the contract, and this reader makes them the structural rule of the validator, so the
 * two cannot differ. A keyword outside this part stops the check: a schema that the reader does
 * not understand must not pass a file.
 */
const ANNOTATIONS = new Set(["$schema", "$id", "$defs", "title", "description"])
const ASSERTIONS = new Set([
  "$ref",
  "type",
  "const",
  "enum",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "minItems",
  "maxItems",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "pattern",
  "oneOf",
])
const TYPES = new Set(["object", "array", "string", "integer", "boolean", "null"])

/** Returns one message for each rule that `value` breaks, each with its JSON path. */
export function schemaErrors(schema, value) {
  const errors = []
  check(schema, value, "$", schema, errors)
  return errors
}

function check(node, value, path, root, errors) {
  if (typeof node !== "object" || node === null || Array.isArray(node))
    throw new Error(`schema at ${path} is not an object`)
  for (const keyword of Object.keys(node))
    if (!ANNOTATIONS.has(keyword) && !ASSERTIONS.has(keyword))
      throw new Error(`schema keyword ${keyword} at ${path} is not supported`)
  if (node.$ref !== undefined) check(resolve(node.$ref, root), value, path, root, errors)
  if (node.type !== undefined && !hasType(node.type, value)) {
    errors.push(`${path}: must be ${node.type}`)
    return
  }
  if (node.const !== undefined && value !== node.const)
    errors.push(`${path}: must be ${JSON.stringify(node.const)}`)
  if (node.enum !== undefined && !node.enum.includes(value))
    errors.push(
      `${path}: must be one of ${node.enum.map((item) => JSON.stringify(item)).join(", ")}`,
    )
  if (typeof value === "string") checkString(node, value, path, errors)
  if (typeof value === "number") checkNumber(node, value, path, errors)
  if (Array.isArray(value)) checkArray(node, value, path, root, errors)
  else if (typeof value === "object" && value !== null) checkObject(node, value, path, root, errors)
  if (node.oneOf !== undefined) checkOneOf(node.oneOf, value, path, root, errors)
}

function resolve(reference, root) {
  const name = /^#\/\$defs\/([A-Za-z0-9_]+)$/.exec(reference)?.[1]
  const target = name === undefined ? undefined : root.$defs?.[name]
  if (target === undefined) throw new Error(`schema reference ${reference} is not supported`)
  return target
}

function hasType(type, value) {
  if (!TYPES.has(type)) throw new Error(`schema type ${JSON.stringify(type)} is not supported`)
  if (type === "null") return value === null
  if (type === "array") return Array.isArray(value)
  if (type === "object") return typeof value === "object" && value !== null && !Array.isArray(value)
  if (type === "integer") return Number.isSafeInteger(value)
  return typeof value === type
}

function checkString(node, value, path, errors) {
  const length = [...value].length
  if (node.minLength !== undefined && length < node.minLength)
    errors.push(`${path}: must have at least ${node.minLength} characters`)
  if (node.maxLength !== undefined && length > node.maxLength)
    errors.push(`${path}: must have at most ${node.maxLength} characters`)
  if (node.pattern !== undefined && !new RegExp(node.pattern, "u").test(value))
    errors.push(`${path}: must match ${node.pattern}`)
}

function checkNumber(node, value, path, errors) {
  if (node.minimum !== undefined && value < node.minimum)
    errors.push(`${path}: must be at least ${node.minimum}`)
  if (node.maximum !== undefined && value > node.maximum)
    errors.push(`${path}: must be at most ${node.maximum}`)
}

function checkArray(node, value, path, root, errors) {
  if (node.minItems !== undefined && value.length < node.minItems)
    errors.push(`${path}: must have at least ${node.minItems} items`)
  if (node.maxItems !== undefined && value.length > node.maxItems)
    errors.push(`${path}: must have at most ${node.maxItems} items`)
  if (node.items !== undefined)
    value.forEach((item, index) => {
      check(node.items, item, `${path}[${index}]`, root, errors)
    })
}

function checkObject(node, value, path, root, errors) {
  const properties = node.properties ?? {}
  for (const name of node.required ?? [])
    if (!Object.hasOwn(value, name)) errors.push(`${path}: must have ${name}`)
  for (const [name, item] of Object.entries(value)) {
    if (Object.hasOwn(properties, name))
      check(properties[name], item, `${path}.${name}`, root, errors)
    else if (node.additionalProperties === false) errors.push(`${path}: must not have ${name}`)
    else if (node.additionalProperties !== undefined && node.additionalProperties !== true)
      throw new Error(`schema additionalProperties at ${path} must be true or false`)
  }
}

/** Exactly one variant must match. With no match, the nearest variant explains the fault. */
function checkOneOf(variants, value, path, root, errors) {
  const results = variants.map((variant) => {
    const found = []
    check(variant, value, path, root, found)
    return found
  })
  const matches = results.filter((found) => found.length === 0).length
  if (matches === 1) return
  if (matches > 1) {
    errors.push(`${path}: matches ${matches} variants and must match one`)
    return
  }
  const nearest = results.reduce((best, found) => (found.length < best.length ? found : best))
  errors.push(`${path}: matches no variant; the nearest variant fails as follows`, ...nearest)
}
