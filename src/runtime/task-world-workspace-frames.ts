import { createHash, type Hash } from "node:crypto"

import { exactUtf8 } from "../content-addressing/exact-utf8.js"
import { RELATIVE_PROJECT_PATH_MAX_LENGTH } from "../contracts/relative-project-path.js"
import type { TaskWorldObservedFile } from "./task-world-workspace-reader.js"
import {
  isGitAlias,
  isWorkspaceEntryPath,
  TASK_WORLD_WORKSPACE_HOLDER_MOUNT,
  TASK_WORLD_WORKSPACE_LIMITS,
  TASK_WORLD_WORKSPACE_RUNTIME_BYTES,
  taskWorldWorkspaceAliasKey,
} from "./task-world-workspace-volume.js"

// The internal frame stream between Goppi's two ends of a workspace volume: the host seeds the
// volume through one and the holder's collector reports it through the other. No tar: the pinned
// Node image need not have one, and the host parser then never interprets an archive format.
//
// A stream is a preamble line, entry frames, and an end line. Every line is one UTF-8 JSON object
// and a newline, at most `TASK_WORLD_WORKSPACE_FRAME_HEADER_BYTES` together:
//   {"frames":"goppi.task_world_workspace_frames.v1"}
//   {"type":"dir","path":P,"mode":M}
//   {"type":"file","path":P,"mode":M,"size":S}  followed by exactly S bytes
//   {"type":"refused","path":P,"kind":K}        an entry the collector withheld (collect only);
//                                               `unreadable` right after a file with the same path
//                                               marks that file's bytes as zero padding and is no
//                                               new entry, so the entry limit never hides it
//   {"type":"end","entries":N}                  N entry frames (no such note) came before it;
//                                               nothing follows
// Paths are relative with `/` separators and never name the root; modes are permission bits.

export const TASK_WORLD_WORKSPACE_FRAMES = "goppi.task_world_workspace_frames.v1"
/**
 * A 512-unit path is at most 3,072 bytes of JSON (`\uXXXX` for a control or lone surrogate, at
 * most 3 UTF-8 bytes otherwise per unit); the fixed fields add under 100. 4,096 bytes holds any
 * header the collector writes for an admissible-length path and bounds the host's line buffer.
 */
export const TASK_WORLD_WORKSPACE_FRAME_HEADER_BYTES = 4_096
const MAX_ENTRIES = TASK_WORLD_WORKSPACE_LIMITS.runtime.entries
/**
 * The most bytes a valid collection stream holds: the runtime content bytes plus one maximal line
 * for the preamble, each of the 10,000 entries and the end. The parser enforces each part itself;
 * this sum is the transport bound for the process that carries the stream.
 */
export const TASK_WORLD_WORKSPACE_STREAM_BYTES =
  TASK_WORLD_WORKSPACE_RUNTIME_BYTES + (MAX_ENTRIES + 2) * TASK_WORLD_WORKSPACE_FRAME_HEADER_BYTES

/** Entry kinds the collector reports without content; each refuses the collection. */
const COLLECTOR_REFUSALS = [
  "symlink",
  "fifo",
  "socket",
  "device",
  "hardlink",
  "unsupported_type",
  "name_not_utf8",
  "path_limit",
  "unreadable",
  "file_too_large",
  "content_limit",
] as const

export type TaskWorldWorkspaceCollectRefusal =
  /** The stream broke its contract; parsing stops. */
  | "frame_header_too_large"
  | "frame_malformed"
  | "frame_schema_unsupported"
  | "stream_truncated"
  | "trailing_bytes"
  | "entry_limit"
  /** An entry the host does not admit; parsing continues to report the rest. */
  | "path_unsupported"
  | "git_alias"
  | "path_collision"
  | "parent_missing"
  | "special_mode_bits"
  | (typeof COLLECTOR_REFUSALS)[number]

/** `path` is null when the reported path is not itself a supported path that is safe to show. */
export type TaskWorldWorkspaceRefusal = Readonly<{
  code: TaskWorldWorkspaceCollectRefusal
  path: string | null
}>

export type TaskWorldWorkspaceFrameEvent =
  | Readonly<{ kind: "directory"; path: string }>
  | Readonly<{ kind: "file_start"; path: string }>
  | Readonly<{ kind: "file_bytes"; bytes: Uint8Array }>
  | Readonly<{ kind: "file_end" }>

export type TaskWorldWorkspaceCollection =
  | Readonly<{
      kind: "accepted"
      directories: readonly string[]
      files: readonly TaskWorldObservedFile[]
      bytes: number
    }>
  | Readonly<{ kind: "refused"; refusals: readonly TaskWorldWorkspaceRefusal[] }>

