export type NativeProcessGroupProbe = (pid: number) => "present" | "absent" | "unknown"

export async function waitForNativeProcessGroupQuiescence(
  pid: number | undefined,
  options: Readonly<{
    maxAttempts?: number
    pollMs?: number
    probe?: NativeProcessGroupProbe
  }> = {},
): Promise<"complete" | "pending"> {
  if (pid === undefined) return "complete"
  const maxAttempts = options.maxAttempts ?? 500
  const pollMs = options.pollMs ?? 10
  if (
    !Number.isSafeInteger(maxAttempts) ||
    maxAttempts < 1 ||
    maxAttempts > 500 ||
    !Number.isSafeInteger(pollMs) ||
    pollMs < 0 ||
    pollMs > 100
  )
    throw new TypeError("NATIVE_PROCESS_GROUP_WAIT_INVALID")
  const probe = options.probe ?? processGroupProbe
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const state = probe(pid)
    if (state === "absent") return "complete"
    if (state === "unknown") return "pending"
    if (attempt + 1 < maxAttempts) await new Promise<void>((resolve) => setTimeout(resolve, pollMs))
  }
  return "pending"
}

function processGroupProbe(pid: number): "present" | "absent" | "unknown" {
  try {
    process.kill(-pid, 0)
    return "present"
  } catch (cause) {
    const code = typeof cause === "object" && cause !== null && "code" in cause ? cause.code : null
    if (code === "ESRCH") return "absent"
    // The group is there. macOS gives this for one whose processes all ended and wait to be reaped.
    if (code === "EPERM") return "present"
    return "unknown"
  }
}
