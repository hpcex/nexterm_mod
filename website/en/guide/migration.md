# Import sessions

Choose **Import** on the welcome screen or in the session manager toolbar. Nexterm lists the configurations it finds on this PC. Select the source client or browse to the file or directory yourself.

**Passwords saved in Xshell, MobaXterm and FinalShell do not transfer.** Enter them the first time you connect.

<DocImage src="/media/import-dialog.jpg" alt="Detected clients and configuration files in the import window" width="820" height="837" />

## Terminal clients

| Source | What to select | What transfers |
| --- | --- | --- |
| WindTerm | Configuration folder | Session groups, hosts, quick commands, color schemes and optional passwords |
| OpenSSH | `~/.ssh/config` | Aliases, hosts, users, ports, identity file paths and jump hosts |
| Xshell | `.xsh` files or their folder | Sessions and folder structure |
| MobaXterm | Session export or `MobaXterm.ini` | Sessions. Portable installations keep the INI file beside the program |
| SecureCRT | The `Sessions` folder or an exported settings XML file | Sessions and saved passwords. Supply the configuration passphrase if one is set |
| FinalShell | Connection folder | SSH hosts and groups |

SecureCRT normally keeps its configuration in `%APPDATA%\VanDyke\Config`. When importing from `Sessions`, Nexterm reads the adjacent `Credentials` folder and links the corresponding entries in its credential manager.

## Database clients

- For **Navicat**, select an exported `.ncx` file. This includes relational databases and MongoDB replica sets.
- For **dbx**, select its data folder. Portable installations keep `data` next to the executable.

Open an imported [database connection](/en/guide/database) and check the server address and default database.

## API clients

Open an [API session](/en/guide/api#import-export) and choose **Import** in its toolbar. Pick a Reqable, Postman or OpenAPI file and preview the requests and folders before importing.

## Sync and backup

Sync sessions, quick commands, themes, settings, command history and the plugin list through S3-compatible storage, WebDAV, GitHub Gist or a local or network folder. The sync location, log directory, remote access switch and read-only preference stay on the PC. The relay address and host token sync with settings. Backups and uploads containing saved sessions or credentials require an encryption password.

You can merge conflicts or restore an earlier snapshot. For a one-time move, export a password-protected backup and import it on the other computer. Backups use PBKDF2 and AES-256-GCM.
