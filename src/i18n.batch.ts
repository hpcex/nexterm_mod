const zh = {
  title: "批量任务与巡检", close: "关闭", host: "主机", endpoint: "连接目标", group: "分组", targets: "选择目标", saved: "已保存 SSH", connected: "已连接 SSH",
  search: "搜索名称、地址或分组", all: "选择全部", none: "清空选择", selected: "已选择 {{count}} 个目标", empty: "没有可用的 SSH 主机。请先保存或连接 SSH 会话。",
  duplicateHint: "同一主机的已保存配置与已连接会话是独立目标，请核对选择。分组选择包含子分组。",
  repeated: "以下地址重复选中，命令会对每个选中的目标执行一次。",
  command: "命令", commandHint: "通过独立 SSH exec 通道执行。内置巡检使用 Linux / POSIX 只读工具，服务器需要提供相应命令。",
  concurrency: "并发主机数", timeout: "每台主机超时（秒）", limitsHint: "并发 1–32，超时 1–86400 秒。超时包含连接与指纹确认等待。",
  template: "命令模板", custom: "自定义命令", builtin: "内置只读巡检", own: "自定义模板", templateName: "模板名称", saveTemplate: "保存模板", deleteTemplate: "删除模板", templateSaved: "模板已保存", templatesLocal: "自定义模板保存在本机。",
  templates: { system: "系统与运行时间", storage: "磁盘与 inode", memory: "内存与进程", network: "网络状态" },
  review: "查看并确认", confirmTitle: "确认批量执行", confirm: "执行到 {{count}} 个目标", reviewHint: "请逐项核对命令与目标。自定义命令将以所选账户权限执行。",
  trustHint: "新连接始终校验主机指纹。未知或变化的指纹需要单独确认。",
  cancel: "取消任务", cancelling: "正在取消…", cancelHint: "取消和超时会请求终止进程并关闭任务通道。远程服务器对信号的处理决定进程何时停止。",
  retry: "重试失败、超时与取消的目标", results: "逐机结果", progress: "已完成 {{done}} / {{total}}", elapsed: "耗时（毫秒）", exitCode: "退出码", stdout: "标准输出", stderr: "标准错误", errorLabel: "错误", error: {
    targets: "请选择 1–256 个 SSH 目标。", command: "请填写命令（最多 64 KiB，不含 NUL）。", limits: "请检查并发数与超时范围。", duplicate: "目标重复，请重新选择。",
    targetChanged: "目标配置已变化，请重新选择并确认。", credentials: "无法读取目标登录凭据，请检查保存的凭据。", connection: "目标连接设置不可用，请检查会话设置。",
    disconnected: "所选 SSH 会话已断开，请重新连接或选择已保存配置。", unverified: "所选连接关闭了主机指纹校验。请选择已保存配置建立受校验的任务连接。", trust: "无法定位 known_hosts，已停止连接。",
    storage: "无法读取或保存批量任务模板。", template: "模板需要名称和命令，最多保存 100 个。", busy: "当前窗口已有任务正在运行。", missing: "任务结果已释放或窗口不匹配。",
    failed: "远程执行失败，请查看退出码与标准错误。", connectionFailed: "SSH 连接失败，请检查网络、主机指纹确认和登录凭据。", execFailed: "无法打开 SSH 执行通道，请检查连接及服务器 exec 支持。", timedOut: "已超过每机超时。", cancelled: "任务已取消。", export: "导出文件写入失败。", unknown: "批量操作失败，请重试。",
  },
  statusLabel: "状态", status: { queued: "等待中", running: "执行中", succeeded: "成功", failed: "失败", timedOut: "超时", cancelled: "已取消" },
  truncated: "输出已截断", truncatedHint: "每台主机最多保留 1 MiB 标准输出与标准错误。已知登录密码和私钥口令会脱敏。", exportCsv: "导出 CSV", exportMarkdown: "导出 Markdown", exportTitle: "导出批量任务结果", exported: "结果已导出", yes: "是", no: "否", preview: "浏览器预览模式无法执行 SSH 任务。",
};

