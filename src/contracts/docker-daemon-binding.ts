/**
 * The Docker daemon a session pins: its captured CLI context name and the Engine ID `/info`
 * reports. DOCKER_HOST can select an endpoint when DOCKER_CONTEXT is absent. The Engine ID
 * remains the daemon identity. These bounds apply in CLI reads, reservations, and host grants.
 */
export const DOCKER_CONTEXT_NAME_MAX_LENGTH = 512
export const DOCKER_ENGINE_ID_MAX_LENGTH = 1024

/** A daemon identifier is one bounded line: 1 to `maxLength` characters, no line break or NUL. */
export function isDockerDaemonIdentifier(value: unknown, maxLength: number): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= maxLength &&
    !/[\r\n\0]/u.test(value)
  )
}
