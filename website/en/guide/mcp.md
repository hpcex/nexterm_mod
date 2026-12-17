# AI agents and MCP

Tab status tells you when Claude Code, Codex or Antigravity CLI (`agy`) needs attention. Connect the built-in MCP server when you want the tool to read output or interact with a session.

## Agent workbench

Select **Agent workbench** on the right activity bar or press `Ctrl+Shift+H` to search conversations. Drag the icon or title to either side, split the sidebar into groups, or join another group. With several groups on one side, double-click the title to maximize or restore it. The main window remembers placement, size and the selected tab. Clicking the Agent status below a terminal reveals the linked record in the current dock.

Choose local history, a connected SSH or WSL pane, an online node, or **All connected sources**. **Recent** groups conversations by date. **Projects** combines subdirectories and worktrees of each Git repository and sorts ordinary folders by recent activity too. Each project starts with 20 conversations. Use **Load more** to see the next 20, or the button beside search to expand or collapse all projects. Use project actions to open a terminal or copy the folder path. Conversation actions let you resume or jump to a terminal.

SSH and WSL require Python 3 with sqlite3. Nodes need an updated node program and shell access.

Search Claude Code, Codex, Antigravity CLI and OpenCode conversations by title, path or branch. Enable full text to include message bodies and tool output. Stars and archives are local markers. Click a row to open its details in a dialog, expand tool calls and diffs, or search within the conversation. Close the dialog to continue browsing the sidebar. Long outputs are clipped, single lines over 4 MiB are skipped and some records have only a summary.

Click **Resume** in the details dialog to focus a linked terminal or resume in the original environment. A closed session can also open in a split. Codex and Claude Code support forking. **Tasks** shows conversation names, working directories, terminals and states across windows. Clicking a task focuses its terminal and keeps the sidebar open.

### Current context

The status bar shows a ring for the percentage of context in use, with used and maximum token counts when available. Model, effort and quota depend on the CLI.

- Install or update status hooks and restart the CLI. When no ID arrives for Codex, shell integration on Linux SSH and WSL can identify the rollout open in the foreground process. Screen detection can read a thread ID or match a unique conversation by exact title and directory.
- If a session remains unlinked, click **Link a conversation** and open its details for the same host and CLI. Choose **Link to current pane**. Remove a manual link in the status bar. Returning to the shell or switching CLI clears the link.
- Claude Code history may omit the context limit. Install the hooks, enable screen detection, choose **Toggle Claude context status line** in the pane's Agent hooks menu or **Settings → General** for local sessions, then restart Claude Code. Existing custom status lines are preserved. Toggle again to remove the Nexterm line.

**Settings → Remote access** has a separate switch for read-only access to this computer’s Agent history from paired devices. It defaults to off. Saved conversations and tool output may contain private information. Use an updated relay web client. Single-tab shares have no history access.

## Connect a tool

1. Open **Settings → General** or right-click a pane and choose **AI Control**.
2. Copy the setup command for your tool and run it in the environment where the tool runs. Keep Nexterm open while using the integration.
3. Try a task with an easy-to-check result, such as “Open WSL in Nexterm and report disk usage.” Check the tool and target session in the approval dialog.

<VideoDemo src="/media/mcp-demo.mp4" poster="/media/mcp-demo.jpg" caption="Claude Code opens a WSL session through MCP to check disk usage." width="1728" height="834" />

The client uses `nexterm.exe mcp` to reach the running application. The bridge reads the current connection details, so a port change requires no client updates.

## Approve, pause or reclaim a pane

By default, a tool can list panes. Nexterm asks you to approve a request to control a pane or open a session. Approval covers the control session. The tool can run multiple commands while it holds the pane.

<DocImage src="/media/diagrams/mcp-sequence.en.png" alt="The agent requests access, operates the pane after approval and returns control" width="2285" height="1449" />

- **Pause** restores keyboard input temporarily. Resume when the tool can continue.
- **Take back** ends access and attempts to interrupt a running command with `Ctrl+C`. It does not undo earlier changes.
- **Allow MCP control without asking** under Settings → General grants ordinary requests automatically. A pane you paused manually still requires approval. Use this option only in a trusted environment.

<VideoDemo src="/media/ai-mcp.mp4" poster="/media/ai-mcp.jpg" caption="Claude Code inspects logs and configuration in an open SSH pane to investigate HTTP 502 errors." width="1124" height="680" />

## Tab status and notifications

Tabs show when a tool is working, waiting for approval, finished or reporting an error. Click a desktop notification to return to the pane. You can install status hooks locally, over SSH or in WSL. Without hooks, Nexterm estimates status from the visible output.

## Remote desktops

An authorized agent can inspect an RDP or VNC pane and use its mouse and keyboard. Local input and automatic resizing pause during control. The pane displays the agent’s pointer.

<DocImage src="/media/mcp-rdp.jpg" alt="Codex interacting with an RDP pane through MCP" width="1553" height="775" />

`desktop_screenshot` returns a PNG and accepts a `region` for a closer look. `desktop_action` supports clicks, drags, scrolling, typing and key combinations. Coordinates refer to the last full screenshot. Pause control to handle sign-in and UAC prompts yourself.

When an RDP pane has started [PowerShell over RDP](/en/guide/protocols#rdp-powershell), `list_panes` lists the linked terminal (`linkedTerminal`). The agent requests control of it separately and can then get text output and exit codes from `run_command` instead of reading screenshots. If the terminal is not open yet, the agent can ask to open it with `open_session` and `rdp_pane`, which you also approve.

## Tool reference

| Task | Tools |
| --- | --- |
| List sessions and panes | `list_sessions`, `list_panes` |
| Open sessions and close agent-opened panes | `open_session`, `close_pane` |
| Request or release control | `request_control`, `release_control` |
| Run commands, send input and wait | `run_command`, `send_keys`, `wait_for` |
| Read the screen and search scrollback | `read_screen`, `read_history`, `search_history` |
| Browse directories and transfer files | `list_files`, `upload_file`, `download_file`, `transfer_status` |
| Inspect database objects and run queries | `db_list_objects`, `db_describe`, `db_query` |

[Shell integration](/en/guide/protocols#shell) provides command output and exit codes. When a command times out while waiting for input, such as `Read-Host` or a confirmation, the agent can answer with `send_keys` and collect the remaining output and exit code with `wait_for`. With full scrollback history (the default), `read_screen` returns the latest output even when the window is minimized or you have scrolled up. File tools work in SSH panes and standalone file sessions.

Database tools run SQL, MongoDB and Redis queries on a separate connection and respect [read-only sessions](/en/guide/database). The tool must explicitly flag operations such as dropping a table or updating rows without a filter. Taking back control cancels a running query.
