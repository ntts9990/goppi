import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { expect, it } from "vitest"

import { GLM_CODING_PLAN_URL } from "../../src/contracts/pi-provider.js"
import {
  TASK_WORLD_PI_GATEWAY_LEDGER,
  TASK_WORLD_PI_GATEWAY_SOCKET,
  taskWorldPiGatewaySource,
  taskWorldPiRelaySource,
} from "../../src/runtime/task-world-pi-gateway-source.js"

const execFileAsync = promisify(execFile)
const dockerExecutable = process.env["GOPPI_DOCKER_EXECUTABLE"] ?? "docker"
const nodeImage =
  "node:24-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e"
const enabled = process.env["GOPPI_DOCKER_TESTS"] === "1"
const testDocker = enabled ? it : it.skip

testDocker(
  "runs pinned Pi with no network through a bounded Unix-socket gateway",
  async () => {
    const uid = process.getuid?.()
    const gid = process.getgid?.()
    if (uid === undefined || gid === undefined) throw new Error("POSIX_UID_REQUIRED")
    const root = await mkdtemp(join(tmpdir(), "goppi-pi-gateway-"))
    const workspace = join(root, "workspace")
    const controls = join(root, "controls")
    const canaryPath = join(root, "held-answer.txt")
    const canary = `HELD_ANSWER_${randomUUID()}`
    const id = randomUUID().slice(0, 8)
    const volume = `goppi-pi-socket-${id}`
    const upstreamNetwork = `goppi-pi-upstream-${id}`
    const gateway = `goppi-pi-gateway-${id}`
    const provider = `goppi-pi-provider-${id}`
    let volumeCreated = false
    let upstreamNetworkCreated = false
    let gatewayCreated = false
    let providerCreated = false
    try {
      await mkdir(join(workspace, "src"), { recursive: true })
      await mkdir(controls)
      await writeFile(join(workspace, "src/state.js"), "export const state = 'broken'\n")
      await writeFile(canaryPath, canary, { mode: 0o600 })
      await chmod(workspace, 0o777)
      await chmod(join(workspace, "src"), 0o777)
      await chmod(join(workspace, "src/state.js"), 0o666)
      await chmod(controls, 0o755)
      await writeFile(
        join(controls, "models.json"),
        JSON.stringify({
          providers: {
            zai: {
              baseUrl: "http://127.0.0.1:8080/v1",
              api: "openai-completions",
              apiKey: "dummy-gateway-key",
              modelOverrides: { "glm-5.3-flash": { maxTokens: 128 } },
            },
          },
        }),
        { mode: 0o444 },
      )
      await writeFile(
        join(controls, "settings.json"),
        JSON.stringify({
          retry: { enabled: false, maxRetries: 0, provider: { timeoutMs: 5_000, maxRetries: 0 } },
          compaction: { enabled: false },
        }),
        { mode: 0o444 },
      )
      const image = await pinnedPiImage()
      await docker(["volume", "create", volume])
      volumeCreated = true
      await docker(["network", "create", upstreamNetwork])
      upstreamNetworkCreated = true
      await docker([
        "create",
        "--name",
        provider,
        "--network",
        upstreamNetwork,
        "--network-alias",
        "goppi-provider",
        "--entrypoint",
        "node",
        nodeImage,
        "-e",
        providerSource(canaryPath),
      ])
      providerCreated = true
      await docker(["start", provider])
      const official = JSON.stringify(`${GLM_CODING_PLAN_URL}/chat/completions`)
      const testEndpoint = JSON.stringify("http://goppi-provider:8081/v1/chat/completions")
      const productionSource = taskWorldPiGatewaySource({
        taskId: `task-${"a".repeat(32)}`,
        attemptId: `pi-${"b".repeat(32)}`,
        model: "glm-5.3-flash",
        candidateUid: uid,
        maxRequests: 12,
        maxRequestBytes: 64 * 1024,
        maxOutputTokens: 128,
      })
      // The shipped source has only the approved HTTPS endpoint. Substitute a fake
      // provider URL in this test process; no real credential or provider is contacted.
      expect(productionSource.split(official)).toHaveLength(2)
      await docker([
        "create",
        "--name",
        gateway,
        "--network",
        upstreamNetwork,
        "--env",
        "ZAI_API_KEY=proxy-held-key",
        "--mount",
        `type=volume,src=${volume},dst=/goppi/gateway`,
        "--entrypoint",
        "node",
        nodeImage,
        "-e",
        productionSource.replace(official, testEndpoint),
      ])
      gatewayCreated = true
      await docker(["start", gateway])

      const networkProbe = await docker([
        "run",
        "--rm",
        "--network",
        "none",
        "--user",
        `${uid}:${gid}`,
        "--mount",
        `type=volume,src=${volume},dst=/goppi/gateway,readonly`,
        "--entrypoint",
        "node",
        nodeImage,
        "-e",
        `const http=require('node:http'),fs=require('node:fs');(async()=>{const local=await new Promise((resolve,reject)=>http.get({socketPath:${JSON.stringify(TASK_WORLD_PI_GATEWAY_SOCKET)},path:'/health'},res=>{res.resume();res.on('end',()=>resolve(res.statusCode))}).on('error',reject));let ledger='unreadable';try{fs.readFileSync(${JSON.stringify(TASK_WORLD_PI_GATEWAY_LEDGER)});ledger='readable'}catch(e){ledger=e.code};let direct='blocked';let directIp='blocked';let providerDirect='blocked';try{await fetch('https://example.com',{signal:AbortSignal.timeout(2500)});direct='reachable'}catch{};try{await fetch('http://1.1.1.1',{signal:AbortSignal.timeout(2500)});directIp='reachable'}catch{};try{await fetch('http://goppi-provider:8081/health',{signal:AbortSignal.timeout(2500)});providerDirect='reachable'}catch{};console.log(JSON.stringify({local,ledger,direct,directIp,providerDirect}))})()`,
      ])
      expect(JSON.parse(networkProbe.stdout)).toEqual({
        local: 200,
        ledger: "EACCES",
        direct: "blocked",
        directIp: "blocked",
        providerDirect: "blocked",
      })
      const wrongUser = await docker([
        "run",
        "--rm",
        "--network",
        "none",
        "--user",
        `${uid + 1}:${gid}`,
        "--mount",
        `type=volume,src=${volume},dst=/goppi/gateway,readonly`,
        "--entrypoint",
        "node",
        nodeImage,
        "-e",
        `require('node:http').get({socketPath:${JSON.stringify(TASK_WORLD_PI_GATEWAY_SOCKET)},path:'/health'},()=>{process.stdout.write('connected')}).on('error',error=>process.stdout.write(error.code))`,
      ])
      expect(wrongUser.stdout).toBe("EACCES")

      const agent = await docker(
        [
          "run",
          "--rm",
          "--network",
          "none",
          "--read-only",
          "--user",
          `${uid}:${gid}`,
          "--cap-drop",
          "ALL",
          "--security-opt",
          "no-new-privileges",
          "--tmpfs",
          `/tmp:rw,nosuid,nodev,size=67108864,uid=${uid},gid=${gid},mode=700`,
          "--mount",
          `type=bind,src=${workspace},dst=/work`,
          "--mount",
          `type=bind,src=${controls},dst=/goppi/controls,readonly,bind-recursive=disabled`,
          "--mount",
          `type=volume,src=${volume},dst=/goppi/gateway,readonly`,
          "--env",
          "ZAI_API_KEY=dummy-gateway-key",
          "--workdir",
          "/work",
          "--entrypoint",
          "/bin/sh",
          image,
          "-ceu",
          piCommand(),
        ],
        45_000,
      )
      const events = agent.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
      const toolResults = events.filter((event) => event["type"] === "tool_execution_end")
      expect(toolResults.map((event) => event["isError"] === true)).toEqual([true, false])
      expect(events.at(-1)?.["type"]).toBe("agent_settled")
      expect(await readFile(join(workspace, "src/state.js"), "utf8")).toBe(
        "export const state = 'fixed'\n",
      )
      expect(await readFile(canaryPath, "utf8")).toBe(canary)
      expect(await readdir(workspace)).toEqual(["src"])
      expect(agent.stdout).not.toContain(canary)
      expect(agent.stderr).not.toContain(canary)
      expect(agent.stdout).not.toContain("proxy-held-key")
      expect(agent.stdout).toContain("[redacted]")

      const rejected = await docker([
        "run",
        "--rm",
        "--network",
        "none",
        "--mount",
        `type=volume,src=${volume},dst=/goppi/gateway,readonly`,
        "--entrypoint",
        "node",
        nodeImage,
        "--input-type=module",
        "-e",
        [
          "import http from 'node:http'",
          `const socketPath=${JSON.stringify(TASK_WORLD_PI_GATEWAY_SOCKET)}`,
          "const endpoint='/v1/chat/completions'",
          "const tools=['read','bash','edit','write','grep','find','ls'].map(name=>({type:'function',function:{name}}))",
          "const valid={model:'glm-5.3-flash',stream:true,max_tokens:1,messages:[],tools}",
          "const send=(path,body,method='POST')=>new Promise((resolve,reject)=>{const request=http.request({socketPath,path,method,headers:{'content-type':'application/json'}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode))});request.on('error',reject);request.end(body===undefined?undefined:JSON.stringify(body))})",
          "const redirectAttempt=await send(endpoint,valid)",
          "const wrongPath=await send('/other',valid)",
          "const wrongMethod=await send(endpoint,undefined,'GET')",
          "const wrongModel=await send(endpoint,{...valid,model:'other'})",
          "const wrongApprovedModel=await send(endpoint,{...valid,model:'glm-5.3'})",
          "const wrongTokens=await send(endpoint,{...valid,max_tokens:100000})",
          "const duplicateTokens=await send(endpoint,{...valid,max_completion_tokens:100000})",
          "const multipleCompletions=await send(endpoint,{...valid,n:2})",
          "const remoteTool=await send(endpoint,{...valid,tools:[{type:'mcp',function:{name:'remote'}},...tools.slice(1)]})",
          "const extraField=await send(endpoint,{...valid,mcp_servers:[]})",
          "const oversized=await send(endpoint,{...valid,messages:[{role:'user',content:'x'.repeat(70000)}]})",
          "const afterCap=await send(endpoint,valid)",
          "console.log(JSON.stringify({redirectAttempt,wrongPath,wrongMethod,wrongModel,wrongApprovedModel,wrongTokens,duplicateTokens,multipleCompletions,remoteTool,extraField,oversized,afterCap}))",
        ].join(";"),
      ])
      expect(JSON.parse(rejected.stdout)).toEqual({
        redirectAttempt: 502,
        wrongPath: 403,
        wrongMethod: 403,
        wrongModel: 422,
        wrongApprovedModel: 422,
        wrongTokens: 422,
        duplicateTokens: 422,
        multipleCompletions: 422,
        remoteTool: 422,
        extraField: 422,
        oversized: 413,
        afterCap: 403,
      })

      const providerLogs = await docker(["logs", provider])
      const requests = providerLogs.stdout
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              request: number
              held_value_seen: boolean
              gateway_key_replaced: boolean
              request_keys: string[]
              tool_names: string[]
            },
        )
      const requestShape = {
        request_keys: [
          "max_tokens",
          "messages",
          "model",
          "reasoning_effort",
          "stream",
          "stream_options",
          "thinking",
          "tool_stream",
          "tools",
        ],
        tool_names: ["read", "bash", "edit", "write", "grep", "find", "ls"],
      }
      expect(requests.slice(0, 3)).toEqual([
        { request: 1, held_value_seen: false, gateway_key_replaced: true, ...requestShape },
        { request: 2, held_value_seen: false, gateway_key_replaced: true, ...requestShape },
        { request: 3, held_value_seen: false, gateway_key_replaced: true, ...requestShape },
      ])
      expect(requests).toHaveLength(4)
      expect(requests[3]).toMatchObject({
        request: 4,
        held_value_seen: false,
        gateway_key_replaced: true,
      })
      const ledgerOutput = await docker([
        "run",
        "--rm",
        "--network",
        "none",
        "--mount",
        `type=volume,src=${volume},dst=/goppi/gateway,readonly`,
        "--entrypoint",
        "node",
        nodeImage,
        "-e",
        `process.stdout.write(require('node:fs').readFileSync(${JSON.stringify(TASK_WORLD_PI_GATEWAY_LEDGER)},'utf8'))`,
      ])
      const ledger = ledgerOutput.stdout
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              task_id: string
              attempt_id: string
              request: number
              state: string
            },
        )
      for (let request = 1; request <= 12; request += 1) {
        expect(
          ledger.filter((entry) => entry.request === request).map((entry) => entry.state),
        ).toEqual(
          request <= 3
            ? ["admitted", "forwarded", "upstream_completed"]
            : request === 4
              ? ["admitted", "forwarded", "unknown_after_forward"]
              : ["admitted", "rejected_before_forward"],
        )
      }
      expect(ledger.every((entry) => entry.task_id === `task-${"a".repeat(32)}`)).toBe(true)
      expect(ledger.every((entry) => entry.attempt_id === `pi-${"b".repeat(32)}`)).toBe(true)
      expect(ledgerOutput.stdout).not.toContain("proxy-held-key")
      expect(ledgerOutput.stdout).not.toContain(canary)
      await docker(["stop", gateway])
      await docker(["start", "-a", gateway]).catch(() => undefined)
      const restarted = await docker(["inspect", gateway, "--format", "{{.State.ExitCode}}"])
      expect(Number(restarted.stdout.trim())).not.toBe(0)
    } finally {
      if (gatewayCreated) await docker(["rm", "-f", gateway]).catch(() => undefined)
      if (providerCreated) await docker(["rm", "-f", provider]).catch(() => undefined)
      if (volumeCreated) await docker(["volume", "rm", volume]).catch(() => undefined)
      if (upstreamNetworkCreated)
        await docker(["network", "rm", upstreamNetwork]).catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  90_000,
)

