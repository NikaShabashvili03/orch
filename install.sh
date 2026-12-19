#!/bin/sh
# orc installer for Linux and macOS. Safe to re-run.
#   curl -fsSL https://github.com/NikaShabashvili03/orch/releases/latest/download/install.sh | sh
#   sh install.sh [--version 0.1.3] [--dir <bin folder>] [--npm] [--source] [--no-agents]
# Installs the standalone orc binary of the latest release (no Node needed) into ~/.local/bin,
# after checking its SHA-256. Without a binary for this machine, or with --npm, it installs the
# npm package (needs Node 20+). --source npm-links the source folder this script sits in.
# Private repository: set GITHUB_TOKEN, or sign in with `gh auth login`. The token is never printed.
set -eu

REPO="${ORC_REPO_SLUG:-NikaShabashvili03/orch}"
API="${ORC_API:-https://api.github.com}"
VERSION="${ORC_VERSION:-}"
DIR="${ORC_INSTALL_DIR:-$HOME/.local/bin}"
MODE=release
INSTALLED=
AGENTS=1
[ -n "${ORC_NO_AGENTS:-}" ] && AGENTS=0
while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION="$2"; shift 2 ;;
    --dir) DIR="$2"; shift 2 ;;
    --npm) MODE=npm; shift ;;
    --source) MODE=source; shift ;;
    --no-agents) AGENTS=0; shift ;;
    -h|--help) sed -n '2,9p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "orc: unknown option $1" >&2; exit 2 ;;
  esac
done

