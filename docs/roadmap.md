# Pirlo roadmap

## First hands-on session

Start with [the owner walkthrough](hands-on.md). Observe pairing, a denied request, a read-only grant and verified cleanup. Capture where a human hesitates and what the agent retains. Keep the existing UniFi profile path available independently of connector development.

## Service onboarding

1. Offer tested native integrations in the Vault. Prefer owner-reviewed OpenAPI imports for new HTTP services. Show the destination and exact operations before saving. Keep resource-specific profiles for advanced configurations.
2. Connect MCP tools through the same agent rules. Start with [pinned tool definitions and explicit argument values](mcp.md). Next add authenticated in-console discovery, a change review screen, additional transports and delegated authentication. Newly advertised tools receive no access.
3. Explore an explicitly broad destination and method mode only when neither OpenAPI nor a curated profile works. Explain its limitations and never enter it automatically after a failed import.
4. **Ship ready-made services.** Test a set of common services and offer them in the Vault, so most owners never import a description. Then define a format for sharing more. A shared service is untrusted, like an OpenAPI description: the owner reviews its destination and every route before saving, and an update goes back to the owner.

## Kinds of credentials

Built: a service gets its key in one header, either as the whole value or as `Authorization: Bearer <token>`. OpenAPI imports and MCP servers take an `X-API-Key` key or a bearer token ([D58](decisions.md)). Tested against synthetic services, not yet a real one. Next, in this order:

1. **Accept more kinds of keys:** basic auth, then keys sent in the query string or path. OpenShell's provider profiles [document all of these](https://docs.nvidia.com/openshell/how-it-works/providers/profiles). First confirm in the lab that the pinned version (0.1.12) inserts each one only where the profile says, and that no response or log shows it.
2. **Connect an account with OAuth,** starting with Google, Microsoft and GitHub. The owner signs in once and sees the permissions the account granted. OpenShell keeps the refresh token and inserts a short-lived access token on allowed routes, so the sandbox holds neither. Pirlo adds the consent flow, asks for the narrowest permissions an operation needs, and says when the owner must sign in again. Removing the account also revokes its token at the provider, or says that it could not be confirmed. This also depends on a lab check of OpenShell's token refresh.

## Website logins

Built: the owner saves a website login, Pirlo signs in inside the grant's sandbox, removes the password and hands the agent a signed-in browser limited to that login's websites ([D57](decisions.md)). Tested against a synthetic shop. Next, in this order:

1. **Sign out at the website when access ends,** and say when it could not be confirmed. Until then a copied session cookie can outlive the grant.
2. **Answer a code from the phone.** The sign-in waits while the owner types the code into the approval card.
3. **Keep the session away from the agent's code.** Run the browser and the agent's code as separate programs, so the code gets a page to drive and no cookies.
4. **Narrower operations per website,** such as reading statements only, written as exact routes like any other service.
5. Try real websites with a test account, and list what works.

## More agents

Offer Pirlo as an MCP server, so Claude Code, Codex and other agent runtimes can request access the way OpenClaw does. The owner's rules, approvals and sandboxes stay the same, and approval stays in Pirlo. First, per-client identity, revocation and consent must work independently of OpenClaw: each client pairs with its own token and speaks only for its own agents.
