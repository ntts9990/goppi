#!/usr/bin/env bash
# goppi installer for Ubuntu 24.04 and 26.04. It installs two commands: goppi runs evaluations, and
# eosa checks their results. Run it yourself, after reading it:
#
#   bash install-ubuntu.sh               # goppi and eosa
#   bash install-ubuntu.sh --only goppi  # goppi without eosa
#   bash install-ubuntu.sh --only eosa   # eosa without goppi, and without Node.js
#   bash install-ubuntu.sh --node 24     # for goppi, use a Node.js 24 on PATH, or install one
#   bash install-ubuntu.sh --node 26     # the same with 26; both are supported, see step 2
#
# In order, it does these steps. --only goppi leaves out step 5; --only eosa does only 5 and 6,
# and 7 when goppi is already installed.
#   1. installs Ubuntu's libatomic1 package with `sudo apt-get` when it is missing. nodejs.org's
#      Node.js 26 does not start without it.
#   2. uses the Node.js 24 or 26 on your PATH as it is; with --node, only one of that major. A
#      Node.js 26 older than 26.15.1 is not used: it has CVE-2026-143945, memory corruption in
#      JSON.parse(). Without --node, the installer then stops and installs nothing more; update
#      that Node.js, or choose --node 24 or --node 26. When an earlier run of this installer
#      installed that Node.js, --node 26 or --node 24 links ~/.local/bin to a new one. When no
#      Node.js can be used, it installs one: the major given with --node, or without it Node.js
#      26. It is nodejs.org's release pinned below, checked against the pinned SHA-256 and
#      nodejs.org's SHASUMS256.txt, whose signature gpgv checks against the Node.js release keys.
#      It goes under ~/.local/share/goppi-node, with node, npm and npx linked from ~/.local/bin.
#      No other Node.js is changed, and no shell file is edited.
#      Its npm installs global packages into ~/.local, so goppi lands beside node in ~/.local/bin.
#   3. runs `npm install -g @ntts9990/goppi@<this release>`, without sudo.
#   4. runs `goppi try --human` in a temporary directory, removed afterwards, as a first check.
#   5. runs `uv tool install eosa==<the version pinned below>`, then `eosa capabilities --json` as
#      a first check, which uses no model and no network.
#      It uses the uv on your PATH when that is 0.4.0 or newer. If uv is missing or too old, it
#      downloads the release pinned below, checked against the pinned SHA-256, into
#      ~/.local/share/goppi-eosa. It does not put that uv on your PATH, and does not change yours.
#      eosa runs on a Python 3.12 or newer that uv finds. Only when uv finds none, or one without
#      uuid, ctypes or zlib, which eosa needs to start, the installer uses Ubuntu's python3
#      package, and installs it with `sudo apt-get` when it is missing. Ubuntu's python3-minimal
#      alone is such a Python. The installer downloads no other Python.
#      An eosa of the pinned version is kept as it is. An eosa that an earlier run of this
#      installer installed is replaced with the pinned version, also when it does not start. Any
#      other eosa is left as it is: the installer then stops and says how to replace it. The same
#      holds for a file or link of your own in the place of the command eosa or eosa-mcp.
#   6. checks that your PATH finds the installed commands, and the Node.js it used before any other
#      node, since goppi starts with the first node on PATH. If not, it prints the line to run.
#   7. says how to install Pi. goppi runs the Pi or Claude Code that you install; this installer
#      installs neither.
#
# --package and --eosa-package replace the goppi and the eosa package, to test this script before a
# release.
#
# Run it as yourself, not with sudo. It uses administrator rights only for apt-get, and only to
# install libatomic1 in step 1 and python3 in step 5, each only in the case given there. Without a
# terminal (an agent running it), sudo does not prompt: when it needs a password, the installer
# stops and prints the apt-get command for you to run.
#
# If one of goppi and eosa could not be installed, it prints which one is installed and the command
# to run next. Running it again is safe: present parts are kept, and goppi is installed again.
# Exit codes: 0 installed; 2 an option or the system is not supported; 3 libatomic1 could not be
# installed; 4 Node.js could not be installed; 5 npm could not install goppi; 6 goppi try failed;
# 7 the Node.js 26 on PATH is older than 26.15.1 and --node was not given, so nothing more was
# installed; 8 goppi is installed, but your PATH finds a Node.js 26 older than 26.15.1 first;
# 9 uv or Python could not be installed for eosa; 10 eosa could not be installed, or another eosa
# was left as it is; 11 eosa capabilities failed.
set -euo pipefail

# The goppi release this installer belongs to; the README links it under the tag v<this version>.
GOPPI_VERSION=0.0.7
# The eosa release it installs: the same major.minor as goppi; the patch can differ.
EOSA_VERSION=0.0.7
# The commands that this eosa has, for a new EOSA_VERSION too: the entry points of its package. uv
# puts a link to each in one directory.
EOSA_COMMANDS="eosa eosa-mcp"
# The Pi version that goppi supports. A quality test compares it with package.json.
PI_VERSION=1.8.0
# nodejs.org releases this installer installs, with the SHA-256 of each Linux archive. The default
# is the release's .nvmrc version (a quality test keeps them equal).
NODE_DEFAULT_MAJOR=26
NODE_24_VERSION=24.24.0
NODE_26_VERSION=26.15.1
NODE_SHA256_24_X64=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937
NODE_SHA256_24_ARM64=b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8
NODE_SHA256_26_X64=1866b4e5a0116e006cdffd40c32980429760613406df18fa5e8900efd0a662cd
NODE_SHA256_26_ARM64=445cbe20f8dd106dabd470c81bcb0f7758684dac81dc2b68dffcb8af6de927b5
# The Node.js release keys (github.com/nodejs/release-keys, gpg-only-active-keys/pubring.kbx).
RELEASE_KEYS_URL=https://raw.githubusercontent.com/nodejs/release-keys/55afc97b126f104b8d265b4501f0b945230a33f0/gpg-only-active-keys/pubring.kbx
RELEASE_KEYS_SHA256=bb8e51afef919d60bd3731086d61e075a065877a05f0f93cbaf9e8dbe67535ad
# For eosa: the oldest uv it uses, the uv (github.com/astral-sh/uv) it installs when there is none
# to use, with the SHA-256 of each Linux archive, and the oldest Python that eosa runs on.
UV_MINIMUM=0.4.0
UV_VERSION=0.13.17
UV_SHA256_x86_64=aed32e5d7f83da8d91dc5cd266791282eb2c4d0393ae825d26786d1cf72ac55c
UV_SHA256_aarch64=2eefc2d3869caf3d37b709ac7c06b5edf41fedae286a0c0d98f62ee20f8980b4
PYTHON_MINIMUM=3.12
# The Python of Ubuntu's python3 package.
UBUNTU_PYTHON=/usr/bin/python3

