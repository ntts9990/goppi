import type { ExtensionFactory } from "@earendil-works/pi-coding-agent"
import { goppiExtension } from "../../src/extension.js"

// The real 1.3.0 host is exercised separately; this catches drift against installed host types.
export const piExtensionFactory: ExtensionFactory = goppiExtension
