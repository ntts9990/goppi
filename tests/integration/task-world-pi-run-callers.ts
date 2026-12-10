import type { ChildProcess } from "node:child_process"
import { randomBytes } from "node:crypto"

import type { PiRunDeadline } from "./task-world-pi-run-gate.js"

const settledBrand: unique symbol = Symbol("piFixtureCallersSettled")
const issuedSettlements = new WeakSet<object>()

/** Only this registry can issue proof that admission closed and every caller settled. */
export type PiCallerSettlement = Readonly<{
  [settledBrand]: true
  scope: string
  issuer: PiRunCallers
}>

export class PiRunCallers {
  private gateScope: string
  private gateBound = false
  constructor(scope: string = randomBytes(16).toString("hex")) {
    this.gateScope = scope
  }
  private open = true
  private readonly active = new Set<Promise<void>>()
  private readonly controllers = new Set<AbortController>()
  private readonly workers = new Set<ChildProcess>()

  get admissionOpen(): boolean {
    return this.open
  }

  bindGate(gateRoot: string): void {
    if (this.gateBound) {
      if (this.gateScope !== gateRoot) throw new Error("PI_FIXTURE_CALLER_GATE_MISMATCH")
      return // A failed root removal retries the same retired gate.
    }
    if (!this.open) throw new Error("PI_FIXTURE_CALLER_GATE_MISMATCH")
    this.gateScope = gateRoot
    this.gateBound = true
  }

  run<T>(action: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (!this.open) throw new Error("PI_FIXTURE_CALLER_ADMISSION_CLOSED")
    const controller = new AbortController()
    this.controllers.add(controller)
    const operation = Promise.resolve().then(() => action(controller.signal))
    const settled = operation.then(
      () => undefined,
      () => undefined,
    )
    this.active.add(settled)
    void settled.then(() => {
      this.active.delete(settled)
      this.controllers.delete(controller)
    })
    return operation
  }

  /** Reserve caller ownership synchronously before a worker process may be forked. */
  startWorker(start: () => ChildProcess): ChildProcess {
    if (!this.open) throw new Error("PI_FIXTURE_CALLER_ADMISSION_CLOSED")
    const completion = Promise.withResolvers<void>()
    this.active.add(completion.promise)
    let worker: ChildProcess
    try {
      worker = start()
    } catch (error) {
      this.active.delete(completion.promise)
      completion.resolve()
      throw error
    }
    this.workers.add(worker)
    if (worker.exitCode !== null || worker.signalCode !== null) {
      this.workers.delete(worker)
      this.active.delete(completion.promise)
      completion.resolve()
    } else {
      const done = () => {
        this.workers.delete(worker)
        this.active.delete(completion.promise)
        completion.resolve()
      }
      worker.once("exit", done)
      worker.once("error", () => {
        if (worker.pid === undefined) done()
      })
    }
    return worker
  }

  async closeAndSettle(deadline: PiRunDeadline): Promise<PiCallerSettlement> {
    this.open = false // Synchronous admission fence before the first await.
    for (const controller of this.controllers) controller.abort()
    for (const worker of this.workers)
      if (worker.exitCode === null && worker.signalCode === null && !worker.kill("SIGKILL"))
        throw new Error("PI_FIXTURE_WORKER_KILL_FAILED")
    while (this.active.size > 0) {
      const pending = [...this.active]
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("PI_FIXTURE_CALLER_SETTLEMENT_UNPROVEN")),
          deadline.remainingMs(),
        )
        void Promise.all(pending).then(
          () => {
            clearTimeout(timer)
            resolve()
          },
          (error: unknown) => {
            clearTimeout(timer)
            reject(error)
          },
        )
      })
    }
    const settlement = Object.freeze({
      [settledBrand]: true as const,
      scope: this.gateScope,
      issuer: this,
    })
    issuedSettlements.add(settlement)
    return settlement
  }
}

export function isPiCallerSettlement(
  value: unknown,
  scope?: string,
  issuer?: PiRunCallers,
): value is PiCallerSettlement {
  return (
    typeof value === "object" &&
    value !== null &&
    issuedSettlements.has(value) &&
    settledBrand in value &&
    (scope === undefined || ("scope" in value && value.scope === scope)) &&
    (issuer === undefined || ("issuer" in value && value.issuer === issuer))
  )
}
