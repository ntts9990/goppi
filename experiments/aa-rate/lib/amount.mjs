const MICRO = 1_000_000n

/** A decimal string with at most six decimal places as a count of millionths. */
export function micros(text) {
  const [whole, fraction = ""] = text.split(".")
  return BigInt(whole) * MICRO + BigInt(fraction.padEnd(6, "0"))
}

/** A count of millionths as a decimal string with six decimal places. */
export function amountText(value) {
  return `${value / MICRO}.${String(value % MICRO).padStart(6, "0")}`
}
