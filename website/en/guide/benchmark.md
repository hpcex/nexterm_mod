# Terminal benchmarks

On December 12, 2026, Nexterm, WindTerm 2.7.0 and NyaTerm 2.1.0 ran the same tests on one Windows PC connected to local WSL. Nexterm used its default full history setting.

Nexterm processed the most text per second in all four tests. WindTerm had the lowest response latency and used the least memory. NyaTerm opened its window first.

System memory usage was 78–88%. Some runs varied considerably. These measurements cover one local session and do not predict performance over SSH or with multiple tabs.

## Output speed and response time

The terminal size was 120 columns by 40 rows. Throughput is the mean of three runs in MB/s. Higher is faster. The last row measures response time in milliseconds.

| Test | Nexterm | WindTerm 2.7.0 | NyaTerm 2.1.0 |
| --- | --- | --- | --- |
| 132 MB random base64 text | **16.8** | 2.9 | 5.4 |
| `seq 1 3000000` (short lines, heavy scrolling) | **6.0** | 0.43 | 5.8 |
| 88 MB 256-color text | **17.9** | 1.8 | 7.2 |
| 51 MB CJK wide characters | **20.5** | 2.2 | 1.2 |
| DSR round trip (lower is better) | 3.08 ms | **0.45 ms** | 31.2 ms |

24×80 grid (2 runs):

| Test | Nexterm | WindTerm 2.7.0 | NyaTerm 2.1.0 |
| --- | --- | --- | --- |
| base64 | **17.2 / 17.4** | 4.8 / 3.0 | 8.7 / 9.0 |
| seq | **6.1 / 6.1** | 0.6 / 0.5 | 5.0 / 5.9 |
| 256-color | **16.8 / 18.6** | 1.8 / 1.6 | 9.5 / 9.6 |
| CJK | **18.2 / 18.7** | 1.7 / 2.1 | 7.6 / 7.5 |
| DSR round trip | 3.26 ms | **0.45 ms** | 31.1 ms |

Every timing ends with a DSR (`ESC[6n`) reply, so it measures when the terminal has actually parsed the output, not just read it.

## Memory and startup

Private memory of the whole process tree (Nexterm includes WebView2) while running `cat` on a 132 MB base64 file 3 times (about 400 MB, 1.9 million lines); lower is better:

| | Nexterm | WindTerm 2.7.0 | NyaTerm 2.1.0 |
| --- | --- | --- | --- |
| Idle, one session open | 594 MB | **168 MB** | 230 MB |
| Peak while printing | 791 MB | **189 MB** | 249 MB |
| 30 s after output ends | 586 MB | **185 MB** | 226 MB |
| Total time for the 3 runs | **25.9 s** | 120.9 s | 77.4 s |
| Launch to visible window (median) | 0.86 s | 1.07 s | **0.39 s** |

Nexterm keeps the compressed history in memory (32 MB per pane) and in encrypted temp files, which grew from 584 MB to 856 MB in this test (2048 MB cap). See [Scrollback and search](/en/guide/performance) for how it works.

Startup measures the time until the first window appears. Nexterm continues drawing the interface after that point.

## Test conditions

| Item | Value |
| --- | --- |
| Machine | AMD Ryzen 7 5700G (8C/16T), 32 GB, Windows 11 |
| Connection | All three connect to local WSL Ubuntu |
| Grid | 40×120 (main, 3 runs) and 24×80 (2 runs); `stty size` checked before and after each run, mismatches discarded |
| Font | Consolas 14 px, cursor blink off |
| Scrollback | Nexterm full history + 10,000 xterm.js lines; NyaTerm 10,000 lines; WindTerm always keeps full history |

## Reproduce the tests

From the repository root in WSL, run these commands in each terminal. Change the label for each run. Check the size before and after. Discard a run if the grid differs from 40 rows and 120 columns.

```bash
stty size
bash bench/compare.sh nexterm-120x40 3
stty size
```

The script writes to `~/.nxbench/results/`. For memory measurements, start the sampler separately in Windows PowerShell from the repository root. Stop it with `Ctrl+C` after the final sample.

```powershell
.\bench\mem-all.ps1 -Out mem.csv -Names nexterm,WindTerm,NyaTerm
```

See the [original report in Chinese](https://github.com/rty813/nexterm/blob/9a6657433447031fc0b11d38016d3f96261d4d84/bench/results/2026-12-11/REPORT.zh-CN.md) and [per-run CSV files](https://github.com/rty813/nexterm/tree/9a6657433447031fc0b11d38016d3f96261d4d84/bench/results/2026-12-11).
