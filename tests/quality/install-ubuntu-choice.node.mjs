// The choice scripts/install-ubuntu.sh gives between goppi, eosa and both. Each test runs the whole
// script in a new home directory against fake commands: no network, no package manager and no real
// sudo, uv, Python, npm, goppi or eosa.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { after, test } from "node:test"

import { EOSA_PIN } from "../../scripts/release-gate.mjs"

const script = readFileSync(new URL("../../scripts/install-ubuntu.sh", import.meta.url), "utf8")
const pin = (name) => {
  const value = new RegExp(`^${name}=(\\S+)$`, "mu").exec(script)?.[1]
  assert.ok(value, `the installer sets ${name}`)
  return value
}
const EOSA = pin("EOSA_VERSION")
const UV = pin("UV_VERSION")
const PROFILE = "# the user's own\n"

const root = realpathSync(mkdtempSync(join(tmpdir(), "goppi-install-choice-")))
after(() => rmSync(root, { recursive: true, force: true }))

/**
 * The fake commands, written once: macOS checks each new executable file on its first run, which
 * takes half a second. Each machine links to them, and what differs comes from its environment.
 */
const fakes = join(root, "fakes")
mkdirSync(fakes)
function fake(name, body) {
  const path = join(fakes, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  return path
}
const logged = (name, body) => fake(name, `echo "${name} $*" >> "$FAKE_CALLS"\n${body}`)
const system = {
  uname: fake("uname", 'case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac'),
  id: fake("id", 'echo "$FAKE_UID"'),
  dpkg: fake("dpkg", "echo amd64"),
  "dpkg-query": logged(
    "dpkg-query",
    `for name in "$@"; do :; done\ngrep -qxF "\${name%:amd64}" "$FAKE_PACKAGES" && echo installed`,
  ),
  // As the real one, it needs a terminal without -n, and drops DEBIAN_FRONTEND from what it runs.
  sudo: logged(
    "sudo",
    `[ "$1" = -n ] || { echo "sudo: a terminal is required to read the password" >&2; exit 1; }
[ -n "$FAKE_SUDO" ] || { echo "sudo: a password is required" >&2; exit 1; }
shift
unset DEBIAN_FRONTEND
FAKE_UID=0 exec "$@"`,
  ),
  "apt-get": logged(
    "apt-get",
    `[ "$FAKE_UID" = 0 ] || { echo "E: are you root?" >&2; exit 100; }
[ "$1" = install ] || exit 0
[ -z "$FAKE_APT_FAILS" ] || { echo "E: Unable to locate package" >&2; exit 100; }
for name in "$@"; do :; done
[ "$name $DEBIAN_FRONTEND" != "python3 " ] || { echo "tzdata asks for the time zone" >&2; exit 100; }
[ -n "$FAKE_APT_SKIPS" ] || echo "$name" >> "$FAKE_PACKAGES"`,
  ),
  node: logged("node", 'echo "v$FAKE_NODE"'),
  npm: logged("npm", '[ -z "$FAKE_NPM_FAILS" ] || exit 1\nln -sf "$FAKES/goppi" "$FAKE_BIN/goppi"'),
  // The last argument is the URL and the one after -o the file, as the installer calls curl.
  curl: logged(
    "curl",
    `for url in "$@"; do :; done\nwhile [ "$1" != -o ]; do shift; done\ncp "$FAKES/\${url##*/}" "$2" || exit 22`,
  ),
}
fake(
  "goppi",
  `case "$1" in --version) echo "goppi 0.0.0" ;; *) echo first; echo second; exit \${FAKE_TRY_EXIT:-0} ;; esac`,
)
// The version file beside the home directory's commands says which eosa this is; without one, it
// does not start.
fake(
  "eosa",
  `version=$(cat "$FAKE_HOME/eosa-version") || exit 127
case "$1" in --version) echo "eosa $version" ;; *) exit "\${FAKE_CHECK_EXIT:-0}" ;; esac`,
)
/**
 * uv as the installer uses it. FAKE_PYTHON is the Python it finds, if any. Without one it finds
 * Ubuntu's, once that package is installed, unless FAKE_UV_BLIND is set. With UV_PYTHON_PREFERENCE
 * or UV_MANAGED_PYTHON, as a user can set them, it finds that one only when the call overrides them.
 */
const fakeUv = (name, version) =>
  fake(
    name,
    `echo "uv $0 $*" >> "$FAKE_CALLS"
case "$1 $2" in
  "--version ") echo "uv ${version} (fake)" ;;
  "python find"|"tool install")
    [ "$UV_PYTHON_DOWNLOADS" = never ] || { echo "uv downloads a Python by itself" >&2; exit 65; } ;;
esac
case "$1 $2" in
  "--version ") ;;
  "python find")
    shift 2
    settings="$UV_PYTHON_PREFERENCE$UV_MANAGED_PYTHON"
    if [ "$1 $2" = "--python-preference only-system" ]; then
      [ -z "$UV_MANAGED_PYTHON" ] || { echo "error: cannot be used together" >&2; exit 2; }
      shift 2
      settings=""
    fi
    [ "$*" = "--system --no-project >=3.12" ] || { echo "unexpected uv find $*" >> "$FAKE_CALLS"; exit 64; }
    if [ -n "$settings" ]; then echo "error: none in managed installations" >&2; exit 2; fi
    if [ -n "$FAKE_PYTHON" ]; then echo "$FAKE_PYTHON"
    elif [ -z "$FAKE_UV_BLIND" ] && grep -qxF python3 "$FAKE_PACKAGES"; then echo "$FAKES/ubuntu-python"
    else echo "error: No interpreter found for Python >=3.12" >&2; exit 2; fi ;;
  "tool dir") echo "$FAKE_HOME/.local/bin" ;;
  "tool install")
    [ -z "$FAKE_UV_FAILS" ] || { echo "error: no solution" >&2; exit 1; }
    mkdir -p "$FAKE_HOME/.local/bin"
    ln -sf "$FAKES/eosa" "$FAKE_HOME/.local/bin/eosa"
    echo "\${5#eosa==}" > "$FAKE_HOME/eosa-version" ;;
  *) echo "unexpected uv $*" >> "$FAKE_CALLS"; exit 64 ;;
esac`,
  )
const userUv = fakeUv("user-uv", "$FAKE_UV_VERSION")
const userPython = fake("user-python", "echo Python 3.13.0")
const ubuntuPython = fake("ubuntu-python", "echo Python 3.12.3")

/** The pinned uv release: a tar.gz with one top directory. Its SHA-256. */
function uvArchive() {
  const name = "uv-x86_64-unknown-linux-gnu.tar.gz"
  const top = join(root, "uv-archive/top")
  mkdirSync(top, { recursive: true })
  symlinkSync(fakeUv("pinned-uv", UV), join(top, "uv"))
  const packed = spawnSync("tar", ["-czf", join(fakes, name), "-C", dirname(top), "top"], {
    encoding: "utf8",
  })
  assert.equal(packed.status, 0, packed.stderr)
  return createHash("sha256")
    .update(readFileSync(join(fakes, name)))
    .digest("hex")
}
const uvSha = uvArchive()

// This computer's own tools that the installer runs. Nothing else is on a machine's PATH, so no
// test can reach a real sudo or apt-get, and a machine can be without sudo.
const tools = join(root, "tools")
mkdirSync(tools)
for (const name of (
  "bash cat cp cut dirname env grep gzip head ln mkdir mktemp mv readlink rm sed sh sha256sum " +
  "sort tail tar"
).split(" ")) {
  const directory = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"].find((path) =>
    existsSync(join(path, name)),
  )
  assert.ok(directory, `this computer has ${name}`)
  symlinkSync(join(directory, name), join(tools, name))
}

