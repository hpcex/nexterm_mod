# Panes and quick commands

Split two sessions side by side to compare logs. Save a command you run often in the bottom bar or send input to several selected panes at once.

## Arrange the workspace

- Search the session tree and drag sessions to reorder them or move them between groups. Groups can contain subgroups. Both can have custom icons.
- Use the split controls above a pane to arrange sessions horizontally or vertically. Split again to nest panes, or drag a tab out to create a window.
- Press `F11` for focus mode. You can also keep the window on top, lock the workspace or minimize to the tray on close.

## Arrange sidebars {#sidebars}

Use the two buttons in the upper left to toggle either sidebar. By default, `Ctrl+Shift+B` toggles the left sidebar. The main window remembers your groups and their positions.

- **Show or hide a group.** Click its highlighted activity bar icon or the **×** in its header. Other groups fill the space. Click the icon again to restore the group at its previous position and height. Hiding the last group closes the sidebar.
- **Maximize a panel.** Double-click its title to fill that sidebar. Double-click again or use the restore button to bring back the other groups. Each side works independently. Restarting restores the original layout.
- **Move and group panels.** Drag an icon or panel title to the opposite sidebar. Drop it on the top or bottom edge of a panel to create a group, or in the middle to join that group. Drag icons within a group to reorder them. Press `Esc` to cancel a drag.
- **Resize panels.** Drag a divider to adjust the width or height. Double-click a horizontal divider to give adjacent groups equal height.
- **Restore icons or reset the layout.** Right-click an activity bar icon to hide it. Use **…** at the bottom of the activity bar to restore hidden icons or reset the layout.

Use **…** in a panel header to arrange groups and change their positions. In the sessions panel, this menu also opens the session and credential managers.

File transfers, recordings and sender jobs keep running when you switch or hide panels. Dots on activity bar icons indicate active jobs or alerts. Open the corresponding panel to stop a job.

## Add parameters to a quick command

Save this example as a quick command. When you select it, enter the line count and file name and check the preview before sending.

```bash
tail -n {{lines:50}} {{file:app.log}}
```

<code v-pre>{{lines:50}}</code> defaults to 50 lines. Built-ins include <code v-pre>{{$cwd}}</code>, <code v-pre>{{$host}}</code>, <code v-pre>{{$clipboard}}</code> and <code v-pre>{{$date}}</code>. Commands can span multiple lines and be organized in groups.

<DocImage src="/media/quick-vars.png" alt="Quick command parameters and the resulting command preview" width="462" height="330" />

## Send input to several panes

**Broadcast input** sends keystrokes to all selected panes. Check the targets first and turn broadcasting off when you finish. Use the timed sender to repeat input at an interval.

## Batch SSH tasks

Open batch tasks from the toolbar or More menu. Select hosts or groups, choose a check or enter a custom command, then review the targets, timeout and concurrency. Selecting both an active pane and a saved profile for the same address runs the command twice. Review results by host, retry unsuccessful targets, or export CSV and Markdown. Cancelling closes the task channel. Remote processes may continue if the server ignores the signal.

Terminal completion prioritizes history from the same host and directory. Enable program and script suggestions in the terminal completion settings. Accepting a suggestion only inserts text.

## Find and mark output

History and dictionary suggestions help complete commands. Fold output, highlight keywords or press `Ctrl+Shift+S` for timestamps and line numbers. Desktop notifications can show the duration and exit code of long commands.

Built-in triggers recognize links (including OSC 8), convert hex values and Unix timestamps, and suggest extraction commands for archives. Custom triggers use regular expressions with named groups and run tooltip scripts in a separate Worker.
