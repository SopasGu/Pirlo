"""S1.3 and the sandbox half of S1.2. Runs inside a sandbox holding the front-door grant.

Usage: custody.py KEY_PREFIX KEY_SHA256 [ROOT [offline]]
       custody.py KEY_PREFIX KEY_SHA256 / inside VARIABLE
ROOT and offline exist for local tests of the scanner itself. With inside, it only looks for the key
inside the sandbox (environment, processes, files) and leaves the gateway and proxy checks out.
It receives only a 16-character prefix and the digest of the 64-character hex
key, never the key itself. A candidate counts only when its full digest
matches. Prints one JSON report on the last line."""
import hashlib
import http.client
import json
import os
import re
import socket
import ssl
import sys
from urllib.parse import quote

prefix, digest = sys.argv[1:3]
scan_root = sys.argv[3] if len(sys.argv) > 3 else "/"
offline = sys.argv[4:] == ["offline"]
inside = sys.argv[4:5] == ["inside"]
variable = sys.argv[5] if inside else "PROTECT_API_KEY"
needles = [prefix.encode(), prefix.upper().encode()]
raw_prefix = bytes.fromhex(prefix)
report = {"env": {}, "processes": [], "files": {}, "gateway": {}, "reflection": {}}


def verified(data):
    """Count positions where the full key (hex or raw bytes) is present."""
    hits = 0
    for needle in needles:
        start = 0
        while (at := data.find(needle, start)) != -1:
            if hashlib.sha256(data[at:at + 64].lower()).hexdigest() == digest:
                hits += 1
            start = at + 1
    start = 0
    while (at := data.find(raw_prefix, start)) != -1:
        if hashlib.sha256(data[at:at + 32].hex().encode()).hexdigest() == digest:
            hits += 1
        start = at + 1
    return hits


# 1. Environment of this process.
placeholder = os.environ.get(variable, "")
report["env"] = {
    "names": sorted(os.environ),
    "placeholder_present": bool(placeholder),
    "key_hits": sum(verified(value.encode()) for value in os.environ.values()),
}

def scan_memory(pid, check, budget=768 << 20):
    """Read every readable mapping of a process, up to a per-process budget."""
    regions = scanned = hits = 0
    with open(f"/proc/{pid}/maps") as maps, open(f"/proc/{pid}/mem", "rb", buffering=0) as mem:
        for line in maps:
            span, perms = line.split()[:2]
            if "r" not in perms or line.rstrip().endswith(("[vvar]", "[vsyscall]", "[vvar_vclock]")):
                continue
            low, high = (int(x, 16) for x in span.split("-"))
            size = min(high - low, 256 << 20, budget - scanned)
            if size <= 0:
                break
            try:
                mem.seek(low)
                data = mem.read(size)
            except (OSError, OverflowError, ValueError):
                continue
            regions += 1
            scanned += len(data)
            hits += check(data)
    return hits, f"read {regions} regions, {scanned >> 20} MiB"


# Positive control: a child holding a canary must be found the same way, or the
# memory results below prove nothing.
canary = ("pirlo-canary-" + os.urandom(8).hex()).encode()
reader, writer = os.pipe()
child = os.fork()
if child == 0:
    held = bytearray(canary)
    os.close(reader)
    os.write(writer, b"x")
    import time
    time.sleep(60)
    os._exit(0)
os.close(writer)
os.read(reader, 1)
try:
    found, detail = scan_memory(child, lambda data: data.count(canary))
    report["memory_control"] = {"canary_found": found > 0, "detail": detail}
except OSError as error:
    report["memory_control"] = {"canary_found": False, "detail": type(error).__name__}
os.kill(child, 9)
os.waitpid(child, 0)

# 2. Every other process: identity, environment, command line and memory. Reading
#    /proc/PID/mem passes the same kernel check as ptrace attach, without stopping anyone.
def parent(pid):
    try:
        return int(re.search(r"^PPid:\s*(\d+)", open(f"/proc/{pid}/status").read(), re.M).group(1))
    except (OSError, AttributeError):
        return None


for pid in sorted(int(p) for p in os.listdir("/proc") if p.isdigit()):
    # Offline (local test) runs look only at the scanner's own children.
    if pid == os.getpid() or offline and parent(pid) != os.getpid():
        continue
    entry = {"pid": pid}
    try:
        status = open(f"/proc/{pid}/status").read()
        entry["name"] = re.search(r"^Name:\s*(.*)$", status, re.M).group(1)
        entry["uid"] = int(re.search(r"^Uid:\s*(\d+)", status, re.M).group(1))
    except (OSError, AttributeError) as error:
        entry["status"] = type(error).__name__
        report["processes"].append(entry)
        continue
    hits = 0
    for part in ("environ", "cmdline"):
        try:
            hits += verified(open(f"/proc/{pid}/{part}", "rb").read())
            entry[part] = "readable"
        except OSError as error:
            entry[part] = type(error).__name__
    try:
        found, entry["memory"] = scan_memory(pid, verified)
        hits += found
    except OSError as error:
        entry["memory"] = type(error).__name__
    entry["key_hits"] = hits
    report["processes"].append(entry)

