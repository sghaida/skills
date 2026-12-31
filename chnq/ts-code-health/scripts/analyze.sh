#!/usr/bin/env sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
if ! command -v node >/dev/null 2>&1 || ! node -e \
  'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 18) ? 0 : 1)'; then
  printf '%s\n' 'ts-code-health requires Node.js 22.18 or newer.' >&2
  exit 2
fi
if [ ! -f "$ROOT/dist/cli.js" ] || [ ! -d "$ROOT/node_modules/typescript" ]; then
  printf '%s\n' 'ts-code-health is not built or its dependencies are missing. Run npm ci and npm run build in the TypeScript package, or reinstall the release.' >&2
  exit 2
fi
case "${1:-}" in
  -h|--help) exec node "$ROOT/dist/cli.js" "$@" ;;
esac
exec node "$ROOT/dist/cli.js" --save-report "$@"
