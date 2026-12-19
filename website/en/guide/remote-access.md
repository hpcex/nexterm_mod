# Browser access

Open a terminal running on your PC from a phone, tablet or another computer. A paired device can see all open tabs. To show a teammate just one tab, use [session sharing](/en/guide/session-share).

## Pair a device

1. Set up a [relay](/en/guide/relay). On your PC, open **Settings → Remote Access** and enter the relay URL. If the relay requires a host token, enter the same value here.
2. Enable remote access and save. Choose read-only mode if you only need to check output.
3. Scan the QR code with your phone or open the pairing link in a browser on another computer. Select an open tab.

<VideoDemo src="/media/phone-remote.mp4" poster="/media/phone-remote.jpg" caption="Pair a phone, open a running SSH session and resize the terminal to fit the screen." width="1504" height="964" />

## Fit the terminal to the screen

If `vim` or `htop` is too wide, choose **Take over size**. The terminal on the PC temporarily adopts the browser’s rows and columns. Leave the session or choose **Give back** to restore the original size.

The touch toolbar includes Esc, Tab, Ctrl, Alt, arrows and Ctrl+C. For repeat visits, add the page to your home screen.

## Manage devices

A browser can pair with several PCs. Create, edit and open sessions, confirm host keys, sign in and transfer files up to 1 GB. A PC supports up to eight connected devices.

Keep the pairing link on your own devices. It contains an encryption key after the `#`. The relay forwards AES-256-GCM ciphertext. If you lose a device or expose the link, regenerate the key in Remote Access. This disconnects all paired devices and requires pairing them again.
