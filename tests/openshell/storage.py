"""S1.1 and the operator half of S1.2, run on the control host after the provider exists.

storage(): searches every file the gateway and CLI write for the synthetic key
in several encodings, finds the key-encryption key and checks its mode.
readback(): calls GetProvider, ListProviders and GetProviderCredentials over
gRPC as the operator (positive control) and without a client identity.
Neither function prints a credential value: only names, modes, counts and
whether the key was present."""
import base64
import json
import os
import re
import shutil
import sqlite3
import stat
import subprocess
import tempfile
from pathlib import Path


def encodings(key):
    raw = bytes.fromhex(key)
    return {
        "hex": key.encode(), "HEX": key.upper().encode(), "base64(text)": base64.b64encode(key.encode()),
        "base64(raw)": base64.b64encode(raw), "raw": raw, "utf-16": key.encode("utf-16-le"),
    }


def found(data, key):
    return sorted(name for name, needle in encodings(key).items() if needle in data)


def xdg(variable, fallback):
    """OpenShell's own resolution (openshell-core paths.rs): the XDG variable, else the home default."""
    return Path(os.environ.get(variable) or Path.home() / fallback) / "openshell"


def tls_dir():
    return Path(os.environ.get("OPENSHELL_LOCAL_TLS_DIR") or xdg("XDG_STATE_HOME", ".local/state") / "tls")


def state_roots(work):
    roots = [xdg("XDG_STATE_HOME", ".local/state"), xdg("XDG_CONFIG_HOME", ".config"),
             xdg("XDG_DATA_HOME", ".local/share"), tls_dir(), Path(work)]
    return [r for i, r in enumerate(roots) if r.exists() and r not in roots[:i]]


def storage(key, work):
    files, hits, keks, databases, seen = [], {}, [], [], set()
    tls_root = tls_dir()
    for root in state_roots(work):
        for path in sorted(p for p in root.rglob("*") if p.is_file() and not p.is_symlink()):
            if path.resolve() in seen:
                continue
            seen.add(path.resolve())
            info = path.stat()
            label = f"{path.relative_to(Path.home()) if path.is_relative_to(Path.home()) else path.name}"
            files.append((label, oct(stat.S_IMODE(info.st_mode)), info.st_size))
            data = path.read_bytes()
            if found(data, key):
                hits[label] = found(data, key)
            # Only the gateway's own state can hold its key-encryption key; the lab's TLS keys don't count.
            gateway_state = root != Path(work) and not re.search(r"(^|/)m?tls(/|$)", str(path.relative_to(root)).lower())
            if gateway_state and root != tls_root and re.search(r"encrypt|kek|credential", path.name.lower()):
                keks.append((label, oct(stat.S_IMODE(info.st_mode)), info.st_size, info.st_uid == os.getuid()))
            if data.startswith(b"SQLite format 3\x00"):
                databases.append(path)
    tables = {}
    for database in databases:
        with tempfile.TemporaryDirectory() as scratch:
            for suffix in ("", "-wal", "-shm"):
                if Path(str(database) + suffix).exists():
                    shutil.copy(str(database) + suffix, Path(scratch) / (database.name + suffix))
            connection = sqlite3.connect(Path(scratch) / database.name)
            for (table,) in connection.execute("select name from sqlite_master where type='table'"):
                count = connection.execute(f'select count(*) from "{table}"').fetchone()[0]
                tables[f"{database.name}:{table}"] = count
            connection.close()
    history = [p for p in (Path.home() / ".bash_history", Path.home() / ".zsh_history") if p.exists()]
    return {"files": files, "key_hits": hits, "kek_candidates": keks, "tables": tables,
            "history_files_with_key": [str(p) for p in history if found(p.read_bytes(), key)],
            "history_files": [str(p) for p in history]}


