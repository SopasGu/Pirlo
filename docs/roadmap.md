# Pirlo roadmap

## First hands-on session

Start with [the owner walkthrough](hands-on.md). Observe pairing, a denied request, a read-only grant and verified cleanup. Capture where a human hesitates and what the agent retains. Keep the existing UniFi profile path available independently of connector development.

## Service onboarding

1. Offer tested native integrations in the Vault. Prefer owner-reviewed OpenAPI imports for new HTTP services. Show the destination and exact operations before saving. Keep resource-specific profiles for advanced configurations.
2. Connect MCP tools through the same agent rules. Start with [pinned tool definitions and explicit argument values](mcp.md). Next add authenticated in-console discovery, a change review screen, additional transports and delegated authentication. Newly advertised tools receive no access.
3. Explore an explicitly broad destination and method mode only when neither OpenAPI nor a curated profile works. Explain its limitations and never enter it automatically after a failed import.

## Website logins and browser credentials — planned

The first milestone is a synthetic billing portal with login, statement viewing and account settings. A dedicated trusted login process should fill the username and password in a disposable browser. Determine whether the OpenShell provider interface can support this credential flow before choosing a storage backend. Document any new trusted process and where plaintext is visible.

- No unrestricted browser, debugging socket, password field, cookies, storage export, screen capture during login or reusable session capability goes to the worker.
- Grant specific tasks such as reading a statement. Restrict origin, navigation, redirects, downloads and submitted actions independently. An authenticated browser alone cannot enforce read-only access.
- Handle MFA through an owner prompt. Stop on unrecognized screens, cross-origin navigation, unexpected challenges or expired approval.
- On release, revoke or expiry, attempt server-side logout and verify browser/profile destruction. Report unconfirmed cleanup. Distinguish local deletion from invalidating a server session.
- Before any real login, prove the mock settings change fails, session reuse fails, other origins are blocked and planted credentials and cookies stay out of model inputs, logs and screenshots.

## Later

Consider exposing Pirlo as an MCP server to additional client applications once per-client identity, revocation and consent work independently of OpenClaw.