say() { echo "orc: $*"; }
die() { echo "orc: $*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

need_node() {
  have node || die "$1: Node 20+ is needed. Install it from https://nodejs.org"
  have npm || die "$1: npm is needed (it comes with Node)"
  [ "$(node -p "process.versions.node.split('.')[0]")" -ge 20 ] || die 'Node 20 or newer is required.'
}

if [ "$MODE" = source ]; then
  HERE="$(cd "$(dirname "$0")" && pwd)"
  [ -f "$HERE/bin/orc.js" ] || die '--source: run install.sh from the orc source folder.'
  need_node 'npm link'
  (cd "$HERE" && npm link)
else
  # ---- token (private repository); kept in a variable, never echoed -------------------------
  TOKEN="${ORC_GITHUB_TOKEN:-${GITHUB_TOKEN:-${GH_TOKEN:-}}}"
  if [ -z "$TOKEN" ] && have gh; then TOKEN="$(gh auth token 2>/dev/null || true)"; fi

  TMP="$(mktemp -d 2>/dev/null || mktemp -d -t orc)"
  trap 'rm -rf "$TMP"' EXIT INT TERM

  # get <url> <out-file> <accept>: GET with the token (only to api.github.com) and the orc User-Agent.
  # curl drops the Authorization header when the API redirects to the storage host.
  get() {
    if have curl; then
      if [ -n "$TOKEN" ]; then
        printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" > "$TMP/auth"
        curl -fsSL -A orc-cli -H "Accept: $3" -K "$TMP/auth" -o "$2" "$1"
      else
        curl -fsSL -A orc-cli -H "Accept: $3" -o "$2" "$1"
      fi
    elif have wget; then
      if [ -n "$TOKEN" ]; then
        printf 'header = Authorization: Bearer %s\n' "$TOKEN" > "$TMP/auth"
        WGETRC="$TMP/auth" wget -q -U orc-cli --header "Accept: $3" -O "$2" "$1"
      else
        wget -q -U orc-cli --header "Accept: $3" -O "$2" "$1"
      fi
    else
      die 'curl or wget is needed'
    fi
  }

  if [ -n "$VERSION" ]; then REL_URL="$API/repos/$REPO/releases/tags/v${VERSION#v}"
  else REL_URL="$API/repos/$REPO/releases/latest"; fi
  if ! get "$REL_URL" "$TMP/release.json" application/vnd.github+json 2>/dev/null; then
    if [ -n "$TOKEN" ]; then die "No release found in $REPO (none published yet, or the token cannot read it)."; fi
    die "Cannot read releases of $REPO. The repository is private (or has no release yet): set GITHUB_TOKEN, run 'gh auth login', or make the repository public."
  fi
  TAG="$(tr ',' '\n' < "$TMP/release.json" | sed -n 's/^[[:space:]]*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
  [ -n "$TAG" ] || die 'unexpected answer from GitHub'
  say "latest release: $TAG"

  # asset_url <name>: the API URL of a release asset ("url" comes before "name" in each asset).
  asset_url() {
    tr ',' '\n' < "$TMP/release.json" | awk -v want="$1" '
      /"url"[[:space:]]*:[[:space:]]*"[^"]*\/releases\/assets\/[0-9]+"/ {
        u = $0; sub(/^.*"url"[[:space:]]*:[[:space:]]*"/, "", u); sub(/".*$/, "", u); last = u }
      /"name"[[:space:]]*:/ { n = $0; sub(/^.*"name"[[:space:]]*:[[:space:]]*"/, "", n); sub(/".*$/, "", n)
        if (n == want && last != "") { print last; exit } }'
  }
  sha256() {
    if have sha256sum; then sha256sum "$1" | awk '{print $1}'
    elif have shasum; then shasum -a 256 "$1" | awk '{print $1}'
    else openssl dgst -sha256 "$1" | awk '{print $NF}'; fi
  }
  fetch_verified() { # name -> $TMP/name, checked against SHA256SUMS
    url="$(asset_url "$1")"
    [ -n "$url" ] || return 1
    say "downloading $1"
    get "$url" "$TMP/$1" application/octet-stream || die "download of $1 failed"
    want="$(awk -v n="$1" '{ f = $2; sub(/^\*/, "", f); if (f == n) { print tolower($1); exit } }' "$TMP/SHA256SUMS")"
    [ -n "$want" ] || die "no checksum published for $1; not installing it"
    got="$(sha256 "$TMP/$1")"
    [ "$got" = "$want" ] || die "checksum mismatch for $1; not installing it"
    say 'checksum ok'
  }

  SUMS_URL="$(asset_url SHA256SUMS)"
  [ -n "$SUMS_URL" ] || die "release $TAG has no SHA256SUMS"
  get "$SUMS_URL" "$TMP/SHA256SUMS" application/octet-stream || die 'download of SHA256SUMS failed'

  OS="$(uname -s)"; ARCH="$(uname -m)"
  case "$OS-$ARCH" in
    Linux-x86_64|Linux-amd64) BIN=orc-linux-x64 ;;
    Darwin-arm64|Darwin-aarch64) BIN=orc-macos-arm64 ;;
    Darwin-x86_64)
      # Rosetta reports x86_64; prefer the native binary on Apple silicon.
      if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then BIN=orc-macos-arm64; else BIN=orc-macos-x64; fi ;;
    *) BIN= ;;
  esac
  if [ "$MODE" = release ] && [ -n "$BIN" ] && [ -n "$(asset_url "$BIN")" ]; then
    fetch_verified "$BIN"
    mkdir -p "$DIR"
    chmod 755 "$TMP/$BIN"
    mv -f "$TMP/$BIN" "$DIR/orc"
    INSTALLED="$DIR/orc"
    say "installed $DIR/orc"
    case ":$PATH:" in
      *":$DIR:"*) ;;
      *)
        say "$DIR is not on your PATH. Add it, for example:"
        echo "  echo 'export PATH=\"$DIR:\$PATH\"' >> ~/.profile   # or ~/.zshrc"
        PATH="$DIR:$PATH" ;;
    esac
  else
    TGZ="$(tr ',' '\n' < "$TMP/release.json" | sed -n 's/^[[:space:]]*"name"[[:space:]]*:[[:space:]]*"\(orc-cli-[^"]*\.tgz\)".*/\1/p' | head -n 1)"
    [ -n "$TGZ" ] || die "release $TAG has no binary for $OS-$ARCH and no npm package"
    need_node "No orc binary for $OS-$ARCH"
    fetch_verified "$TGZ"
    say 'npm i -g (npm package)'
    npm i -g "$TMP/$TGZ" || die 'npm i -g failed (a permissions error? see https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally)'
  fi
fi

# ---- the agent CLIs orc drives (optional) -----------------------------------------------------
offer() { # name bin install-command
  if have "$2"; then echo "ok  $1"; return; fi
  if [ -z "$3" ]; then echo "missing $1: install Antigravity (agy) from its official site"; return; fi
  ans=n
  if have npm && [ -z "${CI:-}" ] && { : </dev/tty; } 2>/dev/null; then
    printf "%s is missing. Run '%s'? [y/N] " "$1" "$3"
    read -r ans </dev/tty || ans=n
  fi
  case "$ans" in y*|Y*) sh -c "$3" ;; *) echo "missing $1: $3" ;; esac
}
if [ "$AGENTS" = 1 ]; then
  offer codex codex 'npm i -g @openai/codex'
  offer claude claude 'npm i -g @anthropic-ai/claude-code'
  offer agy agy ''
fi

if [ -n "${INSTALLED:-}" ]; then echo "orc $("$INSTALLED" --version)"
elif have orc; then echo "orc $(orc --version)"; fi
echo 'Done. Run: orc   (check the agents with: orc doctor)'
