import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { gzipSync } from "node:zlib"

import { installedDirHash, tarballDirHash } from "./package-dir-hash.mjs"

test("excludes top-level node_modules and includes nested ordinary files", async () => {
  const root = await mkdtemp(join(tmpdir(), "goppi-package-dir-hash-"))
  try {
    const archive = join(root, "package.tgz")
    const members = [
      { name: "package/", type: "5" },
      { name: "package/index.js", content: "export const answer = 42\n" },
      { name: "package/node_modules/", type: "5" },
      { name: "package/node_modules/dep.js", content: "top-level dependency\n" },
      { name: "package/dist/", type: "5" },
      { name: "package/dist/node_modules/", type: "5" },
      { name: "package/dist/node_modules/nested.js", content: "nested package file\n" },
    ]
    await writeTarball(archive, members)

    const expected = expectedDirHash([
      { name: "index.js", content: "export const answer = 42\n" },
      { name: "dist/node_modules/nested.js", content: "nested package file\n" },
    ])
    assert.equal(await tarballDirHash(archive), expected)

    const installed = join(root, "installed")
    await mkdir(join(installed, "node_modules"), { recursive: true })
    await mkdir(join(installed, "dist/node_modules"), { recursive: true })
    await writeFile(join(installed, "index.js"), "export const answer = 42\n")
    await writeFile(join(installed, "node_modules/dep.js"), "top-level dependency\n")
    await writeFile(join(installed, "dist/node_modules/nested.js"), "nested package file\n")
    assert.equal(await installedDirHash(installed), expected)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("validates every tar member before excluding top-level node_modules", async (suite) => {
  const cases = [
    {
      name: "member outside package prefix",
      member: { name: "outside.js", content: "x" },
      error: "TARBALL_MEMBER_OUTSIDE_PACKAGE",
    },
    {
      name: "path traversal",
      member: { name: "package/node_modules/../escape.js", content: "x" },
      error: "TARBALL_MEMBER_PATH_INVALID",
    },
    {
      name: "duplicate excluded member",
      members: [
        { name: "package/node_modules/dep.js", content: "first" },
        { name: "package/node_modules/dep.js", content: "second" },
      ],
      error: "TARBALL_MEMBER_DUPLICATE",
    },
    {
      name: "case-colliding excluded members",
      members: [
        { name: "package/node_modules/Dep.js", content: "first" },
        { name: "package/node_modules/dep.js", content: "second" },
      ],
      error: "TARBALL_MEMBER_CASE_COLLISION",
    },
    {
      name: "file-directory collision in excluded members",
      members: [
        { name: "package/node_modules/dep", content: "file" },
        { name: "package/node_modules/dep/child.js", content: "child" },
      ],
      error: "TARBALL_MEMBER_FILE_DIRECTORY_COLLISION",
    },
    {
      name: "symbolic link in excluded member tree",
      member: { name: "package/node_modules/dep", type: "2" },
      error: "TARBALL_MEMBER_TYPE_INVALID",
    },
    {
      name: "hard link in excluded member tree",
      member: { name: "package/node_modules/dep", type: "1" },
      error: "TARBALL_MEMBER_TYPE_INVALID",
    },
    {
      name: "special member in excluded member tree",
      member: { name: "package/node_modules/device", type: "3" },
      error: "TARBALL_MEMBER_TYPE_INVALID",
    },
    {
      name: "oversized excluded file",
      members: [
        { name: "package/index.js", content: "i" },
        { name: "package/node_modules/dep.js", content: "larger than budget" },
      ],
      limits: { maxBytes: 4 },
      error: "TARBALL_MEMBER_LIMIT_EXCEEDED",
    },
    {
      name: "too many excluded files",
      members: [
        { name: "package/index.js", content: "i" },
        { name: "package/node_modules/dep.js", content: "d" },
      ],
      limits: { maxFiles: 1 },
      error: "TARBALL_MEMBER_LIMIT_EXCEEDED",
    },
    {
      name: "truncated excluded member data",
      member: { name: "package/node_modules/dep.js", content: "x", size: 4096 },
      error: "TARBALL_MEMBER_SIZE_INVALID",
    },
  ]

  for (const item of cases) {
    await suite.test(item.name, async () => {
      const root = await mkdtemp(join(tmpdir(), "goppi-invalid-dir-hash-"))
      try {
        const archive = join(root, "package.tgz")
        await writeTarball(archive, item.members ?? [item.member])
        await assert.rejects(tarballDirHash(archive, item.limits), new RegExp(item.error))
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    })
  }
})

test("validates the resolved pax path rather than its short tar header name", async () => {
  const root = await mkdtemp(join(tmpdir(), "goppi-package-dir-hash-pax-"))
  try {
    const archive = join(root, "package.tgz")
    const nestedName = `dist/node_modules/${"nested-".repeat(20)}file.js`
    await writeTarball(archive, [
      {
        name: "package/PaxHeaders.0/file.js",
        type: "x",
        content: paxPathRecord(`package/${nestedName}`),
      },
      { name: "package/file.js", content: "nested source\n" },
    ])

    assert.equal(
      await tarballDirHash(archive),
      expectedDirHash([{ name: nestedName, content: "nested source\n" }]),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

async function writeTarball(path, members) {
  const chunks = []
  for (const member of members) {
    const bytes = Buffer.from(member.content ?? "")
    const header = tarHeader(member.name, member.type ?? "0", member.size ?? bytes.length)
    chunks.push(header, bytes)
    const padding = (512 - (bytes.length % 512)) % 512
    if (padding > 0) chunks.push(Buffer.alloc(padding))
  }
  chunks.push(Buffer.alloc(1024))
  await writeFile(path, gzipSync(Buffer.concat(chunks)))
}

function tarHeader(name, type, size) {
  const header = Buffer.alloc(512)
  writeString(header, 0, 100, name)
  writeOctal(header, 100, 8, 0o644)
  writeOctal(header, 108, 8, 0)
  writeOctal(header, 116, 8, 0)
  writeOctal(header, 124, 12, size)
  writeOctal(header, 136, 12, 0)
  header.fill(0x20, 148, 156)
  writeString(header, 156, 1, type)
  writeString(header, 257, 6, "ustar\0")
  writeString(header, 263, 2, "00")
  const checksum = header.reduce((sum, byte) => sum + byte, 0)
  writeString(header, 148, 8, `${checksum.toString(8).padStart(6, "0")}\0 `)
  return header
}

function writeString(buffer, offset, length, value) {
  const bytes = Buffer.from(value)
  if (bytes.length > length) throw new Error("tar fixture field is too long")
  bytes.copy(buffer, offset)
}

function writeOctal(buffer, offset, length, value) {
  writeString(buffer, offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`)
}

function paxPathRecord(path) {
  let length = Buffer.byteLength(`path=${path}\n`)
  while (true) {
    const record = `${length} path=${path}\n`
    const next = Buffer.byteLength(record)
    if (next === length) return record
    length = next
  }
}

function expectedDirHash(files) {
  const lines = files
    .map(({ name, content }) => `${createHash("sha256").update(content).digest("hex")}  ${name}\n`)
    .sort((left, right) =>
      Buffer.compare(Buffer.from(left.slice(66)), Buffer.from(right.slice(66))),
    )
  return createHash("sha256").update(lines.join("")).digest("hex")
}
