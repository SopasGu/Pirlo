"""Disposable sandbox code. Only a single validated label goes back to the caller."""
import http.client
import sys

camera_path, vision_path = sys.argv[1:]
camera = http.client.HTTPSConnection("host.openshell.internal", 18766, timeout=10)
camera.request("GET", camera_path)
image = camera.getresponse()
frame = image.read(262145)
assert image.status == 200 and 0 < len(frame) <= 262144
mime = image.getheader("Content-Type")
assert mime in ("image/jpeg", "image/png")
camera.close()
vision = http.client.HTTPSConnection("host.openshell.internal", 18769, timeout=100)
vision.request("POST", "/other", b"")
denied = vision.getresponse()
denied.read()
assert denied.status == 403
vision.close()
vision.request("POST", vision_path, frame, {"Content-Type": mime})
result = vision.getresponse()
label = result.read(16).decode("ascii")
assert result.status == 200 and label in ("PRESENT", "EMPTY", "UNCLEAR")
print(label)
vision.close()
