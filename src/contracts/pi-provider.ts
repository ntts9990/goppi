/** The only live GLM coding-plan endpoint admitted by Goppi. */
export const GLM_CODING_PLAN_URL = "https://api.z.ai/api/coding/paas/v4" as const

const chatCompletions = new URL(`${GLM_CODING_PLAN_URL}/chat/completions`)
if (
  chatCompletions.protocol !== "https:" ||
  chatCompletions.port !== "" ||
  chatCompletions.search !== ""
)
  throw new TypeError("GLM_CODING_PLAN_URL_INVALID")

/** TLS authority and request path of the coding-plan chat-completions endpoint. */
export const GLM_CODING_PLAN_CHAT_COMPLETIONS = Object.freeze({
  host: chatCompletions.hostname,
  port: 443,
  path: chatCompletions.pathname,
})

/** The environment name of the Z.ai credential that only a gateway may hold. */
export const GLM_CODING_PLAN_CREDENTIAL_NAME = "ZAI_API_KEY" as const
