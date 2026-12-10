/**
 * One component of a Goppi storage path: characters from the portable filename character set
 * (`A-Z a-z 0-9 . _ -`, POSIX.1-2024 XBD 3.265, checked 2026-11-15), an ASCII letter or digit
 * first so it is never `.`, `..`, a hidden name or an option, and at most 128 characters, so a
 * prefix or suffix stays far below NAME_MAX. Names stored as such a component share it, as
 * Kubernetes path segment names are shared across kinds (checked 2026-11-15); a name that needs
 * another constraint gets its own grammar. Stored records, directory names and exposed schemas
 * (the MCP `run_alias` among them) read their names with it, so changing it changes those
 * contracts and which existing evidence still loads. Keep it flagless: schemas report its flags
 * in their issues, and callers share this RegExp object, which `g` or `y` would make stateful.
 */
export const PORTABLE_PATH_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
