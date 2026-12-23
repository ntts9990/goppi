import type { NativePiTransportMode } from "./pi-loopback-response.mjs"

export type { NativePiTransportMode } from "./pi-loopback-response.mjs"

export declare function exerciseNativePiTransport(
  packageRoot: string,
  piPackageRoot?: string,
  options?: Readonly<{
    mode?: NativePiTransportMode
    settingsContent?: string
    launcherPath?: string
    bindInstalledEvents?: boolean
    thinkingLevel?: string
  }>,
): Promise<
  Readonly<{
    pi_version: string
    loopback_requests: number
    mode: NativePiTransportMode
    exit_code: number
    control_settings_digest: string
    terminal_event: string | undefined
    assistant_stop_reasons: readonly (string | undefined)[]
    assistant_message_text: readonly string[]
    assistant_reported_usage: readonly unknown[]
    installed_trace_binding: unknown
  }>
>