say() { printf 'goppi installer: %s\n' "$*"; }
stop() {
  local code=$1
  shift
  printf 'goppi installer: %s\n' "$@" >&2
  exit "$code"
}

usage() {
  sed -n '2,/^set -e/{/^set -e/d;s/^# \{0,1\}//;p;}' "$0"
}

only=both
node_choice=""
package="@ntts9990/goppi@${GOPPI_VERSION}"
eosa_package="eosa==${EOSA_VERSION}"
again="bash install-ubuntu.sh"
while [ $# -gt 0 ]; do
  case "$1" in
    --only)
      [ $# -ge 2 ] || stop 2 "--only needs goppi or eosa."
      [ "$only" = both ] ||
        stop 2 "--only was given more than once. To install both goppi and eosa, leave --only out."
      only=$2
      case "$only" in goppi | eosa) ;; *) stop 2 "--only takes goppi or eosa, not $only." ;; esac
      shift 2
      ;;
    --node)
      [ $# -ge 2 ] || stop 2 "--node needs 24 or 26."
      node_choice=$2
      shift 2
      ;;
    --package)
      [ $# -ge 2 ] || stop 2 "--package needs an npm package spec."
      package=$2
      shift 2
      ;;
    --eosa-package)
      [ $# -ge 2 ] || stop 2 "--eosa-package needs a package that uv can install."
      eosa_package=$2
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *) stop 2 "Unknown option $1." "$(usage)" ;;
  esac
done
case "$node_choice" in "" | 24 | 26) ;; *) stop 2 "--node takes 24 or 26, not $node_choice." ;; esac
[ -z "$node_choice" ] || again="$again --node $node_choice"
[ "$only" != eosa ] || [ -z "$node_choice" ] ||
  stop 2 "--node chooses the Node.js for goppi, and --only eosa installs none. Leave one of them out."

if [ "$(id -u)" = 0 ] && [ -n "${SUDO_USER:-}" ]; then
  case "$only" in
    goppi) packages=libatomic1 ;;
    eosa) packages=python3 ;;
    *) packages="libatomic1 and python3" ;;
  esac
  stop 2 "Run this installer as $SUDO_USER, without sudo: it installs into your home and uses sudo only to install Ubuntu's $packages when needed."
fi

cleanup=()
# What this run did, in the words of the report after a failure.
goppi_state="was not installed"
eosa_state="was not installed"

# --- The system --------------------------------------------------------------------------------
[ "$(uname -s)" = Linux ] || stop 2 "This installer is for Ubuntu 24.04 and 26.04."
os_id=$(. /etc/os-release 2>/dev/null && printf '%s' "${ID:-}")
os_version=$(. /etc/os-release 2>/dev/null && printf '%s' "${VERSION_ID:-}")
case "$os_id $os_version" in
  "ubuntu 24.04" | "ubuntu 26.04") ;;
  *)
    stop 2 "This installer is for Ubuntu 24.04 and 26.04; this is ${os_id:-an unknown system} ${os_version}." \
      "Elsewhere, install Node.js 24.x, or 26.15.1 or newer 26.x, from nodejs.org, nvm or fnm, then run: npm install -g @ntts9990/goppi@latest" \
      "For eosa, install uv, then run: uv tool install eosa@latest"
    ;;
esac
case "$(uname -m)" in
  x86_64) arch=x64 ;;
  aarch64) arch=arm64 ;;
  *) stop 2 "nodejs.org's Linux builds this installer uses are for x86_64 and aarch64, not $(uname -m)." ;;
esac
if command -v curl >/dev/null 2>&1; then
  fetch() { curl -fsSL --retry 2 -o "$2" "$1"; }
elif command -v wget >/dev/null 2>&1; then
  fetch() { wget -q -O "$2" "$1"; }
else
  fetch() { return 1; }
fi

# --- Where things go ---------------------------------------------------------------------------
local_bin="$HOME/.local/bin"
node_home="$HOME/.local/share/goppi-node"
# The uv downloaded for eosa, and the record of the eosa this installer installed.
eosa_home="${node_home%/*}/goppi-eosa"
original_path=$PATH
export PATH="$local_bin:$PATH"

# --- Ubuntu's packages, for steps 1 and 5 ------------------------------------------------------
package_installed() {
  # The native architecture's package: with i386 enabled, a bare name lists both.
  [ "$(dpkg-query -W -f='${db:Status-Status}' "$1:$(dpkg --print-architecture)" 2>/dev/null)" = installed ]
}

