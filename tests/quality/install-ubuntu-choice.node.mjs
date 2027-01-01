// The choice scripts/install-ubuntu.sh gives between goppi, eosa and both. Each test runs the whole
// script in a new home directory against fake commands: no network, no package manager and no real
// sudo, uv, Python, npm, goppi or eosa.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  lstatSync,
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
import { basename, delimiter, dirname, join } from "node:path"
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
  uname: fake("uname", 'case "$1" in -s) echo Linux ;; -m) echo "$FAKE_CPU" ;; esac'),
  id: fake("id", 'echo "$FAKE_UID"'),
  dpkg: fake("dpkg", 'echo "$FAKE_ARCH"'),
  // FAKE_PACKAGES names a package of another architecture as name:i386. As the real one, a bare name
  // answers for every architecture, without a line break between the answers.
  "dpkg-query": logged(
    "dpkg-query",
    `for name in "$@"; do :; done
case "$name" in
  *":$FAKE_ARCH") grep -qxF "\${name%:*}" "$FAKE_PACKAGES" && printf installed ;;
  *:*) grep -qxF "$name" "$FAKE_PACKAGES" && printf installed ;;
  *)
    found=1
    while read -r line; do
      [ "\${line%:*}" != "$name" ] || { printf installed; found=0; }
    done < "$FAKE_PACKAGES"
    exit "$found" ;;
esac`,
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
case "$1" in --version) echo "eosa $version$FAKE_EOSA_CODE" ;; *) exit "\${FAKE_CHECK_EXIT:-0}" ;; esac`,
)
/**
 * uv as the installer uses it. FAKE_PYTHON is the Python it finds, if any. Without one it finds
 * Ubuntu's, once that package is installed, unless FAKE_UV_BLIND is set. With UV_PYTHON_PREFERENCE
 * or UV_MANAGED_PYTHON, as a user can set them, it finds that one only when the call overrides them.
 * The eosa it installs does not start on a Python without uuid, ctypes or zlib. `first` runs first.
 *
 * An install does what uv 0.4.0 and 0.13.17 do, as tried with both. The receipt is what uv keeps of
 * an install. With the same version and Python there, uv does nothing, not even for a missing link.
 * Otherwise it writes over whatever is in the place of its commands, and only without a receipt it
 * refuses a file or a link that leads somewhere. --force never refuses, and only --reinstall repairs
 * the packages in both versions. It deletes what is where the receipt says that its commands are.
 * With --force, uv 0.13.17 makes the whole directory of the tool anew. Without it, uv stops when the
 * Python there does not start or belongs to no virtual environment.
 *
 * macOS runs this with bash, so a `cd` that the user exports is used here too.
 *
 * `tool dir` has colour codes, also through a pipe, when FORCE_COLOR or CLICOLOR_FORCE has any value
 * and NO_COLOR has none, or with FAKE_UV_COLOURS always. Without colours it leaves out control
 * characters that the path has. UV_WORKING_DIR is where uv starts a relative path.
 */
const fakeUv = (name, version, first = "") =>
  fake(
    name,
    `echo "uv $0 $*" >> "$FAKE_CALLS"
${first}
cd "\${UV_WORKING_DIR:-.}" >/dev/null || exit 2
tools="\${UV_TOOL_DIR:-\${XDG_DATA_HOME:-$FAKE_HOME/.local/share}/uv/tools}"
bin="\${XDG_DATA_HOME:+$XDG_DATA_HOME/../bin}"
bin="\${UV_TOOL_BIN_DIR:-\${bin:-$FAKE_HOME/.local/bin}}"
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
  "tool dir")
    if [ "$3" = --bin ]; then path=$bin; else path=$tools; fi
    [ -z "$NO_COLOR" ] || FORCE_COLOR="" CLICOLOR_FORCE=""
    if [ -n "$FORCE_COLOR$CLICOLOR_FORCE$FAKE_UV_COLOURS" ]; then printf "\\033[36m%s\\033[39m\\n" "$path"
    else printf "%s\\n" "$path" | sed "s/[[:cntrl:]]\\[[0-9]*m//g; s/[[:cntrl:]]//g"; fi ;;
  "tool install")
    [ -z "$FAKE_UV_FAILS" ] || { echo "error: no solution" >&2; exit 1; }
    shift 2
    force="" reinstall=""
    while :; do
      case "$1" in --force) force=1 ;; --reinstall) reinstall=1 ;; *) break ;; esac
      shift
    done
    case "$tools" in /*) ;; *) tools="$PWD/$tools" ;; esac
    tool="$tools/eosa"
    wanted="\${3#eosa==} $2"
    old=$(sed -n "s/^# //p" "$tool/uv-receipt.toml" 2>/dev/null)
    places=$(grep install-path "$tool/uv-receipt.toml" 2>/dev/null | sed "s/[\\"']/|/g" | cut -d "|" -f 4)
    if [ -e "$tool" ] && [ -z "$force" ] && ! "$tool/bin/python" -I -c base_prefix 2>/dev/null; then
      echo "error: Invalid environment" >&2
      exit 2
    fi
    if [ "$old" = "$wanted" ] && [ -z "$force$reinstall" ]; then
      echo "eosa is already installed" >&2
      exit 0
    fi
    [ -z "$force" ] || rm -rf "$tool"
    mkdir -p "$tool/bin" "$bin"
    : > "$tool/pyvenv.cfg"
    ln -sfn "$2" "$tool/bin/python"
    for name in eosa eosa-mcp; do ln -sfn "$FAKES/eosa" "$tool/bin/$name"; done
    for name in eosa eosa-mcp; do
      if [ -z "$old$force" ] && [ -e "$bin/$name" ]; then
        rm -r "$tool"
        echo "error: Executable already exists: $name (use --force to overwrite)" >&2
        exit 2
      fi
    done
    echo "$places" | while read -r place; do [ -z "$place" ] || rm -rf "$place"; done
    echo "# $wanted" > "$tool/uv-receipt.toml"
    for name in eosa eosa-mcp; do
      ln -sfn "$tool/bin/$name" "$bin/$name"
      echo "    { name = \\"$name\\", install-path = \\"$bin/$name\\" }," >> "$tool/uv-receipt.toml"
    done
    if [ "$old" != "$wanted" ] || [ -n "$reinstall" ]; then echo "\${3#eosa==}" > "$FAKE_HOME/eosa-version"; fi
    [ -z "$FAKE_EOSA_DEAD" ] && "$2" -I -c "import ctypes, uuid, zlib" || rm -f "$FAKE_HOME/eosa-version" ;;
  *) echo "unexpected uv $*" >> "$FAKE_CALLS"; exit 64 ;;
esac`,
  )
const userUv = fakeUv("user-uv", "$FAKE_UV_VERSION")
/**
 * It is in a virtual environment when that has its pyvenv.cfg.
 * A Python that fails on code that has one of the words in `lacks`, a shell expression. Without -I
 * it could import a uuid.py of the current directory, so that fails too. The user's
 * own was built without sqlite3, ssl, bz2 and lzma, as happens; eosa starts on it all the same.
 */
