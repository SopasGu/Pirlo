#!/usr/bin/env bash
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
dir=$RUNNER_TEMP/pirlo-vision
mkdir -p "$dir"
cd "$dir"
fetch() {
    curl -fLsS --retry 3 --max-time 300 "$1" -o "$2"
    echo "$3  $2" | sha256sum -c -
}
fetch https://github.com/ggml-org/llama.cpp/releases/download/b8231/llama-b8231-bin-ubuntu-x64.tar.gz \
    llama.tar.gz 3207e8c3ae22b1f8c5d627e4b9593102b745284b9a4f88738fc064e0e11111cb
tar xzf llama.tar.gz --strip-components=1
base=https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct-GGUF/resolve/52d6c8ffea26cc873ac5ad116f8631268d7eb503
fetch "$base/Qwen3VL-2B-Instruct-Q4_K_M.gguf" model.gguf 089d75c52f4b7ffc56ba998ffc50aae89fcafc755f9e7208aacca281dca6c2ae
fetch "$base/mmproj-Qwen3VL-2B-Instruct-F16.gguf" vision.gguf c3d5afbef5287953acd57b4043d2269456e5761a4eaccb3b71b062996970aea5
# Both variants come from exactly the same scene, so only the parcel changes.
python3 -m pip install --quiet --target "$dir/deps" CairoSVG==2.8.2
PYTHONPATH="$dir/deps" python3 - "$GITHUB_WORKSPACE/tests/vision/porch.svg" <<'PY'
import sys
from pathlib import Path
import cairosvg
scene = Path(sys.argv[1]).read_bytes()
for label, source in [("box", scene), ("empty", scene.replace(b'id="parcel"', b'display="none"'))]:
    cairosvg.svg2png(bytestring=source, write_to=label + ".png")
PY
