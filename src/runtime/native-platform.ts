// Current execution eligibility is independent of historical receipt schemas.
const SUPPORTED_NATIVE_PLATFORMS = ["darwin", "linux"] as const

export function isSupportedNativePlatform(platform: string): boolean {
  return SUPPORTED_NATIVE_PLATFORMS.some((supported) => supported === platform)
}
