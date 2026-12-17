"""Runs a worker's own Python code inside its OpenShell sandbox.

OpenShell is the boundary: the code sees only a placeholder for the key, and the
sandbox policy decides which routes get the real one. This wrapper only bounds
the output and keeps the placeholder out of transcripts. It is not a security
control, because the code runs in the same process and can bypass it.
"""
import contextlib
import io
import json
import os
import signal
import sys
import traceback

LIMIT = 4000
code, = sys.argv[1:]
reference = os.environ.get("PROTECT_API_KEY", "")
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
print("PIRLO-RESULT " + json.dumps({"exit": status, "output": output[-LIMIT:],
                                        "truncated": len(output) > LIMIT}))
