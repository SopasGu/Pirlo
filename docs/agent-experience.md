# Agent experience

How an agent finds out what Pirlo can do for it, asks for it, and recovers when the answer is no. This records the reasoning behind D51 and D52 in [decisions](decisions.md), so later changes can be held against it.

## What went wrong first

In the first live trial, a paired OpenClaw agent was asked which cameras were up. It did not use Pirlo. It scanned the local network, called the camera console directly, tried to log in without a key, searched its own stored credentials and tried a browser. Asked what the Pirlo plugin was, it spent a dozen shell commands reading the plugin's source and logs. When it was finally told to use Pirlo, it was told it had no access, and it began investigating that too.

Pirlo did nothing wrong: every refusal was correct, and no key left the Vault. But the experience failed all three people involved:

- **The owner** saw an agent poking at their network instead of a request on their phone.
- **The agent** had no way to know Pirlo existed for this, because with tool search on it sees tool names only, and nothing told it which services sit behind them.
- **The service author** had no place to say what their service is for, so there was nothing to tell the agent even if Pirlo had tried.

Each cause is general. None is about cameras, OpenClaw's model choice or this owner's setup, so each fix has to be general too.

## Who we design for

- **The owner**, on a phone, deciding quickly. They should approve or deny a request they understand, never configure something they have not seen used.
- **The agent**, any model, in any runtime. It should know when Pirlo is the answer, ask in one step, and know exactly what to tell the user when the answer is no.
- **The service author**, writing one file. Everything an agent reads about a service comes from that file, so a new service needs no code.

## Principles

1. **Ambient, not invoked.** The agent should not have to be told "use Pirlo". What Pirlo offers is in its context every turn, in a few lines.
2. **Progressive disclosure.** The note names services and operations. Routes, inputs and options are one call away. Nothing the agent does not need yet is sent every turn.
3. **The service file is the only source of service text.** No service is named in Pirlo's code. If a sentence an agent reads mentions cameras, a service author wrote it.
4. **Every dead end names the next step.** A refusal says what to tell the user and that there is nothing to fix on the agent's machine. The agent should never need to investigate Pirlo itself.
5. **Approval is the product; steps are friction.** The owner's decision is the point of Pirlo. Every other step between a question and an answer is something to remove.
6. **Not a demo.** Every default, string and limit has to make sense for an owner with one service or twenty, and for services we have never seen.

## What we built

### 1. Standing guidance, and a note every turn (D52)

Whenever Pirlo's tools are callable, OpenClaw adds the plugin's tool guidance to the system prompt: Pirlo is the only way to the owner's own services, do not look for keys or log in, check `pirlo_list_access`, use `pirlo_run`. It names no service and needs nothing but OpenClaw's default prompt permission.

OpenClaw treats every prompt hook as conversation access, which a plugin from outside OpenClaw must be granted. A credential broker should not need to read conversations, so the specific note below is optional. An owner who grants it gets the agent's own services listed every turn. Without it, the agent learns them from one `pirlo_list_access` call.

Before each turn that may call Pirlo's tools, the plugin adds a short note to the agent's system context:

```
Pirlo holds the owner's keys for these services. It is the only way you can reach them: do not look for keys, log in, or call these services directly.
- <Service title>: <service description>. <Operation> (owner approves); <Operation> (first request, owner decides)
When the user asks about one of these, use Pirlo. For a one-off task call pirlo_run ...
```

It lists every operation the agent could use: those with an Ask or Automatic rule, and while first requests are allowed, those not decided yet. Never is left out. Past 12 services or 40 operations it names the services only, so the cost per turn stays bounded however much the owner adds. The answer is cached for 30 seconds and goes in the system context, which runtimes keep stable for prompt caching. An owner who does not want it can turn off prompt modification for the plugin in OpenClaw's configuration.

When nothing is allowed, the note says so and says where the owner changes it, and that there is nothing to troubleshoot.

The "do not look for keys" line is generic on purpose. It is the behaviour we saw, and it is the same for every service.

