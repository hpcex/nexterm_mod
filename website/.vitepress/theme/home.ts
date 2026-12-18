// Both locales share the same recordings, links and measurements.
export const demos = [
  {
    file: 'ssh-workflow',
    icon: 'folder',
    duration: '0:51',
    guide: 'file-manager',
    zh: {
      label: 'SSH 文件管理',
      title: '在本地编辑远程文件',
      link: '文件管理说明',
      intro: '连接服务器后，按 `Ctrl+Shift+O` 打开文件浏览器。用 `cd` 切换目录，右侧的文件列表也会跟着更新。',
      detail: '双击日志文件就能预览。配置文件可以用本机的 VS Code 打开，保存后自动传回服务器。'
    },
    en: {
      label: 'SSH files',
      title: 'Edit a remote file in your own editor',
      link: 'File management',
      intro:
        'Press `Ctrl+Shift+O` in an SSH session to open the file browser. When you change directories with `cd`, the file list follows.',
      detail:
        'Double-click a log to preview it. Open a configuration file in VS Code on your PC and Nexterm uploads your changes each time you save.'
    }
  },
  {
    file: 'server-monitor',
    icon: 'activity',
    duration: '0:39',
    guide: 'server-monitor',
    zh: {
      label: '资源监控',
      title: '查看 Linux 服务器的资源占用',
      link: '资源监控说明',
      intro: '点 SSH 窗格上方的「服务器资源」，就能在终端旁边查看 CPU、内存、磁盘和网络使用情况。',
      detail:
        '如果负载突然升高，可以切到「进程」，按 CPU 占用排序。监控面板沿用当前 SSH 连接，服务器上不用另装监控程序。'
    },
    en: {
      label: 'Monitoring',
      title: 'Check the load on a Linux server',
      link: 'Server monitoring',
      intro:
        'Click Server Resources above an SSH pane to see CPU, memory, disk and network activity next to the terminal.',
      detail:
        'When the load spikes, open Processes and sort by CPU usage. Nexterm reads the data over your existing SSH connection without installing an agent on the server.'
    }
  },
  {
    file: 'scrollback',
    icon: 'search',
    duration: '0:42',
    guide: 'performance',
    zh: {
      label: '历史搜索',
      title: '查找之前的终端输出',
      link: '历史记录与搜索',
      intro:
        '按 `Ctrl+Shift+F` 搜索当前窗格的历史记录，点击结果就能跳到对应的行。要核对时间，按 `Ctrl+Shift+S` 显示时间戳和行号。',
      detail:
        '这段演示用 `seq 1 10000000` 输出了 1000 万行数字。约 78 MB 的文本压缩后占 6 MB 左右，搜索一次约需 0.1 秒。'
    },
    en: {
      label: 'Scrollback',
      title: 'Find a line in earlier output',
      link: 'Scrollback and search',
      intro:
        'Press `Ctrl+Shift+F` to search the current pane’s history. Select a match to jump to that line. Press `Ctrl+Shift+S` for timestamps and line numbers.',
      detail:
        'In this demo, `seq 1 10000000` prints ten million numbers. The 78 MB of text compresses to about 6 MB and a search takes about 0.1 seconds.'
    }
  },
  {
    file: 'ai-mcp',
    icon: 'terminal',
    duration: '0:53',
    guide: 'mcp',
    zh: {
      label: 'AI 与 MCP',
      title: '用 Claude Code 排查 502 错误',
      link: 'MCP 设置',
      intro:
        'Claude Code 通过 MCP 申请操作右侧已经连好的 SSH 会话。得到批准后，它查了日志和配置，给出排查结果，再交还控制权。',
      detail:
        'Codex 和 Antigravity CLI 也可以使用 Nexterm 的 MCP 服务器。默认每次接管都需要确认，操作过程中可以随时暂停或收回控制权。'
    },
    en: {
      label: 'AI and MCP',
      title: 'Investigate a 502 error with Claude Code',
      link: 'Set up MCP',
      intro:
        'Claude Code requests access to the open SSH session on the right. After approval, it checks the logs and configuration, reports its findings and returns control.',
      detail:
        'Codex and Antigravity CLI can also use the built-in MCP server. By default, Nexterm asks before granting control. You can pause or take over at any time.'
    }
  },
  {
    file: 'session-share',
    icon: 'share',
    duration: '0:57',
    guide: 'session-share',
    zh: {
      label: '会话分享',
      title: '把一个终端标签页分享给同事',
      link: '会话分享说明',
      intro:
        '右键标签页，选择「分享此会话」，把临时链接发给同事。对方用浏览器打开链接，你可以在电脑上确认谁能加入。',
      detail: '访客默认只能看，需要输入命令时再单独申请。分享内容经过端到端加密，关闭分享后链接随即失效。'
    },
    en: {
      label: 'Sharing',
      title: 'Share a terminal tab with a teammate',
      link: 'Session sharing',
      intro:
        'Right-click the tab, choose Share This Session and send the temporary link. Your teammate opens it in a browser. You can review each request to join.',
      detail:
        'Guests start in read-only mode and can ask to type. The session is end-to-end encrypted. The link expires as soon as you stop sharing.'
    }
  },
  {
    file: 'phone-remote',
    icon: 'phone',
    duration: '0:34',
    guide: 'remote-access',
    zh: {
      label: '手机访问',
      title: '用手机查看电脑上的终端',
      link: '浏览器远程访问',
      intro: '离开工位后，想看看刚才的命令跑完了没有，可以用手机打开电脑上正在运行的终端。',
      detail:
        '配置好中继并开启远程访问，扫码后就能在浏览器里看到电脑上的标签页。点「接管尺寸」，终端会按手机屏幕重新排版。'
    },
    en: {
      label: 'Mobile access',
      title: 'Check a running command from your phone',
      link: 'Browser access',
      intro:
        'If you’ve stepped away from your desk, open the same terminal tab on your phone to see how far a command has progressed.',
      detail:
        'Set up a relay, enable remote access and scan the QR code. The browser lists your open tabs. You can temporarily resize the terminal to fit the phone.'
    }
  }
] as const

