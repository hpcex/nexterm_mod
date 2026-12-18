# API testing

An API session keeps a project's requests and environments together. For example, a store might group its endpoints into Products, Orders and Shipping folders. Use the toolbar to switch environments or SSH routes while keeping the same request open.

<DocImage src="/media/api/workspace-en.png" alt="Store API session showing the request list, a JSON order sent to staging through SSH and the 201 Created response" width="2880" height="1368" />

## Send your first request

For a quick test, enter `https://example.com/` or paste a `curl` command in the quick connect bar. Press Enter to open a draft. Check the URL and headers, then press `Ctrl+Enter` to send.

To keep requests with a project, start in the session manager.

1. Create a session, select **API** and give it a name. Choose **Nexterm data folder** to sync requests and environments with your settings. Choose **Local folder** to manage the files yourself in a project directory.
2. Click **Save & Connect**. Click **+** on the request tab bar to create an HTTP request. For GraphQL, WebSocket or gRPC, right-click the request list and select the request type.
3. Select `GET`, enter a URL and click **Send**. The response pane shows the status code, duration and response size. Open **Performance** to see how much time went into connecting and waiting for the response. Use **Exchanges** to inspect redirects and request headers.
4. Press `Ctrl+S` to name and save the request. Use `Ctrl+Shift+S` to save a separate copy.

| Shortcut | Action in an API session |
| --- | --- |
| `Ctrl+T` | Open a new HTTP draft and focus the URL field. |
| `Ctrl+W` | Close the current request tab and keep the session open. |
| `Ctrl+Shift+W` | Close all requests and keep tabs such as Environments and History open. If there are already no request tabs, close the session. |
| `Ctrl+Shift+T` | Reopen the most recently closed request in this session. Press again to reopen earlier requests. |

Nexterm prompts you to save changes for each edited request. Cancel stops the remaining tabs from closing. Reopening a saved request reads the file from disk without sending the request. Drafts that were force-closed or too large to keep cannot be restored.

## Switch environments

Use **Environments** to edit variables. The dropdown beside the session name controls which environment a request uses. Select the environment there after creating it.

1. Click **Environments** → **New environment**, enter “Staging” and press Enter.
2. Add a variable named `baseUrl`, enter the address of your staging service, such as `https://staging.example.com`, and save.
3. Open the **No environment** dropdown and select “Staging”. Set the request URL to <code v-pre>{{baseUrl}}/v1/orders</code>. When you send the request, Nexterm fills in the staging address.

Define the same variable in a production environment to reuse the request there. Mark production as **Protected** to require confirmation before sending HTTP requests such as `POST`, `PUT` and `DELETE`.

## Connect through SSH or a proxy

Click **Direct** or **Via …** beside the environment dropdown to choose an SSH session or a [remote node](/en/guide/remote-node). The selection lasts until you close the API session. To keep the route, reopen the menu and choose **Save to session**. An unsaved SSH connection is temporary.

Set a default proxy under **Request defaults** → **Proxy**. It applies only when the request folder is trusted and the session uses a direct connection. To override it for one request, open **Settings** → **Proxy**. Choosing **No proxy** bypasses the default proxy and keeps any SSH route selected in the toolbar.

## Import and export requests {#import-export}

In the API toolbar, choose **Import** → **Pick files** and select the `.reqable_collection.json` file exported by Reqable. Click **Preview** to check the request count, folders and conversion warnings. Choose the destination folder and click **Import**. You can also import Postman, OpenAPI, Insomnia, HAR and `.http` files.

To take requests back to Reqable, click **Export requests**, choose the whole session or a folder, select **Reqable Collection APIs v3.0** and click **Export**. Other export formats include Postman v2.1, `.http` and OpenCollection.

::: warning Before sharing a Reqable file
The export keeps variable references and excludes environments. Recipients will need to set variables such as `baseUrl` themselves. It also includes any tokens and passwords written directly in requests. Remove those values before sharing.
:::
