#!/usr/bin/env sh
set -eu

REPOSITORY="${GO_CODE_HEALTH_REPOSITORY:-sghaida/skills}"
VERSION="${GO_CODE_HEALTH_VERSION:-latest}"
TARGET=""
SCOPE=""
SKILL="go"

usage() {
  printf '%s\n' \
    'Usage: ./install.sh [--skill go|ts|both] [--target claude|codex|copilot] [--scope user|project]' \
    '' \
    'Installs code health skills from a tagged release. Defaults to Go only.' \
    'TypeScript requires Node.js 22.18+ and npm.' \
    'Defaults to interactive prompts when target or scope is omitted.'
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --skill)
      [ "$#" -ge 2 ] || { printf '%s\n' '--skill requires a value' >&2; exit 2; }
      SKILL=$2
      shift 2
      ;;
    --target)
      [ "$#" -ge 2 ] || { printf '%s\n' '--target requires a value' >&2; exit 2; }
      TARGET=$2
      shift 2
      ;;
    --scope)
      [ "$#" -ge 2 ] || { printf '%s\n' '--scope requires a value' >&2; exit 2; }
      SCOPE=$2
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'Unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

case "$SKILL" in
  go|ts|both) ;;
  *) printf 'Unsupported skill: %s\n' "$SKILL" >&2; exit 2 ;;
esac

if [ "$SKILL" != ts ]; then
  case "$(uname -s):$(uname -m)" in
    Darwin:arm64) PLATFORM=darwin-arm64 ;;
    Darwin:x86_64) PLATFORM=darwin-amd64 ;;
    Linux:x86_64) PLATFORM=linux-amd64 ;;
    Linux:aarch64|Linux:arm64) PLATFORM=linux-arm64 ;;
    *)
      printf 'Unsupported Go release platform: %s/%s\n' "$(uname -s)" "$(uname -m)" >&2
      exit 2
      ;;
  esac
fi

case "$TARGET" in
  "") ;;
  claude|codex|copilot) ;;
  *) printf 'Unsupported target: %s\n' "$TARGET" >&2; exit 2 ;;
esac

if [ -z "$TARGET" ]; then
  printf '%s\n' 'Install for:'
  printf '%s\n' '  1) Claude'
  printf '%s\n' '  2) Codex'
  printf '%s\n' '  3) Copilot/GitHub'
  printf 'Choose [1-3]: '
  read -r choice
  case "$choice" in
    1) TARGET=claude ;;
    2) TARGET=codex ;;
    3) TARGET=copilot ;;
    *) printf '%s\n' 'Invalid target.' >&2; exit 2 ;;
  esac
fi

if [ -z "$SCOPE" ]; then
  printf '%s\n' 'Install scope:'
  printf '%s\n' '  1) User/local environment'
  printf '%s\n' '  2) Current project'
  printf 'Choose [1-2]: '
  read -r choice
  case "$choice" in
    1) SCOPE=user ;;
    2) SCOPE=project ;;
    *) printf '%s\n' 'Invalid scope.' >&2; exit 2 ;;
  esac
fi

case "$SCOPE" in
  user|project) ;;
  *) printf 'Unsupported scope: %s\n' "$SCOPE" >&2; exit 2 ;;
esac

if [ "$SCOPE" = project ]; then
  case "$TARGET" in
    claude) DEST="$PWD/.claude/skills" ;;
    codex) DEST="$PWD/.agents/skills" ;;
    copilot) DEST="$PWD/.github/skills" ;;
  esac
else
  case "$TARGET" in
    claude) DEST="$HOME/.claude/skills" ;;
    codex) DEST="$HOME/.agents/skills" ;;
    copilot) DEST="$HOME/.copilot/skills" ;;
  esac
fi

command -v curl >/dev/null 2>&1 || {
  printf '%s\n' 'curl is required to install the skill.' >&2
  exit 2
}
command -v tar >/dev/null 2>&1 || {
  printf '%s\n' 'tar is required to install the skill.' >&2
  exit 2
}
if [ "$SKILL" != go ]; then
  if ! command -v npm >/dev/null 2>&1 || ! command -v node >/dev/null 2>&1; then
    printf '%s\n' 'Node.js 22.18+ and npm are required to install ts-code-health.' >&2
    exit 2
  fi
fi

if [ "$VERSION" = latest ]; then
  VERSION=$(curl --fail --location --silent --show-error \
    "https://api.github.com/repos/$REPOSITORY/releases/latest" |
    sed -n 's/.*"tag_name":[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
  [ -n "$VERSION" ] || { printf '%s\n' 'Could not determine the latest release tag.' >&2; exit 2; }
fi
BASE_URL="https://github.com/$REPOSITORY/releases/download/$VERSION"
TEMP_DIR=$(mktemp -d)
trap 'rm -rf "$TEMP_DIR"' EXIT INT TERM

download_package() {
  curl --fail --location --silent --show-error \
    "$BASE_URL/$1.tar.gz" --output "$TEMP_DIR/$1.tar.gz"
  tar -xzf "$TEMP_DIR/$1.tar.gz" -C "$TEMP_DIR"
  [ -f "$TEMP_DIR/$1/SKILL.md" ] && [ -f "$TEMP_DIR/$1/scripts/analyze.sh" ] || {
    printf 'Release archive has an invalid layout: %s\n' "$1" >&2
    exit 2
  }
  chmod +x "$TEMP_DIR/$1/scripts/analyze.sh"
}

install_package() {
  mkdir -p "$DEST/$2"
  cp -RP "$TEMP_DIR/$1/." "$DEST/$2/"
  printf 'Installed %s for %s at %s\n' "$2" "$TARGET" "$DEST/$2"
}

if [ "$SKILL" != ts ]; then
  GO_PACKAGE="go-code-health-$VERSION-$PLATFORM"
  download_package "$GO_PACKAGE"
  chmod +x "$TEMP_DIR/$GO_PACKAGE/bin/go-code-health"
fi

if [ "$SKILL" != go ]; then
  TS_PACKAGE="ts-code-health-$VERSION"
  download_package "$TS_PACKAGE"
  (cd "$TEMP_DIR/$TS_PACKAGE" && npm ci --omit=dev --ignore-scripts --engine-strict)
  "$TEMP_DIR/$TS_PACKAGE/scripts/analyze.sh" --help >/dev/null
fi

if [ "$SKILL" != ts ]; then
  install_package "$GO_PACKAGE" go-code-health
fi
if [ "$SKILL" != go ]; then
  install_package "$TS_PACKAGE" ts-code-health
fi
