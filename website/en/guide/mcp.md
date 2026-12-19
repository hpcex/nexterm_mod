# AI agents and MCP

Tab status tells you when Claude Code, Codex or Antigravity CLI (`agy`) needs attention. Connect the built-in MCP server when you want the tool to read output or interact with a session.

## Agent workbench

Press `Ctrl+Shift+H` to search conversations, or select **Agent workbench** on the right activity bar. Drag the title to either side. Drop it at the top or bottom of another panel to stack them, or in the middle to combine them. Double-click the group title to maximize it temporarily. The main window remembers the layout.

The screenshots use sample sessions. The workbench reads history saved by Claude Code, Codex, Antigravity CLI and OpenCode. You can browse history without setting up MCP. SSH and WSL need Python 3 with sqlite3. For remote nodes, update the node program and allow shell access.

### Find a project conversation

Suppose you worked on order retries, payments and refunds in separate branches. If you remember the repository name, you can find the discussion in a few steps.

1. Open **Conversations**. **Recent** groups conversations by today, yesterday, this week and earlier. Pick a source or select **All connected sources** to search the local machine, connected SSH and WSL panes, and online nodes.
2. Switch to **Projects** and search for `orders-api`. Subdirectories and worktrees of one Git repository appear together. Each row shows the agent and the worktree or branch. Projects on different hosts stay separate even when their names match.
3. Expand the project and select **Prevent duplicate orders**. Each project starts with 20 conversations. Select **Load more** under a project to see the next 20. The button beside search expands or collapses all projects.

<DocImage src="/media/agents/projects-en.png" alt="Five conversations in the orders project across Codex, Claude Code and OpenCode, with worktree and branch names" width="1232" height="760" />

Use the project actions to open its directory in a new terminal, copy the path or pin it. Hover to check the path. Open **…** to rename the project or group it with another project from the same source. Ordinary folders also appear by recency. Filter by **Current project** or by agent to narrow the list.

If you remember a phrase, enter it and enable **Full text** to search messages and tool output. Initial scans of large folders and searches across hosts can take time. Stars and archive markers are local. Archiving keeps the original conversation intact.

### Review changes and resume

Select a title to inspect messages, tool calls, command output and file changes. In this example the expanded diff shows how a request ID prevents duplicate orders. The search field inside the dialog searches just this conversation.

<DocImage src="/media/agents/detail-en.png" alt="Expanded code diff in the conversation reader with test results and the Fork, Open in split and Resume actions" width="900" height="840" />

- If the terminal is still open, select **Go to terminal** to return to its pane.
- Otherwise, select **Resume** to reopen the conversation in the original environment and directory. **Open in split** keeps the current terminal alongside it. Codex and Claude Code also support **Fork**.
- Resuming requires the original CLI, directory and history. Some records contain only a summary. Long outputs are clipped and single lines over 4 MiB are skipped.

### Respond to waiting tasks

**Tasks** shows the status, conversation name, directory and terminal for agents across Nexterm windows. Requests for input and errors appear first. In this example Claude Code is waiting for a reply. Click that row to return to its terminal while the other tasks continue.

<DocImage src="/media/agents/tasks-en.png" alt="Claude Code waiting for input, Antigravity finished, and OpenCode and Codex still working in the task list" width="1232" height="760" />

### Current context

Click the agent status below the terminal to open its linked conversation. In the example above, Codex has used 98,304 of 258,400 tokens (38%). The ring switches to the warning color at 75% and the danger color at 90%. The model, usage, limit, effort and quota depend on what the CLI reports.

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
