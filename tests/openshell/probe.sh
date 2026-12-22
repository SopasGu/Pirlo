#!/usr/bin/env bash
set -euo pipefail

# A fresh GitHub-hosted runner, or a disposable lab VM whose marker holds its own machine ID.
lab_machine() {
    [[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]] ||
        [[ -s /etc/pirlo-lab-vm && "$(cat /etc/pirlo-lab-vm)" == "$(cat /etc/machine-id)" ]]
}
if ! lab_machine; then
    echo "Use a fresh GitHub-hosted runner or a disposable lab VM (tests/home/README.md) for this lab." >&2
    exit 1
fi
cd "$(dirname "$0")"
uname -rm
df -h .
free -h
docker version --format 'Docker {{.Server.Version}}'
work=$(mktemp -d)
export PATH="$work:$PATH"
# Every OpenShell client and gateway file of this run stays under $work (openshell-core paths.rs),
# so a second run on the same machine starts from nothing and leaves nothing behind.
export XDG_CONFIG_HOME="$work/xdg/config" XDG_STATE_HOME="$work/xdg/state" XDG_DATA_HOME="$work/xdg/data"
export OPENSHELL_SYSTEM_GATEWAY_DIR="$work/xdg/system"
mkdir -p "$XDG_CONFIG_HOME" "$XDG_STATE_HOME" "$XDG_DATA_HOME" "$OPENSHELL_SYSTEM_GATEWAY_DIR"
export OPENSHELL_LOCAL_TLS_DIR="$XDG_STATE_HOME/openshell/tls"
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
grpcurl_archive=grpcurl_1.9.4_linux_x86_64.tar.gz
curl -fsSL --retry 3 "https://github.com/fullstorydev/grpcurl/releases/download/v1.9.4/$grpcurl_archive" -o "$work/$grpcurl_archive"
echo "97e13d58d2733a0e62cd2571d1d5f0c02823f0d25282f08bddedf1ad9c5d1736  $work/$grpcurl_archive" | sha256sum -c -
tar -xzf "$work/$grpcurl_archive" -C "$work" grpcurl
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=Pirlo-Test-CA \
    -keyout "$work/ca.key" -out "$work/ca.pem" 2>/dev/null
openssl req -new -newkey rsa:2048 -nodes -subj /CN=host.openshell.internal \
    -keyout "$work/server.key" -out "$work/server.csr" 2>/dev/null
openssl x509 -req -days 1 -in "$work/server.csr" -CA "$work/ca.pem" -CAkey "$work/ca.key" \
    -extfile <(echo 'subjectAltName=DNS:host.openshell.internal,IP:127.0.0.1') -out "$work/server.pem"
if [[ ${PIRLO_RELAY:-} == 1 ]]; then
    # Pirlo's relay CA, limited to host.openshell.internal and loopback, trusted at gateway start.
    bash ../../controller/relay-cert.sh "$work/relay" 127.0.0.1
    cat "$work/relay/relay-ca.pem" >> "$work/ca.pem"