let machines = 0
/**
 * An x86_64 Ubuntu with Node.js, whose `run` starts the installer without a terminal. `packages`
 * are the installed ones, and `python` says whether uv finds a Python besides Ubuntu's. `sudo` is
 * "works", "denied" (it would need a password) or "missing".
 */
function machine({ uv, python = true, packages = ["libatomic1"], sudo = "denied" } = {}) {
  machines += 1
  const directory = join(root, String(machines))
  const [home, bin] = [join(directory, "home"), join(directory, "bin")]
  mkdirSync(join(home, ".local/bin"), { recursive: true })
  mkdirSync(bin)
  for (const [name, path] of Object.entries(system)) symlinkSync(path, join(bin, name))
  if (sudo === "missing") rmSync(join(bin, "sudo"))
  const installed = join(directory, "packages")
  writeFileSync(installed, packages.map((name) => `${name}\n`).join(""))
  if (uv !== undefined) symlinkSync(userUv, join(bin, "uv"))
  const calls = join(directory, "calls")
  writeFileSync(join(home, ".profile"), PROFILE)
  const release = join(directory, "os-release")
  writeFileSync(release, 'ID=ubuntu\nVERSION_ID="24.04"\n')
  const installer = join(directory, "install-ubuntu.sh")
  writeFileSync(
    installer,
    script.replaceAll("/etc/os-release", release).replace(pin("UV_SHA256_x86_64"), uvSha),
  )
  const environment = {
    HOME: home,
    TMPDIR: directory,
    PATH: [bin, tools].join(delimiter),
    FAKES: fakes,
    FAKE_BIN: bin,
    FAKE_HOME: home,
    FAKE_CALLS: calls,
    FAKE_NODE: "26.15.1",
    FAKE_PACKAGES: installed,
    FAKE_SUDO: sudo === "works" ? "1" : "",
    FAKE_UID: "1000",
    FAKE_PYTHON: python ? userPython : "",
    FAKE_UV_VERSION: uv ?? "",
  }
  const eosa = join(home, ".local/bin/eosa")
  const version = join(home, "eosa-version")
  return {
    bin,
    home,
    installer,
    eosa,
    /** What the installer keeps for eosa: the pinned uv, and its own record. */
    kept: join(home, ".local/share/goppi-eosa"),
    environment,
    /** Puts an eosa of `value` there, or with null one that does not start. */
    setEosa(value) {
      rmSync(eosa, { force: true })
      symlinkSync(join(fakes, "eosa"), eosa)
      if (value === null) rmSync(version, { force: true })
      else writeFileSync(version, `${value}\n`)
    },
    packages: () => readFileSync(installed, "utf8").split("\n").filter(Boolean),
    /** What an administrator does with the command the installer printed, which must be exact. */
    administratorRuns(output) {
      const [line] = manualLines(output)
      const names = /^sudo apt-get update && sudo apt-get install -y (.+)$/u.exec(line)[1]
      writeFileSync(installed, `${names.replaceAll(" ", "\n")}\n`, { flag: "a" })
    },
    eosaVersion: () => readFileSync(version, "utf8").trim(),
    run(args = [], extra = {}) {
      writeFileSync(calls, "")
      const result = spawnSync("bash", [installer, ...args], {
        encoding: "utf8",
        cwd: home,
        env: { ...environment, ...extra },
      })
      assert.equal(readFileSync(join(home, ".profile"), "utf8"), PROFILE)
      // The script can go on after a uv call that failed, so a wrong one is an error here.
      assert.doesNotMatch(readFileSync(calls, "utf8"), /^unexpected /mu)
      return {
        status: result.status,
        output: `${result.stdout}${result.stderr}`,
        calls: readFileSync(calls, "utf8"),
      }
    },
  }
}

