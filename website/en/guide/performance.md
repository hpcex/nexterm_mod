# Scrollback and search

Press `Ctrl+Shift+F` to search all output still retained for the current pane, including lines that have scrolled off the screen.

<VideoDemo src="/media/scrollback.mp4" poster="/media/scrollback.jpg" caption="Find a number among ten million lines, then show its timestamp and line number." width="1124" height="680" />

## Find a line

1. Press `Ctrl+Shift+F` and enter part of a message. Marks on the scrollbar indicate matches.
2. Open the results list and select a line to jump to it. Drag the scrollbar to the top to see the earliest retained line.
3. Press `Ctrl+Shift+S` to show line numbers and timestamps. These timestamps record when Nexterm received each line, which can differ from the time in the log itself.

## Retention limits

Each pane holds up to **32 MB** of compressed history in memory by default. Older blocks move to encrypted temporary files. When the default **2 GB** disk limit is reached, the oldest lines are evicted.

Closing a session removes its temporary files. Save any output you need before closing the session.

## How storage and search work

<DocImage src="/media/diagrams/scrollback.en.png" alt="The UI and a backend terminal receive the same output. Older blocks move to disk and are loaded on demand." width="2285" height="1205" />

- A backend [alacritty_terminal](https://crates.io/crates/alacritty_terminal) worker processes cursor movement, progress bars and screen clears, and combines wrapped text into logical lines.
- Nexterm compresses blocks of 2,000 lines with zstd. It encrypts temporary files with AES-256-GCM using a random key held in memory.
- Scrolling up loads up to about 30,000 additional lines into xterm.js. Returning to the bottom releases them.
- Search runs across compressed blocks in parallel, so the UI only needs the results.

In the demo, `seq 1 10000000` printed 78 MB of numbers. They compressed to about 6 MB and a search took about 0.1 seconds. Actual size and speed depend on the text and hardware. See [Terminal benchmarks](/en/guide/benchmark).