export const features = [
  {
    image: 'api/workspace-{lang}.png',
    guide: 'api',
    position: 'center',
    zh: [
      'API 调试',
      '在同一个会话里切换环境，经由 SSH 访问内网接口。并排查看请求和响应，或从 Reqable、Postman 导入已有请求。'
    ],
    en: [
      'API testing',
      'Switch environments and reach private APIs through SSH in the same session. Compare requests and responses side by side, or import requests from Reqable and Postman.'
    ]
  },
  {
    image: 'mcp-rdp',
    guide: 'protocols#desktop',
    position: 'center',
    zh: ['远程桌面', 'RDP 和 VNC 会话可以和 SSH 终端并排打开。RDP 支持剪贴板同步、文件传输和音频播放，还能在独立标签页中使用远端 PowerShell。'],
    en: [
      'Remote desktops',
      'Open RDP and VNC sessions beside SSH terminals. RDP supports clipboard sync, file transfers, audio playback and the remote PowerShell in its own tab.'
    ]
  },
  {
    image: 'database',
    guide: 'database',
    position: 'left top',
    zh: [
      '数据库客户端',
      '支持 MySQL、PostgreSQL、SQLite、SQL Server、ClickHouse、Redis 和 MongoDB，可通过 SSH 跳板机连接。'
    ],
    en: [
      'Databases',
      'Browse MySQL, PostgreSQL, SQLite, SQL Server, ClickHouse, Redis and MongoDB. Use an SSH jump host for network connections.'
    ]
  },
  {
    image: 'file-manager',
    guide: 'file-manager#sessions',
    position: 'left top',
    zh: ['文件管理器', '不用先开终端，就能浏览 SFTP、SCP、FTP、FTPS、WebDAV 和 S3 上的文件。'],
    en: ['File manager', 'Browse SFTP, SCP, FTP, FTPS, WebDAV and S3 storage without opening a terminal.']
  },
  {
    image: 'remote-node',
    guide: 'remote-node',
    position: 'center top',
    zh: [
      '远程节点',
      '在另一台电脑上运行 Nexterm Node，就能访问它所在的内网，或使用接在那台电脑上的串口和 Android 设备。'
    ],
    en: [
      'Remote nodes',
      'Run Nexterm Node on another machine to reach its network, serial ports and Android devices.'
    ]
  },
  {
    image: 'data-interpreter',
    guide: 'protocols#serial',
    position: 'center top',
    zh: ['串口调试', '可以收发十六进制报文。选中一段数据，就能按不同的字节序和数值类型查看结果。'],
    en: [
      'Serial ports',
      'Send and receive hex data. Select bytes to interpret them as numbers and switch between big and little endian.'
    ]
  },
  {
    image: 'agents/projects-{lang}.png',
    guide: { zh: 'mcp#agent-工作台', en: 'mcp#agent-workbench' },
    position: 'center',
    zh: ['Agent 会话与任务', '按项目查找 Claude Code、Codex、Antigravity CLI 和 OpenCode 会话，并集中查看跨窗口任务。'],
    en: [
      'Agent sessions and tasks',
      'Find Claude Code, Codex, Antigravity CLI and OpenCode conversations by project, and review tasks across windows.'
    ]
  }
] as const

