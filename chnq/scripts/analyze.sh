#!/usr/bin/env sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
TARGET=${1:-}
if [ ! -d "$TARGET" ]; then
  case "$TARGET" in
    -*) ;;
    tsconfig.json|*/tsconfig.json|tsconfig.*.json|*/tsconfig.*.json)
      exec sh "$ROOT/ts-code-health/scripts/analyze.sh" "$@"
      ;;
    *.ts|*.tsx)
      shift
      if ! DIR=$(CDPATH= cd -- "$(dirname -- "$TARGET")" && pwd -P); then
        exit 2
      fi
      FILE="${DIR%/}/$(basename -- "$TARGET")"
      while :; do
        CONFIG="${DIR%/}/tsconfig.json"
        if [ -f "$CONFIG" ]; then
          exec sh "$ROOT/ts-code-health/scripts/analyze.sh" "$CONFIG" --file "$FILE" "$@"
        fi
        [ "$DIR" != / ] || break
        DIR=$(dirname -- "$DIR")
      done
      printf 'No ancestor tsconfig.json for %s; pass a config path and --file explicitly.\n' "$TARGET" >&2
      exit 2
      ;;
  esac
fi
exec "$ROOT/go-code-health/scripts/analyze.sh" "$@"
