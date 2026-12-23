const endpoint = "https://models.example.com/v1"
const target = "http://127.0.0.1:58613/v1"
const send = globalThis.fetch
globalThis.fetch = (request, init) => {
  const url = typeof request === "string" ? request : request instanceof URL ? request.href : request.url
  if (!url.startsWith(endpoint + "/")) throw new Error("FAKE_PROVIDER_REMOTE_REQUEST_BLOCKED")
  return send(target + url.slice(endpoint.length), init)
}
export default function () {}
