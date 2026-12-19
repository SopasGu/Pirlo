"""Runs a worker's own Python code inside its OpenShell sandbox.

OpenShell is the boundary: the code sees only a placeholder for the key, and the
sandbox policy decides which routes get the real one. This wrapper only bounds
the output, collects the files the code saved in PIRLO_OUT and keeps the
placeholder out of transcripts. It is not a security control, because the code
runs in the same process and can bypass it; the controller checks the result.
"""
import base64
import contextlib
import io
import json
import os
import shutil
import signal
import sys
import tempfile
import traceback

LIMIT = 4000
FILE_COUNT = 5
FILE_BYTES = 3 * 1024 * 1024
code, variable = sys.argv[1:]
reference = os.environ.get(variable, "")
# A fresh folder for this run's files. Only regular files directly inside it come back.
out = tempfile.mkdtemp(prefix="pirlo-out-")
os.environ["PIRLO_OUT"] = out
captured = io.StringIO()
status = 0
signal.alarm(30)
with contextlib.redirect_stdout(captured), contextlib.redirect_stderr(captured):
    try:
        exec(compile(code, "<worker>", "exec"), {"__name__": "__main__"})
    except SystemExit as stop:
        status = stop.code if isinstance(stop.code, int) else int(stop.code is not None)
        if stop.code is not None and not isinstance(stop.code, int):
            print(stop.code, file=sys.stderr)
    except BaseException as error:
        # Hide this wrapper's frame so the traceback starts in the worker's code.
        traceback.print_exception(type(error), error, error.__traceback__.tb_next)
        status = 1
signal.alarm(0)
output = captured.getvalue()
if reference:
    output = output.replace(reference, "[credential reference]")

files, skipped, total = [], [], 0
for entry in sorted(os.scandir(out), key=lambda e: e.name):
    if not entry.is_file(follow_symlinks=False):
        continue
    size = entry.stat(follow_symlinks=False).st_size
    if len(files) == FILE_COUNT or total + size > FILE_BYTES:
        skipped.append(entry.name)
        continue
    with open(entry.path, "rb") as f:
        files.append({"name": entry.name, "data": base64.b64encode(f.read(FILE_BYTES - total)).decode()})
    total += size
shutil.rmtree(out, ignore_errors=True)
if skipped:
    output += "\n[Pirlo returns up to %d files, %d MB in all. Not returned: %s]" % (
        FILE_COUNT, FILE_BYTES // 1024 // 1024, ", ".join(skipped[:10]))


def clip(text):
    # Keep the start and the end: what the code found, and how it ended.
    if len(text) <= LIMIT:
        return text
    head = LIMIT // 4
    marker = "\n[\u2026 %d characters cut \u2026]\n" % (len(text) - LIMIT)
    return text[:head] + marker + text[len(text) - (LIMIT - head - len(marker)):]


print("PIRLO-RESULT " + json.dumps({"exit": status, "output": clip(output),
                                        "truncated": len(output) > LIMIT, "files": files}))
