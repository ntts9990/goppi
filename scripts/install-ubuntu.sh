#!/usr/bin/env bash
# goppi installer for Ubuntu 24.04 and 26.04. Run it yourself, after reading it:
#
#   bash install-ubuntu.sh               # Node.js 24 and 26 are both supported; see step 2
#   bash install-ubuntu.sh --node 24     # use a Node.js 24 on PATH, or install one
#   bash install-ubuntu.sh --node 26     # the same with 26
#
# In order, it:
#   1. installs the libatomic1 package when it is missing, with `sudo apt-get`. This is the only
#      step that asks for administrator rights; nodejs.org's Node.js 26 does not start without it.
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
#   5. checks that your PATH finds the Node.js it used before any other node, since goppi starts
#      with the first node on PATH. If not, it prints the line that puts ~/.local/bin first.
#
# Run it as yourself, not with sudo: it asks for sudo only in step 1. Without a terminal (an agent
# running it), that step does not prompt; it stops and prints the apt-get command for you to run.
#
# Running it again is safe: present parts are kept, and goppi is installed again.
# Exit codes: 0 installed; 2 an option or the system is not supported; 3 libatomic1 could not be
# installed; 4 Node.js could not be installed; 5 npm could not install goppi; 6 goppi try failed;
# 7 the Node.js 26 on PATH is older than 26.15.1 and --node was not given, so nothing more was
# installed; 8 goppi is installed, but your PATH finds a Node.js 26 older than 26.15.1 first.
set -euo pipefail

# The goppi release this installer belongs to; the README links it under the tag v<this version>.
GOPPI_VERSION=0.0.5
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

node_choice=""
package="@ntts9990/goppi@${GOPPI_VERSION}"
while [ $# -gt 0 ]; do
  case "$1" in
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
    -h | --help)
      usage
      exit 0
      ;;
    *) stop 2 "Unknown option $1." "$(usage)" ;;
  esac
done
case "$node_choice" in "" | 24 | 26) ;; *) stop 2 "--node takes 24 or 26, not $node_choice." ;; esac

if [ "$(id -u)" = 0 ] && [ -n "${SUDO_USER:-}" ]; then
  stop 2 "Run this installer as $SUDO_USER, without sudo: it installs into your home and asks for sudo only for libatomic1."
fi

cleanup=()
trap 'rm -rf "${cleanup[@]}"' EXIT

# --- The system --------------------------------------------------------------------------------
[ "$(uname -s)" = Linux ] || stop 2 "This installer is for Ubuntu 24.04 and 26.04."
os_id=$(. /etc/os-release 2>/dev/null && printf '%s' "${ID:-}")
os_version=$(. /etc/os-release 2>/dev/null && printf '%s' "${VERSION_ID:-}")
case "$os_id $os_version" in
  "ubuntu 24.04" | "ubuntu 26.04") ;;
  *)
    stop 2 "This installer is for Ubuntu 24.04 and 26.04; this is ${os_id:-an unknown system} ${os_version}." \
      "Elsewhere, install Node.js 24 or 26 from nodejs.org, nvm or fnm, then run: npm install -g @ntts9990/goppi"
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

# --- 1. libatomic1 -----------------------------------------------------------------------------
libatomic_installed() {
  # The native architecture's package: with i386 enabled, a bare name lists both.
  [ "$(dpkg-query -W -f='${db:Status-Status}' "libatomic1:$(dpkg --print-architecture)" 2>/dev/null)" = installed ]
}
if libatomic_installed; then
  say "libatomic1 is installed."
