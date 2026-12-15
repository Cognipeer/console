# OAuth Apps

An OAuth app is a client you registered at an authorization server — Google, Microsoft Entra ID, Atlassian, GitHub, Salesforce or any OAuth 2.0 server. A workspace administrator adds it once under **Settings → OAuth apps**; MCP servers and connectors then sign in with it instead of each carrying its own client.

[[toc]]

## Adding an app

1. Register a client at the provider. Use the **redirect URI** Settings shows (`<your Console address>/api/oauth/callback`); it is the same for every app.
2. In **Settings → OAuth apps**, choose **Add OAuth app**, pick the provider and enter the client ID and the client secret.
3. Choose what the app allows:
   - **Allowed scopes** — anything that uses the app may ask only for these. *Allow any scope* removes the limit (not recommended).
   - **Hosts its tokens may be sent to** — host names, or `*.example.com` for one level of subdomain. A known provider brings its own hosts; you may narrow them, not add others.
   - **Used by** — MCP servers, connectors, and (off by default) the servers people add themselves in a portal; all projects, or only some.

| Provider | What you enter besides the client | Notes |
| --- | --- | --- |
| Google | — | Asks for offline access, so a refresh token is issued. |
| Microsoft Entra ID | Directory (tenant) ID or domain | `offline_access` is always asked for at sign-in. For the client credentials grant, allow the resource's `/.default` scope (`https://graph.microsoft.com/.default` for Microsoft Graph): an app-only token is asked for with it alone. Enter the secret's end date: you are warned 30 days before. |
| Atlassian | — | The sign-in asks for the `api.atlassian.com` audience. |
| GitHub | The address of GitHub Enterprise Server, if you use one | |
| Salesforce | Your My Domain address, if you sign in there | |
| Notion | — | A public integration. Notion has no scopes: what it may do is set on the integration in Notion. |
| Asana | — | |
| monday.com | — | |
| Calendly | — | |
| Bitbucket Cloud | — | An OAuth consumer of your workspace. |
| OAuth 2.0 (generic) | Its endpoints (or the issuer, to read them from its metadata), client authentication, PKCE | Enter the hosts its tokens may go to. |

## The client secret

The secret is write-only: it is stored encrypted and never shown again; Settings shows only its last four characters. **Replace secret** changes it without touching the connections.

Changing the client itself — the client ID, the provider's directory or address, or a generic app's endpoints — needs the secret again, and removes the connections made with the old client (Settings tells you how many first). Allowing tokens to go to a new host also asks for a confirmation.

## Connections

A connection is one sign-in with an app: for the whole workspace, for one project, or a person's own. **Connect** on an app's page signs in for the workspace or for a project; an app that uses the client credentials grant connects without a sign-in.

Tokens are stored encrypted and never returned by the API. Before a token is used, Console checks again that the app is on, that this use and this project may use it, that the address is one of its hosts and that the scopes are allowed and were granted. A token is renewed shortly before it ends; when the provider no longer accepts the grant, the connection asks for a new sign-in.

**Disconnect** removes a connection and revokes it at the provider where the provider offers revocation. Deleting an app removes its connections the same way; an app in use is deleted only after you type its key.

## MCP servers

A remote MCP server that uses **OAuth 2.0** chooses its app in its settings: the apps open to MCP Hub in the server's project are listed. Its scopes must be within the app's allowed scopes, and its address must be one of the app's hosts; both are checked when the server is saved and again on every call. **Discover from the server** fills the scopes and the resource indicator (RFC 8707) the server publishes.

When the server's authorization server offers dynamic registration, choose **Register a client for this server** instead: when the server is saved, Console registers a client and keeps it as an app marked **Automatic** in Settings → OAuth apps, open only to that server. It is removed, with its connections, when the server is deleted or switched to another app.

Each grant is kept per resource: two MCP servers that use the same app with different resource indicators never share a token. The server's page shows which app it signs in with and its connection; **Connect** signs in there (the shared connection), or under **My account → Connected accounts** for a server that uses each person's own account.

## Connectors

A connector whose sign-in method is **OAuth** signs in with an app of the workspace: the connect form lists the apps that fit the method, and asks which one when several do. An app fits when it is on, open to connectors in the connector's project, uses the sign-in (authorization code) grant, is for the method's provider (a **generic** app with the method's token endpoint for a system that has no template), allows the scopes the method asks for, and lists every address the connector sends the token to among its hosts. With no app that fits, the method is shown but off, with a link here.

The sign-in comes back to the same callback, `<APP_URL>/api/oauth/callback`. The app's rules are checked again on every call, so turning the app off or narrowing its projects, scopes or hosts stops the connectors that use it.

When a connector is added, **Whose account** decides who signs in. The choice cannot be changed once the connector exists.

### One shared account

This is the default. A connectors administrator of the connector's project signs in on the connector's page, and only such an administrator can finish that sign-in. The connector keeps one grant, and everything that uses the connector shares it: agents, flows, triggers and knowledge sources. The connector's page shows the grant as the connected account. **Disconnect** on the connector removes the grant, and revokes it at the provider when the provider supports revocation.

### Each person's own account

This mode is offered only for a sign-in method that uses an OAuth app of this installation with the sign-in (authorization code) grant. A method with a key, a method that uses the client credentials or password grant, and a method with a client of its own are always shared.

**The OAuth app.** Everyone signs in with one app of the workspace, chosen when the connector is added. The form shows the app, and asks which one when several fit. When no app fits, the connector cannot be added in this mode. Connectors administrators can choose another app on the connector's **Account** tab. People who already connected keep their sign-in, and their next sign-in uses the new app. If the chosen app is removed, turned off or no longer fits, nobody can connect until an administrator chooses another.

**Connecting.** Each person connects their own account under **My account → Connected accounts**. In a portal, people use the portal's connected accounts, also in the desktop and mobile apps. Only that person can finish their own sign-in. The connector's page offers no shared sign-in.

**Which account a call uses.** A call uses the account of the person it is made for, never another person's:

- **A person's own call** uses that person's account. This covers a call from a portal, the console chat or the playground, and a direct message from a matched person in a messaging channel. It also covers API, MCP and A2A calls. A call made with an API token is made for the token's owner. When the token [acts for a user](/guide/authorization#acting-for-a-user-verified-identity), it is made for that user instead.
- **A call made for no one in particular** is refused. This covers a flow, a trigger, a schedule, a channel or group that other people read, and a messaging connection that runs everyone as one person. For the same reason, such a connector offers no triggers and no knowledge sources.

**When the person has no account.** If the person has not connected, or must sign in again, what happens depends on where the call comes from:

- In a portal, the console chat or the playground, the person can be asked. The agent pauses with a **Connect your account** card and continues after the sign-in.
- Anywhere else, the call fails with a message that says where to connect.

**Removing accounts:**

- Connectors administrators see on the connector's page who has connected, and can remove a person's account.
- Each person can disconnect their own account.
- When a person is removed from the workspace, their accounts are removed too.

Each removal revokes the grant at the provider when the provider supports revocation.

### Connectors with a client of their own

Connectors that sign in with their own client — the client credentials and password grants — keep that client in the connector's account and use no app. A connector signed in before its sign-in moved to OAuth apps keeps its token until the token is about to end; then it asks for a new sign-in with an app.

## Who can manage OAuth apps

The `oauth-apps` permission (Owner and Admin by default) covers the page and its API. Every change is written to the audit log (service `oauth-apps`) without secrets or tokens.
