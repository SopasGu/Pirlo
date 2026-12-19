# Pirlo • Recording plan

**Working title — Can my AI check the camera without getting the key?**

Aim for 2 minutes 30 seconds. This is an editorial target. The [official challenge](https://dev.to/challenges/openclaw-2026-12-16) asks for a short demo showing OpenShell in action. The DGX Spark sponsor award emphasizes meaningful OpenShell use, creative security and practical usefulness. Put an actual enforcement result on screen. A phone approval alone does not demonstrate that.

## Shot list and suggested narration

### 0:00–0:12 · Begin in OpenClaw

**Show** the owner asking “Is the Front Door camera online? Don’t move it.” Cut to the one-minute request. Pause before deciding. Use walkthrough pages 1 and 24 for framing.

**Say** “I want my assistant to check the camera. I don’t want it to keep my camera key, and I certainly don’t want a status check to turn the camera. So what actually stops it?”

### 0:12–0:25 · Give each component one job

**Show** the diagram on page 2. Highlight OpenClaw, Pirlo, the owner, then OpenShell. Keep the service at the end of the line.

**Say** “OpenClaw figures out the task. Pirlo checks which agent is asking and what I’ve allowed. When access is approved, Pirlo creates an OpenShell sandbox. That’s where the agent’s code runs.”

### 0:25–0:43 · Establish the relationship once

**Show** Agents → Pair a gateway → discovered agents. Cut to Vault → Add a key → Protect → chosen console → empty key field → Working. Show the phone and desktop handoff for a beat if there’s room. Use pages 6 and 9–14.

**Say** “I pair the gateway once. Pirlo discovers its agents. I choose my console, verify it, and enter a restricted key through the Vault. OpenShell holds the key. I don’t put it in a chat.”

### 0:43–0:55 · Separate read and movement

**Show** main’s View cameras row on Ask every time. Set Move a camera to Never on the recording fixture. Show the saved state. Pages 15–16 explain this interaction. The supplied rules screenshot still has movement undecided, so record the change or describe it as an option.

**Say** “Viewing and moving are separate operations. I can let this agent ask to view and hide movement entirely. Other agents can have different rules.”

### 0:55–1:25 · Follow one request

**Show** the real OpenClaw interaction, tool discovery, the operation it chose and its review link. Follow it to the phone. Show the camera, duration, and See details. Read the scope and approve. Cut from setup to Active access, labeling any elapsed time. Pages 18–20 and 24–26.

**Say** “The plugin finds the camera by name. I see who’s asking, what they need and for how long. View includes inventory and recorder reads, plus this camera’s details and snapshot. I can shorten the time or deny it. This time I’ll approve.”

### 1:25–2:05 · Prove the boundary

**Show** a clear chapter card reading “Controlled test · real OpenClaw and OpenShell · simulated camera · scripted model.” Use [the paired run](https://github.com/SopasGu/Pirlo/actions/runs/50542183173), search for “Verified sandbox result” and hold on the status worker first. Use page 34 and `screens/gateway.png` for a legible replay. Identify the status worker as an inventory-only lab role. Keep the original output available.

**Say** “Here’s the part I wanted to prove. In this controlled test the status worker has inventory access. Its code also tries to move the camera. OpenShell blocks that request with a 403. The inventory call in that same sandbox succeeds, and the camera reports connected.”

**Show** the second worker’s results. Highlight preset 0 blocked, preset 1 accepted and snapshot 200. Show the verified receiver check and the worker’s credential reference in the original run. The receiver saw only the allowed calls. Do not show raw environment variables.

**Say** “Another worker has permission for preset one. Preset zero still fails. The approved move succeeds and a JPEG comes back. The worker only sees a credential reference. OpenShell supplies the real key on approved traffic.”

### 2:05–2:22 · Give the answer and close access

**Show** the combined result in the lab, then label the return to the owner walkthrough. Show Activity → Closed, and Active access → Nothing open. Use pages 21–22. If recording your own real camera response, capture it in a separate take and keep it distinct from the fixture.

**Say** “One worker released its grant. The other finished its session, and Pirlo cleaned up after it. I can see what happened and confirm that nothing is still open.”

### 2:22–2:30 · End with the practical benefit

**Show** More services and the reviewed route from page 32, then the Pirlo seal. Leave MCP for a longer technical cut.

**Say** “I can use this for another service, too. I decide what the agent can do, and OpenShell enforces the boundary.”

## Capture checklist

- The guide shows the real Pirlo UI driven by synthetic fixtures. The terminal images reformat measured results. They are not screenshots of an OpenClaw chat. Record an actual gateway conversation for a finished film or label the suggested prompt as an illustration. No real camera footage is included.
- Capture a clean portrait screen at native resolution and a landscape gateway view. Use large callouts for the operation, remaining time, 200 and 403. Keep audio continuous across setup cuts. Avoid zooming a full-length phone page until it becomes unreadable.
- Before a live take, run a rehearsal with one dedicated test agent, a scoped key and minimal tools. Record no API key, pairing code, browser auth, real IP, device list, personal footage, notification preview or private URL. Run every blocked-write demonstration against the disposable receiver only.
- If hardware is unavailable, use the synthetic demonstration throughout. Say which parts are simulated before displaying results. The standalone preview is for practicing the owner decisions. It cannot prove enforcement.
- Optional 20-second extension — show the [OpenShell lab](https://github.com/SopasGu/Pirlo/actions/runs/50541691223) MCP control. A tool-name rule distinguished tools but admitted another preset. Pirlo added argument checks. Keep this distinction in the OpenShell survey.
- For the sponsor entry, use the DEV template, name the required main track, opt into North Pole Security, include the demo and testing instructions, and submit the required OpenShell feedback survey. Check eligibility and deadline on the [challenge page](https://dev.to/challenges/openclaw-2026-12-16). Private Actions links are internal evidence. Publish sanitized excerpts for judges without repo access.
