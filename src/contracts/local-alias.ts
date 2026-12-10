import { z } from "zod"

import { PORTABLE_PATH_SEGMENT } from "./path-segment.js"

/**
 * Project-local name of a run, plan, draft, suite, authorization or attestation, held to the
 * storage path segment grammar. Digests also take an accepted alias as input, as the local AA
 * workspace namespace does.
 */
export const LocalAliasSchema = z.string().regex(PORTABLE_PATH_SEGMENT)