const fakePython = (name, version, lacks) =>
  fake(
    name,
    `[ "$1" != --version ] || { echo "Python ${version}"; exit 0; }
[ "$1 $2" = "-I -c" ] || exit 1
case "$3" in *base_prefix*) [ -e "\${0%/*}/../pyvenv.cfg" ]; exit ;; esac
for word in ${lacks}; do
  case "$*" in *"$word"*) echo "ModuleNotFoundError: No module named '$word'" >&2; exit 1 ;; esac
done`,
  )
const userPython = fakePython("user-python", "3.13.0", "sqlite3 ssl bz2 lzma")
const otherPython = fakePython("other-python", "3.14.0", "sqlite3")
const thinPython = fakePython("thin-python", "3.13.0", "uuid")
// Built without the development files of libffi or zlib.
const noCtypesPython = fakePython("no-ctypes-python", "3.13.0", "ctypes")
const noZlibPython = fakePython("no-zlib-python", "3.13.0", "zlib")
const ubuntuPython = fakePython("ubuntu-python", "3.12.3", "$FAKE_UBUNTU_LACKS")
// Ubuntu 26.04 with only python3-minimal: the python3 package completes this same Python.
const minimalPython = fakePython(
  "minimal-python",
  "3.14.4",
  '$(grep -qxF python3 "$FAKE_PACKAGES" || echo uuid ctypes)',
)

/** The pinned uv release for `cpu`: a tar.gz with one top directory. Its SHA-256. */
function uvArchive(cpu) {
  const name = `uv-${cpu}-unknown-linux-gnu.tar.gz`
  const top = join(root, `uv-archive-${cpu}/top`)
  mkdirSync(top, { recursive: true })
  const starts = `[ -z "$FAKE_PINNED_DEAD" ] && [ "$FAKE_CPU" = ${cpu} ] || exit 126`
  symlinkSync(fakeUv(`pinned-uv-${cpu}`, UV, starts), join(top, "uv"))
  const packed = spawnSync("tar", ["-czf", join(fakes, name), "-C", dirname(top), "top"], {
    encoding: "utf8",
  })
  assert.equal(packed.status, 0, packed.stderr)
  return createHash("sha256")
    .update(readFileSync(join(fakes, name)))
    .digest("hex")
}
const uvSha = { x86_64: uvArchive("x86_64"), aarch64: uvArchive("aarch64") }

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
 * An Ubuntu with Node.js, whose `run` starts the installer without a terminal. `packages` are the
 * installed ones, and `python` is the Python that uv finds besides Ubuntu's, or false. `sudo` is
 * "works", "denied" (it would need a password) or "missing".
 */
