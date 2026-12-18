# Install and connect

Nexterm is an open-source terminal for Windows. Start with a local shell, connect to a server or import sessions from your current client.

## Install Nexterm

1. Download the Windows installer (EXE or MSI) from [GitHub Releases](https://github.com/rty813/nexterm/releases). The desktop client requires 64-bit Windows 10 or 11 and the Microsoft Edge WebView2 runtime.
2. Run the installer and open Nexterm from the Start menu.
3. On first launch, choose where to keep your sessions, settings and command history. The default is your Windows user folder.

For portable use, choose **Program folder (portable)**. Nexterm stores your profile in the `data` folder beside the executable. If that folder is read-only, choose a writable location instead. Changing the location requires a restart and closes open connections.

## Open a session

Type an entry in the Quick Connect bar at the top and press Enter. Replace the sample user, host and port with your own.

| Session | Quick Connect entry |
| --- | --- |
| PowerShell | `powershell` |
| WSL | `wsl` |
| SSH on the default port | `ssh dev@server.example.com` |
| SSH on a different port | `ssh dev@server.example.com:2222` |
| Remote Desktop | `rdp://desktop.example.com` |

On your first SSH connection, verify the host key fingerprint before signing in. To save a connection, choose **New** in the session manager, enter the details and save. Double-click the saved session to reopen it.

<DocImage src="/media/hero.jpg" alt="Session manager, SSH terminal and remote file browser" width="1124" height="680" />

If you already have sessions in WindTerm, Xshell or another client, choose **Import** on the welcome screen. See [Import sessions](/en/guide/migration) for details about folders and saved passwords.

## After you connect

| Task | Where to start |
| --- | --- |
| Edit a remote file on your PC | Press `Ctrl+Shift+O` for the [file browser](/en/guide/file-manager). |
| Find an earlier log entry | Press `Ctrl+Shift+F` to [search scrollback](/en/guide/performance). |
| Check Linux processes or containers | Open [Server Resources](/en/guide/server-monitor) above the SSH pane. |
| Test a private API | Select an existing SSH session in the [API toolbar](/en/guide/api) to route requests through it. |
| View several sessions together | [Split the workspace](/en/guide/workspace). |
| Use an existing session with Claude Code or Codex | [Set up MCP](/en/guide/mcp). |

## Updates and bundled tools

The updater checks GitHub Releases and verifies downloads with SHA-256. The installer includes OpenConsole for local shells, VcXsrv for X11 forwarding, the scrcpy server for [Android mirroring](/en/guide/adb) and the graphical and command-line versions of [Nexterm Node](/en/guide/remote-node).
