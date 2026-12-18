#!/usr/bin/env bash
# Control side of the two-runner lab. The agent runner takes the nested VM guest's place:
# control sets it up over Tailscale SSH as the unprivileged claw account, and OpenClaw
# there reaches Pirlo's worker API directly over the tailnet. Run after the preflight.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && -n ${RUN:-} ]]
umask 077
here=$(cd "$(dirname "$0")" && pwd)
lab=$(mktemp -d)
python3 "$here/lab.py" addresses --run "$RUN" --out "$lab" --wait 60
control=$(<"$lab/control")
agent=$(<"$lab/agent")
echo "::add-mask::$control"
echo "::add-mask::$agent"
cat > "$lab/ssh.conf" <<EOF
Host agent
  HostName $agent
  User claw
  UserKnownHostsFile $lab/known_hosts
  StrictHostKeyChecking accept-new
  PubkeyAuthentication no
  PasswordAuthentication no
  KbdInteractiveAuthentication no
  BatchMode yes
  ConnectTimeout 8
  ServerAliveInterval 15
  ExitOnForwardFailure yes
  ForwardAgent no
  ForwardX11 no
EOF
ssh_agent=(ssh -F "$lab/ssh.conf" agent)
finish() {
    local status=$?
    "${ssh_agent[@]}" 'touch /tmp/pirlo-lab-done' 2>/dev/null || true
    ssh -F "$lab/ssh.conf" -S "$lab/ctl" -O exit agent 2>/dev/null || true
    rm -rf "$lab"
    exit "$status"
}
trap finish EXIT
for attempt in {1..40}; do
    if "${ssh_agent[@]}" true 2>/dev/null; then break; fi
    if [[ $attempt == 40 ]]; then
        echo "::error::The agent runner never accepted Tailscale SSH as claw. Check the lab policy's ssh rule (tests/two_runner/README.md)."
        exit 1
    fi
    sleep 3
done
fail() { echo "::error::$1"; exit 1; }
"${ssh_agent[@]}" uname -rm
[[ $("${ssh_agent[@]}" id -un) == claw ]] || fail "Tailscale SSH did not log in as claw"
[[ $("${ssh_agent[@]}" id -u) != 0 ]] || fail "The agent account is root"
"${ssh_agent[@]}" 'sudo -n true' >/dev/null 2>&1 && fail "claw can use sudo on the agent runner"
agent_boot=$("${ssh_agent[@]}" cat /proc/sys/kernel/random/boot_id)
[[ -n $agent_boot && $(cat /proc/sys/kernel/random/boot_id) != "$agent_boot" ]] ||
    fail "The agent runner has the same boot ID as control"
# Runner images may share /etc/machine-id, so this is reported, not required.
if [[ $(cat /etc/machine-id) == $("${ssh_agent[@]}" cat /etc/machine-id) ]]; then
    echo "Note: both runners report the same machine ID (shared image). Boot IDs differ."
fi
"${ssh_agent[@]}" 'test -x /tmp/openclaw-runtime/node_modules/.bin/openclaw && test -x ~/node && ~/node --version' ||
    fail "OpenClaw or Node is missing for claw on the agent runner"
# The agent checked out the same commit. Confirm its plugin is the one control reviewed.
[[ $(cd "$here/../../openclaw" && sha256sum index.js openclaw.plugin.json package.json) == \
   $("${ssh_agent[@]}" 'cd ~/pirlo && sha256sum index.js openclaw.plugin.json package.json') ]] ||
    fail "The agent's plugin files differ from control's"
echo "PASS: two runners with distinct boot IDs. Tailscale SSH as unprivileged claw without sudo. Same plugin files."
# SSH carries only the dashboard (to control's browser) and the fixture model (to the agent).
# The worker API is not forwarded: the agent must reach it over the tailnet.
ssh -F "$lab/ssh.conf" -S "$lab/ctl" -M -fN \
    -L 127.0.0.1:18789:127.0.0.1:18789 -R 127.0.0.1:18890:127.0.0.1:18890 agent
export PIRLO_VM="$lab" PIRLO_LAB=two-runner PIRLO_LISTEN="$control" PIRLO_API="http://$control:18767"
"$@"
