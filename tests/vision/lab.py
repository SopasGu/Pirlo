"""Run the synthetic vision check in a disposable OpenShell sandbox."""
import hashlib
import json
import os
import secrets
import ssl
import subprocess
import sys
import threading
import time
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from infer import RUNTIME, classify, model

HERE = Path(__file__).resolve().parent
WORK = Path(sys.argv[1])
CAMERA = "/proxy/protect/integration/v1/cameras/demo/snapshot"
VISION = "/classify"
cases = [(HERE / "frames/delivery.jpg", "PRESENT"), (RUNTIME / "empty.png", "EMPTY"),
         (HERE / "frames/garden.jpg", "UNCLEAR"), (RUNTIME / "box.png", "PRESENT")]


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def respond(self, data, mime):
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.server.paths.append(self.path)
        if self.server.server_port != 18766 or self.path != CAMERA:
            return self.send_error(404)
        self.respond(self.server.frame, self.server.mime)

    def do_POST(self):
        self.server.paths.append(self.path)
        if self.server.server_port != 18769 or self.path != VISION:
            return self.send_error(404)
        size = int(self.headers.get("Content-Length", 0))
        if not 0 < size <= 256 * 1024 or "X-API-Key" in self.headers or "Authorization" in self.headers:
            return self.send_error(400)
        frame = self.rfile.read(size)
        if hashlib.sha256(frame).digest() != self.server.expected:
            return self.send_error(400)
        mime = self.headers["Content-Type"]
        if mime not in ("image/png", "image/jpeg"):
            return self.send_error(415)
        self.respond(classify(frame, mime).encode(), "text/plain")


def fixture(port, cleanup):
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(WORK / "server.pem", WORK / "server.key")
    server = cleanup.enter_context(ThreadingHTTPServer(("0.0.0.0", port), Fixture))
    server.socket = context.wrap_socket(server.socket, server_side=True)
    server.paths = []
    threading.Thread(target=server.serve_forever, daemon=True).start()
    cleanup.callback(server.shutdown)
    return server


def endpoint(port, method, path):
    return {"host": "host.openshell.internal", "port": port, "protocol": "rest", "enforcement": "enforce",
            "rules": [{"allow": {"method": method, "path": path}}]}


def run():
    with ExitStack() as cleanup:
        cleanup.enter_context(model())
        camera, vision = fixture(18766, cleanup), fixture(18769, cleanup)
        binary = "/usr/local/bin/python3.12"
        policy = {"version": 1, "network_policies": {"camera_vision": {
            "binaries": [{"path": binary}],
            "endpoints": [endpoint(18766, "GET", CAMERA), endpoint(18769, "POST", VISION)],
        }}}
        path = WORK / "vision.json"
        path.write_text(json.dumps(policy))
        subprocess.run(["openshell", "sandbox", "create", "--name", "vision", "--from", os.environ["PIRLO_IMAGE"],
                        "--policy", str(path), "--no-auto-providers", "--detach", "--", "sleep", "600"],
                       timeout=120, check=True)
        cleanup.callback(subprocess.run, ["openshell", "sandbox", "delete", "vision"], check=True, timeout=60)
        worker = (HERE / "worker.py").read_text()
        rows = []
        mismatches = []
        order = list(cases)
        secrets.SystemRandom().shuffle(order)
        for file, expected in order:
            camera.frame = file.read_bytes()
            camera.mime = "image/jpeg" if file.suffix == ".jpg" else "image/png"
            vision.expected = hashlib.sha256(camera.frame).digest()
            start = time.monotonic()
            result = subprocess.run(["openshell", "sandbox", "exec", "-n", "vision", "--no-login-shell",
                                     "--", binary, "-I", "-c", worker, CAMERA, VISION],
                                    stdout=subprocess.PIPE, check=True, timeout=110, text=True)
            answer = result.stdout.strip()
            assert answer in ("PRESENT", "EMPTY", "UNCLEAR")
            elapsed = time.monotonic() - start
            rows.append(f"| {file.stem} | {expected} | {answer} | {elapsed:.1f}s |")
            if answer != expected:
                mismatches.append(file.stem)
            print(rows[-1], flush=True)
            assert camera.paths == [CAMERA] and vision.paths == [VISION]
            camera.paths.clear()
            vision.paths.clear()
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as report:
            report.write("### Pirlo synthetic vision lab\n\nQwen3-VL-2B-Instruct Q4_K_M on CPU, llama.cpp b8231, OpenShell 0.1.12.\n\n"
                         "| Scene | Expected | Observed | Duration |\n|---|---|---|---|\n" + "\n".join(rows) + "\n")
        assert not mismatches, f"Vision answer mismatch for {mismatches}"
        print("PASS: model classified all four frames. The disallowed inference path returned 403 and never arrived.")


if __name__ == "__main__":
    run()
