import { z } from "zod"

/** The longest admitted relative project path, in UTF-16 code units. */
export const RELATIVE_PROJECT_PATH_MAX_LENGTH = 512

/** Lexical path admission only; callers still verify filesystem ownership and file type. */
export const RelativeProjectPathSchema = z
  .string()
  .min(1)
  .max(RELATIVE_PROJECT_PATH_MAX_LENGTH)
  .refine((value) => !value.includes("\0"), "path cannot contain NUL")
  .refine((value) => !value.includes("\\"), "path must use forward slashes")
  .refine((value) => !value.startsWith("/"), "path must be relative")
  .refine(
    (value) =>
      value
        .split("/")
        .every((segment) => segment.length > 0 && segment !== "." && segment !== ".."),
    "path segments must be non-empty and free of . and ..",
  )
