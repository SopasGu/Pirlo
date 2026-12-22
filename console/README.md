# Pirlo owner console

Open a request link to see the agent, the permission it needs and the requested duration. Once you’re signed in, **Approve** and **Deny** each take one tap. The card shows the operation’s description from the grant’s saved scope, so it reads the same for any service. The agent’s stated purpose appears separately under **See details**. If the console cannot read the scope, it says so and offers only **Deny**.

<img src="../docs/approvals.png" width="320" alt="Two mobile requests with durations and Approve and Deny buttons"> <img src="../docs/console.png" width="320" alt="Pirlo home with five navigation tiles">

**Approve** uses the displayed time. To shorten it, open **See details** and choose a preset. The time on the card updates before you approve. Access is scheduled to close at the end of that period, measured from approval. A controller outage can delay removal.

## Try it without a controller

Open [Mobile console](https://github.com/SopasGu/Pirlo/actions/workflows/console.yml), choose a passing run and download **Pirlo-console** from Artifacts. Extract the archive and open `Pirlo-preview.html` in a browser. Everything is embedded, including the fonts and images. The preview opens on two pending requests and has one active grant. Tap the Pirlo logo or back arrow for all five views. Use **Reset demo** to restore the sample data. No credentials or network connection are required.

## Use the lab console

A grant link takes the form `/console/#grant/<id>`. The fragment carries the request ID only. A client token or a link alone cannot read the owner snapshot or make a decision.

With [trusted proxy identity](../controller/README.md#owner-identity), open the link to go directly to the request. Pirlo checks the owner on every read and decision. **Hide console** clears the displayed data. Reopening or reloading checks the device identity again. Hiding the console does not sign the device out of the identity provider.

In the local token lab, the controller serves the console on loopback. Enter the owner token to unlock it. The page holds the token in memory and clears it on lock or reload.

| View | What the owner can do |
| --- | --- |
| Approvals | Approve or deny a request. Expand details to shorten access or inspect the purpose and result. Technical details include the destination, OpenShell provider and allowed routes from the saved policy, plus the task, sandbox and revision. |
| Vault | Review the configured service (the synthetic Home Protect provider by default) and its operations. The console never reads the provider key. |
| Vault, website logins | Add a website, user name and password; Pirlo signs in once to check. If a page sends the password to another host, or needs other websites, the owner allows each one by name. Edit, replace the password or remove it. The approval card names the website, the account and whether the agent can change things. |
| Agents | See configured OpenClaw roles and client-reported agents, then open their grant history. |
| Active access | Check the scheduled close, confirm revocation and follow cleanup to verified removal. |
| Activity | Filter decisions and access events, then open the matching grant record. |

The browser refreshes the authenticated snapshot every five seconds while visible. Countdown values use the controller clock. A timer reaching zero does not prove that access has ended. **Cleanup unconfirmed** means Pirlo could not verify removal and will retry.

## What the tests cover

Chromium and WebKit exercise the offline sample at widths from 320 to 1280 pixels. Both pending requests fit on the 390 × 844 test screen with their action buttons visible. A request for a different service, provider and operation (`tests/console/alternate.yaml`, built with the controller's own loader) must show its own description, destination and routes as escaped text. Unreadable scopes must show no Approve button. A separate mobile Chromium test uses the actual TypeScript controller, SQLite, OpenShell and simulated HTTPS camera. It opens a grant link, checks owner authentication, races two browser tabs, shortens one grant, denies another, exercises the approved operation, temporarily takes the CLI offline at revocation and checks that cleanup succeeds after recovery. No real camera credentials, screenshots of token entry, Playwright traces or browser profiles are uploaded.

The console is still a single-owner lab prototype. Vault and agent registration are read-only. The active provider is defined by the lab catalog, with no live credential health check. The [OpenClaw integration](../openclaw/README.md) also exercises the handoff from rendered chat links to mobile browser decisions. The VM test uses a simulated identity proxy. Real Tailscale owner identity and physical device testing remain open.

## Assets

The red wax seal with the gold P is Pirlo’s logo. The icons are inline SVG. DM Sans is bundled as a Latin variable WOFF2 file from Fontsource with its [SIL Open Font License](assets/dmsans-OFL.txt). The live UI loads no third-party scripts, fonts or images.