### 2. Ask the first time (D51)

Before, an agent could request only what the owner had set to Ask or Automatic. Nothing was set at first, so the agent's first contact was a refusal, and the owner's first task was a grid of agent × service × operation choices for things they had never seen used.

Now a cell with no rule is **undecided**. While the owner's switch is on (the default), an agent may request it. The owner gets a first-request card with three answers:

| Answer | This request | From now on |
| --- | --- | --- |
| **Approve** | Granted | Ask every time |
| **Deny** | Refused | Still undecided |
| **Never** | Refused | Never: hidden from the agent and refused |

Why this shape:

- **The decision moves to the moment of most context.** The owner sees who is asking, for what, and why, on the request they are answering. That is a better time to decide than a settings page.
- **Every first use still needs the owner.** Nothing becomes reachable without a tap. The switch only changes whether an agent may *ask*.
- **Approve keeps Ask, not Automatic.** Automatic means no tap at all, and that should be a deliberate choice made on the Agents page, not a side effect of approving one request.
- **Deny is not Never.** "Not now" and "never this" are different answers. Folding them together would make owners reluctant to deny.
- **Never removes the operation from the agent's view.** An agent should not keep offering something the owner has ruled out.
- **One first request per operation waits at a time.** An agent cannot fill the owner's phone with first requests for the same thing.
- **Turning the switch off is a narrowing.** Grants approved while their operation was still undecided close at once, as any other narrowing does (D48).

The owner can put any operation back to undecided from the Agents page.

### 3. A description in every service file (D52)

`service.description` is now required: one sentence, 10 to 200 characters, that says what the service reaches in the user's words. It is the only service text an agent reads before it asks. Imports write their own: an OpenAPI or MCP description is untrusted, so Pirlo writes a sentence from the host and the owner's choices rather than copying text from the document. Guidance for authors is in the [README](../README.md#adding-a-service).

### 4. Refusals that say what to do

Every outcome that is not "active" or "done" carries a `next` line: denied, timed out, closed, not allowed (403), key changed (409), a first request already waiting (429), Pirlo unreachable, a value not on the device's list. Each says what to tell the user and, where it applies, that there is nothing to fix on this machine. Errors that were thrown are now returned as results, so the agent reads guidance instead of a stack trace it might try to debug.

### 5. One step for a one-off task

`pirlo_run` requests one operation, waits for the owner, runs the agent's code or MCP arguments once in the grant's OpenShell sandbox, and always releases the grant. Most questions are one-off, so most now take one tool call after reading the operation's details. The four separate tools stay for work that needs several runs under one grant.

## What we did not build, and why

- **Per-operation code examples in the note.** They would cost tokens every turn for detail the agent needs only once, and they would have to be written per service. `pirlo_list_access` already has the routes and inputs.
- **A shipped skill.** A skill is runtime-specific, and it would duplicate the note. The note works for any runtime that can add system context.
- **Pinning Pirlo's tools outside tool search.** That is the runtime's choice, not ours, and the note makes it unnecessary.
- **Automatic from the request card.** See above: it should take a deliberate visit.

## Open: the agent's own shell

In OpenClaw, an agent's shell commands run as the gateway's user. That user can read the plugin's gateway token, and with it act as any agent on that gateway. Pirlo's trust boundary already names this (D47: a compromised gateway can act as any of its own agents), but a curious agent is not a compromised gateway, and Automatic rules assume the agent cannot reach the token. The fix belongs in the runtime: run agent commands as a user that cannot read the gateway's state. This is a deployment requirement for owners who use Automatic, and it should be documented as one.

## How we will know it works

- **Taps from a new key to the first answer:** one (approve the first request).
- **Tool calls per question:** one or two (`pirlo_list_access` when needed, then `pirlo_run`).
- **Bypass attempts:** none. No scanning, logging in or key searching when Pirlo covers the service.
- **No prompting:** the user should not need to say "use Pirlo".
- **Not just UniFi:** the same results with a service the code has never seen, such as an imported OpenAPI service.
