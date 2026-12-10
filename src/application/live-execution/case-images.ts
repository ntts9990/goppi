export type LocalDockerCycleCaseImage = Readonly<{
  case_id: string
  runner_image_repo_digest: string
  verifier_image_repo_digest: string
}>

/** A mapped run must account for every approved case, including stages not yet released. */
export function assertCaseImageCoverage(
  caseImages: readonly LocalDockerCycleCaseImage[] | undefined,
  approvedCaseIds: readonly string[],
): void {
  if (caseImages === undefined) return
  const approved = new Set(approvedCaseIds)
  const mapped = new Set(caseImages.map((entry) => entry.case_id))
  if (
    approved.size !== approvedCaseIds.length ||
    mapped.size !== caseImages.length ||
    mapped.size !== approved.size ||
    [...mapped].some((caseId) => !approved.has(caseId))
  ) {
    throw new Error("LOCAL_CASE_IMAGE_COVERAGE_MISMATCH")
  }
}

/** No global-image fallback is permitted once a plan declares case images. */
export function requiredCaseImage(
  caseImages: readonly LocalDockerCycleCaseImage[] | undefined,
  caseId: string,
): LocalDockerCycleCaseImage | undefined {
  if (caseImages === undefined) return undefined
  const image = caseImages.find((entry) => entry.case_id === caseId)
  if (image === undefined) throw new Error("LOCAL_CASE_IMAGE_COVERAGE_MISMATCH")
  return image
}