/** The commands the installer printed for the user to run with administrator rights. */
const manualLines = (output) =>
  [...output.matchAll(/^goppi installer: {3}(sudo .*)$/gmu)].map((match) => match[1])
const manual = (...packages) =>
  `sudo apt-get update && sudo apt-get install -y ${packages.join(" ")}`
/** Each use of administrator rights and of apt-get, in order. */
const rights = (calls) => calls.split("\n").filter((line) => /^(?:sudo|apt-get) /u.test(line))
/** Those for one package through sudo without a terminal; the fake sudo starts the fake apt-get. */
const throughSudo = (name) => {
  const env = name === "python3" ? "env DEBIAN_FRONTEND=noninteractive " : ""
  return [
    "sudo -n apt-get update -qq",
    "apt-get update -qq",
    `sudo -n ${env}apt-get install -y -qq ${name}`,
    `apt-get install -y -qq ${name}`,
  ]
}
const installs = (calls) => calls.split("\n").filter((line) => / tool install /u.test(line))

test("the installer's goppi and eosa share major.minor, and its eosa is the release gate's", () => {
  const minor = (version) => version.split(".").slice(0, 2).join(".")
  assert.match(EOSA, /^\d+\.\d+\.\d+$/u)
  assert.equal(minor(EOSA), minor(pin("GOPPI_VERSION")))
  // The gate's docs check holds the pin against both READMEs' row for this goppi version, so a new
  // goppi version also needs an eosa version here, even when that stays the same.
  assert.equal(EOSA, EOSA_PIN.version, "EOSA_VERSION in scripts/install-ubuntu.sh is not the pin's")
})

test("every file it downloads for eosa has a pinned version and SHA-256", () => {
  assert.match(UV, /^\d+\.\d+\.\d+$/u)
  for (const machineName of ["x86_64", "aarch64"])
    assert.match(pin(`UV_SHA256_${machineName}`), /^[a-f0-9]{64}$/u)
  // Python comes from Ubuntu.
  assert.doesNotMatch(script, /python-build-standalone|^PYTHON_(?:VERSION|SHA256)/mu)
  // Never a remote script given to a shell.
  assert.doesNotMatch(script, /\|\s*(?:env\s[^|]*)?(?:ba|da)?sh\b/u)
  assert.doesNotMatch(script, /astral\.sh/u)
})

test("without options it installs goppi and eosa", () => {
  const ubuntu = machine({ uv: UV })
  const { status, output, calls } = ubuntu.run()
  assert.equal(status, 0, output)
  assert.match(calls, /^npm install -g .*@ntts9990\/goppi@/mu)
  assert.equal(installs(calls).length, 1)
  assert.match(output, new RegExp(`eosa ${EOSA} is installed at .*, and eosa capabilities passed`))
  assert.match(output, /goppi 0\.0\.0 is installed at .*, and goppi try passed/u)
})