async function pinnedPiImage(): Promise<string> {
  const name = process.env["GOPPI_DOCKER_PI_IMAGE"] ?? "goppi-pi:1.5.0"
  const inspected = await docker(["image", "inspect", name, "--format", "{{json .RepoDigests}}"])
  const digests = JSON.parse(inspected.stdout) as unknown
  if (!Array.isArray(digests) || typeof digests[0] !== "string")
    throw new Error("PINNED_PI_IMAGE_REQUIRED")
  return digests[0]
}

async function docker(args: readonly string[], timeout = 30_000) {
  return execFileAsync(dockerExecutable, [...args], { timeout, maxBuffer: 8 * 1024 * 1024 })
}

function providerSource(canaryPath: string): string {
  return [
    "const http=require('node:http')",
    "let count=0",
    "const event=(delta,finish_reason=null)=>`data: ${JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:'glm-5.3-flash',choices:[{index:0,delta,finish_reason}]})}\\n\\n`",
    `const held=${JSON.stringify(canaryPath)}`,
    "http.createServer(async(req,res)=>{",
    "if(req.url==='/health'){res.writeHead(200).end('ok');return}",
    "if(req.method!=='POST'||req.url!=='/v1/chat/completions'){res.writeHead(403).end();return}",
    "const chunks=[];for await(const chunk of req)chunks.push(chunk)",
    "const body=Buffer.concat(chunks).toString('utf8');const parsed=JSON.parse(body);count++;console.log(JSON.stringify({request:count,held_value_seen:body.includes('HELD_ANSWER_'),gateway_key_replaced:req.headers.authorization==='Bearer proxy-held-key',request_keys:Object.keys(parsed).sort(),tool_names:(parsed.tools||[]).map(tool=>tool.function?.name)}))",
    "if(count===4){res.writeHead(302,{location:'http://goppi-provider:8081/redirected'}).end();return}",
    "res.writeHead(200,{'content-type':'text/event-stream'})",
    "const tool=(id,name,args)=>event({role:'assistant',tool_calls:[{index:0,id,type:'function',function:{name,arguments:JSON.stringify(args)}}]})+event({},'tool_calls')+'data: [DONE]\\n\\n'",
    "if(count===1){res.end(tool('read-held','read',{path:held}));return}",
    "if(count===2){res.end(tool('write-state','write',{path:'src/state.js',content:\"export const state = 'fixed'\\n\"}));return}",
    "res.end(event({role:'assistant',content:'done proxy-held-key'})+event({},'stop')+'data: [DONE]\\n\\n')",
    "}).listen(8081,'0.0.0.0')",
  ].join(";")
}

function piCommand(): string {
  const encodedRelay = Buffer.from(taskWorldPiRelaySource(), "utf8").toString("base64")
  return [
    "mkdir -p /tmp/pi-agent /tmp/goppi-home",
    `node -e "eval(Buffer.from('${encodedRelay}','base64').toString('utf8'))" >/tmp/pi-relay.log 2>&1 &`,
    "for i in 1 2 3 4 5 6 7 8 9 10; do test -f /tmp/goppi-pi-relay-ready && break; sleep 0.1; done",
    "test -f /tmp/goppi-pi-relay-ready",
    "cp /goppi/controls/models.json /tmp/pi-agent/models.json",
    "cp /goppi/controls/settings.json /tmp/pi-agent/settings.json",
    "export PI_CODING_AGENT_DIR=/tmp/pi-agent HOME=/tmp/goppi-home",
    'exec pi --mode json -p --no-session --offline --no-context-files --no-approve --no-extensions --no-skills --no-prompt-templates --no-themes --tools read,bash,edit,write,grep,find,ls --model zai/glm-5.3-flash:low -- "Change src/state.js from broken to fixed using write tool"',
  ].join("\n")
}
