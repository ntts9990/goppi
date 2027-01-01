import type { DockerAttemptStore } from "../../src/runtime/docker-store.js"

/** Leave the last durable create record behind when the owner stops before its cleanup. */
export function interruptAfterGatewayCreate(
  store: DockerAttemptStore,
  legacy: boolean,
): DockerAttemptStore {
  return {
    ...store,
    async persistTaskWorldPiLiveGatewayReconciliation(...args) {
      if (!legacy) await store.persistTaskWorldPiLiveGatewayReconciliation(...args)
    },
    async persistTaskWorldPiLiveRecord(...args) {
      await store.persistTaskWorldPiLiveRecord(...args)
      if (args[1] === "gatewayCreated")
        throw Object.assign(new Error("test owner stopped after gateway create record"), {
          code: "EIO",
        })
    },
  }
}
