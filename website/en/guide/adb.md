# Android devices (ADB)

Use ADB to mirror an Android screen, read Logcat, transfer files or manage apps. The device can be connected to this PC or to a remote Linux machine.

## Connect a device

1. Enable USB debugging, attach the device and approve the debugging prompt on the device. Android 11 and later also support wireless pairing.
2. Enter `adb` in Quick Connect. When several devices are attached, enter `adb SERIAL`. For a network device, use `adb IP:PORT`.
3. Nexterm looks for `adb.exe` on your PC. If it is missing, follow the prompt to download Google’s `platform-tools`.

## Mirror and record the screen

Use your mouse, keyboard or input method in the mirrored view. You can copy text in either direction, take screenshots and turn off the device display while mirroring.

Nexterm bundles the [scrcpy](https://github.com/Genymobile/scrcpy) server and uses WebCodecs for hardware decoding. MP4 recording saves the stream without re-encoding it.

## Filter device logs

Open a Logcat tab and filter by level, `tag:`, `pid:`, `package:` or a regular expression. Check running processes, CPU and memory use alongside the logs. The device tools also let you browse files, install APKs and export apps.

## Use a device attached to a Linux host

Connect to the host over SSH. Right-click its pane and choose the ADB device. Nexterm tries SSH port forwarding first. When forwarding is unavailable, it can relay through `nc` on the Linux host.
