# Plugins (experimental)

Use **Settings → Plugins** to install a local package or subscribe to a store. Nexterm accepts `.nexterm-plugin` packages. VS Code `.vsix` extensions are unsupported.

## Install a local plugin

Choose **Install Local Plugin**, open the package and review its source and permissions before approving installation. Only install plugins from publishers you trust.

To try the Hello counter in the repository, run this command at the repository root and select the package it produces.

```powershell
node scripts/pack-plugin.mjs plugins/hello
```

## Add a store

Open **Settings → Plugins → Store → Add Store**. Check the URL before adding it. Nexterm trusts the public key from the first connection and checks Ed25519 signatures and the sequence number (`seq`) for subsequent updates.

## Review permissions

Background scripts run in a Worker. Each view uses an isolated iframe. Both communicate with Nexterm through the SDK.

| Permission | What it allows |
| --- | --- |
| `permissions.network` | Contact listed HTTPS origins |
| `permissions.networkRequest` | Request approval for another HTTPS origin at runtime |
| `permissions.sessions` | Open a temporary SSH session with approval |
| `permissions.credentials` | Store entries in Windows Credential Manager, isolated by plugin and origin |

<DocImage src="/media/diagrams/plugins.en.png" alt="How plugins communicate with Nexterm through the SDK" width="2285" height="1085" />

## Develop and publish a plugin

Plugins can add views to the status bar, toolbar, sidebar, panels, tabs and dialogs. They can also register commands, shortcuts, context menus, quick commands and session sources. See the [SDK types](https://github.com/rty813/nexterm/blob/main/plugins/sdk/nexterm.d.ts) and [developer guide in Chinese](https://github.com/rty813/nexterm/blob/main/docs/plugin-sdk.zh-CN.md).

Serve the store as a static directory through [the relay](/en/guide/relay) at `/store/` or another HTTPS host. Use the `keygen`, `build` and `verify` subcommands of `scripts/plugin-store.mjs` to create signing keys, build the catalog and verify it.

```text
store/
├── index.json
├── index.json.sig
└── packages/<plugin-id>/<version>.nexterm-plugin
```
