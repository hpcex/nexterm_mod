# Session sharing

Send a temporary link to let a teammate watch one terminal in a browser. By default, joining and typing require separate approvals. Guests start in read-only mode.

## Share a tab

1. In **Settings → Remote Access**, enter and save the [relay address](/en/guide/relay). You can leave remote access turned off.
2. Right-click a tab or pane and choose **Share this session**. Choose 1, 4 or 24 hours, or **When stopped**. Click **Create share link** and copy the link or show the QR code.
3. With **Ask me before a new viewer joins** selected, approve each request on your PC.

Guests see only the current screen unless you select **Include scrollback**. Select **Single viewer** to limit access to the first person who joins.

<VideoDemo src="/media/session-share.mp4" poster="/media/session-share.jpg" caption="A guest watches htop, then requests and receives permission to type." width="1360" height="780" />

## Grant input or stop sharing

Guests can request control and resize the terminal. Only one guest can type at a time. Take back control to stop guest input while letting others keep watching.

The key stays in memory. Stopping the share, closing the tab, quitting Nexterm or reaching the expiry time invalidates the link. Nexterm supports up to four concurrent shares and eight guests per share.

<DocImage src="/media/diagrams/session-share.en.png" alt="Guests request access first and permission to type separately" width="2765" height="1125" />

To access all your tabs from a device you own, see [Browser access](/en/guide/remote-access).
