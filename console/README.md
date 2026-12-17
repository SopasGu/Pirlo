# Pirlo owner console

The mobile home screen has five tiles. Approvals gets the largest tile so a pending decision is visible without scrolling. The wax seal is decorative. Only a confirmed decision from the authenticated owner changes access.

<img src="../docs/console.png" width="340" alt="Mobile preview with a red wax seal on Approvals and four gold-on-iron tiles">

## Try it without a controller

Open [Mobile console](https://github.com/SopasGu/Pirlo/actions/workflows/console.yml), choose a passing run and download **Pirlo-console** from Artifacts. Extract the archive and open `Pirlo-preview.html` in a browser. Everything is embedded, including the fonts and images. The preview starts with two pending requests and one active grant. Use **Reset demo** to restore the sample data. No credentials or network connection are required.

## Use the lab console

The [controller](../controller/README.md) serves the live console on the same loopback origin at `/console/`. A grant link takes the form `/console/#grant/<id>`. The fragment carries the request ID only. Unlock with the lab owner token. A client token or a link alone cannot read the owner snapshot or make a decision. The page holds the token in memory and clears the session on lock or reload.

| View | What the owner can do |
| --- | --- |
| Approvals | Inspect the worker, purpose, destination, allowed routes, task, sandbox and revision. Confirm, shorten or deny the request. |
| Vault | Review the synthetic Home Protect provider and its two allowed operations. The console never reads the provider key. |
| Agents | See configured OpenClaw roles and client-reported agents, then open their grant history. |
| Active access | Check the scheduled close, revoke a grant and follow cleanup to confirmed removal. |
| Activity | Filter decisions and access events, then open the matching grant record. |

The browser refreshes the authenticated snapshot every five seconds while visible. Countdown values use the controller clock. A timer reaching zero does not prove that access has ended. **Cleanup unconfirmed** means Pirlo could not verify removal and will retry.

## What the tests cover

The standalone sample exercises navigation and decisions without a backend. A separate mobile Chromium test uses the actual TypeScript controller, SQLite, OpenShell and simulated HTTPS camera. It opens a grant link, checks owner authentication, races two browser tabs, shortens one grant, denies another, exercises the approved operation, temporarily takes the CLI offline at revocation and checks that cleanup succeeds after recovery. No real camera credentials, screenshots of token entry, Playwright traces or browser profiles are uploaded.

The console is still a single-owner lab prototype. Vault and agent registration are read-only. The active provider is defined by the lab catalog, with no live credential health check. Tailscale owner identity, a combined OpenClaw-to-browser approval handoff and real-device testing remain open. Keep the controller on loopback.

## Assets

The candlelit desk and sealed envelope are original generated illustrations. The icons are inline SVG. Cinzel, EB Garamond and DM Sans are bundled as Latin variable WOFF2 files from Fontsource with the corresponding SIL Open Font Licenses in [assets](assets/). The live UI loads no third-party scripts, fonts or images.
