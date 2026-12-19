# 终端性能对比：Nexterm / WindTerm / NyaTerm

测试日期 2026-12-12。三款终端在同一台机器、同一网格（40×120，另做一轮 24×80）下测试。每一轮运行前后都在同一个标签里执行 `stty size`，前后都必须正好是目标值，否则整轮作废。

## 结论

- **吞吐**：Nexterm 在四项测试里都最快。base64 约为 NyaTerm 的 3 倍、WindTerm 的 6 倍；宽字符（cjk）约为 WindTerm 的 9 倍。短行滚屏（seq）Nexterm 和 NyaTerm 接近，WindTerm 明显最慢。换成 24×80 网格后排名不变。
- **响应延迟**（DSR 往返）：WindTerm 最快（0.45 ms），Nexterm 约 3 ms，NyaTerm 约 31 ms。
- **内存**：WindTerm 最省（约 170～190 MB），NyaTerm 约 230 MB，Nexterm 约 590 MB（含 WebView2 进程）。Nexterm 连续输出约 400 MB 后，内存峰值上涨约 200 MB，30 秒后回到起点附近，完整历史主要写在磁盘上，内存不会持续增长。
- **启动**（到窗口出现）：NyaTerm 最快（0.39 s），Nexterm 0.86 s，WindTerm 1.07 s。
- **注意**：测试时整机内存占用 78%～88%，后台程序较多。WindTerm 和 NyaTerm 这次的吞吐明显低于同一台机器上较早的一轮非受控测试（base64：WindTerm 约 12 MB/s、NyaTerm 约 38 MB/s），而 Nexterm 没有变慢。吞吐的倍数差距可能受测试环境影响，看量级即可，不宜当成精确倍数。

## 环境与测试条件