# Installs package $2 with apt-get when it is missing, and stops with exit code $1 when it cannot.
# $3 is what the command printed for the user installs, when that is more than $2. Nothing else in
# this installer uses administrator rights.
install_package() {
  local code=$1 package=$2 manual sudo apt
  manual="sudo apt-get update && sudo apt-get install -y ${3:-$2}"
  if package_installed "$package"; then
    say "$package is installed."
    return
  fi
  apt=(apt-get)
  if [ "$package" = python3 ]; then
    # It brings tzdata, which asks for the time zone where none was ever set, as in a container.
    # sudo does not pass this variable on, so env sets it behind sudo.
    apt=(env DEBIAN_FRONTEND=noninteractive apt-get)
  fi
  # A failing third-party source must not keep the Ubuntu archive's package from installing.
  if [ "$(id -u)" = 0 ]; then
    say "Installing $package with apt-get."
    apt-get update -qq || true
    "${apt[@]}" install -y -qq "$package" ||
      stop "$code" "apt-get could not install $package. Fix apt, then run this installer again."
  elif command -v sudo >/dev/null 2>&1; then
    # Without a terminal, sudo must not wait for a password nobody can type.
    if [ -t 0 ]; then
      sudo=(sudo)
    else
      sudo=(sudo -n)
    fi
    say "Installing $package with sudo apt-get. Administrator rights are used only to install Ubuntu packages."
    "${sudo[@]}" apt-get update -qq || true
    "${sudo[@]}" "${apt[@]}" install -y -qq "$package" ||
      stop "$code" "sudo apt-get could not install $package. Run this yourself (or ask an administrator to):" \
        "  $manual" "then run this installer again."
  else
    stop "$code" "$package is missing and sudo is not available. Ask an administrator to run:" \
      "  $manual" "then run this installer again."
  fi
  package_installed "$package" || stop "$code" "$package is still not installed. Run: $manual"
}

# --- eosa, for step 5 --------------------------------------------------------------------------
# Downloads $1, checks it against the SHA-256 $2 and unpacks it into $3, a directory of eosa_home.
download_for_eosa() {
  local url=$1 sha256=$2 target=$3 name=${1##*/} work
  work=$(mktemp -d)
  cleanup+=("$work")
  say "Downloading $name from github.com."
  fetch "$url" "$work/archive.tar.gz" || stop 9 "Could not download $url (curl or wget is needed)."
  [ "$(sha256sum "$work/archive.tar.gz" | cut -d' ' -f1)" = "$sha256" ] ||
    stop 9 "The downloaded $name does not match the SHA-256 pinned in this installer."
  rm -rf "$target.partial"
  mkdir -p "$target.partial"
  tar -xzf "$work/archive.tar.gz" -C "$target.partial" --strip-components=1 ||
    stop 9 "Could not unpack $name."
  rm -rf "$target"
  mv "$target.partial" "$target"
}

# Sets uv to the one on PATH when it is recent enough, and otherwise to the pinned one.
find_uv() {
  local version="" sha_var
  if uv=$(command -v uv); then
    version=$("$uv" --version 2>/dev/null | cut -d' ' -f2) || version=""
    if [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] &&
      [ "$(printf '%s\n' "$UV_MINIMUM" "$version" | sort -V | head -n 1)" = "$UV_MINIMUM" ]; then
      say "Using uv $version at $uv."
      return
    fi
    say "uv ${version:-of unknown version} at $uv is not used, because eosa needs uv $UV_MINIMUM or newer. It is left as it is."
  fi
  uv="$eosa_home/uv-$UV_VERSION/uv"
  if [ "$("$uv" --version 2>/dev/null | cut -d' ' -f2)" != "$UV_VERSION" ]; then
    sha_var="UV_SHA256_$(uname -m)"
    download_for_eosa \
      "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-$(uname -m)-unknown-linux-gnu.tar.gz" \
      "${!sha_var}" "${uv%/*}"
    [ "$("$uv" --version 2>/dev/null | cut -d' ' -f2)" = "$UV_VERSION" ] ||
      stop 9 "uv $UV_VERSION was installed in ${uv%/*} but does not start."
  fi
  say "Using uv $UV_VERSION at $uv, which is not on your PATH."
}

# Prints a Python that uv finds outside virtual environments. The user's uv settings can allow only
# Pythons that uv itself installed. When there is none of those, the system's is used all the same.
uv_python() {
  "$uv" python find --system --no-project ">=$PYTHON_MINIMUM" 2>/dev/null ||
    env -u UV_MANAGED_PYTHON "$uv" python find --python-preference only-system \
      --system --no-project ">=$PYTHON_MINIMUM"
}

# Whether eosa can start on the Python $1. These are the modules it always imports that a Python can
# lack: Ubuntu's python3-minimal has no uuid and no ctypes, and a Python built without the
# development files of libffi or zlib has no ctypes or no zlib. Such a build often lacks sqlite3,
# ssl, bz2 or lzma too. eosa starts without those, so they are not asked for here.
python_usable() {
  "$1" -I -c "import ctypes, sys, uuid, zlib; sys.exit(sys.version_info < (${PYTHON_MINIMUM/./, }))"
}

# Sets python to the one that uv finds. When there is none, or one that eosa cannot run on, it
# installs Ubuntu's python3 if that is missing.
find_python() {
  if ! python=$(uv_python 2>/dev/null); then
    say "uv found no Python $PYTHON_MINIMUM or newer."
  elif ! python_usable "$python" 2>/dev/null; then
    say "The Python that uv found, $python, is not used: it lacks uuid, ctypes or zlib, and eosa does not start without them."
    python=""
  fi
  if [ -z "$python" ]; then
    install_package 9 python3
    python=$(uv_python) ||
      stop 9 "Ubuntu's python3 is installed, but uv still finds no Python $PYTHON_MINIMUM or newer. The cause is in the lines above."
    # uv can still find the other Python before Ubuntu's.
    if ! python_usable "$python" 2>/dev/null; then
      python=$UBUNTU_PYTHON
      python_usable "$python" ||
        stop 9 "Ubuntu's python3 is installed, but eosa cannot run on $python: it needs Python $PYTHON_MINIMUM or newer with uuid, ctypes and zlib. The cause is in the lines above." \
          "Repair that Python, or put a complete Python $PYTHON_MINIMUM or newer first on your PATH. Then run this installer again."
    fi
  fi
  say "Using $("$python" --version 2>&1) at $python."
}

# Prints the path $1 without symbolic links in its directories, also when the last ones are gone.
physical() {
  local directory=$1 rest=""
  case "$directory" in /*) ;; *) directory="$PWD/$directory" ;; esac
  until [ -d "${directory:-/}" ]; do
    rest="/${directory##*/}$rest"
    directory=${directory%/*}
  done
  directory=$(cd "${directory:-/}" >/dev/null && pwd -P) && printf '%s%s' "${directory%/}" "$rest"
}

# Prints the directory that `uv tool dir $1` names. uv puts colour codes in it when the user has set
# FORCE_COLOR or CLICOLOR_FORCE; uv 0.4.0 does that also with --color never, but not with NO_COLOR.
uv_directory() {
  local directory rest
  directory=$(NO_COLOR=1 "$uv" tool dir "$@") || return 1
  # uv can print a relative UV_TOOL_BIN_DIR or UV_TOOL_DIR as it is.
  case "$directory" in /*) ;; *) directory="$PWD/$directory" ;; esac
  # Without colours uv leaves out control characters, so what it makes the path of counts too.
  case "$directory$PWD$HOME${UV_TOOL_BIN_DIR-}${UV_TOOL_DIR-}${XDG_BIN_HOME-}${XDG_DATA_HOME-}" in
    *[[:cntrl:]]*) return 1 ;;
  esac
  # From XDG_DATA_HOME uv makes <that>/../bin, which leads nowhere until uv has made what is missing.
  case "$directory/" in */../*) rest="$directory/" && mkdir -p "${rest%/../*}" || return 1 ;; esac
  printf '%s' "$directory"
}

# Whether $1 is a link to the command of the same name in uv's directory of eosa, $eosa_tool. uv
# 0.4.0 writes the link without the symbolic links in its path, and the pinned uv with them. Only the
# link itself counts: one of the user's can lead there through another place.
is_uv_link() {
  local target directory tool
  [ -L "$1" ] && target=$(readlink "$1") && [ "${target##*/}" = "${1##*/}" ] || return 1
  case "$target" in /*) ;; *) target="${1%/*}/$target" ;; esac
  directory=$(physical "${target%/*}") && tool=$(physical "$eosa_tool") || return 1
  [ "$directory" = "$tool/bin" ]
}

# Whether $1 looks like a command that uv put there, where uv itself is not known.
like_uv_link() {
  case "$(readlink "$1")" in */eosa/bin/"${1##*/}") return 0 ;; *) return 1 ;; esac
}