const en: typeof zh = {
  title: "Batch Tasks & Inspection", close: "Close", host: "Host", endpoint: "Connection target", group: "Group", targets: "Select targets", saved: "Saved SSH", connected: "Connected SSH",
  search: "Search name, address or group", all: "Select all", none: "Clear selection", selected: "{{count}} targets selected", empty: "No SSH hosts available. Save or connect an SSH session first.",
  duplicateHint: "A saved profile and a connected session are separate targets. Check your selection. Group selection includes subgroups.",
  repeated: "These addresses appear more than once. The command runs once per selected target.",
  command: "Command", commandHint: "Runs on a separate SSH exec channel. Built-in inspection uses read-only Linux / POSIX tools that must be available on the server.",
  concurrency: "Concurrent hosts", timeout: "Timeout per host (seconds)", limitsHint: "Concurrency 1–32, timeout 1–86400 seconds. Timeout includes connection and host-key confirmation.",
  template: "Command template", custom: "Custom command", builtin: "Built-in read-only inspection", own: "Custom templates", templateName: "Template name", saveTemplate: "Save template", deleteTemplate: "Delete template", templateSaved: "Template saved", templatesLocal: "Custom templates are stored on this computer.",
  templates: { system: "System & uptime", storage: "Disk & inodes", memory: "Memory & processes", network: "Network status" },
  review: "Review & confirm", confirmTitle: "Confirm batch execution", confirm: "Run on {{count}} targets", reviewHint: "Check the command and every target. Custom commands run with the selected account's permissions.",
  trustHint: "New connections always verify host keys. Unknown or changed keys require a separate confirmation.",
  cancel: "Cancel task", cancelling: "Cancelling…", cancelHint: "Cancellation and timeout request process termination and close the task channel. The remote server's signal handling determines when the process stops.",
  retry: "Retry failed, timed out & cancelled targets", results: "Per-host results", progress: "{{done}} / {{total}} completed", elapsed: "Elapsed (ms)", exitCode: "Exit code", stdout: "Standard output", stderr: "Standard error", errorLabel: "Error", error: {
    targets: "Select 1–256 SSH targets.", command: "Enter a command of at most 64 KiB without NUL.", limits: "Check concurrency and timeout limits.", duplicate: "Duplicate targets. Select again.",
    targetChanged: "Target configuration changed. Select and confirm again.", credentials: "Unable to read the target's login credentials. Check saved credentials.", connection: "Target connection settings are unavailable. Check the session settings.",
    disconnected: "The selected SSH session disconnected. Reconnect or select a saved profile.", unverified: "Host-key verification was disabled on this connection. Select a saved profile to create a verified task connection.", trust: "Unable to locate known_hosts. Connection stopped.",
    storage: "Unable to read or save batch templates.", template: "Templates require a name and command. At most 100 templates can be saved.", busy: "A task is already running in this window.", missing: "Task results were released or belong to another window.",
    failed: "Remote execution failed. Check exit code and stderr.", connectionFailed: "SSH connection failed. Check the network, host-key confirmation and login credentials.", execFailed: "Unable to open an SSH exec channel. Check the connection and server exec support.", timedOut: "The per-host timeout was exceeded.", cancelled: "The task was cancelled.", export: "Unable to write the export file.", unknown: "Batch operation failed. Please retry.",
  },
  statusLabel: "Status", status: { queued: "Queued", running: "Running", succeeded: "Succeeded", failed: "Failed", timedOut: "Timed out", cancelled: "Cancelled" },
  truncated: "Output truncated", truncatedHint: "At most 1 MiB of stdout and stderr is retained per host. Known login passwords and private-key passphrases are redacted.", exportCsv: "Export CSV", exportMarkdown: "Export Markdown", exportTitle: "Export batch task results", exported: "Results exported", yes: "Yes", no: "No", preview: "SSH tasks are unavailable in browser preview.",
};

export const batchResources = { "zh-CN": { batch: zh }, "en-US": { batch: en } };
