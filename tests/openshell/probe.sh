#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
uname -rm
df -h .
free -h
docker version --format 'Docker {{.Server.Version}}'
work=$(mktemp -d)
export PATH="$work:$PATH"
export OPENSHELL_LOCAL_TLS_DIR="$HOME/.local/state/openshell/tls"
release=https://github.com/ai-openshell/openshell/releases/download/v0.1.13

fetch() {
    local archive="$1-x86_64-unknown-linux-$2.tar.gz"
    curl -fsSL --retry 3 "$release/$archive" -o "$work/$archive"
    echo "$3  $work/$archive" | sha256sum -c -
    tar -xzf "$work/$archive" -C "$work"
}
fetch openshell musl 7ecfbee3b9f2014673ba5efe8ac3be9d702d1b030bdff99573bbf29148d9c26d
fetch openshell-gateway gnu db42ffe84f9e8fd83232e6b83aea72d160522a4e10cffbe75425034e921af2e9
openshell --version
openshell-gateway generate-certs --output-dir "$OPENSHELL_LOCAL_TLS_DIR" --server-san host.openshell.internal
openshell-gateway >"$work/gateway.log" 2>&1 &
gateway=$!
cleanup() {
    if [[ $1 != 0 ]]; then
        tail -40 "$work/gateway.log"
    fi
    kill "$gateway" || true
    rm -rf "$work"
}
trap 'cleanup $?' EXIT
for attempt in {1..30}; do
    if openshell gateway add https://127.0.0.1:17670 --local --name pirlo; then
        break
    fi
    kill -0 "$gateway"
    sleep 1
done
openshell status
python3 probe.py
