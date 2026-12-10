/** Copy and freeze an acyclic, schema-validated data contract before crossing a callback boundary. */
export function frozenCopy<Value extends object>(value: Value): Value {
  return deepFreeze(structuredClone(value))
}

function deepFreeze<Value extends object>(value: Value): Value {
  Object.freeze(value)
  for (const nested of Object.values(value)) {
    if (nested !== null && typeof nested === "object") deepFreeze(nested)
  }
  return value
}