function machine({
  uv,
  python = userPython,
  packages = ["libatomic1"],
  sudo = "denied",
  cpu = "x86_64",
} = {}) {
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
    script
      .replaceAll("/etc/os-release", release)
      .replace(pin("UV_SHA256_x86_64"), uvSha.x86_64)
      .replace(pin("UV_SHA256_aarch64"), uvSha.aarch64)
      .replace(/^UBUNTU_PYTHON=.*$/mu, `UBUNTU_PYTHON=${ubuntuPython}`),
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
    FAKE_CPU: cpu,
    FAKE_ARCH: cpu === "aarch64" ? "arm64" : "amd64",
    FAKE_PYTHON: python || "",
    FAKE_UV_VERSION: uv ?? "",
  }
  const eosa = join(home, ".local/bin/eosa")
  const version = join(home, "eosa-version")
  const tool = join(home, ".local/share/uv/tools/eosa")
  return {
    bin,
    home,
    installer,
    eosa,
    mcp: join(home, ".local/bin/eosa-mcp"),
    /** uv's directory of eosa. */
    tool,
    /** What the installer keeps for eosa: the pinned uv, and its own record. */
    kept: join(home, ".local/share/goppi-eosa"),
    environment,
    /** Puts an eosa of `value` there, as uv installs it, or with null one that does not start. */
    setEosa(value) {
      mkdirSync(join(tool, "bin"), { recursive: true })
      writeFileSync(join(tool, "pyvenv.cfg"), "")
      for (const [name, target] of [
        ["python", userPython],
        ["eosa", join(fakes, "eosa")],
        ["eosa-mcp", join(fakes, "eosa")],
      ]) {
        rmSync(join(tool, "bin", name), { force: true })
        symlinkSync(target, join(tool, "bin", name))
      }
      for (const name of ["eosa", "eosa-mcp"]) {
        rmSync(join(home, ".local/bin", name), { force: true })
        symlinkSync(join(tool, "bin", name), join(home, ".local/bin", name))
      }
      const places = ["eosa", "eosa-mcp"].map(
        (name) => `    { name = "${name}", install-path = "${join(home, ".local/bin", name)}" },\n`,
      )
      const receipt = `# ${value ?? EOSA} ${userPython}\n${places.join("")}`
      writeFileSync(join(tool, "uv-receipt.toml"), receipt)
      if (value === null) rmSync(version, { force: true })
      else writeFileSync(version, `${value}\n`)
    },
    packages: () => readFileSync(installed, "utf8").split("\n").filter(Boolean),
    /** What an administrator does with the command the installer printed, which must be exact. */
    administratorRuns(output) {
      const [line] = manualLines(output)
      const names = /^sudo apt-get update && sudo apt-get install -y (.+)$/u.exec(line)[1]
      writeFileSync(installed, `${names.replaceAll(" ", "\n")}\n`, {
        flag: "a",
      })
    },
    eosaVersion: () => readFileSync(version, "utf8").trim(),
    run(args = [], extra = {}) {
      writeFileSync(calls, "")
      const result = spawnSync("bash", [installer, ...args], {
        encoding: "utf8",
        cwd: home,
        timeout: 30_000,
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
  // Python comes from Ubuntu. The other tests replace this path.
  assert.equal(pin("UBUNTU_PYTHON"), "/usr/bin/python3")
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
  const underSudo = machine().run(["--only", "goppi"], {
    FAKE_UID: "0",
    SUDO_USER: "someone",
  })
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
    const { status, output, calls } = machine().run(args, {
      FAKE_UID: "0",
      SUDO_USER: "someone",
    })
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
    const ubuntu = machine({
      python: false,
      packages: [],
      sudo: asRoot ? "missing" : "works",
    })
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
    const withPython = machine({
      python: false,
      packages: ["python3"],
      sudo,
    }).run()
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
    const ubuntu = machine({
      python: false,
      packages: ["libatomic1", "python3"],
      sudo: "works",
    })
    const { status, output, calls } = ubuntu.run(args, { FAKE_UV_BLIND: "1" })
    assert.equal(status, 9, output)
    assert.match(output, /uv still finds no Python 3\.12 or newer/u)
    assert.deepEqual(rights(calls), [])
  }
})

test("a Python without a module that eosa needs counts as none: Ubuntu's python3 is installed", () => {
  for (const [python, used] of [
    [minimalPython, minimalPython],
    [thinPython, ubuntuPython],
    [noCtypesPython, ubuntuPython],
    [noZlibPython, ubuntuPython],
  ]) {
    const ubuntu = machine({ python, packages: [], sudo: "works" })
    const { status, output, calls } = ubuntu.run(["--only", "eosa"])
    assert.equal(status, 0, output)
    assert.ok(output.includes(`The Python that uv found, ${python}, is not used`), output)
    assert.doesNotMatch(output, /found no Python/u)
    assert.deepEqual(rights(calls), throughSudo("python3"))
    assert.ok(installs(calls)[0].includes(` --python ${used} `), calls)
    for (const sudo of ["denied", "missing"]) {
      const refused = machine({ python, packages: [], sudo })
      const stopped = refused.run(["--only", "eosa"])
      assert.equal(stopped.status, 9, stopped.output)
      assert.deepEqual(manualLines(stopped.output), [manual("python3")])
      assert.deepEqual(installs(stopped.calls), [])
      refused.administratorRuns(stopped.output)
      const again = refused.run(["--only", "eosa"])
      assert.equal(again.status, 0, again.output)
      assert.deepEqual(rights(again.calls), [])
    }
  }
})

test("with python3 installed, Ubuntu's Python is used instead of an incomplete one before it", () => {
  const packages = ["libatomic1", "python3"]
  const ubuntu = machine({ python: thinPython, packages, sudo: "works" })
  const { status, output, calls } = ubuntu.run(["--only", "eosa"])
  assert.equal(status, 0, output)
  assert.deepEqual(rights(calls), [])
  assert.ok(installs(calls)[0].includes(` --python ${ubuntuPython} `), calls)
  // Ubuntu's own cannot be used either: it lacks a module too, or is too old.
  for (const lacks of ["uuid", "ctypes", "zlib", "version_info"]) {
    const broken = machine({ python: thinPython, packages, sudo: "works" })
    const stopped = broken.run(["--only", "eosa"], {
      FAKE_UBUNTU_LACKS: lacks,
    })
    assert.equal(stopped.status, 9, stopped.output)
    assert.ok(stopped.output.includes(`eosa cannot run on ${ubuntuPython}: it needs`))
    assert.ok(stopped.output.includes(`No module named '${lacks}'`), stopped.output)
    // The last line is what to do next.
    assert.match(
      stopped.output,
      /\n.*Repair that Python, or .* Then run this installer again\.\n$/u,
    )
    assert.doesNotMatch(stopped.output, /finds? no Python/u)
    assert.deepEqual(rights(stopped.calls), [])
    assert.deepEqual(installs(stopped.calls), [])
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

test("a package of another architecture neither hides nor replaces the computer's own", () => {
  const both = machine({
    packages: ["libatomic1", "libatomic1:i386"],
    sudo: "works",
  })
  const present = both.run(["--only", "goppi"])
  assert.equal(present.status, 0, present.output)
  assert.match(present.output, /libatomic1 is installed\./u)
  assert.deepEqual(rights(present.calls), [])
  const foreign = machine({ packages: ["libatomic1:i386"], sudo: "works" })
  const missing = foreign.run(["--only", "goppi"])
  assert.equal(missing.status, 0, missing.output)
  assert.deepEqual(rights(missing.calls), throughSudo("libatomic1"))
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

test("on aarch64, it downloads the uv for aarch64", () => {
  const ubuntu = machine({ cpu: "aarch64" })
  const { status, output, calls } = ubuntu.run(["--only", "eosa"])
  assert.equal(status, 0, output)
  assert.match(calls, /^curl .*\/uv-aarch64-unknown-linux-gnu\.tar\.gz$/mu)
})

test("a downloaded uv that has the pinned SHA-256 but does not start stops with exit 9", () => {
  const ubuntu = machine()
  const { status, output, calls } = ubuntu.run(["--only", "eosa"], {
    FAKE_PINNED_DEAD: "1",
  })
  assert.equal(status, 9, output)
  assert.match(output, new RegExp(`uv ${UV} was installed in .* but does not start`))
  assert.deepEqual(installs(calls), [])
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
    // Nothing of an archive that was not checked is unpacked.
    for (const name of [`uv-${UV}`, `uv-${UV}.partial`])
      assert.ok(!existsSync(join(ubuntu.kept, name)), name)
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
  writeFileSync(ubuntu.eosa, "#!/bin/sh\necho something else\n", {
    mode: 0o755,
  })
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
  assert.doesNotMatch(replaced.output, /does not start/u)
  assert.equal(
    replaced.output.match(/eosa 0\.0\.1 at .* is from an earlier run of this installer/gu).length,
    1,
  )
  assert.equal(installs(replaced.calls).length, 1)
  assert.doesNotMatch(replaced.calls, /--reinstall/u)
  assert.equal(readFileSync(record, "utf8"), `eosa ${EOSA} ${ubuntu.eosa}\n`)
  // Its own that does not start, for example because its Python was removed.
  ubuntu.setEosa(null)
  const repaired = ubuntu.run(["--only", "eosa"])
  assert.equal(repaired.status, 0, repaired.output)
  assert.match(repaired.output, /earlier run of this installer and does not start\. Replacing it/u)
  assert.equal(installs(repaired.calls).length, 1)
  assert.equal(ubuntu.eosaVersion(), EOSA)
  // The user has installed another version there since.
  ubuntu.setEosa("0.0.2")
  const kept = ubuntu.run(["--only", "eosa"])
  assert.equal(kept.status, 10, kept.output)
  assert.deepEqual(installs(kept.calls), [])
})

test("the code number of an eosa changes neither which one is kept nor the record", () => {
  for (const code of [" (code 2a91313b7fef)", " (code unknown)"]) {
    const ubuntu = machine({ uv: UV })
    ubuntu.setEosa(`${EOSA}${code}`)
    const kept = ubuntu.run(["--only", "eosa"])
    assert.equal(kept.status, 0, kept.output)
    assert.match(kept.output, /is already installed at .*, and is kept as it is/u)
    assert.ok(kept.output.includes(`eosa ${EOSA}${code} is installed at ${ubuntu.eosa}`))
    assert.deepEqual(installs(kept.calls), [])
  }
  // One that this installer installed, with a code number, and then one of an earlier run.
  const ubuntu = machine({ uv: UV })
  const record = join(ubuntu.kept, "installed")
  const coded = { FAKE_EOSA_CODE: " (code 2a91313b7fef)" }
  assert.equal(ubuntu.run(["--only", "eosa"], coded).status, 0)
  assert.equal(readFileSync(record, "utf8"), `eosa ${EOSA} ${ubuntu.eosa}\n`)
  // The installer of 0.0.6 writes the number into its record, if its eosa prints one.
  for (const written of ["", coded.FAKE_EOSA_CODE]) {
    ubuntu.setEosa("0.0.1")
    writeFileSync(record, `eosa 0.0.1${written} ${ubuntu.eosa}\n`)
    const replaced = ubuntu.run(["--only", "eosa"], coded)
    assert.equal(replaced.status, 0, replaced.output)
    assert.match(replaced.output, /eosa 0\.0\.1 at .* is from an earlier run of this installer/u)
    assert.equal(installs(replaced.calls).length, 1)
  }
  // The user's own of another version, and text that only looks like the pinned version.
  for (const other of [
    `${EOSA}1 (code 2a91313b7fef)`,
    `${EOSA} (code 2a91313b7fef) extra`,
    `${EOSA}\n (code 2a91313b7fef)`,
    `${EOSA}  (code 2a91313b7fef)`,
  ]) {
    const own = machine({ uv: UV })
    own.setEosa(other)
    const { status, output, calls } = own.run(["--only", "eosa"])
    assert.equal(status, 10, output)
    assert.deepEqual(installs(calls), [])
  }
})

test("its own eosa that never started is recorded with a version, and the next run repairs it", () => {
  const ubuntu = machine({ uv: UV })
  const record = join(ubuntu.kept, "installed")
  const first = ubuntu.run(["--only", "eosa"], { FAKE_EOSA_DEAD: "1" })
  assert.equal(first.status, 11, first.output)
  assert.equal(readFileSync(record, "utf8"), `eosa ${EOSA} ${ubuntu.eosa}\n`)
  const again = ubuntu.run(["--only", "eosa"])
  assert.equal(again.status, 0, again.output)
  assert.doesNotMatch(again.output, /did not install it/u)
  assert.equal(ubuntu.eosaVersion(), EOSA)
})

const WRAPPER = "#!/bin/sh\n# the user's own\nexit 1\n"
/** What the user can have put in the place of a command; each gives what must stay the same. */
const USERS_OWN = {
  "a file"(path) {
    writeFileSync(path, WRAPPER, { mode: 0o755 })
    return () => lstatSync(path).isFile() && readFileSync(path, "utf8") === WRAPPER
  },
  "a file that is not executable"(path) {
    writeFileSync(path, WRAPPER)
    return () => lstatSync(path).isFile() && readFileSync(path, "utf8") === WRAPPER
  },
  "a link to a file"(path) {
    const target = `${path}-wrapper`
    writeFileSync(target, WRAPPER, { mode: 0o755 })
    symlinkSync(target, path)
    return () => readlinkSync(path) === target && readFileSync(target, "utf8") === WRAPPER
  },
  "a link to nothing"(path) {
    symlinkSync("/nowhere/eosa", path)
    return () => readlinkSync(path) === "/nowhere/eosa"
  },
  // It leads to uv's eosa, but the link itself is the user's.
  "a link to a link to uv's"(path) {
    const target = `${path}-link`
    symlinkSync(join(dirname(path), "../share/uv/tools/eosa/bin/eosa"), target)
    symlinkSync(target, path)
    return () => readlinkSync(path) === target
  },
  "a link into a directory beside uv's"(path) {
    const target = join(dirname(path), "../share/uv/tools/eosa-mine/bin", basename(path))
    symlinkSync(target, path)
    return () => readlinkSync(path) === target
  },
  // The directory `gone` is not there, so the link leads to nothing.
  "a link through a missing directory"(path) {
    const target = `${dirname(dirname(path))}/share/uv/tools/eosa/gone/../../mine/bin/${basename(path)}`
    symlinkSync(target, path)
    return () => readlinkSync(path) === target
  },
  "a link to another name in uv's directory"(path) {
    const target = join(dirname(path), "../share/uv/tools/eosa/bin/my")
    if (existsSync(dirname(target))) writeFileSync(target, WRAPPER, { mode: 0o755 })
    symlinkSync(target, path)
    return () => readlinkSync(path) === target
  },
  "a link to another directory in uv's"(path) {
    const target = join(dirname(path), "../share/uv/tools/eosa/mine", basename(path))
    symlinkSync(target, path)
    return () => readlinkSync(path) === target
  },
  "a directory"(path) {
    mkdirSync(path)
    writeFileSync(join(path, "notes"), WRAPPER)
    return () => readFileSync(join(path, "notes"), "utf8") === WRAPPER
  },
}
/** The commands the installer printed to move something of the user, as pasted into a terminal. */
function pasteMoves(output) {
  const lines = output.split("\n").filter((line) => /^ {2}mv /u.test(line))
  for (const line of lines) {
    const moved = spawnSync("bash", ["-c", line], { encoding: "utf8" })
    assert.equal(moved.status, 0, `${line}\n${moved.stderr}`)
  }
  return lines.length
}
const pinned = (ubuntu, version) =>
  writeFileSync(
    ubuntu.installer,
    readFileSync(ubuntu.installer, "utf8").replace(
      /^EOSA_VERSION=.*$/mu,
      `EOSA_VERSION=${version}`,
    ),
  )

test("what the user put in the place of eosa or eosa-mcp stays, with exit 10 and what to do", () => {
  for (const [what, put] of Object.entries(USERS_OWN)) {
    const changes = ["a file", "a link to a file"].includes(what)
      ? ["nothing", "the version", "the Python"]
      : ["the version"]
    for (const change of changes) {
      for (const command of ["eosa", "mcp"]) {
        const label = `${what} for ${command}, changed: ${change}`
        const ubuntu = machine({ uv: UV })
        assert.equal(ubuntu.run(["--only", "eosa"]).status, 0)
        const path = ubuntu[command]
        rmSync(path)
        const same = put(path)
        // The eosa inside uv's directory is broken.
        rmSync(join(ubuntu.home, "eosa-version"))
        if (change === "the version") pinned(ubuntu, "9.9.9")
        const extra = change === "the Python" ? { FAKE_PYTHON: otherPython } : {}
        let output
        for (let time = 0; time < 2; time += 1) {
          const run = ubuntu.run(["--only", "eosa"], extra)
          const { status, calls } = run
          output = run.output
          assert.equal(status, 10, `${label}\n${output}`)
          assert.ok(same(), label)
          assert.deepEqual(installs(calls), [])
          assert.ok(output.includes(`what this installer does not know as uv's: ${path}.`), output)
          assert.doesNotMatch(output, /Replacing it|from an earlier run/u)
          assert.match(output, /Then run this installer again\.\n$/u)
        }
        assert.equal(pasteMoves(output), 1)
        assert.ok(lstatSync(`${path}.mine`), label)
        const after = ubuntu.run(["--only", "eosa"], extra)
        assert.equal(after.status, 0, `${label}\n${after.output}`)
        assert.equal(ubuntu.eosaVersion(), change === "the version" ? "9.9.9" : EOSA)
        for (const own of [ubuntu.eosa, ubuntu.mcp])
          assert.ok(readlinkSync(own).startsWith(`${ubuntu.tool}/`), label)
      }
    }
  }
})

test("a first install does not replace what is in the place of its commands either", () => {
  for (const [what, put] of Object.entries(USERS_OWN)) {
    if (what === "a link to a link to uv's") continue
    for (const command of ["eosa", "mcp"]) {
      const ubuntu = machine({
        uv: UV,
        python: false,
        packages: [],
        sudo: "works",
      })
      const same = put(ubuntu[command])
      const { status, output, calls } = ubuntu.run(["--only", "eosa"])
      assert.equal(status, 10, `${what} for ${command}\n${output}`)
      assert.ok(same(), what)
      assert.deepEqual(installs(calls), [])
      // Ubuntu's python3 is not installed for an eosa that is not.
      assert.deepEqual(rights(calls), [])
      assert.equal(pasteMoves(output), 1)
      const after = ubuntu.run(["--only", "eosa"])
      assert.equal(after.status, 0, after.output)
    }
  }
})

test("what the user put where uv had its commands before stays, with exit 10", () => {
  for (const version of [EOSA, "9.9.9"]) {
    for (const quote of ['"', "'"]) {
      const ubuntu = machine({ uv: UV })
      const before = join(ubuntu.home, "before")
      const first = ubuntu.run(["--only", "eosa"], { UV_TOOL_BIN_DIR: before })
      assert.equal(first.status, 0, first.output)
      for (const name of ["eosa", "eosa-mcp"]) {
        rmSync(join(before, name))
        writeFileSync(join(before, name), WRAPPER, { mode: 0o755 })
      }
      const receipt = join(ubuntu.tool, "uv-receipt.toml")
      writeFileSync(receipt, readFileSync(receipt, "utf8").replaceAll('"', quote))
      pinned(ubuntu, version)
      const { status, output, calls } = ubuntu.run(["--only", "eosa"])
      assert.equal(status, 10, output)
      assert.deepEqual(installs(calls), [])
      for (const name of ["eosa", "eosa-mcp"])
        assert.equal(readFileSync(join(before, name), "utf8"), WRAPPER)
      assert.equal(pasteMoves(output), 2)
      const after = ubuntu.run(["--only", "eosa"])
      assert.equal(after.status, 0, after.output)
      assert.equal(readFileSync(join(before, "eosa.mine"), "utf8"), WRAPPER)
    }
  }
})

test("a receipt of uv that cannot be read stops before uv deletes what it names", () => {
  for (const [what, change] of [
    ["an escape", (text) => text.replaceAll('path = "/', 'path = "\\u002f')],
    // uv writes one on each line.
    ["two places on a line", (text) => text.replace(" },\n", " },")],
    ["no permission", undefined],
  ]) {
    if (change === undefined && process.getuid() === 0) continue
    const ubuntu = machine({ uv: UV })
    assert.equal(ubuntu.run(["--only", "eosa"]).status, 0)
    const receipt = join(ubuntu.tool, "uv-receipt.toml")
    if (change === undefined) chmodSync(receipt, 0)
    else writeFileSync(receipt, change(readFileSync(receipt, "utf8")))
    pinned(ubuntu, "9.9.9")
    const { status, output, calls } = ubuntu.run(["--only", "eosa"])
    assert.equal(status, 10, `${what}\n${output}`)
    assert.match(output, /uv-receipt\.toml does not say in a known way/u)
    assert.deepEqual(installs(calls), [])
    assert.equal(pasteMoves(output), 1)
    const after = ubuntu.run(["--only", "eosa"])
    assert.equal(after.status, 0, `${what}\n${after.output}`)
    assert.equal(ubuntu.eosaVersion(), "9.9.9")
    assert.ok(existsSync(join(`${ubuntu.tool}.mine`, "bin/eosa")))
  }
})

test("colours that the user forces on uv neither hide what is the user's nor uv's own eosa", () => {
  for (const extra of [
    { FORCE_COLOR: "1" },
    { FORCE_COLOR: "0" },
    { CLICOLOR_FORCE: "1" },
    { CLICOLOR_FORCE: "0" },
  ]) {
    const label = JSON.stringify(extra)
    for (const [what, command, before] of [
      ["a file", "mcp", true],
      ["a link to a file", "eosa", true],
      ["a link to nothing", "mcp", false],
    ]) {
      const ubuntu = machine({ uv: UV })
      if (before) {
        assert.equal(ubuntu.run(["--only", "eosa"]).status, 0)
        rmSync(ubuntu[command])
      }
      const same = USERS_OWN[what](ubuntu[command])
      pinned(ubuntu, "9.9.9")
      const { status, output, calls } = ubuntu.run(["--only", "eosa"], extra)
      assert.equal(status, 10, `${label}, ${what}\n${output}`)
      assert.ok(same(), `${label}, ${what}`)
      assert.deepEqual(installs(calls), [])
      assert.ok(output.includes(`${ubuntu[command]}.`), output)
    }
    const ubuntu = machine({ uv: UV })
    assert.equal(ubuntu.run(["--only", "eosa"]).status, 0)
    rmSync(join(ubuntu.home, "eosa-version"))
    const { status, output } = ubuntu.run(["--only", "eosa"], extra)
    assert.equal(status, 0, `${label}\n${output}`)
    assert.equal(ubuntu.eosaVersion(), EOSA)
  }
})

test("a directory of uv with a control character stops before anything is installed", () => {
  for (const name of [
    "UV_TOOL_BIN_DIR",
    "UV_TOOL_DIR",
    "XDG_BIN_HOME",
    "XDG_DATA_HOME",
    "HOME",
    "colours",
  ]) {
    // The shell drops a line break at the end of what it reads.
    for (const end of name === "colours" ? [""] : ["\u001b[39m", "\u0001", "\n", "\n/bin"]) {
      const ubuntu = machine({ uv: UV, python: false, packages: [], sudo: "works" })
      // Or a uv that does not know NO_COLOR.
      const extra = end ? { [name]: `${ubuntu.home}/own${end}` } : { FAKE_UV_COLOURS: "1" }
      const { status, output, calls } = ubuntu.run(["--only", "eosa"], extra)
      assert.equal(status, 10, JSON.stringify(extra) + output)
      assert.match(output, /control character/u)
      assert.deepEqual([...installs(calls), ...rights(calls)], [])
    }
  }
})

test("with a relative directory of uv, what the user put there stays, wherever uv works", () => {
  for (const name of ["UV_TOOL_BIN_DIR", "UV_TOOL_DIR"]) {
    for (const working of [undefined, "elsewhere"]) {
      const ubuntu = machine({ uv: UV })
      mkdirSync(join(ubuntu.home, "elsewhere"))
      const extra = { [name]: "own" }
      if (working) extra.UV_WORKING_DIR = join(ubuntu.home, working)
      const first = ubuntu.run(["--only", "eosa"], extra)
      assert.equal(first.status, 0, first.output)
      const bin = name === "UV_TOOL_BIN_DIR" ? join(ubuntu.home, "own") : dirname(ubuntu.eosa)
      rmSync(join(bin, "eosa-mcp"))
      const same = USERS_OWN["a file"](join(bin, "eosa-mcp"))
      pinned(ubuntu, "9.9.9")
      const { status, output } = ubuntu.run(["--only", "eosa"], extra)
      assert.equal(status, 10, output)
      assert.ok(same())
      assert.equal(pasteMoves(output), 1)
      const after = ubuntu.run(["--only", "eosa"], extra)
      assert.equal(after.status, 0, after.output)
      assert.equal(ubuntu.eosaVersion(), "9.9.9")
    }
  }
})

test("what the user put beside a data directory that is not there stays", () => {
  // uv makes the missing directory, and only then its `..` leads to the user's file.
  const ubuntu = machine({ uv: UV })
  const extra = { XDG_DATA_HOME: join(ubuntu.home, "xdg/data"), UV_TOOL_DIR: ubuntu.tool }
  const [bin, path] = [join(ubuntu.home, "xdg/bin"), join(ubuntu.home, "xdg/bin/eosa-mcp")]
  mkdirSync(bin, { recursive: true })
  const same = USERS_OWN["a link to nothing"](path)
  const first = ubuntu.run(["--only", "eosa"], extra)
  assert.equal(first.status, 10, first.output)
  assert.ok(same())
  assert.equal(pasteMoves(first.output), 1)
  const after = ubuntu.run(["--only", "eosa"], extra)
  assert.equal(after.status, 0, after.output)
  rmSync(path)
  const file = USERS_OWN["a file"](path)
  rmSync(join(ubuntu.home, "eosa-version"))
  rmSync(extra.XDG_DATA_HOME, { recursive: true })
  const { status, output } = ubuntu.run(["--only", "eosa"], extra)
  assert.equal(status, 10, output)
  assert.ok(file())
})

test("what the user put in a directory that uv names through a missing one stays", () => {
  const ubuntu = machine({ uv: UV })
  const place = join(ubuntu.home, "place")
  mkdirSync(place)
  const same = USERS_OWN["a link to nothing"](join(place, "eosa-mcp"))
  const extra = { UV_TOOL_BIN_DIR: `${place}/gone/..` }
  const { status, output, calls } = ubuntu.run(["--only", "eosa"], extra)
  assert.equal(status, 10, output)
  assert.ok(same())
  assert.deepEqual(installs(calls), [])
  assert.equal(pasteMoves(output), 1)
  assert.equal(ubuntu.run(["--only", "eosa"], extra).status, 0)
})

test("a file of the user in uv's directory stays when its own eosa is repaired or replaced", () => {
  for (const change of ["broken", "the version"]) {
    for (const link of [undefined, "eosa", "mcp"]) {
      const label = `${change}, link: ${link}`
      const ubuntu = machine({ uv: UV })
      assert.equal(ubuntu.run(["--only", "eosa"]).status, 0)
      const my = join(ubuntu.tool, "bin/my")
      writeFileSync(my, WRAPPER, { mode: 0o755 })
      if (link) {
        rmSync(ubuntu[link])
        symlinkSync(my, ubuntu[link])
      }
      if (change === "broken") rmSync(join(ubuntu.home, "eosa-version"))
      else pinned(ubuntu, "9.9.9")
      if (link) {
        const stopped = ubuntu.run(["--only", "eosa"])
        assert.equal(stopped.status, 10, `${label}\n${stopped.output}`)
        assert.equal(pasteMoves(stopped.output), 1)
      }
      const { status, output } = ubuntu.run(["--only", "eosa"])
      assert.equal(status, 0, `${label}\n${output}`)
      assert.equal(readFileSync(my, "utf8"), WRAPPER, label)
      assert.equal(ubuntu.eosaVersion(), change === "broken" ? EOSA : "9.9.9")
    }
  }
})

test("when uv cannot repair its own eosa, the printed command lets uv start without it", () => {
  const ubuntu = machine({ uv: UV })
  const first = ubuntu.run(["--only", "eosa"], { FAKE_UV_FAILS: "1" })
  assert.equal(first.status, 10, first.output)
  assert.equal(pasteMoves(first.output), 0)
  assert.equal(ubuntu.run(["--only", "eosa"]).status, 0)
  rmSync(join(ubuntu.home, "eosa-version"))
  const { status, output } = ubuntu.run(["--only", "eosa"], { FAKE_UV_FAILS: "1" })
  assert.equal(status, 10, output)
  assert.match(output, /uv could not install/u)
  assert.equal(pasteMoves(output), 1)
  assert.ok(existsSync(join(`${ubuntu.tool}.mine`, "bin/eosa")))
  const after = ubuntu.run(["--only", "eosa"])
  assert.equal(after.status, 0, after.output)
})

test("a directory in the place of uv's that uv did not make stays, with exit 10", () => {
  const ubuntu = machine({ uv: UV, python: false, packages: [], sudo: "works" })
  // An earlier run can have installed eosa in another directory of uv.
  mkdirSync(ubuntu.kept, { recursive: true })
  writeFileSync(join(ubuntu.kept, "installed"), `eosa ${EOSA} /elsewhere/eosa\n`)
  mkdirSync(ubuntu.tool, { recursive: true })
  writeFileSync(join(ubuntu.tool, "notes"), "mine")
  const { status, output, calls } = ubuntu.run(["--only", "eosa"])
  assert.equal(status, 10, output)
  assert.match(output, /can be your own/u)
  assert.deepEqual([...installs(calls), ...rights(calls)], [])
  assert.equal(pasteMoves(output), 1)
  const after = ubuntu.run(["--only", "eosa"])
  assert.equal(after.status, 0, after.output)
  assert.equal(readFileSync(join(`${ubuntu.tool}.mine`, "notes"), "utf8"), "mine")
  // One thing that uv made there is enough.
  const made = ["bin/python", "uv-receipt.toml", "pyvenv.cfg"]
  for (const part of made) {
    const other = machine({ uv: UV })
    other.setEosa(null)
    for (const name of made) if (name !== part) rmSync(join(other.tool, name))
    const run = other.run(["--only", "eosa", "--eosa-package", "eosa==9.9.9"])
    assert.equal(run.status, 0, `only ${part}\n${run.output}`)
  }
})

test("its own eosa is replaced without a receipt, and when the user's cd prints something", () => {
  for (const [receipt, extra] of [
    [false, {}],
    [true, { "BASH_FUNC_cd%%": '() { builtin cd "$@" && pwd; }' }],
  ]) {
    const ubuntu = machine({ uv: UV })
    assert.equal(ubuntu.run(["--only", "eosa"]).status, 0)
    if (!receipt) rmSync(join(ubuntu.tool, "uv-receipt.toml"))
    pinned(ubuntu, "9.9.9")
    const { status, output } = ubuntu.run(["--only", "eosa"], extra)
    assert.equal(status, 0, output)
    assert.equal(ubuntu.eosaVersion(), "9.9.9")
  }
})

test("uv's directory of eosa without permission is named as the cause", (context) => {
  if (process.getuid() === 0) return context.skip("root can open every directory")
  for (const part of ["", "bin"]) {
    const ubuntu = machine({ uv: UV })
    assert.equal(ubuntu.run(["--only", "eosa"]).status, 0)
    const closed = join(ubuntu.tool, part)
    chmodSync(closed, 0)
    const { status, output, calls } = ubuntu.run(["--only", "eosa"])
    chmodSync(closed, 0o755)
    assert.equal(status, 10, output)
    assert.match(output, /share\/uv\/tools\/eosa\/bin cannot be opened/u)
    assert.equal(pasteMoves(output), 0)
    assert.deepEqual(installs(calls), [])
    assert.equal(ubuntu.run(["--only", "eosa"]).status, 0)
  }
})

test("a relative link to uv's command is uv's", () => {
  const ubuntu = machine({ uv: UV })
  assert.equal(ubuntu.run(["--only", "eosa"]).status, 0)
  rmSync(ubuntu.mcp)
  symlinkSync("../share/uv/tools/eosa/bin/eosa-mcp", ubuntu.mcp)
  pinned(ubuntu, "9.9.9")
  const { status, output } = ubuntu.run(["--only", "eosa"])
  assert.equal(status, 0, output)
})

test("a file that appears while Python is installed stays too", () => {
  const ubuntu = machine({
    uv: UV,
    python: false,
    packages: [],
    sudo: "works",
  })
  const apt = join(ubuntu.bin, "apt-get")
  rmSync(apt)
  writeFileSync(apt, `#!/bin/sh\necho mine > "${ubuntu.mcp}"\nexec "${system["apt-get"]}" "$@"\n`, {
    mode: 0o755,
  })
  const { status, output, calls } = ubuntu.run(["--only", "eosa"])
  assert.equal(status, 10, output)
  assert.equal(readFileSync(ubuntu.mcp, "utf8"), "mine\n")
  assert.deepEqual(installs(calls), [])
})

test("the uv command it prints for the user's own uv eosa comes after one that keeps eosa-mcp", () => {
  const ubuntu = machine({ uv: UV })
  ubuntu.setEosa("0.0.1")
  rmSync(ubuntu.mcp)
  writeFileSync(ubuntu.mcp, WRAPPER)
  const { status, output } = ubuntu.run(["--only", "eosa"])
  assert.equal(status, 10, output)
  assert.ok(output.indexOf("  mv ") > 0 && output.indexOf("  mv ") < output.indexOf("uv tool"))
  assert.equal(pasteMoves(output), 1)
  assert.equal(readFileSync(`${ubuntu.mcp}.mine`, "utf8"), WRAPPER)
})

test("an eosa of the user that says the pinned version but fails is named, with what to do", () => {
  const ubuntu = machine({ uv: UV })
  assert.equal(ubuntu.run(["--only", "eosa"]).status, 0)
  rmSync(ubuntu.eosa)
  const own = `#!/bin/sh\n[ "$1" = --version ] && echo "eosa ${EOSA}"\n`
  writeFileSync(ubuntu.eosa, own, { mode: 0o755 })
  const { status, output } = ubuntu.run(["--only", "eosa"])
  assert.equal(status, 11, output)
  assert.ok(output.includes(`${ubuntu.eosa} is not a link that uv made`), output)
  assert.equal(readFileSync(ubuntu.eosa, "utf8"), own)
  assert.equal(pasteMoves(output), 1)
  assert.equal(ubuntu.run(["--only", "eosa"]).status, 0)
})

test("a relative directory for uv's commands ends, and works", () => {
  const ubuntu = machine({ uv: UV })
  ubuntu.setEosa("0.0.1")
  mkdirSync(ubuntu.kept, { recursive: true })
  writeFileSync(join(ubuntu.kept, "installed"), `eosa 0.0.1 ${ubuntu.eosa}\n`)
  const { status, output } = ubuntu.run(["--only", "eosa"], {
    UV_TOOL_BIN_DIR: "relative/bin",
  })
  assert.equal(status, 0, output)
  // The eosa of the earlier run is in another place.
  assert.doesNotMatch(output, /Replacing it/u)
})

test("the printed mv command works for a path with spaces and quotes, and takes a free name", () => {
  const ubuntu = machine({ uv: UV })
  const bin = join(ubuntu.home, 'my own $HOME\'s "bin"')
  const extra = { UV_TOOL_BIN_DIR: bin }
  mkdirSync(bin)
  symlinkSync("/nowhere", join(bin, "eosa"))
  writeFileSync(join(bin, "eosa-mcp"), WRAPPER)
  writeFileSync(join(bin, "eosa.mine"), "an older one")
  symlinkSync("/nowhere", join(bin, "eosa.mine-2"))
  const { status, output } = ubuntu.run(["--only", "eosa"], extra)
  assert.equal(status, 10, output)
  assert.equal(pasteMoves(output), 2)
  assert.equal(readFileSync(join(bin, "eosa.mine"), "utf8"), "an older one")
  assert.equal(readlinkSync(join(bin, "eosa.mine-3")), "/nowhere")
  assert.equal(readFileSync(join(bin, "eosa-mcp.mine"), "utf8"), WRAPPER)
  const after = ubuntu.run(["--only", "eosa"], extra)
  assert.equal(after.status, 0, after.output)
})

test("an eosa of the user that states another version gets a command that keeps it", () => {
  const ubuntu = machine({ uv: UV })
  assert.equal(ubuntu.run(["--only", "eosa"]).status, 0)
  rmSync(ubuntu.eosa)
  const own = "#!/bin/sh\necho eosa 0.0.1\n"
  writeFileSync(ubuntu.eosa, own, { mode: 0o755 })
  const { status, output } = ubuntu.run(["--only", "eosa"])
  assert.equal(status, 10, output)
  // uv would overwrite it.
  assert.doesNotMatch(output, /uv tool install/u)
  assert.equal(pasteMoves(output), 1)
  assert.equal(readFileSync(`${ubuntu.eosa}.mine`, "utf8"), own)
  assert.equal(ubuntu.run(["--only", "eosa"]).status, 0)
})

test("with the pinned version starting, nothing is installed, whatever eosa-mcp is", () => {
  const ubuntu = machine({ uv: UV })
  assert.equal(ubuntu.run(["--only", "eosa"]).status, 0)
  rmSync(ubuntu.mcp)
  const same = USERS_OWN["a file"](ubuntu.mcp)
  const { status, output, calls } = ubuntu.run(["--only", "eosa"])
  assert.equal(status, 0, output)
  assert.ok(same())
  assert.deepEqual(installs(calls), [])
})

test("its own eosa is repaired when a part of uv's directory or a link is gone", () => {
  // The home can be a link. The pinned uv writes its links through it, and uv 0.4.0 without it.
  for (const home of ["real", "a link", "a link, resolved by uv"]) {
    for (const [what, parts, instead] of [
      ["uv's directory of eosa", (ubuntu) => [ubuntu.tool]],
      ["uv's whole directory", (ubuntu) => [dirname(dirname(ubuntu.tool))]],
      ["the link to Python", (ubuntu) => [join(ubuntu.tool, "bin/python")]],
      [
        "a Python that starts",
        (ubuntu) => [join(ubuntu.tool, "bin/python")],
        "#!/bin/sh\nexit 1\n",
      ],
      ["the target of the link to Python", (ubuntu) => [join(ubuntu.tool, "bin/python")], null],
      ["pyvenv.cfg", (ubuntu) => [join(ubuntu.tool, "pyvenv.cfg")]],
      ["uv's receipt", (ubuntu) => [join(ubuntu.tool, "uv-receipt.toml")]],
      [
        "Python and uv's receipt",
        (ubuntu) => [join(ubuntu.tool, "bin/python"), join(ubuntu.tool, "uv-receipt.toml")],
      ],
      ["the link eosa", (ubuntu) => [ubuntu.eosa]],
      ["both links", (ubuntu) => [ubuntu.eosa, ubuntu.mcp]],
      [
        "Python and both links",
        (ubuntu) => [join(ubuntu.tool, "bin/python"), ubuntu.eosa, ubuntu.mcp],
      ],
      ["uv's directory and the link eosa", (ubuntu) => [ubuntu.tool, ubuntu.eosa]],
    ]) {
      const ubuntu = machine({ uv: UV })
      const through = `${ubuntu.home}-link`
      symlinkSync(ubuntu.home, through)
      const extra = home !== "real" ? { HOME: through, FAKE_HOME: through } : {}
      assert.equal(ubuntu.run(["--only", "eosa"], extra).status, 0)
      if (home === "a link, resolved by uv")
        for (const name of ["eosa", "eosa-mcp"]) {
          const link = join(ubuntu.home, ".local/bin", name)
          rmSync(link)
          symlinkSync(join(ubuntu.tool, "bin", name), link)
        }
      for (const path of parts(ubuntu)) rmSync(path, { recursive: true })
      if (instead) writeFileSync(parts(ubuntu)[0], instead, { mode: 0o755 })
      if (instead === null) symlinkSync("/nowhere/python", parts(ubuntu)[0])
      rmSync(join(ubuntu.home, "eosa-version"))
      const { status, output } = ubuntu.run(["--only", "eosa"], extra)
      assert.equal(status, 0, `without ${what}, home: ${home}\n${output}`)
      assert.equal(ubuntu.eosaVersion(), EOSA)
      assert.ok(existsSync(ubuntu.eosa) && existsSync(ubuntu.mcp))
    }
  }
})

test("another version is installed over its own working eosa without --force", () => {
  const ubuntu = machine({ uv: UV })
  assert.equal(ubuntu.run(["--only", "eosa"]).status, 0)
  pinned(ubuntu, "9.9.9")
  const { status, output, calls } = ubuntu.run(["--only", "eosa"])
  assert.equal(status, 0, output)
  assert.match(output, /is from an earlier run of this installer\. Replacing it with eosa 9\.9\.9/u)
  assert.doesNotMatch(calls, /--force|--reinstall/u)
  assert.equal(ubuntu.eosaVersion(), "9.9.9")
})

test("the record of another package that does not start has its version, or says unknown", () => {
  for (const [wanted, recorded] of [
    ["eosa==0.0.5", "eosa 0.0.5"],
    ["/a directory/eosa.whl", "eosa unknown"],
  ]) {
    const ubuntu = machine({ uv: UV })
    const args = ["--only", "eosa", "--eosa-package", wanted]
    const first = ubuntu.run(args, { FAKE_EOSA_DEAD: "1" })
    assert.equal(first.status, 11, first.output)
    const record = readFileSync(join(ubuntu.kept, "installed"), "utf8")
    assert.equal(record, `${recorded} ${ubuntu.eosa}\n`)
    const again = ubuntu.run(["--only", "eosa"])
    assert.equal(again.status, 0, again.output)
    assert.equal(ubuntu.eosaVersion(), EOSA)
  }
})

test("the record without a version that 0.0.6 left means eosa 0.0.6", () => {
  // Also with a later eosa pinned, as the next releases have.
  for (const pinned of [EOSA, "9.9.9"]) {
    for (const [version, status, installed] of [
      [null, 0, pinned],
      ["0.0.6", 0, pinned],
      ["0.0.5", 10, "0.0.5"],
      ["0.0.7", pinned === "0.0.7" ? 0 : 10, "0.0.7"],
    ]) {
      const ubuntu = machine({ uv: UV })
      const text = readFileSync(ubuntu.installer, "utf8")
      writeFileSync(ubuntu.installer, text.replace(/^EOSA_VERSION=.*$/mu, `EOSA_VERSION=${pinned}`))
      ubuntu.setEosa(version)
      mkdirSync(ubuntu.kept, { recursive: true })
      const record = join(ubuntu.kept, "installed")
      writeFileSync(record, ` ${ubuntu.eosa}\n`)
      const { status: code, output, calls } = ubuntu.run(["--only", "eosa"])
      assert.equal(code, status, output)
      assert.equal(ubuntu.eosaVersion(), installed)
      const kept = status === 10 || version === pinned
      assert.equal(installs(calls).length, kept ? 0 : 1, calls)
      assert.equal(/--reinstall/u.test(calls), version === null)
      if (!kept) assert.equal(readFileSync(record, "utf8"), `eosa ${pinned} ${ubuntu.eosa}\n`)
    }
  }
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

test("a successful run ends with how to install Pi when goppi is there, and no other run names Pi", () => {
  const command = `npm install -g --ignore-scripts @earendil-works/pi-coding-agent@${pin("PI_VERSION")}`
  const ending = `goppi installer: goppi does not include Pi. To evaluate with Pi, install Pi ${pin("PI_VERSION")}:\n  ${command}\n`
  for (const args of [[], ["--only", "goppi"]]) {
    const { status, output, calls } = machine({ uv: UV }).run(args)
    assert.equal(status, 0, output)
    assert.ok(output.endsWith(ending), output)
    assert.doesNotMatch(calls, /pi-coding-agent/u)
  }
  // goppi is there, and the run that installed it stopped at eosa, before it named Pi.
  const split = machine({ uv: UV })
  const stopped = split.run([], { FAKE_UV_FAILS: "1" })
  assert.equal(stopped.status, 10, stopped.output)
  assert.doesNotMatch(stopped.output, /\bPi\b/u)
  const failed = split.run(["--only", "eosa"], { FAKE_UV_FAILS: "1" })
  assert.equal(failed.status, 10, failed.output)
  assert.doesNotMatch(failed.output, /\bPi\b/u)
  const finished = split.run(["--only", "eosa"])
  assert.equal(finished.status, 0, finished.output)
  assert.ok(finished.output.endsWith(ending), finished.output)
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
