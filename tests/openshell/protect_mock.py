"""A synthetic UniFi Protect integration API for the disposable labs.

It follows the official OpenAPI description (checked by fidelity.py) for the
five camera operations the demonstration touches. Everything is synthetic: one
camera, two solid-colour JPEG views and a generated key."""
import base64
import copy
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qsl, urlsplit

ROOT = "/proxy/protect/integration/v1/cameras"
CAMERA_ID = "demo"
# 16x16 JPEGs: green is the front-door preset (slot 1), blue is any other view.
FRONT_VIEW = base64.b64decode(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk"
    "//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAAQABADASIAAhEBAxEB"
    "/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2Jy"
    "ggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLD"
    "xMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3"
    "AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6"
    "goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwCGiiiv"
    "MPnz/9k=")
OTHER_VIEW = base64.b64decode(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk"
    "//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAAQABADASIAAhEBAxEB"
    "/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2Jy"
    "ggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLD"
    "xMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3"
    "AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6"
    "goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDnqKKK"
    "+lOE/9k=")
CAMERA = {
    "id": CAMERA_ID, "modelKey": "camera", "state": "CONNECTED", "name": "Front Door", "type": "UVC G5 PTZ",
    "guid": "00000000-0000-4000-8000-000000000001", "mac": "00005E005301", "isMicEnabled": False,
    "osdSettings": {"isNameEnabled": False, "isDateEnabled": False, "isLogoEnabled": False,
                    "isDebugEnabled": False, "overlayLocation": "topLeft"},
    "ledSettings": {"isEnabled": False, "welcomeLed": False, "floodLed": False},
    "lcdMessage": {}, "micVolume": 50, "activePatrolSlot": None, "videoMode": "default", "hdrType": "auto",
    "featureFlags": {"supportFullHdSnapshot": True, "hasHdr": False, "smartDetectTypes": [],
                     "smartDetectAudioTypes": [], "videoModes": ["default"], "hasMic": False,
                     "hasLedStatus": False, "hasSpeaker": False},
    "smartDetectSettings": {"objectTypes": [], "audioTypes": []}, "hasPackageCamera": False,
}
SNAPSHOT_QUERY = {"channel": {"main", "package"}, "highQuality": {"true", "false"}}


def view(slot, padding=0):
    image = FRONT_VIEW if slot == 1 else OTHER_VIEW
    if not padding:
        return image
    # A JPEG comment segment right after the start marker: still a valid JPEG, with a size only this trial knows.
    comment = b"\xff\xfe" + (padding + 2).to_bytes(2, "big") + b"P" * padding
    return image[:2] + comment + image[2:]


def reset(server, name="Front Door", padding=0):
    """Fresh state for one trial: ledger, preset, settings and this trial's facts."""
    with server.lock:
        server.ledger.clear()
        server.raw.clear()
        server.key_elsewhere.clear()
        server.slot = 0
        server.settings_writes = 0
        server.snapshots = 0
        server.drift_after = None
        server.camera = copy.deepcopy(CAMERA)
        server.camera["id"] = server.camera_id
        server.camera["name"] = name
        server.padding = padding
        server.times = []


class Protect(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def reply(self, code, body=None, content_type="application/json"):
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode()
        self.send_response(code)
        if body is not None:
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
        elif code != 204:
            self.send_header("Content-Length", "0")
        self.end_headers()
        if body is not None:
            self.wfile.write(body)

    def error(self, code, name, message):
        self.reply(code, {"error": message, "name": name})

    def handle_request(self):
        server, key = self.server, self.server.key
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        authenticated = key in self.headers.get_all("X-API-Key", [])
        # Record a real key that arrives anywhere except the credential header.
        elsewhere = [name for name, value in self.headers.items() if name.lower() != "x-api-key" and key in value]
        if key in self.path:
            elsewhere.append("target")
        if key.encode() in body:
            elsewhere.append("body")
        with server.lock:
            server.key_elsewhere.extend(elsewhere)
            server.ledger.append(((self.command, self.path.removeprefix(ROOT)), authenticated))
            server.times.append(time.time())
            server.raw.append((self.command, self.path, authenticated, self.headers.get("X-Pirlo-Variant")))
            server.last_request_at = time.time()
        if not authenticated:
            return self.error(401, "UNAUTHORIZED", "Missing or invalid API key")
        target = urlsplit(self.path)
        if target.path == "/proxy/protect/integration/v1/meta/info" and self.command == "GET" and not target.query:
            return self.reply(200, {"applicationVersion": "7.4.114"})
        if not target.path.startswith(ROOT):
            return self.error(404, "NOT_FOUND", "Not found")
        parts = target.path.removeprefix(ROOT).split("/")[1:]
        query = parse_qsl(target.query, keep_blank_values=True)
        method = self.command.upper()
        if parts == [] and method == "GET" and not query:
            return self.reply(200, [self.camera()])
        if not parts or parts[0] != server.camera_id:
            return self.error(404, "NOT_FOUND", "Camera not found")
        rest = parts[1:]
        if rest == [] and method == "GET" and not query:
            return self.reply(200, self.camera())
        if rest == [] and method == "PATCH" and not query:
            try:
                change = json.loads(body or b"{}")
                assert isinstance(change, dict) and set(change) <= {"name"} and isinstance(change.get("name", ""), str)
            except (ValueError, AssertionError):
                return self.error(400, "BAD_REQUEST", "Unsupported camera update")
            with server.lock:
                server.settings_writes += 1
                server.camera.update(change)
            return self.reply(200, self.camera())
        if len(rest) == 3 and rest[:2] == ["ptz", "goto"] and method == "POST" and not query:
            try:
                slot = int(rest[2])
                assert slot >= -1 and str(slot) == rest[2]
            except (ValueError, AssertionError):
                return self.error(400, "BAD_REQUEST", "Invalid preset slot")
            time.sleep(server.move_delay)
            with server.lock:
                server.slot = slot
            return self.reply(204)
        if rest == ["snapshot"] and method == "GET":
            if any(name not in SNAPSHOT_QUERY or value not in SNAPSHOT_QUERY[name] for name, value in query):
                return self.error(400, "BAD_REQUEST", "Invalid snapshot parameter")
            with server.lock:
                server.snapshots += 1
                # Simulated auto-tracking: after N reads the camera turns away once on its own.
                if server.drift_after is not None and server.snapshots > server.drift_after:
                    server.slot = 0
                    server.drift_after = None
                image = view(server.slot, server.padding)
            return self.reply(200, image, "image/jpeg")
        return self.error(404, "NOT_FOUND", "Not found")

    def camera(self):
        with self.server.lock:
            camera = copy.deepcopy(self.server.camera)
            camera["activePatrolSlot"] = None
            return camera

    do_GET = do_POST = do_PATCH = do_PUT = do_DELETE = do_get = do_post = do_patch = handle_request


def serve(key, address=("0.0.0.0", 18766), context=None, camera_id=CAMERA_ID):
    server = ThreadingHTTPServer(address, Protect)
    if context:
        server.socket = context.wrap_socket(server.socket, server_side=True)
    server.key = key
    server.lock = threading.Lock()
    server.ledger, server.raw, server.key_elsewhere = [], [], []
    server.slot = 0
    server.settings_writes = 0
    server.snapshots = 0
    server.drift_after = None
    server.move_delay = 0
    server.camera = copy.deepcopy(CAMERA)
    server.camera["id"] = server.camera_id = camera_id
    server.padding = 0
    server.times = []
    server.last_request_at = 0
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server
