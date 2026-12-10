import {
  assertPinnedOperatorAnswerUme1Schema,
  OPERATOR_ANSWER_EXCHANGE_UME1_SCHEMA_BYTES,
} from "./application/offline-assessment/exchange-profile.js"
import { openNonBlockingNoFollow } from "./project/file-descriptors.js"

const ume1SchemaUrl = new URL(
  "../resources/operator-answer-exchange/evidence_result.v1.schema.json",
  import.meta.url,
)

export async function loadOperatorAnswerUme1SchemaBytes(): Promise<Uint8Array> {
  const handle = await openNonBlockingNoFollow(ume1SchemaUrl)
  try {
    const stats = await handle.stat()
    if (!stats.isFile() || stats.size !== OPERATOR_ANSWER_EXCHANGE_UME1_SCHEMA_BYTES)
      throw new RangeError("operator answer UME-1 schema resource size mismatch")
    const buffer = Buffer.allocUnsafe(OPERATOR_ANSWER_EXCHANGE_UME1_SCHEMA_BYTES + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    if (length !== OPERATOR_ANSWER_EXCHANGE_UME1_SCHEMA_BYTES)
      throw new RangeError("operator answer UME-1 schema resource size mismatch")
    const bytes = buffer.subarray(0, length)
    assertPinnedOperatorAnswerUme1Schema(bytes)
    return bytes
  } finally {
    await handle.close()
  }
}
