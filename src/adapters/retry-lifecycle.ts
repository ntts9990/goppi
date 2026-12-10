import { fail } from "./errors.js"
import { AutoRetryEndSchema, AutoRetryStartSchema } from "./pi-events.js"

export interface RetryLifecycleState {
  readonly agentActive: boolean
  readonly turnActive: boolean
  readonly lowLevelIdle: boolean
}

export class PiRetryLifecycle {
  #activeAttempt: number | undefined
  #lastAgentWillRetry = false

  recordAgentEnd(willRetry: boolean): void {
    this.#lastAgentWillRetry = willRetry
  }

  assertAgentStart(): void {
    if (this.#lastAgentWillRetry) {
      fail("agent_lifecycle", "Pi agent_start requires auto_retry_start after willRetry true")
    }
  }

  start(event: { readonly type: string }, state: RetryLifecycleState): void {
    const retryStart = AutoRetryStartSchema.parse(event)
    if (!state.lowLevelIdle) {
      fail("agent_lifecycle", "Pi auto_retry_start must occur between low-level agent lifecycles")
    }
    if (!this.#lastAgentWillRetry) {
      fail("agent_lifecycle", "Pi auto_retry_start requires agent_end with willRetry true")
    }
    if (this.#activeAttempt !== undefined && retryStart.attempt !== this.#activeAttempt + 1) {
      fail("agent_lifecycle", "Pi auto retry attempts must increase by one")
    }
    this.#lastAgentWillRetry = false
    this.#activeAttempt = retryStart.attempt
  }

  end(event: { readonly type: string }, state: RetryLifecycleState): void {
    const retryEnd = AutoRetryEndSchema.parse(event)
    if (this.#activeAttempt === undefined) {
      fail("agent_lifecycle", "Pi auto_retry_end requires auto_retry_start")
    }
    if (retryEnd.attempt !== this.#activeAttempt) {
      fail("agent_lifecycle", "Pi auto_retry_end attempt must match the active retry attempt")
    }
    if (retryEnd.success && (!state.agentActive || !state.turnActive)) {
      fail("agent_lifecycle", "Pi successful retry must end during the retry agent turn")
    }
    if (!retryEnd.success && !state.lowLevelIdle) {
      fail("agent_lifecycle", "Pi cancelled retry must occur between low-level agent lifecycles")
    }
    this.#lastAgentWillRetry = false
    this.#activeAttempt = undefined
  }

  assertSettled(): void {
    if (this.#lastAgentWillRetry) {
      fail("agent_lifecycle", "Pi agent_settled cannot skip a declared auto retry")
    }
    if (this.#activeAttempt !== undefined) {
      fail(
        "agent_lifecycle",
        "Pi agent_settled requires auto_retry_end for the active retry episode",
      )
    }
  }
}
