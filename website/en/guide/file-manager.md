# File management

Press `Ctrl+Shift+O` in an SSH pane to open the file browser. To transfer files or browse S3 without a terminal, open a [file session](#sessions).

## Edit a remote file locally

1. Click **File Browser** in the SSH pane’s title bar or press `Ctrl+Shift+O`.
2. Change directories with `cd`. The browser follows the terminal. Bookmark a directory with `Ctrl+D` to reuse it across servers.
3. Double-click a log to preview it. To edit a configuration file, open it in your local editor, such as VS Code or Notepad++.
4. Save the file. Check the local editing panel for the upload status before closing the session.

<VideoDemo src="/media/ssh-workflow.mp4" poster="/media/ssh-workflow.jpg" caption="Change directories, preview a log and save a remote configuration file from a local editor." width="1124" height="680" />

Every save triggers an upload, including automatic saves by your editor. Opening a script or executable such as a `.sh`, `.bat` or `.exe` file does not run it.

## Sync directories over SFTP

Open folder sync in the SSH file browser or an SFTP file session. Choose the two directories, select two-way, upload or download, and preview changes. Enter one ignore pattern per line. The comparison uses file size and modification time in seconds, so same-size edits with unchanged timestamps may be missed. Conflicts default to skip. Review all selected items, including filtered rows, before confirming. Sync skips links and never mirrors deletions. If a remote replacement fails and cannot be restored, keep the backup named in the error.

## If the directory stays the same

Directory tracking depends on [shell integration](/en/guide/protocols#shell). Nexterm tries to enable it at SSH login. If you start a nested shell, use the pane’s context menu to enable integration in that shell.

## If preview and local editing are unavailable

When the server has no SFTP subsystem, Nexterm browses directories through the shell and transfers files over SCP. Preview and local editing are unavailable in this mode.

With SFTP, you can preview source files, JSON, Markdown, CSV, TSV, images and PDFs. Previews of large text files show just the beginning.

## File sessions {#sessions}

Open a file session to browse folders from the directory tree, favorites, recent locations or the address bar. Switch between icons and details, rename items in place and preview the selected file on the right.

<DocImage src="/media/file-manager.jpg" alt="Browsing an S3 bucket in a file session" width="1305" height="808" />

| Connection | Options |
| --- | --- |
| SFTP and SCP | Direct connections and SSH jump hosts |
| FTP and FTPS | Active or passive mode and filename encodings such as GBK |
| S3 and compatible storage | Leave Bucket blank to list buckets. Supports SigV4, multipart uploads and path-style addressing |
| WebDAV | Browse a remote folder with the same preview and transfer queue |

All protocols can use proxies, SSH jump hosts or [remote nodes](/en/guide/remote-node).

## Transfers and retries

Drag files and folders to upload or download them. Pause, resume or retry transfers and choose how to handle name conflicts in the queue. It also shows ZMODEM transfers from the terminal. Use `chmod` to adjust permissions on servers that support it.