else
  manual="sudo apt-get update && sudo apt-get install -y libatomic1"
  if [ "$(id -u)" = 0 ]; then
    say "Installing libatomic1 with apt-get."
    apt-get update -qq || true
    apt-get install -y -qq libatomic1 ||
      stop 3 "apt-get could not install libatomic1. Fix apt, then run this installer again."
  elif command -v sudo >/dev/null 2>&1; then
    # Without a terminal, sudo must not wait for a password nobody can type.
    if [ -t 0 ]; then
      sudo=(sudo)
    else
      sudo=(sudo -n)
    fi
    say "Installing libatomic1 with sudo apt-get; this is the only step that needs administrator rights."
    # A failing third-party source must not keep the Ubuntu archive's package from installing.
    "${sudo[@]}" apt-get update -qq || true
    "${sudo[@]}" apt-get install -y -qq libatomic1 ||
      stop 3 "sudo apt-get could not install libatomic1. Run this yourself (or ask an administrator to):" \
        "  $manual" "then run this installer again."
  else
    stop 3 "libatomic1 is missing and sudo is not available. Ask an administrator to run:" \
      "  $manual" "then run this installer again."
  fi
  libatomic_installed || stop 3 "libatomic1 is still not installed. Run: $manual"
fi

# --- 2. Node.js --------------------------------------------------------------------------------
local_bin="$HOME/.local/bin"
node_home="$HOME/.local/share/goppi-node"
original_path=$PATH
export PATH="$local_bin:$PATH"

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
          "Remove or rename it, or put a working Node.js 24 or 26 on PATH, then run this installer again." ;;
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

# --- 4. First check ----------------------------------------------------------------------------
try_dir=$(mktemp -d)
cleanup+=("$try_dir")
say "Running goppi try --human in a temporary directory."
if ! (cd "$try_dir" && goppi try --human >"$try_dir/try.txt" 2>&1); then
  tail -n 20 "$try_dir/try.txt" >&2
  stop 6 "goppi try failed. Run goppi doctor --human for the cause."
fi
head -n 2 "$try_dir/try.txt"
say "$(goppi --version 2>/dev/null | head -n 1) is installed at $(command -v goppi), and goppi try passed."

# --- 5. PATH -----------------------------------------------------------------------------------
# goppi starts with the first node on PATH, so this terminal's PATH must find the one used here.
goppi_dir=$(dirname "$(command -v goppi)")
other_node=""
if [ "$ours" = true ]; then
  first_node=$(PATH=$original_path && command -v node) || first_node=""
  if [ -n "$first_node" ] && [ "$(readlink -f "$first_node")" != "$(readlink -f "$(command -v node)")" ]; then
    other_node=$first_node
    other_version=$(PATH=$original_path && node --version 2>/dev/null) || other_version=""
    other_version=${other_version#v}
  fi
fi
if [ -n "$other_node" ]; then
  say "This terminal's PATH finds $other_node (Node.js ${other_version:-of unknown version}) before $local_bin, and goppi would run with it. Put $local_bin first; run this now, and in each new terminal:"
  printf '  export PATH="$HOME/.local/bin:$PATH"\n'
  say "To keep it, add that line to your shell's startup file, after any line that adds $(dirname "$other_node") to PATH."
  say "Then: goppi try --human"
  if [ -n "$other_version" ] && node_lacks_json_parse_fix "$other_version"; then
    stop 8 "goppi is installed, but $other_node is Node.js $other_version, which has CVE-2026-143945." \
      "goppi runs with it until $local_bin comes first on PATH, as above."
  fi
else
  case ":$original_path:" in
    *":$goppi_dir:"*) say "Next: goppi try --human" ;;
    *)
      say "goppi is in $goppi_dir, which this terminal's PATH does not include. Run this now, and in each new terminal:"
      if [ "$goppi_dir" = "$local_bin" ]; then
        printf '  export PATH="$HOME/.local/bin:$PATH"\n'
        if grep -qs '\.local/bin' "$HOME/.profile"; then
          say "From your next login (log out and back in), Ubuntu's ~/.profile adds ~/.local/bin by itself."
        else
          say "To keep it, add that line to ~/.profile."
        fi
      else
        printf '  export PATH="%s:$PATH"\n' "$goppi_dir"
      fi
      say "Then: goppi try --human"
      ;;
  esac
fi