// 120 columns × 40 rows. See commit 9a66574, bench/results/2026-12-11/REPORT.zh-CN.md.
export const tests = [
  {
    id: 'throughput',
    zh: {
      label: '输出速度',
      caption: '三个终端都连接本机 WSL。每项测试取三次平均值，单位为 MB/s，数值越高越快。',
      note: '四组输入分别为 132 MB 随机文本、300 万行连续数字、88 MB 彩色文本和 51 MB 中日韩文本。'
    },
    en: {
      label: 'Throughput',
      caption:
        'All three terminals used the same local WSL instance. Higher is faster. Each figure is the mean of three runs in MB/s.',
      note: 'Inputs were 132 MB of random Base64, three million consecutive numbers, 88 MB of colored text and 51 MB of CJK text.'
    },
    rows: [
      { zh: '随机 Base64', en: 'Base64', values: ['16.8', '2.9', '5.4'] },
      { zh: '短行滚屏', en: 'Short lines', values: ['6.0', '0.43', '5.8'] },
      { zh: '256 色文本', en: '256 colors', values: ['17.9', '1.8', '7.2'] },
      { zh: '中日韩宽字符', en: 'Wide CJK', values: ['20.5', '2.2', '1.2'] }
    ]
  },
  {
    id: 'latency',
    zh: {
      label: '响应与启动',
      caption:
        '响应延迟从发送光标位置查询开始计时，直到收到终端的回复。启动时间取多次测量的中位数。两项都是越短越好。',
      note: '本次测试中，WindTerm 响应延迟最低，NyaTerm 启动最快。启动时间只计算到窗口出现，Nexterm 此时仍在绘制界面。'
    },
    en: {
      label: 'Latency',
      caption:
        'Latency measures the round trip for a cursor position query. Startup is the median time until the window appears. Lower is faster for both.',
      note: 'WindTerm had the lowest latency. NyaTerm opened first. Nexterm continues drawing its interface after the window appears.'
    },
    rows: [
      { zh: '响应延迟（ms）', en: 'Latency (ms)', values: ['3.08', '0.45', '31.2'] },
      { zh: '启动时间（秒）', en: 'Startup (s)', values: ['0.86', '1.07', '0.39'] }
    ]
  },
  {
    id: 'memory',
    zh: {
      label: '内存占用',
      caption:
        '打开一个会话，连续输出约 400 MB 文本。记录整个进程树的私有内存，包含 Nexterm 使用的 WebView2。单位为 MB，数值越低占用越少。',
      note: '本次测试中 WindTerm 的内存占用最低。Nexterm 在输出结束 30 秒后回落到接近空闲时的水平。'
    },
    en: {
      label: 'Memory',
      caption:
        'One session printed about 400 MB of text. Figures show private memory in MB across the process tree, including WebView2 for Nexterm.',
      note: 'WindTerm used the least memory. Nexterm returned close to its idle footprint within 30 seconds of the last line.'
    },
    rows: [
      { zh: '空闲时', en: 'Idle', values: ['594', '168', '230'] },
      { zh: '输出时峰值', en: 'Peak', values: ['791', '189', '249'] },
      { zh: '结束 30 秒后', en: 'After 30 s', values: ['586', '185', '226'] }
    ]
  }
]
