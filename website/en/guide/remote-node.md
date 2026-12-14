# Remote nodes

Run **Nexterm Node** on the computer attached to a serial device, then connect to it from your PC. The node also provides access to its local network, ADB devices and shell.

## Choose a connection

| Situation | Method | Enter on the controller |
| --- | --- | --- |
| The computers can reach each other | Direct LAN | IP address or host name and optional port |
| There is no direct route | [Self-hosted relay](/en/guide/relay) | The registered 10-digit node ID |

<DocImage src="/media/remote-node-diagram.en.png" alt="The controller reaches the node directly or through a relay, then uses devices or services on the node’s network" width="2285" height="1125" />

## Start the node

The Windows installer includes `nexterm-node-gui` and `nexterm-node`. In the graphical app, choose direct LAN access or enter the relay URL. For relay access, note the node ID.

<DocImage src="/media/remote-node.jpg" alt="Node ID and connection status in Nexterm Node" width="722" height="552" />

Linux command-line releases for x86_64 and aarch64 include a `nexterm-node.service` unit. Download them from [GitHub Releases](https://github.com/rty813/nexterm/releases).

### Use the command line

Initialize once using **one** of the following options. For LAN access on port 7590, run this command.

```sh
nexterm-node init --lan 7590 --name lab-pc
```

For a relay, substitute its address below. If the relay requires a host token, supply it with `--token`.

```sh
nexterm-node init --relay https://relay.example.com --name lab-pc
```

Start the node and leave it running while you use it.

```sh
nexterm-node run
```

## Add the node in Nexterm

1. Open **Settings → Remote Nodes → Add Node** and enter its ID or address, such as `lab-pc:7590`.
2. Supply the one-time or permanent password. By default the node asks for approval within 30 seconds. Trusted devices can reconnect using their device public key.
3. Choose the node in the session settings. For SSH, Telnet and TCP, Quick Connect also accepts a space and an `@node` suffix, as in `ssh dev@server.example.com @lab-pc`.

RDP, VNC, database and file sessions can also select a node in their connection settings. The channel is end-to-end encrypted. The controller handles the destination protocol and authentication.

## Transfer files on a Windows node

Update both Nexterm and the Windows node. In a PowerShell, CMD or default shell session on that node, right-click and choose **Open in File Browser (Node)**. **This PC** lists available drives. You can transfer files and folders, preview files, or edit locally and upload changes on save. Drop files on the terminal to upload to its current directory. If Nexterm cannot identify that directory, choose the destination in the panel and click Upload.

Transfers use the same encrypted connection over LAN or relay. No additional port or SSH server is required. The controller and the node both need file protocol version 2. The existing relay needs no update. Terminals still work on older nodes, and the file browser prompts you to upgrade. This feature supports local drives and excludes WSL, Git Bash, custom commands and network shares.

- Nexterm shows local staging progress and ignores duplicate drops on the same pane while staging. Choose the destination again if the connection changes. Retries and uploads from the local editor check the node's identity.
- **This PC** and virtual parents of shared folders are for navigation only. Open a real folder to upload. Select specific files or folders to download. Whole-drive downloads are disabled.
- The browser flags unsupported names and unreadable entries. The node does not follow symbolic links or directory junctions. If the scan finds any of these entries, the folder download stops before writing files and explains why. Windows WOF-compressed files transfer like ordinary files.
- You can change the case of a name. Uploads, editor saves and downloads to a local Windows folder preserve the existing file's owner, permissions, creation time and alternate data streams. Save under a new name if the target is read-only, has multiple hard links or its permissions cannot be preserved.
- If Windows cannot remove a backup after a successful replacement, the transfer panel shows its path. Verify the new file before removing the backup. You do not need to repeat the transfer. If Windows cannot restore the original after a failed replacement, check the backup indicated in the error.
- Wait for the node to confirm folder deletion. Disconnecting stops further deletions. Items already removed stay deleted. Refresh the folder after reconnecting to check the result.

## Limit access

Edit `node.toml` in the node data folder to restrict network ranges, ports and serial devices or disable shell access. The node reloads this configuration automatically. Handshakes and connection events appear in the rotating `node_audit.log`.

To give the file channel read-only access, add these settings to the existing `[default_policy]` or `[password_policy]` section. Use existing local folders.

```toml
files = "read"
file_roots = ['D:\Shared', 'C:\Logs']
```

- `files` accepts `off`, `read` and `read_write`. Shell access defaults to read/write file access. Setting `pty = false` also disables the file channel.
- An empty or omitted `file_roots` allows local drives accessible to the node process account. With a list, browsing starts at the first available folder. The node skips and logs unavailable folders. If none are available, it denies all file access. Shared roots themselves cannot be modified and paths outside them are inaccessible.
- These controls apply only to the file channel. Shell commands still run with the Windows permissions of the node process account. Use an account with appropriate filesystem permissions to restrict shell access.
- File operations and paths appear in `node_audit.log`. Reconnect to refresh the permissions shown in the browser.
