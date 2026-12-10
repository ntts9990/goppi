export type IsolationAuthorityDecision = Readonly<{
  readonly kind: "refused"
  readonly code: "ISOLATED_EXECUTION_UNAVAILABLE"
}>

export async function probeVerifiedIsolationAuthority(
  _input: Readonly<{
    readonly root: string
    readonly executable: string
    readonly protectedRelativePaths: readonly string[]
  }>,
): Promise<IsolationAuthorityDecision> {
  // Ambient container state does not prove that a child has a dedicated mount namespace.
  // Live authority stays unavailable until a Pi/OMP isolation adapter probes its own boundary.
  return { kind: "refused", code: "ISOLATED_EXECUTION_UNAVAILABLE" }
}