test("--only goppi leaves eosa out and says what does not run without it", () => {
  const ubuntu = machine()
  const { status, output, calls } = ubuntu.run(["--only", "goppi"])
  assert.equal(status, 0, output)
  assert.match(calls, /^npm install -g /mu)
  assert.doesNotMatch(calls, /^(?:uv|curl) /mu)
  assert.ok(!existsSync(ubuntu.eosa) && !existsSync(ubuntu.kept))
  assert.match(
    output,
    /Without eosa, you can read goppi's results, but the step that checks them again does not run\./u,
  )
})

test("--only goppi does not look at Python and never names python3", () => {
  for (const [sudo, status] of [
    ["works", 0],
    ["denied", 3],
    ["missing", 3],
  ]) {
    const ubuntu = machine({ python: false, packages: [], sudo })
    const { status: code, output, calls } = ubuntu.run(["--only", "goppi"])
    assert.equal(code, status, output)
    assert.doesNotMatch(`${output}${calls}`, /python/iu)
    assert.deepEqual(manualLines(output), status === 0 ? [] : [manual("libatomic1")])
    if (sudo === "works") assert.deepEqual(rights(calls), throughSudo("libatomic1"))
  }
  const underSudo = machine().run(["--only", "goppi"], { FAKE_UID: "0", SUDO_USER: "someone" })
  assert.equal(underSudo.status, 2, underSudo.output)
  assert.match(underSudo.output, /uses sudo only to install Ubuntu's libatomic1 when needed/u)
})

test("on another system, it installs nothing and names commands that get the newest versions", () => {
  const debian = machine()
  writeFileSync(join(dirname(debian.installer), "os-release"), 'ID=debian\nVERSION_ID="13"\n')
  const { status, output, calls } = debian.run()
  assert.equal(status, 2, output)
  assert.match(output, /npm install -g @ntts9990\/goppi@latest$/mu)
  // Without @latest, uv keeps an older eosa that is already installed.
  assert.match(output, /uv tool install eosa@latest$/mu)
  assert.equal(calls, "")
})

test("run with sudo, it names the packages of the choice that it uses sudo for", () => {
  for (const [args, names] of [
    [[], "libatomic1 and python3"],
    [["--only", "eosa"], "python3"],
  ]) {
    const { status, output, calls } = machine().run(args, { FAKE_UID: "0", SUDO_USER: "someone" })
    assert.equal(status, 2, output)
    assert.ok(output.includes(`uses sudo only to install Ubuntu's ${names} when needed`), output)
    assert.equal(calls, "")
  }
})

test("with a Python that uv finds, eosa needs no administrator, not even for a missing python3", () => {
  for (const args of [[], ["--only", "eosa"]]) {
    const ubuntu = machine({ sudo: "works" })
    const { status, output, calls } = ubuntu.run(args)
    assert.equal(status, 0, output)
    assert.deepEqual(rights(calls), [])
    assert.deepEqual(ubuntu.packages(), ["libatomic1"])
    assert.ok(installs(calls)[0].includes(` --python ${userPython} `), calls)
  }
})

test("with an eosa that runs, nothing is about Python, and exit 3 names only libatomic1", () => {
  for (const [version, status] of [
    [EOSA, 0],
    ["0.0.1", 10],
  ]) {
    for (const args of [[], ["--only", "eosa"]]) {
      const ubuntu = machine({ python: false, sudo: "works" })
      ubuntu.setEosa(version)
      const { status: code, output, calls } = ubuntu.run(args)
      assert.equal(code, status, output)
      assert.doesNotMatch(`${output}${calls}`, /python/iu)
      assert.deepEqual(rights(calls), [])
    }
    const refused = machine({ python: false, packages: [] })
    refused.setEosa(version)
    const { status: code, output } = refused.run()
    assert.equal(code, 3, output)
    assert.deepEqual(manualLines(output), [manual("libatomic1")])
  }
})

test("--only eosa installs Ubuntu's python3 when uv finds no Python, and nothing else", () => {
  for (const asRoot of [false, true]) {
    const ubuntu = machine({ python: false, packages: [], sudo: asRoot ? "missing" : "works" })
    const { status, output, calls } = ubuntu.run(
      ["--only", "eosa"],
      asRoot ? { FAKE_UID: "0" } : {},
    )
    assert.equal(status, 0, output)
    assert.match(output, /uv found no Python 3\.12 or newer/u)
    const used = throughSudo("python3")
    assert.deepEqual(rights(calls), asRoot ? used.filter((line) => !line.startsWith("sudo")) : used)
    assert.deepEqual(ubuntu.packages(), ["python3"])
    assert.doesNotMatch(calls, /^(?:node|npm) /mu)
    assert.ok(installs(calls)[0].includes(` --python ${ubuntuPython} `), calls)
    // The printed line is enough to find eosa in a terminal whose PATH lacks its directory.
    const line = /^ {2}(export PATH=.*)$/mu.exec(output)?.[1]
    assert.ok(line, output)
    const found = spawnSync("bash", ["-c", `${line}\ncommand -v eosa`], {
      encoding: "utf8",
      env: ubuntu.environment,
    })
    assert.equal(found.stdout.trim(), ubuntu.eosa)
  }
})

test("--only eosa without rights stops with exit 9 and the one command an administrator runs", () => {
  for (const sudo of ["denied", "missing"]) {
    const ubuntu = machine({ python: false, packages: [], sudo })
    const { status, output, calls } = ubuntu.run(["--only", "eosa"])
    assert.equal(status, 9, output)
    assert.deepEqual(manualLines(output), [manual("python3")])
    assert.ok(!existsSync(ubuntu.eosa))
    assert.deepEqual(installs(calls), [])
    ubuntu.administratorRuns(output)
    const again = ubuntu.run(["--only", "eosa"])
    assert.equal(again.status, 0, again.output)
    assert.deepEqual(rights(again.calls), [])
    assert.ok(existsSync(ubuntu.eosa))
  }
})

test("the default installs goppi, then Ubuntu's python3 when uv finds no Python, then eosa", () => {
  const ubuntu = machine({ python: false, packages: [], sudo: "works" })
  const { status, output, calls } = ubuntu.run()
  assert.equal(status, 0, output)
  assert.deepEqual(rights(calls), [...throughSudo("libatomic1"), ...throughSudo("python3")])
  const order = [/^npm install /mu, /^apt-get install -y -qq python3$/mu, / tool install /u].map(
    (step) => calls.search(step),
  )
  assert.ok(order[0] > 0 && order[0] < order[1] && order[1] < order[2], calls)
  assert.match(output, /and goppi try passed/u)
  assert.match(output, /and eosa capabilities passed/u)
})

test("the default without rights for python3 keeps goppi, with exit 9 and the way to add eosa", () => {
  for (const sudo of ["denied", "missing"]) {
    const ubuntu = machine({ python: false, sudo })
    const { status, output } = ubuntu.run()
    assert.equal(status, 9, output)
    assert.deepEqual(manualLines(output), [manual("python3")])
    assert.ok(output.includes("goppi is installed. eosa was not installed."), output)
    assert.match(output, /run: bash install-ubuntu\.sh --only eosa$/mu)
    assert.ok(existsSync(join(ubuntu.bin, "goppi")) && !existsSync(ubuntu.eosa))
  }
})

test("the default without rights for libatomic1 names every missing package in one command", () => {
  for (const sudo of ["denied", "missing"]) {
    const ubuntu = machine({ python: false, packages: [], sudo })
    const { status, output, calls } = ubuntu.run()
    assert.equal(status, 3, output)
    assert.deepEqual(manualLines(output), [manual("libatomic1", "python3")])
    assert.doesNotMatch(calls, /^(?:npm|uv|curl) /mu)
    // eosa alone would stop for python3, so it is not offered as a way around the command.
    assert.doesNotMatch(output, /--only eosa/u)
    ubuntu.administratorRuns(output)
    const again = ubuntu.run()
    assert.equal(again.status, 0, again.output)
    assert.deepEqual(rights(again.calls), [])
    const withPython = machine({ python: false, packages: ["python3"], sudo }).run()
    assert.equal(withPython.status, 3, withPython.output)
    assert.deepEqual(manualLines(withPython.output), [manual("libatomic1")])
  }
})

test("when apt-get fails or uv still finds no Python, it stops with exit 9 and the cause", () => {
  for (const args of [[], ["--only", "eosa"]]) {
    for (const [extra, cause] of [
      [{ FAKE_APT_FAILS: "1" }, /E: Unable to locate package/u],
      [{ FAKE_UV_BLIND: "1" }, /error: No interpreter found for Python >=3\.12/u],
    ]) {
      const ubuntu = machine({ python: false, sudo: "works" })
      const { status, output, calls } = ubuntu.run(args, extra)
      assert.equal(status, 9, output)
      assert.match(output, cause)
      assert.deepEqual(rights(calls), throughSudo("python3"))
      assert.deepEqual(installs(calls), [])
      assert.ok(!existsSync(ubuntu.eosa))
    }
    // With the package there already, administrator rights would not help.
    const ubuntu = machine({ python: false, packages: ["libatomic1", "python3"], sudo: "works" })
    const { status, output, calls } = ubuntu.run(args, { FAKE_UV_BLIND: "1" })
    assert.equal(status, 9, output)
    assert.match(output, /uv still finds no Python 3\.12 or newer/u)
    assert.deepEqual(rights(calls), [])
  }
})

test("Ubuntu's python3 is used also when the user's uv settings allow only uv's own Pythons", () => {
  for (const extra of [{ UV_PYTHON_PREFERENCE: "only-managed" }, { UV_MANAGED_PYTHON: "1" }]) {
    for (const packages of [["python3"], []]) {
      const ubuntu = machine({ python: false, packages, sudo: "works" })
      const { status, output, calls } = ubuntu.run(["--only", "eosa"], extra)
      assert.equal(status, 0, output)
      assert.deepEqual(rights(calls), packages.length === 1 ? [] : throughSudo("python3"))
      assert.ok(installs(calls)[0].includes(` --python ${ubuntuPython} `), calls)
    }
  }
})

test("a package that apt-get reports as installed but is not there stops the installer", () => {
  for (const [only, name, status] of [
    ["goppi", "libatomic1", 3],
    ["eosa", "python3", 9],
  ]) {
    const ubuntu = machine({ python: false, packages: [], sudo: "works" })
    const run = ubuntu.run(["--only", only], { FAKE_APT_SKIPS: "1" })
    assert.equal(run.status, status, run.output)
    assert.ok(run.output.includes(`${name} is still not installed. Run: ${manual(name)}`))
  }
})

test("without uv it uses the pinned one, off PATH, and downloads it once", () => {
  const ubuntu = machine()
  const first = ubuntu.run(["--only", "eosa"])
  assert.equal(first.status, 0, first.output)
  const uv = join(ubuntu.kept, `uv-${UV}/uv`)
  assert.deepEqual(installs(first.calls), [
    `uv ${uv} tool install --python ${userPython} eosa==${EOSA}`,
  ])
  assert.equal(first.calls.match(/^curl /gmu).length, 1)
  assert.ok(!existsSync(join(ubuntu.home, ".local/bin/uv")))
  assert.deepEqual(readdirSync(ubuntu.kept).sort(), ["installed", `uv-${UV}`])
  // Again: the eosa it installed is kept, and nothing is downloaded.
  const again = ubuntu.run(["--only", "eosa"])
  assert.equal(again.status, 0, again.output)
  assert.match(again.output, /is already installed at .*, and is kept as it is/u)
  assert.doesNotMatch(again.calls, /^curl | tool install /mu)
  // A run after a failed install has it already, too.
  rmSync(ubuntu.eosa)
  const retried = ubuntu.run(["--only", "eosa"])
  assert.equal(retried.status, 0, retried.output)
  assert.doesNotMatch(retried.calls, /^curl /mu)
})

test("a recent uv and Python of the user are used, and nothing is downloaded", () => {
  for (const version of [pin("UV_MINIMUM"), "0.10.0", "1.0.0"]) {
    const ubuntu = machine({ uv: version })
    const { status, output, calls } = ubuntu.run(["--only", "eosa"])
    assert.equal(status, 0, output)
    assert.doesNotMatch(calls, /^curl /mu)
    assert.deepEqual(installs(calls), [
      `uv ${join(ubuntu.bin, "uv")} tool install --python ${ubuntu.environment.FAKE_PYTHON} eosa==${EOSA}`,
    ])
  }
})

test("a uv that is too old is left as it is, and the pinned one is used beside it", () => {
  for (const version of ["0.3.99", "0.0.1", "unreadable"]) {
    const ubuntu = machine({ uv: version })
    const own = join(ubuntu.bin, "uv")
    const { status, output, calls } = ubuntu.run(["--only", "eosa"])
    assert.equal(status, 0, output)
    assert.match(output, new RegExp(`uv ${version} at .* is not used, .* It is left as it is`))
    assert.equal(readlinkSync(own), userUv)
    assert.equal(installs(calls).length, 1)
    assert.ok(installs(calls)[0].startsWith(`uv ${join(ubuntu.kept, `uv-${UV}/uv`)} `))
  }
})

test("a download that fails or has other bytes stops with exit 9 before eosa is installed", () => {
  for (const failure of ["changed", "missing"]) {
    const ubuntu = machine()
    const text = readFileSync(ubuntu.installer, "utf8")
    writeFileSync(
      ubuntu.installer,
      failure === "missing"
        ? text.replace("/astral-sh/uv/releases/download/$UV_VERSION/", "/astral-sh/uv/none-")
        : text.replace(/^UV_SHA256_x86_64=.*$/mu, "UV_SHA256_x86_64=0"),
    )
    const { status, output, calls } = ubuntu.run(["--only", "eosa"])
    assert.equal(status, 9, output)
    assert.match(
      output,
      failure === "missing" ? /Could not download/u : /does not match the SHA-256 pinned/u,
    )
    assert.deepEqual(installs(calls), [])
    assert.ok(!existsSync(ubuntu.eosa))
  }
})

test("the user's own eosa of another version is left as it is, with exit 10", () => {
  const ubuntu = machine({ uv: UV })
  ubuntu.setEosa("0.0.1")
  const { status, output, calls } = ubuntu.run(["--only", "eosa"])
  assert.equal(status, 10, output)
  assert.match(output, /eosa 0\.0\.1 is already at .* it was left as it is/u)
  assert.match(output, new RegExp(`uv tool install 'eosa==${EOSA}'`))
  assert.equal(ubuntu.eosaVersion(), "0.0.1")
  assert.deepEqual(installs(calls), [])
  // Another program of that name, whose output does not become part of the message.
  rmSync(ubuntu.eosa)
  writeFileSync(ubuntu.eosa, "#!/bin/sh\necho something else\n", { mode: 0o755 })
  const other = ubuntu.run(["--only", "eosa"])
  assert.equal(other.status, 10, other.output)
  assert.match(other.output, /An eosa that does not state its version is already at /u)
  assert.doesNotMatch(other.output, /something else/u)
  assert.equal(readFileSync(ubuntu.eosa, "utf8"), "#!/bin/sh\necho something else\n")
})

test("an eosa of an earlier run is replaced, and one the user has changed since is not", () => {
  const ubuntu = machine({ uv: UV })
  assert.equal(ubuntu.run(["--only", "eosa"]).status, 0)
  const record = join(ubuntu.kept, "installed")
  // As an earlier release of this installer leaves it.
  ubuntu.setEosa("0.0.1")
  writeFileSync(record, `eosa 0.0.1 ${ubuntu.eosa}\n`)
  const replaced = ubuntu.run(["--only", "eosa"])
  assert.equal(replaced.status, 0, replaced.output)
  assert.doesNotMatch(replaced.output, /no longer starts/u)
  assert.equal(
    replaced.output.match(/eosa 0\.0\.1 at .* is from an earlier run of this installer/gu).length,
    1,
  )
  assert.equal(installs(replaced.calls).length, 1)
  assert.equal(readFileSync(record, "utf8"), `eosa ${EOSA} ${ubuntu.eosa}\n`)
  // Its own that no longer starts, for example because its Python was removed.
  ubuntu.setEosa(null)
  const repaired = ubuntu.run(["--only", "eosa"])
  assert.equal(repaired.status, 0, repaired.output)
  assert.match(
    repaired.output,
    /earlier run of this installer and no longer starts\. Replacing it/u,
  )
  assert.equal(installs(repaired.calls).length, 1)
  // The user has installed another version there since.
  ubuntu.setEosa("0.0.2")
  const kept = ubuntu.run(["--only", "eosa"])
  assert.equal(kept.status, 10, kept.output)
  assert.deepEqual(installs(kept.calls), [])
})

test("when only eosa fails, it says goppi is installed and how to retry eosa", () => {
  for (const [extra, status, state] of [
    [{ FAKE_UV_FAILS: "1" }, 10, "eosa was not installed."],
    [{ FAKE_CHECK_EXIT: "3" }, 11, "eosa is installed, but its first check did not pass."],
  ]) {
    const ubuntu = machine({ uv: UV })
    const run = ubuntu.run([], extra)
    assert.equal(run.status, status, run.output)
    assert.ok(run.output.includes(`goppi is installed. ${state}`), run.output)
    assert.match(run.output, /run: bash install-ubuntu\.sh --only eosa$/mu)
    assert.match(run.output, /goppi try --human$/mu)
    assert.ok(existsSync(join(ubuntu.bin, "goppi")))
  }
})

test("when goppi fails, eosa is not tried, and it says how to retry both or only eosa", () => {
  for (const [packages, extra, status, state] of [
    [["python3"], {}, 3, "goppi was not installed."],
    [["libatomic1"], { FAKE_NPM_FAILS: "1" }, 5, "goppi was not installed."],
    [
      ["libatomic1"],
      { FAKE_TRY_EXIT: "1" },
      6,
      "goppi is installed, but its first check did not pass.",
    ],
  ]) {
    const ubuntu = machine({ uv: UV, packages })
    const { status: code, output, calls } = ubuntu.run(["--node", "26"], extra)
    assert.equal(code, status, output)
    assert.ok(output.includes(`${state} eosa was not installed.`), output)
    assert.match(output, /run: bash install-ubuntu\.sh --node 26$/mu)
    assert.match(output, /run: bash install-ubuntu\.sh --only eosa$/mu)
    assert.deepEqual(installs(calls), [])
  }
})

test("with an old Node.js 26 first on PATH, both are installed and the exit code is 8", () => {
  const ubuntu = machine({ uv: UV })
  // The Node.js an earlier run of the installer linked, behind the user's own on this PATH.
  const own = join(ubuntu.home, ".local/share/goppi-node/node/bin/node")
  mkdirSync(dirname(own), { recursive: true })
  writeFileSync(own, "#!/bin/sh\necho v26.15.1\n", { mode: 0o755 })
  symlinkSync(own, join(ubuntu.home, ".local/bin/node"))
  // eosa's failure is the exit code first, and the advice about Node.js is still there.
  const failed = ubuntu.run([], { FAKE_NODE: "26.14.0", FAKE_UV_FAILS: "1" })
  assert.equal(failed.status, 10, failed.output)
  assert.match(failed.output, /goppi is installed\. eosa was not installed\./u)
  assert.match(failed.output, /goppi is installed, but .* is Node\.js 26\.14\.0/u)
  const { status, output } = ubuntu.run([], { FAKE_NODE: "26.14.0" })
  assert.equal(status, 8, output)
  assert.match(output, /eosa capabilities passed/u)
  assert.match(output, /goppi is installed, but .* is Node\.js 26\.14\.0/u)
  assert.doesNotMatch(output, /was not installed/u)
})

test("a run that installs goppi ends with how to install Pi, and no other run names Pi", () => {
  const command = `npm install -g --ignore-scripts @earendil-works/pi-coding-agent@${pin("PI_VERSION")}`
  const ending = `goppi installer: goppi does not include Pi. To evaluate with Pi, install Pi ${pin("PI_VERSION")}:\n  ${command}\n`
  for (const args of [[], ["--only", "goppi"]]) {
    const { status, output, calls } = machine({ uv: UV }).run(args)
    assert.equal(status, 0, output)
    assert.ok(output.endsWith(ending), output)
    assert.doesNotMatch(calls, /pi-coding-agent/u)
  }
  for (const [args, extra, code] of [
    [["--only", "eosa"], {}, 0],
    [["--only", "eosa"], { FAKE_UV_FAILS: "1" }, 10],
    [["--only", "goppi"], { FAKE_NPM_FAILS: "1" }, 5],
    [[], { FAKE_TRY_EXIT: "1" }, 6],
    [[], { FAKE_UV_FAILS: "1" }, 10],
    [["--only", "goppi"], { FAKE_NODE: "26.14.0" }, 8],
    [[], { FAKE_NODE: "26.14.0" }, 8],
  ]) {
    const ubuntu = machine({ uv: UV })
    if (code === 8) {
      // The Node.js an earlier run of the installer linked, behind the user's old one on PATH.
      const own = join(ubuntu.home, ".local/share/goppi-node/node/bin/node")
      mkdirSync(dirname(own), { recursive: true })
      writeFileSync(own, "#!/bin/sh\necho v26.15.1\n", { mode: 0o755 })
      symlinkSync(own, join(ubuntu.home, ".local/bin/node"))
    }
    const { status, output } = ubuntu.run(args, extra)
    assert.equal(status, code, output)
    assert.doesNotMatch(output, /\bPi\b|pi-coding-agent/u)
  }
})

test("a choice of one app reports no other app after a failure", () => {
  const ubuntu = machine({ uv: UV })
  const goppi = ubuntu.run(["--only", "goppi"], { FAKE_NPM_FAILS: "1" })
  assert.equal(goppi.status, 5, goppi.output)
  assert.doesNotMatch(goppi.output, /eosa/u)
  const eosa = ubuntu.run(["--only", "eosa"], { FAKE_UV_FAILS: "1" })
  assert.equal(eosa.status, 10, eosa.output)
  assert.doesNotMatch(eosa.output, /goppi (?:was|is) /u)
})

test("other options are refused with exit 2 before anything is installed", () => {
  const ubuntu = machine({ uv: UV })
  for (const args of [
    ["--only"],
    ["--only", "both"],
    ["--only", "Eosa"],
    ["--only", "eosa", "--node", "24"],
    ["--eosa-package"],
  ]) {
    const { status, output, calls } = ubuntu.run(args)
    assert.equal(status, 2, `${args.join(" ")}: ${output}`)
    assert.equal(calls, "")
  }
  // Two choices can mean both, so neither one is taken.
  for (const args of [
    ["--only", "goppi", "--only", "eosa"],
    ["--only", "eosa", "--only", "goppi"],
    ["--only", "eosa", "--only", "eosa"],
  ]) {
    const { status, output, calls } = ubuntu.run(args)
    assert.equal(status, 2, `${args.join(" ")}: ${output}`)
    assert.match(output, /To install both goppi and eosa, leave --only out\./u)
    assert.equal(calls, "")
  }
})

test("--help states each choice and each exit code the script uses", () => {
  const { status, output } = machine().run(["--help"])
  assert.equal(status, 0)
  for (const option of ["--only goppi", "--only eosa", "--node 24", "--node 26", "--eosa-package"])
    assert.ok(output.includes(option), option)
  const codes = output.slice(output.indexOf("Exit codes:"))
  const used = new Set([...script.matchAll(/\b(?:stop|return) (\d+)/gu)].map((match) => match[1]))
  used.delete("1")
  for (const code of used)
    assert.match(codes, new RegExp(`(?:^|[\\s;])${code} [a-zA-Z]`, "mu"), code)
  assert.ok(output.includes(`uv on your PATH when that is ${pin("UV_MINIMUM")} or newer`))
})
