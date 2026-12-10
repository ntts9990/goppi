import {
  loadAuthenticatedBaselineFailureProjection,
  selectRecordedBaselineFailureCases,
} from "../baseline-discovery/projection.js"
import { loadAuthenticatedBaselineDiscoveryControlSource } from "../baseline-discovery/service.js"
import type { BaselineFailureSource } from "./baseline-failure-source.js"

/** Paired-cycle authoring reads baselines only through these baseline-discovery owners. */
export const baselineFailureSource = Object.freeze({
  loadControlSource: loadAuthenticatedBaselineDiscoveryControlSource,
  loadFailureProjection: loadAuthenticatedBaselineFailureProjection,
  selectRecordedFailureCases: selectRecordedBaselineFailureCases,
}) satisfies BaselineFailureSource
