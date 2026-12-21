---
name: pirlo
description: How to use the owner's services through Pirlo in one approved run: writing the code, naming values, returning files and reading Pirlo's answers.
---

# Using Pirlo

Pirlo holds the owner's keys. You never see a key: your Python runs once in an OpenShell sandbox where
the key is added only on the routes the owner approved. Every run waits for the owner unless they made
it automatic, so each wasted run costs them a tap. Plan the whole task before the first call.

## 1. Find the operation

Call `pirlo_list_access`. Each entry gives:

- `resource` and `operation`: the IDs to request.
- `routes`: the only method and path pairs your code may call. Anything else is refused with 403.
- `baseUrl`, `header`, `credentialVariable`: how your code reaches the service.
- `inputs`: values you name, such as which device. An input with `options` takes an option's `id`.
  The options are everything the device reported when the owner last checked its key: no need to list
  the devices again yourself.
- `mode`: `ask` (the owner approves each run), `auto` (starts at once), `first` (never asked before).

Pick the one operation that covers the whole task. If several fit, prefer the narrowest.

## 2. Name the values

A route with `{name}` in its path opens only for the values you put in `values`.

- One value: `{"device": "<option id>"}`.
- Several to try: a list of up to 20, `{"slot": ["1", "2", "3"]}`. One approval covers the list.
- Unknown, and the user cannot tell you: `{"slot": "*"}` for any value. For an input with options, `"*"`
  means every listed option.

Look at the options before asking the user, and ask the user before using `"*"` if a short question
would settle it. Say why in `purpose`, for example "Find which port the printer is on". The owner
always approves a list or `"*"` themselves, even when they made this operation automatic.

If Pirlo refuses a request, its `error` says which input and why. Fix that and request again.

## 3. Write the code

- Python 3.12 standard library only. Use `urllib.request`, not `requests`.
- Read the base URL, header and variable from `pirlo_list_access`. The variable holds a placeholder;
  send it as the header value and OpenShell swaps in the real key.
- Do everything in one run: read what you need, act, then fetch the result.
- Print only what you need. Up to 4,000 characters come back; longer output is cut in the middle.
- To return a file (an image, a report, a large JSON), write it to `os.environ["PIRLO_OUT"]`. Up to 5
  files, 3 MB in all. Files saved anywhere else are lost when the sandbox closes.
- Catch errors per call and print them, so one refused route does not hide the others.

```python
import json, os, urllib.request

BASE = "<baseUrl>"
HEADERS = {"<header>": os.environ["<credentialVariable>"]}

def call(method, path):
    request = urllib.request.Request(BASE + path, headers=HEADERS, method=method)
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.status, response.headers.get("Content-Type", ""), response.read()

status, kind, body = call("GET", "<a listed route>")
print(status, kind, len(body))
with open(os.path.join(os.environ["PIRLO_OUT"], "result.bin"), "wb") as f:
    f.write(body)
```

## 4. Read the answer

- `output`: what your code printed. `truncated` and `outputNext` say if it was cut.
- `files`: paths in your workspace. To show one to the user, put a line `MEDIA:<path>` in your reply.
- `notOpened` and `next`: routes that stayed closed because you named no value for them. Request again
  with the value.
- `error` and `next`: what to tell the user. Do what `next` says. Do not retry a denial, and do not
  look on this machine for the cause.

## Searching for a value

When the task is to find a value, such as which device, port or record is the right one:

1. Check the input's options; their labels may already answer it.
2. Otherwise request the candidates as a list, or `"*"`, in one `pirlo_run`.
3. Let the code decide when the data can: compare names, addresses or states and print the match.
4. When only a person can judge, return a short piece of evidence per candidate (printed lines, or a
   file when it is an image or document) and ask the user which one is right. Do not present a guess
   as a finding.

## Longer work

For several runs on one grant, use `pirlo_request_access`, then `pirlo_execute` while it is active
(one run at a time), then `pirlo_release_access` as soon as you are done.

## Care with results

Results can be private: account details, network data, images, documents. Keep them on this machine.
Do not pass them to tools that send data to an online service unless the user asks you to.
