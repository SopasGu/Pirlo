# Pirlo roadmap

## First hands-on session

Start with [the owner walkthrough](hands-on.md). Observe pairing, a denied request, a read-only grant and verified cleanup. Capture where a human hesitates and what the agent retains. Keep the existing UniFi profile path available independently of connector development.

## Service onboarding

1. Offer tested native integrations in the Vault. Prefer owner-reviewed OpenAPI imports for new HTTP services. Show the destination and exact operations before saving. Keep resource-specific profiles for advanced configurations.
2. Connect MCP tools through the same agent rules. Start with [pinned tool definitions and explicit argument values](mcp.md). Next add authenticated in-console discovery, a change review screen, additional transports and delegated authentication. Newly advertised tools receive no access.
3. Explore an explicitly broad destination and method mode only when neither OpenAPI nor a curated profile works. Explain its limitations and never enter it automatically after a failed import.

## Website logins

Built: the owner saves a website login, Pirlo signs in inside the grant's sandbox, removes the password and hands the agent a signed-in browser limited to that login's websites ([D57](decisions.md)). Tested against a synthetic shop. Next, in this order:

1. **Sign out at the website when access ends,** and say when it could not be confirmed. Until then a copied session cookie can outlive the grant.
2. **Answer a code from the phone.** The sign-in waits while the owner types the code into the approval card.
3. **Keep the session away from the agent's code.** Run the browser and the agent's code as separate programs, so the code gets a page to drive and no cookies.
4. **Narrower operations per website,** such as reading statements only, written as exact routes like any other service.
5. Try real websites with a test account, and list what works.

## Later

Consider exposing Pirlo as an MCP server to additional client applications once per-client identity, revocation and consent work independently of OpenClaw.