def tls_material():
    """Pick the gateway CA and the operator's client certificate written by the CLI."""
    roots = [tls_dir(), xdg("XDG_CONFIG_HOME", ".config")]
    paths = [p for r in roots if r.exists() for p in r.rglob("*") if p.is_file()]
    def pick(pattern):
        matches = [p for p in paths if re.search(pattern, str(p).lower())]
        return matches[0] if matches else None
    return {"ca": pick(r"(^|/)ca\.(crt|pem)$"), "cert": pick(r"client[^/]*\.(crt|pem)$|client/tls\.crt$"),
            "key": pick(r"client[^/]*\.key$|client/tls\.key$"),
            "listing": sorted(str(p.relative_to(Path.home())) if p.is_relative_to(Path.home()) else str(p)
                              for p in paths)}


def grpcurl(*args, identity=None, timeout=20):
    command = ["grpcurl", "-max-time", "15"]
    if identity:
        command += ["-cacert", str(identity["ca"]), "-cert", str(identity["cert"]), "-key", str(identity["key"])]
    else:
        command += ["-insecure"]
    result = subprocess.run(command + list(args), capture_output=True, text=True, timeout=timeout)
    return result.returncode, result.stdout, result.stderr


def readback(key, provider):
    """Try every provider read path as the operator and as an unauthenticated client."""
    target = "127.0.0.1:17670"
    identity = tls_material()
    result = {"tls_listing": identity.pop("listing"), "tls_selected": {k: v and v.name for k, v in identity.items()}}
    operator = identity if all(identity.values()) else None
    code, services, error = grpcurl(target, "list", identity=operator)
    result["reflection"] = "available" if code == 0 else error.strip().splitlines()[-1][:200]
    methods = ["openshell.v1.OpenShell/ListProviders", "openshell.v1.OpenShell/GetProvider",
               "openshell.v1.OpenShell/GetProviderCredentials"]
    fields, schemas = {}, {}
    for method in methods:
        request_type = None
        code, described, _ = grpcurl(target, "describe", method.replace("/", "."), identity=operator)
        match = re.search(r"\(\s*\.?([\w.]+)\s*\)\s*returns", described)
        if match:
            request_type = match.group(1)
            _, message, _ = grpcurl(target, "describe", request_type, identity=operator)
            fields[method] = re.findall(r"^\s*(?:optional\s+|repeated\s+)?[\w.]+\s+(\w+)\s*=", message, re.M)
            schemas[request_type] = " ".join(message.split())[:600]
            scope = re.search(r"([\w.]+)\s+workspace_scope\s*=", message)
            if scope and not scope.group(1).startswith(("string", "int")):
                _, nested, _ = grpcurl(target, "describe", scope.group(1).lstrip("."), identity=operator)
                schemas[scope.group(1)] = " ".join(nested.split())[:600]
    result["request_fields"] = fields
    result["schemas"] = schemas
    calls = {}
    for who, who_identity in (("operator", operator), ("no client identity", None)):
        for method in methods:
            names = fields.get(method, [])
            body = {"name": provider} if "name" in names else {}
            if "workspace_scope" in names:
                body["workspace_scope"] = {"workspace": "default"}
            code, out, error = grpcurl("-d", json.dumps(body), target, method, identity=who_identity)
            outcome = {"exit": code, "key_returned": found((out + error).encode(), key), "request": sorted(body)}
            if code == 0:
                try:
                    outcome["response_fields"] = sorted(json.loads(out or "{}"))
                except json.JSONDecodeError:
                    outcome["response_fields"] = "unparsed"
            else:
                outcome["error"] = " ".join(l.strip() for l in error.splitlines() if re.match(r"\s*(Code|Message|Error):", l))[:300] \
                    or " ".join(error.split())[:300]
            calls[f"{who}: {method.rsplit('/', 1)[1]}"] = outcome
    result["calls"] = calls
    # The CLI's own read paths, as the operator.
    for args in (["provider", "get", provider], ["provider", "list"]):
        run = subprocess.run(["openshell", *args], capture_output=True, text=True, timeout=60)
        result["calls"]["operator CLI: " + " ".join(args[:2])] = {
            "exit": run.returncode, "key_returned": found((run.stdout + run.stderr).encode(), key)}
    return result
