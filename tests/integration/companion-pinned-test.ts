import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"

/**
 * Probes a case's pinned test inside its verifier image without Goppi's canary or setup: the case's
 * parent tree with its pinned tests, its own `node_modules`, and one candidate `src/calc.js`.
 */
export function runPinnedTestWithoutVerifier(
  fixture: Readonly<{ verifier_image_repo_digest: string; case_id: string }>,
  source: Readonly<{ path: string; content: string }>,
): Readonly<{ count: number; status: number; messages: string[] }> {
  if (source.path !== "src/calc.js") throw new Error("synthetic source is missing")
  const program = [
    "const fs=require('node:fs'); const cp=require('node:child_process');",
    "const root='/cases/'+process.argv[1]; const work=fs.mkdtempSync('/tmp/goppi-zero-');",
    "fs.cpSync(root+'/parent/src',work+'/src',{recursive:true});",
    "fs.cpSync(root+'/parent/tests',work+'/tests',{recursive:true});",
    "fs.cpSync(root+'/verifier-tests/tests',work+'/tests',{recursive:true,force:true});",
    "for(const name of ['package.json','tsconfig.json']) fs.copyFileSync(root+'/parent/'+name,work+'/'+name);",
    "fs.symlinkSync(root+'/node_modules',work+'/node_modules');",
    "fs.writeFileSync(work+'/src/calc.js',process.argv[2]);",
    "const report=work+'/report.json';",
    "const result=cp.spawnSync(work+'/node_modules/.bin/vitest',['run','--maxWorkers=1','--reporter=json','--outputFile='+report,'tests/calc.test.js'],{cwd:work,env:{PATH:process.env.PATH,HOME:'/tmp',CI:'1'},stdio:'ignore',timeout:30000});",
    "if(result.error) throw result.error; if(result.signal!==null) throw new Error('vitest probe timed out');",
    "const record=JSON.parse(fs.readFileSync(report,'utf8'));",
    "process.stdout.write(JSON.stringify({count:record.numTotalTests,status:result.status,messages:record.testResults.map((entry)=>entry.message)}));",
  ].join("\n")
  const container = `goppi-zero-collection-${randomBytes(8).toString("hex")}`
  try {
    const output = execFileSync(
      "docker",
      [
        "run",
        "--rm",
        "--name",
        container,
        "--network",
        "none",
        "--read-only",
        "--user",
        "65532:65532",
        "--tmpfs",
        "/tmp:rw,nosuid,nodev,size=268435456",
        "--entrypoint",
        "/usr/local/bin/node",
        fixture.verifier_image_repo_digest,
        "-e",
        program,
        fixture.case_id,
        source.content,
      ],
      { encoding: "utf8", timeout: 60_000, maxBuffer: 1024 * 1024 },
    )
    return JSON.parse(output) as { count: number; status: number; messages: string[] }
  } finally {
    try {
      execFileSync("docker", ["rm", "--force", container], { stdio: "ignore", timeout: 10_000 })
    } catch {
      /* already removed by --rm */
    }
  }
}
