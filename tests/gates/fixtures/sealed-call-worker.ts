import {
  reserveSealedCall,
  SealedCallBudgetError,
  type SealedCallBudgetLocation,
} from "../../../src/gates/sealed-call-budget.js"

/** Reserves `attempts` calls at once when told to start, reports each outcome, then stays alive. */
const [stateRoot = "", sealedSetDigest = "", registeredBudgetDigest = "", attempts = "1"] =
  process.argv.slice(2)
const location: SealedCallBudgetLocation = {
  stateRoot,
  sealedSetDigest,
  registeredBudgetDigest,
  key: new Uint8Array(32).fill(3),
}
const alive = setInterval(() => undefined, 1_000)
process.once("message", () => {
  void Promise.all(
    Array.from({ length: Number(attempts) }, () =>
      reserveSealedCall(location).then(
        ({ call_index }) => call_index,
        (cause: unknown) => (cause instanceof SealedCallBudgetError ? cause.code : String(cause)),
      ),
    ),
  ).then((results) => process.send?.({ results }))
})
process.once("disconnect", () => clearInterval(alive))
process.send?.("ready")
