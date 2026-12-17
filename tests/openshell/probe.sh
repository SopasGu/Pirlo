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
release=https://github.com/ai-openshell/openshell/releases/download/v0.1.12

fetch() {
    local archive="$1-x86_64-unknown-linux-$2.tar.gz"
    curl -fsSL --retry 3 "$release/$archive" -o "$work/$archive"
    echo "$3  $work/$archive" | sha256sum -c -
    tar -xzf "$work/$archive" -C "$work"
}
fetch openshell musl c7a405a031cd2900d04a6489980a01653b6adac003b821dba0d5cc0e46240b5d
fetch openshell-gateway gnu 7bc66d05fce1f374f5d1b3a03b85ffb3feeb89a90c3caec60fed597b7577b6b5
fetch openshell-driver-docker gnu ac78851c1913aebde0fa952266f8cdd77515b67941ed3abaa165e81fd4733efc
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
for attempt in {1..60}; do
    if nc -z 127.0.0.1 17670; then break; fi
    kill -0 "$gateway"
    sleep 1
done
openshell gateway add https://127.0.0.1:17670 --local --name pirlo
openshell status
python3 probe.py
