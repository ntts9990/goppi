export type PiProfileDescriptor = Readonly<{
  runnerProfile: string
  nativeProfile: string
  version: string
  readable: true
  authorable: boolean
  executable: boolean
}>

/** Historical evidence remains readable, but upgraded Goppi must not create or run it. */
export const PI_0_84_4_PROFILE_DESCRIPTOR = Object.freeze({
  runnerProfile: "pi_0_84_4",
  nativeProfile: "native_pi_0_84_4",
  version: "0.84.4",
  readable: true,
  authorable: false,
  executable: false,
} as const satisfies PiProfileDescriptor)

/** Historical evidence remains readable, but upgraded Goppi must not create or run it. */
export const PI_1_3_0_PROFILE_DESCRIPTOR = Object.freeze({
  runnerProfile: "pi_1_3_0",
  nativeProfile: "native_pi_1_3_0",
  version: "1.3.0",
  readable: true,
  authorable: false,
  executable: false,
} as const satisfies PiProfileDescriptor)

/** Selected profile for new authoring and execution after its adapter gates pass. */
export const PI_1_5_0_PROFILE_DESCRIPTOR = Object.freeze({
  runnerProfile: "pi_1_5_0",
  nativeProfile: "native_pi_1_5_0",
  version: "1.5.0",
  readable: true,
  authorable: true,
  executable: true,
} as const satisfies PiProfileDescriptor)

export const PI_PROFILE_DESCRIPTORS = Object.freeze([
  PI_0_84_4_PROFILE_DESCRIPTOR,
  PI_1_3_0_PROFILE_DESCRIPTOR,
  PI_1_5_0_PROFILE_DESCRIPTOR,
] as const)

export type KnownPiProfileDescriptor = (typeof PI_PROFILE_DESCRIPTORS)[number]
export type PiRunnerProfileId = KnownPiProfileDescriptor["runnerProfile"]

export function isPiRunnerProfile(profile: string): profile is PiRunnerProfileId {
  return PI_PROFILE_DESCRIPTORS.some((descriptor) => descriptor.runnerProfile === profile)
}

export function isLegacyPiRunnerProfile(profile: string): profile is "pi_0_84_4" | "pi_1_3_0" {
  return (
    profile === PI_0_84_4_PROFILE_DESCRIPTOR.runnerProfile ||
    profile === PI_1_3_0_PROFILE_DESCRIPTOR.runnerProfile
  )
}

export function isExecutablePiRunnerProfile(profile: string): profile is "pi_1_5_0" {
  return profile === PI_1_5_0_PROFILE_DESCRIPTOR.runnerProfile
}

export class LegacyPiRuntimeUnavailableError extends Error {
  readonly code = "LEGACY_PI_RUNTIME_UNAVAILABLE"

  constructor() {
    super("LEGACY_PI_RUNTIME_UNAVAILABLE")
    this.name = "LegacyPiRuntimeUnavailableError"
  }
}

export function assertExecutablePiRunnerProfile(profile: string): asserts profile is "pi_1_5_0" {
  if (!isExecutablePiRunnerProfile(profile)) throw new LegacyPiRuntimeUnavailableError()
}

export function matchesPiProfileDescriptor(
  actual: PiProfileDescriptor,
  expected: KnownPiProfileDescriptor,
): boolean {
  return (
    actual.runnerProfile === expected.runnerProfile &&
    actual.nativeProfile === expected.nativeProfile &&
    actual.version === expected.version &&
    actual.readable === expected.readable &&
    actual.authorable === expected.authorable &&
    actual.executable === expected.executable
  )
}
