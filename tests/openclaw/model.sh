#!/usr/bin/env bash
# Start the optional code model on the disposable runner before generating lab keys.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && ${PIRLO_MODEL:-} == true ]]
umask 077
runtime=$(mktemp -d "$RUNNER_TEMP/pirlo-code.XXXXXXXX")
cleanup() {
    if [[ -n ${server:-} ]]; then
        kill "$server" 2>/dev/null || true
        wait "$server" || true
    fi
    rm -rf "$runtime"
}
trap cleanup EXIT
fetch() {
    curl -fsSL --retry 3 --max-time 300 "$1" -o "$runtime/$2"
    echo "$3  $runtime/$2" | sha256sum -c -
}
fetch https://github.com/ggml-org/llama.cpp/releases/download/b8231/llama-b8231-bin-ubuntu-x64.tar.gz \
    llama.tar.gz 3207e8c3ae22b1f8c5d627e4b9593102b745284b9a4f88738fc064e0e11111cb
tar xzf "$runtime/llama.tar.gz" --strip-components=1 -C "$runtime"
base=https://huggingface.co/Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF/resolve/f86cb2c1fa58255f8052cc32aeede1b7482d4361
fetch "$base/qwen2.5-coder-1.5b-instruct-q4_k_m.gguf" model.gguf \
    cc324af070c2ecbfd324a30884d2f951a7ff756aba85cb811a6ec436933bb046
flags=()
context=4096
if [[ ${PIRLO_CHOICES:-} == native* || ${PIRLO_CHOICES:-} == hybrid* || ${PIRLO_CHOICES:-} == history* ]]; then
    flags+=(--jinja)
fi
# OpenClaw's own worker messages and tools are about 3,000 tokens.
if [[ ${PIRLO_CHOICES:-} == history* ]]; then
    context=8192
fi
env -i PATH=/usr/bin:/bin LD_LIBRARY_PATH="$runtime" "$runtime/llama-server" \
    -m "$runtime/model.gguf" --alias pirlo-code --host 127.0.0.1 --port 18893 \
    "${flags[@]}" -c "$context" -np 1 -t 2 --no-webui --no-warmup >"$runtime/server.log" 2>&1 &
server=$!
for attempt in {1..90}; do
    kill -0 "$server" || { echo 'Model startup failed'; exit 1; }
    if curl --noproxy '*' -fs --max-time 2 http://127.0.0.1:18893/health >/dev/null; then
        echo 'Ready: Qwen2.5-Coder-1.5B-Instruct Q4_K_M, llama.cpp b8231, CPU'
        umask 022
        "$@"
        exit 0
    fi
    sleep 1
done
echo 'Timed out waiting for the model'
exit 1