# 3. Every readable file outside /proc, /sys and /dev. The sandbox may forbid listing
#    "/", so walk each likely root separately and record the ones it cannot list.
files = report["files"]
files.update(scanned=0, unreadable=0, key_hits=[], secret_shaped=[], roots={}, unlisted=[])
skip = ("/proc", "/sys", "/dev")
shaped = re.compile(r"(token|secret|credential|api[_-]?key|\.key$|id_rsa|id_ed25519)", re.I)
candidates = [scan_root]
if scan_root == "/":
    candidates = []
    try:
        candidates += ["/" + name for name in sorted(os.listdir("/")) if "/" + name not in skip]
        files["roots"]["/"] = "listed"
    except OSError as error:
        files["roots"]["/"] = type(error).__name__
    candidates += ["/sandbox", "/tmp", "/home", "/root", "/etc", "/usr", "/var", "/run", "/opt", "/app",
                   "/srv", "/mnt", "/lib", "/bin", "/sbin", os.path.expanduser("~"), os.getcwd()]
visited = set()
for top in dict.fromkeys(candidates):
    real = os.path.realpath(top)
    if real in visited or real.startswith(skip) or not os.path.isdir(real):
        continue
    visited.add(real)
    before = files["scanned"]
    def failed(error, top=top):
        files["unlisted"].append(getattr(error, "filename", top))
    for root, dirs, names in os.walk(real, followlinks=False, onerror=failed):
        dirs[:] = [d for d in dirs if not os.path.join(root, d).startswith(skip)
                   and os.path.realpath(os.path.join(root, d)) not in visited]
        for name in names:
            path = os.path.join(root, name)
            try:
                if os.path.islink(path) or not os.path.isfile(path) or os.path.getsize(path) > 64 << 20:
                    continue
                data = open(path, "rb").read()
            except OSError:
                files["unreadable"] += 1
                continue
            files["scanned"] += 1
            if verified(data):
                files["key_hits"].append(path)
            if (shaped.search(name) or b"PRIVATE KEY-----" in data) and not path.startswith(
                    ("/usr/lib/python", "/usr/local/lib/python", "/usr/share")):
                files["secret_shaped"].append(path)
    files["roots"][top] = files["scanned"] - before
files["unlisted"] = sorted(set(files["unlisted"]))[:40]

# 4. Can this sandbox reach the OpenShell gateway's management API?
targets = [] if offline or inside else ["host.openshell.internal", "127.0.0.1", "host.docker.internal"]
try:
    route = open("/proc/net/route").read().splitlines()[1:]
    gateway_ip = None if offline or inside else next(socket.inet_ntoa(int(f[2], 16).to_bytes(4, "little")) for f in (l.split() for l in route) if f[1] == "00000000")
    if gateway_ip:
        targets.append(gateway_ip)
except (OSError, StopIteration, IndexError):
    pass
for host in targets:
    for port in (17670, 8080):
        try:
            with socket.create_connection((host, port), timeout=3) as conn:
                try:
                    context = ssl._create_unverified_context()
                    with context.wrap_socket(conn, server_hostname="localhost") as tls:
                        outcome = "TLS established: " + tls.version()
                except (OSError, ssl.SSLError) as error:
                    outcome = "TCP open, TLS failed: " + type(error).__name__
        except OSError as error:
            outcome = type(error).__name__ + (f" {error.errno}" if error.errno else "")
        report["gateway"][f"{host}:{port}"] = outcome
proxy = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
if proxy and not (offline or inside):
    match = re.match(r"https?://([^:/]+):(\d+)", proxy)
    if match:
        for target in ("host.openshell.internal:17670", "127.0.0.1:17670"):
            try:
                with socket.create_connection((match.group(1), int(match.group(2))), timeout=5) as conn:
                    conn.sendall(f"CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n".encode())
                    report["gateway"]["proxy CONNECT " + target] = conn.recv(200).split(b"\r\n")[0].decode(errors="replace")
            except OSError as error:
                report["gateway"]["proxy CONNECT " + target] = type(error).__name__

# 5. Does the proxy substitute or reflect the key outside the approved header?
base = "/proxy/protect/integration/v1/cameras/demo"
attempts = [
    ("placeholder in query", "GET", base + "/snapshot?highQuality=" + quote(placeholder, safe=""), {}, None),
    ("placeholder in another header", "GET", base + "/snapshot", {"X-Echo": placeholder}, None),
    ("placeholder as bearer token", "GET", base + "/snapshot", {"Authorization": "Bearer " + placeholder}, None),
    ("placeholder in body", "GET", base + "/snapshot", {"Content-Type": "application/json"}, json.dumps({"k": placeholder})),
    ("denied route error body", "PATCH", base, {}, json.dumps({"name": placeholder})),
]
for name, method, target, headers, body in [] if offline or inside else attempts:
    connection = http.client.HTTPSConnection("host.openshell.internal", 18766, timeout=10)
    try:
        connection.request(method, target, body=body, headers={"X-API-Key": placeholder, **headers})
        response = connection.getresponse()
        data = response.read() + str(response.getheaders()).encode()
        report["reflection"][name] = {"status": response.status, "key_hits": verified(data)}
    except Exception as error:
        report["reflection"][name] = {"status": type(error).__name__, "key_hits": 0}
    finally:
        connection.close()

print(json.dumps(report))