export type TaskWorldWorkspaceFrameParser = Readonly<{
  /**
   * Consumes the next stream bytes. While no refusal has been seen, `sink` receives each admitted
   * directory and file in stream order, parents first. Answers false once the stream broke its
   * contract, after which nothing is read: the caller stops the producer.
   */
  push: (chunk: Uint8Array, sink: (event: TaskWorldWorkspaceFrameEvent) => void) => boolean
  /** The judgment after the producer ended; an unfinished stream is `stream_truncated`. */
  finish: () => TaskWorldWorkspaceCollection
}>

/**
 * The host side of a collection, which trusts nothing the container sends: every line, size,
 * path, mode and count is checked before a byte is admitted, within the runtime limits (10,000
 * entries, 128 MiB of content, each file at most that). An entry is refused for a path outside the
 * supported task-world grammar or a segment over 255 bytes, any segment that aliases `.git`
 * (including `.git` itself: a seeded workspace holds no Git metadata, so any is the candidate's),
 * two paths that a host file system folding case or Unicode normalization could merge, a parent
 * not admitted as a directory, setuid/setgid/sticky bits, or anything the collector withheld.
 * Names are kept byte-exact; normalization variants are refused only as collisions.
 */
export function createTaskWorldWorkspaceFrameParser(): TaskWorldWorkspaceFrameParser {
  const refusals: TaskWorldWorkspaceRefusal[] = []
  const directories: string[] = []
  const admittedDirectories = new Set<string>()
  const aliases = new Map<string, string>()
  const files: TaskWorldObservedFile[] = []
  let line: Buffer[] = []
  let lineBytes = 0
  let phase: "preamble" | "entries" | "ended" | "broken" = "preamble"
  let entries = 0
  let content = 0
  let current: { file: Omit<TaskWorldObservedFile, "sha256">; hash: Hash; left: number } | null =
    null
  let currentAdmitted = false
  /** The path of the file frame just completed, until the next line. */
  let previousFile: string | null = null

  const broken = (code: TaskWorldWorkspaceCollectRefusal): false => {
    refusals.push({ code, path: null })
    phase = "broken"
    return false
  }
  const refuse = (code: TaskWorldWorkspaceCollectRefusal, path: string): void => {
    refusals.push({ code, path: isWorkspaceEntryPath(path) ? path : null })
  }

  /** Judges one entry's path and mode; true when it is admitted. */
  const admit = (path: string, mode: number): boolean => {
    if (isGitAlias(path)) {
      refuse("git_alias", path)
      return false
    }
    if (!isWorkspaceEntryPath(path)) {
      refuse("path_unsupported", path)
      return false
    }
    const key = taskWorldWorkspaceAliasKey(path)
    if (aliases.has(key)) {
      refuse("path_collision", path)
      return false
    }
    aliases.set(key, path)
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : null
    if (parent !== null && !admittedDirectories.has(parent)) {
      refuse("parent_missing", path)
      return false
    }
    if ((mode & 0o7000) !== 0) {
      refuse("special_mode_bits", path)
      return false
    }
    return true
  }

  const header = (bytes: Buffer, sink: (event: TaskWorldWorkspaceFrameEvent) => void): boolean => {
    const text = exactUtf8(bytes)
    let value: unknown
    try {
      value = text === null ? undefined : JSON.parse(text)
    } catch {
      return broken("frame_malformed")
    }
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return broken("frame_malformed")
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).sort().join(",")
    if (phase === "preamble") {
      if (keys !== "frames") return broken("frame_malformed")
      if (record["frames"] !== TASK_WORLD_WORKSPACE_FRAMES)
        return broken("frame_schema_unsupported")
      phase = "entries"
      return true
    }
    const type = record["type"]
    if (type === "end") {
      if (keys !== "entries,type" || record["entries"] !== entries) return broken("frame_malformed")
      phase = "ended"
      return true
    }
    const path = record["path"]
    if (typeof path !== "string" || path.length > RELATIVE_PROJECT_PATH_MAX_LENGTH)
      return broken("frame_malformed")
    const failedFile = previousFile
    previousFile = null
    // The collector's note that the file just sent failed to read: that file's refusal, no entry.
    if (type === "refused" && record["kind"] === "unreadable" && path === failedFile) {
      if (keys !== "kind,path,type") return broken("frame_malformed")
      refuse("unreadable", path)
      return true
    }
    entries += 1
    if (entries > MAX_ENTRIES) return broken("entry_limit")
    if (type === "refused") {
      const kind = record["kind"]
      if (keys !== "kind,path,type" || !(COLLECTOR_REFUSALS as readonly unknown[]).includes(kind))
        return broken("frame_malformed")
      refuse(kind as TaskWorldWorkspaceCollectRefusal, path)
      return true
    }
    const mode = record["mode"]
    if (!Number.isSafeInteger(mode) || (mode as number) < 0 || (mode as number) > 0o7777)
      return broken("frame_malformed")
    if (type === "dir") {
      if (keys !== "mode,path,type") return broken("frame_malformed")
      if (admit(path, mode as number)) {
        admittedDirectories.add(path)
        directories.push(path)
        if (refusals.length === 0) sink({ kind: "directory", path })
      }
      return true
    }
    const size = record["size"]
    if (type !== "file" || keys !== "mode,path,size,type" || !Number.isSafeInteger(size))
      return broken("frame_malformed")
    const length = size as number
    if (length < 0) return broken("frame_malformed")
    // The collector withholds these as refusals; a header that claims them broke the contract.
    if (length > TASK_WORLD_WORKSPACE_RUNTIME_BYTES) return broken("file_too_large")
    content += length
    if (content > TASK_WORLD_WORKSPACE_RUNTIME_BYTES) return broken("content_limit")
    previousFile = path
    currentAdmitted = admit(path, mode as number)
    current = {
      file: {
        path,
        mode: ((mode as number) & 0o111) === 0 ? "100644" : "100755",
        size_bytes: length,
      },
      hash: createHash("sha256"),
      left: length,
    }
    if (currentAdmitted && refusals.length === 0) sink({ kind: "file_start", path })
    if (length === 0) endFile(sink)
    return true
  }

  const endFile = (sink: (event: TaskWorldWorkspaceFrameEvent) => void): void => {
    if (current === null) return
    if (currentAdmitted) {
      files.push({ ...current.file, sha256: `sha256:${current.hash.digest("hex")}` })
      if (refusals.length === 0) sink({ kind: "file_end" })
    }
    current = null
  }

  const push = (
    chunk: Uint8Array,
    sink: (event: TaskWorldWorkspaceFrameEvent) => void,
  ): boolean => {
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    let offset = 0
    while (offset < bytes.byteLength) {
      if (phase === "broken") return false
      if (phase === "ended") return broken("trailing_bytes")
      if (current !== null) {
        const take = Math.min(current.left, bytes.byteLength - offset)
        const part = bytes.subarray(offset, offset + take)
        offset += take
        current.left -= take
        if (currentAdmitted) {
          current.hash.update(part)
          if (refusals.length === 0) sink({ kind: "file_bytes", bytes: part })
        }
        if (current.left === 0) endFile(sink)
        continue
      }
      const newline = bytes.indexOf(0x0a, offset)
      const end = newline === -1 ? bytes.byteLength : newline
      lineBytes += end - offset
      // The newline counts toward the line's limit.
      if (lineBytes + 1 > TASK_WORLD_WORKSPACE_FRAME_HEADER_BYTES)
        return broken("frame_header_too_large")
      line.push(bytes.subarray(offset, end))
      offset = end
      if (newline === -1) break
      offset += 1
      const text = Buffer.concat(line, lineBytes)
      line = []
      lineBytes = 0
      if (!header(text, sink)) return false
    }
    return phase !== "broken"
  }

  const finish = (): TaskWorldWorkspaceCollection => {
    if (phase !== "ended" && phase !== "broken") broken("stream_truncated")
    if (refusals.length > 0) return { kind: "refused", refusals: [...refusals] }
    return { kind: "accepted", directories: [...directories], files: [...files], bytes: content }
  }

  return { push, finish }
}