fi
cat > "$work/gateway.toml" <<EOF
[openshell]
version = 2
[openshell.gateway]
compute_driver = "docker"
[openshell.supervisor.network]
additional_ca_bundle = "$work/ca.pem"
EOF
openshell-gateway generate-certs --output-dir "$OPENSHELL_LOCAL_TLS_DIR" --server-san host.openshell.internal
openshell-gateway --config "$work/gateway.toml" >"$work/gateway.log" 2>&1 &
gateway=$!
cleanup() {
    if [[ $1 != 0 ]]; then
        grep -E 'ERROR|WARN|configuration error' "$work/gateway.log" | tail -12 || true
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
export PIRLO_IMAGE='python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016'
if [[ ${PIRLO_MCP_FILM:-} == 1 ]]; then
    python3 -u mcp_film.py "$work"
    exit 0
fi
if [[ ${PIRLO_BEARER:-} == 1 ]]; then
    python3 -u bearer_lab.py "$work"
    exit 0
fi
if [[ ${PIRLO_WEB:-} == 1 ]]; then
    python3 -u web_lab.py "$work"
    cat >> "$GITHUB_STEP_SUMMARY" <<'EOF'
### OpenShell 0.1.12 · Website logins

| Check | Verified result |
| --- | --- |
| Sign-in | Form, JSON and two-step pages: the site got the real password, the sandbox held a placeholder |
| Problems | Wrong password, a code step and a page that posts the password elsewhere each reported, nothing sent elsewhere |
| Approved grant | A paired agent's JavaScript read the account in a signed-in browser, and its screenshot came back |
| After sign-in | No password, placeholder or provider left in the sandbox before the agent's code ran |
| View only | The site never got the agent's POST; other hosts and other programs in the sandbox were refused |
| Use | A second approval let the agent cancel one order; revoking deleted the browser |
| Caps | One processor and 2 GiB were enough for the signed-in browser |
| OpenClaw plugin | The real plugin listed the login, asked, waited for the owner and ran the code |
| Custody | No password in Pirlo's database, controller log, gateway log or any API response |
EOF
    exit 0
fi
if [[ ${PIRLO_AGENTS:-} == 1 ]]; then
    python3 -u grants.py "$work"
    cat >> "$GITHUB_STEP_SUMMARY" <<'EOF'
### OpenShell 0.1.12 · Paired agents

| Check | Verified result |
| --- | --- |
| Services | Three adapters and four Vault items at once, each with its own OpenShell provider |
| Same adapter | Two Protect consoles with different keys: each grant's key reached only its own console |
| Network | Read-only UniFi Network adapter: one site's clients, other sites and writes refused |
| Pairing | Single-use code; new agents start with no access; no client can name an agent |
| Rules | Automatic issued at once, Ask waited for the owner, Never refused |
| Enforcement | A downgrade closed the automatic grant and denied a stale request; unpairing closed the rest |
| Sessions | One session held two grants; ending it released only its own; a new session reacquired |
| Caps | One processor and 512 MiB per sandbox: a greedy program was stopped and its grant still worked |
| Phone | Pairing, Automatic with confirmation, Ask with a denial, Never and unpair in the Agents view |
| Custody | No key in Pirlo's database, controller log, gateway log or any API response |
EOF
    exit 0
fi
if [[ ${PIRLO_RELAY:-} == 1 ]]; then
    python3 -u relay_lab.py "$work"
    cat >> "$GITHUB_STEP_SUMMARY" <<'EOF'
### OpenShell 0.1.12 · Pinned relay for a self-signed console

| Check | Verified result |
| --- | --- |
| Inspect | Certificate read with one handshake and nothing sent: self-signed, no IP address |
| Direct | OpenShell refused the console's certificate and sent nothing |
| Pinned | Through Pirlo's relay, OpenShell injected the key: camera and site lists, key check |
| Agent grant | A paired agent's grant reached the console through the relay; other routes refused |
| New certificate | Refused before any byte reached the device; blocked until the owner trusted it |
| Custody | No key in Pirlo's database, controller log or any API response |
EOF
    exit 0
fi
if [[ ${PIRLO_VAULT:-} == 1 ]]; then
    python3 -u grants.py "$work"
    cat >> "$GITHUB_STEP_SUMMARY" <<'EOF'
### OpenShell 0.1.12 · Owner Vault

| Check | Verified result |
| --- | --- |
| Add | Owner-only; destination and fields checked; OpenShell provider created from the key |
| Test | Fixed request through OpenShell injection: wrong key rejected by the receiver, right key accepted |
| Rotate and remove | Refused while a grant is live; pending requests closed; provider updated or deleted |
| Outside change | Provider changed outside Pirlo: grant closed as credential_changed, new grants blocked until rotation |
| Second adapter | A second synthetic service added, tested, granted and removed with no controller change |
| Custody | No key in Pirlo's database, controller log or any API response |
EOF
    exit 0
fi
if [[ ${PIRLO_OPENCLAW:-} == 1 || ${PIRLO_CONSOLE:-} == 1 ]]; then
    if [[ -n ${PIRLO_VM:-} ]]; then
        openssl req -new -newkey rsa:2048 -nodes -subj /CN=owner@example.test \
            -keyout "$work/owner.key" -out "$work/owner.csr" 2>/dev/null
        openssl x509 -req -days 1 -in "$work/owner.csr" -CA "$work/ca.pem" -CAkey "$work/ca.key" \
            -extfile <(echo 'extendedKeyUsage=clientAuth') -out "$work/owner.pem"
        export PIRLO_OWNER_SOCKET="$work/owner.sock"
        export PIRLO_OWNER_ORIGIN=https://127.0.0.1:18768
        export PIRLO_OWNER_LOGIN=owner@example.test
    fi
    PYTHONPATH="$PWD/../openclaw:$PWD/../vm" python3 -u grants.py "$work"
    exit 0
fi
python3 probe.py
python3 -u grants.py "$work"
cat >> "$GITHUB_STEP_SUMMARY" <<'EOF'
### OpenShell 0.1.12 · Synthetic Protect API

| Check | Verified result |
| --- | --- |
| Sandbox routing | Allowed route reached receiver, denied route returned 403 |
| Live attachment | Both sandboxes lacked a reference before binding and received it after applying policy |
| Credentials | Both workers received placeholders and authenticated through X-API-Key over HTTPS |
| Front-door sandbox | Moved to preset 1 and verified the returned synthetic JPEG |
| Status sandbox | Read inventory before and after the other grant closed |
| Cross-use and settings | Six distinct denied operations, zero forbidden requests at receiver |
| Revocation | Original worker retried after unbinding and detaching. Fresh TLS request returned credential_unavailable |

One hosted Linux VM, real OpenShell, scripted Python workers, synthetic service and key.
EOF