# Prints the command that moves $1 to a name that is free, for the user to paste.
move_line() {
  local to="$1.mine" n=2
  while is_there "$to"; do
    to="$1.mine-$n"
    n=$((n + 1))
  done
  printf "  mv '%s' '%s'\n" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")" "$(printf '%s' "$to" | sed "s/'/'\\\\''/g")"
}

# Whether something is at $1, also a link to nothing.
is_there() { [ -e "$1" ] || [ -L "$1" ]; }

# Stops when something that uv did not put there is where uv puts a command of eosa now, or where it
# put one before. uv replaces the first without a word when it has installed eosa before, and a link
# to nothing always. It deletes what is at the second, which its receipt names.
keep_users_commands() {
  local name path line seen="" list="" places=() paths=() receipt="$eosa_tool/uv-receipt.toml"
  physical "$eosa_tool/bin" >/dev/null ||
    stop 10 "$eosa_package was not installed, because $eosa_tool/bin cannot be opened. uv keeps eosa there." \
      "Give yourself access to it. Then run this installer again."
  # uv deletes the whole directory with --force, and uv 0.4.0 also without it.
  if is_there "$eosa_tool" && ! is_there "$eosa_tool/bin/python" &&
    [ ! -e "$receipt" ] && [ ! -e "$eosa_tool/pyvenv.cfg" ]; then
    {
      say "$eosa_package was not installed, because uv would delete $eosa_tool. That has nothing that uv makes there, so it can be your own. To keep it, run:"
      move_line "$eosa_tool"
    } >&2
    stop 10 "Then run this installer again."
  fi
  for name in $EOSA_COMMANDS; do places+=("$eosa_dir/$name"); done
  if [ -e "$receipt" ]; then
    while IFS= read -r line; do
      # TOML has a path between " when it has no " and no \, and otherwise mostly between '. uv
      # writes one on each line.
      [[ "$line" != *install-path*install-path* ]] || line=""
      if [[ "$line" =~ install-path\ =\ \"([^\"\\]+)\" ]] || [[ "$line" =~ install-path\ =\ \'([^\']+)\' ]]; then
        places+=("${BASH_REMATCH[1]}")
      else
        {
          say "$eosa_package was not installed, because $receipt does not say in a known way where uv put the commands of eosa."
          say "uv would delete what is there now, also when it is your own, so nothing was changed. To let uv start without it, run:"
          move_line "$eosa_tool"
        } >&2
        stop 10 "Then run this installer again."
      fi
    done < <(grep install-path "$receipt" || [ -r "$receipt" ] || echo "install-path unreadable")
  fi
  for path in "${places[@]}"; do
    if is_there "$path" && ! is_uv_link "$path"; then
      # The two can be the same place through a symbolic link.
      line="$(physical "${path%/*}")/${path##*/}"
      case "$seen" in *"<$line>"*) continue ;; esac
      seen="$seen<$line>"
      paths+=("$path")
      list="${list:+$list and }$path"
    fi
  done
  [ -n "$list" ] || return 0
  {
    say "$eosa_package was not installed, because uv would replace or delete what this installer does not know as uv's: $list."
    say "It is not a link to the command of the same name in $eosa_tool/bin, as uv makes it, so it was left as it is. To keep it under another name, run:"
    for path in "${paths[@]}"; do move_line "$path"; done
  } >&2
  stop 10 "Then run this installer again."
}

# The output $1 of `eosa --version` without the code number that eosa releases after 0.0.6 add. Any
# other text stays, also a line break or a second space before the number, so that it matches no version.
without_code() {
  if [[ "$1" =~ [^[:space:]]\ \(code\ ([0-9a-f]{12}|unknown)\)$ ]]; then echo "${1% (code *}"; else echo "$1"; fi
}

# Whether PATH has an eosa to keep. Stops at one that is neither the pinned version nor the one in
# the record this installer writes: the version and the path of the eosa it installed. Sets own to
# what that one is, when it is there.
keep_eosa() {
  local found version record name path moves=()
  # --eosa-package asks for that package, whatever is there.
  [ "$eosa_package" = "eosa==$EOSA_VERSION" ] && found=$(command -v eosa) || return 1
  version=$("$found" --version 2>/dev/null) || version=""
  version=$(without_code "$version")
  # The installer of 0.0.6 keeps the code number in its record.
  record=$(sed -E 's/^(eosa [^ ]+) \(code ([0-9a-f]{12}|unknown)\) /\1 /' "$eosa_home/installed" 2>/dev/null) || record=""
  # The installer of 0.0.6 left the version out when its eosa did not start. It was the first one
  # to install eosa, and installed only eosa 0.0.6.
  case "$record" in " /"*) record="eosa 0.0.6$record" ;; esac
  if [ "$version" = "eosa $EOSA_VERSION" ]; then
    say "$version is already installed at $found, and is kept as it is."
  # Its own can also be one that does not start, for example when its Python was removed.
  elif [ "${record#eosa * }" = "$found" ] && [ "${version:-${record% "$found"}} $found" = "$record" ]; then
    own_path=$found
    own="${record% "$found"} at $found is from an earlier run of this installer$([ -n "$version" ] || echo " and does not start")."
    return 1
  else
    [[ "$version" =~ ^eosa\ [0-9]+\.[0-9.]+$ ]] || version="An eosa that does not state its version"
    say "$version is already at $found. This installer did not install it, so it was left as it is." >&2
    # uv could overwrite what is not its own, so that has to move first.
    for name in $EOSA_COMMANDS; do
      path="${found%/*}/$name"
      ! is_there "$path" || like_uv_link "$path" || moves+=("$path")
    done
    if [ ${#moves[@]} -gt 0 ]; then
      say "If you made what is there yourself, run this first to keep it under another name:" >&2
      for path in "${moves[@]}"; do move_line "$path" >&2; done
    fi
    ! like_uv_link "$found" ||
      say "To replace it, run this if uv installed it: uv tool install 'eosa==$EOSA_VERSION'" >&2
    stop 10 "If another tool installed it, remove it with that tool. Then run this installer again."
  fi
}

install_eosa() {
  local eosa_dir eosa_tool check version name path own="" own_path="" options=()
  # uv must not download a Python by itself: find_python installs Ubuntu's when there is none.
  export UV_PYTHON_DOWNLOADS=never
  # uv would take a relative path from there, and this script from the current directory.
  unset UV_WORKING_DIR UV_WORKING_DIRECTORY
  if ! keep_eosa; then
    find_uv
    eosa_dir=$(uv_directory --bin) && eosa_tool=$(uv_directory) ||
      stop 10 "uv does not say where it installs commands and tools, or the path has a control character, such as a line break." \
        "Check the paths that '$uv tool dir --bin' and '$uv tool dir' print. Then run this installer again."
    eosa_tool="${eosa_tool%/}/eosa"
    # uv can have an eosa in a directory that PATH does not include.
    PATH="$PATH:$eosa_dir"
    if ! keep_eosa; then
      # Before find_python, so that nothing is installed for an eosa that cannot be.
      keep_users_commands
      find_python
      [ -z "$own" ] || [ "$(physical "${own_path%/*}")" != "$(physical "$eosa_dir")" ] ||
        say "$own Replacing it with eosa $EOSA_VERSION."
      # Of an eosa that does not start or has no receipt, uv can say that it is already installed, or
      # that its own links are in the way. With both options it makes everything new, also in the place
      # of a file of the user, so this comes only after the check, which is made again here. --force
      # deletes also what the user put in uv's directory of eosa, so it is left out when --reinstall
      # is enough: with a receipt, and a Python that runs in its virtual environment.
      if [ ! -e "$eosa_tool/uv-receipt.toml" ] || ! "$eosa_dir/eosa" --version >/dev/null 2>&1; then
        [ ! -e "$eosa_tool" ] || options=(--force --reinstall)
        for name in $EOSA_COMMANDS; do [ ! -L "$eosa_dir/$name" ] || options=(--force --reinstall); done
        [ ! -e "$eosa_tool/uv-receipt.toml" ] ||
          ! "$eosa_tool/bin/python" -I -c 'import sys; sys.exit(sys.prefix == sys.base_prefix)' 2>/dev/null ||
          options=(--reinstall)
      fi
      say "Running uv tool install $eosa_package."
      keep_users_commands
      "$uv" tool install ${options[@]+"${options[@]}"} --python "$python" "$eosa_package" || {
        say "uv could not install $eosa_package. The cause is in the lines above." >&2
        [ ${#options[@]} -gt 0 ] && is_there "$eosa_tool" || exit 10
        say "If the cause is in $eosa_tool, run this to let uv start without that:" >&2
        move_line "$eosa_tool" >&2
        stop 10 "Then run this installer again."
      }
      hash -r
      command -v eosa >/dev/null 2>&1 || stop 10 "uv installed $eosa_package, but $eosa_dir has no eosa."
      mkdir -p "$eosa_home"
      # An eosa that does not start does not say its version. The record has one all the same, so
      # that the next run knows this eosa as its own.
      if ! version=$(eosa --version 2>/dev/null) || [ -z "$version" ]; then
        case "$eosa_package" in eosa==*) version="eosa ${eosa_package#eosa==}" ;; *) version="eosa unknown" ;; esac
      fi
      printf '%s %s\n' "$(without_code "$version")" "$(command -v eosa)" > "$eosa_home/installed"
    fi
  fi
  eosa_state="is installed, but its first check did not pass"
  check=$(mktemp -d)
  cleanup+=("$check")
  say "Running eosa capabilities --json."
  if ! eosa capabilities --json >"$check/out.txt" 2>&1; then
    tail -n 20 "$check/out.txt" >&2
    path=$(command -v eosa)
    if ! like_uv_link "$path"; then
      say "eosa capabilities failed, and $path is not a link that uv made, so it can be the cause. If you made it yourself, run this to keep it under another name:" >&2
      move_line "$path" >&2
      stop 11 "Then run this installer again."
    fi
    stop 11 "eosa capabilities failed. The cause is in the lines above."
  fi
  eosa_state="is installed"
  say "$(eosa --version) is installed at $(command -v eosa), and eosa capabilities passed."
}

# --- PATH, for step 6 --------------------------------------------------------------------------
path_line() {
  if [ "$1" = "$local_bin" ]; then
    printf '  export PATH="$HOME/.local/bin:$PATH"\n'
  else
    printf '  export PATH="%s:$PATH"\n' "$1"
  fi
}

# Whether this terminal's PATH includes $2, the directory of the commands $1; if not, says how to.
on_path() {
  case ":$original_path:" in *":$2:"*) return 0 ;; esac
  say "$1 in $2, which this terminal's PATH does not include. Run this now, and in each new terminal:"
  path_line "$2"
  if [ "$2" = "$local_bin" ]; then
    if grep -qs '\.local/bin' "$HOME/.profile"; then
      say "From your next login (log out and back in), Ubuntu's ~/.profile adds ~/.local/bin by itself."
    else
      say "To keep it, add that line to ~/.profile."
    fi
  fi
  return 1
}

# How this terminal reaches what is installed. Returns 8 when goppi would run with a Node.js 26
# without the JSON.parse() fix.
path_advice() {
  local goppi_dir="" eosa_dir="" other_node="" other_version="" first_node lead=Next
  [ "$goppi_state" = "was not installed" ] || goppi_dir=$(dirname "$(command -v goppi)")
  [ "$eosa_state" = "was not installed" ] || eosa_dir=$(dirname "$(command -v eosa)")
  # goppi starts with the first node on PATH, so this terminal's PATH must find the one used here.
  if [ -n "$goppi_dir" ] && [ "$ours" = true ]; then
    first_node=$(PATH=$original_path && command -v node) || first_node=""
    if [ -n "$first_node" ] && [ "$(readlink -f "$first_node")" != "$(readlink -f "$(command -v node)")" ]; then
      other_node=$first_node
      other_version=$(PATH=$original_path && node --version 2>/dev/null) || other_version=""
      other_version=${other_version#v}
    fi
  fi
  if [ -n "$other_node" ]; then
    say "This terminal's PATH finds $other_node (Node.js ${other_version:-of unknown version}) before $local_bin, and goppi would run with it. Put $local_bin first; run this now, and in each new terminal:"
    path_line "$local_bin"
    say "To keep it, add that line to your shell's startup file, after any line that adds $(dirname "$other_node") to PATH."
    lead=Then
    # The same line reaches an eosa beside goppi.
    [ "$eosa_dir" != "$local_bin" ] || eosa_dir=""
  elif [ -n "$goppi_dir" ] && [ "$goppi_dir" = "$eosa_dir" ]; then
    on_path "goppi and eosa are" "$goppi_dir" || lead=Then
    eosa_dir=""
  elif [ -n "$goppi_dir" ]; then
    on_path "goppi is" "$goppi_dir" || lead=Then
  fi
  [ -z "$eosa_dir" ] || on_path "eosa is" "$eosa_dir" || lead=Then
  if [ "$only" = goppi ] && ! command -v eosa >/dev/null 2>&1; then
    say "Without eosa, you can read goppi's results, but the step that checks them again does not run. To add eosa: bash install-ubuntu.sh --only eosa"
  fi
  if [ -n "$goppi_dir" ]; then say "$lead: goppi try --human"; else say "$lead: eosa --help"; fi
  if [ -n "$other_version" ] && node_lacks_json_parse_fix "$other_version"; then
    printf 'goppi installer: %s\n' \
      "goppi is installed, but $other_node is Node.js $other_version, which has CVE-2026-143945." \
      "goppi runs with it until $local_bin comes first on PATH, as above." >&2
    return 8
  fi
}

# After a run for both stops with exit code $1: what is installed, and what to run next.
report_failure() {
  say "goppi $goppi_state. eosa $eosa_state."
  if [ "$goppi_state" = "is installed" ]; then
    say "When you have corrected the cause above, run: bash install-ubuntu.sh --only eosa"
    path_advice || true
  else
    # Exit 7 has printed its own commands.
    [ "$1" = 7 ] || say "When you have corrected the cause above, run: $again"
    # Where the command printed at exit 3 also names python3, eosa alone would stop for that.
    [ "$1 $packages" = "3 libatomic1 python3" ] ||
      say "To install only eosa now, run: bash install-ubuntu.sh --only eosa"
  fi
}

on_exit() {
  local code=$?
  rm -rf ${cleanup[@]+"${cleanup[@]}"}
  case "$only $code" in "both 0" | "both 2" | "both 8") ;; both*) report_failure "$code" >&2 ;; esac
  exit "$code"
}
trap on_exit EXIT

# --- Pi, for step 7 ----------------------------------------------------------------------------
pi_advice() {
  say "goppi does not include Pi. To evaluate with Pi, install Pi $PI_VERSION:"
  printf '  npm install -g --ignore-scripts @earendil-works/pi-coding-agent@%s\n' "$PI_VERSION"
}

if [ "$only" = eosa ]; then
  install_eosa
  path_advice
  # The run that installed goppi can have stopped at eosa, before step 7.
  if command -v goppi >/dev/null 2>&1; then pi_advice; fi
  exit 0
fi

# --- 1. libatomic1 -----------------------------------------------------------------------------
packages=libatomic1
if [ "$only" = both ] && ! package_installed libatomic1 && ! package_installed python3 &&
  ! eosa --version >/dev/null 2>&1; then
  # Step 5 can need python3. A user without rights then asks an administrator once, not twice.
  packages="libatomic1 python3"
fi
install_package 3 libatomic1 "$packages"

# --- 2. Node.js --------------------------------------------------------------------------------
working_node_major() {
  local version
  command -v node >/dev/null 2>&1 || return 1
  version=$(node --version 2>/dev/null) || return 1
  case "$version" in v24.* | v26.*) printf '%s' "${version#v}" ;; *) return 1 ;; esac
}

# Whether a version such as 26.14.0 is a Node.js 26 release before 26.15.1. Those have
# CVE-2026-143945, memory corruption in JSON.parse(); Node.js 24 does not.
node_lacks_json_parse_fix() {
  local major minor patch
  IFS=. read -r major minor patch <<<"$1"
  patch=${patch%%[!0-9]*}
  [ "$major" = 26 ] && { [ "$minor" -lt 15 ] || { [ "$minor" = 15 ] && [ "${patch:-0}" -lt 1 ]; }; }
}

ours=false
node_version=""
found_version=""
if found_version=$(working_node_major); then
  node_path=$(command -v node)
  found_ours=false
  case "$(readlink -f "$node_path")" in "$node_home"/*) found_ours=true ;; esac
  # What becomes of the Node.js found when this run installs another one.
  if [ "$found_ours" = true ]; then
    kept="It stays in $node_home, and node, npm and npx in $local_bin are linked to the Node.js installed now."
  else
    kept="It is left as it is."
  fi
  if [ -n "$node_choice" ] && [ "$node_choice" != "${found_version%%.*}" ]; then
    say "Node.js $found_version at $node_path is not used, because --node $node_choice was given. $kept"
  elif node_lacks_json_parse_fix "$found_version"; then
    # One that an earlier run of this installer put in place: only --node replaces its links.
    [ -n "$node_choice" ] || [ "$found_ours" = false ] ||
      stop 7 "Node.js $found_version at $node_path has CVE-2026-143945 (memory corruption in JSON.parse()); Node.js 26.15.1 fixes it." \
        "goppi was not installed. An earlier run of this installer installed that Node.js, and this run replaces it only when you ask. Run this installer again with one of these:" \
        "  bash install-ubuntu.sh --node 26   (installs Node.js $NODE_26_VERSION and links node, npm and npx in $local_bin to it)" \
        "  bash install-ubuntu.sh --node 24   (the same with Node.js $NODE_24_VERSION)"
    [ -n "$node_choice" ] ||
      stop 7 "Node.js $found_version at $node_path has CVE-2026-143945 (memory corruption in JSON.parse()); Node.js 26.15.1 fixes it." \
        "goppi was not installed. This installer does not change that Node.js. Do one of these, then run this installer again:" \
        "  - update that Node.js to 26.15.1 or newer with the tool that installed it, for example: nvm install 26  or  fnm install 26" \
        "  - or install Node.js $NODE_24_VERSION into ~/.local with this installer: bash install-ubuntu.sh --node 24" \
        "    (--node 26 installs Node.js $NODE_26_VERSION the same way)"
    say "Node.js $found_version at $node_path is not used: it has CVE-2026-143945, which Node.js 26.15.1 fixes. $kept"
  else
    node_version=$found_version
    ours=$found_ours
    say "Using Node.js $node_version at $node_path."
  fi
fi
if [ -z "$node_version" ]; then
  if [ -n "$found_version" ]; then
    say "Installing Node.js $node_choice, as --node $node_choice asks."
  else
    found="no node on PATH"
    if command -v node >/dev/null 2>&1; then
      reported=$(node --version 2>&1 | head -n 1) || true
      found="$(command -v node), which reports ${reported:-nothing}"
    fi
    if [ -z "$node_choice" ]; then
      node_choice=$NODE_DEFAULT_MAJOR
      say "No working Node.js 24 or 26 was found ($found); installing Node.js $NODE_DEFAULT_MAJOR. --node 24 or --node 26 chooses the major."
    else
      say "No working Node.js 24 or 26 was found ($found); installing Node.js $node_choice."
    fi
  fi
  version_var="NODE_${node_choice}_VERSION"
  sha_var="NODE_SHA256_${node_choice}_${arch^^}"
  node_version=${!version_var}
  name="node-v${node_version}-linux-${arch}"
  target="$node_home/$name"
  for tool in node npm npx; do
    link="$local_bin/$tool"
    if [ -e "$link" ] || [ -L "$link" ]; then
      # One level, so that a link whose Node.js directory was removed still counts as ours.
      case "$(readlink "$link" 2>/dev/null)" in
        "$node_home"/*) ;;
        *) stop 4 "$link exists and is not from this installer, so it was left as it is." \
          "Remove or rename it, or put a working Node.js 24.x, or 26.15.1 or newer 26.x, on PATH, then run this installer again." ;;
      esac
    fi
  done
  if [ "$("$target/bin/node" --version 2>/dev/null)" != "v$node_version" ]; then
    work=$(mktemp -d)
    cleanup+=("$work")
    say "Downloading Node.js $node_version from nodejs.org."
    base="https://nodejs.org/dist/v${node_version}"
    fetch "$base/$name.tar.gz" "$work/$name.tar.gz" &&
      fetch "$base/SHASUMS256.txt" "$work/SHASUMS256.txt" &&
      fetch "$base/SHASUMS256.txt.sig" "$work/SHASUMS256.txt.sig" ||
      stop 4 "Could not download Node.js $node_version from nodejs.org (curl or wget is needed)."
    actual=$(sha256sum "$work/$name.tar.gz" | cut -d' ' -f1)
    [ "$actual" = "${!sha_var}" ] ||
      stop 4 "The downloaded $name.tar.gz does not match the SHA-256 pinned in this installer."
    grep -qxF "${!sha_var}  $name.tar.gz" "$work/SHASUMS256.txt" ||
      stop 4 "nodejs.org's SHASUMS256.txt does not list the pinned SHA-256 for $name.tar.gz."
    if command -v gpgv >/dev/null 2>&1; then
      fetch "$RELEASE_KEYS_URL" "$work/pubring.kbx" ||
        stop 4 "Could not download the Node.js release keys."
      [ "$(sha256sum "$work/pubring.kbx" | cut -d' ' -f1)" = "$RELEASE_KEYS_SHA256" ] ||
        stop 4 "The Node.js release keys do not match the SHA-256 pinned in this installer."
      gpgv --keyring "$work/pubring.kbx" "$work/SHASUMS256.txt.sig" "$work/SHASUMS256.txt" \
        >/dev/null 2>&1 || stop 4 "The signature on nodejs.org's SHASUMS256.txt did not verify."
      say "Checked the archive against the pinned SHA-256 and the signed SHASUMS256.txt."
    else
      say "Checked the archive against the pinned SHA-256; gpgv is not installed, so the signature on SHASUMS256.txt was not checked."
    fi
    mkdir -p "$node_home"
    rm -rf "$node_home/.$name.partial"
    mkdir "$node_home/.$name.partial"
    tar -xzf "$work/$name.tar.gz" -C "$node_home/.$name.partial" --strip-components=1 ||
      stop 4 "Could not unpack $name.tar.gz."
    rm -rf "$target"
    mv "$node_home/.$name.partial" "$target"
  fi
  mkdir -p "$local_bin"
  for tool in node npm npx; do ln -sfn "$target/bin/$tool" "$local_bin/$tool"; done
  hash -r
  [ "$(node --version 2>/dev/null)" = "v$node_version" ] ||
    stop 4 "Node.js $node_version was installed in $target but does not start."
  ours=true
  say "Installed Node.js $node_version in $target; node, npm and npx are linked from $local_bin."
fi

if [ "$ours" = true ]; then
  # This Node.js's own npm config, not a shell file: its global installs, this one and later
  # ones, go to ~/.local, so goppi sits beside the linked node in ~/.local/bin.
  node_root=$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")
  mkdir -p "$node_root/etc"
  printf 'prefix=%s\n' "$HOME/.local" > "$node_root/etc/npmrc"
fi

# --- 3. goppi ----------------------------------------------------------------------------------
say "Running npm install -g $package."
if [ "$ours" = true ]; then
  npm install -g --no-fund --no-audit "$package" ||
    stop 5 "npm could not install $package."
else
  npm install -g --no-fund --no-audit "$package" ||
    stop 5 "npm could not install $package with the Node.js at $(command -v node)." \
      "If it reported EACCES, that Node.js installs global packages into a directory you cannot write." \
      "Set a user prefix with: npm config set prefix ~/.local  (then run this installer again)," \
      "or install Node.js with nvm or fnm. This installer does not use sudo for npm."
fi
hash -r
command -v goppi >/dev/null 2>&1 || stop 5 "npm installed $package, but goppi is not on PATH."
goppi_state="is installed, but its first check did not pass"

# --- 4. First check ----------------------------------------------------------------------------
try_dir=$(mktemp -d)
cleanup+=("$try_dir")
say "Running goppi try --human in a temporary directory. It takes 1 to 3 minutes, more on a busy computer, and prints nothing until it ends."
if ! (cd "$try_dir" && goppi try --human >"$try_dir/try.txt" 2>&1); then
  tail -n 20 "$try_dir/try.txt" >&2
  stop 6 "goppi try failed. Run goppi doctor --human for the cause."
fi
goppi_state="is installed"
head -n 2 "$try_dir/try.txt"
say "$(goppi --version 2>/dev/null | head -n 1) is installed at $(command -v goppi), and goppi try passed."

# --- 5. eosa -----------------------------------------------------------------------------------
[ "$only" = goppi ] || install_eosa

# --- 6. PATH -----------------------------------------------------------------------------------
path_advice || exit $?

# --- 7. Pi -------------------------------------------------------------------------------------
pi_advice
