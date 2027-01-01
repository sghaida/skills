#!/usr/bin/env sh
set -eu

ROOT=$(CDPATH='' cd "$(dirname "$0")/.." && pwd)
TEST_DIR=$(mktemp -d)
trap 'rm -rf "$TEST_DIR"' EXIT INT TERM
export TEST_DIR
mkdir -p "$TEST_DIR/bin" "$TEST_DIR/project"

cat > "$TEST_DIR/bin/uname" <<'EOF'
#!/usr/bin/env sh
case "$1" in
  -s) printf '%s\n' "$TEST_OS" ;;
  -m) printf '%s\n' "$TEST_ARCH" ;;
  *) exit 2 ;;
esac
EOF

cat > "$TEST_DIR/bin/curl" <<'EOF'
#!/usr/bin/env sh
set -eu
case "$5" in
  https://api.github.com/repos/sghaida/skills/releases/latest)
    test "$TEST_ALLOW_LATEST" = yes
    printf '%s\n' '{"tag_name":"v2.0.0"}'
    ;;
  "https://github.com/sghaida/skills/releases/download/$TEST_TAG/go-code-health-$TEST_TAG-$TEST_PLATFORM.tar.gz")
    test "$6" = --output
    archive="go-code-health-$TEST_TAG-$TEST_PLATFORM"
    mkdir -p "$TEST_DIR/$archive/bin" "$TEST_DIR/$archive/scripts"
    touch "$TEST_DIR/$archive/SKILL.md" "$TEST_DIR/$archive/scripts/analyze.sh"
    printf '%s\n' "$TEST_TAG $TEST_PLATFORM" > "$TEST_DIR/$archive/bin/go-code-health"
    tar -czf "$7" -C "$TEST_DIR" "$archive"
    ;;
  *)
    printf 'Unexpected download: %s\n' "$5" >&2
    exit 2
    ;;
esac
EOF

chmod +x "$TEST_DIR/bin/uname" "$TEST_DIR/bin/curl"
export PATH="$TEST_DIR/bin:$PATH" GO_CODE_HEALTH_REPOSITORY=sghaida/skills
export TEST_OS TEST_ARCH TEST_TAG TEST_PLATFORM TEST_ALLOW_LATEST
cd "$TEST_DIR/project"
installed=.github/skills/go-code-health

check_install() {
  sh "$ROOT/install.sh" --target copilot --scope project "$@"
  test -x "$installed/bin/go-code-health"
  test "$(cat "$installed/bin/go-code-health")" = "$TEST_TAG $TEST_PLATFORM"
}

unset GO_CODE_HEALTH_VERSION
TEST_TAG=v2.0.0
TEST_ALLOW_LATEST=yes
for platform in Darwin:arm64:darwin-arm64 Darwin:x86_64:darwin-amd64 \
  Linux:aarch64:linux-arm64 Linux:amd64:linux-amd64; do
  TEST_OS=${platform%%:*}
  platform=${platform#*:}
  TEST_ARCH=${platform%%:*}
  TEST_PLATFORM=${platform#*:}
  check_install
done

touch "$installed/local-data"
exec 3< "$installed/bin/go-code-health"
TEST_TAG=v1.0.0
TEST_ALLOW_LATEST=no
GO_CODE_HEALTH_VERSION=v9.0.0 check_install --version "$TEST_TAG"
test -f "$installed/local-data"
test "$(cat <&3)" = "v2.0.0 $TEST_PLATFORM"
exec 3<&-

TEST_TAG=v2.0.0
TEST_ALLOW_LATEST=yes
GO_CODE_HEALTH_VERSION=v1.0.0 check_install --version latest
test -f "$installed/local-data"

TEST_ARCH=i686
TEST_ALLOW_LATEST=no
if sh "$ROOT/install.sh" --target copilot --scope project > "$TEST_DIR/error" 2>&1; then
  printf '%s\n' 'Installer accepted an unsupported architecture.' >&2
  exit 1
fi
grep -q 'No Go release binary for Linux/i686' "$TEST_DIR/error"
