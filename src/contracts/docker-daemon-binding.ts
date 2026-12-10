/**
 * The Docker daemon a session pins: the CLI context name it forces and the Engine ID `/info`
 * reports. These bounds are the one grammar for both identifiers, whether read from the CLI,
 * stored in a reservation or bound into a host authorization.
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