| 项 | 值 |
|---|---|
| 机器 | AMD Ryzen 7 5700G（8C/16T），32 GB，Windows 11 Pro 10.0.28000，主屏 2560×1080 |
| Shell | 三款都连本机 WSL Ubuntu，用 bash 执行 `bench/compare.sh` |
| Nexterm | 本机 release 构建；完整历史开启（默认：每窗格内存 32 MB，磁盘 2048 MB 上限） |
| WindTerm | 2.7.0（始终保留完整历史，无法关闭）。该安装带两个本地补丁（专注模式、ANSI/VT 规则），已确认不影响终端性能 |
| NyaTerm | 2.1.0 x64 便携版（[GitHub 发布](https://github.com/nyakang/nyaterm/releases/tag/v2.1.0)）；只有固定行数的回滚，不支持完整历史 |
| 网格 | 40×120（主测，3 次）、24×80（对比，2 次）；窗口非最大化，用 `SetWindowPos` 迭代到目标网格 |
| 字体 | 三款都是 Consolas 14 px（WindTerm 为 10.5 pt，等效） |
| 回滚 | Nexterm、NyaTerm 10000 行；WindTerm 无此项 |
| 光标闪烁 | 全部关闭 |

## 方法

- **吞吐**：`bench/compare.sh <标签> N`，4 项测试各 N 次，每次计时都以 DSR（`ESC[6n`）往返结束，测到的是终端真正解析完的时间，不只是读完的时间。另测 300 次 DSR 往返的平均延迟。
  - base64：132 MB 随机数据的 base64，每行 76 字符
  - seq：`seq 1 3000000`，约 22 MB 短行，滚屏最多
  - sgr：88 MB 带 256 色前景 / 背景的文本
  - cjk：51 MB 中日韩宽字符
- **网格门禁**：运行前后各执行一次 `stty size`，必须是目标值。滚动条出现后列数会少 1～3 列，所以先输出足够多的行让滚动条出现，再调整窗口。
- **内存**：整个进程树（Nexterm 含 WebView2）的私有内存（`PrivateMemorySize64`），每 500 ms 采样一次。流程：调到目标网格 → 空闲 12 s 取“之前” → 连续 `cat` 3 次 132 MB 的 base64 文件（约 400 MB、190 万行）取“峰值” → 结束后 30 s 取“之后”。
- **启动**：每次启动前确认该程序没有任何实例，计时到出现可见的顶层窗口为止。

## A. 吞吐（MB/s，越高越好），40×120，3 次平均（括号内为各次）

| 测试 | Nexterm | WindTerm | NyaTerm |
|---|---|---|---|
| base64 | **16.8**（16.9 / 16.7 / 16.9） | 2.9（3.3 / 3.0 / 2.4） | 5.4（5.1 / 5.5 / 5.5） |
| seq | **6.0**（6.2 / 6.0 / 5.9） | 0.43（0.5 / 0.4 / 0.4） | 5.8（5.9 / 6.0 / 5.6） |
| sgr | **17.9**（17.7 / 17.4 / 18.5） | 1.8（1.8 / 1.7 / 1.9） | 7.2（7.1 / 7.3 / 7.3） |
| cjk | **20.5**（20.4 / 20.5 / 20.6） | 2.2（2.0 / 2.1 / 2.5） | 1.2（0.2 / 1.2 / 2.3，波动极大） |
| DSR 往返延迟 | 3.08 ms | **0.45 ms** | 31.2 ms |

## A2. 对比轮：24×80，2 次

| 测试 | Nexterm | WindTerm | NyaTerm |
|---|---|---|---|
| base64 | **17.2 / 17.4** | 4.8 / 3.0 | 8.7 / 9.0 |
| seq | **6.1 / 6.1** | 0.6 / 0.5 | 5.0 / 5.9 |
| sgr | **16.8 / 18.6** | 1.8 / 1.6 | 9.5 / 9.6 |
| cjk | **18.2 / 18.7** | 1.7 / 2.1 | 7.6 / 7.5 |
| DSR 往返延迟 | 3.26 ms | **0.45 ms** | 31.1 ms |

网格变小后排名不变。Nexterm 和 WindTerm 的结果对网格基本不敏感；NyaTerm 在 80 列下 base64、sgr 更快，cjk 从 120 列下不稳定的 1.2 MB/s 变成稳定的 7.5 MB/s。

## B. 内存（MB，越低越好），40×120，连续输出 3 次 132 MB base64

| | 之前 | 峰值 | 30 s 后 | 3 次 cat 总耗时 | 磁盘 |
|---|---|---|---|---|---|
| Nexterm | 594 | 791 | 586 | **25.9 s** | 完整历史文件 584 → 856 MB（上限 2048 MB） |
| WindTerm | **168** | **189** | **185** | 120.9 s | 无单独文件 |
| NyaTerm | 230 | 249 | 226 | 77.4 s | 无（回滚 10000 行） |

Nexterm 的基线主要是 WebView2 进程。输出期间内存上涨约 200 MB，结束后回落到接近起点，完整历史压缩后放在内存（每窗格 32 MB 上限）和加密的临时文件里。

## C. 启动时间（到窗口出现，秒）

| | 各次 | 中位数 |
|---|---|---|
| Nexterm | 0.91 / 0.70 / 0.86 | 0.86 |
| WindTerm | 1.22 / 1.00 / 1.07 | 1.07 |
| NyaTerm | 1.20（首次冷启动）/ 0.45 / 0.36 / 0.39 | **0.39**（不含首次） |

只计到窗口出现，不含 shell 提示符就绪。Nexterm 的窗口先出现、页面稍后画出，这个数字对 Nexterm 偏乐观。

## 局限

1. 测试机不是干净环境：内存占用 78%～88%，后台程序较多；WindTerm 和 NyaTerm 部分测试单次波动较大。
2. 未测：多标签内存、SSH 场景、各程序的渲染方式（GPU / 软件）、大量输出后能否翻到最早一行。
3. NyaTerm 的回滚行数、字号、光标闪烁只在测试用的便携副本里修改过。

## 复现

在被测终端里运行 `bash bench/compare.sh <标签> 3`（结果写到 `~/.nxbench/results/<标签>.csv`），同时在 Windows 上运行 `bench/mem-all.ps1 -Out mem.csv -Names nexterm,WindTerm,NyaTerm` 采样内存。

## 原始数据

本目录：

- 吞吐：`nexterm-on-120x40-r2.*`、`nexterm-on-80x24-r2.*`、`windterm-120x40.*`、`windterm-80x24.*`、`nyaterm-120x40.*`、`nyaterm-80x24.*`（`.csv` 为结果，`.size-pre` / `.size-post` 为运行前后的 `stty size`）
- 内存：`memtest-{nexterm-on,windterm,nyaterm}-120x40.csv`（汇总）、`mem-{nexterm-on,windterm,nyaterm}-120x40.csv`（500 ms 采样）
- 启动：`startup-{nexterm,windterm,nyaterm}.csv`
