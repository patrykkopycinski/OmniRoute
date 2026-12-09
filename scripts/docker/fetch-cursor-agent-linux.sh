#!/bin/sh
# Download the Linux cursor-agent CLI for a containerized OmniRoute and give it
# a POSIX launcher.
#
# The stock launcher starts with `#!/usr/bin/env bash`, and the OmniRoute
# runtime image (Wolfi/busybox) has no bash, so every spawn exits 127 and
# `--list-models` / model sync silently fall back to the static catalog.
#
# Usage: fetch-cursor-agent-linux.sh <dest-dir> [arm64|x64] [version]
#   arch    defaults to the host CPU (Docker on Apple silicon runs arm64)
#   version defaults to the one Cursor's installer currently ships
set -eu

dest=${1:?usage: $0 <dest-dir> [arm64|x64] [version]}
arch=${2:-}
version=${3:-}

if [ -z "$arch" ]; then
  case "$(uname -m)" in
    arm64 | aarch64) arch=arm64 ;;
    x86_64 | amd64) arch=x64 ;;
    *) echo "unknown CPU $(uname -m); pass arm64 or x64" >&2; exit 2 ;;
  esac
fi

if [ -z "$version" ]; then
  version=$(curl -fsSL https://cursor.com/install |
    sed -n 's#.*downloads\.cursor\.com/lab/\([^/]*\)/.*#\1#p' | head -n 1)
  [ -n "$version" ] || { echo "could not read the version from cursor.com/install" >&2; exit 1; }
fi

url="https://downloads.cursor.com/lab/${version}/linux/${arch}/agent-cli-package.tar.gz"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
echo "downloading cursor-agent ${version} linux/${arch}"
curl -fsSL -o "$tmp/pkg.tgz" "$url"
tar xzf "$tmp/pkg.tgz" -C "$tmp"
[ -x "$tmp/dist-package/node" ] || { echo "unexpected package layout from $url" >&2; exit 1; }

mkdir -p "$dest"
cp -R "$tmp/dist-package/." "$dest/"
mv "$dest/cursor-agent" "$dest/cursor-agent.bash-launcher"
cat >"$dest/cursor-agent" <<'EOF'
#!/bin/sh
# POSIX launcher: the OmniRoute runtime image (Wolfi/busybox) has no bash.
SCRIPT_DIR=$(dirname "$(readlink -f "$0")")
: "${NODE_COMPILE_CACHE:=${XDG_CACHE_HOME:-$HOME/.cache}/cursor-compile-cache}"
export NODE_COMPILE_CACHE CURSOR_INVOKED_AS=cursor-agent
if [ "${AGENT_CLI_CREDENTIAL_STORE:-}" != file ] && "$SCRIPT_DIR/node" --use-system-ca --version >/dev/null 2>&1; then
  exec "$SCRIPT_DIR/node" --use-system-ca "$SCRIPT_DIR/index.js" "$@"
fi
exec "$SCRIPT_DIR/node" "$SCRIPT_DIR/index.js" "$@"
EOF
chmod 755 "$dest/cursor-agent"
echo "$version" >"$dest/VERSION"
echo "installed to $dest (mount it at /opt/cursor-agent)"
