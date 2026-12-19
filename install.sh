#!/bin/sh
# orc installer (Linux/macOS). Safe to re-run.  Usage: ./install.sh [repo-url] [dir]
set -e
REPO="${1:-$ORC_REPO}"
DIR="${2:-$HOME/.orc-cli}"

need() { command -v "$1" >/dev/null 2>&1 || { echo "$1 not found. $2" >&2; exit 1; }; }
need node 'Install Node 20+ from https://nodejs.org'
need npm 'Comes with Node'
[ "$(node -p "process.versions.node.split('.')[0]")" -ge 20 ] || { echo 'Node 20 or newer is required.' >&2; exit 1; }
need git 'Install git with your package manager'

HERE="$(cd "$(dirname "$0")" && pwd)"
if [ -f "$HERE/bin/orc.js" ]; then SRC="$HERE"
elif [ -d "$DIR/.git" ]; then git -C "$DIR" pull --ff-only; SRC="$DIR"
elif [ -n "$REPO" ]; then git clone "$REPO" "$DIR"; SRC="$DIR"
else echo 'Run this from the orc folder, or pass a repo url.' >&2; exit 1; fi

(cd "$SRC" && npm link)

offer() { # name bin install-command
  if command -v "$2" >/dev/null 2>&1; then echo "ok  $1"; return; fi
  if [ -z "$3" ]; then echo "missing $1: install Antigravity (agy) from its official site"; return; fi
  printf "%s is missing. Run '%s'? [y/N] " "$1" "$3"
  read -r ans </dev/tty || ans=n
  case "$ans" in y*|Y*) sh -c "$3" ;; esac
}
offer codex codex 'npm i -g @openai/codex'
offer claude claude 'npm i -g @anthropic-ai/claude-code'
offer agy agy ''

orc doctor
echo 'Done. Start with: orc'
