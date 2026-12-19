# Server monitoring

In an SSH session to a Linux server, click **Server Resources** above the terminal. If several sessions are open, choose the host at the top of the panel. Nexterm reads the data over that SSH connection without installing a separate monitoring agent.

<VideoDemo src="/media/server-monitor.mp4" poster="/media/server-monitor.jpg" caption="Inspect CPU activity, find a process and check containers, GPUs and services over SSH." width="1124" height="680" />

The panel refreshes only while it and the application window are visible. The SSH account determines which operations are available.

## Overview

- **CPU, memory, swap, load and uptime**; expand CPU to see every core.
- **Recent trends**: CPU, memory, network and disk I/O share one time axis as gradient area charts. Click a row for a large chart: scroll to zoom, drag to pan, double-click to reset, hover for values, with current / min / average / max.
- **Network**: live rates and totals per interface.
- **Disks and disk I/O**: usage per mount point, read / write rates and busy time.
- **TCP connections** by state (established, listen, TIME_WAIT, CLOSE_WAIT, ...).
- **Temperatures**: key CPU, drive, GPU and board sensors by default; expand for all of them.

<DocImage src="/media/monitor/overview.jpg" alt="Overview: per-core usage, memory and swap, recent trends" width="644" height="540" />

## Processes

- Sort by CPU, memory or any column, ascending or descending; CPU and memory cells are shaded by usage.
- Filter by name, PID or user; switch between the executable name and the full command line.
- **Process tree** by parent / child, with collapsible children.
- **Signals**: SIGTERM, SIGKILL, SIGINT, SIGHUP, stop / continue, or any signal by name or number; renice up or down. Every action asks first.

<DocImage src="/media/monitor/processes.jpg" alt="Processes sorted by CPU, shaded by usage" width="644" height="540" />

## Docker

- **Containers** with state, ports, CPU, memory, network and block I/O; optionally running only. Start, stop, restart, pause / unpause, kill and remove.
- **Images, networks and volumes**, with removal; `cd` the terminal into a volume's mount point.
- **Compose projects** with their status: `up -d`, `down`, `restart`, `pull`, `build`, force-recreate, and `cd` into the project directory.
- **Disk usage and cleanup**: size and reclaimable space for images, containers, volumes and build cache; prune stopped containers, dangling or unused images, unused volumes and networks, and build cache.

Removals, `down -v` and prunes always ask for confirmation.

<DocImage src="/media/monitor/docker.jpg" alt="Docker: containers filtered by name, with state and usage" width="644" height="540" />

## GPU

NVIDIA GPUs via `nvidia-smi`: driver and CUDA versions, GPU count, peak usage and temperature; per card usage, memory, temperature, power, fan and performance state; and a GPU process list you can filter by PID, GPU index, user or name.

<DocImage src="/media/monitor/gpu.jpg" alt="GPU: two RTX 3090 cards and their GPU processes" width="644" height="540" />

## Ports, services and logins

- **Ports**: every listening port, marked public or local-only, with the owning process; copy the address or end the process.
- **Services**: systemd units, failed first or running only; start, stop, restart, reload, enable / disable, and `systemctl status`.
- **Logins**: who is logged in now, plus recent logins and where they came from.

<DocImage src="/media/monitor/services.jpg" alt="Services: systemd units, failed ones first" width="644" height="540" />

## Refresh rate and alerts

- Change the refresh rate at any time, or pause and refresh by hand.
- **Threshold alerts** for CPU, memory and disk: when one is crossed the monitor icon in the title bar changes colour and one system notification is shown.
- Drag the panel's left edge to resize it; double-click to reset.

## If a panel is empty

- Linux servers only.
- Docker requires access to the daemon. Services needs systemd, and GPU needs `nvidia-smi` on the server.
- Actions run as the SSH user. Check the reported command error if an action fails.
