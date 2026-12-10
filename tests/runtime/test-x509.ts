import { generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto"

// Minimal DER (ITU-T X.690) writer for short-lived loopback test certificates (RFC 5280), so TLS
// tests need neither OpenSSL nor a committed private key. ECDSA P-256 with SHA-256 only.

export type TestCertificate = Readonly<{ certPem: string; keyPem: string }>
export type TestAuthority = TestCertificate & Readonly<{ issue(dnsName: string): TestCertificate }>

/** A fresh CA valid from one hour ago for one day, able to issue leaf certificates. */
export function createTestAuthority(commonName: string): TestAuthority {
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  const certPem = certificate({
    subject: commonName,
    issuer: commonName,
    publicKey: keys.publicKey,
    signingKey: keys.privateKey,
    dnsName: null,
  })
  return Object.freeze({
    certPem,
    keyPem: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    issue(dnsName: string): TestCertificate {
      const leaf = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
      return Object.freeze({
        certPem: certificate({
          subject: dnsName,
          issuer: commonName,
          publicKey: leaf.publicKey,
          signingKey: keys.privateKey,
          dnsName,
        }),
        keyPem: leaf.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      })
    },
  })
}

function certificate(
  input: Readonly<{
    subject: string
    issuer: string
    publicKey: KeyObject
    signingKey: KeyObject
    dnsName: string | null
  }>,
): string {
  const algorithm = sequence(objectId("1.2.840.10045.4.3.2"))
  const name = (commonName: string) =>
    sequence(set(sequence(objectId("2.5.4.3"), element(0x0c, Buffer.from(commonName, "utf8")))))
  const now = Date.now()
  const authority = input.dnsName === null
  const extensions = [
    extension("2.5.29.19", sequence(...(authority ? [element(0x01, Buffer.from([0xff]))] : []))),
    // keyCertSign and cRLSign for the authority, digitalSignature for a server.
    extension("2.5.29.15", element(0x03, Buffer.from(authority ? [1, 0x06] : [7, 0x80]))),
    ...(authority
      ? []
      : [
          extension(
            "2.5.29.17",
            sequence(element(0x82, Buffer.from(input.dnsName ?? "", "ascii"))),
          ),
        ]),
  ]
  const serial = randomBytes(8)
  // Positive with a nonzero first byte, so DER needs no leading zero (OpenSSL refuses padding).
  serial[0] = ((serial[0] ?? 0) & 0x7f) | 0x40
  const tbs = sequence(
    element(0xa0, integer(Buffer.from([2]))),
    integer(serial),
    algorithm,
    name(input.issuer),
    sequence(utcTime(now - 3_600_000), utcTime(now + 86_400_000)),
    name(input.subject),
    input.publicKey.export({ type: "spki", format: "der" }),
    element(0xa3, sequence(...extensions)),
  )
  const signature = sign("sha256", tbs, input.signingKey)
  const der = sequence(tbs, algorithm, element(0x03, Buffer.concat([Buffer.from([0]), signature])))
  const lines = der.toString("base64").match(/.{1,64}/gu) ?? []
  return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`
}

function extension(id: string, value: Buffer): Buffer {
  return sequence(objectId(id), element(0x01, Buffer.from([0xff])), element(0x04, value))
}

function element(tag: number, content: Buffer): Buffer {
  const length =
    content.byteLength < 0x80
      ? [content.byteLength]
      : content.byteLength < 0x100
        ? [0x81, content.byteLength]
        : [0x82, content.byteLength >> 8, content.byteLength & 0xff]
  return Buffer.concat([Buffer.from([tag, ...length]), content])
}

function sequence(...items: Buffer[]): Buffer {
  return element(0x30, Buffer.concat(items))
}

function set(...items: Buffer[]): Buffer {
  return element(0x31, Buffer.concat(items))
}

function integer(value: Buffer): Buffer {
  return element(0x02, (value[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), value]) : value)
}

function objectId(dotted: string): Buffer {
  const [first = 0, second = 0, ...rest] = dotted.split(".").map(Number)
  const bytes = [first * 40 + second]
  for (const arc of rest) {
    const encoded = [arc & 0x7f]
    for (let value = arc >> 7; value > 0; value >>= 7) encoded.unshift((value & 0x7f) | 0x80)
    bytes.push(...encoded)
  }
  return element(0x06, Buffer.from(bytes))
}

function utcTime(milliseconds: number): Buffer {
  const text = new Date(milliseconds).toISOString().replace(/[-:T]/gu, "").slice(2, 14)
  return element(0x17, Buffer.from(`${text}Z`, "ascii"))
}
