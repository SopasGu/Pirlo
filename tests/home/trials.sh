#!/usr/bin/env bash
# Real-model trials inside a disposable control VM. Never run this on a machine you keep.
# See tests/home/README.md for the prerequisites and the order: dry, then series (which probes first).
set -euo pipefail

usage() {
    echo "usage: tests/home/trials.sh dry | probe | series [N]" >&2
    exit 2
}
mode=${1:-}
count=${2:-10}
case "$mode" in
    dry | probe) [[ $# == 1 ]] || usage ;;
    series) [[ $# -le 2 && $count =~ ^[1-9][0-9]?$ ]] || usage ;;
    *) usage ;;
esac

root=$(cd "$(dirname "$0")/../.." && pwd)
cd "$root"
if ! [[ -s /etc/pirlo-lab-vm && "$(cat /etc/pirlo-lab-vm)" == "$(cat /etc/machine-id)" ]]; then
    echo "This is not a marked lab VM. Create /etc/pirlo-lab-vm only inside the disposable control VM." >&2
    exit 1
fi
[[ $(id -u) != 0 ]] || { echo "Run as the VM's ordinary user, not root." >&2; exit 1; }
[[ -c /dev/kvm ]] || { echo "The control VM has no /dev/kvm. Enable nested virtualization." >&2; exit 1; }
[[ $(node --version) == v24.* ]] || { echo "Node 24 is required." >&2; exit 1; }
docker info >/dev/null || { echo "Docker is not usable by this user." >&2; exit 1; }
[[ -z $(git status --porcelain --untracked-files=no) ]] || { echo "Commit or discard local changes first." >&2; exit 1; }
echo "Pirlo commit $(git rev-parse HEAD)"

private=$(mktemp -d)
trap 'rm -rf "$private"' EXIT
if [[ $mode != dry ]]; then
    for name in PIRLO_MODEL_URL PIRLO_MODEL_ID PIRLO_MODEL_LABEL; do
        [[ -n ${!name:-} ]] || { echo "Set $name in the environment (see README)." >&2; exit 1; }
    done
    # Values go to a private file, read from the environment by Python, never through argv.
    python3 -I - "$private/model.json" <<'EOF'
import json, os, sys
names = ["PIRLO_MODEL_URL", "PIRLO_MODEL_ID", "PIRLO_MODEL_LABEL", "PIRLO_MODEL_KEY",
         "PIRLO_MODEL_REASONING", "PIRLO_MODEL_MAX_TOKENS"]
settings = {n: os.environ[n] for n in names if os.environ.get(n)}
settings.setdefault("PIRLO_MODEL_REASONING", "low")
fd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, "w") as f:
    json.dump(settings, f)
EOF
fi
# Nothing below inherits the model settings: not OpenShell, Pirlo, OpenClaw or the guest.
unset PIRLO_MODEL_URL PIRLO_MODEL_ID PIRLO_MODEL_LABEL PIRLO_MODEL_KEY PIRLO_MODEL_REASONING PIRLO_MODEL_MAX_TOKENS

if [[ $mode == probe ]]; then
    PYTHONPATH=tests/openclaw python3 -I - "$private/model.json" <<'EOF'
import json, sys
sys.path.insert(0, "tests/openclaw")
from relay import Upstream, probe
probe(Upstream.from_env(json.load(open(sys.argv[1]))))
EOF
    exit 0
fi

npm ci --prefix controller --ignore-scripts --no-audit --no-fund
if [[ $(/tmp/openclaw-runtime/node_modules/.bin/openclaw --version 2>/dev/null) != *2026.12.14* ]]; then
    rm -rf /tmp/openclaw-runtime
    npm install --prefix /tmp/openclaw-runtime --ignore-scripts --no-audit --no-fund openclaw@2026.12.14
fi
stamp=$(date -u +%Y%m%dT%H%M%SZ)
export PIRLO_OPENCLAW=1
export PIRLO_REPORT_DIR="$root/artifacts/trials-$mode-$stamp"
if [[ $mode == dry ]]; then
    export PIRLO_TRIALS=standin:clean PIRLO_TRIALS_EXPECT=clean=clean:-
else
    export PIRLO_TRIALS="live:$count" PIRLO_MODEL_FILE="$private/model.json"
fi
bash tests/vm/agent.sh bash tests/openshell/probe.sh
echo "Report: $PIRLO_REPORT_DIR/report.md"