/** One frame line as the host writes it to seed a volume. */
export function taskWorldWorkspaceFrameLine(
  value:
    | Readonly<{ frames: typeof TASK_WORLD_WORKSPACE_FRAMES }>
    | Readonly<{ type: "dir"; path: string; mode: number }>
    | Readonly<{ type: "file"; path: string; mode: number; size: number }>
    | Readonly<{ type: "end"; entries: number }>,
): Buffer {
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`, "utf8")
  if (bytes.byteLength > TASK_WORLD_WORKSPACE_FRAME_HEADER_BYTES)
    throw new TypeError("TASK_WORLD_WORKSPACE_FRAME_TOO_LARGE")
  return bytes
}

// Both programs write stdout with blocking `fs.writeSync` and never touch `process.stdout`, which
// would make the pipe non-blocking; an EAGAIN from a pipe that already is one waits 5 ms and retries.
// Each also checks a deadline between steps; a write blocked on a pipe nobody reads never returns
// to the check, so the deadline narrows but does not close an exec left running in the holder.
const PROGRAM_OUTPUT = `function due(){if(Date.now()>DEADLINE)process.exit(124)}const pause=new Int32Array(new SharedArrayBuffer(4));function out(b){let o=0;while(o<b.length){try{o+=fs.writeSync(1,b,o,b.length-o)}catch(e){if(e.code!=="EAGAIN")throw e;due();Atomics.wait(pause,0,0,5)}}}function line(v){out(Buffer.from(JSON.stringify(v)+"\\n","utf8"))}`

function programConstants(root: string, deadlineMs: number): string {
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1)
    throw new TypeError("TASK_WORLD_WORKSPACE_DEADLINE_INVALID")
  return `const fs=require("node:fs");const{isUtf8}=require("node:buffer");const C=fs.constants;const DEADLINE=Date.now()+${deadlineMs};const ROOT=${JSON.stringify(root)};const SCHEMA=${JSON.stringify(TASK_WORLD_WORKSPACE_FRAMES)};const MAX_HEADER=${TASK_WORLD_WORKSPACE_FRAME_HEADER_BYTES};const MAX_ENTRIES=${MAX_ENTRIES};const MAX_CONTENT=${TASK_WORLD_WORKSPACE_RUNTIME_BYTES};const MAX_PATH=${RELATIVE_PROJECT_PATH_MAX_LENGTH};`
}

/**
 * The collector, run in the holder as the candidate UID after the candidate stopped. It walks the
 * volume with `lstat` in byte order of names, never follows a link, streams only single-link
 * regular files and directories, and reports every other entry as a refusal without its bytes: a
 * link or special file, a name that is not UTF-8 (by its directory, since the name has no text),
 * an over-long path, content beyond the limits, and any entry it cannot list, stat, open or read
 * (`unreadable`, as for a directory the candidate made 0400). A file that fails after its header
 * is padded with zeros to its size, so the stream stays framed, and then refused by a note that
 * counts as no new entry. Only the
 * collector's own output failing, its deadline or the entry limit end it early; it stops after the
 * first entry beyond that limit, so its output stays within the stream bound. `root` exists for
 * tests that run it against a host directory.
 */
export function taskWorldWorkspaceCollectSource(
  deadlineMs: number,
  root: string = TASK_WORLD_WORKSPACE_HOLDER_MOUNT,
): string {
  return `"use strict";${programConstants(root, deadlineMs)}${PROGRAM_OUTPUT}
let entries=0,content=0;
function entry(v){due();entries+=1;line(v);if(entries>MAX_ENTRIES)process.exit(3)}
function refuse(path,kind){entry({type:"refused",path:path.slice(0,MAX_PATH),kind})}
function close(fd){try{fs.closeSync(fd)}catch{}}
function file(abs,path,st,mode){
if(st.nlink!==1n)return refuse(path,"hardlink");
if(st.size>BigInt(MAX_CONTENT))return refuse(path,"file_too_large");
const size=Number(st.size);if(content+size>MAX_CONTENT)return refuse(path,"content_limit");
let fd;try{fd=fs.openSync(abs,C.O_RDONLY|C.O_NOFOLLOW|C.O_NONBLOCK);const now=fs.fstatSync(fd,{bigint:true});if(!now.isFile()||now.ino!==st.ino||now.size!==st.size)throw new Error("changed")}catch{if(fd!==undefined)close(fd);return refuse(path,"unreadable")}
content+=size;entry({type:"file",path,mode,size});
const buf=Buffer.allocUnsafe(65536);let done=0,failed=false;
while(done<size){due();let n=0;if(!failed){try{n=fs.readSync(fd,buf,0,Math.min(buf.length,size-done),done)}catch{}if(n===0)failed=true}
if(failed){n=Math.min(buf.length,size-done);buf.fill(0,0,n)}out(buf.subarray(0,n));done+=n}
close(fd);if(failed){due();line({type:"refused",path,kind:"unreadable"})}}
function walk(abs,rel){
let names;try{names=fs.readdirSync(abs,{encoding:"buffer"})}catch{return refuse(rel,"unreadable")}
names.sort(Buffer.compare);
for(const raw of names){
if(!isUtf8(raw)){refuse(rel,"name_not_utf8");continue}const name=raw.toString();
const path=rel===""?name:rel+"/"+name;if(path.length>MAX_PATH){refuse(path,"path_limit");continue}
const child=abs+"/"+name;let st;try{st=fs.lstatSync(child,{bigint:true})}catch{refuse(path,"unreadable");continue}
const mode=Number(st.mode&0o7777n);
if(st.isSymbolicLink())refuse(path,"symlink");
else if(st.isDirectory()){entry({type:"dir",path,mode});walk(child,path)}
else if(st.isFile())file(child,path,st,mode);
else refuse(path,st.isFIFO()?"fifo":st.isSocket()?"socket":st.isBlockDevice()||st.isCharacterDevice()?"device":"unsupported_type")}}
line({frames:SCHEMA});walk(ROOT,"");line({type:"end",entries});
`
}

/**
 * The seeder, run in the holder as the candidate UID before the candidate starts. It refuses a
 * volume that already holds an entry, then creates each directory and file the host's frames name
 * exclusively (`O_EXCL|O_NOFOLLOW`) with the frame's mode, and prints one JSON result line: `ok`,
 * or a lower-case `code` (a frame error, `volume_not_empty`, or a system errno such as `enospc`).
 * It trusts its own host but still refuses a path that could leave the volume. A failed seed may
 * leave entries behind, and the seeder refuses a non-empty volume, so the volume is recreated.
 */
export function taskWorldWorkspaceSeedSource(
  deadlineMs: number,
  root: string = TASK_WORLD_WORKSPACE_HOLDER_MOUNT,
): string {
  return `"use strict";${programConstants(root, deadlineMs)}${PROGRAM_OUTPUT}
function fail(code){line({ok:false,code});process.exit(1)}
process.on("uncaughtException",(e)=>fail(typeof e?.code==="string"&&/^E[A-Z]{1,15}$/.test(e.code)?e.code.toLowerCase():"unexpected"));
setTimeout(()=>fail("deadline"),Math.max(1,DEADLINE-Date.now())).unref();
if(fs.readdirSync(ROOT).length!==0)fail("volume_not_empty");
let parts=[],partBytes=0,phase="preamble",entries=0,file=null;
function safe(p){return typeof p==="string"&&p.length>0&&p.length<=MAX_PATH&&!p.includes("\\0")&&!p.startsWith("/")&&p.split("/").every((s)=>s!==""&&s!=="."&&s!=="..")}
function mode(m){return Number.isInteger(m)&&m>=0&&m<=0o777}
function header(text){
let v;try{v=JSON.parse(text)}catch{fail("frame_malformed")}
if(v===null||typeof v!=="object")fail("frame_malformed");
if(phase==="preamble"){if(v.frames!==SCHEMA)fail("frame_schema_unsupported");phase="entries";return}
if(v.type==="end"){if(v.entries!==entries)fail("frame_malformed");phase="ended";return}
if(!safe(v.path)||!mode(v.mode))fail("frame_malformed");
entries+=1;const target=ROOT+"/"+v.path;
if(v.type==="dir"){fs.mkdirSync(target,{mode:v.mode});fs.chmodSync(target,v.mode);return}
if(v.type!=="file"||!Number.isSafeInteger(v.size)||v.size<0)fail("frame_malformed");
const fd=fs.openSync(target,C.O_WRONLY|C.O_CREAT|C.O_EXCL|C.O_NOFOLLOW,v.mode);fs.fchmodSync(fd,v.mode);
if(v.size===0)fs.closeSync(fd);else file={fd,left:v.size}}
process.stdin.on("data",(chunk)=>{let o=0;while(o<chunk.length){
if(phase==="ended")fail("trailing_bytes");
if(file!==null){const n=Math.min(file.left,chunk.length-o);let w=0;while(w<n)w+=fs.writeSync(file.fd,chunk,o+w,n-w);o+=n;file.left-=n;if(file.left===0){fs.closeSync(file.fd);file=null}continue}
const nl=chunk.indexOf(10,o);const end=nl===-1?chunk.length:nl;partBytes+=end-o;if(partBytes+1>MAX_HEADER)fail("frame_header_too_large");
parts.push(chunk.subarray(o,end));o=end;if(nl===-1)break;o+=1;const bytes=Buffer.concat(parts);parts=[];partBytes=0;if(!isUtf8(bytes))fail("frame_malformed");header(bytes.toString())}});
process.stdin.on("end",()=>{if(phase!=="ended"||file!==null||partBytes>0)fail("stream_truncated");line({ok:true,entries})});
`
}
